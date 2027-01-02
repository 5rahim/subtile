import { afterEach, describe, expect, it, vi } from "vitest";
import { NativeRendererHost, SubtileNativeError, WasmHeap, forEachAssImage, readAssImage, type SubtileWasmModule } from "../src";
import { defaultMemoryLimits } from "../src/wasm/renderer";

class FakeSubtileModule implements SubtileWasmModule {
  readonly wasmMemory = new WebAssembly.Memory({ initial: 1 });
  readonly rendererPtr = 32;
  readonly freed: number[] = [];
  readonly calls: { name: string; args: number[] }[] = [];
  nextPtr = 1024;
  lastError = 0;
  lastChange = 0;
  lastImageCount = 0;
  renderResults: { readonly changed: number; readonly imageCount: number; readonly head?: number }[] = [];
  trackColorSpace = 5;
  loadTrackResults: number[] = [];

  get HEAPU8(): Uint8Array {
    return new Uint8Array(this.wasmMemory.buffer);
  }

  get HEAP8(): Int8Array {
    return new Int8Array(this.wasmMemory.buffer);
  }

  get HEAPU16(): Uint16Array {
    return new Uint16Array(this.wasmMemory.buffer);
  }

  get HEAP16(): Int16Array {
    return new Int16Array(this.wasmMemory.buffer);
  }

  get HEAPU32(): Uint32Array {
    return new Uint32Array(this.wasmMemory.buffer);
  }

  get HEAP32(): Int32Array {
    return new Int32Array(this.wasmMemory.buffer);
  }

  get HEAPF64(): Float64Array {
    return new Float64Array(this.wasmMemory.buffer);
  }

  _subtile_alloc(size: number): number {
    const ptr = this.nextPtr;
    this.nextPtr += align(size, 8);
    return ptr;
  }

  _subtile_free(ptr: number): void {
    this.freed.push(ptr);
  }

  _subtile_ass_image_layout(ptr: number): number {
    this.writeLayout(ptr, [44, 4, 0, 4, 8, 12, 16, 20, 24, 28, 32]);
    return 1;
  }

  _subtile_ass_event_layout(ptr: number): number {
    this.writeLayout(ptr, [48, 0, 8, 16, 20, 24, 28, 32, 36, 40, 44, 48]);
    return 1;
  }

  _subtile_ass_style_layout(ptr: number): number {
    this.writeLayout(ptr, [108, 0, 4, 8, 16, 20, 24, 28, 32, 36, 40, 44, 48, 56, 64, 72, 80, 88, 96, 104, 108, 112, 116, 120, 124, 128, 136]);
    return 1;
  }

  _subtile_ass_track_layout(ptr: number): number {
    this.writeLayout(ptr, [72, 0, 8, 16, 20, 24, 28, 32, 40, 48, 52, 56, 60, 64, 68, 72, 76]);
    return 1;
  }

  _subtile_renderer_create(): number {
    return this.rendererPtr;
  }

  _subtile_renderer_destroy(renderer: number): void {
    this.record("destroy", renderer);
  }

  _subtile_renderer_last_error(): number {
    return this.lastError;
  }

  _subtile_renderer_set_log_level(renderer: number, level: number): number {
    this.record("setLogLevel", renderer, level);
    return 1;
  }

  _subtile_renderer_resize(renderer: number, frameWidth: number, frameHeight: number, storageWidth: number, storageHeight: number): number {
    this.record("resize", renderer, frameWidth, frameHeight, storageWidth, storageHeight);
    return 1;
  }

  _subtile_renderer_set_margins(renderer: number, top: number, bottom: number, left: number, right: number): number {
    this.record("setMargins", renderer, top, bottom, left, right);
    return 1;
  }

  _subtile_renderer_set_use_margins(renderer: number, useMargins: number): number {
    this.record("setUseMargins", renderer, useMargins);
    return 1;
  }

  _subtile_renderer_set_pixel_aspect(renderer: number, pixelAspect: number): number {
    this.record("setPixelAspect", renderer, pixelAspect);
    return 1;
  }

