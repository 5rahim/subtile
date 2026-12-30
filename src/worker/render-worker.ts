import { Canvas2DAssRenderer } from "../gpu/canvas2d-ass-renderer";
import { colorTransformFor, subtitleColorSpaceFromLibass, type ColorTransform, type VideoColorSpace } from "../gpu/color";
import type { ActiveWasmVariant, AssSurfaceRenderer, RenderBackend, TextureUploadMode } from "../gpu/renderer-types";
import { shouldUsePackedAtlas } from "../gpu/skyline-atlas";
import { WebGL1AssRenderer } from "../gpu/webgl1-ass-renderer";
import { WebGL2AssRenderer } from "../gpu/webgl2-ass-renderer";
import { WebGPUAssRenderer } from "../gpu/webgpu-ass-renderer";
import type { SubtileWasmLoader, SubtileWasmModule } from "../wasm/exports";
import { defaultMemoryLimits, loadSubtileWasm, NativeRendererHost } from "../wasm/renderer";
import { deriveWasmVariantUrls, resolveWasmVariantChain } from "../wasm/variants";
import type {
  RendererDirtyRectPayload,
  RendererFontAttachment,
  RendererInitMessage,
  RendererMessage,
  RendererPresentationMode,
  RendererResponse,
  RendererRuntimeOptions,
} from "./protocol";

interface PreloadedTrackSlot {
  readonly ass: ArrayBuffer;
  readonly fonts: readonly RendererFontAttachment[];
}

interface WorkerState {
  readonly native: NativeRendererHost;
  readonly renderer: AssSurfaceRenderer | null;
  readonly presentationMode: RendererPresentationMode;
  readonly wasmVariant: ActiveWasmVariant;
  width: number;
  height: number;
  videoColorSpace: VideoColorSpace | null;
  videoFullRange: boolean;
  colorTransform: ColorTransform;
  lastMediaTimeSeconds: number | null;
  preloadedTrack: PreloadedTrackSlot | null;
}

interface RendererWorkerScope {
  onmessage: ((event: MessageEvent<RendererMessage>) => void) | null;
  postMessage(response: RendererResponse, transfer?: Transferable[]): void;
}

type EmscriptenLoaderModule = SubtileWasmLoader | { readonly default?: SubtileWasmLoader };

const workerScope = self as unknown as RendererWorkerScope;
let state: WorkerState | undefined;

workerScope.onmessage = (event: MessageEvent<RendererMessage>) => {
  void handleMessage(event.data);
};

