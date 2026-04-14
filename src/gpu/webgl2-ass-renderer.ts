import { forEachAssImage } from "../wasm/ass-image";
import type { AssImageLayout } from "../wasm/layouts";
import type { WasmHeap } from "../wasm/memory";
import { colorMatrixFor, unpackAssColor, type SubtitleColorSpace, type VideoColorSpace } from "./color";

type RenderCanvas = OffscreenCanvas | HTMLCanvasElement;
export type TextureUploadMode = "auto" | "direct" | "copy";
export type ActiveTextureUploadMode = "direct" | "copy";

const textureArrayLayers = 64;
const maxInstances = 64;
const initialTextureSize = 64;
const webglContextAttributes: WebGLContextAttributes = {
  alpha: true,
  premultipliedAlpha: true,
  antialias: false,
  depth: false,
  stencil: false,
  preserveDrawingBuffer: false,
  desynchronized: true,
  powerPreference: "high-performance",
};

const vertexShaderSource = `#version 300 es
precision highp float;

const vec2 QUAD_POSITIONS[6] = vec2[6](
  vec2(0.0, 0.0),
  vec2(1.0, 0.0),
  vec2(0.0, 1.0),
  vec2(1.0, 0.0),
  vec2(1.0, 1.0),
  vec2(0.0, 1.0)
);

uniform vec2 u_resolution;

in vec4 a_dest_rect;
in vec4 a_color;
in float a_texture_layer;

flat out vec2 v_dest_xy;
flat out vec4 v_color;
flat out vec2 v_texture_size;
flat out float v_texture_layer;

void main() {
  vec2 quad_position = QUAD_POSITIONS[gl_VertexID];
  vec2 pixel_position = a_dest_rect.xy + quad_position * a_dest_rect.zw;
  vec2 clip_position = (pixel_position / u_resolution) * 2.0 - 1.0;
  clip_position.y = -clip_position.y;

  gl_Position = vec4(clip_position, 0.0, 1.0);
  v_dest_xy = a_dest_rect.xy;
  v_color = a_color;
  v_texture_size = a_dest_rect.zw;
  v_texture_layer = a_texture_layer;
}
`;