  _subtile_renderer_set_font_scale(renderer: number, fontScale: number): number {
    this.record("setFontScale", renderer, fontScale);
    return 1;
  }

  _subtile_renderer_set_line_spacing(renderer: number, lineSpacing: number): number {
    this.record("setLineSpacing", renderer, lineSpacing);
    return 1;
  }

  _subtile_renderer_set_line_position(renderer: number, linePosition: number): number {
    this.record("setLinePosition", renderer, linePosition);
    return 1;
  }

  _subtile_renderer_set_shaping_level(renderer: number, shapingLevel: number): number {
    this.record("setShapingLevel", renderer, shapingLevel);
    return 1;
  }

  _subtile_renderer_set_hinting(renderer: number, hinting: number): number {
    this.record("setHinting", renderer, hinting);
    return 1;
  }

  _subtile_renderer_set_memory_limits(renderer: number, glyphLimit: number, bitmapCacheLimit: number): number {
    this.record("setMemoryLimits", renderer, glyphLimit, bitmapCacheLimit);
    return 1;
  }

  _subtile_renderer_threads_supported(): number {
    return 0;
  }

  _subtile_renderer_set_thread_count(): number {
    this.lastError = 7;
    return 0;
  }

  _subtile_renderer_reload_fonts(renderer: number): number {
    this.record("reloadFonts", renderer);
    return 1;
  }

  _subtile_renderer_set_default_font(renderer: number, namePtr: number, nameSize: number): number {
    this.record("setDefaultFont", renderer, namePtr, nameSize);
    return 1;
  }

  _subtile_renderer_set_fallback_font(renderer: number, namePtr: number, nameSize: number, dataPtr: number, dataSize: number): number {
    this.record("setFallbackFont", renderer, namePtr, nameSize, dataPtr, dataSize);
    return 1;
  }

  _subtile_renderer_add_font(renderer: number, namePtr: number, nameSize: number, dataPtr: number, dataSize: number): number {
    this.record("addFont", renderer, namePtr, nameSize, dataPtr, dataSize);
    return 1;
  }

  _subtile_renderer_create_track(): number {
    return 1;
  }

  _subtile_renderer_load_track(renderer: number, dataPtr: number, dataSize: number): number {
    this.record("loadTrack", renderer, dataPtr, dataSize);
    const result = this.loadTrackResults.shift() ?? 1;

    if (result !== 1) {
      this.lastError = 5;
    }

    return result;
  }

  _subtile_renderer_process_data(renderer: number, dataPtr: number, dataSize: number): number {
    this.record("processData", renderer, dataPtr, dataSize);
    return 1;
  }

  _subtile_renderer_process_codec_private(): number {
    return 1;
  }

  _subtile_renderer_process_chunk(renderer: number, dataPtr: number, dataSize: number, timeSeconds: number, durationSeconds: number): number {
    this.record("processChunk", renderer, dataPtr, dataSize, timeSeconds, durationSeconds);
    return 1;
  }

  _subtile_renderer_clear_track(): void {
    this.record("clearTrack");
  }

  _subtile_renderer_render_frame(_renderer: number, _timeSeconds: number, forceRepaint: number): number {
    const result = this.renderResults.shift();

    if (result) {
      this.lastChange = result.changed;
      this.lastImageCount = result.imageCount;
      return result.head ?? (result.imageCount > 0 ? 4096 : 0);
    }

    this.lastChange = forceRepaint ? 0 : 2;
    this.lastImageCount = 1;
    return 4096;
  }

  _subtile_renderer_last_change(): number {
    return this.lastChange;
  }

  _subtile_renderer_last_image_count(): number {
    return this.lastImageCount;
  }

  _subtile_renderer_track_color_space(): number {
    return this.trackColorSpace;
  }

  _subtile_renderer_track_ptr(): number {
    return 2048;
  }

  _subtile_renderer_set_check_readorder(renderer: number, checkReadOrder: number): number {
    this.record("setCheckReadOrder", renderer, checkReadOrder);
    return 1;
  }

