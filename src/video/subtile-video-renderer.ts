import { createSubtileWorker, SubtileRendererController } from "../worker/controller";
import type { SubtileEvent, SubtileEventPatch, SubtileStyle, SubtileStylePatch } from "../ass/types";
import type { RendererFontAttachment, RendererPresentationMode, RendererRuntimeOptions } from "../worker/protocol";
import { shouldUseDirectHeapUpload } from "../gpu/webgl2-ass-renderer";
import type {
  ActiveRenderBackend,
  ActiveTextureUploadMode,
  ActiveWasmVariant,
  MissingFontEntry,
  RenderBackend,
  TextureUploadMode,
  WasmVariant,
} from "../gpu/renderer-types";
import type { VideoColorSpace } from "../gpu/color";
import { FontRegistry } from "../fonts/font-registry";
import { collectCodepoints, matchFontSubsets, type AvailableFontEntry, type FontSourceBytes } from "../fonts/font-subsets";
import type { WasmVariantUrls } from "../wasm/variants";

export interface SubtileVideoRendererOptions {
  readonly video?: HTMLVideoElement;
  readonly outputCanvas: HTMLCanvasElement;
  readonly wasmModuleUrl: string;
  readonly wasmVariant?: WasmVariant;
  readonly wasmVariantUrls?: WasmVariantUrls;
  readonly wasmLoaderOptions?: Record<string, unknown>;
  readonly suppressWasmStderr?: boolean;
  readonly worker?: Worker;
  readonly workerUrl?: string | URL;
  readonly threadCount?: number;
  readonly defaultFont?: string;
  readonly fallbackFont?: RendererFontAttachment;
  readonly fonts?: readonly RendererFontAttachment[];
  readonly availableFonts?: Readonly<Record<string, AvailableFontEntry>>;
  readonly logLevel?: number;
  readonly memoryLimits?: { readonly glyphLimit: number; readonly bitmapCacheLimit: number };
  readonly backend?: RenderBackend;
  readonly uploadMode?: TextureUploadMode;
  readonly presentationMode?: RendererPresentationMode | "auto";
  readonly autoStart?: boolean;
  readonly timeOffsetSeconds?: number;
  readonly lateFrameThresholdMs?: number;
  readonly pauseWhenDocumentHidden?: boolean;
  readonly prescaleFactor?: number;
  readonly prescaleHeightLimit?: number;
  readonly maxRenderHeight?: number;
  readonly onRender?: (mediaTimeSeconds: number, renderDurationMs: number, imageCount: number) => void;
  readonly onMissingFont?: (fonts: readonly MissingFontEntry[]) => void;
  readonly resolveFont?: (font: MissingFontEntry) => Promise<ArrayBuffer | null | undefined>;
  readonly onError?: (error: Error) => void;
  readonly onBackendChange?: (backend: ActiveRenderBackend, wasmVariant: ActiveWasmVariant | null) => void;
}

export interface SubtileVideoRendererMetrics {
  readonly presentedFrames: number;
  readonly skippedFrames: number;
  readonly droppedFrames: number;
  readonly lateFrames: number;
  readonly visibilityPaused: boolean;
  readonly lastMediaTimeSeconds: number | null;
  readonly schedulerMode: SchedulerMode;
  readonly backend: ActiveRenderBackend | null;
  readonly wasmVariant: ActiveWasmVariant | null;
  readonly threadCount: number | null;
  readonly uploadMode: ActiveTextureUploadMode;
  readonly lastRenderDurationMs: number | null;
  readonly averageRenderDurationMs: number;
  readonly lastVideoProcessingDurationMs: number | null;
  readonly averageVideoProcessingDurationMs: number;
  readonly lastTurnaroundDurationMs: number | null;
  readonly averageTurnaroundDurationMs: number;
  readonly renderInFlightDurationMs: number;
}

interface RenderSize {
  readonly width: number;
  readonly height: number;
  readonly storageWidth: number;
  readonly storageHeight: number;
  readonly displayRect: VideoDisplayRect;
}

export interface SubtileSurfaceSize {
  readonly width: number;
  readonly height: number;
}

export interface SubtileRenderRequest {
  readonly width?: number;
  readonly height?: number;
  readonly force?: boolean;
}

export interface VideoDisplayRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface PendingRenderRequest {
  readonly mediaTimeSeconds: number;
  readonly metadata?: VideoFrameMetadataLike;
  readonly force: boolean;
}

interface VideoFrameMetadataLike {
  readonly mediaTime: number;
  readonly expectedDisplayTime?: number;
  readonly presentedFrames?: number;
  readonly processingDuration?: number;
  readonly width?: number;
  readonly height?: number;
}

