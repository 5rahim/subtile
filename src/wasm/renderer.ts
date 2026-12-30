import type {
  SubtileEvent,
  SubtileEventPatch,
  SubtileStyle,
  SubtileStylePatch,
} from "../ass/types";
import type { MissingFontEntry, PackedAtlasResult, RgbaDirtyResult } from "../gpu/renderer-types";
import { EventStringField, StyleStringField, SubtileNativeErrorCode, type NativeRendererSize, type NativeRenderResult, type SubtileWasmLoader, type SubtileWasmModule } from "./exports";
import { SubtileNativeError } from "./errors";
import { readAssEventLayout, readAssImageLayout, readAssStyleLayout, readAssTrackLayout, type AssEventLayout, type AssImageLayout, type AssStyleLayout, type AssTrackLayout } from "./layouts";
import { type BinarySource, toUint8Array, WasmHeap, type WasmAllocation } from "./memory";

export interface NativeRendererLayouts {
  readonly image: AssImageLayout;
  readonly event: AssEventLayout;
  readonly style: AssStyleLayout;
  readonly track: AssTrackLayout;
}

export interface NativeRendererHostOptions extends NativeRendererSize {
  readonly module: SubtileWasmModule;
}

export function defaultMemoryLimits(): { readonly glyphLimit: number; readonly bitmapCacheLimit: number } {
  const nav = typeof navigator !== "undefined" ? (navigator as { readonly deviceMemory?: number }) : undefined;
  const lowMemory = typeof nav?.deviceMemory === "number" && nav.deviceMemory <= 2;
  return lowMemory ? { glyphLimit: 1000, bitmapCacheLimit: 32 } : { glyphLimit: 8000, bitmapCacheLimit: 128 };
}

export async function loadSubtileWasm(loader: SubtileWasmLoader, options?: Record<string, unknown>): Promise<SubtileWasmModule> {
  return loader(options);
}

export class NativeRendererHost {
  readonly module: SubtileWasmModule;
  readonly heap: WasmHeap;
  readonly renderer: number;
  readonly layouts: NativeRendererLayouts;
  #atlasHeaderAlloc: WasmAllocation | undefined;
  #rgbaStateAlloc: WasmAllocation | undefined;
  #colorTransformAlloc: WasmAllocation | undefined;
  #timeRangeAlloc: WasmAllocation | undefined;
  #fontNameAlloc: WasmAllocation | undefined;
  #fontMetaAlloc: WasmAllocation | undefined;
  #destroyed = false;

