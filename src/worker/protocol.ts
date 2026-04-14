import type { SubtileEvent, SubtileEventPatch, SubtileStyle, SubtileStylePatch } from "../ass/types";
import type { VideoColorSpace } from "../gpu/color";
import type { ActiveTextureUploadMode, TextureUploadMode } from "../gpu/webgl2-ass-renderer";

export type RendererPresentationMode = "direct" | "bitmap";

export interface RendererMessageBase {
  readonly id: number;
}

export interface RendererInitMessage extends RendererMessageBase {
  readonly type: "init";
  readonly canvas: OffscreenCanvas;
  readonly presentationMode: RendererPresentationMode;
  readonly wasmModuleUrl: string;
  readonly wasmLoaderOptions?: Record<string, unknown>;
  readonly suppressWasmStderr?: boolean;
  readonly width: number;
  readonly height: number;
  readonly storageWidth: number;
  readonly storageHeight: number;
  readonly threadCount?: number;
  readonly defaultFont?: string;
  readonly fallbackFont?: RendererFontAttachment;
  readonly fonts?: readonly RendererFontAttachment[];
  readonly logLevel?: number;
  readonly memoryLimits?: RendererMemoryLimits;
  readonly videoColorSpace?: VideoColorSpace;
  readonly uploadMode?: TextureUploadMode;
}

export interface RendererLoadTrackMessage extends RendererMessageBase {
  readonly type: "load-track";
  readonly ass: ArrayBuffer;
  readonly fonts?: readonly RendererFontAttachment[];
}

export interface RendererFontAttachment {
  readonly name: string;
  readonly data: ArrayBuffer;
}

export interface RendererMemoryLimits {
  readonly glyphLimit: number;
  readonly bitmapCacheLimit: number;
}

export interface RendererMargins {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
}

export interface RendererRuntimeOptions {
  readonly margins?: RendererMargins;
  readonly useMargins?: boolean;
  readonly pixelAspect?: number;
  readonly fontScale?: number;
  readonly lineSpacing?: number;
  readonly linePosition?: number;
  readonly shapingLevel?: number;
  readonly hinting?: number;
  readonly checkReadOrder?: boolean;
  readonly memoryLimits?: RendererMemoryLimits;
}

export interface RendererProcessDataMessage extends RendererMessageBase {
  readonly type: "process-data";
  readonly data: ArrayBuffer;
}

export interface RendererProcessCodecPrivateMessage extends RendererMessageBase {
  readonly type: "process-codec-private";
  readonly data: ArrayBuffer;
}

export interface RendererProcessChunkMessage extends RendererMessageBase {
  readonly type: "process-chunk";
  readonly data: ArrayBuffer;
  readonly timeSeconds: number;
  readonly durationSeconds: number;
}

export interface RendererAddFontsMessage extends RendererMessageBase {
  readonly type: "add-fonts";
  readonly fonts: readonly RendererFontAttachment[];
}

export interface RendererSetDefaultFontMessage extends RendererMessageBase {
  readonly type: "set-default-font";
  readonly fontName: string;
}

export interface RendererReloadFontsMessage extends RendererMessageBase {
  readonly type: "reload-fonts";
}

export interface RendererCreateEventMessage extends RendererMessageBase {
  readonly type: "create-event";
  readonly event?: SubtileEventPatch;
}

export interface RendererGetEventsMessage extends RendererMessageBase {
  readonly type: "get-events";
}

export interface RendererSetEventMessage extends RendererMessageBase {
  readonly type: "set-event";
  readonly index: number;
  readonly event: SubtileEventPatch;
}

export interface RendererRemoveEventMessage extends RendererMessageBase {
  readonly type: "remove-event";
  readonly index: number;
}

export interface RendererRemoveAllEventsMessage extends RendererMessageBase {
  readonly type: "remove-all-events";
}

export interface RendererCreateStyleMessage extends RendererMessageBase {
  readonly type: "create-style";
  readonly style?: SubtileStylePatch;
}

export interface RendererGetStylesMessage extends RendererMessageBase {
  readonly type: "get-styles";
}

export interface RendererSetStyleMessage extends RendererMessageBase {
  readonly type: "set-style";
  readonly index: number;
  readonly style: SubtileStylePatch;
}

export interface RendererRemoveStyleMessage extends RendererMessageBase {
  readonly type: "remove-style";
  readonly index: number;
}

export interface RendererStyleOverrideMessage extends RendererMessageBase {
  readonly type: "style-override";
  readonly style?: SubtileStylePatch;
  readonly styleIndex?: number;
  readonly bits?: number;
  readonly fontScale?: number;
}