async function handleMessage(message: RendererMessage): Promise<void> {
  try {
    switch (message.type) {
      case "init": {
        if (state) {
          throw new Error("renderer is already initialized");
        }

        const { module, variant } = await loadBestWasmModule(message);
        const native = new NativeRendererHost({
          module,
          frameWidth: message.width,
          frameHeight: message.height,
          storageWidth: message.storageWidth,
          storageHeight: message.storageHeight,
        });
        const appliedThreadCount = variant === "simd-mt" ? native.setThreadCount(normalizeThreadCount(message.threadCount)) : 1;

        let renderer: AssSurfaceRenderer | null = null;

        if (message.presentationMode !== "main-canvas") {
          if (!message.canvas) {
            throw new Error("OffscreenCanvas is required for direct or bitmap presentation");
          }

          renderer = await createSurfaceRenderer({
            canvas: message.canvas,
            width: message.width,
            height: message.height,
            backend: message.backend ?? "auto",
            uploadMode: message.uploadMode,
            threadCount: appliedThreadCount,
            onContextRestored: repaintLastFrame,
          });
        }

        const initialTransform = colorTransformFor(null, message.videoColorSpace ?? null, message.videoFullRange ?? false);
        state = {
          native,
          renderer,
          presentationMode: message.presentationMode,
          wasmVariant: variant,
          width: message.width,
          height: message.height,
          videoColorSpace: message.videoColorSpace ?? null,
          videoFullRange: message.videoFullRange ?? false,
          colorTransform: initialTransform,
          lastMediaTimeSeconds: null,
          preloadedTrack: null,
        };

        if (typeof message.logLevel === "number") {
          native.setLogLevel(message.logLevel);
        }

        const memoryLimits = message.memoryLimits ?? defaultMemoryLimits();
        native.setMemoryLimits(memoryLimits.glyphLimit, memoryLimits.bitmapCacheLimit);

        if (message.defaultFont) {
          native.setDefaultFont(message.defaultFont);
        }

        if (message.fallbackFont) {
          native.setFallbackFont(message.fallbackFont.name, message.fallbackFont.data);
        }

        addFonts(native, message.fonts ?? []);
        native.reloadFonts();
        updateColorMatrix();
        post({
          type: "ready",
          id: message.id,
          threadCount: appliedThreadCount,
          backend: renderer?.backend ?? "canvas2d",
          wasmVariant: variant,
          hasFrameAtlas: native.hasFrameAtlas,
        });
        return;
      }

      case "load-track": {
        const current = requireState();
        current.preloadedTrack = null;
        addFonts(current.native, message.fonts ?? []);
        current.native.loadTrack(message.ass);
        current.native.resetAtlas();
        updateColorMatrix();
        postAck(message);
        return;
      }

      case "preload-track": {
        const current = requireState();
        current.preloadedTrack = { ass: message.ass, fonts: message.fonts ?? [] };
        postAck(message);
        return;
      }

      case "activate-preloaded-track": {
        const current = requireState();
        if (!current.preloadedTrack) {
          throw new Error("no preloaded track available");
        }
        const slot = current.preloadedTrack;
        current.preloadedTrack = null;
        addFonts(current.native, slot.fonts);
        current.native.loadTrack(slot.ass);
        current.native.resetAtlas();
        updateColorMatrix();
        postAck(message);
        return;
      }

      case "process-data": {
        requireState().native.processData(message.data);
        updateColorMatrix();
        postAck(message);
        return;
      }

      case "process-codec-private": {
        requireState().native.processCodecPrivate(message.data);
        updateColorMatrix();
        postAck(message);
        return;
      }

      case "process-chunk": {
        requireState().native.processChunk(message.data, message.timeSeconds, message.durationSeconds);
        updateColorMatrix();
        postAck(message);
        return;
      }

      case "prune-events": {
        requireState().native.pruneEvents(message.deadlineSeconds);
        postAck(message);
        return;
      }

      case "configure-prune": {
        requireState().native.configurePrune(message.delaySeconds);
        postAck(message);
        return;
      }

      case "splice-events": {
        const added = requireState().native.spliceEvents(message.firstEid, message.removeCount, message.lines);
        post({ type: "index", id: message.id, command: message.type, index: added });
        return;
      }

      case "set-style-line": {
        requireState().native.setStyleLine(message.index, message.line);
        postAck(message);
        return;
      }

      case "get-event-time-range": {
        post({ type: "time-range", id: message.id, range: requireState().native.getEventTimeRange() });
        return;
      }

      case "add-fonts": {
        addFonts(requireState().native, message.fonts);
        postAck(message);
        return;
      }

      case "set-default-font": {
        requireState().native.setDefaultFont(message.fontName);
        postAck(message);
        return;
      }

      case "reload-fonts": {
        requireState().native.reloadFonts();
        postAck(message);
        return;
      }

      case "create-event": {
        const index = requireState().native.createEvent(message.event);
        post({ type: "index", id: message.id, command: message.type, index });
        return;
      }

      case "create-events": {
        requireState().native.createEvents(message.events);
        postAck(message);
        return;
      }

      case "get-events": {
        post({ type: "events", id: message.id, events: requireState().native.getEvents() });
        return;
      }

      case "set-event": {
        requireState().native.setEvent(message.index, message.event);
        postAck(message);
        return;
      }

      case "remove-event": {
        requireState().native.removeEvent(message.index);
        postAck(message);
        return;
      }

      case "remove-all-events": {
        requireState().native.removeAllEvents();
        postAck(message);
        return;
      }

      case "create-style": {
        const index = requireState().native.createStyle(message.style);
        post({ type: "index", id: message.id, command: message.type, index });
        return;
      }

      case "get-styles": {
        post({ type: "styles", id: message.id, styles: requireState().native.getStyles() });
        return;
      }

      case "set-style": {
        requireState().native.setStyle(message.index, message.style);
        postAck(message);
        return;
      }

      case "remove-style": {
        requireState().native.removeStyle(message.index);
        postAck(message);
        return;
      }

      case "set-style-override": {
        const current = requireState();

        if (typeof message.styleIndex === "number") {
          current.native.applyStyleOverrideFromIndex(message.styleIndex, message.bits, message.fontScale);
        } else if (message.style) {
          current.native.overrideStyle(message.style, message.bits, message.fontScale);
        } else {
          throw new Error("style override requires style or styleIndex");
        }

        postAck(message);
        return;
      }

      case "clear-style-override": {
        requireState().native.clearStyleOverride();
        postAck(message);
        return;
      }

      case "set-render-options": {
        applyRuntimeOptions(requireState().native, message.options);
        postAck(message);
        return;
      }

      case "step-sub": {
        post({ type: "step-sub", id: message.id, offsetSeconds: requireState().native.stepSub(message.timeSeconds, message.movement) });
        return;
      }

      case "render": {
        const current = requireState();
        const renderStartedAt = performance.now();
        const result = current.native.renderFrame(message.mediaTimeSeconds, message.force ?? false);

        if (!result) {
          const missingFonts = current.native.drainMissingFonts();
          post({
            type: "frame-skipped",
            id: message.id,
            mediaTimeSeconds: message.mediaTimeSeconds,
            changed: current.native.lastChanged,
            imageCount: current.native.lastImageCount,
            renderDurationMs: performance.now() - renderStartedAt,
            uploadMode: current.renderer?.uploadMode ?? "copy",
            ...(missingFonts.length > 0 ? { missingFonts } : {}),
          });
          return;
        }

        current.lastMediaTimeSeconds = message.mediaTimeSeconds;

        if (current.presentationMode === "main-canvas") {
          const dirty = current.native.compositeRgbaDirty(
            result.head,
            current.width,
            current.height,
            current.colorTransform.matrix,
            current.colorTransform.offset,
          );
          const renderDurationMs = performance.now() - renderStartedAt;
          const missingFonts = current.native.drainMissingFonts();
          const payload = buildDirtyRectPayload(current.native.heap.u8, current.width, current.height, dirty);
          const transfers: Transferable[] = payload?.buffer ? [payload.buffer] : [];
          post(
            {
              type: "frame",
              id: message.id,
              mediaTimeSeconds: message.mediaTimeSeconds,
              dirtyRect: payload,
              changed: result.changed,
              imageCount: result.imageCount,
              renderDurationMs,
              uploadMode: "copy",
              ...(missingFonts.length > 0 ? { missingFonts } : {}),
            },
            transfers,
          );
          return;
        }

        drawFrameToSurface(current, result.head, result.imageCount, result.changed);
        const renderDurationMs = performance.now() - renderStartedAt;
        const missingFonts = current.native.drainMissingFonts();
        const uploadMode = current.renderer?.uploadMode ?? "copy";

        if (current.presentationMode === "direct") {
          post({
            type: "frame",
            id: message.id,
            mediaTimeSeconds: message.mediaTimeSeconds,
            changed: result.changed,
            imageCount: result.imageCount,
            renderDurationMs,
            uploadMode,
            ...(missingFonts.length > 0 ? { missingFonts } : {}),
          });
          return;
        }

        if (!current.renderer) {
          throw new Error("bitmap renderer is missing");
        }

        const image = current.renderer.transferToImageBitmap();
        post(
          {
            type: "frame",
            id: message.id,
            mediaTimeSeconds: message.mediaTimeSeconds,
            image,
            changed: result.changed,
            imageCount: result.imageCount,
            renderDurationMs,
            uploadMode,
            ...(missingFonts.length > 0 ? { missingFonts } : {}),
          },
          [image],
        );
        return;
      }

      case "resize": {
        const current = requireState();
        current.width = message.width;
        current.height = message.height;
        current.native.resize({
          frameWidth: message.width,
          frameHeight: message.height,
          storageWidth: message.storageWidth,
          storageHeight: message.storageHeight,
        });
        current.renderer?.resize(message.width, message.height);
        postAck(message);
        return;
      }

      case "set-video-color-space": {
        const current = requireState();
        current.videoColorSpace = message.videoColorSpace;
        current.videoFullRange = message.fullRange ?? false;
        updateColorMatrix();
        postAck(message);
        return;
      }

      case "set-upload-mode": {
        requireState().renderer?.setUploadMode(message.uploadMode);
        postAck(message);
        return;
      }

      case "reset": {
        const current = requireState();
        current.lastMediaTimeSeconds = null;
        current.preloadedTrack = null;
        current.native.clearTrack();
        current.native.resetAtlas();
        if (current.renderer) {
          drawFrameToSurface(current, 0, 0, 2);
        }
        postAck(message);
        return;
      }

      case "free-track": {
        const current = requireState();
        current.lastMediaTimeSeconds = null;
        current.preloadedTrack = null;
        current.native.clearTrack();
        current.native.resetAtlas();
        if (current.renderer) {
          drawFrameToSurface(current, 0, 0, 2);
        }
        postAck(message);
        return;
      }

      case "destroy": {
        destroyState();
        postAck(message);
        return;
      }
    }
  } catch (error) {
    postError(message.id, error, message.type !== "init");
  }
}

