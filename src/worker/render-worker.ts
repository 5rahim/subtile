import { subtitleColorSpaceFromLibass, type VideoColorSpace } from "../gpu/color";
import { WebGL2AssRenderer } from "../gpu/webgl2-ass-renderer";
import type { SubtileWasmLoader } from "../wasm/exports";
import { loadSubtileWasm, NativeRendererHost } from "../wasm/renderer";
import type { RendererFontAttachment, RendererMessage, RendererResponse, RendererRuntimeOptions } from "./protocol";

interface WorkerState {
  readonly native: NativeRendererHost;
  readonly renderer: WebGL2AssRenderer;
  readonly presentationMode: "direct" | "bitmap";
  videoColorSpace: VideoColorSpace | null;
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

        const module = await loadEmscriptenModule(message.wasmModuleUrl, message.wasmLoaderOptions, message.suppressWasmStderr ?? false);
        const native = new NativeRendererHost({
          module,
          frameWidth: message.width,
          frameHeight: message.height,
          storageWidth: message.storageWidth,
          storageHeight: message.storageHeight,
        });
        const appliedThreadCount = native.setThreadCount(normalizeThreadCount(message.threadCount));
        const renderer = new WebGL2AssRenderer({
          canvas: message.canvas,
          width: message.width,
          height: message.height,
          uploadMode: message.uploadMode,
          threadCount: appliedThreadCount,
        });

        state = { native, renderer, presentationMode: message.presentationMode, videoColorSpace: message.videoColorSpace ?? null };

        if (typeof message.logLevel === "number") {
          native.setLogLevel(message.logLevel);
        }

        if (message.memoryLimits) {
          native.setMemoryLimits(message.memoryLimits.glyphLimit, message.memoryLimits.bitmapCacheLimit);
        }

        if (message.defaultFont) {
          native.setDefaultFont(message.defaultFont);
        }

        if (message.fallbackFont) {
          native.setFallbackFont(message.fallbackFont.name, message.fallbackFont.data);
        }

        addFonts(native, message.fonts ?? []);
        updateColorMatrix();
        post({ type: "ready", id: message.id, threadCount: appliedThreadCount });
        return;
      }

      case "load-track": {
        const current = requireState();
        addFonts(current.native, message.fonts ?? []);
        current.native.loadTrack(message.ass);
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

      case "style-override": {
        const current = requireState();

        if (typeof message.styleIndex === "number") {
          current.native.applyStyleOverrideFromIndex(message.styleIndex, message.bits, message.fontScale);
        } else if (message.style) {
          current.native.applyStyleOverrideFromIndex(current.native.createStyle(message.style), message.bits, message.fontScale);
        } else {
          throw new Error("style override requires style or styleIndex");
        }

        postAck(message);
        return;
      }

      case "disable-style-override": {
        requireState().native.disableStyleOverride();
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
          post({
            type: "frame-skipped",
            id: message.id,
            mediaTimeSeconds: message.mediaTimeSeconds,
            changed: current.native.lastChanged,
            imageCount: current.native.lastImageCount,
            renderDurationMs: performance.now() - renderStartedAt,
            uploadMode: current.renderer.uploadMode,
          });
          return;
        }

        current.renderer.render(current.native.heap, current.native.layouts.image, result.head, result.imageCount);
        const renderDurationMs = performance.now() - renderStartedAt;

        if (current.presentationMode === "direct") {
          post({
            type: "frame",
            id: message.id,
            mediaTimeSeconds: message.mediaTimeSeconds,
            changed: result.changed,
            imageCount: result.imageCount,
            renderDurationMs,
            uploadMode: current.renderer.uploadMode,
          });
          return;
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
            uploadMode: current.renderer.uploadMode,
          },
          [image],
        );
        return;
      }

      case "resize": {
        const current = requireState();
        current.native.resize({
          frameWidth: message.width,
          frameHeight: message.height,
          storageWidth: message.storageWidth,
          storageHeight: message.storageHeight,
        });
        current.renderer.resize(message.width, message.height);
        postAck(message);
        return;
      }

      case "set-video-color-space": {
        requireState().videoColorSpace = message.videoColorSpace;
        updateColorMatrix();
        postAck(message);
        return;
      }

      case "set-upload-mode": {
        requireState().renderer.setUploadMode(message.uploadMode);
        postAck(message);
        return;
      }

      case "reset": {
        const current = requireState();
        current.native.clearTrack();
        current.renderer.render(current.native.heap, current.native.layouts.image, 0, 0);
        postAck(message);
        return;
      }

      case "free-track": {
        const current = requireState();
        current.native.clearTrack();
        current.renderer.render(current.native.heap, current.native.layouts.image, 0, 0);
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

async function loadEmscriptenModule(moduleUrl: string, options: Record<string, unknown> | undefined, suppressStderr: boolean) {
  const loaderModule = (await import(/* webpackIgnore: true */ moduleUrl)) as EmscriptenLoaderModule;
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
  current.renderer.setColorMatrix(subtitleColorSpaceFromLibass(current.native.trackColorSpace), current.videoColorSpace);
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

  state.renderer.destroy();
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
