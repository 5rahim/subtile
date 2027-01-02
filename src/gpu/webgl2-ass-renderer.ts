import { forEachAssImage } from "../wasm/ass-image";
import type { AssImageLayout } from "../wasm/layouts";
import type { WasmHeap } from "../wasm/memory";
import { colorTransformFor, identityColorTransform, type ColorTransform, type SubtitleColorSpace, type VideoColorSpace } from "./color";
import type { ActiveTextureUploadMode, AssSurfaceRenderer, PackedAtlasResult, TextureUploadMode } from "./renderer-types";
import {
  align16,
  atlasIdleMs,
  atlasMaxScreens,
  computeAtlasSourceKey,
  computeTargetAtlasSize,
  packAtlasPosition,
  SkylineAtlas,
  unpackAtlasLayer,
  unpackAtlasX,
  unpackAtlasY,
} from "./skyline-atlas";

export type { ActiveTextureUploadMode, TextureUploadMode } from "./renderer-types";

type RenderCanvas = OffscreenCanvas | HTMLCanvasElement;

const atlasPadding = 1;
const initialInstances = 256;
const instanceStride = 32;
const instanceFloatsPerItem = 8;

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

const vertexShaderSource = `#version 300 es
precision highp float;

uniform vec2 u_viewport;
uniform mat3 u_rgbMatrix;
uniform vec3 u_rgbBias;

in vec4 a_frameRect;
in vec2 a_atlasOrigin;
in vec4 a_assRgba;
in float a_atlasPage;

out vec2 v_sampleUv;
flat out int v_samplePage;
flat out vec4 v_premultColor;

void main() {
  float cx = float(gl_VertexID & 1);
  float cy = float((gl_VertexID >> 1) & 1);
  vec2 offset = vec2(cx, cy) * a_frameRect.zw;
  vec2 screenPx = a_frameRect.xy + offset;
  vec2 ndc = vec2(
    (screenPx.x * 2.0) / u_viewport.x - 1.0,
    1.0 - (screenPx.y * 2.0) / u_viewport.y
  );

  gl_Position = vec4(ndc, 0.0, 1.0);
  v_sampleUv = a_atlasOrigin + offset;
  v_samplePage = int(floor(a_atlasPage + 0.5));

  vec3 adjusted = clamp(u_rgbMatrix * a_assRgba.rgb + u_rgbBias, 0.0, 1.0);
  float opacity = 1.0 - a_assRgba.a;
  v_premultColor = vec4(adjusted * opacity, opacity);
}
`;

const fragmentShaderSource = `#version 300 es
precision highp float;
precision highp sampler2DArray;

uniform sampler2DArray u_maskArray;

in vec2 v_sampleUv;
flat in int v_samplePage;
flat in vec4 v_premultColor;

out vec4 outPixel;

void main() {
  float mask = v_samplePage < 0 ? 1.0 : texelFetch(u_maskArray, ivec3(v_sampleUv, v_samplePage), 0).r;
  outPixel = v_premultColor * mask;
}
`;

const atlasVertexShaderSource = `#version 300 es
precision highp float;
precision highp int;

layout(location = 0) in ivec4 a_frameRectI;
layout(location = 1) in ivec3 a_atlasOriginI;
layout(location = 2) in uint a_packedRgba;

uniform vec2 u_viewport;
uniform mat3 u_rgbMatrix;
uniform vec3 u_rgbBias;

out vec2 v_maskUv;
flat out int v_maskPage;
flat out vec4 v_premultColor;

void main() {
  vec2 corner = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  vec2 size = vec2(a_frameRectI.zw);
  vec2 screenPx = vec2(a_frameRectI.xy) + corner * size;
  vec2 ndc = vec2(
    (screenPx.x * 2.0) / u_viewport.x - 1.0,
    1.0 - (screenPx.y * 2.0) / u_viewport.y
  );

  gl_Position = vec4(ndc, 0.0, 1.0);
  v_maskUv = vec2(a_atlasOriginI.xy) + corner * size;
  v_maskPage = a_atlasOriginI.z;

  float r = float((a_packedRgba >> 24u) & 255u) / 255.0;
  float g = float((a_packedRgba >> 16u) & 255u) / 255.0;
  float b = float((a_packedRgba >> 8u) & 255u) / 255.0;
  float opacity = 1.0 - float(a_packedRgba & 255u) / 255.0;
  vec3 adjusted = clamp(u_rgbMatrix * vec3(r, g, b) + u_rgbBias, 0.0, 1.0);
  v_premultColor = vec4(adjusted * opacity, opacity);
}
`;

const atlasFragmentShaderSource = `#version 300 es
precision highp float;
precision highp sampler2DArray;

uniform sampler2DArray u_maskArray;

in vec2 v_maskUv;
flat in int v_maskPage;
flat in vec4 v_premultColor;

out vec4 outPixel;

void main() {
  float mask = v_maskPage < 0 ? 1.0 : texelFetch(u_maskArray, ivec3(v_maskUv, v_maskPage), 0).r;
  outPixel = v_premultColor * mask;
}
`;

export interface WebGL2TextureLimits {
  readonly maxTextureSize: number;
  readonly maxArrayTextureLayers: number;
}