type VideoFrameCallback = (now: DOMHighResTimeStamp, metadata: VideoFrameMetadataLike) => void;

interface VideoFrameSchedulingElement {
  requestVideoFrameCallback?: (callback: VideoFrameCallback) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
}

type SchedulerMode = "rvfc" | "raf";

const stuckRenderMs = 10_000;

export class SubtileVideoRenderer {
  video: HTMLVideoElement | undefined;
  readonly outputCanvas: HTMLCanvasElement;
  readonly controller: SubtileRendererController;
  readonly lateFrameThresholdMs: number;
  readonly pauseWhenDocumentHidden: boolean;
  readonly prescaleFactor: number;
  readonly prescaleHeightLimit: number;
  readonly maxRenderHeight: number;
  readonly #encoder = new TextEncoder();
  readonly #availableFonts = new Map<string, AvailableFontEntry>();
  readonly #fetchedFontKeys = new Set<string>();
  readonly #resolveFont?: (font: MissingFontEntry) => Promise<ArrayBuffer | null | undefined>;
  readonly #onError?: (error: Error) => void;
  readonly #onRender?: (mediaTimeSeconds: number, renderDurationMs: number, imageCount: number) => void;
  readonly #onMissingFont?: (fonts: readonly MissingFontEntry[]) => void;
  readonly #onBackendChange?: (backend: ActiveRenderBackend, wasmVariant: ActiveWasmVariant | null) => void;
  #lastTrackText = "";
  #resizeObserver: ResizeObserver | undefined;
  #running = false;
  #destroyed = false;
  #flushing: Promise<void> | undefined;
  #timeOffsetSeconds: number;
  #requestedTimeSeconds: number | null = null;
  #frameSize: SubtileSurfaceSize | undefined;
  #fixedSize: SubtileSurfaceSize | undefined;
  #measuredPixelRatio = 0;
  #sizeStale = true;
  #videoFrameHandle: number | undefined;
  #animationFrameHandle: number | undefined;
  #currentRenderSize: RenderSize | undefined;
  #pendingRender: PendingRenderRequest | undefined;
  #presentedFrames = 0;
  #skippedFrames = 0;
  #droppedFrames = 0;
  #lateFrames = 0;
  #lastMediaTimeSeconds: number | null = null;
  #activeUploadMode: ActiveTextureUploadMode;
  #lastRenderDurationMs: number | null = null;
  #averageRenderDurationMs = 0;
  #lastVideoProcessingDurationMs: number | null = null;
  #averageVideoProcessingDurationMs = 0;
  #lastTurnaroundDurationMs: number | null = null;
  #averageTurnaroundDurationMs = 0;
  #renderStartedAtMs: number | null = null;

  private constructor(options: SubtileVideoRendererOptions, controller: SubtileRendererController) {
    this.video = options.video;
    this.outputCanvas = options.outputCanvas;
    this.controller = controller;
    this.#timeOffsetSeconds = options.timeOffsetSeconds ?? 0;
    this.lateFrameThresholdMs = normalizeLateFrameThreshold(options.lateFrameThresholdMs);
    this.pauseWhenDocumentHidden = options.pauseWhenDocumentHidden ?? true;
    this.prescaleFactor = options.prescaleFactor ?? 1;
    this.prescaleHeightLimit = options.prescaleHeightLimit ?? 1080;
    this.maxRenderHeight = options.maxRenderHeight ?? 0;
    this.#onRender = options.onRender;
    this.#onMissingFont = options.onMissingFont;
    this.#resolveFont = options.resolveFont;
    this.#onError = options.onError;
    this.#onBackendChange = options.onBackendChange;
    if (options.availableFonts) {
      for (const [name, entry] of Object.entries(options.availableFonts)) {
        this.#availableFonts.set(name.trim().toLowerCase(), entry);
      }
    }
    this.#activeUploadMode = shouldUseDirectHeapUpload(options.uploadMode ?? "auto") ? "direct" : "copy";
  }