  _subtile_renderer_step_sub(renderer: number, timeSeconds: number, movement: number): number {
    this.record("stepSub", renderer, timeSeconds, movement);
    return 1.5;
  }

  _subtile_renderer_event_count(): number {
    return 2;
  }

  _subtile_renderer_style_count(): number {
    return 1;
  }

  _subtile_renderer_alloc_event(): number {
    return 2;
  }

  _subtile_renderer_alloc_style(): number {
    return 1;
  }

  _subtile_renderer_event_ptr(_renderer: number, index: number): number {
    return index >= 0 && index < 3 ? 5000 + index * 64 : 0;
  }

  _subtile_renderer_style_ptr(_renderer: number, index: number): number {
    return index >= 0 && index < 2 ? 6000 + index * 192 : 0;
  }

  _subtile_renderer_set_event_string(renderer: number, index: number, field: number, dataPtr: number, dataSize: number): number {
    this.record("setEventString", renderer, index, field, dataPtr, dataSize);
    return 1;
  }

  _subtile_renderer_set_style_string(renderer: number, index: number, field: number, dataPtr: number, dataSize: number): number {
    this.record("setStyleString", renderer, index, field, dataPtr, dataSize);
    return 1;
  }

  _subtile_renderer_remove_event(): number {
    return 1;
  }

  _subtile_renderer_remove_style(): number {
    return 1;
  }

  _subtile_renderer_remove_all_events(): number {
    return 1;
  }

  _subtile_renderer_style_override(renderer: number, stylePtr: number, bits: number, fontScale: number): number {
    this.record("styleOverride", renderer, stylePtr, bits, fontScale);
    return 1;
  }

  _subtile_renderer_style_override_from_index(): number {
    return 1;
  }

  _subtile_renderer_disable_style_override(): number {
    return 1;
  }

  writeLayout(ptr: number, values: readonly number[]): void {
    const view = new DataView(this.wasmMemory.buffer);
    values.forEach((value, index) => view.setUint32(ptr + index * 4, value, true));
  }

  record(name: string, ...args: number[]): void {
    this.calls.push({ name, args });
  }
}

describe("default memory limits", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the caches small and lowers them on devices with little memory", () => {
    vi.stubGlobal("navigator", { deviceMemory: 8 });
    expect(defaultMemoryLimits()).toEqual({ glyphLimit: 8000, bitmapCacheLimit: 40 });
    vi.stubGlobal("navigator", {});
    expect(defaultMemoryLimits()).toEqual({ glyphLimit: 8000, bitmapCacheLimit: 40 });
    vi.stubGlobal("navigator", { deviceMemory: 2 });
    expect(defaultMemoryLimits()).toEqual({ glyphLimit: 1000, bitmapCacheLimit: 16 });
  });
});

describe("wasm heap", () => {
  it("writes utf-8 data and frees the allocation after callback", () => {
    const module = new FakeSubtileModule();
    const heap = new WasmHeap(module);
    let pointer = 0;

    heap.withUtf8("ÅSS", (allocation) => {
      pointer = allocation.ptr;
      expect(Array.from(module.HEAPU8.slice(allocation.ptr, allocation.ptr + allocation.size))).toEqual([195, 133, 83, 83]);
    });

    expect(module.freed).toContain(pointer);
    expect(heap.hasLiveAllocations()).toBe(false);
  });
});

