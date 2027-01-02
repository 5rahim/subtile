import type { SubtileEvent, SubtileEventPatch, SubtileStyle, SubtileStylePatch } from "../ass/types";
import { FontRegistry } from "../fonts/font-registry";
import { Canvas2DAssRenderer } from "../gpu/canvas2d-ass-renderer";
import { colorTransformFor, subtitleColorSpaceFromLibass, type ColorTransform, type VideoColorSpace } from "../gpu/color";
import type {
  ActiveRenderBackend,
  ActiveTextureUploadMode,
  ActiveWasmVariant,
  AssSurfaceRenderer,
  RenderBackend,
  TextureUploadMode,
} from "../gpu/renderer-types";
import { WebGL1AssRenderer } from "../gpu/webgl1-ass-renderer";
import { WebGL2AssRenderer } from "../gpu/webgl2-ass-renderer";
import { WebGPUAssRenderer } from "../gpu/webgpu-ass-renderer";
import { shouldUsePackedAtlas } from "../gpu/skyline-atlas";
import type { SubtileWasmLoader, SubtileWasmModule } from "../wasm/exports";
import { defaultMemoryLimits, loadSubtileWasm, NativeRendererHost } from "../wasm/renderer";
import { deriveWasmVariantUrls, resolveWasmVariantChain } from "../wasm/variants";
import type { RenderFrameResult, SubtileRendererInitOptions } from "../worker/controller";
import type { RendererFontAttachment, RendererRuntimeOptions } from "../worker/protocol";

type EmscriptenLoaderModule = SubtileWasmLoader | { readonly default?: SubtileWasmLoader };

export class MainThreadSubtileRenderer {
  readonly outputCanvas: HTMLCanvasElement;
  readonly #encoder = new TextEncoder();
  #native: NativeRendererHost | undefined;
  #renderer: AssSurfaceRenderer | undefined;
  #width = 0;
  #height = 0;
  #videoColorSpace: VideoColorSpace | null = null;
  #videoFullRange = false;
  #colorTransform: ColorTransform = colorTransformFor(null, null, false);
  #lastMediaTimeSeconds: number | null = null;
  #preloadedTrack: { readonly ass: ArrayBuffer; readonly fonts: readonly RendererFontAttachment[] } | null = null;
  #wasmVariant: ActiveWasmVariant | undefined;
  #destroyed = false;

  constructor(outputCanvas: HTMLCanvasElement) {
    this.outputCanvas = outputCanvas;
  }

  get backend(): ActiveRenderBackend | undefined {
    return this.#renderer?.backend;
  }

  get wasmVariant(): ActiveWasmVariant | undefined {
    return this.#wasmVariant;
  }

  readonly threadCount = 1;

  get hasFrameAtlas(): boolean {
    return this.#native?.hasFrameAtlas ?? false;
  }

  async init(options: SubtileRendererInitOptions): Promise<void> {
    if (this.#destroyed) {
      throw new Error("main-thread renderer is destroyed");
    }

    const { module, variant } = await this.#loadSingleThreadWasm(options);
    const native = new NativeRendererHost({
      module,
      frameWidth: options.width,
      frameHeight: options.height,
      storageWidth: options.storageWidth,
      storageHeight: options.storageHeight,
    });
    const renderer = await createMainThreadSurface({
      canvas: this.outputCanvas,
      width: options.width,
      height: options.height,
      backend: options.backend ?? "auto",
      uploadMode: options.uploadMode,
      onContextRestored: () => {
        if (this.#lastMediaTimeSeconds !== null) {
          this.#renderInternal(this.#lastMediaTimeSeconds, true);
        }
      },
    });

    this.#native = native;
    this.#renderer = renderer;
    this.#wasmVariant = variant;
    this.#width = options.width;
    this.#height = options.height;
    this.#videoColorSpace = options.videoColorSpace ?? null;
    this.#videoFullRange = options.videoFullRange ?? false;

    if (typeof options.logLevel === "number") {
      native.setLogLevel(options.logLevel);
    }

    const memoryLimits = options.memoryLimits ?? defaultMemoryLimits();
    native.setMemoryLimits(memoryLimits.glyphLimit, memoryLimits.bitmapCacheLimit);

    if (options.defaultFont) {
      native.setDefaultFont(options.defaultFont);
    }

    if (options.fallbackFont) {
      native.setFallbackFont(options.fallbackFont.name, options.fallbackFont.data);
    }

    for (const font of options.fonts ?? []) {
      native.addFont(font.name, font.data);
    }

    native.reloadFonts();
    this.#updateColorMatrix();
  }

