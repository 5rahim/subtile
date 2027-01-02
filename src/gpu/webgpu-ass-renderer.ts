import { colorTransformFor, identityColorTransform, type ColorTransform, type SubtitleColorSpace, type VideoColorSpace } from "./color";
import type { ActiveTextureUploadMode, AssSurfaceRenderer, PackedAtlasResult } from "./renderer-types";
import type { WasmHeap } from "../wasm/memory";

type RenderCanvas = OffscreenCanvas | HTMLCanvasElement;

interface WebGpuAdapterLike {
  readonly info?: { readonly isFallbackAdapter?: boolean };
  requestDevice(): Promise<WebGpuDeviceLike>;
}

interface WebGpuNavigatorLike {
  requestAdapter(options?: { readonly powerPreference?: string }): Promise<WebGpuAdapterLike | null>;
  getPreferredCanvasFormat(): string;
}

interface WebGpuBufferLike {
  destroy(): void;
}

interface WebGpuTextureLike {
  createView(descriptor?: { readonly dimension?: string }): unknown;
  destroy(): void;
}

interface WebGpuPassLike {
  setPipeline(pipeline: unknown): void;
  setBindGroup(index: number, bindGroup: unknown): void;
  setVertexBuffer(slot: number, buffer: WebGpuBufferLike): void;
  draw(vertexCount: number, instanceCount: number): void;
  end(): void;
}

interface WebGpuEncoderLike {
  beginRenderPass(descriptor: unknown): WebGpuPassLike;
  finish(): unknown;
}

interface WebGpuDeviceLike {
  readonly limits: { readonly maxTextureDimension2D?: number; readonly maxTextureArrayLayers?: number };
  readonly lost: Promise<unknown>;
  readonly queue: {
    writeBuffer(buffer: WebGpuBufferLike, offset: number, data: ArrayBufferView, dataOffset?: number, size?: number): void;
    writeTexture(dst: unknown, data: ArrayBufferView, layout: unknown, size: unknown): void;
    submit(commands: readonly unknown[]): void;
  };
  createShaderModule(descriptor: { readonly code: string }): unknown;
  createBuffer(descriptor: { readonly size: number; readonly usage: number }): WebGpuBufferLike;
  createTexture(descriptor: { readonly size: unknown; readonly format: string; readonly usage: number }): WebGpuTextureLike;
  createBindGroupLayout(descriptor: unknown): unknown;
  createPipelineLayout(descriptor: unknown): unknown;
  createBindGroup(descriptor: unknown): unknown;
  createRenderPipeline(descriptor: unknown): unknown;
  createCommandEncoder(): WebGpuEncoderLike;
  destroy(): void;
}

interface WebGpuContextLike {
  configure(config: { readonly device: WebGpuDeviceLike; readonly format: string; readonly alphaMode: string }): void;
  getCurrentTexture(): WebGpuTextureLike;
}

const gpuBufferUsageVertex = 0x0020;
const gpuBufferUsageUniform = 0x0040;
const gpuBufferUsageCopyDst = 0x0008;
const gpuTextureUsageCopyDst = 0x0002;
const gpuTextureUsageBinding = 0x0004;
const gpuShaderStageVertex = 0x0001;
const gpuShaderStageFragment = 0x0002;

const atlasInstanceStride = 32;
const colorMatrixOffset = 16;
const colorOffsetOffset = 64;
const uniformBufferBytes = 80;