function drawFrameToSurface(current: WorkerState, head: number, imageCount: number, changed: number): void {
  const renderer = current.renderer;
  if (!renderer) {
    return;
  }

  if (renderer.backend === "canvas2d" && renderer.renderRgbaDirty && current.native.hasRgbaDirty) {
    const rgba = current.native.compositeRgbaDirty(
      head,
      current.width,
      current.height,
      current.colorTransform.matrix,
      current.colorTransform.offset,
    );
    if (rgba && renderer.renderRgbaDirty(current.native.heap, rgba, current.width, current.height)) {
      return;
    }
  }

  if (renderer.renderAtlas && current.native.hasFrameAtlas) {
    if (head === 0 || imageCount === 0) {
      renderer.renderAtlas(current.native.heap, {
        status: 1,
        instanceCount: 0,
        instancesPtr: 0,
        bufferPtr: 0,
        width: 0,
        height: 0,
        pages: 0,
        pixelsChanged: false,
        instancesChanged: false,
        dirtyBandCount: 0,
        dirtyBandsPtr: 0,
        reusedStatic: false,
      });
      return;
    }

    if (shouldUsePackedAtlas(current.native.heap, current.native.layouts.image, head, imageCount, renderer.backend, renderer.uploadMode)) {
      const maxSize = Math.min(renderer.maxTextureSize ?? 4096, 8192);
      const maxPages = renderer.backend === "webgl1" ? 1 : Math.min(renderer.maxArrayTextureLayers ?? 64, 256);
      const padding = renderer.backend === "webgl1" ? 1 : 0;
      const atlas = current.native.packAtlas(head, maxSize, padding, maxPages);

      if (atlas && renderer.renderAtlas(current.native.heap, atlas)) {
        return;
      }
    }
  }

  renderer.render(current.native.heap, current.native.layouts.image, head, imageCount, changed);
}