const fragmentShaderSource = `#version 300 es
precision highp float;
precision highp sampler2DArray;

uniform sampler2DArray u_texture_array;
uniform mat3 u_color_matrix;
uniform vec2 u_resolution;

flat in vec2 v_dest_xy;
flat in vec4 v_color;
flat in vec2 v_texture_size;
flat in float v_texture_layer;

out vec4 frag_color;

void main() {
  vec2 frag_position = vec2(gl_FragCoord.x, u_resolution.y - gl_FragCoord.y);
  vec2 local_position = frag_position - v_dest_xy;
  ivec2 texture_coord = ivec2(floor(local_position));
  ivec2 texture_size = ivec2(v_texture_size);

  if (texture_coord.x < 0 || texture_coord.y < 0 || texture_coord.x >= texture_size.x || texture_coord.y >= texture_size.y) {
    discard;
  }

  float mask = texelFetch(u_texture_array, ivec3(texture_coord, int(v_texture_layer)), 0).r;
  vec3 corrected_color = u_color_matrix * v_color.rgb;
  float color_alpha = 1.0 - v_color.a;
  float alpha = color_alpha * mask;

  frag_color = vec4(corrected_color * alpha, alpha);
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
}

export class WebGL2AssRenderer {
  readonly canvas: RenderCanvas;
  readonly gl: WebGL2RenderingContext;
  readonly program: WebGLProgram;
  readonly vao: WebGLVertexArrayObject;
  readonly textureArray: WebGLTexture;
  readonly destRectBuffer: WebGLBuffer;
  readonly colorBuffer: WebGLBuffer;
  readonly textureLayerBuffer: WebGLBuffer;
  readonly textureLimits: WebGL2TextureLimits;
  readonly destRectData = new Float32Array(maxInstances * 4);
  readonly colorData = new Float32Array(maxInstances * 4);
  readonly textureLayerData = new Float32Array(maxInstances);
  readonly colorScratch = new Float32Array(4);
  readonly uniforms: {
    readonly resolution: WebGLUniformLocation;
    readonly textureArray: WebGLUniformLocation;
    readonly colorMatrix: WebGLUniformLocation;
  };
  textureWidth = initialTextureSize;
  textureHeight = initialTextureSize;
  #uploadScratch = new Uint8Array(0);
  #directHeapUpload: boolean;
  #refreshHeapView: boolean;
  #scheduledResize: { width: number; height: number } | undefined;
  #destroyed = false;

  constructor(options: WebGL2AssRendererOptions) {
    this.canvas = options.canvas;
    this.canvas.width = options.width;
    this.canvas.height = options.height;
    this.#directHeapUpload = shouldUseDirectHeapUpload(options.uploadMode ?? "auto");
    this.#refreshHeapView = shouldRefreshHeapView(options.threadCount ?? 1);

    const gl = createWebGL2Context(options.canvas);

    if (!gl) {
      throw new Error("WebGL2 context unavailable");
    }

    this.gl = gl;
    this.program = createProgram(gl, vertexShaderSource, fragmentShaderSource);
    this.uniforms = {
      resolution: requireLocation(gl.getUniformLocation(this.program, "u_resolution"), "u_resolution"),
      textureArray: requireLocation(gl.getUniformLocation(this.program, "u_texture_array"), "u_texture_array"),
      colorMatrix: requireLocation(gl.getUniformLocation(this.program, "u_color_matrix"), "u_color_matrix"),
    };
    this.vao = requireResource(gl.createVertexArray(), "vertex array");
    this.destRectBuffer = requireResource(gl.createBuffer(), "dest rect buffer");
    this.colorBuffer = requireResource(gl.createBuffer(), "color buffer");
    this.textureLayerBuffer = requireResource(gl.createBuffer(), "texture layer buffer");
    this.textureArray = requireResource(gl.createTexture(), "texture array");
    this.textureLimits = {
      maxTextureSize: readGlIntegerLimit(gl, gl.MAX_TEXTURE_SIZE, "MAX_TEXTURE_SIZE"),
      maxArrayTextureLayers: readGlIntegerLimit(gl, gl.MAX_ARRAY_TEXTURE_LAYERS, "MAX_ARRAY_TEXTURE_LAYERS"),
    };
    validateWebGL2TextureRequirements(this.textureLimits, {
      width: initialTextureSize,
      height: initialTextureSize,
      layers: textureArrayLayers,
    });

    this.configureState();
    this.configureVertexArray();
    this.allocateTextureArray(initialTextureSize, initialTextureSize);
  }

  get uploadMode(): ActiveTextureUploadMode {
    return this.#directHeapUpload ? "direct" : "copy";
  }

  resize(width: number, height: number): void {
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
      throw new Error(`invalid WebGL2 renderer size ${String(width)}x${String(height)}`);
    }

    this.#scheduledResize = { width, height };
  }

  setUploadMode(uploadMode: TextureUploadMode): void {
    this.#directHeapUpload = shouldUseDirectHeapUpload(uploadMode);
  }

  setColorMatrix(subtitleColorSpace?: SubtitleColorSpace | null, videoColorSpace?: VideoColorSpace | null): void {
    this.gl.useProgram(this.program);
    this.gl.uniformMatrix3fv(this.uniforms.colorMatrix, false, colorMatrixFor(subtitleColorSpace, videoColorSpace));
  }

  render(heap: WasmHeap, layout: AssImageLayout, head: number, imageCount: number): void {
    if (this.#destroyed) {
      throw new Error("WebGL2 ASS renderer is destroyed");
    }

    const heapView = this.#refreshHeapView ? heap.freshU8() : heap.u8;

    this.applyResizeOrClear();

    if (head === 0 || imageCount === 0) {
      return;
    }

    this.gl.bindTexture(this.gl.TEXTURE_2D_ARRAY, this.textureArray);

    let instanceCount = 0;

    const flush = (): void => {
      if (instanceCount === 0) {
        return;
      }

      this.drawBatch(instanceCount);
      instanceCount = 0;
    };

    forEachAssImage(heap, layout, head, imageCount, (_pointer, w, h, stride, bitmap, color, dstX, dstY) => {
      if (!isRenderableImage(w, h, stride, bitmap)) {
        return;
      }

      const requiredBytes = stride * (h - 1) + w;
      heap.assertRange(bitmap, requiredBytes);

      if (w > this.textureWidth || h > this.textureHeight) {
        flush();
        this.ensureTextureSize(
          growTextureDimension(this.textureWidth, w, this.textureLimits.maxTextureSize),
          growTextureDimension(this.textureHeight, h, this.textureLimits.maxTextureSize),
        );
        this.gl.bindTexture(this.gl.TEXTURE_2D_ARRAY, this.textureArray);
      }

      const layer = instanceCount;

      this.uploadMask(heapView, bitmap, w, h, stride, layer);
      this.writeInstance(instanceCount, w, h, color, dstX, dstY, layer);
      instanceCount += 1;

      if (instanceCount === maxInstances || instanceCount === textureArrayLayers) {
        flush();
      }
    });

    flush();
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

    this.gl.deleteTexture(this.textureArray);
    this.gl.deleteBuffer(this.destRectBuffer);
    this.gl.deleteBuffer(this.colorBuffer);
    this.gl.deleteBuffer(this.textureLayerBuffer);
    this.gl.deleteVertexArray(this.vao);
    this.gl.deleteProgram(this.program);
    this.#destroyed = true;
  }

  private configureState(): void {
    this.gl.useProgram(this.program);
    this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    this.gl.clearColor(0, 0, 0, 0);
    this.gl.disable(this.gl.DEPTH_TEST);
    this.gl.disable(this.gl.STENCIL_TEST);
    this.gl.enable(this.gl.BLEND);
    this.gl.blendFuncSeparate(this.gl.ONE, this.gl.ONE_MINUS_SRC_ALPHA, this.gl.ONE, this.gl.ONE_MINUS_SRC_ALPHA);
    this.gl.pixelStorei(this.gl.UNPACK_ALIGNMENT, 1);
    this.gl.activeTexture(this.gl.TEXTURE0);
    this.gl.uniform1i(this.uniforms.textureArray, 0);
    this.gl.uniform2f(this.uniforms.resolution, this.canvas.width, this.canvas.height);
    this.gl.uniformMatrix3fv(this.uniforms.colorMatrix, false, colorMatrixFor());
  }

  private configureVertexArray(): void {
    this.gl.bindVertexArray(this.vao);
    configureInstanceAttribute(this.gl, this.program, this.destRectBuffer, "a_dest_rect", 4);
    configureInstanceAttribute(this.gl, this.program, this.colorBuffer, "a_color", 4);
    configureInstanceAttribute(this.gl, this.program, this.textureLayerBuffer, "a_texture_layer", 1);
    this.gl.bindVertexArray(null);
  }

  private allocateTextureArray(width: number, height: number): void {
    this.textureWidth = width;
    this.textureHeight = height;
    this.gl.bindTexture(this.gl.TEXTURE_2D_ARRAY, this.textureArray);
    this.gl.texImage3D(
      this.gl.TEXTURE_2D_ARRAY,
      0,
      this.gl.R8,
      width,
      height,
      textureArrayLayers,
      0,
      this.gl.RED,
      this.gl.UNSIGNED_BYTE,
      null,
    );
    this.gl.texParameteri(this.gl.TEXTURE_2D_ARRAY, this.gl.TEXTURE_MIN_FILTER, this.gl.NEAREST);
    this.gl.texParameteri(this.gl.TEXTURE_2D_ARRAY, this.gl.TEXTURE_MAG_FILTER, this.gl.NEAREST);
    this.gl.texParameteri(this.gl.TEXTURE_2D_ARRAY, this.gl.TEXTURE_WRAP_S, this.gl.CLAMP_TO_EDGE);
    this.gl.texParameteri(this.gl.TEXTURE_2D_ARRAY, this.gl.TEXTURE_WRAP_T, this.gl.CLAMP_TO_EDGE);
  }

  private applyResizeOrClear(): void {
    if (this.#scheduledResize) {
      this.canvas.width = this.#scheduledResize.width;
      this.canvas.height = this.#scheduledResize.height;
      this.#scheduledResize = undefined;
      this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      this.gl.uniform2f(this.uniforms.resolution, this.canvas.width, this.canvas.height);
    }

    this.gl.clear(this.gl.COLOR_BUFFER_BIT);
  }

  private ensureTextureSize(width: number, height: number): void {
    if (width > this.textureWidth || height > this.textureHeight) {
      validateWebGL2TextureRequirements(this.textureLimits, { width, height, layers: textureArrayLayers });
      this.allocateTextureArray(width, height);
    }
  }

  private uploadMask(heap: Uint8Array, bitmap: number, width: number, height: number, stride: number, layer: number): void {
    if (!this.#directHeapUpload) {
      this.uploadMaskCopy(heap, bitmap, width, height, stride, layer);
      return;
    }

    this.gl.pixelStorei(this.gl.UNPACK_ROW_LENGTH, stride);
    this.gl.texSubImage3D(
      this.gl.TEXTURE_2D_ARRAY,
      0,
      0,
      0,
      layer,
      width,
      height,
      1,
      this.gl.RED,
      this.gl.UNSIGNED_BYTE,
      heap,
      bitmap,
    );
    this.gl.pixelStorei(this.gl.UNPACK_ROW_LENGTH, 0);
  }

  private uploadMaskCopy(heap: Uint8Array, bitmap: number, width: number, height: number, stride: number, layer: number): void {
    const byteLength = width * height;

    if (this.#uploadScratch.byteLength < byteLength) {
      this.#uploadScratch = new Uint8Array(byteLength);
    }

    copyStrideRows(heap, bitmap, width, height, stride, this.#uploadScratch);

    this.gl.pixelStorei(this.gl.UNPACK_ROW_LENGTH, 0);
    this.gl.texSubImage3D(
      this.gl.TEXTURE_2D_ARRAY,
      0,
      0,
      0,
      layer,
      width,
      height,
      1,
      this.gl.RED,
      this.gl.UNSIGNED_BYTE,
      this.#uploadScratch,
    );
  }

  private writeInstance(instance: number, width: number, height: number, color: number, dstX: number, dstY: number, layer: number): void {
    const rectOffset = instance * 4;
    this.destRectData[rectOffset] = dstX;
    this.destRectData[rectOffset + 1] = dstY;
    this.destRectData[rectOffset + 2] = width;
    this.destRectData[rectOffset + 3] = height;
    unpackAssColor(color, this.colorScratch);
    this.colorData.set(this.colorScratch, rectOffset);
    this.textureLayerData[instance] = layer;
  }

  private drawBatch(instanceCount: number): void {
    this.gl.useProgram(this.program);
    this.gl.bindVertexArray(this.vao);
    this.gl.bindBuffer(this.gl.ARRAY_BUFFER, this.destRectBuffer);
    this.gl.bufferData(this.gl.ARRAY_BUFFER, this.destRectData.subarray(0, instanceCount * 4), this.gl.DYNAMIC_DRAW);
    this.gl.bindBuffer(this.gl.ARRAY_BUFFER, this.colorBuffer);
    this.gl.bufferData(this.gl.ARRAY_BUFFER, this.colorData.subarray(0, instanceCount * 4), this.gl.DYNAMIC_DRAW);
    this.gl.bindBuffer(this.gl.ARRAY_BUFFER, this.textureLayerBuffer);
    this.gl.bufferData(this.gl.ARRAY_BUFFER, this.textureLayerData.subarray(0, instanceCount), this.gl.DYNAMIC_DRAW);
    this.gl.drawArraysInstanced(this.gl.TRIANGLES, 0, 6, instanceCount);
    this.gl.bindVertexArray(null);
  }
}

function isRenderableImage(width: number, height: number, stride: number, bitmap: number): boolean {
  return width > 0 && height > 0 && stride >= width && bitmap > 0;
}

function growTextureDimension(current: number, required: number, limit: number): number {
  if (required <= current) {
    return current;
  }

  const doubled = current <= Math.floor(limit / 2) ? current * 2 : limit;
  return Math.max(required, Math.min(doubled, limit));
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

function configureInstanceAttribute(
  gl: WebGL2RenderingContext,
  program: WebGLProgram,
  buffer: WebGLBuffer,
  name: string,
  size: number,
): void {
  const location = gl.getAttribLocation(program, name);

  if (location < 0) {
    throw new Error(`missing shader attribute ${name}`);
  }

  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.enableVertexAttribArray(location);
  gl.vertexAttribPointer(location, size, gl.FLOAT, false, 0, 0);
  gl.vertexAttribDivisor(location, 1);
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