export interface WebGL2TextureRequirements {
  readonly width: number;
  readonly height: number;
  readonly layers?: number;
}

export interface WebGL2AssRendererOptions {
  readonly canvas: RenderCanvas;
  readonly width: number;
  readonly height: number;
  readonly uploadMode?: TextureUploadMode;
  readonly threadCount?: number;
  readonly onContextRestored?: () => void;
}

export class WebGL2AssRenderer implements AssSurfaceRenderer {
  readonly backend = "webgl2" as const;
  readonly canvas: RenderCanvas;
  gl: WebGL2RenderingContext;
  program!: WebGLProgram;
  vao!: WebGLVertexArrayObject;
  instanceBuffer!: WebGLBuffer;
  textureArray: WebGLTexture | null = null;
  textureLimits!: WebGL2TextureLimits;
  uniforms!: {
    readonly resolution: WebGLUniformLocation;
    readonly atlas: WebGLUniformLocation;
    readonly colorMatrix: WebGLUniformLocation;
    readonly colorOffset: WebGLUniformLocation;
  };
  #atlasProgram: WebGLProgram | null = null;
  #atlasVao: WebGLVertexArrayObject | null = null;
  #atlasInstanceBuffer: WebGLBuffer | null = null;
  #atlasInstanceCapacity = 0;
  #atlasUniforms: {
    readonly resolution: WebGLUniformLocation;
    readonly atlas: WebGLUniformLocation;
    readonly colorMatrix: WebGLUniformLocation;
    readonly colorOffset: WebGLUniformLocation;
  } | null = null;
  #atlasNeedsFullUpload = true;
  #atlasInstancesDirty = true;
  #instanceCopyScratch = new Uint8Array(0);
  #bandCopyScratch = new Uint8Array(0);

  textureWidth = 0;
  textureHeight = 0;
  textureDepth = 0;

  readonly #atlas = new SkylineAtlas();
  readonly #uploadCache = new Map<number, number>();
  #atlasFullAt = 0;
  #uploadScratch = new Uint8Array(0);
  #directHeapUpload: boolean;
  #refreshHeapView: boolean;
  #scheduledResize: { width: number; height: number } | undefined;
  #colorTransform: ColorTransform = identityColorTransform;
  #wasEmpty = false;
  #contextLost = false;
  #destroyed = false;
  #onContextRestored?: () => void;

  #instanceData = new ArrayBuffer(initialInstances * instanceStride);
  #instanceFloats = new Float32Array(this.#instanceData);
  #instanceU32 = new Uint32Array(this.#instanceData);
  #instanceBytes = new Uint8Array(this.#instanceData);
  #instanceCapacity = initialInstances;

  #order = new Int32Array(initialInstances);
  #itemW = new Int32Array(initialInstances);
  #itemH = new Int32Array(initialInstances);
  #itemStride = new Int32Array(initialInstances);
  #itemBitmap = new Uint32Array(initialInstances);
  #itemColor = new Uint32Array(initialInstances);
  #itemDstX = new Int32Array(initialInstances);
  #itemDstY = new Int32Array(initialInstances);
  #itemPackW = new Int32Array(initialInstances);
  #itemKey = new Float64Array(initialInstances);
  #itemAtlasX = new Int32Array(initialInstances);
  #itemAtlasY = new Int32Array(initialInstances);
  #itemAtlasLayer = new Int32Array(initialInstances);
  #itemCached = new Uint8Array(initialInstances);
  #itemCount = 0;
  #itemCapacity = initialInstances;
  #maxW = 0;
  #maxH = 0;
  #totalArea = 0;
  #activeHeapView: Uint8Array | undefined;

  constructor(options: WebGL2AssRendererOptions) {
    this.canvas = options.canvas;
    this.canvas.width = options.width;
    this.canvas.height = options.height;
    this.#directHeapUpload = shouldUseDirectHeapUpload(options.uploadMode ?? "auto");
    this.#refreshHeapView = shouldRefreshHeapView(options.threadCount ?? 1);
    this.#onContextRestored = options.onContextRestored;

    const gl = createWebGL2Context(options.canvas);

    if (!gl) {
      throw new Error("WebGL2 context unavailable");
    }

    this.gl = gl;
    this.canvas.addEventListener("webglcontextlost", this.#handleContextLost, false);
    this.canvas.addEventListener("webglcontextrestored", this.#handleContextRestored, false);
    this.#initGlState();
  }

  get uploadMode(): ActiveTextureUploadMode {
    return this.#directHeapUpload ? "direct" : "copy";
  }

  get maxTextureSize(): number {
    return this.textureLimits.maxTextureSize;
  }

  get maxArrayTextureLayers(): number {
    return this.textureLimits.maxArrayTextureLayers;
  }

  resize(width: number, height: number): void {
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
      throw new Error(`invalid WebGL2 renderer size ${String(width)}x${String(height)}`);
    }

    if (this.canvas.width === width && this.canvas.height === height && !this.#scheduledResize) {
      return;
    }

    this.#scheduledResize = { width, height };
  }

  setUploadMode(uploadMode: TextureUploadMode): void {
    this.#directHeapUpload = shouldUseDirectHeapUpload(uploadMode);
  }

  setColorMatrix(subtitleColorSpace?: SubtitleColorSpace | null, videoColorSpace?: VideoColorSpace | null, fullRange = false): void {
    this.#colorTransform = colorTransformFor(subtitleColorSpace, videoColorSpace, fullRange);

    if (this.#destroyed || this.#contextLost) {
      return;
    }

    this.gl.useProgram(this.program);
    this.gl.uniformMatrix3fv(this.uniforms.colorMatrix, false, this.#colorTransform.matrix);
    this.gl.uniform3fv(this.uniforms.colorOffset, this.#colorTransform.offset);

    if (this.#atlasProgram && this.#atlasUniforms) {
      this.gl.useProgram(this.#atlasProgram);
      this.gl.uniformMatrix3fv(this.#atlasUniforms.colorMatrix, false, this.#colorTransform.matrix);
      this.gl.uniform3fv(this.#atlasUniforms.colorOffset, this.#colorTransform.offset);
    }
  }

  renderAtlas(heap: WasmHeap, atlas: PackedAtlasResult): boolean {
    if (this.#destroyed) {
      throw new Error("WebGL2 ASS renderer is destroyed");
    }

    if (this.#contextLost) {
      return true;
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

    if (!this.#atlasProgram || !this.#atlasVao || !this.#atlasInstanceBuffer || !this.#atlasUniforms) {
      return false;
    }

    const gl = this.gl;
    const heapView = this.#refreshHeapView ? heap.freshU8() : heap.u8;
    const pageBytes = atlas.width * atlas.height;
    const totalAtlasBytes = pageBytes * atlas.pages;
    const instanceBytes = atlas.instanceCount * instanceStride;

    if (
      atlas.width > this.textureLimits.maxTextureSize ||
      atlas.height > this.textureLimits.maxTextureSize ||
      atlas.pages > this.textureLimits.maxArrayTextureLayers ||
      atlas.bufferPtr + totalAtlasBytes > heapView.byteLength ||
      atlas.instancesPtr + instanceBytes > heapView.byteLength
    ) {
      return false;
    }

    const now = performance.now();
    const grow = !this.textureArray || this.textureWidth < atlas.width || this.textureHeight < atlas.height || this.textureDepth < atlas.pages;
    const shrink =
      !grow &&
      this.#atlasFullAt > 0 &&
      now - this.#atlasFullAt > atlasIdleMs &&
      (atlas.pages < this.textureDepth || atlas.width < this.textureWidth || atlas.height < this.textureHeight);

    if (grow || shrink) {
      this.#allocateAtlas(atlas.width, atlas.height, atlas.pages);
      this.#atlasNeedsFullUpload = true;
    }

    if (atlas.pages === this.textureDepth) {
      this.#atlasFullAt = now;
    }

    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.textureArray);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);

    if (this.#atlasNeedsFullUpload || atlas.pixelsChanged) {
      this.#uploadCache.clear();
      if (!this.#atlasNeedsFullUpload && atlas.dirtyBandCount > 0 && atlas.dirtyBandsPtr > 0) {
        const i32 = heap.i32;
        const bandBase = atlas.dirtyBandsPtr >> 2;

        for (let b = 0; b < atlas.dirtyBandCount; b += 1) {
          const page = i32[bandBase + b * 3] ?? 0;
          const y = i32[bandBase + b * 3 + 1] ?? 0;
          const h = i32[bandBase + b * 3 + 2] ?? 0;
          if (h <= 0 || page < 0 || page >= atlas.pages || y < 0 || y + h > atlas.height) {
            continue;
          }

          const offset = atlas.bufferPtr + page * pageBytes + y * atlas.width;
          const bandBytes = atlas.width * h;

          if (this.#directHeapUpload) {
            gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, y, page, atlas.width, h, 1, gl.RED, gl.UNSIGNED_BYTE, heapView, offset);
          } else {
            const copy = this.#copyBandBytes(heapView, offset, bandBytes);
            gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, y, page, atlas.width, h, 1, gl.RED, gl.UNSIGNED_BYTE, copy);
          }
        }
      } else if (this.#directHeapUpload) {
        gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, atlas.width, atlas.height, atlas.pages, gl.RED, gl.UNSIGNED_BYTE, heapView, atlas.bufferPtr);
      } else {
        const copy = this.#copyBandBytes(heapView, atlas.bufferPtr, totalAtlasBytes);
        gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, atlas.width, atlas.height, atlas.pages, gl.RED, gl.UNSIGNED_BYTE, copy);
      }

      this.#atlasNeedsFullUpload = false;
    }

    if (atlas.instanceCount > this.#atlasInstanceCapacity) {
      this.#atlasInstanceCapacity = Math.max(atlas.instanceCount, this.#atlasInstanceCapacity * 2, initialInstances);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.#atlasInstanceBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, this.#atlasInstanceCapacity * instanceStride, gl.DYNAMIC_DRAW);
      this.#atlasInstancesDirty = true;
    }

    if (this.#atlasInstancesDirty || atlas.instancesChanged) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.#atlasInstanceBuffer);
      if (this.#directHeapUpload) {
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, heapView, atlas.instancesPtr, instanceBytes);
      } else {
        if (this.#instanceCopyScratch.byteLength < instanceBytes) {
          this.#instanceCopyScratch = new Uint8Array(instanceBytes);
        }
        this.#instanceCopyScratch.set(heapView.subarray(atlas.instancesPtr, atlas.instancesPtr + instanceBytes), 0);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.#instanceCopyScratch, 0, instanceBytes);
      }
      this.#atlasInstancesDirty = false;
    }

    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.#atlasProgram);
    gl.bindVertexArray(this.#atlasVao);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, atlas.instanceCount);
    gl.bindVertexArray(null);
    gl.flush();
    this.#wasEmpty = false;
    return true;
  }

  render(heap: WasmHeap, layout: AssImageLayout, head: number, imageCount: number, changed = 2): void {
    if (this.#destroyed) {
      throw new Error("WebGL2 ASS renderer is destroyed");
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

    const heapView = this.#refreshHeapView ? heap.freshU8() : heap.u8;
    const heapLength = heapView.byteLength;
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

    if (changed === 1 && this.#tryReuseCachedAtlas(count)) {
      this.#uploadAndDraw(count);
      this.gl.flush();
      return;
    }

    this.#atlasNeedsFullUpload = true;
    this.#atlasInstancesDirty = true;
    this.#packAndUpload(heapView, heapLength, count);
    this.#uploadAndDraw(count);
    this.gl.flush();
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
      !isRenderableImage(w, h, stride, bitmap) ||
      (stride !== 0 && (w > this.textureLimits.maxTextureSize || h > this.textureLimits.maxTextureSize))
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

    const packedW = this.#directHeapUpload ? align16(w) : w;
    const effectivePackW = packedW <= stride ? packedW : w;

    this.#itemW[idx] = w;
    this.#itemH[idx] = h;
    this.#itemStride[idx] = stride;
    this.#itemBitmap[idx] = bitmap;
    this.#itemColor[idx] = color;
    this.#itemDstX[idx] = dstX;
    this.#itemDstY[idx] = dstY;
    this.#itemPackW[idx] = effectivePackW;
    this.#itemKey[idx] = computeAtlasSourceKey(bitmap, w, h, stride);
    this.#itemCount = idx + 1;

    if (stride === 0) {
      return;
    }

    if (effectivePackW > this.#maxW) this.#maxW = effectivePackW;
    if (h > this.#maxH) this.#maxH = h;
    this.#totalArea += (effectivePackW + atlasPadding) * (h + atlasPadding);
  };

  #tryReuseCachedAtlas(count: number): boolean {
    if (!this.textureArray || this.#uploadCache.size === 0) {
      return false;
    }

    for (let i = 0; i < count; i += 1) {
      if (this.#itemStride[i] === 0) {
        this.#itemAtlasLayer[i] = -1;
        continue;
      }

      const key = this.#itemKey[i] ?? 0;
      const packed = this.#uploadCache.get(key);

      if (packed === undefined) {
        return false;
      }

      this.#itemAtlasX[i] = unpackAtlasX(packed);
      this.#itemAtlasY[i] = unpackAtlasY(packed);
      this.#itemAtlasLayer[i] = unpackAtlasLayer(packed);
    }

    return true;
  }

  #sortOrderByHeightDesc(count: number): void {
    const order = this.#order;
    const heights = this.#itemH;

    for (let i = 0; i < count; i += 1) {
      order[i] = i;
    }

    if (count <= 32) {
      for (let i = 1; i < count; i += 1) {
        const idx = order[i] ?? 0;
        const h = heights[idx] ?? 0;
        let j = i - 1;

        while (j >= 0 && (heights[order[j] ?? 0] ?? 0) < h) {
          order[j + 1] = order[j] ?? 0;
          j -= 1;
        }

        order[j + 1] = idx;
      }
      return;
    }

    const siftDown = (start: number, end: number): void => {
      let root = start;

      for (;;) {
        const left = root * 2 + 1;

        if (left > end) {
          return;
        }

        let smallest = root;
        const rootH = heights[order[root] ?? 0] ?? 0;
        const leftH = heights[order[left] ?? 0] ?? 0;
        let smallestH = rootH;

        if (leftH < smallestH) {
          smallest = left;
          smallestH = leftH;
        }

        const right = left + 1;

        if (right <= end && (heights[order[right] ?? 0] ?? 0) < smallestH) {
          smallest = right;
        }

        if (smallest === root) {
          return;
        }

        const tmp = order[root] ?? 0;
        order[root] = order[smallest] ?? 0;
        order[smallest] = tmp;
        root = smallest;
      }
    };

    for (let start = (count - 2) >> 1; start >= 0; start -= 1) {
      siftDown(start, count - 1);
    }

    for (let end = count - 1; end > 0; end -= 1) {
      const tmp = order[0] ?? 0;
      order[0] = order[end] ?? 0;
      order[end] = tmp;
      siftDown(0, end - 1);
    }
  }

  #packAndUpload(heapView: Uint8Array, heapLength: number, count: number): void {
    const maxTexSize = this.textureLimits.maxTextureSize;
    const maxLayers = Math.min(this.textureLimits.maxArrayTextureLayers, atlasMaxScreens);
    const targetSize = computeTargetAtlasSize(this.#maxW, this.#maxH, this.#totalArea, maxTexSize);
    const now = performance.now();
    const canShrink = this.#atlasFullAt > 0 && now - this.#atlasFullAt > atlasIdleMs && targetSize < this.textureWidth;
    let size = canShrink ? targetSize : Math.max(Math.min(this.textureWidth, this.textureHeight), targetSize);

    this.#sortOrderByHeightDesc(count);
    const order = this.#order;
    let pageCount: number;

    for (;;) {
      this.#atlas.begin(size, size, atlasPadding, true);
      let fitAll = true;

      for (let k = 0; k < count; k += 1) {
        const i = order[k] ?? 0;

        if (this.#itemStride[i] === 0) {
          this.#itemAtlasLayer[i] = -1;
          this.#itemCached[i] = 1;
          continue;
        }

        const packW = this.#itemPackW[i] ?? 0;
        const h = this.#itemH[i] ?? 0;
        const key = this.#itemKey[i] ?? 0;

        if (!this.#atlas.pack(packW, h, key)) {
          fitAll = false;
          break;
        }

        this.#itemAtlasX[i] = this.#atlas.resultX;
        this.#itemAtlasY[i] = this.#atlas.resultY;
        this.#itemAtlasLayer[i] = this.#atlas.resultLayer;
        this.#itemCached[i] = this.#atlas.resultWasCached ? 1 : 0;
      }

      pageCount = Math.max(1, this.#atlas.pageCount);

      if (fitAll && pageCount <= maxLayers) {
        break;
      }

      if (size >= maxTexSize) {
        throw new Error(`ASS image batch exceeds WebGL2 atlas capacity (${String(size)}x${String(size)}x${String(pageCount)})`);
      }

      size = Math.min(maxTexSize, size * 2);
    }

    const grow = !this.textureArray || this.textureWidth < size || this.textureHeight < size || this.textureDepth < pageCount;
    const shrink = !grow && pageCount < this.textureDepth && now - this.#atlasFullAt > atlasIdleMs;

    if (grow) {
      this.#allocateAtlas(Math.max(size, this.textureWidth), Math.max(size, this.textureHeight), pageCount);
    } else if (shrink) {
      this.#allocateAtlas(size, size, pageCount);
    }

    if (pageCount === this.textureDepth) {
      this.#atlasFullAt = now;
    }

    this.#uploadCache.clear();
    this.gl.bindTexture(this.gl.TEXTURE_2D_ARRAY, this.textureArray);

    let lastRowLength = 0;

    for (let i = 0; i < count; i += 1) {
      const x = this.#itemAtlasX[i] ?? 0;
      const y = this.#itemAtlasY[i] ?? 0;
      const layer = this.#itemAtlasLayer[i] ?? 0;
      const key = this.#itemKey[i] ?? 0;

      if ((this.#itemCached[i] ?? 0) === 1) {
        continue;
      }

      const w = this.#itemW[i] ?? 0;
      const packW = this.#itemPackW[i] ?? 0;
      const h = this.#itemH[i] ?? 0;
      const stride = this.#itemStride[i] ?? 0;
      const bitmap = this.#itemBitmap[i] ?? 0;

      if (this.#directHeapUpload) {
        const uploadW = bitmap + stride * (h - 1) + packW <= heapLength ? packW : w;

        if (stride !== lastRowLength) {
          this.gl.pixelStorei(this.gl.UNPACK_ROW_LENGTH, stride);
          lastRowLength = stride;
        }

        this.gl.texSubImage3D(
          this.gl.TEXTURE_2D_ARRAY,
          0,
          x,
          y,
          layer,
          uploadW,
          h,
          1,
          this.gl.RED,
          this.gl.UNSIGNED_BYTE,
          heapView,
          bitmap,
        );
      } else {
        const byteLength = w * h;

        if (this.#uploadScratch.byteLength < byteLength) {
          this.#uploadScratch = new Uint8Array(byteLength);
        }

        copyStrideRows(heapView, bitmap, w, h, stride, this.#uploadScratch);

        if (lastRowLength !== 0) {
          this.gl.pixelStorei(this.gl.UNPACK_ROW_LENGTH, 0);
          lastRowLength = 0;
        }

        this.gl.texSubImage3D(
          this.gl.TEXTURE_2D_ARRAY,
          0,
          x,
          y,
          layer,
          w,
          h,
          1,
          this.gl.RED,
          this.gl.UNSIGNED_BYTE,
          this.#uploadScratch.subarray(0, byteLength),
        );
      }

      this.#uploadCache.set(key, packAtlasPosition(x, y, layer));
    }

    if (lastRowLength !== 0) {
      this.gl.pixelStorei(this.gl.UNPACK_ROW_LENGTH, 0);
    }
  }

  #uploadAndDraw(count: number): void {
    this.#ensureInstanceCapacity(count);
    const floats = this.#instanceFloats;
    const u32 = this.#instanceU32;

    for (let i = 0; i < count; i += 1) {
      const o = i * instanceFloatsPerItem;
      floats[o] = this.#itemDstX[i] ?? 0;
      floats[o + 1] = this.#itemDstY[i] ?? 0;
      floats[o + 2] = this.#itemW[i] ?? 0;
      floats[o + 3] = this.#itemH[i] ?? 0;
      floats[o + 4] = this.#itemAtlasX[i] ?? 0;
      floats[o + 5] = this.#itemAtlasY[i] ?? 0;
      const c = this.#itemColor[i] ?? 0;
      u32[o + 6] = ((((c >>> 24) & 0xff)) | (((c >>> 16) & 0xff) << 8) | (((c >>> 8) & 0xff) << 16) | ((c & 0xff) << 24)) >>> 0;
      floats[o + 7] = this.#itemAtlasLayer[i] ?? 0;
    }

    this.gl.useProgram(this.program);
    this.gl.bindVertexArray(this.vao);
    this.gl.bindBuffer(this.gl.ARRAY_BUFFER, this.instanceBuffer);
    this.gl.bufferSubData(this.gl.ARRAY_BUFFER, 0, this.#instanceBytes, 0, count * instanceStride);
    this.gl.drawArraysInstanced(this.gl.TRIANGLE_STRIP, 0, 4, count);
    this.gl.bindVertexArray(null);
  }

  #initGlState(): void {
    const gl = this.gl;
    this.program = createProgram(gl, vertexShaderSource, fragmentShaderSource);
    this.uniforms = {
      resolution: requireLocation(gl.getUniformLocation(this.program, "u_viewport"), "u_viewport"),
      atlas: requireLocation(gl.getUniformLocation(this.program, "u_maskArray"), "u_maskArray"),
      colorMatrix: requireLocation(gl.getUniformLocation(this.program, "u_rgbMatrix"), "u_rgbMatrix"),
      colorOffset: requireLocation(gl.getUniformLocation(this.program, "u_rgbBias"), "u_rgbBias"),
    };
    this.vao = requireResource(gl.createVertexArray(), "vertex array");
    this.instanceBuffer = requireResource(gl.createBuffer(), "instance buffer");
    this.textureLimits = {
      maxTextureSize: readGlIntegerLimit(gl, gl.MAX_TEXTURE_SIZE, "MAX_TEXTURE_SIZE"),
      maxArrayTextureLayers: readGlIntegerLimit(gl, gl.MAX_ARRAY_TEXTURE_LAYERS, "MAX_ARRAY_TEXTURE_LAYERS"),
    };

    gl.useProgram(this.program);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(this.uniforms.atlas, 0);
    gl.uniform2f(this.uniforms.resolution, this.canvas.width, this.canvas.height);
    gl.uniformMatrix3fv(this.uniforms.colorMatrix, false, this.#colorTransform.matrix);
    gl.uniform3fv(this.uniforms.colorOffset, this.#colorTransform.offset);

    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.#instanceCapacity * instanceStride, gl.DYNAMIC_DRAW);

    const destRectLoc = gl.getAttribLocation(this.program, "a_frameRect");
    gl.enableVertexAttribArray(destRectLoc);
    gl.vertexAttribPointer(destRectLoc, 4, gl.FLOAT, false, instanceStride, 0);
    gl.vertexAttribDivisor(destRectLoc, 1);

    const srcXYLoc = gl.getAttribLocation(this.program, "a_atlasOrigin");
    gl.enableVertexAttribArray(srcXYLoc);
    gl.vertexAttribPointer(srcXYLoc, 2, gl.FLOAT, false, instanceStride, 16);
    gl.vertexAttribDivisor(srcXYLoc, 1);

    const colorLoc = gl.getAttribLocation(this.program, "a_assRgba");
    gl.enableVertexAttribArray(colorLoc);
    gl.vertexAttribPointer(colorLoc, 4, gl.UNSIGNED_BYTE, true, instanceStride, 24);
    gl.vertexAttribDivisor(colorLoc, 1);

    const layerLoc = gl.getAttribLocation(this.program, "a_atlasPage");
    gl.enableVertexAttribArray(layerLoc);
    gl.vertexAttribPointer(layerLoc, 1, gl.FLOAT, false, instanceStride, 28);
    gl.vertexAttribDivisor(layerLoc, 1);

    gl.bindVertexArray(null);

    this.#atlasProgram = createProgram(gl, atlasVertexShaderSource, atlasFragmentShaderSource);
    this.#atlasUniforms = {
      resolution: requireLocation(gl.getUniformLocation(this.#atlasProgram, "u_viewport"), "u_viewport"),
      atlas: requireLocation(gl.getUniformLocation(this.#atlasProgram, "u_maskArray"), "u_maskArray"),
      colorMatrix: requireLocation(gl.getUniformLocation(this.#atlasProgram, "u_rgbMatrix"), "u_rgbMatrix"),
      colorOffset: requireLocation(gl.getUniformLocation(this.#atlasProgram, "u_rgbBias"), "u_rgbBias"),
    };
    this.#atlasVao = requireResource(gl.createVertexArray(), "atlas vertex array");
    this.#atlasInstanceBuffer = requireResource(gl.createBuffer(), "atlas instance buffer");
    this.#atlasInstanceCapacity = initialInstances;

    gl.useProgram(this.#atlasProgram);
    gl.uniform1i(this.#atlasUniforms.atlas, 0);
    gl.uniform2f(this.#atlasUniforms.resolution, this.canvas.width, this.canvas.height);
    gl.uniformMatrix3fv(this.#atlasUniforms.colorMatrix, false, this.#colorTransform.matrix);
    gl.uniform3fv(this.#atlasUniforms.colorOffset, this.#colorTransform.offset);

    gl.bindVertexArray(this.#atlasVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.#atlasInstanceBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.#atlasInstanceCapacity * instanceStride, gl.DYNAMIC_DRAW);

    gl.enableVertexAttribArray(0);
    gl.vertexAttribIPointer(0, 4, gl.INT, instanceStride, 0);
    gl.vertexAttribDivisor(0, 1);

    gl.enableVertexAttribArray(1);
    gl.vertexAttribIPointer(1, 3, gl.INT, instanceStride, 16);
    gl.vertexAttribDivisor(1, 1);

    gl.enableVertexAttribArray(2);
    gl.vertexAttribIPointer(2, 1, gl.UNSIGNED_INT, instanceStride, 28);
    gl.vertexAttribDivisor(2, 1);

    gl.bindVertexArray(null);
    this.#uploadCache.clear();
    this.textureArray = null;
    this.textureWidth = 0;
    this.textureHeight = 0;
    this.textureDepth = 0;
    this.#atlasNeedsFullUpload = true;
    this.#atlasInstancesDirty = true;
  }

  #allocateAtlas(width: number, height: number, depth: number): void {
    validateWebGL2TextureRequirements(this.textureLimits, { width, height, layers: depth });
    const gl = this.gl;

    if (this.textureArray) {
      gl.deleteTexture(this.textureArray);
    }

    this.textureArray = requireResource(gl.createTexture(), "texture array");
    this.textureWidth = width;
    this.textureHeight = height;
    this.textureDepth = depth;
    this.#atlasFullAt = 0;
    this.#uploadCache.clear();

    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.textureArray);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.R8, width, height, depth, 0, gl.RED, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAX_LEVEL, 0);
  }

  #applyScheduledResize(): boolean {
    if (!this.#scheduledResize) {
      return false;
    }

    this.canvas.width = this.#scheduledResize.width;
    this.canvas.height = this.#scheduledResize.height;
    this.#scheduledResize = undefined;
    this.gl.useProgram(this.program);
    this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    this.gl.uniform2f(this.uniforms.resolution, this.canvas.width, this.canvas.height);
    if (this.#atlasProgram && this.#atlasUniforms) {
      this.gl.useProgram(this.#atlasProgram);
      this.gl.uniform2f(this.#atlasUniforms.resolution, this.canvas.width, this.canvas.height);
    }
    return true;
  }

  #copyBandBytes(heapView: Uint8Array, offset: number, length: number): Uint8Array {
    if (this.#bandCopyScratch.byteLength < length) {
      this.#bandCopyScratch = new Uint8Array(length);
    }
    this.#bandCopyScratch.set(heapView.subarray(offset, offset + length), 0);
    return this.#bandCopyScratch.subarray(0, length);
  }

  #ensureInstanceCapacity(count: number): void {
    if (count <= this.#instanceCapacity) {
      return;
    }

    this.#instanceCapacity = Math.max(count, this.#instanceCapacity * 2);
    this.#instanceData = new ArrayBuffer(this.#instanceCapacity * instanceStride);
    this.#instanceFloats = new Float32Array(this.#instanceData);
    this.#instanceU32 = new Uint32Array(this.#instanceData);
    this.#instanceBytes = new Uint8Array(this.#instanceData);
    this.gl.bindBuffer(this.gl.ARRAY_BUFFER, this.instanceBuffer);
    this.gl.bufferData(this.gl.ARRAY_BUFFER, this.#instanceCapacity * instanceStride, this.gl.DYNAMIC_DRAW);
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

    this.#order = growI32(this.#order);
    this.#itemW = growI32(this.#itemW);
    this.#itemH = growI32(this.#itemH);
    this.#itemStride = growI32(this.#itemStride);
    this.#itemBitmap = growU32(this.#itemBitmap);
    this.#itemColor = growU32(this.#itemColor);
    this.#itemDstX = growI32(this.#itemDstX);
    this.#itemDstY = growI32(this.#itemDstY);
    this.#itemPackW = growI32(this.#itemPackW);
    this.#itemKey = growF64(this.#itemKey);
    this.#itemAtlasX = growI32(this.#itemAtlasX);
    this.#itemAtlasY = growI32(this.#itemAtlasY);
    this.#itemAtlasLayer = growI32(this.#itemAtlasLayer);
    this.#itemCached = growU8(this.#itemCached);
    this.#itemCapacity = next;
  }

  #releaseResources(): void {
    if (this.textureArray) {
      this.gl.deleteTexture(this.textureArray);
      this.textureArray = null;
    }

    this.gl.deleteBuffer(this.instanceBuffer);
    this.gl.deleteVertexArray(this.vao);
    this.gl.deleteProgram(this.program);
    if (this.#atlasInstanceBuffer) {
      this.gl.deleteBuffer(this.#atlasInstanceBuffer);
      this.#atlasInstanceBuffer = null;
    }
    if (this.#atlasVao) {
      this.gl.deleteVertexArray(this.#atlasVao);
      this.#atlasVao = null;
    }
    if (this.#atlasProgram) {
      this.gl.deleteProgram(this.#atlasProgram);
      this.#atlasProgram = null;
    }
    this.#uploadCache.clear();
  }

  #handleContextLost = (event: Event): void => {
    event.preventDefault();
    this.#contextLost = true;
    this.#uploadCache.clear();
    this.textureArray = null;
    this.#atlasNeedsFullUpload = true;
    this.#atlasInstancesDirty = true;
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

function isRenderableImage(width: number, height: number, stride: number, bitmap: number): boolean {
  return width > 0 && height > 0 && (stride >= width || stride === 0) && bitmap > 0;
}

function createProgram(gl: WebGL2RenderingContext, vertexSource: string, fragmentSource: string): WebGLProgram {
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

function createShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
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

function createWebGL2Context(canvas: RenderCanvas): WebGL2RenderingContext | null {
  const context = canvas.getContext("webgl2", webglContextAttributes);
  return isWebGL2Context(context) ? context : null;
}

function isWebGL2Context(context: RenderingContext | null): context is WebGL2RenderingContext {
  return Boolean(context && "texImage3D" in context && "createVertexArray" in context);
}

function readGlIntegerLimit(gl: WebGL2RenderingContext, parameter: number, label: string): number {
  const value = gl.getParameter(parameter) as unknown;

  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`invalid WebGL2 limit ${label}`);
  }

  return value;
}

export function validateWebGL2TextureRequirements(
  limits: WebGL2TextureLimits,
  requirements: WebGL2TextureRequirements,
): void {
  const layers = requirements.layers ?? 1;

  if (!Number.isSafeInteger(requirements.width) || !Number.isSafeInteger(requirements.height) || requirements.width <= 0 || requirements.height <= 0) {
    throw new Error(`invalid WebGL2 texture size ${String(requirements.width)}x${String(requirements.height)}`);
  }

  if (!Number.isSafeInteger(layers) || layers <= 0) {
    throw new Error(`invalid WebGL2 texture layer count ${String(layers)}`);
  }

  if (requirements.width > limits.maxTextureSize || requirements.height > limits.maxTextureSize) {
    throw new Error(
      `ASS image mask ${String(requirements.width)}x${String(requirements.height)} exceeds WebGL2 MAX_TEXTURE_SIZE ${String(limits.maxTextureSize)}`,
    );
  }

  if (layers > limits.maxArrayTextureLayers) {
    throw new Error(
      `ASS image batch requires ${String(layers)} texture layers but WebGL2 supports ${String(limits.maxArrayTextureLayers)}`,
    );
  }
}

export function shouldUseDirectHeapUpload(uploadMode: TextureUploadMode, userAgent = runtimeUserAgent()): boolean {
  if (uploadMode === "direct") {
    return true;
  }

  if (uploadMode === "copy") {
    return false;
  }

  return !isFirefox(userAgent) && !isSafari(userAgent);
}

export function shouldRefreshHeapView(
  threadCount: number,
  userAgent = runtimeUserAgent(),
  supportsGrowableMemory = supportsGrowableWasmMemory(),
): boolean {
  return !isFirefox(userAgent) && !isSafari(userAgent) && (supportsGrowableMemory || threadCount > 1);
}

export function copyStrideRows(
  source: Uint8Array,
  sourceOffset: number,
  width: number,
  height: number,
  stride: number,
  target = new Uint8Array(width * height),
): Uint8Array {
  if (width <= 0 || height <= 0 || stride < width) {
    throw new Error(`invalid stride copy ${String(width)}x${String(height)} stride ${String(stride)}`);
  }

  const byteLength = width * height;

  if (target.byteLength < byteLength) {
    throw new Error(`stride copy target is too small for ${String(byteLength)} bytes`);
  }

  if (stride === width) {
    target.set(source.subarray(sourceOffset, sourceOffset + byteLength), 0);
    return target;
  }

  for (let row = 0; row < height; row += 1) {
    const sourceRowOffset = sourceOffset + row * stride;
    const targetRowOffset = row * width;
    target.set(source.subarray(sourceRowOffset, sourceRowOffset + width), targetRowOffset);
  }

  return target;
}

function isFirefox(userAgent: string): boolean {
  return userAgent.toLowerCase().includes("firefox");
}

function isSafari(userAgent: string): boolean {
  return /applewebkit\/[\d.]+ \(khtml, like gecko\)(?!.*(?:chrome|chromium|crios|fxios|edg)\/)/iu.test(userAgent.toLowerCase());
}

function supportsGrowableWasmMemory(): boolean {
  if (typeof WebAssembly !== "object" || typeof WebAssembly.Memory !== "function") {
    return false;
  }

  const memoryPrototype = WebAssembly.Memory.prototype as { toResizableBuffer?: unknown };
  return typeof memoryPrototype.toResizableBuffer === "function";
}

function runtimeUserAgent(): string {
  return typeof navigator === "undefined" ? "" : navigator.userAgent;
}