function buildDirtyRectPayload(
  heapView: Uint8Array,
  canvasWidth: number,
  canvasHeight: number,
  dirty: ReturnType<NativeRendererHost["compositeRgbaDirty"]>,
): RendererDirtyRectPayload | undefined {
  if (!dirty) {
    return undefined;
  }

  const x0 = Math.max(0, dirty.dirtyX0);
  const y0 = Math.max(0, dirty.dirtyY0);
  const x1 = Math.min(canvasWidth, dirty.dirtyX1);
  const y1 = Math.min(canvasHeight, dirty.dirtyY1);
  const w = x1 - x0;
  const h = y1 - y0;

  if (!dirty.hasContent || w <= 0 || h <= 0) {
    return {
      width: canvasWidth,
      height: canvasHeight,
      dirtyX0: x0,
      dirtyY0: y0,
      dirtyX1: x1,
      dirtyY1: y1,
      hasContent: false,
      hadPrevious: dirty.hadPrevious,
    };
  }

  const rowStride = canvasWidth * 4;
  const copyBytes = w * 4;
  const tight = new Uint8Array(copyBytes * h);

  for (let row = 0; row < h; row += 1) {
    const srcOff = dirty.bufferPtr + (y0 + row) * rowStride + x0 * 4;
    tight.set(heapView.subarray(srcOff, srcOff + copyBytes), row * copyBytes);
  }

  return {
    width: canvasWidth,
    height: canvasHeight,
    dirtyX0: x0,
    dirtyY0: y0,
    dirtyX1: x1,
    dirtyY1: y1,
    hasContent: true,
    hadPrevious: dirty.hadPrevious,
    buffer: tight.buffer,
  };
}