describe("native renderer host", () => {
  it("loads tracks and fonts through wasm heap allocations", () => {
    const module = new FakeSubtileModule();
    const host = createHost(module);
    module.freed.length = 0;

    host.loadTrack("[Script Info]\nScriptType: v4.00+");
    host.addFont("Demo", new Uint8Array([1, 2, 3, 4]));

    expect(module.calls.map(({ name }) => name)).toContain("loadTrack");
    expect(module.calls.map(({ name }) => name)).toContain("addFont");
    expect(module.freed).toHaveLength(3);
    expect(host.trackColorSpace).toBe(5);
  });

  it("wraps event and style mutation actions", () => {
    const module = new FakeSubtileModule();
    const host = createHost(module);

    host.setEventText(0, "hello");
    host.setStyleFontName(0, "Liberation Sans");
    host.applyStyleOverride(host.stylePointer(0));

    expect(module.calls.map(({ name }) => name)).toEqual(["setEventString", "setStyleString", "styleOverride"]);
  });

  it("accepts empty event names, effects and text", () => {
    const module = new FakeSubtileModule();
    const host = createHost(module);
    module.calls.length = 0;

    host.setEvent(0, { name: "", effect: "", text: "" });

    expect(module.calls.map(({ name }) => name)).toEqual([
      "setEventString",
      "setEventString",
      "setEventString",
    ]);
  });

  it("writes dynamic event and style fields into wasm structs", () => {
    const module = new FakeSubtileModule();
    const host = createHost(module);
    const view = new DataView(module.wasmMemory.buffer);
    module.calls.length = 0;

    host.setEvent(0, {
      startMs: 1200,
      durationMs: 3400,
      readOrder: 7,
      layer: 2,
      styleIndex: 1,
      marginLeft: 12,
      marginRight: 14,
      marginVertical: 16,
      name: "actor",
      effect: "karaoke",
      text: "{\\fad(100,100)}hello",
    });
    host.setStyle(0, {
      name: "Live",
      fontFamily: "Noto Sans",
      fontSize: 42,
      primaryColor: 0x00ff88ff,
      bold: -1,
      scaleX: 110,
      scaleY: 95,
      outline: 2.5,
      shadow: 0.5,
      alignment: 8,
      marginVertical: 24,
      blur: 1.2,
      justify: 1,
    });

    const eventPointer = host.eventPointer(0);
    const stylePointer = host.stylePointer(0);

    expect(view.getBigInt64(eventPointer + host.layouts.event.start, true)).toBe(1200n);
    expect(view.getBigInt64(eventPointer + host.layouts.event.duration, true)).toBe(3400n);
    expect(view.getInt32(eventPointer + host.layouts.event.readOrder, true)).toBe(7);
    expect(view.getInt32(eventPointer + host.layouts.event.marginV, true)).toBe(16);
    expect(view.getFloat64(stylePointer + host.layouts.style.fontSize, true)).toBe(42);
    expect(view.getUint32(stylePointer + host.layouts.style.primaryColour, true)).toBe(0x00ff88ff);
    expect(view.getInt32(stylePointer + host.layouts.style.bold, true)).toBe(-1);
    expect(view.getFloat64(stylePointer + host.layouts.style.blur, true)).toBe(1.2);
    expect(module.calls.map(({ name }) => name)).toEqual([
      "setEventString",
      "setEventString",
      "setEventString",
      "setStyleString",
      "setStyleString",
    ]);
  });

  it("rounds fractional event times to milliseconds", () => {
    const module = new FakeSubtileModule();
    const host = createHost(module);
    const view = new DataView(module.wasmMemory.buffer);

    host.setEvent(0, { startMs: 1.1 * 1000, durationMs: 2033.4999 });

    const pointer = host.eventPointer(0);
    expect(view.getBigInt64(pointer + host.layouts.event.start, true)).toBe(1100n);
    expect(view.getBigInt64(pointer + host.layouts.event.duration, true)).toBe(2033n);
    expect(() => host.setEvent(0, { startMs: Number.NaN })).toThrow(TypeError);
  });

  it("wraps renderer options used for resize, margins, shaping, and font reloads", () => {
    const module = new FakeSubtileModule();
    const host = createHost(module);
    module.calls.length = 0;

    host.setUseMargins(true);
    host.setPixelAspect(1.2);
    host.setFontScale(1.1);
    host.setLineSpacing(3);
    host.setLinePosition(85);
    host.setShapingLevel(1);
    host.setHinting(2);
    host.setCheckReadOrder(false);
    host.reloadFonts();
    const step = host.stepSub(12.5, 1);

    expect(step).toBe(1.5);
    expect(module.calls.map(({ name }) => name)).toEqual([
      "setUseMargins",
      "setPixelAspect",
      "setFontScale",
      "setLineSpacing",
      "setLinePosition",
      "setShapingLevel",
      "setHinting",
      "setCheckReadOrder",
      "reloadFonts",
      "stepSub",
    ]);
  });

  it("throws deterministic native errors", () => {
    const module = new FakeSubtileModule();
    const host = createHost(module);

    expect(() => host.eventPointer(99)).toThrow(SubtileNativeError);
  });

  it("frees temporary payloads after failed loads and accepts the next load", () => {
    const module = new FakeSubtileModule();
    module.loadTrackResults = [0, 1];
    const host = createHost(module);

    expect(() => host.loadTrack("bad ass")).toThrow(SubtileNativeError);
    expect(host.heap.hasLiveAllocations()).toBe(false);

    host.loadTrack("[Script Info]\nScriptType: v4.00+");

    expect(host.heap.hasLiveAllocations()).toBe(false);
    expect(module.calls.filter(({ name }) => name === "loadTrack")).toHaveLength(2);
  });

  it("keeps unchanged active frames change-aware for playback", () => {
    const module = new FakeSubtileModule();
    module.renderResults = [{ changed: 0, imageCount: 3, head: 4096 }];
    const host = createHost(module);

    expect(host.renderFrame(12)).toBeNull();
    expect(host.lastChanged).toBe(0);
    expect(host.lastImageCount).toBe(3);
  });

  it("can force an unchanged active frame for seek/start repaint", () => {
    const module = new FakeSubtileModule();
    module.renderResults = [{ changed: 0, imageCount: 3, head: 4096 }];
    const host = createHost(module);

    expect(host.renderFrame(12, true)).toEqual({ head: 4096, changed: 0, imageCount: 3 });
  });

  it("reads ASS_Image nodes without copying bitmap bytes", () => {
    const module = new FakeSubtileModule();
    const host = createHost(module);
    const view = new DataView(module.wasmMemory.buffer);
    const first = 4096;
    const second = 4140;

    writeImage(view, first, { w: 12, h: 5, stride: 16, bitmap: 8192, color: 0xff00aaff, dstX: 20, dstY: 30, next: second, type: 0 });
    writeImage(view, second, { w: 6, h: 3, stride: 8, bitmap: 9000, color: 0x99ffffff, dstX: -2, dstY: 4, next: 0, type: 2 });

    const firstImage = readAssImage(host.heap, host.layouts.image, first);
    const visited: number[] = [];
    const count = forEachAssImage(host.heap, host.layouts.image, first, 2, (_pointer, w) => visited.push(w));

    expect(firstImage.bitmap).toBe(8192);
    expect(count).toBe(2);
    expect(visited).toEqual([12, 6]);
  });
});

function createHost(module: FakeSubtileModule): NativeRendererHost {
  return new NativeRendererHost({ module, frameWidth: 1920, frameHeight: 1080, storageWidth: 1920, storageHeight: 1080 });
}

function align(size: number, alignment: number): number {
  return Math.ceil(size / alignment) * alignment;
}

interface ImageFields {
  readonly w: number;
  readonly h: number;
  readonly stride: number;
  readonly bitmap: number;
  readonly color: number;
  readonly dstX: number;
  readonly dstY: number;
  readonly next: number;
  readonly type: number;
}

function writeImage(view: DataView, pointer: number, fields: ImageFields): void {
  view.setInt32(pointer, fields.w, true);
  view.setInt32(pointer + 4, fields.h, true);
  view.setInt32(pointer + 8, fields.stride, true);
  view.setUint32(pointer + 12, fields.bitmap, true);
  view.setUint32(pointer + 16, fields.color, true);
  view.setInt32(pointer + 20, fields.dstX, true);
  view.setInt32(pointer + 24, fields.dstY, true);
  view.setUint32(pointer + 28, fields.next, true);
  view.setInt32(pointer + 32, fields.type, true);
}
