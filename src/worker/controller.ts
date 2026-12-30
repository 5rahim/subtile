import type { SubtileEvent, SubtileEventPatch, SubtileStyle, SubtileStylePatch } from "../ass/types";
import { FontRegistry } from "../fonts/font-registry";
import type { VideoColorSpace } from "../gpu/color";
import type {
  ActiveRenderBackend,
  ActiveTextureUploadMode,
  ActiveWasmVariant,
  MissingFontEntry,
  RenderBackend,
  TextureUploadMode,
  WasmVariant,
} from "../gpu/renderer-types";
import type { WasmVariantUrls } from "../wasm/variants";
import type {
  RendererAckResponse,
  RendererDirtyRectPayload,
  RendererEventsResponse,
  RendererFontAttachment,
  RendererFrameResponse,
  RendererFrameSkippedResponse,
  RendererIndexResponse,
  RendererInitMessage,
  RendererMessage,
  RendererPresentationMode,
  RendererProcessChunkMessage,
  RendererReadyResponse,
  RendererRenderMessage,
  RendererResponse,
  RendererRuntimeOptions,
  RendererSetVideoColorSpaceMessage,
  RendererStepSubResponse,
  RendererStylesResponse,
  RendererTimeRangeResponse,
} from "./protocol";

export interface SubtileRendererControllerOptions {
  readonly worker: Worker;
  readonly outputCanvas: HTMLCanvasElement;
}

export interface SubtileRendererInitOptions {
  readonly wasmModuleUrl: string;
  readonly wasmVariant?: WasmVariant;
  readonly wasmVariantUrls?: WasmVariantUrls;
  readonly width: number;
  readonly height: number;
  readonly storageWidth: number;
  readonly storageHeight: number;
  readonly threadCount?: number;
  readonly wasmLoaderOptions?: Record<string, unknown>;
  readonly suppressWasmStderr?: boolean;
  readonly defaultFont?: string;
  readonly fallbackFont?: RendererFontAttachment;
  readonly fonts?: readonly RendererFontAttachment[];
  readonly logLevel?: number;
  readonly memoryLimits?: RendererInitMessage["memoryLimits"];
  readonly videoColorSpace?: VideoColorSpace;
  readonly videoFullRange?: boolean;
  readonly backend?: RenderBackend;
  readonly uploadMode?: TextureUploadMode;
  readonly presentationMode?: RendererPresentationMode | "auto";
}

export interface RenderFrameResult {
  readonly presented: boolean;
  readonly mediaTimeSeconds: number;
  readonly changed: number;
  readonly imageCount: number;
  readonly renderDurationMs: number;
  readonly uploadMode: ActiveTextureUploadMode;
  readonly missingFonts?: readonly MissingFontEntry[];
}

interface PendingRequest {
  readonly resolve: (response: RendererResponse) => void;
  readonly reject: (error: Error) => void;
}

export class SubtileRendererController {
  readonly worker: Worker;
  readonly outputCanvas: HTMLCanvasElement;
  readonly #pending = new Map<number, PendingRequest>();
  readonly #encoder = new TextEncoder();
  #outputContext: ImageBitmapRenderingContext | undefined;
  #output2dContext: CanvasRenderingContext2D | undefined;
  #presentationMode: RendererPresentationMode | undefined;
  #backend: ActiveRenderBackend | undefined;
  #wasmVariant: ActiveWasmVariant | undefined;
  #hasFrameAtlas = false;
  #threadCount: number | undefined;
  #nextId = 1;
  #destroyed = false;
  #failure: Error | undefined;