async function loadBestWasmModule(
  message: RendererInitMessage,
): Promise<{ module: SubtileWasmModule; variant: ActiveWasmVariant }> {
  const chain = resolveWasmVariantChain(message.wasmVariant ?? "auto");
  const urls = deriveWasmVariantUrls(message.wasmModuleUrl, message.wasmVariantUrls);
  const errors: string[] = [];

  const requestedThreads = normalizeThreadCount(message.threadCount);
  const threadedOptions =
    requestedThreads > 1 ? { pthreadPoolSize: requestedThreads - 1, ...message.wasmLoaderOptions } : message.wasmLoaderOptions;

  const attempted = new Set<string>();
  for (const variant of chain) {
    const candidateUrl = urls[variant];
    if (attempted.has(candidateUrl) && chain.length > 1) {
      continue;
    }
    attempted.add(candidateUrl);

    try {
      const poolOptions = variant === "simd-mt" ? threadedOptions : message.wasmLoaderOptions;
      const module = await loadEmscriptenModule(candidateUrl, poolOptions, message.suppressWasmStderr ?? false);
      return { module, variant };
    } catch (error) {
      errors.push(`${variant}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (message.wasmModuleUrl && !attempted.has(message.wasmModuleUrl)) {
    const module = await loadEmscriptenModule(message.wasmModuleUrl, threadedOptions, message.suppressWasmStderr ?? false);
    return { module, variant: module._subtile_renderer_threads_supported() === 1 ? "simd-mt" : "simd-st" };
  }

  throw new Error(`failed to load any wasm variant (${errors.join("; ")})`);
}

async function loadEmscriptenModule(moduleUrl: string, options: Record<string, unknown> | undefined, suppressStderr: boolean) {
  const loaderModule = (await import(/* webpackIgnore: true */ /* @vite-ignore */ moduleUrl)) as EmscriptenLoaderModule;
  const loader = typeof loaderModule === "function" ? loaderModule : loaderModule.default;

  if (typeof loader !== "function") {
    throw new Error("wasm module url did not resolve to an Emscripten loader");
  }

  return loadSubtileWasm(loader, {
    locateFile: (path: string) => new URL(path, moduleUrl).toString(),
    mainScriptUrlOrBlob: moduleUrl,
    ...(suppressStderr ? { printErr: () => undefined } : {}),
    ...options,
  });
}

function addFonts(native: NativeRendererHost, fonts: readonly RendererFontAttachment[]): void {
  for (const font of fonts) {
    native.addFont(font.name, font.data);
  }
}

function applyRuntimeOptions(native: NativeRendererHost, options: RendererRuntimeOptions): void {
  if (options.margins) {
    native.setMargins(options.margins.top, options.margins.bottom, options.margins.left, options.margins.right);
  }

  if (options.useMargins !== undefined) {
    native.setUseMargins(options.useMargins);
  }

  if (options.pixelAspect !== undefined) {
    native.setPixelAspect(options.pixelAspect);
  }

  if (options.fontScale !== undefined) {
    native.setFontScale(options.fontScale);
  }

  if (options.lineSpacing !== undefined) {
    native.setLineSpacing(options.lineSpacing);
  }

  if (options.linePosition !== undefined) {
    native.setLinePosition(options.linePosition);
  }

  if (options.shapingLevel !== undefined) {
    native.setShapingLevel(options.shapingLevel);
  }

  if (options.hinting !== undefined) {
    native.setHinting(options.hinting);
  }

  if (options.checkReadOrder !== undefined) {
    native.setCheckReadOrder(options.checkReadOrder);
  }

  if (options.memoryLimits) {
    native.setMemoryLimits(options.memoryLimits.glyphLimit, options.memoryLimits.bitmapCacheLimit);
  }
}

function updateColorMatrix(): void {
  const current = requireState();
  const subCs = subtitleColorSpaceFromLibass(current.native.trackColorSpace);
  current.colorTransform = colorTransformFor(subCs, current.videoColorSpace, current.videoFullRange);
  current.renderer?.setColorMatrix(subCs, current.videoColorSpace, current.videoFullRange);
}

function repaintLastFrame(): void {
  if (!state || state.lastMediaTimeSeconds === null) {
    return;
  }

  state.native.resetAtlas();
  updateColorMatrix();
  const result = state.native.renderFrame(state.lastMediaTimeSeconds, true);

  if (!result) {
    return;
  }

  drawFrameToSurface(state, result.head, result.imageCount, result.changed);
}

async function createSurfaceRenderer(options: {
  readonly canvas: OffscreenCanvas;
  readonly width: number;
  readonly height: number;
  readonly backend: RenderBackend;
  readonly uploadMode?: TextureUploadMode;
  readonly threadCount: number;
  readonly onContextRestored: () => void;
}): Promise<AssSurfaceRenderer> {
  const { canvas, width, height, backend, uploadMode, threadCount, onContextRestored } = options;

  if (backend === "canvas2d") {
    return new Canvas2DAssRenderer({ canvas, width, height });
  }

  if (backend === "webgl1") {
    return new WebGL1AssRenderer({ canvas, width, height, onContextRestored });
  }

  if (backend === "webgl2") {
    return new WebGL2AssRenderer({ canvas, width, height, uploadMode, threadCount, onContextRestored });
  }

  if (backend === "webgpu") {
    return WebGPUAssRenderer.create({ canvas, width, height, onContextRestored });
  }

  const errors: string[] = [];

  try {
    return new WebGL2AssRenderer({ canvas, width, height, uploadMode, threadCount, onContextRestored });
  } catch (error) {
    errors.push(`webgl2: ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    return new WebGL1AssRenderer({ canvas, width, height, onContextRestored });
  } catch (error) {
    errors.push(`webgl1: ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    return new Canvas2DAssRenderer({ canvas, width, height });
  } catch (error) {
    errors.push(`canvas2d: ${error instanceof Error ? error.message : String(error)}`);
  }

  throw new Error(`no supported rendering backend (${errors.join("; ")})`);
}

function preferredLibassThreadCount(): number {
  const userAgent = navigator.userAgent.toLowerCase();

  if (userAgent.includes("firefox") || !self.crossOriginIsolated) {
    return 1;
  }

  return Math.min(Math.max(1, (navigator.hardwareConcurrency || 2) - 2), 8);
}

function normalizeThreadCount(threadCount: number | undefined): number {
  const requestedThreadCount = Math.trunc(threadCount ?? preferredLibassThreadCount());
  return Math.min(Math.max(1, requestedThreadCount), 8);
}

function requireState(): WorkerState {
  if (!state) {
    throw new Error("renderer is not initialized");
  }

  return state;
}

function destroyState(): void {
  if (!state) {
    return;
  }

  state.renderer?.destroy();
  state.native.destroy();
  state = undefined;
}

function post(response: RendererResponse, transfer: Transferable[] = []): void {
  workerScope.postMessage(response, transfer);
}

function postAck(message: RendererMessage): void {
  post({ type: "ack", id: message.id, command: message.type });
}

function postError(id: number | undefined, error: unknown, recoverable: boolean): void {
  post({ type: "error", id, message: error instanceof Error ? error.message : String(error), recoverable });
}