const webgpuShaderSource = `
struct FrameUniforms {
  viewport: vec2f,
  _pad0: vec2f,
  rgbMatrix: mat3x3<f32>,
  rgbBias: vec3f,
  _pad1: f32,
}

@group(0) @binding(0) var<uniform> frame: FrameUniforms;
@group(0) @binding(1) var maskArray: texture_2d_array<f32>;

struct VsOut {
  @builtin(position) position: vec4f,
  @location(0) maskUv: vec2f,
  @location(1) @interpolate(flat) maskPage: i32,
  @location(2) @interpolate(flat) premultColor: vec4f,
}

@vertex
fn vertexMain(
  @builtin(vertex_index) vertexIndex: u32,
  @location(0) frameRect: vec4i,
  @location(1) atlasOrigin: vec3i,
  @location(2) packedRgba: u32
) -> VsOut {
  var out: VsOut;
  let corner = vec2f(f32(vertexIndex & 1u), f32((vertexIndex >> 1u) & 1u));
  let rect = vec4f(frameRect);
  let screenPx = rect.xy + corner * rect.zw;
  let ndc = vec2f(
    (screenPx.x * 2.0) / frame.viewport.x - 1.0,
    1.0 - (screenPx.y * 2.0) / frame.viewport.y
  );
  out.position = vec4f(ndc, 0.0, 1.0);
  out.maskUv = vec2f(atlasOrigin.xy) + corner * rect.zw;
  out.maskPage = atlasOrigin.z;
  let r = f32((packedRgba >> 24u) & 255u) / 255.0;
  let g = f32((packedRgba >> 16u) & 255u) / 255.0;
  let b = f32((packedRgba >> 8u) & 255u) / 255.0;
  let opacity = 1.0 - f32(packedRgba & 255u) / 255.0;
  let adjusted = clamp(frame.rgbMatrix * vec3f(r, g, b) + frame.rgbBias, vec3f(0.0), vec3f(1.0));
  out.premultColor = vec4f(adjusted * opacity, opacity);
  return out;
}

@fragment
fn fragmentMain(in: VsOut) -> @location(0) vec4f {
  let mask = select(textureLoad(maskArray, vec2i(in.maskUv), max(in.maskPage, 0), 0).r, 1.0, in.maskPage < 0);
  return in.premultColor * mask;
}
`;

export interface WebGPUAssRendererOptions {
  readonly canvas: RenderCanvas;
  readonly width: number;
  readonly height: number;
  readonly onContextRestored?: () => void;
}

export class WebGPUAssRenderer implements AssSurfaceRenderer {
  readonly backend = "webgpu" as const;
  readonly uploadMode: ActiveTextureUploadMode = "copy";
  readonly canvas: RenderCanvas;
  readonly maxTextureSize: number;
  readonly maxArrayTextureLayers: number;

  readonly #device: WebGpuDeviceLike;
  readonly #context: WebGpuContextLike;
  readonly #format: string;
  readonly #pipeline: unknown;
  readonly #uniformBuffer: WebGpuBufferLike;
  readonly #bindGroupLayout: unknown;
  #bindGroup: unknown = null;
  #atlasTexture: WebGpuTextureLike | null = null;
  #instanceBuffer: WebGpuBufferLike | null = null;
  #instanceCapacity = 0;
  #atlasWidth = 0;
  #atlasHeight = 0;
  #atlasDepth = 0;
  #needsFullUpload = true;
  #instancesDirty = true;
  #wasEmpty = false;
  #colorTransform: ColorTransform = identityColorTransform;
  #uniformData = new Float32Array(uniformBufferBytes / 4);
  #bandScratch = new Uint8Array(0);
  #instanceScratch = new Uint8Array(0);
  #destroyed = false;
  readonly #onContextRestored?: () => void;