  constructor(options: SubtileRendererControllerOptions) {
    this.worker = options.worker;
    this.outputCanvas = options.outputCanvas;
    this.worker.addEventListener("message", this.#handleMessage);
    this.worker.addEventListener("error", this.#handleWorkerError);
    this.worker.addEventListener("messageerror", this.#handleWorkerError);
  }

  get presentationMode(): RendererPresentationMode | undefined {
    return this.#presentationMode;
  }

  get backend(): ActiveRenderBackend | undefined {
    return this.#backend;
  }

  get wasmVariant(): ActiveWasmVariant | undefined {
    return this.#wasmVariant;
  }

  get hasFrameAtlas(): boolean {
    return this.#hasFrameAtlas;
  }

  get failed(): boolean {
    return this.#failure !== undefined;
  }

  get threadCount(): number | undefined {
    return this.#threadCount;
  }

  async init(options: SubtileRendererInitOptions): Promise<void> {
    this.#assertActive();

    const { canvas: renderCanvas, mode } = this.#createRenderCanvas(
      options.width,
      options.height,
      options.presentationMode ?? "auto",
    );
    const message: RendererInitMessage = {
      type: "init",
      id: this.#nextRequestId(),
      canvas: renderCanvas,
      presentationMode: mode,
      wasmModuleUrl: options.wasmModuleUrl,
      wasmVariant: options.wasmVariant,
      wasmVariantUrls: options.wasmVariantUrls,
      wasmLoaderOptions: options.wasmLoaderOptions,
      suppressWasmStderr: options.suppressWasmStderr,
      width: options.width,
      height: options.height,
      storageWidth: options.storageWidth,
      storageHeight: options.storageHeight,
      threadCount: options.threadCount,
      defaultFont: options.defaultFont,
      fallbackFont: options.fallbackFont,
      fonts: options.fonts,
      logLevel: options.logLevel,
      memoryLimits: options.memoryLimits,
      videoColorSpace: options.videoColorSpace,
      videoFullRange: options.videoFullRange,
      backend: options.backend,
      uploadMode: options.uploadMode,
    };

    const transfers: Transferable[] = [
      ...(renderCanvas ? [renderCanvas] : []),
      ...fontTransferables(options.fonts),
      ...fontTransferables(options.fallbackFont ? [options.fallbackFont] : []),
    ];
    const response = await this.#send<RendererReadyResponse>(message, transfers);
    this.#threadCount = response.threadCount;
    this.#backend = response.backend;
    this.#wasmVariant = response.wasmVariant;
    this.#hasFrameAtlas = response.hasFrameAtlas;
  }

  async loadTrack(ass: ArrayBuffer, fonts: readonly RendererFontAttachment[] = []): Promise<void> {
    await this.#sendAck({ type: "load-track", id: this.#nextRequestId(), ass, fonts }, [ass, ...fontTransferables(fonts)]);
  }

  async loadTrackText(ass: string, fonts: readonly RendererFontAttachment[] | FontRegistry = []): Promise<void> {
    const attachments = fonts instanceof FontRegistry ? fonts.attachmentsForAss(ass) : fonts;
    await this.loadTrack(this.#encodeText(ass), attachments);
  }

  async loadTrackUrl(url: string, fonts: readonly RendererFontAttachment[] | FontRegistry = []): Promise<void> {
    const response = await fetch(url);

    if (!response.ok) {
      throw new Error(`subtitle track failed to load: ${String(response.status)}`);
    }

    await this.loadTrackText(await response.text(), fonts);
  }

  async preloadTrack(ass: ArrayBuffer, fonts: readonly RendererFontAttachment[] = []): Promise<void> {
    await this.#sendAck({ type: "preload-track", id: this.#nextRequestId(), ass, fonts }, [ass, ...fontTransferables(fonts)]);
  }

  async preloadTrackText(ass: string, fonts: readonly RendererFontAttachment[] | FontRegistry = []): Promise<void> {
    const attachments = fonts instanceof FontRegistry ? fonts.attachmentsForAss(ass) : fonts;
    await this.preloadTrack(this.#encodeText(ass), attachments);
  }

  async activatePreloadedTrack(): Promise<void> {
    await this.#sendAck({ type: "activate-preloaded-track", id: this.#nextRequestId() });
  }

  async processData(data: ArrayBuffer): Promise<void> {
    await this.#sendAck({ type: "process-data", id: this.#nextRequestId(), data }, [data]);
  }

  async processDataText(data: string): Promise<void> {
    await this.processData(this.#encodeText(data));
  }

  async processCodecPrivate(data: ArrayBuffer): Promise<void> {
    await this.#sendAck({ type: "process-codec-private", id: this.#nextRequestId(), data }, [data]);
  }

  async processCodecPrivateText(data: string): Promise<void> {
    await this.processCodecPrivate(this.#encodeText(data));
  }

  async processChunk(data: ArrayBuffer, timeSeconds: number, durationSeconds: number): Promise<void> {
    const message: RendererProcessChunkMessage = { type: "process-chunk", id: this.#nextRequestId(), data, timeSeconds, durationSeconds };
    await this.#sendAck(message, [data]);
  }

  async processChunkText(data: string, timeSeconds: number, durationSeconds: number): Promise<void> {
    await this.processChunk(this.#encodeText(data), timeSeconds, durationSeconds);
  }

  async pruneEvents(deadlineSeconds: number): Promise<void> {
    await this.#sendAck({ type: "prune-events", id: this.#nextRequestId(), deadlineSeconds });
  }

  async configurePrune(delaySeconds: number): Promise<void> {
    await this.#sendAck({ type: "configure-prune", id: this.#nextRequestId(), delaySeconds });
  }

  async spliceEvents(firstEid: number, removeCount: number, lines: string): Promise<number> {
    const response = await this.#send<RendererIndexResponse>({
      type: "splice-events",
      id: this.#nextRequestId(),
      firstEid,
      removeCount,
      lines,
    });
    return response.index;
  }

  async setStyleLine(index: number, line: string): Promise<void> {
    await this.#sendAck({ type: "set-style-line", id: this.#nextRequestId(), index, line });
  }

  async getEventTimeRange(): Promise<{ readonly startSeconds: number; readonly endSeconds: number } | null> {
    const response = await this.#send<RendererTimeRangeResponse>({
      type: "get-event-time-range",
      id: this.#nextRequestId(),
    });
    return response.range;
  }

  async addFont(font: RendererFontAttachment): Promise<void> {
    await this.addFonts([font]);
  }

  async addFonts(fonts: readonly RendererFontAttachment[]): Promise<void> {
    await this.#sendAck({ type: "add-fonts", id: this.#nextRequestId(), fonts }, fontTransferables(fonts));
  }

  async setDefaultFont(fontName: string): Promise<void> {
    await this.#sendAck({ type: "set-default-font", id: this.#nextRequestId(), fontName });
  }

  async reloadFonts(): Promise<void> {
    await this.#sendAck({ type: "reload-fonts", id: this.#nextRequestId() });
  }

  async createEvent(event: SubtileEventPatch = {}): Promise<number> {
    const response = await this.#send<RendererIndexResponse>({ type: "create-event", id: this.#nextRequestId(), event });
    return response.index;
  }

  async createEvents(events: readonly SubtileEventPatch[]): Promise<void> {
    if (events.length === 0) {
      return;
    }

    await this.#sendAck({ type: "create-events", id: this.#nextRequestId(), events });
  }

  async getEvents(): Promise<readonly SubtileEvent[]> {
    const response = await this.#send<RendererEventsResponse>({ type: "get-events", id: this.#nextRequestId() });
    return response.events;
  }

  async setEvent(index: number, event: SubtileEventPatch): Promise<void> {
    await this.#sendAck({ type: "set-event", id: this.#nextRequestId(), index, event });
  }

  async removeEvent(index: number): Promise<void> {
    await this.#sendAck({ type: "remove-event", id: this.#nextRequestId(), index });
  }

  async removeAllEvents(): Promise<void> {
    await this.#sendAck({ type: "remove-all-events", id: this.#nextRequestId() });
  }

  async createStyle(style: SubtileStylePatch = {}): Promise<number> {
    const response = await this.#send<RendererIndexResponse>({ type: "create-style", id: this.#nextRequestId(), style });
    return response.index;
  }

  async listStyles(): Promise<readonly SubtileStyle[]> {
    const response = await this.#send<RendererStylesResponse>({ type: "get-styles", id: this.#nextRequestId() });
    return response.styles;
  }

  async getStyles(): Promise<readonly SubtileStyle[]> {
    return this.listStyles();
  }

  async updateStyle(index: number, style: SubtileStylePatch): Promise<void> {
    await this.#sendAck({ type: "set-style", id: this.#nextRequestId(), index, style });
  }

  async setStyle(index: number, style: SubtileStylePatch): Promise<void> {
    await this.updateStyle(index, style);
  }

  async removeStyle(index: number): Promise<void> {
    await this.#sendAck({ type: "remove-style", id: this.#nextRequestId(), index });
  }

  async setStyleOverride(style: SubtileStylePatch, bits = 0, fontScale = 1): Promise<void> {
    await this.#sendAck({ type: "set-style-override", id: this.#nextRequestId(), style, bits, fontScale });
  }

  async setStyleOverrideByIndex(styleIndex: number, bits = 0, fontScale = 1): Promise<void> {
    await this.#sendAck({ type: "set-style-override", id: this.#nextRequestId(), styleIndex, bits, fontScale });
  }

  async clearStyleOverride(): Promise<void> {
    await this.#sendAck({ type: "clear-style-override", id: this.#nextRequestId() });
  }

  async setRenderOptions(options: RendererRuntimeOptions): Promise<void> {
    await this.#sendAck({ type: "set-render-options", id: this.#nextRequestId(), options });
  }

  async setMargins(top: number, bottom: number, left: number, right: number): Promise<void> {
    await this.setRenderOptions({ margins: { top, bottom, left, right } });
  }

  async setFontScale(fontScale: number): Promise<void> {
    await this.setRenderOptions({ fontScale });
  }

  async setLinePosition(linePosition: number): Promise<void> {
    await this.setRenderOptions({ linePosition });
  }

  async stepSub(timeSeconds: number, movement: number): Promise<number> {
    const response = await this.#send<RendererStepSubResponse>({ type: "step-sub", id: this.#nextRequestId(), timeSeconds, movement });
    return response.offsetSeconds;
  }

  async render(mediaTimeSeconds: number, force = false): Promise<RenderFrameResult> {
    const message: RendererRenderMessage = { type: "render", id: this.#nextRequestId(), mediaTimeSeconds, force };
    const response = await this.#send<RendererFrameResponse | RendererFrameSkippedResponse>(message);

    if (response.type === "frame-skipped") {
      return {
        presented: false,
        mediaTimeSeconds: response.mediaTimeSeconds,
        changed: response.changed,
        imageCount: response.imageCount,
        renderDurationMs: response.renderDurationMs,
        uploadMode: response.uploadMode,
        ...(response.missingFonts ? { missingFonts: response.missingFonts } : {}),
      };
    }

    if (this.#presentationMode === "bitmap") {
      if (!response.image) {
        throw new Error("bitmap frame response is missing image data");
      }

      this.#outputContext?.transferFromImageBitmap(response.image);
    } else if (this.#presentationMode === "main-canvas" && response.dirtyRect) {
      this.#paintDirtyRect(response.dirtyRect);
    }

    return {
      presented: true,
      mediaTimeSeconds: response.mediaTimeSeconds,
      changed: response.changed,
      imageCount: response.imageCount,
      renderDurationMs: response.renderDurationMs,
      uploadMode: response.uploadMode,
      ...(response.missingFonts ? { missingFonts: response.missingFonts } : {}),
    };
  }

  async resize(width: number, height: number, storageWidth = width, storageHeight = height): Promise<void> {
    if (this.#presentationMode === "bitmap" || this.#presentationMode === "main-canvas") {
      this.outputCanvas.width = width;
      this.outputCanvas.height = height;
    }

    await this.#sendAck({ type: "resize", id: this.#nextRequestId(), width, height, storageWidth, storageHeight });
  }

  async setVideoColorSpace(videoColorSpace: VideoColorSpace, fullRange = false): Promise<void> {
    const message: RendererSetVideoColorSpaceMessage = {
      type: "set-video-color-space",
      id: this.#nextRequestId(),
      videoColorSpace,
      fullRange,
    };
    await this.#sendAck(message);
  }

  async setUploadMode(uploadMode: TextureUploadMode): Promise<void> {
    await this.#sendAck({ type: "set-upload-mode", id: this.#nextRequestId(), uploadMode });
  }

  async reset(): Promise<void> {
    if (this.#presentationMode === "main-canvas" && this.#output2dContext) {
      this.#output2dContext.clearRect(0, 0, this.outputCanvas.width, this.outputCanvas.height);
    }
    await this.#sendAck({ type: "reset", id: this.#nextRequestId() });
  }

  async freeTrack(): Promise<void> {
    if (this.#presentationMode === "main-canvas" && this.#output2dContext) {
      this.#output2dContext.clearRect(0, 0, this.outputCanvas.width, this.outputCanvas.height);
    }
    await this.#sendAck({ type: "free-track", id: this.#nextRequestId() });
  }

  async destroy(): Promise<void> {
    if (this.#destroyed) {
      return;
    }

    if (!this.#failure) {
      await this.#sendAck({ type: "destroy", id: this.#nextRequestId() });
    }

    this.#destroyed = true;
    this.#backend = undefined;
    this.#wasmVariant = undefined;
    this.#hasFrameAtlas = false;
    this.#threadCount = undefined;
    this.worker.removeEventListener("message", this.#handleMessage);
    this.worker.removeEventListener("error", this.#handleWorkerError);
    this.worker.removeEventListener("messageerror", this.#handleWorkerError);
    this.worker.terminate();
    this.#rejectPending(new Error("renderer controller destroyed"));
  }

  #paintDirtyRect(payload: RendererDirtyRectPayload): void {
    const ctx = this.#output2dContext;
    if (!ctx) {
      return;
    }

    if (this.outputCanvas.width !== payload.width || this.outputCanvas.height !== payload.height) {
      this.outputCanvas.width = payload.width;
      this.outputCanvas.height = payload.height;
    }

    const w = payload.dirtyX1 - payload.dirtyX0;
    const h = payload.dirtyY1 - payload.dirtyY0;
    if (w <= 0 || h <= 0) {
      return;
    }

    if (!payload.hasContent || !payload.buffer) {
      if (payload.hadPrevious) {
        ctx.clearRect(payload.dirtyX0, payload.dirtyY0, w, h);
      }
      return;
    }

    const pixels = new Uint8ClampedArray(payload.buffer);
    const imageData = new ImageData(pixels, w, h);
    ctx.putImageData(imageData, payload.dirtyX0, payload.dirtyY0);
  }

  #sendAck(message: RendererMessage, transfer: Transferable[] = []): Promise<RendererAckResponse> {
    return this.#send<RendererAckResponse>(message, transfer);
  }

  #send<T extends RendererResponse>(message: RendererMessage, transfer: Transferable[] = []): Promise<T> {
    this.#assertActive();

    return new Promise<T>((resolve, reject) => {
      this.#pending.set(message.id, {
        resolve: (response) => resolve(response as T),
        reject,
      });

      try {
        this.worker.postMessage(message, transfer);
      } catch (error) {
        this.#pending.delete(message.id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  #nextRequestId(): number {
    const id = this.#nextId;
    this.#nextId += 1;
    return id;
  }

  #encodeText(value: string): ArrayBuffer {
    const bytes = this.#encoder.encode(value);
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }

  #createRenderCanvas(
    width: number,
    height: number,
    presentationMode: RendererPresentationMode | "auto",
  ): { canvas?: OffscreenCanvas; mode: RendererPresentationMode } {
    if (presentationMode === "main-canvas") {
      return this.#setupMainCanvas(width, height);
    }

    const hasOffscreen = typeof OffscreenCanvas === "function";

    if (presentationMode !== "bitmap" && hasOffscreen && typeof this.outputCanvas.transferControlToOffscreen === "function") {
      try {
        this.outputCanvas.width = width;
        this.outputCanvas.height = height;
        const canvas = this.outputCanvas.transferControlToOffscreen();
        this.#presentationMode = "direct";
        return { canvas, mode: "direct" };
      } catch {
        if (presentationMode === "direct") {
          throw new Error("canvas cannot be transferred to a worker");
        }
      }
    }

    if (hasOffscreen) {
      let context: ImageBitmapRenderingContext | null;
      try {
        context = this.outputCanvas.getContext("bitmaprenderer");
      } catch {
        context = null;
      }

      if (context) {
        this.outputCanvas.width = width;
        this.outputCanvas.height = height;
        this.#outputContext = context;
        this.#presentationMode = "bitmap";
        return { canvas: new OffscreenCanvas(width, height), mode: "bitmap" };
      }
    }

    if (presentationMode === "bitmap") {
      throw new Error("canvas cannot be transferred to a worker and ImageBitmapRenderingContext is unavailable");
    }

    return this.#setupMainCanvas(width, height);
  }

  #setupMainCanvas(width: number, height: number): { mode: RendererPresentationMode } {
    let ctx: CanvasRenderingContext2D | null;
    try {
      ctx = this.outputCanvas.getContext("2d", { alpha: true, desynchronized: false });
    } catch {
      ctx = null;
    }

    if (!ctx) {
      throw new Error("Canvas 2D fallback context is unavailable");
    }

    this.outputCanvas.width = width;
    this.outputCanvas.height = height;
    this.#output2dContext = ctx;
    this.#presentationMode = "main-canvas";
    return { mode: "main-canvas" };
  }

  #assertActive(): void {
    if (this.#destroyed) {
      throw new Error("renderer controller is destroyed");
    }

    if (this.#failure) {
      throw this.#failure;
    }
  }

  #handleMessage = (event: MessageEvent<RendererResponse>): void => {
    const response = event.data;

    if (response.type === "error") {
      const error = new Error(response.message);

      if (typeof response.id === "number") {
        this.#pending.get(response.id)?.reject(error);
        this.#pending.delete(response.id);
      }

      if (!response.recoverable) {
        this.#fail(error);
      }

      return;
    }

    const pending = this.#pending.get(response.id);

    if (!pending) {
      return;
    }

    this.#pending.delete(response.id);
    pending.resolve(response);
  };

  #handleWorkerError = (event: Event): void => {
    this.#fail(new Error(event instanceof ErrorEvent ? event.message : "renderer worker failed"));
  };

  #rejectPending(error: Error): void {
    for (const pending of this.#pending.values()) {
      pending.reject(error);
    }

    this.#pending.clear();
  }

  #fail(error: Error): void {
    if (this.#failure) {
      return;
    }

    this.#failure = error;
    this.#rejectPending(error);
  }
}

export function createSubtileWorker(workerUrl: string | URL = defaultWorkerUrl()): Worker {
  return new Worker(workerUrl, { type: "module", name: "subtile-renderer" });
}

function fontTransferables(fonts: readonly RendererFontAttachment[] | undefined): Transferable[] {
  return fonts?.map((font) => font.data) ?? [];
}

function defaultWorkerUrl(): URL {
  const url = new URL(import.meta.url);
  url.pathname = url.pathname.replace(/[^/]*$/u, "subtile-worker.js");
  url.search = "";
  url.hash = "";
  return url;
}
