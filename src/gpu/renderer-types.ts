import type { AssImageLayout } from "../wasm/layouts";
import type { WasmHeap } from "../wasm/memory";
import type { SubtitleColorSpace, VideoColorSpace } from "./color";

export type RenderBackend = "auto" | "webgpu" | "webgl2" | "webgl1" | "canvas2d";
export type ActiveRenderBackend = "webgpu" | "webgl2" | "webgl1" | "canvas2d";
export type TextureUploadMode = "auto" | "direct" | "copy";
export type ActiveTextureUploadMode = "direct" | "copy";
export type WasmVariant = "auto" | "simd-mt" | "simd-st" | "baseline-st";
export type ActiveWasmVariant = "simd-mt" | "simd-st" | "baseline-st";
export type ExecutionMode = "auto" | "worker-direct" | "worker-bitmap" | "worker-main-canvas" | "main-thread";
export type ActiveExecutionMode = "worker-direct" | "worker-bitmap" | "worker-main-canvas" | "main-thread";

export interface PackedAtlasResult {
  readonly status: number;
  readonly instanceCount: number;
  readonly instancesPtr: number;
  readonly bufferPtr: number;
  readonly width: number;
  readonly height: number;
  readonly pages: number;
  readonly pixelsChanged: boolean;
  readonly instancesChanged: boolean;
  readonly dirtyBandCount: number;
  readonly dirtyBandsPtr: number;
  readonly reusedStatic: boolean;
}

export interface RgbaDirtyResult {
  readonly bufferPtr: number;
  readonly dirtyX0: number;
  readonly dirtyY0: number;
  readonly dirtyX1: number;
  readonly dirtyY1: number;
  readonly hasContent: boolean;
  readonly hadPrevious: boolean;
}

export interface MissingFontEntry {
  readonly family: string;
  readonly codepoint: number;
  readonly bold: number;
  readonly italic: number;
  readonly stage: number;
}

export interface AssSurfaceRenderer {
  readonly backend: ActiveRenderBackend;
  readonly uploadMode: ActiveTextureUploadMode;
  readonly maxTextureSize?: number;
  readonly maxArrayTextureLayers?: number;
  resize(width: number, height: number): void;
  setUploadMode(uploadMode: TextureUploadMode): void;
  setColorMatrix(subtitleColorSpace?: SubtitleColorSpace | null, videoColorSpace?: VideoColorSpace | null, fullRange?: boolean): void;
  render(heap: WasmHeap, layout: AssImageLayout, head: number, imageCount: number, changed?: number): void;
  renderAtlas?(heap: WasmHeap, atlas: PackedAtlasResult): boolean;
  renderRgbaDirty?(heap: WasmHeap, rgba: RgbaDirtyResult, canvasWidth: number, canvasHeight: number): boolean;
  transferToImageBitmap(): ImageBitmap;
  destroy(): void;
}