  private constructor(
    options: WebGPUAssRendererOptions,
    device: WebGpuDeviceLike,
    context: WebGpuContextLike,
    format: string,
  ) {
    this.canvas = options.canvas;
    this.canvas.width = options.width;
    this.canvas.height = options.height;
    this.#device = device;
    this.#context = context;
    this.#format = format;
    this.#onContextRestored = options.onContextRestored;
    this.maxTextureSize = Math.min(device.limits.maxTextureDimension2D ?? 4096, 8192);
    this.maxArrayTextureLayers = Math.min(device.limits.maxTextureArrayLayers ?? 64, 256);

    context.configure({ device, format, alphaMode: "premultiplied" });

    const shaderModule = device.createShaderModule({ code: webgpuShaderSource });
    this.#uniformBuffer = device.createBuffer({
      size: uniformBufferBytes,
      usage: gpuBufferUsageUniform | gpuBufferUsageCopyDst,
    });
    this.#bindGroupLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: gpuShaderStageVertex, buffer: { type: "uniform" } },
        { binding: 1, visibility: gpuShaderStageFragment, texture: { sampleType: "unfilterable-float", viewDimension: "2d-array" } },
      ],
    });
    this.#pipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.#bindGroupLayout] }),
      vertex: {
        module: shaderModule,
        entryPoint: "vertexMain",
        buffers: [
          {
            arrayStride: atlasInstanceStride,
            stepMode: "instance",
            attributes: [
              { shaderLocation: 0, offset: 0, format: "sint32x4" },
              { shaderLocation: 1, offset: 16, format: "sint32x3" },
              { shaderLocation: 2, offset: 28, format: "uint32" },
            ],
          },
        ],
      },
      fragment: {
        module: shaderModule,
        entryPoint: "fragmentMain",
        targets: [
          {
            format,
            blend: {
              color: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
              alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
            },
          },
        ],
      },
      primitive: { topology: "triangle-strip" },
    });

    void device.lost.then(() => {
      if (!this.#destroyed) {
        this.#needsFullUpload = true;
        this.#instancesDirty = true;
        this.#onContextRestored?.();
      }
    });

    this.#writeUniforms();
  }

  static async create(options: WebGPUAssRendererOptions): Promise<WebGPUAssRenderer> {
    const gpu = (globalThis as { navigator?: { gpu?: WebGpuNavigatorLike } }).navigator?.gpu;
    if (!gpu) {
      throw new Error("WebGPU unavailable");
    }

    const adapter = await gpu.requestAdapter();
    if (!adapter) {
      throw new Error("WebGPU adapter unavailable");
    }

    if (adapter.info?.isFallbackAdapter) {
      throw new Error("WebGPU returned a software fallback adapter");
    }

    const device = await adapter.requestDevice();
    const rawContext = options.canvas.getContext("webgpu");
    if (!rawContext || !("configure" in rawContext) || !("getCurrentTexture" in rawContext)) {
      device.destroy();
      throw new Error("WebGPU canvas context unavailable");
    }

    const format = gpu.getPreferredCanvasFormat();
    return new WebGPUAssRenderer(options, device, rawContext as unknown as WebGpuContextLike, format);
  }

  resize(width: number, height: number): void {
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
      throw new Error(`invalid WebGPU renderer size ${String(width)}x${String(height)}`);
    }

    if (this.canvas.width === width && this.canvas.height === height) {
      return;
    }

    this.canvas.width = width;
    this.canvas.height = height;
    this.#context.configure({ device: this.#device, format: this.#format, alphaMode: "premultiplied" });
    this.#writeUniforms();
  }

  setUploadMode(): void {
    return undefined;
  }

  setColorMatrix(subtitleColorSpace?: SubtitleColorSpace | null, videoColorSpace?: VideoColorSpace | null, fullRange = false): void {
    this.#colorTransform = colorTransformFor(subtitleColorSpace, videoColorSpace, fullRange);
    this.#writeUniforms();
  }

  render(): void {
    throw new Error("WebGPUAssRenderer requires C-side packed atlas rendering");
  }

  renderAtlas(heap: WasmHeap, atlas: PackedAtlasResult): boolean {
    if (this.#destroyed) {
      throw new Error("WebGPU ASS renderer is destroyed");
    }

    if (atlas.instanceCount === 0 || atlas.pages === 0 || atlas.width <= 0 || atlas.height <= 0) {
      if (!this.#wasEmpty) {
        const encoder = this.#device.createCommandEncoder();
        const pass = encoder.beginRenderPass({
          colorAttachments: [
            {
              view: this.#context.getCurrentTexture().createView(),
              loadOp: "clear",
              storeOp: "store",
              clearValue: { r: 0, g: 0, b: 0, a: 0 },
            },
          ],
        });
        pass.end();
        this.#device.queue.submit([encoder.finish()]);
        this.#wasEmpty = true;
      }
      return true;
    }

    this.#wasEmpty = false;
    const heapView = heap.u8;
    const pageBytes = atlas.width * atlas.height;
    const totalAtlasBytes = pageBytes * atlas.pages;
    const instanceBytes = atlas.instanceCount * atlasInstanceStride;

    if (atlas.bufferPtr + totalAtlasBytes > heapView.byteLength || atlas.instancesPtr + instanceBytes > heapView.byteLength) {
      return false;
    }

    if (!this.#atlasTexture || atlas.width > this.#atlasWidth || atlas.height > this.#atlasHeight || atlas.pages > this.#atlasDepth) {
      this.#atlasTexture?.destroy();
      this.#atlasWidth = atlas.width;
      this.#atlasHeight = atlas.height;
      this.#atlasDepth = atlas.pages;
      this.#atlasTexture = this.#device.createTexture({
        size: { width: atlas.width, height: atlas.height, depthOrArrayLayers: atlas.pages },
        format: "r8unorm",
        usage: gpuTextureUsageBinding | gpuTextureUsageCopyDst,
      });
      this.#bindGroup = this.#device.createBindGroup({
        layout: this.#bindGroupLayout,
        entries: [
          { binding: 0, resource: { buffer: this.#uniformBuffer } },
          { binding: 1, resource: this.#atlasTexture.createView({ dimension: "2d-array" }) },
        ],
      });
      this.#needsFullUpload = true;
    }

    if (this.#needsFullUpload || atlas.pixelsChanged) {
      if (!this.#needsFullUpload && atlas.dirtyBandCount > 0 && atlas.dirtyBandsPtr > 0) {
        const i32 = heap.i32;
        const bandBase = atlas.dirtyBandsPtr >> 2;
        for (let b = 0; b < atlas.dirtyBandCount; b += 1) {
          const page = i32[bandBase + b * 3] ?? 0;
          const y = i32[bandBase + b * 3 + 1] ?? 0;
          const h = i32[bandBase + b * 3 + 2] ?? 0;
          if (h <= 0 || page < 0 || page >= atlas.pages || y < 0 || y + h > atlas.height) continue;
          const offset = atlas.bufferPtr + page * pageBytes + y * atlas.width;
          const { data, bytesPerRow } = this.#copyTextureRows(heapView, offset, atlas.width, h, 1);
          this.#device.queue.writeTexture(
            { texture: this.#atlasTexture, origin: { x: 0, y, z: page } },
            data,
            { bytesPerRow, rowsPerImage: h },
            { width: atlas.width, height: h, depthOrArrayLayers: 1 },
          );
        }
      } else {
        const { data, bytesPerRow } = this.#copyTextureRows(heapView, atlas.bufferPtr, atlas.width, atlas.height, atlas.pages);
        this.#device.queue.writeTexture(
          { texture: this.#atlasTexture, origin: { x: 0, y: 0, z: 0 } },
          data,
          { bytesPerRow, rowsPerImage: atlas.height },
          { width: atlas.width, height: atlas.height, depthOrArrayLayers: atlas.pages },
        );
      }
      this.#needsFullUpload = false;
    }

    if (!this.#instanceBuffer || atlas.instanceCount > this.#instanceCapacity) {
      this.#instanceBuffer?.destroy();
      this.#instanceCapacity = Math.max(atlas.instanceCount, this.#instanceCapacity * 2, 256);
      this.#instanceBuffer = this.#device.createBuffer({
        size: this.#instanceCapacity * atlasInstanceStride,
        usage: gpuBufferUsageVertex | gpuBufferUsageCopyDst,
      });
      this.#instancesDirty = true;
    }

    if (this.#instancesDirty || atlas.instancesChanged) {
      const inst = this.#copyToScratch(heapView, atlas.instancesPtr, instanceBytes, true);
      this.#device.queue.writeBuffer(this.#instanceBuffer, 0, inst, 0, instanceBytes);
      this.#instancesDirty = false;
    }

    if (!this.#bindGroup) {
      return false;
    }

    const encoder = this.#device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: this.#context.getCurrentTexture().createView(),
          loadOp: "clear",
          storeOp: "store",
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
        },
      ],
    });
    pass.setPipeline(this.#pipeline);
    pass.setBindGroup(0, this.#bindGroup);
    pass.setVertexBuffer(0, this.#instanceBuffer);
    pass.draw(4, atlas.instanceCount);
    pass.end();
    this.#device.queue.submit([encoder.finish()]);
    return true;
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

    this.#destroyed = true;
    this.#atlasTexture?.destroy();
    this.#instanceBuffer?.destroy();
    this.#uniformBuffer.destroy();
    this.#device.destroy();
  }

  #copyTextureRows(
    src: Uint8Array,
    offset: number,
    width: number,
    height: number,
    layers: number,
  ): { data: Uint8Array<ArrayBuffer>; bytesPerRow: number } {
    const needsPadding = (width & 255) !== 0 && (height > 1 || layers > 1);
    if (!needsPadding) {
      return { data: this.#copyToScratch(src, offset, width * height * layers, false), bytesPerRow: width };
    }

    const bytesPerRow = (width + 255) & ~255;
    const totalRows = height * layers;
    const needed = bytesPerRow * totalRows;
    if (this.#bandScratch.byteLength < needed) {
      this.#bandScratch = new Uint8Array(needed);
    }

    const dst = this.#bandScratch;
    for (let row = 0; row < totalRows; row += 1) {
      const srcStart = offset + row * width;
      dst.set(src.subarray(srcStart, srcStart + width), row * bytesPerRow);
    }
    return { data: dst.subarray(0, needed), bytesPerRow };
  }

  #copyToScratch(src: Uint8Array, offset: number, length: number, forInstances: boolean): Uint8Array<ArrayBuffer> {
    let scratch = forInstances ? this.#instanceScratch : this.#bandScratch;
    if (scratch.byteLength < length) {
      scratch = new Uint8Array(length);
      if (forInstances) {
        this.#instanceScratch = scratch;
      } else {
        this.#bandScratch = scratch;
      }
    }
    scratch.set(src.subarray(offset, offset + length), 0);
    return scratch.subarray(0, length);
  }

  #writeUniforms(): void {
    const u = this.#uniformData;
    const m = this.#colorTransform.matrix;
    const o = this.#colorTransform.offset;
    u[0] = this.canvas.width;
    u[1] = this.canvas.height;
    u[2] = 0;
    u[3] = 0;
    const mBase = colorMatrixOffset / 4;
    u[mBase] = m[0] ?? 1; u[mBase + 1] = m[1] ?? 0; u[mBase + 2] = m[2] ?? 0; u[mBase + 3] = 0;
    u[mBase + 4] = m[3] ?? 0; u[mBase + 5] = m[4] ?? 1; u[mBase + 6] = m[5] ?? 0; u[mBase + 7] = 0;
    u[mBase + 8] = m[6] ?? 0; u[mBase + 9] = m[7] ?? 0; u[mBase + 10] = m[8] ?? 1; u[mBase + 11] = 0;
    const oBase = colorOffsetOffset / 4;
    u[oBase] = o[0] ?? 0; u[oBase + 1] = o[1] ?? 0; u[oBase + 2] = o[2] ?? 0; u[oBase + 3] = 0;
    this.#device.queue.writeBuffer(this.#uniformBuffer, 0, u);
  }
}
