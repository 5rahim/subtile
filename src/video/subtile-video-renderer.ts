import { createSubtileWorker, SubtileRendererController } from "../worker/controller";
import type { SubtileEvent, SubtileEventPatch, SubtileStyle, SubtileStylePatch } from "../ass/types";
import type { RendererFontAttachment, RendererPresentationMode, RendererRuntimeOptions } from "../worker/protocol";
import { shouldUseDirectHeapUpload, type ActiveTextureUploadMode, type TextureUploadMode } from "../gpu/webgl2-ass-renderer";
import type { VideoColorSpace } from "../gpu/color";
import { FontRegistry } from "../fonts/font-registry";

export interface SubtileVideoRendererOptions {
  readonly video: HTMLVideoElement;
  readonly outputCanvas: HTMLCanvasElement;
  readonly wasmModuleUrl: string;
  readonly wasmLoaderOptions?: Record<string, unknown>;
  readonly suppressWasmStderr?: boolean;
  readonly worker?: Worker;
  readonly workerUrl?: string | URL;
  readonly threadCount?: number;
  readonly defaultFont?: string;
  readonly fallbackFont?: RendererFontAttachment;
  readonly fonts?: readonly RendererFontAttachment[];
  readonly logLevel?: number;
  readonly memoryLimits?: { readonly glyphLimit: number; readonly bitmapCacheLimit: number };
  readonly uploadMode?: TextureUploadMode;
  readonly presentationMode?: RendererPresentationMode | "auto";
  readonly autoStart?: boolean;
  readonly timeOffsetSeconds?: number;
  readonly lateFrameThresholdMs?: number;
  readonly pauseWhenDocumentHidden?: boolean;
  readonly prescaleFactor?: number;
  readonly prescaleHeightLimit?: number;
  readonly maxRenderHeight?: number;
}

export interface SubtileVideoRendererMetrics {
  readonly presentedFrames: number;
  readonly skippedFrames: number;
  readonly droppedFrames: number;
  readonly lateFrames: number;
  readonly visibilityPaused: boolean;
  readonly lastMediaTimeSeconds: number | null;
  readonly schedulerMode: SchedulerMode;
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

export class SubtileVideoRenderer {
  video: HTMLVideoElement;
  readonly outputCanvas: HTMLCanvasElement;
  readonly controller: SubtileRendererController;
  readonly timeOffsetSeconds: number;
  readonly lateFrameThresholdMs: number;
  readonly pauseWhenDocumentHidden: boolean;
  readonly prescaleFactor: number;
  readonly prescaleHeightLimit: number;
  readonly maxRenderHeight: number;
  readonly #encoder = new TextEncoder();
  #resizeObserver: ResizeObserver | undefined;
  #running = false;
  #destroyed = false;
  #renderInFlight = false;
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
    this.timeOffsetSeconds = options.timeOffsetSeconds ?? 0;
    this.lateFrameThresholdMs = normalizeLateFrameThreshold(options.lateFrameThresholdMs);
    this.pauseWhenDocumentHidden = options.pauseWhenDocumentHidden ?? true;
    this.prescaleFactor = options.prescaleFactor ?? 1;
    this.prescaleHeightLimit = options.prescaleHeightLimit ?? 1080;
    this.maxRenderHeight = options.maxRenderHeight ?? 0;
    this.#activeUploadMode = shouldUseDirectHeapUpload(options.uploadMode ?? "auto") ? "direct" : "copy";
  }

  static async create(options: SubtileVideoRendererOptions): Promise<SubtileVideoRenderer> {
    await waitForMetadata(options.video);
    const worker = options.worker ?? createSubtileWorker(options.workerUrl);
    const controller = new SubtileRendererController({ worker, outputCanvas: options.outputCanvas });
    const renderer = new SubtileVideoRenderer(options, controller);
    const size = renderer.measureRenderSize();
    renderer.syncOutputCanvasDisplay(size.displayRect);

    await controller.init({
      wasmModuleUrl: options.wasmModuleUrl,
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
      uploadMode: options.uploadMode,
      presentationMode: options.presentationMode,
    });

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
    return supportsVideoFrameScheduling(this.video) ? "rvfc" : "raf";
  }

  async loadTrack(ass: ArrayBuffer, fonts: readonly RendererFontAttachment[] = []): Promise<void> {
    await this.controller.loadTrack(ass, fonts);
  }