  loadTrack(ass: ArrayBuffer, fonts: readonly RendererFontAttachment[] = []): void {
    const native = this.#requireNative();
    this.#preloadedTrack = null;
    for (const font of fonts) {
      native.addFont(font.name, font.data);
    }
    native.loadTrack(ass);
    native.resetAtlas();
    this.#updateColorMatrix();
  }

  loadTrackText(ass: string, fonts: readonly RendererFontAttachment[] | FontRegistry = []): void {
    const attachments = fonts instanceof FontRegistry ? fonts.attachmentsForAss(ass) : fonts;
    this.loadTrack(this.#encodeText(ass), attachments);
  }

  async loadTrackUrl(url: string, fonts: readonly RendererFontAttachment[] | FontRegistry = []): Promise<void> {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`subtitle track failed to load: ${String(response.status)}`);
    }
    this.loadTrackText(await response.text(), fonts);
  }

  preloadTrack(ass: ArrayBuffer, fonts: readonly RendererFontAttachment[] = []): void {
    this.#preloadedTrack = { ass, fonts };
  }

  preloadTrackText(ass: string, fonts: readonly RendererFontAttachment[] | FontRegistry = []): void {
    const attachments = fonts instanceof FontRegistry ? fonts.attachmentsForAss(ass) : fonts;
    this.preloadTrack(this.#encodeText(ass), attachments);
  }

  activatePreloadedTrack(): void {
    if (!this.#preloadedTrack) {
      throw new Error("no preloaded track available");
    }
    const slot = this.#preloadedTrack;
    this.#preloadedTrack = null;
    this.loadTrack(slot.ass, slot.fonts);
  }

  processData(data: ArrayBuffer): void {
    this.#requireNative().processData(data);
    this.#updateColorMatrix();
  }

  processDataText(data: string): void {
    this.processData(this.#encodeText(data));
  }

  processCodecPrivate(data: ArrayBuffer): void {
    this.#requireNative().processCodecPrivate(data);
    this.#updateColorMatrix();
  }

  processChunk(data: ArrayBuffer, timeSeconds: number, durationSeconds: number): void {
    this.#requireNative().processChunk(data, timeSeconds, durationSeconds);
    this.#updateColorMatrix();
  }

  processChunkText(data: string, timeSeconds: number, durationSeconds: number): void {
    this.processChunk(this.#encodeText(data), timeSeconds, durationSeconds);
  }

  pruneEvents(deadlineSeconds: number): void {
    this.#requireNative().pruneEvents(deadlineSeconds);
  }

  configurePrune(delaySeconds: number): void {
    this.#requireNative().configurePrune(delaySeconds);
  }

  addFonts(fonts: readonly RendererFontAttachment[]): void {
    const native = this.#requireNative();
    for (const font of fonts) {
      native.addFont(font.name, font.data);
    }
  }

  setDefaultFont(fontName: string): void {
    this.#requireNative().setDefaultFont(fontName);
  }

  reloadFonts(): void {
    this.#requireNative().reloadFonts();
  }

  createEvent(event: SubtileEventPatch = {}): number {
    return this.#requireNative().createEvent(event);
  }

  createEvents(events: readonly SubtileEventPatch[]): void {
    this.#requireNative().createEvents(events);
  }

  getEvents(): readonly SubtileEvent[] {
    return this.#requireNative().getEvents();
  }

  setEvent(index: number, event: SubtileEventPatch): void {
    this.#requireNative().setEvent(index, event);
  }

  removeEvent(index: number): void {
    this.#requireNative().removeEvent(index);
  }

  removeAllEvents(): void {
    this.#requireNative().removeAllEvents();
  }

  createStyle(style: SubtileStylePatch = {}): number {
    return this.#requireNative().createStyle(style);
  }

  listStyles(): readonly SubtileStyle[] {
    return this.#requireNative().listStyles();
  }

  updateStyle(index: number, style: SubtileStylePatch): void {
    this.#requireNative().setStyle(index, style);
  }

  removeStyle(index: number): void {
    this.#requireNative().removeStyle(index);
  }

  setStyleOverride(style: SubtileStylePatch, bits = 0, fontScale = 1): void {
    this.#requireNative().overrideStyle(style, bits, fontScale);
  }

  clearStyleOverride(): void {
    this.#requireNative().clearStyleOverride();
  }

  setRenderOptions(options: RendererRuntimeOptions): void {
    const native = this.#requireNative();
    if (options.margins) native.setMargins(options.margins.top, options.margins.bottom, options.margins.left, options.margins.right);
    if (options.useMargins !== undefined) native.setUseMargins(options.useMargins);
    if (options.pixelAspect !== undefined) native.setPixelAspect(options.pixelAspect);
    if (options.fontScale !== undefined) native.setFontScale(options.fontScale);
    if (options.lineSpacing !== undefined) native.setLineSpacing(options.lineSpacing);
    if (options.linePosition !== undefined) native.setLinePosition(options.linePosition);
    if (options.shapingLevel !== undefined) native.setShapingLevel(options.shapingLevel);
    if (options.hinting !== undefined) native.setHinting(options.hinting);
    if (options.checkReadOrder !== undefined) native.setCheckReadOrder(options.checkReadOrder);
    if (options.memoryLimits) native.setMemoryLimits(options.memoryLimits.glyphLimit, options.memoryLimits.bitmapCacheLimit);
  }

  resize(width: number, height: number, storageWidth = width, storageHeight = height): void {
    this.#width = width;
    this.#height = height;
    this.#requireNative().resize({ frameWidth: width, frameHeight: height, storageWidth, storageHeight });
    this.#renderer?.resize(width, height);
  }

  setVideoColorSpace(videoColorSpace: VideoColorSpace, fullRange = false): void {
    this.#videoColorSpace = videoColorSpace;
    this.#videoFullRange = fullRange;
    this.#updateColorMatrix();
  }

  setUploadMode(uploadMode: TextureUploadMode): void {
    this.#renderer?.setUploadMode(uploadMode);
  }

  render(mediaTimeSeconds: number, force = false): RenderFrameResult {
    return this.#renderInternal(mediaTimeSeconds, force);
  }

  reset(): void {
    this.#lastMediaTimeSeconds = null;
    this.#preloadedTrack = null;
    const native = this.#requireNative();
    native.clearTrack();
    native.resetAtlas();
    this.#renderer?.render(native.heap, native.layouts.image, 0, 0, 2);
  }

  freeTrack(): void {
    this.reset();
  }

  destroy(): void {
    if (this.#destroyed) {
      return;
    }

    this.#destroyed = true;
    this.#renderer?.destroy();
    this.#native?.destroy();
    this.#renderer = undefined;
    this.#native = undefined;
  }

  #renderInternal(mediaTimeSeconds: number, force: boolean): RenderFrameResult {
    const native = this.#requireNative();
    const renderer = this.#renderer;
    const startedAt = performance.now();
    const result = native.renderFrame(mediaTimeSeconds, force);
    const uploadMode: ActiveTextureUploadMode = renderer?.uploadMode ?? "copy";

    if (!result || !renderer) {
      const missingFonts = native.drainMissingFonts();
      return {
        presented: false,
        mediaTimeSeconds,
        changed: native.lastChanged,
        imageCount: native.lastImageCount,
        renderDurationMs: performance.now() - startedAt,
        uploadMode,
        ...(missingFonts.length > 0 ? { missingFonts } : {}),
      };
    }

    this.#lastMediaTimeSeconds = mediaTimeSeconds;

    if (renderer.backend === "canvas2d" && renderer.renderRgbaDirty && native.hasRgbaDirty) {
      const rgba = native.compositeRgbaDirty(result.head, this.#width, this.#height, this.#colorTransform.matrix, this.#colorTransform.offset);
      if (rgba && renderer.renderRgbaDirty(native.heap, rgba, this.#width, this.#height)) {
        const missingFonts = native.drainMissingFonts();
        return {
          presented: true,
          mediaTimeSeconds,
          changed: result.changed,
          imageCount: result.imageCount,
          renderDurationMs: performance.now() - startedAt,
          uploadMode,
          ...(missingFonts.length > 0 ? { missingFonts } : {}),
        };
      }
    }

    if (renderer.renderAtlas && native.hasFrameAtlas) {
      if (result.head === 0 || result.imageCount === 0) {
        renderer.renderAtlas(native.heap, {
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
        const missingFonts = native.drainMissingFonts();
        return {
          presented: true,
          mediaTimeSeconds,
          changed: result.changed,
          imageCount: result.imageCount,
          renderDurationMs: performance.now() - startedAt,
          uploadMode,
          ...(missingFonts.length > 0 ? { missingFonts } : {}),
        };
      }

      if (shouldUsePackedAtlas(native.heap, native.layouts.image, result.head, result.imageCount, renderer.backend, renderer.uploadMode)) {
        const maxSize = Math.min(renderer.maxTextureSize ?? 4096, 8192);
        const maxPages = renderer.backend === "webgl1" ? 1 : Math.min(renderer.maxArrayTextureLayers ?? 64, 256);
        const padding = renderer.backend === "webgl1" ? 1 : 0;
        const atlas = native.packAtlas(result.head, maxSize, padding, maxPages);
        if (atlas && renderer.renderAtlas(native.heap, atlas)) {
          const missingFonts = native.drainMissingFonts();
          return {
            presented: true,
            mediaTimeSeconds,
            changed: result.changed,
            imageCount: result.imageCount,
            renderDurationMs: performance.now() - startedAt,
            uploadMode,
            ...(missingFonts.length > 0 ? { missingFonts } : {}),
          };
        }
      }
    }

    renderer.render(native.heap, native.layouts.image, result.head, result.imageCount, result.changed);
    const missingFonts = native.drainMissingFonts();
    return {
      presented: true,
      mediaTimeSeconds,
      changed: result.changed,
      imageCount: result.imageCount,
      renderDurationMs: performance.now() - startedAt,
      uploadMode,
      ...(missingFonts.length > 0 ? { missingFonts } : {}),
    };
  }

  async #loadSingleThreadWasm(options: SubtileRendererInitOptions): Promise<{ module: SubtileWasmModule; variant: ActiveWasmVariant }> {
    const chain = resolveWasmVariantChain(options.wasmVariant === "simd-mt" ? "simd-st" : (options.wasmVariant ?? "simd-st"), {
      crossOriginIsolated: false,
      hasSharedArrayBuffer: false,
      supportsSimd: resolveWasmVariantChain("auto").some((v) => v.startsWith("simd")),
      allowThreads: false,
    });
    const urls = deriveWasmVariantUrls(options.wasmModuleUrl, options.wasmVariantUrls);
    const errors: string[] = [];

    for (const variant of chain) {
      try {
        const url = urls[variant];
        const loaderModule = (await import(/* webpackIgnore: true */ /* @vite-ignore */ url)) as EmscriptenLoaderModule;
        const loader = typeof loaderModule === "function" ? loaderModule : loaderModule.default;
        if (typeof loader !== "function") {
          throw new Error("wasm module url did not resolve to an Emscripten loader");
        }
        const module = await loadSubtileWasm(loader, {
          locateFile: (path: string) => new URL(path, url).toString(),
          mainScriptUrlOrBlob: url,
          ...(options.suppressWasmStderr ? { printErr: () => undefined } : {}),
          ...options.wasmLoaderOptions,
        });
        return { module, variant };
      } catch (error) {
        errors.push(`${variant}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    throw new Error(`failed to load single-threaded wasm (${errors.join("; ")})`);
  }

  #updateColorMatrix(): void {
    const native = this.#requireNative();
    const subCs = subtitleColorSpaceFromLibass(native.trackColorSpace);
    this.#colorTransform = colorTransformFor(subCs, this.#videoColorSpace, this.#videoFullRange);
    this.#renderer?.setColorMatrix(subCs, this.#videoColorSpace, this.#videoFullRange);
  }

  #encodeText(value: string): ArrayBuffer {
    const bytes = this.#encoder.encode(value);
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }

  #requireNative(): NativeRendererHost {
    if (!this.#native) {
      throw new Error("main-thread renderer is not initialized");
    }
    return this.#native;
  }
}

async function createMainThreadSurface(options: {
  readonly canvas: HTMLCanvasElement;
  readonly width: number;
  readonly height: number;
  readonly backend: RenderBackend;
  readonly uploadMode?: TextureUploadMode;
  readonly onContextRestored: () => void;
}): Promise<AssSurfaceRenderer> {
  const { canvas, width, height, backend, uploadMode, onContextRestored } = options;

  if (backend === "canvas2d") return new Canvas2DAssRenderer({ canvas, width, height });
  if (backend === "webgl1") return new WebGL1AssRenderer({ canvas, width, height, uploadMode, onContextRestored });
  if (backend === "webgl2") return new WebGL2AssRenderer({ canvas, width, height, uploadMode, threadCount: 1, onContextRestored });
  if (backend === "webgpu") return WebGPUAssRenderer.create({ canvas, width, height, onContextRestored });

  try {
    return new WebGL2AssRenderer({ canvas, width, height, uploadMode, threadCount: 1, onContextRestored });
  } catch {
    try {
      return new WebGL1AssRenderer({ canvas, width, height, uploadMode, onContextRestored });
    } catch {
      return new Canvas2DAssRenderer({ canvas, width, height });
    }
  }
}