  static async create(options: SubtileVideoRendererOptions): Promise<SubtileVideoRenderer> {
    const worker = options.worker ?? createSubtileWorker(options.workerUrl);
    const controller = new SubtileRendererController({
      worker,
      outputCanvas: options.outputCanvas,
    });
    const renderer = new SubtileVideoRenderer(options, controller);
    const size = renderer.measureRenderSize();
    renderer.syncOutputCanvasDisplay(size.displayRect);

    try {
      await controller.init({
        wasmModuleUrl: options.wasmModuleUrl,
        wasmVariant: options.wasmVariant,
        wasmVariantUrls: options.wasmVariantUrls,
        wasmLoaderOptions: options.wasmLoaderOptions,
        suppressWasmStderr: options.suppressWasmStderr,
        width: size.width,
        height: size.height,
        storageWidth: size.storageWidth,
        storageHeight: size.storageHeight,
        threadCount: options.threadCount,
        defaultFont: options.defaultFont,
        fallbackFont: options.fallbackFont,
        fonts: options.fonts,
        logLevel: options.logLevel,
        memoryLimits: options.memoryLimits,
        backend: options.backend,
        uploadMode: options.uploadMode,
        presentationMode: options.presentationMode,
      });
    } catch (error) {
      await controller.destroy();
      throw error;
    }

    if (controller.backend) {
      renderer.#onBackendChange?.(controller.backend, controller.wasmVariant ?? null);
    }

    renderer.#currentRenderSize = size;
    renderer.attachResizeHandling();
    await renderer.updateVideoColorSpace();

    if (options.autoStart ?? true) {
      renderer.start();
    }

    return renderer;
  }

  get metrics(): SubtileVideoRendererMetrics {
    return {
      presentedFrames: this.#presentedFrames,
      skippedFrames: this.#skippedFrames,
      droppedFrames: this.#droppedFrames,
      lateFrames: this.#lateFrames,
      visibilityPaused: this.isVisibilityPaused(),
      lastMediaTimeSeconds: this.#lastMediaTimeSeconds,
      schedulerMode: this.schedulerMode,
      backend: this.controller.backend ?? null,
      wasmVariant: this.controller.wasmVariant ?? null,
      threadCount: this.controller.threadCount ?? null,
      uploadMode: this.#activeUploadMode,
      lastRenderDurationMs: this.#lastRenderDurationMs,
      averageRenderDurationMs: this.#averageRenderDurationMs,
      lastVideoProcessingDurationMs: this.#lastVideoProcessingDurationMs,
      averageVideoProcessingDurationMs: this.#averageVideoProcessingDurationMs,
      lastTurnaroundDurationMs: this.#lastTurnaroundDurationMs,
      averageTurnaroundDurationMs: this.#averageTurnaroundDurationMs,
      renderInFlightDurationMs: this.#renderStartedAtMs === null ? 0 : performance.now() - this.#renderStartedAtMs,
    };
  }

  get schedulerMode(): SchedulerMode {
    return this.video && supportsVideoFrameScheduling(this.video) ? "rvfc" : "raf";
  }

  get timeOffsetSeconds(): number {
    return this.#timeOffsetSeconds;
  }

  set timeOffsetSeconds(value: number) {
    if (this.#timeOffsetSeconds === value) {
      return;
    }

    this.#timeOffsetSeconds = value;
    void this.repaint();
  }

  async loadTrack(ass: ArrayBuffer, fonts: readonly RendererFontAttachment[] = []): Promise<void> {
    await this.controller.loadTrack(ass, fonts);
  }