  async loadTrackText(ass: string, fonts: readonly RendererFontAttachment[] | FontRegistry = []): Promise<void> {
    const bytes = this.#encoder.encode(ass);
    const attachments = fonts instanceof FontRegistry ? fonts.attachmentsForAss(ass) : fonts;
    await this.loadTrack(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), attachments);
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

  async styleOverride(style: SubtileStylePatch, bits = 0, fontScale = 0.3): Promise<void> {
    await this.controller.styleOverride(style, bits, fontScale);
  }

  async styleOverrideFromIndex(styleIndex: number, bits = 0, fontScale = 0.3): Promise<void> {
    await this.controller.styleOverrideFromIndex(styleIndex, bits, fontScale);
  }

  async disableStyleOverride(): Promise<void> {
    await this.controller.disableStyleOverride();
  }

  async setRenderOptions(options: RendererRuntimeOptions): Promise<void> {
    await this.controller.setRenderOptions(options);
  }

  async renderFrame(force = false): Promise<void> {
    const size = this.measureRenderSize();
    await this.syncRenderSize(size);
    await this.controller.render(this.video.currentTime + this.timeOffsetSeconds, force);
  }

  async freeTrack(): Promise<void> {
    await this.controller.freeTrack();
  }

  async setVideo(video: HTMLVideoElement): Promise<void> {
    this.assertActive();
    const wasRunning = this.#running;

    this.stop();
    this.#resizeObserver?.unobserve(this.video);
    this.video.removeEventListener("loadedmetadata", this.#handleMetadata);
    this.video = video;
    await waitForMetadata(this.video);
    this.attachResizeHandling();

    if (wasRunning) {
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

  async resize(): Promise<void> {
    const size = this.measureRenderSize();
    await this.syncRenderSize(size);
  }

  async updateVideoColorSpace(): Promise<void> {
    const videoColorSpace = detectVideoColorSpace(this.video);

    if (videoColorSpace) {
      await this.controller.setVideoColorSpace(videoColorSpace);
    }
  }

  async destroy(): Promise<void> {
    if (this.#destroyed) {
      return;
    }

    this.stop();
    this.#destroyed = true;
    this.#resizeObserver?.disconnect();
    this.video.removeEventListener("loadedmetadata", this.#handleMetadata);
    removeDocumentVisibilityListener(this.#handleVisibilityChange);
    await this.controller.destroy();
  }

  private attachResizeHandling(): void {
    this.video.addEventListener("loadedmetadata", this.#handleMetadata);
    addDocumentVisibilityListener(this.#handleVisibilityChange);

    if (typeof ResizeObserver === "function") {
      this.#resizeObserver = new ResizeObserver(() => {
        void this.resize();
      });
      this.#resizeObserver.observe(this.video);
    }
  }

  private measureRenderSize(metadata?: VideoFrameMetadataLike): RenderSize {
    const storageWidth = Math.max(1, Math.round(firstPositive(metadata?.width, this.video.videoWidth)));
    const storageHeight = Math.max(1, Math.round(firstPositive(metadata?.height, this.video.videoHeight)));
    const displayRect = computeVideoDisplayRect(this.video, storageWidth, storageHeight);
    const pixelRatio = firstPositive(globalThis.devicePixelRatio, 1);
    const widthScale = storageWidth / Math.max(1, this.video.videoWidth || storageWidth);
    const heightScale = storageHeight / Math.max(1, this.video.videoHeight || storageHeight);
    const displayWidth = displayRect.width * widthScale * pixelRatio;
    const displayHeight = displayRect.height * heightScale * pixelRatio;
    const renderSize = computeSubtileRenderSize(displayWidth, displayHeight, {
      prescaleFactor: this.prescaleFactor,
      prescaleHeightLimit: this.prescaleHeightLimit,
      maxRenderHeight: this.maxRenderHeight,
    });
    const width = Math.max(1, Math.round(renderSize.width));
    const height = Math.max(1, Math.round(renderSize.height));

    return { width, height, storageWidth, storageHeight, displayRect };
  }

  private scheduleNextFrame(): void {
    if (!this.#running || this.#destroyed || this.isVisibilityPaused()) {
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
    const video = this.video as VideoFrameSchedulingElement;

    if (this.#videoFrameHandle !== undefined && typeof video.cancelVideoFrameCallback === "function") {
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

    await this.controller.resize(size.width, size.height, size.storageWidth, size.storageHeight);
    this.#currentRenderSize = size;
    return true;
  }

  private syncOutputCanvasDisplay(rect: VideoDisplayRect): void {
    const style = this.outputCanvas.style;

    style.width = `${String(Math.round(rect.width))}px`;
    style.height = `${String(Math.round(rect.height))}px`;
    style.left = `${String(Math.round(rect.x))}px`;
    style.top = `${String(Math.round(rect.y))}px`;
    style.right = "auto";
    style.bottom = "auto";
  }

  private queueRender(mediaTimeSeconds: number, metadata?: VideoFrameMetadataLike, force = false): void {
    if (this.#destroyed || this.isVisibilityPaused()) {
      return;
    }

    if (this.#pendingRender) {
      this.#droppedFrames += 1;
    }

    this.#pendingRender = { mediaTimeSeconds, metadata, force: true };

    if (!this.#renderInFlight) {
      void this.flushRenderQueue();
    }
  }

  private async flushRenderQueue(): Promise<void> {
    if (this.#renderInFlight) {
      return;
    }

    this.#renderInFlight = true;

    try {
      while (this.#pendingRender && !this.#destroyed) {
        const request = this.#pendingRender;
        this.#pendingRender = undefined;

        const size = this.measureRenderSize(request.metadata);
        const resized = await this.syncRenderSize(size);
        const renderStartedAt = performance.now();
        this.#renderStartedAtMs = renderStartedAt;
        const result = await this.controller.render(request.mediaTimeSeconds + this.timeOffsetSeconds, request.force || resized);
        const turnaroundDurationMs = performance.now() - renderStartedAt;
        this.#lastRenderDurationMs = result.renderDurationMs;
        this.#averageRenderDurationMs = updateEstimatedDuration(this.#averageRenderDurationMs, result.renderDurationMs);
        this.#lastTurnaroundDurationMs = turnaroundDurationMs;
        this.#averageTurnaroundDurationMs = updateEstimatedDuration(this.#averageTurnaroundDurationMs, turnaroundDurationMs);
        this.#lastMediaTimeSeconds = result.mediaTimeSeconds;
        this.#activeUploadMode = result.uploadMode;

        if (result.presented) {
          this.#presentedFrames += 1;
        } else {
          this.#skippedFrames += 1;
        }
      }
    } finally {
      this.#renderInFlight = false;
      this.#renderStartedAtMs = null;

      if (this.#pendingRender && !this.#destroyed) {
        void this.flushRenderQueue();
      }
    }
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

    this.queueRender(metadata.mediaTime, metadata);
  };

  #handleAnimationFrame = (): void => {
    this.#animationFrameHandle = undefined;
    this.scheduleNextFrame();
    this.queueRender(this.video.currentTime);
  };

  #handleMetadata = (): void => {
    void this.resize();
    void this.updateVideoColorSpace();
  };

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
      this.queueRender(this.video.currentTime);
    }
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

export function isVideoRepaintDiscontinuity(
  previousMediaTimeSeconds: number | null | undefined,
  mediaTimeSeconds: number,
  thresholdSeconds = 0.25,
): boolean {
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

function detectVideoColorSpace(video: HTMLVideoElement): VideoColorSpace | null {
  if (typeof VideoFrame !== "function") {
    return null;
  }

  try {
    const frame = new VideoFrame(video);
    const colorSpace = videoColorSpaceFromMatrix(frame.colorSpace.matrix);
    frame.close();
    return colorSpace;
  } catch {
    return null;
  }
}

async function waitForMetadata(video: HTMLVideoElement): Promise<void> {
  if (video.readyState >= HTMLMediaElement.HAVE_METADATA) {
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      video.removeEventListener("loadedmetadata", handleLoaded);
      video.removeEventListener("error", handleError);
    };
    const handleLoaded = (): void => {
      cleanup();
      resolve();
    };
    const handleError = (): void => {
      cleanup();
      reject(new Error("video metadata failed to load"));
    };

    video.addEventListener("loadedmetadata", handleLoaded, { once: true });
    video.addEventListener("error", handleError, { once: true });
  });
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
  return (
    left.width === right.width &&
    left.height === right.height &&
    left.storageWidth === right.storageWidth &&
    left.storageHeight === right.storageHeight
  );
}
