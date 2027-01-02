import { forEachAssImage } from "../wasm/ass-image";
import type { AssImageLayout } from "../wasm/layouts";
import type { WasmHeap } from "../wasm/memory";
import { colorTransformFor, identityColorTransform, type ColorTransform, type SubtitleColorSpace, type VideoColorSpace } from "./color";
import type { ActiveTextureUploadMode, AssSurfaceRenderer, PackedAtlasResult, TextureUploadMode } from "./renderer-types";
import { computeAtlasSourceKey, computeTargetAtlasSize, SkylineAtlas } from "./skyline-atlas";
import { copyStrideRows, shouldUseDirectHeapUpload } from "./webgl2-ass-renderer";

type RenderCanvas = OffscreenCanvas | HTMLCanvasElement;

const atlasPadding = 1;
const initialInstances = 256;
const instancedStride = 28;
const instancedFloats = 7;
const vertexFloats = 5;
const vertexStride = vertexFloats * 4;
const maxNonInstancedQuads = 16383;

const webglContextAttributes: WebGLContextAttributes = {
  alpha: true,
  premultipliedAlpha: true,
  antialias: false,
  depth: false,
  stencil: false,
  preserveDrawingBuffer: false,
  desynchronized: false,
  powerPreference: "default",
};

const instancedVertexShader = `
precision highp float;

attribute vec2 a_corner;
attribute vec4 a_frameRect;
attribute vec2 a_atlasOrigin;
attribute vec4 a_assRgba;

uniform vec2 u_viewport;
uniform vec2 u_maskSize;
uniform mat3 u_rgbMatrix;
uniform vec3 u_rgbBias;

varying vec2 v_maskUv;
varying float v_solid;
varying vec4 v_premultColor;

void main() {
  vec2 offset = a_corner * a_frameRect.zw;
  vec2 screenPx = a_frameRect.xy + offset;
  vec2 ndc = vec2(
    (screenPx.x * 2.0) / u_viewport.x - 1.0,
    1.0 - (screenPx.y * 2.0) / u_viewport.y
  );

  gl_Position = vec4(ndc, 0.0, 1.0);
  v_maskUv = (a_atlasOrigin + offset) / u_maskSize;
  v_solid = a_atlasOrigin.x < 0.0 ? 1.0 : 0.0;

  vec3 adjusted = clamp(u_rgbMatrix * a_assRgba.rgb + u_rgbBias, 0.0, 1.0);
  float opacity = 1.0 - a_assRgba.a;
  v_premultColor = vec4(adjusted * opacity, opacity);
}
`;

const fallbackVertexShader = `
precision highp float;

attribute vec2 a_screenPos;
attribute vec2 a_maskPx;
attribute vec4 a_assRgba;

uniform vec2 u_viewport;
uniform vec2 u_maskSize;
uniform mat3 u_rgbMatrix;
uniform vec3 u_rgbBias;

varying vec2 v_maskUv;
varying float v_solid;
varying vec4 v_premultColor;

void main() {
  vec2 ndc = vec2(
    (a_screenPos.x * 2.0) / u_viewport.x - 1.0,
    1.0 - (a_screenPos.y * 2.0) / u_viewport.y
  );

  gl_Position = vec4(ndc, 0.0, 1.0);
  v_maskUv = a_maskPx / u_maskSize;
  v_solid = a_maskPx.x < 0.0 ? 1.0 : 0.0;

  vec3 adjusted = clamp(u_rgbMatrix * a_assRgba.rgb + u_rgbBias, 0.0, 1.0);
  float opacity = 1.0 - a_assRgba.a;
  v_premultColor = vec4(adjusted * opacity, opacity);
}
`;

const fragmentShaderSource = `
precision mediump float;

uniform sampler2D u_maskTex;

varying vec2 v_maskUv;
varying float v_solid;
varying vec4 v_premultColor;

void main() {
  gl_FragColor = v_premultColor * max(texture2D(u_maskTex, v_maskUv).a, v_solid);
}
`;

export interface WebGL1AssRendererOptions {
  readonly canvas: RenderCanvas;
  readonly width: number;
  readonly height: number;
  readonly uploadMode?: TextureUploadMode;
  readonly onContextRestored?: () => void;
}

