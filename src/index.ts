export type {
  BrowserCapabilities,
  CapabilityGate,
  CapabilityKey,
  CapabilityProbeEnvironment,
  CapabilitySummary,
  RuntimePlan,
} from "./runtime/capabilities";
export { createCapabilitySummary, detectCapabilities, requiredCapabilityKeys, resolveRuntimePlan } from "./runtime/capabilities";
export { MainThreadSubtileRenderer } from "./runtime/main-thread-renderer";
export { colorMatrixFor, colorTransformFor, identityColorMatrix, identityColorOffset, identityColorTransform, subtitleColorSpaceFromLibass, unpackAssColor } from "./gpu/color";
export { assColorToPremultipliedSource, assMaskSourceAlpha, compositeAssImagePixel, premultipliedToStraight, straightToPremultiplied, unpackAssColorBytes } from "./gpu/compositing";
export { extractAssFontNames, FontRegistry, normalizeFontName } from "./fonts/font-registry";
export { collectCodepoints, matchFontSubsets, normalizeFontSource, parseUnicodeRange } from "./fonts/font-subsets";
export type { AvailableFontEntry, FontSourceBytes, FontSubsetDescriptor, UnicodeRange } from "./fonts/font-subsets";
export { Canvas2DAssRenderer } from "./gpu/canvas2d-ass-renderer";
export { align16, computeAtlasSourceKey, computeTargetAtlasSize, packAtlasPosition, shouldUsePackedAtlas, SkylineAtlas, unpackAtlasLayer, unpackAtlasX, unpackAtlasY } from "./gpu/skyline-atlas";
export { WebGL1AssRenderer } from "./gpu/webgl1-ass-renderer";
export { copyStrideRows, shouldRefreshHeapView, shouldUseDirectHeapUpload, validateWebGL2TextureRequirements, WebGL2AssRenderer } from "./gpu/webgl2-ass-renderer";
export { WebGPUAssRenderer } from "./gpu/webgpu-ass-renderer";
export { createSubtileWorker, SubtileRendererController } from "./worker/controller";
export { computeSubtileRenderSize, computeVideoDisplayRect, isLateVideoFrame, isVideoRepaintDiscontinuity, SubtileVideoRenderer, videoColorSpaceFromMatrix } from "./video/subtile-video-renderer";
export type { VideoDisplayRect } from "./video/subtile-video-renderer";
export type { ColorTransform, SubtitleColorSpace, VideoColorSpace } from "./gpu/color";
export type { PremultipliedRgbaByteColor, RgbaByteColor } from "./gpu/compositing";
export type {
  ActiveExecutionMode,
  ActiveRenderBackend,
  ActiveTextureUploadMode,
  ActiveWasmVariant,
  AssSurfaceRenderer,
  ExecutionMode,
  MissingFontEntry,
  PackedAtlasResult,
  RenderBackend,
  RgbaDirtyResult,
  TextureUploadMode,
  WasmVariant,
} from "./gpu/renderer-types";
export type { Canvas2DAssRendererOptions } from "./gpu/canvas2d-ass-renderer";
export type { WebGL1AssRendererOptions } from "./gpu/webgl1-ass-renderer";
export type { WebGL2AssRendererOptions, WebGL2TextureLimits, WebGL2TextureRequirements } from "./gpu/webgl2-ass-renderer";
export type { WebGPUAssRendererOptions } from "./gpu/webgpu-ass-renderer";
export type {
  SubtileEvent,
  SubtileEventPatch,
  SubtileStyle,
  SubtileStylePatch,
} from "./ass/types";
export { forEachAssImage, readAssImage } from "./wasm/ass-image";
export { SubtileMemoryError, SubtileNativeError } from "./wasm/errors";
export { EventStringField, StyleStringField, SubtileNativeErrorCode, subtileNativeErrorNames } from "./wasm/exports";
export { readAssEventLayout, readAssImageLayout, readAssStyleLayout, readAssTrackLayout } from "./wasm/layouts";
export { loadSubtileWasm, NativeRendererHost } from "./wasm/renderer";
export { deriveWasmVariantUrls, resolveWasmVariantChain, supportsWasmSimd } from "./wasm/variants";
export type { WasmVariantEnvironment, WasmVariantUrls } from "./wasm/variants";
export type { AssImageSnapshot, AssImageVisitor } from "./wasm/ass-image";
export type { NativeRendererSize, NativeRenderResult, SubtileWasmLoader, SubtileWasmModule } from "./wasm/exports";
export type { AssEventLayout, AssImageLayout, AssStyleLayout, AssTrackLayout } from "./wasm/layouts";
export type { BinarySource, WasmAllocation } from "./wasm/memory";
export { WasmHeap, toUint8Array } from "./wasm/memory";
export type { FontRegistryEntry, FontRegistrySelection } from "./fonts/font-registry";
export type {
  RendererAddFontsMessage,
  RendererConfigurePruneMessage,
  RendererCreateStyleMessage,
  RendererCreateEventMessage,
  RendererCreateEventsMessage,
  RendererDirtyRectPayload,
  RendererFontAttachment,
  RendererInitMessage,
  RendererLoadTrackMessage,
  RendererMessage,
  RendererGetEventsMessage,
  RendererPreloadTrackMessage,
  RendererProcessChunkMessage,
  RendererProcessCodecPrivateMessage,
  RendererProcessDataMessage,
  RendererPruneEventsMessage,
  RendererRenderMessage,
  RendererRemoveAllEventsMessage,
  RendererRemoveEventMessage,
  RendererResizeMessage,
  RendererRuntimeOptions,
  RendererPresentationMode,
  RendererResetMessage,
  RendererResponse,
  RendererSetRenderOptionsMessage,
  RendererSetEventMessage,
  RendererSetStyleLineMessage,
  RendererSetStyleMessage,
  RendererSetStyleOverrideMessage,
  RendererClearStyleOverrideMessage,
  RendererSetUploadModeMessage,
  RendererSetVideoColorSpaceMessage,
  RendererSpliceEventsMessage,
} from "./worker/protocol";
export type { RenderFrameResult, SubtileRendererControllerOptions, SubtileRendererInitOptions } from "./worker/controller";
export type { SubtileRenderScaleOptions, SubtileRenderRequest, SubtileSurfaceSize, SubtileVideoRendererMetrics, SubtileVideoRendererOptions } from "./video/subtile-video-renderer";