export interface RendererDisableStyleOverrideMessage extends RendererMessageBase {
  readonly type: "disable-style-override";
}

export interface RendererSetRenderOptionsMessage extends RendererMessageBase {
  readonly type: "set-render-options";
  readonly options: RendererRuntimeOptions;
}

export interface RendererStepSubMessage extends RendererMessageBase {
  readonly type: "step-sub";
  readonly timeSeconds: number;
  readonly movement: number;
}

export interface RendererRenderMessage extends RendererMessageBase {
  readonly type: "render";
  readonly mediaTimeSeconds: number;
  readonly force?: boolean;
}

export interface RendererResizeMessage extends RendererMessageBase {
  readonly type: "resize";
  readonly width: number;
  readonly height: number;
  readonly storageWidth: number;
  readonly storageHeight: number;
}

export interface RendererSetVideoColorSpaceMessage extends RendererMessageBase {
  readonly type: "set-video-color-space";
  readonly videoColorSpace: VideoColorSpace;
}

export interface RendererSetUploadModeMessage extends RendererMessageBase {
  readonly type: "set-upload-mode";
  readonly uploadMode: TextureUploadMode;
}

export interface RendererResetMessage extends RendererMessageBase {
  readonly type: "reset";
}

export interface RendererFreeTrackMessage extends RendererMessageBase {
  readonly type: "free-track";
}

export interface RendererDestroyMessage extends RendererMessageBase {
  readonly type: "destroy";
}

export type RendererMessage =
  | RendererInitMessage
  | RendererLoadTrackMessage
  | RendererProcessDataMessage
  | RendererProcessCodecPrivateMessage
  | RendererProcessChunkMessage
  | RendererAddFontsMessage
  | RendererSetDefaultFontMessage
  | RendererReloadFontsMessage
  | RendererCreateEventMessage
  | RendererGetEventsMessage
  | RendererSetEventMessage
  | RendererRemoveEventMessage
  | RendererRemoveAllEventsMessage
  | RendererCreateStyleMessage
  | RendererGetStylesMessage
  | RendererSetStyleMessage
  | RendererRemoveStyleMessage
  | RendererStyleOverrideMessage
  | RendererDisableStyleOverrideMessage
  | RendererSetRenderOptionsMessage
  | RendererStepSubMessage
  | RendererRenderMessage
  | RendererResizeMessage
  | RendererSetVideoColorSpaceMessage
  | RendererSetUploadModeMessage
  | RendererResetMessage
  | RendererFreeTrackMessage
  | RendererDestroyMessage;

export interface RendererReadyResponse {
  readonly type: "ready";
  readonly id: number;
  readonly threadCount: number;
}

export interface RendererAckResponse {
  readonly type: "ack";
  readonly id: number;
  readonly command: RendererMessage["type"];
}

export interface RendererFrameResponse {
  readonly type: "frame";
  readonly id: number;
  readonly mediaTimeSeconds: number;
  readonly image?: ImageBitmap;
  readonly changed: number;
  readonly imageCount: number;
  readonly renderDurationMs: number;
  readonly uploadMode: ActiveTextureUploadMode;
}

export interface RendererFrameSkippedResponse {
  readonly type: "frame-skipped";
  readonly id: number;
  readonly mediaTimeSeconds: number;
  readonly changed: number;
  readonly imageCount: number;
  readonly renderDurationMs: number;
  readonly uploadMode: ActiveTextureUploadMode;
}

export interface RendererIndexResponse {
  readonly type: "index";
  readonly id: number;
  readonly command: "create-event" | "create-style";
  readonly index: number;
}

export interface RendererEventsResponse {
  readonly type: "events";
  readonly id: number;
  readonly events: readonly SubtileEvent[];
}

export interface RendererStylesResponse {
  readonly type: "styles";
  readonly id: number;
  readonly styles: readonly SubtileStyle[];
}

export interface RendererStepSubResponse {
  readonly type: "step-sub";
  readonly id: number;
  readonly offsetSeconds: number;
}

export interface RendererErrorResponse {
  readonly type: "error";
  readonly id?: number;
  readonly message: string;
  readonly recoverable: boolean;
}

export type RendererResponse =
  | RendererReadyResponse
  | RendererAckResponse
  | RendererFrameResponse
  | RendererFrameSkippedResponse
  | RendererIndexResponse
  | RendererEventsResponse
  | RendererStylesResponse
  | RendererStepSubResponse
  | RendererErrorResponse;