export class WebGL1AssRenderer implements AssSurfaceRenderer {
  readonly backend = "webgl1" as const;
  readonly canvas: RenderCanvas;
  gl: WebGLRenderingContext;
  #instancedExt: ANGLE_instanced_arrays | null = null;
  #program!: WebGLProgram;
  #quadBuffer: WebGLBuffer | null = null;
  #dataBuffer!: WebGLBuffer;
  #indexBuffer: WebGLBuffer | null = null;
  #atlasTexture: WebGLTexture | null = null;
  #maxTextureSize = 2048;
  #atlasWidth = 0;
  #atlasHeight = 0;
  #atlasNeedsFullUpload = true;
  #directHeapUpload: boolean;
  #bandCopyScratch = new Uint8Array(0);
  #uniforms!: {
    readonly resolution: WebGLUniformLocation;
    readonly atlasSize: WebGLUniformLocation;
    readonly atlas: WebGLUniformLocation;
    readonly colorMatrix: WebGLUniformLocation;
    readonly colorOffset: WebGLUniformLocation;
  };
  #attrs!: {
    readonly quadPos: number;
    readonly destRect: number;
    readonly srcXY: number;
    readonly color: number;
    readonly pos: number;
    readonly texCoord: number;
  };

  readonly #atlas = new SkylineAtlas();
  #uploadScratch = new Uint8Array(0);
  #scheduledResize: { width: number; height: number } | undefined;
  #colorTransform: ColorTransform = identityColorTransform;
  #wasEmpty = false;
  #contextLost = false;
  #destroyed = false;
  #onContextRestored?: () => void;

  #instanceData = new ArrayBuffer(initialInstances * instancedStride);
  #instanceFloats = new Float32Array(this.#instanceData);
  #instanceU32 = new Uint32Array(this.#instanceData);
  #instanceCapacity = initialInstances;

  #quadData = new ArrayBuffer(initialInstances * 4 * vertexStride);
  #quadFloats = new Float32Array(this.#quadData);
  #quadU32 = new Uint32Array(this.#quadData);
  #quadCapacity = initialInstances;

  #itemW = new Int32Array(initialInstances);
  #itemH = new Int32Array(initialInstances);
  #itemStride = new Int32Array(initialInstances);
  #itemBitmap = new Uint32Array(initialInstances);
  #itemColor = new Uint32Array(initialInstances);
  #itemDstX = new Int32Array(initialInstances);
  #itemDstY = new Int32Array(initialInstances);
  #itemKey = new Float64Array(initialInstances);
  #itemAtlasX = new Int32Array(initialInstances);
  #itemAtlasY = new Int32Array(initialInstances);
  #itemLayer = new Int32Array(initialInstances);
  #itemCached = new Uint8Array(initialInstances);
  #itemCount = 0;
  #itemCapacity = initialInstances;
  #maxW = 0;
  #maxH = 0;
  #totalArea = 0;
  #activeHeapView: Uint8Array | undefined;

  constructor(options: WebGL1AssRendererOptions) {
    this.canvas = options.canvas;
    this.canvas.width = options.width;
    this.canvas.height = options.height;
    this.#directHeapUpload = shouldUseDirectHeapUpload(options.uploadMode ?? "auto");
    this.#onContextRestored = options.onContextRestored;

    const context = this.canvas.getContext("webgl", webglContextAttributes);

    if (!context || !("texSubImage2D" in context)) {
      throw new Error("WebGL1 context unavailable");
    }

    this.gl = context;
    this.canvas.addEventListener("webglcontextlost", this.#handleContextLost, false);
    this.canvas.addEventListener("webglcontextrestored", this.#handleContextRestored, false);
    this.#initGlState();
  }

  resize(width: number, height: number): void {
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
      throw new Error(`invalid WebGL1 renderer size ${String(width)}x${String(height)}`);
    }

    if (this.canvas.width === width && this.canvas.height === height && !this.#scheduledResize) {
      return;
    }

    this.#scheduledResize = { width, height };
  }

  get maxTextureSize(): number {
    return this.#maxTextureSize;
  }

  get uploadMode(): ActiveTextureUploadMode {
    return this.#directHeapUpload ? "direct" : "copy";
  }

  setUploadMode(uploadMode: TextureUploadMode): void {
    this.#directHeapUpload = shouldUseDirectHeapUpload(uploadMode);
  }

  renderAtlas(heap: WasmHeap, atlas: PackedAtlasResult): boolean {
    if (this.#destroyed) {
      throw new Error("WebGL1 ASS renderer is destroyed");
    }

    if (this.#contextLost) {
      return true;
    }

    if (atlas.pages > 1) {
      return false;
    }

    const resized = this.#applyScheduledResize();

    if (atlas.instanceCount === 0 || atlas.pages === 0 || atlas.width <= 0 || atlas.height <= 0) {
      if (!this.#wasEmpty || resized) {
        this.gl.clear(this.gl.COLOR_BUFFER_BIT);
        this.gl.flush();
        this.#wasEmpty = true;
      }
      return true;
    }

    const heapView = this.#directHeapUpload ? heap.freshU8() : heap.u8;
    const pageBytes = atlas.width * atlas.height;
    const instanceBytes = atlas.instanceCount * 32;

    if (
      atlas.width > this.#maxTextureSize ||
      atlas.height > this.#maxTextureSize ||
      atlas.bufferPtr + pageBytes > heapView.byteLength ||
      atlas.instancesPtr + instanceBytes > heapView.byteLength
    ) {
      return false;
    }

    if (!this.#atlasTexture || this.#atlasWidth < atlas.width || this.#atlasHeight < atlas.height) {
      this.#allocateAtlas(atlas.width, atlas.height);
      this.#atlasNeedsFullUpload = true;
    }

    const gl = this.gl;
    gl.useProgram(this.#program);
    gl.bindTexture(gl.TEXTURE_2D, this.#atlasTexture);

    if (this.#atlasNeedsFullUpload || atlas.pixelsChanged) {
      if (!this.#atlasNeedsFullUpload && atlas.dirtyBandCount > 0 && atlas.dirtyBandsPtr > 0) {
        const i32 = heap.i32;
        const bandBase = atlas.dirtyBandsPtr >> 2;
        for (let b = 0; b < atlas.dirtyBandCount; b += 1) {
          const y = i32[bandBase + b * 3 + 1] ?? 0;
          const h = i32[bandBase + b * 3 + 2] ?? 0;
          if (h <= 0 || y < 0 || y + h > atlas.height) continue;
          this.#uploadRows(heapView, atlas.bufferPtr + y * atlas.width, atlas.width, y, h);
        }
      } else {
        this.#uploadRows(heapView, atlas.bufferPtr, atlas.width, 0, atlas.height);
      }
      this.#atlasNeedsFullUpload = false;
    }

    const count = atlas.instanceCount;
    if (count > this.#itemCapacity) {
      this.#growItemCapacity(Math.max(count, this.#itemCapacity * 2));
    }

    const i32 = heap.i32;
    const u32 = heap.u32;
    const instBase = atlas.instancesPtr >> 2;
    for (let i = 0; i < count; i += 1) {
      const o = instBase + i * 8;
      this.#itemDstX[i] = i32[o] ?? 0;
      this.#itemDstY[i] = i32[o + 1] ?? 0;
      this.#itemW[i] = i32[o + 2] ?? 0;
      this.#itemH[i] = i32[o + 3] ?? 0;
      this.#itemAtlasX[i] = i32[o + 4] ?? 0;
      this.#itemAtlasY[i] = i32[o + 5] ?? 0;
      this.#itemColor[i] = u32[o + 7] ?? 0;
    }

    gl.clear(gl.COLOR_BUFFER_BIT);
    this.#drawBatch(0, count);
    gl.flush();
    this.#wasEmpty = false;
    return true;
  }

  setColorMatrix(subtitleColorSpace?: SubtitleColorSpace | null, videoColorSpace?: VideoColorSpace | null, fullRange = false): void {
    this.#colorTransform = colorTransformFor(subtitleColorSpace, videoColorSpace, fullRange);

    if (this.#destroyed || this.#contextLost) {
      return;
    }

    this.gl.useProgram(this.#program);
    this.gl.uniformMatrix3fv(this.#uniforms.colorMatrix, false, this.#colorTransform.matrix);
    this.gl.uniform3fv(this.#uniforms.colorOffset, this.#colorTransform.offset);
  }

  render(heap: WasmHeap, layout: AssImageLayout, head: number, imageCount: number): void {
    if (this.#destroyed) {
      throw new Error("WebGL1 ASS renderer is destroyed");
    }

    if (this.#contextLost) {
      return;
    }

    const resized = this.#applyScheduledResize();

    if (head === 0 || imageCount === 0) {
      if (!this.#wasEmpty || resized) {
        this.gl.clear(this.gl.COLOR_BUFFER_BIT);
        this.gl.flush();
        this.#wasEmpty = true;
      }
      return;
    }

    const heapView = heap.u8;
    this.#activeHeapView = heapView;
    this.#itemCount = 0;
    this.#maxW = 0;
    this.#maxH = 0;
    this.#totalArea = 0;

    forEachAssImage(heap, layout, head, imageCount, this.#collectItem);

    const count = this.#itemCount;
    this.gl.clear(this.gl.COLOR_BUFFER_BIT);

    if (count === 0) {
      this.gl.flush();
      this.#wasEmpty = true;
      return;
    }

    this.#wasEmpty = false;
    let atlasSize = computeTargetAtlasSize(this.#maxW, this.#maxH, this.#totalArea, this.#maxTextureSize);

    if (!this.#atlasTexture || atlasSize > this.#atlasWidth || atlasSize > this.#atlasHeight) {
      this.#allocateAtlas(atlasSize, atlasSize);
    }

    for (let i = 0; i < count; i += 1) {
      this.#itemKey[i] = computeAtlasSourceKey(
        this.#itemBitmap[i] ?? 0,
        this.#itemW[i] ?? 0,
        this.#itemH[i] ?? 0,
        this.#itemStride[i] ?? 0,
      );
    }

    let packed = false;

    for (let attempt = 0; attempt < 8; attempt += 1) {
      this.#atlas.begin(this.#atlasWidth, this.#atlasHeight, atlasPadding, false);
      packed = true;

      for (let i = 0; i < count; i += 1) {
        const w = this.#itemW[i] ?? 0;
        const h = this.#itemH[i] ?? 0;
        const key = this.#itemKey[i] ?? 0;

        if (this.#itemStride[i] === 0) {
          this.#itemAtlasX[i] = -1;
          this.#itemAtlasY[i] = -1;
          this.#itemLayer[i] = 0;
          this.#itemCached[i] = 1;
          continue;
        }

        if (!this.#atlas.pack(w, h, key)) {
          atlasSize = Math.min(this.#maxTextureSize, Math.max(this.#atlasWidth * 2, w, h));
          if (atlasSize <= this.#atlasWidth && atlasSize <= this.#atlasHeight) {
            packed = false;
            attempt = 8;
            break;
          }
          this.#allocateAtlas(atlasSize, atlasSize);
          packed = false;
          break;
        }

        this.#itemAtlasX[i] = this.#atlas.resultX;
        this.#itemAtlasY[i] = this.#atlas.resultY;
        this.#itemLayer[i] = this.#atlas.resultLayer;
        this.#itemCached[i] = this.#atlas.resultWasCached ? 1 : 0;
      }

      if (packed) {
        break;
      }
    }

    if (!packed) {
      this.gl.flush();
      return;
    }

    const gl = this.gl;
    gl.useProgram(this.#program);
    gl.bindTexture(gl.TEXTURE_2D, this.#atlasTexture);

    let batchStart = 0;

    while (batchStart < count) {
      const layer = this.#itemLayer[batchStart] ?? 0;
      let batchEnd = batchStart;

      while (batchEnd < count && this.#itemLayer[batchEnd] === layer) {
        if ((this.#itemCached[batchEnd] ?? 0) === 0) {
          const w = this.#itemW[batchEnd] ?? 0;
          const h = this.#itemH[batchEnd] ?? 0;
          const stride = this.#itemStride[batchEnd] ?? 0;
          const bitmap = this.#itemBitmap[batchEnd] ?? 0;
          const byteLength = w * h;

          if (this.#uploadScratch.byteLength < byteLength) {
            this.#uploadScratch = new Uint8Array(byteLength);
          }

          copyStrideRows(heapView, bitmap, w, h, stride, this.#uploadScratch);
          gl.texSubImage2D(
            gl.TEXTURE_2D,
            0,
            this.#itemAtlasX[batchEnd] ?? 0,
            this.#itemAtlasY[batchEnd] ?? 0,
            w,
            h,
            gl.ALPHA,
            gl.UNSIGNED_BYTE,
            this.#uploadScratch.subarray(0, byteLength),
          );
        }

        batchEnd += 1;
      }

      this.#drawBatch(batchStart, batchEnd - batchStart);
      batchStart = batchEnd;
    }

    gl.flush();
  }

  transferToImageBitmap(): ImageBitmap {
    if (!("transferToImageBitmap" in this.canvas)) {
      throw new Error("canvas does not support transferToImageBitmap");
    }

    return this.canvas.transferToImageBitmap();
  }

  destroy(): void {
    if (this.#destroyed) {
      return;
    }

    this.canvas.removeEventListener("webglcontextlost", this.#handleContextLost, false);
    this.canvas.removeEventListener("webglcontextrestored", this.#handleContextRestored, false);
    this.#releaseResources();
    this.#destroyed = true;
  }

  #collectItem = (
    _pointer: number,
    w: number,
    h: number,
    stride: number,
    bitmap: number,
    color: number,
    dstX: number,
    dstY: number,
  ): void => {
    if (
      w <= 0 ||
      h <= 0 ||
      bitmap <= 0 ||
      (stride !== 0 && (stride < w || w > this.#maxTextureSize || h > this.#maxTextureSize))
    ) {
      return;
    }

    const heapView = this.#activeHeapView;

    if (heapView && stride !== 0 && bitmap + stride * (h - 1) + w > heapView.byteLength) {
      throw new Error(`wasm range ${String(bitmap)}:${String(stride * (h - 1) + w)} exceeds heap size ${String(heapView.byteLength)}`);
    }

    const idx = this.#itemCount;

    if (idx >= this.#itemCapacity) {
      this.#growItemCapacity(this.#itemCapacity * 2);
    }

    this.#itemW[idx] = w;
    this.#itemH[idx] = h;
    this.#itemStride[idx] = stride;
    this.#itemBitmap[idx] = bitmap;
    this.#itemColor[idx] = color;
    this.#itemDstX[idx] = dstX;
    this.#itemDstY[idx] = dstY;
    this.#itemCount = idx + 1;

    if (stride === 0) {
      return;
    }

    if (w > this.#maxW) this.#maxW = w;
    if (h > this.#maxH) this.#maxH = h;
    this.#totalArea += (w + atlasPadding) * (h + atlasPadding);
  };

  #uploadRows(heapView: Uint8Array, offset: number, width: number, y: number, height: number): void {
    const gl = this.gl;
    const length = width * height;
    let rows = heapView.subarray(offset, offset + length);

    if (!this.#directHeapUpload) {
      if (this.#bandCopyScratch.byteLength < length) {
        this.#bandCopyScratch = new Uint8Array(length);
      }
      this.#bandCopyScratch.set(rows, 0);
      rows = this.#bandCopyScratch.subarray(0, length);
    }

    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, y, width, height, gl.ALPHA, gl.UNSIGNED_BYTE, rows);
  }

  #drawBatch(start: number, count: number): void {
    const gl = this.gl;

    if (this.#instancedExt) {
      if (count > this.#instanceCapacity) {
        this.#instanceCapacity = Math.max(count, this.#instanceCapacity * 2);
        this.#instanceData = new ArrayBuffer(this.#instanceCapacity * instancedStride);
        this.#instanceFloats = new Float32Array(this.#instanceData);
        this.#instanceU32 = new Uint32Array(this.#instanceData);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.#dataBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, this.#instanceCapacity * instancedStride, gl.DYNAMIC_DRAW);
      }

      const floats = this.#instanceFloats;
      const u32 = this.#instanceU32;

      for (let i = 0; i < count; i += 1) {
        const src = start + i;
        const o = i * instancedFloats;
        floats[o] = this.#itemDstX[src] ?? 0;
        floats[o + 1] = this.#itemDstY[src] ?? 0;
        floats[o + 2] = this.#itemW[src] ?? 0;
        floats[o + 3] = this.#itemH[src] ?? 0;
        floats[o + 4] = this.#itemAtlasX[src] ?? 0;
        floats[o + 5] = this.#itemAtlasY[src] ?? 0;
        const c = this.#itemColor[src] ?? 0;
        u32[o + 6] = (((c >>> 24) & 0xff)) | (((c >>> 16) & 0xff) << 8) | (((c >>> 8) & 0xff) << 16) | ((c & 0xff) << 24);
      }

      gl.bindBuffer(gl.ARRAY_BUFFER, this.#dataBuffer);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, floats.subarray(0, count * instancedFloats));
      this.#instancedExt.drawArraysInstancedANGLE(gl.TRIANGLE_STRIP, 0, 4, count);
      return;
    }

    const chunkSize = Math.min(count, maxNonInstancedQuads);

    if (chunkSize > this.#quadCapacity) {
      this.#quadCapacity = Math.min(maxNonInstancedQuads, Math.max(chunkSize, this.#quadCapacity * 2));
      this.#quadData = new ArrayBuffer(this.#quadCapacity * 4 * vertexStride);
      this.#quadFloats = new Float32Array(this.#quadData);
      this.#quadU32 = new Uint32Array(this.#quadData);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.#dataBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, this.#quadCapacity * 4 * vertexStride, gl.DYNAMIC_DRAW);
      const indices = new Uint16Array(this.#quadCapacity * 6);
      for (let i = 0; i < this.#quadCapacity; i += 1) {
        const vi = i * 4;
        const ii = i * 6;
        indices[ii] = vi;
        indices[ii + 1] = vi + 1;
        indices[ii + 2] = vi + 2;
        indices[ii + 3] = vi + 1;
        indices[ii + 4] = vi + 3;
        indices[ii + 5] = vi + 2;
      }
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.#indexBuffer);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    }

    const floats = this.#quadFloats;
    const u32 = this.#quadU32;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.#dataBuffer);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.#indexBuffer);

    for (let offset = 0; offset < count; offset += maxNonInstancedQuads) {
      const batchCount = Math.min(maxNonInstancedQuads, count - offset);

      for (let i = 0; i < batchCount; i += 1) {
        const src = start + offset + i;
        const x = this.#itemDstX[src] ?? 0;
        const y = this.#itemDstY[src] ?? 0;
        const w = this.#itemW[src] ?? 0;
        const h = this.#itemH[src] ?? 0;
        const ax = this.#itemAtlasX[src] ?? 0;
        const ay = this.#itemAtlasY[src] ?? 0;
        const maskW = ax < 0 ? 0 : w;
        const c = this.#itemColor[src] ?? 0;
        const packed = ((((c >>> 24) & 0xff)) | (((c >>> 16) & 0xff) << 8) | (((c >>> 8) & 0xff) << 16) | ((c & 0xff) << 24)) >>> 0;
        const base = i * 4 * vertexFloats;

        floats[base] = x; floats[base + 1] = y; floats[base + 2] = ax; floats[base + 3] = ay; u32[base + 4] = packed;
        const v1 = base + vertexFloats;
        floats[v1] = x + w; floats[v1 + 1] = y; floats[v1 + 2] = ax + maskW; floats[v1 + 3] = ay; u32[v1 + 4] = packed;
        const v2 = base + vertexFloats * 2;
        floats[v2] = x; floats[v2 + 1] = y + h; floats[v2 + 2] = ax; floats[v2 + 3] = ay + h; u32[v2 + 4] = packed;
        const v3 = base + vertexFloats * 3;
        floats[v3] = x + w; floats[v3 + 1] = y + h; floats[v3 + 2] = ax + maskW; floats[v3 + 3] = ay + h; u32[v3 + 4] = packed;
      }

      gl.bufferSubData(gl.ARRAY_BUFFER, 0, floats.subarray(0, batchCount * 4 * vertexFloats));
      gl.drawElements(gl.TRIANGLES, batchCount * 6, gl.UNSIGNED_SHORT, 0);
    }
  }

  #initGlState(): void {
    const gl = this.gl;
    this.#instancedExt = gl.getExtension("ANGLE_instanced_arrays");
    this.#maxTextureSize = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 2048;
    const vsSource = this.#instancedExt ? instancedVertexShader : fallbackVertexShader;
    this.#program = createProgram(gl, vsSource, fragmentShaderSource);
    this.#uniforms = {
      resolution: requireLocation(gl.getUniformLocation(this.#program, "u_viewport"), "u_viewport"),
      atlasSize: requireLocation(gl.getUniformLocation(this.#program, "u_maskSize"), "u_maskSize"),
      atlas: requireLocation(gl.getUniformLocation(this.#program, "u_maskTex"), "u_maskTex"),
      colorMatrix: requireLocation(gl.getUniformLocation(this.#program, "u_rgbMatrix"), "u_rgbMatrix"),
      colorOffset: requireLocation(gl.getUniformLocation(this.#program, "u_rgbBias"), "u_rgbBias"),
    };
    this.#attrs = {
      quadPos: gl.getAttribLocation(this.#program, "a_corner"),
      destRect: gl.getAttribLocation(this.#program, "a_frameRect"),
      srcXY: gl.getAttribLocation(this.#program, "a_atlasOrigin"),
      color: gl.getAttribLocation(this.#program, "a_assRgba"),
      pos: gl.getAttribLocation(this.#program, "a_screenPos"),
      texCoord: gl.getAttribLocation(this.#program, "a_maskPx"),
    };
    this.#dataBuffer = requireResource(gl.createBuffer(), "data buffer");

    gl.useProgram(this.#program);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(this.#uniforms.atlas, 0);
    gl.uniform2f(this.#uniforms.resolution, this.canvas.width, this.canvas.height);
    gl.uniformMatrix3fv(this.#uniforms.colorMatrix, false, this.#colorTransform.matrix);
    gl.uniform3fv(this.#uniforms.colorOffset, this.#colorTransform.offset);

    if (this.#instancedExt) {
      this.#quadBuffer = requireResource(gl.createBuffer(), "quad buffer");
      gl.bindBuffer(gl.ARRAY_BUFFER, this.#quadBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(this.#attrs.quadPos);
      gl.vertexAttribPointer(this.#attrs.quadPos, 2, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.#dataBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, this.#instanceCapacity * instancedStride, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(this.#attrs.destRect);
      gl.vertexAttribPointer(this.#attrs.destRect, 4, gl.FLOAT, false, instancedStride, 0);
      this.#instancedExt.vertexAttribDivisorANGLE(this.#attrs.destRect, 1);

      gl.enableVertexAttribArray(this.#attrs.srcXY);
      gl.vertexAttribPointer(this.#attrs.srcXY, 2, gl.FLOAT, false, instancedStride, 16);
      this.#instancedExt.vertexAttribDivisorANGLE(this.#attrs.srcXY, 1);

      gl.enableVertexAttribArray(this.#attrs.color);
      gl.vertexAttribPointer(this.#attrs.color, 4, gl.UNSIGNED_BYTE, true, instancedStride, 24);
      this.#instancedExt.vertexAttribDivisorANGLE(this.#attrs.color, 1);
    } else {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.#dataBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, this.#quadCapacity * 4 * vertexStride, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(this.#attrs.pos);
      gl.vertexAttribPointer(this.#attrs.pos, 2, gl.FLOAT, false, vertexStride, 0);
      gl.enableVertexAttribArray(this.#attrs.texCoord);
      gl.vertexAttribPointer(this.#attrs.texCoord, 2, gl.FLOAT, false, vertexStride, 8);
      gl.enableVertexAttribArray(this.#attrs.color);
      gl.vertexAttribPointer(this.#attrs.color, 4, gl.UNSIGNED_BYTE, true, vertexStride, 16);

      this.#indexBuffer = requireResource(gl.createBuffer(), "index buffer");
      const indices = new Uint16Array(this.#quadCapacity * 6);
      for (let i = 0; i < this.#quadCapacity; i += 1) {
        const vi = i * 4;
        const ii = i * 6;
        indices[ii] = vi;
        indices[ii + 1] = vi + 1;
        indices[ii + 2] = vi + 2;
        indices[ii + 3] = vi + 1;
        indices[ii + 4] = vi + 3;
        indices[ii + 5] = vi + 2;
      }
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.#indexBuffer);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    }

    this.#atlasTexture = null;
    this.#atlasWidth = 0;
    this.#atlasHeight = 0;
  }

  #allocateAtlas(width: number, height: number): void {
    const gl = this.gl;

    if (this.#atlasTexture) {
      gl.deleteTexture(this.#atlasTexture);
    }

    this.#atlasTexture = requireResource(gl.createTexture(), "atlas texture");
    this.#atlasWidth = width;
    this.#atlasHeight = height;
    gl.bindTexture(gl.TEXTURE_2D, this.#atlasTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.ALPHA, width, height, 0, gl.ALPHA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.useProgram(this.#program);
    gl.uniform2f(this.#uniforms.atlasSize, width, height);
  }

  #applyScheduledResize(): boolean {
    if (!this.#scheduledResize) {
      return false;
    }

    this.canvas.width = this.#scheduledResize.width;
    this.canvas.height = this.#scheduledResize.height;
    this.#scheduledResize = undefined;
    this.gl.useProgram(this.#program);
    this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    this.gl.uniform2f(this.#uniforms.resolution, this.canvas.width, this.canvas.height);
    return true;
  }

  #growItemCapacity(next: number): void {
    const growI32 = (old: Int32Array<ArrayBuffer>): Int32Array<ArrayBuffer> => {
      const out = new Int32Array(next);
      out.set(old);
      return out;
    };
    const growU32 = (old: Uint32Array<ArrayBuffer>): Uint32Array<ArrayBuffer> => {
      const out = new Uint32Array(next);
      out.set(old);
      return out;
    };
    const growF64 = (old: Float64Array<ArrayBuffer>): Float64Array<ArrayBuffer> => {
      const out = new Float64Array(next);
      out.set(old);
      return out;
    };
    const growU8 = (old: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> => {
      const out = new Uint8Array(next);
      out.set(old);
      return out;
    };

    this.#itemW = growI32(this.#itemW);
    this.#itemH = growI32(this.#itemH);
    this.#itemStride = growI32(this.#itemStride);
    this.#itemBitmap = growU32(this.#itemBitmap);
    this.#itemColor = growU32(this.#itemColor);
    this.#itemDstX = growI32(this.#itemDstX);
    this.#itemDstY = growI32(this.#itemDstY);
    this.#itemKey = growF64(this.#itemKey);
    this.#itemAtlasX = growI32(this.#itemAtlasX);
    this.#itemAtlasY = growI32(this.#itemAtlasY);
    this.#itemLayer = growI32(this.#itemLayer);
    this.#itemCached = growU8(this.#itemCached);
    this.#itemCapacity = next;
  }

  #releaseResources(): void {
    if (this.#atlasTexture) {
      this.gl.deleteTexture(this.#atlasTexture);
      this.#atlasTexture = null;
    }

    if (this.#quadBuffer) {
      this.gl.deleteBuffer(this.#quadBuffer);
      this.#quadBuffer = null;
    }

    if (this.#indexBuffer) {
      this.gl.deleteBuffer(this.#indexBuffer);
      this.#indexBuffer = null;
    }

    this.gl.deleteBuffer(this.#dataBuffer);
    this.gl.deleteProgram(this.#program);
  }

  #handleContextLost = (event: Event): void => {
    event.preventDefault();
    this.#contextLost = true;
    this.#atlasTexture = null;
  };

  #handleContextRestored = (): void => {
    if (this.#destroyed) {
      return;
    }

    this.#contextLost = false;
    this.#initGlState();
    this.#onContextRestored?.();
  };
}

function createProgram(gl: WebGLRenderingContext, vertexSource: string, fragmentSource: string): WebGLProgram {
  const vertexShader = createShader(gl, gl.VERTEX_SHADER, vertexSource);
  const fragmentShader = createShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
  const program = requireResource(gl.createProgram(), "program");

  gl.attachShader(program, vertexShader);
  gl.attachShader(program, fragmentShader);
  gl.linkProgram(program);
  gl.deleteShader(vertexShader);
  gl.deleteShader(fragmentShader);

  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) ?? "unknown program link error";
    gl.deleteProgram(program);
    throw new Error(log);
  }

  return program;
}

function createShader(gl: WebGLRenderingContext, type: number, source: string): WebGLShader {
  const shader = requireResource(gl.createShader(type), "shader");
  gl.shaderSource(shader, source);
  gl.compileShader(shader);

  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? "unknown shader compile error";
    gl.deleteShader(shader);
    throw new Error(log);
  }

  return shader;
}

function requireResource<T>(resource: T | null, label: string): T {
  if (resource === null) {
    throw new Error(`failed to create ${label}`);
  }

  return resource;
}

function requireLocation(location: WebGLUniformLocation | null, name: string): WebGLUniformLocation {
  if (location === null) {
    throw new Error(`missing shader uniform ${name}`);
  }

  return location;
}