  async loadTrackText(ass: string, fonts: readonly RendererFontAttachment[] | FontRegistry = []): Promise<void> {
    this.#lastTrackText = ass;
    const bytes = this.#encoder.encode(ass);
    const attachments = fonts instanceof FontRegistry ? fonts.attachmentsForAss(ass) : fonts;
    await this.loadTrack(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), attachments);
  }

  async preloadTrack(ass: ArrayBuffer, fonts: readonly RendererFontAttachment[] = []): Promise<void> {
    await this.controller.preloadTrack(ass, fonts);
  }

  async preloadTrackText(ass: string, fonts: readonly RendererFontAttachment[] | FontRegistry = []): Promise<void> {
    this.#lastTrackText = ass;
    await this.controller.preloadTrackText(ass, fonts);
  }

  async activatePreloadedTrack(): Promise<void> {
    await this.controller.activatePreloadedTrack();
  }

  async pruneEvents(deadlineSeconds: number): Promise<void> {
    await this.controller.pruneEvents(deadlineSeconds);
  }

  async configurePrune(delaySeconds: number): Promise<void> {
    await this.controller.configurePrune(delaySeconds);
  }

  presentVideoFrame(frame: { readonly timestamp: number; readonly displayWidth: number; readonly displayHeight: number }): void {
    const mediaTimeSeconds = frame.timestamp / 1_000_000;
    void this.queueRender(mediaTimeSeconds, {
      mediaTime: mediaTimeSeconds,
      width: frame.displayWidth,
      height: frame.displayHeight,
    });
  }

  async loadTrackUrl(url: string, fonts: readonly RendererFontAttachment[] | FontRegistry = []): Promise<void> {
    await this.controller.loadTrackUrl(url, fonts);
  }

  async processDataText(data: string): Promise<void> {
    await this.controller.processDataText(data);
  }

  async processChunkText(data: string, timeSeconds: number, durationSeconds: number): Promise<void> {
    await this.controller.processChunkText(data, timeSeconds, durationSeconds);
  }

  async addFont(font: RendererFontAttachment): Promise<void> {
    await this.controller.addFont(font);
  }

  async addFonts(fonts: readonly RendererFontAttachment[]): Promise<void> {
    await this.controller.addFonts(fonts);
  }

  async setDefaultFont(fontName: string): Promise<void> {
    await this.controller.setDefaultFont(fontName);
  }

  async reloadFonts(): Promise<void> {
    await this.controller.reloadFonts();
  }

  async createEvent(event: SubtileEventPatch = {}): Promise<number> {
    return this.controller.createEvent(event);
  }

  async createEvents(events: readonly SubtileEventPatch[]): Promise<void> {
    await this.controller.createEvents(events);
  }

  async getEvents(): Promise<readonly SubtileEvent[]> {
    return this.controller.getEvents();
  }

  async setEvent(index: number, event: SubtileEventPatch): Promise<void> {
    await this.controller.setEvent(index, event);
  }

  async removeEvent(index: number): Promise<void> {
    await this.controller.removeEvent(index);
  }

  async removeAllEvents(): Promise<void> {
    await this.controller.removeAllEvents();
  }

  async createStyle(style: SubtileStylePatch = {}): Promise<number> {
    return this.controller.createStyle(style);
  }

  async listStyles(): Promise<readonly SubtileStyle[]> {
    return this.controller.listStyles();
  }

  async getStyles(): Promise<readonly SubtileStyle[]> {
    return this.listStyles();
  }

  async updateStyle(index: number, style: SubtileStylePatch): Promise<void> {
    await this.controller.updateStyle(index, style);
  }

  async setStyle(index: number, style: SubtileStylePatch): Promise<void> {
    await this.updateStyle(index, style);
  }

  async removeStyle(index: number): Promise<void> {
    await this.controller.removeStyle(index);
  }

  async setStyleOverride(style: SubtileStylePatch, bits = 0, fontScale = 1): Promise<void> {
    await this.controller.setStyleOverride(style, bits, fontScale);
  }

  async setStyleOverrideByIndex(styleIndex: number, bits = 0, fontScale = 1): Promise<void> {
    await this.controller.setStyleOverrideByIndex(styleIndex, bits, fontScale);
  }

  async clearStyleOverride(): Promise<void> {
    await this.controller.clearStyleOverride();
  }

  async setRenderOptions(options: RendererRuntimeOptions): Promise<void> {
    await this.controller.setRenderOptions(options);
  }

  async renderFrame(force = false): Promise<void> {
    await this.syncRenderSize(this.measureRenderSize());
    await this.controller.render((this.#currentTime() ?? 0) + this.#timeOffsetSeconds, force);
  }

  renderAt(mediaTimeSeconds: number, request: SubtileRenderRequest = {}): Promise<void> {
    return this.queueRender(mediaTimeSeconds, { mediaTime: mediaTimeSeconds, width: request.width, height: request.height }, request.force);
  }

  repaint(force = false): Promise<void> {
    const mediaTimeSeconds = this.#currentTime();
    return mediaTimeSeconds === null ? Promise.resolve() : this.queueRender(mediaTimeSeconds, undefined, force);
  }

  async freeTrack(): Promise<void> {
    await this.controller.freeTrack();
  }

  async setVideo(video: HTMLVideoElement): Promise<void> {
    this.assertActive();
    const wasRunning = this.#running;

    this.stop();
    this.#detachListeners();
    this.video = video;
    this.#frameSize = undefined;
    this.attachResizeHandling();
    await this.updateVideoColorSpace();
    await this.#remeasure();

    if (wasRunning && !this.#isDestroyed()) {
      this.start();
    }
  }

  start(): void {
    this.assertActive();

    if (this.#running) {
      return;
    }

    this.#running = true;
    this.scheduleNextFrame();
  }

  stop(): void {
    this.#running = false;
    this.cancelScheduledFrame();
  }

  resize(size?: SubtileSurfaceSize): Promise<void> {
    this.#fixedSize = size;
    return this.#remeasure();
  }

  async updateVideoColorSpace(): Promise<void> {
    const colorMetadata = this.video ? detectVideoColorMetadata(this.video) : null;

    if (colorMetadata) {
      await this.controller.setVideoColorSpace(colorMetadata.videoColorSpace, colorMetadata.fullRange);
    }
  }

  async destroy(): Promise<void> {
    if (this.#destroyed) {
      return;
    }

    this.stop();
    this.#destroyed = true;
    this.#detachListeners();
    await this.controller.destroy();
  }

  #detachListeners(): void {
    this.#resizeObserver?.disconnect();
    this.#resizeObserver = undefined;
    this.video?.removeEventListener("loadedmetadata", this.#handleMetadata);
    this.video?.removeEventListener("loadeddata", this.#handleLoadedData);
    this.video?.removeEventListener("seeked", this.#handleSeeked);
    this.video?.removeEventListener("timeupdate", this.#handlePausedTimeUpdate);
    removeDocumentVisibilityListener(this.#handleVisibilityChange);
  }

  #remeasure(): Promise<void> {
    this.#sizeStale = true;
    return this.repaint(true);
  }

  #currentTime(): number | null {
    return this.video ? this.video.currentTime : this.#requestedTimeSeconds;
  }

  #run(task: Promise<void>): void {
    task.catch((error: unknown) => this.#report(error));
  }

  #report(error: unknown): void {
    if (this.#destroyed) {
      return;
    }

    if (this.controller.failed) {
      this.stop();
    }

    this.#onError?.(error instanceof Error ? error : new Error(String(error)));
  }

  private attachResizeHandling(): void {
    this.video?.addEventListener("loadedmetadata", this.#handleMetadata);
    this.video?.addEventListener("loadeddata", this.#handleLoadedData);
    this.video?.addEventListener("seeked", this.#handleSeeked);
    this.video?.addEventListener("timeupdate", this.#handlePausedTimeUpdate);
    addDocumentVisibilityListener(this.#handleVisibilityChange);

    if (typeof ResizeObserver === "function") {
      this.#resizeObserver = new ResizeObserver(() => {
        void this.#remeasure();
      });
      this.#resizeObserver.observe(this.video ?? this.outputCanvas);
    }
  }

  private measureRenderSize(metadata?: VideoFrameMetadataLike): RenderSize {
    if (metadata?.width && metadata.height) {
      this.#frameSize = { width: metadata.width, height: metadata.height };
    }

    const frameWidth = Math.round(this.#frameSize?.width ?? this.video?.videoWidth ?? 0);
    const frameHeight = Math.round(this.#frameSize?.height ?? this.video?.videoHeight ?? 0);
    const displayRect = computeVideoDisplayRect(this.video ?? this.outputCanvas, frameWidth, frameHeight);
    const pixelRatio = firstPositive(globalThis.devicePixelRatio, 1);
    this.#measuredPixelRatio = pixelRatio;

    if (this.#fixedSize) {
      const width = Math.max(1, Math.round(this.#fixedSize.width));
      const height = Math.max(1, Math.round(this.#fixedSize.height));
      return {
        width,
        height,
        storageWidth: frameWidth || width,
        storageHeight: frameHeight || height,
        displayRect,
      };
    }

    const widthScale = frameWidth && this.video?.videoWidth ? frameWidth / this.video.videoWidth : 1;
    const heightScale = frameHeight && this.video?.videoHeight ? frameHeight / this.video.videoHeight : 1;
    const displayWidth = displayRect.width * widthScale * pixelRatio;
    const displayHeight = displayRect.height * heightScale * pixelRatio;
    const renderSize = computeSubtileRenderSize(displayWidth, displayHeight, {
      prescaleFactor: this.prescaleFactor,
      prescaleHeightLimit: this.prescaleHeightLimit,
      maxRenderHeight: this.maxRenderHeight,
    });
    const width = Math.max(1, Math.round(renderSize.width));
    const height = Math.max(1, Math.round(renderSize.height));

    return {
      width,
      height,
      storageWidth: frameWidth || width,
      storageHeight: frameHeight || height,
      displayRect,
    };
  }

  private scheduleNextFrame(): void {
    if (!this.video || !this.#running || this.#destroyed || this.isVisibilityPaused()) {
      return;
    }

    const video = this.video as VideoFrameSchedulingElement;

    if (typeof video.requestVideoFrameCallback === "function") {
      this.#videoFrameHandle = video.requestVideoFrameCallback(this.#handleVideoFrame);
      return;
    }

    this.#animationFrameHandle = requestAnimationFrame(this.#handleAnimationFrame);
  }

  private cancelScheduledFrame(): void {
    const video = this.video as VideoFrameSchedulingElement | undefined;

    if (this.#videoFrameHandle !== undefined && typeof video?.cancelVideoFrameCallback === "function") {
      video.cancelVideoFrameCallback(this.#videoFrameHandle);
    }

    if (this.#animationFrameHandle !== undefined) {
      cancelAnimationFrame(this.#animationFrameHandle);
    }

    this.#videoFrameHandle = undefined;
    this.#animationFrameHandle = undefined;
  }

  private async syncRenderSize(size: RenderSize): Promise<boolean> {
    this.syncOutputCanvasDisplay(size.displayRect);

    if (this.#currentRenderSize && equalRenderSize(this.#currentRenderSize, size)) {
      return false;
    }

    this.#currentRenderSize = size;

    try {
      await this.controller.resize(size.width, size.height, size.storageWidth, size.storageHeight);
    } catch (error) {
      this.#currentRenderSize = undefined;
      this.#sizeStale = true;
      throw error;
    }

    return true;
  }

  private syncOutputCanvasDisplay(rect: VideoDisplayRect): void {
    if (!this.video) {
      return;
    }

    const style = this.outputCanvas.style;

    style.width = `${String(Math.round(rect.width))}px`;
    style.height = `${String(Math.round(rect.height))}px`;
    style.left = `${String(Math.round(rect.x))}px`;
    style.top = `${String(Math.round(rect.y))}px`;
    style.right = "auto";
    style.bottom = "auto";
  }

  private queueRender(mediaTimeSeconds: number, metadata?: VideoFrameMetadataLike, force = false): Promise<void> {
    if (this.#destroyed) {
      return Promise.resolve();
    }

    this.#requestedTimeSeconds = mediaTimeSeconds;

    if (this.isVisibilityPaused()) {
      return Promise.resolve();
    }

    const replaced = this.#pendingRender;

    if (replaced) {
      this.#droppedFrames += 1;
    }

    this.#pendingRender = {
      mediaTimeSeconds,
      metadata: metadata ?? replaced?.metadata,
      force: force || replaced?.force === true,
    };
    this.#flushing ??= this.#flushRenderQueue();
    return this.#flushing;
  }

  async #flushRenderQueue(): Promise<void> {
    try {
      while (this.#pendingRender && !this.#destroyed) {
        const request = this.#pendingRender;
        this.#pendingRender = undefined;

        try {
          await this.#renderRequest(request);
        } catch (error) {
          this.#report(error);
        }
      }
    } finally {
      this.#flushing = undefined;
      this.#renderStartedAtMs = null;
    }
  }

  async #renderRequest(request: PendingRenderRequest): Promise<void> {
    const resized = this.#needsMeasure(request.metadata) && (await this.#syncMeasuredSize(request.metadata));
    const renderStartedAt = performance.now();
    this.#renderStartedAtMs = renderStartedAt;
    const result = await this.#reportIfStuck(
      request.mediaTimeSeconds,
      this.controller.render(request.mediaTimeSeconds + this.#timeOffsetSeconds, request.force || resized),
    );
    const turnaroundDurationMs = performance.now() - renderStartedAt;
    this.#lastRenderDurationMs = result.renderDurationMs;
    this.#averageRenderDurationMs = updateEstimatedDuration(this.#averageRenderDurationMs, result.renderDurationMs);
    this.#lastTurnaroundDurationMs = turnaroundDurationMs;
    this.#averageTurnaroundDurationMs = updateEstimatedDuration(this.#averageTurnaroundDurationMs, turnaroundDurationMs);
    this.#lastMediaTimeSeconds = result.mediaTimeSeconds;
    this.#activeUploadMode = result.uploadMode;

    if (result.presented) {
      this.#presentedFrames += 1;
      this.#onRender?.(result.mediaTimeSeconds, result.renderDurationMs, result.imageCount);
    } else {
      this.#skippedFrames += 1;
    }

    if (result.missingFonts && result.missingFonts.length > 0) {
      this.#onMissingFont?.(result.missingFonts);
      this.#run(this.#loadLazyFonts(result.missingFonts));
    }
  }

  async #reportIfStuck<T>(mediaTimeSeconds: number, render: Promise<T>): Promise<T> {
    const timer = setTimeout(() => {
      this.#report(new Error(`subtitle frame at ${mediaTimeSeconds.toFixed(3)}s has not finished after ${String(stuckRenderMs / 1000)}s`));
    }, stuckRenderMs);

    try {
      return await render;
    } finally {
      clearTimeout(timer);
    }
  }

  #needsMeasure(metadata?: VideoFrameMetadataLike): boolean {
    return (
      this.#sizeStale ||
      this.#measuredPixelRatio !== firstPositive(globalThis.devicePixelRatio, 1) ||
      (!!metadata?.width && !!metadata.height && (metadata.width !== this.#frameSize?.width || metadata.height !== this.#frameSize.height))
    );
  }

  #syncMeasuredSize(metadata?: VideoFrameMetadataLike): Promise<boolean> {
    this.#sizeStale = false;
    return this.syncRenderSize(this.measureRenderSize(metadata));
  }

  #handleVideoFrame: VideoFrameCallback = (now, metadata) => {
    this.#videoFrameHandle = undefined;
    const videoProcessingDurationMs = typeof metadata.processingDuration === "number" ? metadata.processingDuration * 1000 : null;

    if (videoProcessingDurationMs !== null) {
      this.#lastVideoProcessingDurationMs = videoProcessingDurationMs;
      this.#averageVideoProcessingDurationMs = updateEstimatedDuration(this.#averageVideoProcessingDurationMs, videoProcessingDurationMs);
    }

    this.scheduleNextFrame();

    if (isLateVideoFrame(now, metadata.expectedDisplayTime, this.lateFrameThresholdMs)) {
      this.#lateFrames += 1;
      this.#droppedFrames += 1;
      return;
    }

    void this.queueRender(metadata.mediaTime, metadata);
  };

  #handleAnimationFrame = (): void => {
    this.#animationFrameHandle = undefined;
    this.scheduleNextFrame();
    void this.repaint();
  };

  #handleMetadata = (): void => {
    this.#frameSize = undefined;
    void this.#remeasure();
  };

  #handleLoadedData = (): void => {
    this.#run(this.updateVideoColorSpace().then(() => this.repaint(true)));
  };

  #handleSeeked = (): void => {
    void this.repaint(true);
  };

  #handlePausedTimeUpdate = (): void => {
    if (this.video?.paused) {
      void this.repaint();
    }
  };

  async #loadLazyFonts(missingFonts: readonly MissingFontEntry[]): Promise<void> {
    const fonts = (await Promise.all(missingFonts.map((entry) => this.#findFont(entry)))).flat();

    if (fonts.length === 0 || this.#isDestroyed()) {
      return;
    }

    await this.controller.addFonts(fonts);
    await this.repaint(true);
  }

  async #findFont(entry: MissingFontEntry): Promise<RendererFontAttachment[]> {
    const family = entry.family.trim().toLowerCase();
    const source = this.#availableFonts.get(family);
    const key = source ? family : `${family}|${String(entry.bold)}|${String(entry.italic)}`;

    if (!family || this.#fetchedFontKeys.has(key)) {
      return [];
    }

    this.#fetchedFontKeys.add(key);

    try {
      if (!source) {
        const data = await this.#resolveFont?.(entry);
        return data ? [{ name: entry.family, data }] : [];
      }

      const codepoints = this.#lastTrackText ? collectCodepoints(this.#lastTrackText) : new Set<number>();
      return await Promise.all(
        matchFontSubsets(source, codepoints).map(async (subset) => ({
          name: entry.family,
          data: await readFontSource(subset.src),
        })),
      );
    } catch (error) {
      this.#report(error);
      return [];
    }
  }

  #isDestroyed(): boolean {
    return this.#destroyed;
  }

  #handleVisibilityChange = (): void => {
    if (!this.pauseWhenDocumentHidden) {
      return;
    }

    if (this.isVisibilityPaused()) {
      this.cancelScheduledFrame();

      if (this.#pendingRender) {
        this.#pendingRender = undefined;
        this.#droppedFrames += 1;
      }

      return;
    }

    if (this.#running) {
      this.scheduleNextFrame();
    }

    void this.repaint();
  };

  private isVisibilityPaused(): boolean {
    return this.pauseWhenDocumentHidden && isDocumentHidden();
  }

  private assertActive(): void {
    if (this.#destroyed) {
      throw new Error("video renderer is destroyed");
    }
  }
}

export function isLateVideoFrame(now: number, expectedDisplayTime: number | undefined, thresholdMs = 120): boolean {
  if (!Number.isFinite(now) || typeof expectedDisplayTime !== "number" || !Number.isFinite(expectedDisplayTime) || !Number.isFinite(thresholdMs)) {
    return false;
  }

  return now - expectedDisplayTime > finitePositiveOr(thresholdMs, 120);
}

export function isVideoRepaintDiscontinuity(previousMediaTimeSeconds: number | null | undefined, mediaTimeSeconds: number, thresholdSeconds = 0.25): boolean {
  if (
    typeof previousMediaTimeSeconds !== "number" ||
    !Number.isFinite(previousMediaTimeSeconds) ||
    !Number.isFinite(mediaTimeSeconds) ||
    !Number.isFinite(thresholdSeconds)
  ) {
    return false;
  }

  return Math.abs(mediaTimeSeconds - previousMediaTimeSeconds) > finitePositiveOr(thresholdSeconds, 0.25);
}

export function computeVideoDisplayRect(element: HTMLElement, videoWidth: number, videoHeight: number): VideoDisplayRect {
  const clientWidth = firstPositive(element.clientWidth, element.getBoundingClientRect().width, videoWidth);
  const clientHeight = firstPositive(element.clientHeight, element.getBoundingClientRect().height, videoHeight);
  const safeVideoWidth = firstPositive(videoWidth, clientWidth);
  const safeVideoHeight = firstPositive(videoHeight, clientHeight);
  const videoRatio = safeVideoWidth / safeVideoHeight;
  const elementRatio = clientWidth / clientHeight;
  let width = clientWidth;
  let height = clientHeight;
  let x = element.offsetLeft;
  let y = element.offsetTop;

  if (elementRatio > videoRatio) {
    width = clientHeight * videoRatio;
    x += (clientWidth - width) / 2;
  } else {
    height = clientWidth / videoRatio;
    y += (clientHeight - height) / 2;
  }

  return { x, y, width, height };
}

export function videoColorSpaceFromMatrix(matrix: string | null | undefined): VideoColorSpace | null {
  switch (matrix) {
    case "bt2020-ncl":
      return "BT2020";
    case "bt709":
      return "BT709";
    case "bt470bg":
    case "smpte170m":
      return "BT601";
    case "rgb":
      return "RGB";
    default:
      return null;
  }
}

export interface SubtileRenderScaleOptions {
  readonly prescaleFactor?: number;
  readonly prescaleHeightLimit?: number;
  readonly maxRenderHeight?: number;
}

export function computeSubtileRenderSize(width: number, height: number, options: SubtileRenderScaleOptions = {}): { width: number; height: number } {
  if (width <= 0 || height <= 0 || !Number.isFinite(width) || !Number.isFinite(height)) {
    return { width: 0, height: 0 };
  }

  const prescaleFactor = finitePositiveScale(options.prescaleFactor, 1);
  const prescaleHeightLimit = finitePositiveScale(options.prescaleHeightLimit, 1080);
  const maxRenderHeight = finitePositiveOr(options.maxRenderHeight, 0);
  const direction = prescaleFactor < 1 ? -1 : 1;
  let renderHeight = height;

  if (direction * renderHeight * prescaleFactor <= direction * prescaleHeightLimit) {
    renderHeight *= prescaleFactor;
  } else if (direction * renderHeight < direction * prescaleHeightLimit) {
    renderHeight = prescaleHeightLimit;
  }

  if (maxRenderHeight > 0 && renderHeight > maxRenderHeight) {
    renderHeight = maxRenderHeight;
  }

  return { width: width * (renderHeight / height), height: renderHeight };
}

function detectVideoColorMetadata(video: HTMLVideoElement): { videoColorSpace: VideoColorSpace; fullRange: boolean } | null {
  if (typeof VideoFrame !== "function") {
    return null;
  }

  try {
    const frame = new VideoFrame(video);
    const videoColorSpace = videoColorSpaceFromMatrix(frame.colorSpace.matrix);
    const fullRange = frame.colorSpace.fullRange === true;
    frame.close();
    return videoColorSpace ? { videoColorSpace, fullRange } : null;
  } catch {
    return null;
  }
}

async function readFontSource(source: FontSourceBytes): Promise<ArrayBuffer> {
  if (typeof source !== "string") {
    return new Uint8Array(source).slice().buffer;
  }

  const response = await fetch(source);

  if (!response.ok) {
    throw new Error(`font failed to load: ${String(response.status)}`);
  }

  return response.arrayBuffer();
}

function firstPositive(...values: readonly (number | undefined)[]): number {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      return value;
    }
  }

  return 1;
}

function finitePositiveOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function finitePositiveScale(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function normalizeLateFrameThreshold(value: number | undefined): number {
  if (value === undefined || value <= 0) {
    return Number.POSITIVE_INFINITY;
  }

  return Number.isFinite(value) ? value : Number.POSITIVE_INFINITY;
}

function updateEstimatedDuration(previousDurationMs: number, measuredDurationMs: number): number {
  const safeMeasuredDurationMs = finitePositiveOr(measuredDurationMs, 0);

  if (previousDurationMs <= 0) {
    return safeMeasuredDurationMs;
  }

  return previousDurationMs * 0.8 + safeMeasuredDurationMs * 0.2;
}

function isDocumentHidden(): boolean {
  return typeof document === "object" && document.visibilityState === "hidden";
}

function addDocumentVisibilityListener(listener: () => void): void {
  if (typeof document === "object") {
    document.addEventListener("visibilitychange", listener);
  }
}

function removeDocumentVisibilityListener(listener: () => void): void {
  if (typeof document === "object") {
    document.removeEventListener("visibilitychange", listener);
  }
}

function supportsVideoFrameScheduling(video: HTMLVideoElement): boolean {
  return typeof (video as VideoFrameSchedulingElement).requestVideoFrameCallback === "function";
}

function equalRenderSize(left: RenderSize, right: RenderSize): boolean {
  return left.width === right.width && left.height === right.height && left.storageWidth === right.storageWidth && left.storageHeight === right.storageHeight;
}