  readonly #atlasResult = {
    status: 0,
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
  };

  readonly #rgbaResult = {
    bufferPtr: 0,
    dirtyX0: 0,
    dirtyY0: 0,
    dirtyX1: 0,
    dirtyY1: 0,
    hasContent: false,
    hadPrevious: false,
  };

  constructor(options: NativeRendererHostOptions) {
    this.module = options.module;
    this.heap = new WasmHeap(options.module);
    this.layouts = this.#readLayouts();
    this.renderer = options.module._subtile_renderer_create(options.frameWidth, options.frameHeight, options.storageWidth, options.storageHeight);

    if (this.renderer === 0) {
      throw new SubtileNativeError("create renderer", SubtileNativeErrorCode.RendererInitFailed);
    }
  }

  destroy(): void {
    if (this.#destroyed) {
      return;
    }

    if (this.#atlasHeaderAlloc) {
      this.heap.free(this.#atlasHeaderAlloc);
      this.#atlasHeaderAlloc = undefined;
    }
    if (this.#rgbaStateAlloc) {
      this.heap.free(this.#rgbaStateAlloc);
      this.#rgbaStateAlloc = undefined;
    }
    if (this.#colorTransformAlloc) {
      this.heap.free(this.#colorTransformAlloc);
      this.#colorTransformAlloc = undefined;
    }
    if (this.#timeRangeAlloc) {
      this.heap.free(this.#timeRangeAlloc);
      this.#timeRangeAlloc = undefined;
    }
    if (this.#fontNameAlloc) {
      this.heap.free(this.#fontNameAlloc);
      this.#fontNameAlloc = undefined;
    }
    if (this.#fontMetaAlloc) {
      this.heap.free(this.#fontMetaAlloc);
      this.#fontMetaAlloc = undefined;
    }

    this.module._subtile_renderer_destroy(this.renderer);
    this.#destroyed = true;
  }

  get hasFrameAtlas(): boolean {
    return this.module._subtile_renderer_has_frame_atlas?.() === 1 && typeof this.module._subtile_renderer_pack_atlas === "function";
  }

  get hasRgbaDirty(): boolean {
    return typeof this.module._subtile_renderer_composite_rgba_dirty === "function";
  }

  get threadsSupported(): boolean {
    return this.module._subtile_renderer_threads_supported() === 1;
  }

  resize(size: NativeRendererSize): void {
    this.#assertSuccess(
      "resize renderer",
      this.module._subtile_renderer_resize(this.renderer, size.frameWidth, size.frameHeight, size.storageWidth, size.storageHeight),
    );
  }

  setLogLevel(level: number): void {
    this.#assertSuccess("set log level", this.module._subtile_renderer_set_log_level(this.renderer, level));
  }

  setMargins(top: number, bottom: number, left: number, right: number): void {
    this.#assertSuccess("set margins", this.module._subtile_renderer_set_margins(this.renderer, top, bottom, left, right));
  }

  setUseMargins(useMargins: boolean): void {
    this.#assertSuccess("set use margins", this.module._subtile_renderer_set_use_margins(this.renderer, useMargins ? 1 : 0));
  }

  setPixelAspect(pixelAspect: number): void {
    this.#assertSuccess("set pixel aspect", this.module._subtile_renderer_set_pixel_aspect(this.renderer, pixelAspect));
  }

  setFontScale(fontScale: number): void {
    this.#assertSuccess("set font scale", this.module._subtile_renderer_set_font_scale(this.renderer, fontScale));
  }

  setLineSpacing(lineSpacing: number): void {
    this.#assertSuccess("set line spacing", this.module._subtile_renderer_set_line_spacing(this.renderer, lineSpacing));
  }

  setLinePosition(linePosition: number): void {
    this.#assertSuccess("set line position", this.module._subtile_renderer_set_line_position(this.renderer, linePosition));
  }

  setShapingLevel(shapingLevel: number): void {
    this.#assertSuccess("set shaping level", this.module._subtile_renderer_set_shaping_level(this.renderer, shapingLevel));
  }

  setHinting(hinting: number): void {
    this.#assertSuccess("set hinting", this.module._subtile_renderer_set_hinting(this.renderer, hinting));
  }

  setMemoryLimits(glyphLimit: number, bitmapCacheLimit: number): void {
    this.#assertSuccess("set memory limits", this.module._subtile_renderer_set_memory_limits(this.renderer, glyphLimit, bitmapCacheLimit));
  }

  setThreadCount(threadCount: number): number {
    const appliedThreadCount = this.module._subtile_renderer_set_thread_count(this.renderer, threadCount);

    if (appliedThreadCount <= 0) {
      throw this.#nativeError("set thread count");
    }

    return appliedThreadCount;
  }

  reloadFonts(): void {
    this.#assertSuccess("reload fonts", this.module._subtile_renderer_reload_fonts(this.renderer));
  }

  setDefaultFont(name: string): void {
    this.heap.withUtf8(name, ({ ptr, size }) => {
      this.#assertSuccess("set default font", this.module._subtile_renderer_set_default_font(this.renderer, ptr, size));
    });
  }

  addFont(name: string, data: BinarySource): void {
    if (typeof this.module._subtile_renderer_add_font_owned === "function") {
      const bytes = toUint8Array(data);
      const ptr = this.module._subtile_alloc(bytes.byteLength);

      if (ptr > 0) {
        this.heap.u8.set(bytes, ptr);
        this.heap.withUtf8(name, (nameAllocation) => {
          this.#assertSuccess(
            "add font",
            this.module._subtile_renderer_add_font_owned?.(this.renderer, nameAllocation.ptr, nameAllocation.size, ptr, bytes.byteLength) ?? 0,
          );
        });
        return;
      }
    }

    this.heap.withUtf8(name, (nameAllocation) => {
      this.heap.withBytes(data, (dataAllocation) => {
        this.#assertSuccess(
          "add font",
          this.module._subtile_renderer_add_font(this.renderer, nameAllocation.ptr, nameAllocation.size, dataAllocation.ptr, dataAllocation.size),
        );
      });
    });
  }

  packAtlas(imagePtr: number, maxSize: number, padding: number, maxPages: number): PackedAtlasResult | null {
    if (typeof this.module._subtile_renderer_pack_atlas !== "function") {
      return null;
    }

    if (!this.#atlasHeaderAlloc) {
      this.#atlasHeaderAlloc = this.heap.malloc(12 * 4);
    }

    const status = this.module._subtile_renderer_pack_atlas(this.renderer, imagePtr, maxSize, padding, maxPages, this.#atlasHeaderAlloc.ptr);
    const i32 = this.heap.i32;
    const base = this.#atlasHeaderAlloc.ptr >> 2;

    if (status <= 0 || (i32[base] ?? 0) <= 0) {
      return null;
    }

    const out = this.#atlasResult;
    out.status = i32[base] ?? 0;
    out.instanceCount = i32[base + 1] ?? 0;
    out.instancesPtr = (i32[base + 2] ?? 0) >>> 0;
    out.bufferPtr = (i32[base + 3] ?? 0) >>> 0;
    out.width = i32[base + 4] ?? 0;
    out.height = i32[base + 5] ?? 0;
    out.pages = i32[base + 6] ?? 0;
    out.pixelsChanged = (i32[base + 7] ?? 0) !== 0;
    out.instancesChanged = (i32[base + 8] ?? 0) !== 0;
    out.dirtyBandCount = i32[base + 9] ?? 0;
    out.dirtyBandsPtr = (i32[base + 10] ?? 0) >>> 0;
    out.reusedStatic = (i32[base + 11] ?? 0) !== 0;
    return out;
  }

  resetAtlas(): void {
    this.module._subtile_renderer_atlas_reset?.(this.renderer);
  }

  compositeRgbaDirty(
    imagePtr: number,
    canvasWidth: number,
    canvasHeight: number,
    colorMatrix?: Float32Array | null,
    colorOffset?: Float32Array | null,
  ): RgbaDirtyResult | null {
    if (typeof this.module._subtile_renderer_composite_rgba_dirty !== "function") {
      return null;
    }

    if (!this.#rgbaStateAlloc) {
      this.#rgbaStateAlloc = this.heap.malloc(7 * 4);
    }

    let matrixPtr = 0;
    let offsetPtr = 0;

    if (colorMatrix && colorOffset && colorMatrix.length >= 9 && colorOffset.length >= 3) {
      if (!this.#colorTransformAlloc) {
        this.#colorTransformAlloc = this.heap.malloc(12 * 4);
      }
      const f32 = this.heap.f32;
      const base = this.#colorTransformAlloc.ptr >> 2;
      f32.set(colorMatrix.subarray(0, 9), base);
      f32.set(colorOffset.subarray(0, 3), base + 9);
      matrixPtr = this.#colorTransformAlloc.ptr;
      offsetPtr = this.#colorTransformAlloc.ptr + 36;
    }

    const ok = this.module._subtile_renderer_composite_rgba_dirty(
      this.renderer,
      imagePtr,
      canvasWidth,
      canvasHeight,
      matrixPtr,
      offsetPtr,
      this.#rgbaStateAlloc.ptr,
    );

    if (ok !== 1) {
      return null;
    }

    const i32 = this.heap.i32;
    const base = this.#rgbaStateAlloc.ptr >> 2;
    const out = this.#rgbaResult;
    out.bufferPtr = (i32[base] ?? 0) >>> 0;
    out.dirtyX0 = i32[base + 1] ?? 0;
    out.dirtyY0 = i32[base + 2] ?? 0;
    out.dirtyX1 = i32[base + 3] ?? 0;
    out.dirtyY1 = i32[base + 4] ?? 0;
    out.hasContent = (i32[base + 5] ?? 0) !== 0;
    out.hadPrevious = (i32[base + 6] ?? 0) !== 0;
    return out;
  }

  pruneEvents(deadlineSeconds: number): void {
    if (typeof this.module._subtile_renderer_prune_events === "function") {
      this.#assertSuccess("prune events", this.module._subtile_renderer_prune_events(this.renderer, deadlineSeconds));
    }
  }

  configurePrune(delaySeconds: number): void {
    if (typeof this.module._subtile_renderer_configure_prune === "function") {
      this.#assertSuccess("configure prune", this.module._subtile_renderer_configure_prune(this.renderer, delaySeconds));
    }
  }

  spliceEvents(firstEid: number, removeCount: number, lines: string): number {
    if (typeof this.module._subtile_renderer_splice_events !== "function") {
      throw new SubtileNativeError("splice events", SubtileNativeErrorCode.Unsupported);
    }

    return this.heap.withUtf8(lines, ({ ptr, size }) => {
      const added = this.module._subtile_renderer_splice_events?.(this.renderer, firstEid, removeCount, ptr, size) ?? -1;
      if (added < 0) {
        throw this.#nativeError("splice events");
      }
      return added;
    });
  }

  setStyleLine(styleIndex: number, line: string): void {
    if (typeof this.module._subtile_renderer_set_style_line !== "function") {
      throw new SubtileNativeError("set style line", SubtileNativeErrorCode.Unsupported);
    }

    this.heap.withUtf8(line, ({ ptr, size }) => {
      this.#assertSuccess("set style line", this.module._subtile_renderer_set_style_line?.(this.renderer, styleIndex, ptr, size) ?? 0);
    });
  }

  resetLayoutState(): void {
    this.module._subtile_renderer_reset_layout_state?.(this.renderer);
  }

  eventsModified(firstEid: number): void {
    this.module._subtile_renderer_events_modified?.(this.renderer, firstEid);
  }

  getEventTimeRange(): { startSeconds: number; endSeconds: number } | null {
    if (typeof this.module._subtile_renderer_event_time_range !== "function") {
      return null;
    }

    if (!this.#timeRangeAlloc) {
      this.#timeRangeAlloc = this.heap.malloc(8);
    }

    if (this.module._subtile_renderer_event_time_range(this.renderer, this.#timeRangeAlloc.ptr) !== 1) {
      return null;
    }

    const i32 = this.heap.i32;
    const base = this.#timeRangeAlloc.ptr >> 2;
    return {
      startSeconds: (i32[base] ?? 0) / 1000,
      endSeconds: (i32[base + 1] ?? 0) / 1000,
    };
  }

  drainMissingFonts(): MissingFontEntry[] {
    if (
      typeof this.module._subtile_renderer_missing_font_count !== "function" ||
      typeof this.module._subtile_renderer_get_missing_font !== "function" ||
      typeof this.module._subtile_renderer_clear_missing_fonts !== "function"
    ) {
      return [];
    }

    const count = this.module._subtile_renderer_missing_font_count(this.renderer);
    if (count <= 0) {
      return [];
    }

    if (!this.#fontNameAlloc) {
      this.#fontNameAlloc = this.heap.malloc(128);
    }
    if (!this.#fontMetaAlloc) {
      this.#fontMetaAlloc = this.heap.malloc(16);
    }

    const entries: MissingFontEntry[] = [];
    for (let i = 0; i < count; i += 1) {
      const len = this.module._subtile_renderer_get_missing_font(this.renderer, i, this.#fontNameAlloc.ptr, 128, this.#fontMetaAlloc.ptr);
      if (len <= 0) {
        continue;
      }

      const i32 = this.heap.i32;
      const base = this.#fontMetaAlloc.ptr >> 2;
      entries.push({
        family: this.heap.readCString(this.#fontNameAlloc.ptr, 128),
        codepoint: (i32[base] ?? 0) >>> 0,
        bold: (i32[base + 1] ?? 0) >>> 0,
        italic: (i32[base + 2] ?? 0) >>> 0,
        stage: (i32[base + 3] ?? 0) >>> 0,
      });
    }

    this.module._subtile_renderer_clear_missing_fonts(this.renderer);
    return entries;
  }

  setFallbackFont(name: string, data: BinarySource): void {
    this.heap.withUtf8(name, (nameAllocation) => {
      this.heap.withBytes(data, (dataAllocation) => {
        this.#assertSuccess(
          "set fallback font",
          this.module._subtile_renderer_set_fallback_font(this.renderer, nameAllocation.ptr, nameAllocation.size, dataAllocation.ptr, dataAllocation.size),
        );
      });
    });
  }

  createTrack(): void {
    this.#assertSuccess("create track", this.module._subtile_renderer_create_track(this.renderer));
  }

  loadTrack(source: string | BinarySource): void {
    if (typeof source === "string") {
      this.heap.withUtf8(source, ({ ptr, size }) => {
        this.#assertSuccess("load track", this.module._subtile_renderer_load_track(this.renderer, ptr, size));
      });
      return;
    }

    this.heap.withBytes(source, ({ ptr, size }) => {
      this.#assertSuccess("load track", this.module._subtile_renderer_load_track(this.renderer, ptr, size));
    });
  }

  processData(source: string | BinarySource): void {
    this.#withTrackBytes(source, "process data", (ptr, size) => this.module._subtile_renderer_process_data(this.renderer, ptr, size));
  }

  processCodecPrivate(source: string | BinarySource): void {
    this.#withTrackBytes(source, "process codec private", (ptr, size) => this.module._subtile_renderer_process_codec_private(this.renderer, ptr, size));
  }

  processChunk(source: string | BinarySource, timeSeconds: number, durationSeconds: number): void {
    this.#withTrackBytes(source, "process chunk", (ptr, size) =>
      this.module._subtile_renderer_process_chunk(this.renderer, ptr, size, timeSeconds, durationSeconds),
    );
  }

  setCheckReadOrder(checkReadOrder: boolean): void {
    this.#assertSuccess("set check readorder", this.module._subtile_renderer_set_check_readorder(this.renderer, checkReadOrder ? 1 : 0));
  }

  stepSub(timeSeconds: number, movement: number): number {
    return this.module._subtile_renderer_step_sub(this.renderer, timeSeconds, movement);
  }

  clearTrack(): void {
    this.module._subtile_renderer_clear_track(this.renderer);
  }

  renderFrame(timeSeconds: number, forceRepaint = false): NativeRenderResult | null {
    const head = this.module._subtile_renderer_render_frame(this.renderer, timeSeconds, forceRepaint ? 1 : 0);
    const changed = this.lastChanged;
    const imageCount = this.lastImageCount;

    if (changed === 0 && !forceRepaint) {
      return null;
    }

    return { head, changed, imageCount };
  }

  get lastChanged(): number {
    return this.module._subtile_renderer_last_change(this.renderer);
  }

  get lastImageCount(): number {
    return this.module._subtile_renderer_last_image_count(this.renderer);
  }

  get trackColorSpace(): number {
    return this.module._subtile_renderer_track_color_space(this.renderer);
  }

  get eventCount(): number {
    return this.module._subtile_renderer_event_count(this.renderer);
  }

  get styleCount(): number {
    return this.module._subtile_renderer_style_count(this.renderer);
  }

  allocEvent(): number {
    const index = this.module._subtile_renderer_alloc_event(this.renderer);

    if (index < 0) {
      throw this.#nativeError("alloc event");
    }

    return index;
  }

  createEvent(event: SubtileEventPatch = {}): number {
    const index = this.allocEvent();
    this.#writeEvent(index, this.eventPointer(index), event);
    return index;
  }

  createEvents(events: readonly SubtileEventPatch[]): void {
    for (const event of events) {
      this.createEvent(event);
    }
  }

  allocStyle(): number {
    const index = this.module._subtile_renderer_alloc_style(this.renderer);

    if (index < 0) {
      throw this.#nativeError("alloc style");
    }

    return index;
  }

  createStyle(style: SubtileStylePatch = {}): number {
    const index = this.allocStyle();
    this.setStyle(index, style);
    return index;
  }

  eventPointer(index: number): number {
    const pointer = this.module._subtile_renderer_event_ptr(this.renderer, index);

    if (pointer === 0) {
      throw this.#nativeError("get event pointer");
    }

    return pointer;
  }

  getEvent(index: number): SubtileEvent {
    return this.#readEvent(this.eventPointer(index));
  }

  getEvents(): SubtileEvent[] {
    const events: SubtileEvent[] = [];

    for (let index = 0; index < this.eventCount; index += 1) {
      events.push(this.getEvent(index));
    }

    return events;
  }

  setEvent(index: number, event: SubtileEventPatch): void {
    this.#writeEvent(index, this.eventPointer(index), event);
    this.eventsModified(index);
  }

  stylePointer(index: number): number {
    const pointer = this.module._subtile_renderer_style_ptr(this.renderer, index);

    if (pointer === 0) {
      throw this.#nativeError("get style pointer");
    }

    return pointer;
  }

  getStyle(index: number): SubtileStyle {
    return this.#readStyle(this.stylePointer(index));
  }

  listStyles(): SubtileStyle[] {
    const styles: SubtileStyle[] = [];

    for (let index = 0; index < this.styleCount; index += 1) {
      styles.push(this.getStyle(index));
    }

    return styles;
  }

  getStyles(): SubtileStyle[] {
    return this.listStyles();
  }

  setStyle(index: number, style: SubtileStylePatch): void {
    this.#writeStyle(index, this.stylePointer(index), style);
    this.eventsModified(0);
  }

  setEventText(index: number, text: string): void {
    this.#setEventString(index, EventStringField.Text, text, "set event text");
  }

  setEventName(index: number, name: string): void {
    this.#setEventString(index, EventStringField.Name, name, "set event name");
  }

  setEventEffect(index: number, effect: string): void {
    this.#setEventString(index, EventStringField.Effect, effect, "set event effect");
  }

  setStyleName(index: number, name: string): void {
    this.#setStyleString(index, StyleStringField.Name, name, "set style name");
  }

  setStyleFontName(index: number, name: string): void {
    this.#setStyleString(index, StyleStringField.FontName, name, "set style font name");
  }

  removeEvent(index: number): void {
    this.#assertSuccess("remove event", this.module._subtile_renderer_remove_event(this.renderer, index));
  }

  removeStyle(index: number): void {
    this.#assertSuccess("remove style", this.module._subtile_renderer_remove_style(this.renderer, index));
  }

  removeAllEvents(): void {
    this.#assertSuccess("remove all events", this.module._subtile_renderer_remove_all_events(this.renderer));
  }

  applyStyleOverride(stylePointer: number, bits = 0, fontScale = 1): void {
    this.#assertSuccess("apply style override", this.module._subtile_renderer_style_override(this.renderer, stylePointer, bits, fontScale));
  }

  applyStyleOverrideFromIndex(index: number, bits = 0, fontScale = 1): void {
    this.#assertSuccess(
      "apply style override from index",
      this.module._subtile_renderer_style_override_from_index(this.renderer, index, bits, fontScale),
    );
  }

  overrideStyle(style: SubtileStylePatch, bits = 0, fontScale = 1): void {
    const index = this.createStyle(style);

    try {
      this.applyStyleOverrideFromIndex(index, bits, fontScale);
    } finally {
      this.removeStyle(index);
    }
  }

  clearStyleOverride(): void {
    this.#assertSuccess("clear style override", this.module._subtile_renderer_disable_style_override(this.renderer));
  }

  #readLayouts(): NativeRendererLayouts {
    return {
      image: readAssImageLayout(this.heap, (ptr, size) => this.module._subtile_ass_image_layout(ptr, size)),
      event: readAssEventLayout(this.heap, (ptr, size) => this.module._subtile_ass_event_layout(ptr, size)),
      style: readAssStyleLayout(this.heap, (ptr, size) => this.module._subtile_ass_style_layout(ptr, size)),
      track: readAssTrackLayout(this.heap, (ptr, size) => this.module._subtile_ass_track_layout(ptr, size)),
    };
  }

  #withTrackBytes(operationSource: string | BinarySource, operation: string, callback: (ptr: number, size: number) => number): void {
    if (typeof operationSource === "string") {
      this.heap.withUtf8(operationSource, ({ ptr, size }) => {
        this.#assertSuccess(operation, callback(ptr, size));
      });
      return;
    }

    this.heap.withBytes(operationSource, ({ ptr, size }) => {
      this.#assertSuccess(operation, callback(ptr, size));
    });
  }

  #setEventString(index: number, field: EventStringField, value: string, operation: string): void {
    this.heap.withUtf8(value, ({ ptr, size }) => {
      this.#assertSuccess(operation, this.module._subtile_renderer_set_event_string(this.renderer, index, field, ptr, size));
    });
  }

  #setStyleString(index: number, field: StyleStringField, value: string, operation: string): void {
    this.heap.withUtf8(value, ({ ptr, size }) => {
      this.#assertSuccess(operation, this.module._subtile_renderer_set_style_string(this.renderer, index, field, ptr, size));
    });
  }

  #readEvent(pointer: number): SubtileEvent {
    const view = this.heap.dataView;
    const layout = this.layouts.event;

    return {
      startMs: Number(view.getBigInt64(pointer + layout.start, true)),
      durationMs: Number(view.getBigInt64(pointer + layout.duration, true)),
      readOrder: view.getInt32(pointer + layout.readOrder, true),
      layer: view.getInt32(pointer + layout.layer, true),
      styleIndex: view.getInt32(pointer + layout.style, true),
      marginLeft: view.getInt32(pointer + layout.marginL, true),
      marginRight: view.getInt32(pointer + layout.marginR, true),
      marginVertical: view.getInt32(pointer + layout.marginV, true),
      name: this.#readCStringPointer(pointer + layout.name),
      effect: this.#readCStringPointer(pointer + layout.effect),
      text: this.#readCStringPointer(pointer + layout.text),
    };
  }

  #writeEvent(index: number, pointer: number, event: SubtileEventPatch): void {
    const view = this.heap.dataView;
    const layout = this.layouts.event;

    if (event.startMs !== undefined) {
      writeInt64(view, pointer + layout.start, event.startMs, "startMs");
    }

    if (event.durationMs !== undefined) {
      writeInt64(view, pointer + layout.duration, event.durationMs, "durationMs");
    }

    writeInt32IfPresent(view, pointer + layout.readOrder, event.readOrder);
    writeInt32IfPresent(view, pointer + layout.layer, event.layer);
    writeInt32IfPresent(view, pointer + layout.style, event.styleIndex);
    writeInt32IfPresent(view, pointer + layout.marginL, event.marginLeft);
    writeInt32IfPresent(view, pointer + layout.marginR, event.marginRight);
    writeInt32IfPresent(view, pointer + layout.marginV, event.marginVertical);

    if (event.name !== undefined) {
      this.setEventName(index, event.name);
    }

    if (event.effect !== undefined) {
      this.setEventEffect(index, event.effect);
    }

    if (event.text !== undefined) {
      this.setEventText(index, event.text);
    }
  }

  #readStyle(pointer: number): SubtileStyle {
    const view = this.heap.dataView;
    const layout = this.layouts.style;

    return {
      name: this.#readCStringPointer(pointer + layout.name),
      fontFamily: this.#readCStringPointer(pointer + layout.fontName),
      fontSize: view.getFloat64(pointer + layout.fontSize, true),
      primaryColor: view.getUint32(pointer + layout.primaryColour, true),
      secondaryColor: view.getUint32(pointer + layout.secondaryColour, true),
      outlineColor: view.getUint32(pointer + layout.outlineColour, true),
      backColor: view.getUint32(pointer + layout.backColour, true),
      bold: view.getInt32(pointer + layout.bold, true),
      italic: view.getInt32(pointer + layout.italic, true),
      underline: view.getInt32(pointer + layout.underline, true),
      strikeOut: view.getInt32(pointer + layout.strikeOut, true),
      scaleX: view.getFloat64(pointer + layout.scaleX, true),
      scaleY: view.getFloat64(pointer + layout.scaleY, true),
      spacing: view.getFloat64(pointer + layout.spacing, true),
      angle: view.getFloat64(pointer + layout.angle, true),
      borderStyle: view.getInt32(pointer + layout.borderStyle, true),
      outline: view.getFloat64(pointer + layout.outline, true),
      shadow: view.getFloat64(pointer + layout.shadow, true),
      alignment: view.getInt32(pointer + layout.alignment, true),
      marginLeft: view.getInt32(pointer + layout.marginL, true),
      marginRight: view.getInt32(pointer + layout.marginR, true),
      marginVertical: view.getInt32(pointer + layout.marginV, true),
      encoding: view.getInt32(pointer + layout.encoding, true),
      treatFontNameAsPattern: view.getInt32(pointer + layout.treatFontnameAsPattern, true),
      blur: view.getFloat64(pointer + layout.blur, true),
      justify: view.getInt32(pointer + layout.justify, true),
    };
  }

  #writeStyle(index: number, pointer: number, style: SubtileStylePatch): void {
    const view = this.heap.dataView;
    const layout = this.layouts.style;
    if (style.name !== undefined) {
      this.setStyleName(index, style.name);
    }

    if (style.fontFamily !== undefined) {
      this.setStyleFontName(index, style.fontFamily);
    }

    writeFloat64IfPresent(view, pointer + layout.fontSize, style.fontSize);
    writeUint32IfPresent(view, pointer + layout.primaryColour, style.primaryColor);
    writeUint32IfPresent(view, pointer + layout.secondaryColour, style.secondaryColor);
    writeUint32IfPresent(view, pointer + layout.outlineColour, style.outlineColor);
    writeUint32IfPresent(view, pointer + layout.backColour, style.backColor);
    writeInt32IfPresent(view, pointer + layout.bold, style.bold);
    writeInt32IfPresent(view, pointer + layout.italic, style.italic);
    writeInt32IfPresent(view, pointer + layout.underline, style.underline);
    writeInt32IfPresent(view, pointer + layout.strikeOut, style.strikeOut);
    writeFloat64IfPresent(view, pointer + layout.scaleX, style.scaleX);
    writeFloat64IfPresent(view, pointer + layout.scaleY, style.scaleY);
    writeFloat64IfPresent(view, pointer + layout.spacing, style.spacing);
    writeFloat64IfPresent(view, pointer + layout.angle, style.angle);
    writeInt32IfPresent(view, pointer + layout.borderStyle, style.borderStyle);
    writeFloat64IfPresent(view, pointer + layout.outline, style.outline);
    writeFloat64IfPresent(view, pointer + layout.shadow, style.shadow);
    writeInt32IfPresent(view, pointer + layout.alignment, style.alignment);
    writeInt32IfPresent(view, pointer + layout.marginL, style.marginLeft);
    writeInt32IfPresent(view, pointer + layout.marginR, style.marginRight);
    writeInt32IfPresent(view, pointer + layout.marginV, style.marginVertical);
    writeInt32IfPresent(view, pointer + layout.encoding, style.encoding);
    writeInt32IfPresent(view, pointer + layout.treatFontnameAsPattern, style.treatFontNameAsPattern);
    writeFloat64IfPresent(view, pointer + layout.blur, style.blur);
    writeInt32IfPresent(view, pointer + layout.justify, style.justify);
  }

  #readCStringPointer(pointerSlot: number): string {
    const pointer = this.heap.dataView.getUint32(pointerSlot, true);
    return pointer === 0 ? "" : this.heap.readCString(pointer);
  }

  #assertSuccess(operation: string, result: number): void {
    if (result !== 1) {
      throw this.#nativeError(operation);
    }
  }

  #nativeError(operation: string): SubtileNativeError {
    return new SubtileNativeError(operation, this.module._subtile_renderer_last_error(this.renderer));
  }
}

function writeInt64(view: DataView, byteOffset: number, value: number, fieldName: string): void {
  const rounded = Math.round(value);

  if (!Number.isSafeInteger(rounded)) {
    throw new TypeError(`${fieldName} must be a finite number of milliseconds`);
  }

  view.setBigInt64(byteOffset, BigInt(rounded), true);
}

function writeInt32IfPresent(view: DataView, byteOffset: number, value: number | undefined): void {
  if (value === undefined) {
    return;
  }

  view.setInt32(byteOffset, value, true);
}

function writeUint32IfPresent(view: DataView, byteOffset: number, value: number | undefined): void {
  if (value === undefined) {
    return;
  }

  view.setUint32(byteOffset, value, true);
}

function writeFloat64IfPresent(view: DataView, byteOffset: number, value: number | undefined): void {
  if (value === undefined) {
    return;
  }

  if (!Number.isFinite(value)) {
    throw new TypeError("value must be finite");
  }

  view.setFloat64(byteOffset, value, true);
}
