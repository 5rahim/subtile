export const enum SubtileNativeErrorCode {
  Ok = 0,
  InvalidArgument = 1,
  AllocationFailed = 2,
  LibassInitFailed = 3,
  RendererInitFailed = 4,
  TrackLoadFailed = 5,
  NoTrack = 6,
  Unsupported = 7,
  IndexOutOfRange = 8,
  TrackState = 9,
}

export const subtileNativeErrorNames: Readonly<Record<SubtileNativeErrorCode, string>> = {
  [SubtileNativeErrorCode.Ok]: "ok",
  [SubtileNativeErrorCode.InvalidArgument]: "invalid argument",
  [SubtileNativeErrorCode.AllocationFailed]: "allocation failed",
  [SubtileNativeErrorCode.LibassInitFailed]: "libass init failed",
  [SubtileNativeErrorCode.RendererInitFailed]: "renderer init failed",
  [SubtileNativeErrorCode.TrackLoadFailed]: "track load failed",
  [SubtileNativeErrorCode.NoTrack]: "no track",
  [SubtileNativeErrorCode.Unsupported]: "unsupported",
  [SubtileNativeErrorCode.IndexOutOfRange]: "index out of range",
  [SubtileNativeErrorCode.TrackState]: "invalid track state",
};

export const enum EventStringField {
  Name = 1,
  Effect = 2,
  Text = 3,
}

export const enum StyleStringField {
  Name = 1,
  FontName = 2,
}

export interface SubtileWasmModule {
  readonly wasmMemory?: WebAssembly.Memory;
  readonly HEAPU8?: Uint8Array;
  readonly HEAP8?: Int8Array;
  readonly HEAPU16?: Uint16Array;
  readonly HEAP16?: Int16Array;
  readonly HEAPU32?: Uint32Array;
  readonly HEAP32?: Int32Array;
  readonly HEAPF32?: Float32Array;
  readonly HEAPF64?: Float64Array;
  _subtile_alloc(size: number): number;
  _subtile_free(ptr: number): void;
  _subtile_ass_image_layout(ptr: number, size: number): number;
  _subtile_ass_event_layout(ptr: number, size: number): number;
  _subtile_ass_style_layout(ptr: number, size: number): number;
  _subtile_ass_track_layout(ptr: number, size: number): number;
  _subtile_renderer_create(frameWidth: number, frameHeight: number, storageWidth: number, storageHeight: number): number;
  _subtile_renderer_destroy(renderer: number): void;
  _subtile_renderer_last_error(renderer: number): number;
  _subtile_renderer_set_log_level(renderer: number, level: number): number;
  _subtile_renderer_resize(renderer: number, frameWidth: number, frameHeight: number, storageWidth: number, storageHeight: number): number;
  _subtile_renderer_set_margins(renderer: number, top: number, bottom: number, left: number, right: number): number;
  _subtile_renderer_set_use_margins(renderer: number, useMargins: number): number;
  _subtile_renderer_set_pixel_aspect(renderer: number, pixelAspect: number): number;
  _subtile_renderer_set_font_scale(renderer: number, fontScale: number): number;
  _subtile_renderer_set_line_spacing(renderer: number, lineSpacing: number): number;
  _subtile_renderer_set_line_position(renderer: number, linePosition: number): number;
  _subtile_renderer_set_shaping_level(renderer: number, shapingLevel: number): number;
  _subtile_renderer_set_hinting(renderer: number, hinting: number): number;
  _subtile_renderer_set_memory_limits(renderer: number, glyphLimit: number, bitmapCacheLimit: number): number;
  _subtile_renderer_threads_supported(): number;
  _subtile_renderer_set_thread_count(renderer: number, threadCount: number): number;
  _subtile_renderer_reload_fonts(renderer: number): number;
  _subtile_renderer_set_default_font(renderer: number, namePtr: number, nameSize: number): number;
  _subtile_renderer_set_fallback_font(renderer: number, namePtr: number, nameSize: number, dataPtr: number, dataSize: number): number;
  _subtile_renderer_add_font(renderer: number, namePtr: number, nameSize: number, dataPtr: number, dataSize: number): number;
  _subtile_renderer_add_font_owned?(renderer: number, namePtr: number, nameSize: number, dataPtr: number, dataSize: number): number;
  _subtile_renderer_create_track(renderer: number): number;
  _subtile_renderer_load_track(renderer: number, dataPtr: number, dataSize: number): number;
  _subtile_renderer_process_data(renderer: number, dataPtr: number, dataSize: number): number;
  _subtile_renderer_process_codec_private(renderer: number, dataPtr: number, dataSize: number): number;
  _subtile_renderer_process_chunk(renderer: number, dataPtr: number, dataSize: number, timeSeconds: number, durationSeconds: number): number;
  _subtile_renderer_clear_track(renderer: number): void;
  _subtile_renderer_render_frame(renderer: number, timeSeconds: number, forceRepaint: number): number;
  _subtile_renderer_last_change(renderer: number): number;
  _subtile_renderer_last_image_count(renderer: number): number;
  _subtile_renderer_track_color_space(renderer: number): number;
  _subtile_renderer_track_ptr(renderer: number): number;
  _subtile_renderer_set_check_readorder(renderer: number, checkReadOrder: number): number;
  _subtile_renderer_step_sub(renderer: number, timeSeconds: number, movement: number): number;
  _subtile_renderer_event_count(renderer: number): number;
  _subtile_renderer_style_count(renderer: number): number;
  _subtile_renderer_alloc_event(renderer: number): number;
  _subtile_renderer_alloc_style(renderer: number): number;
  _subtile_renderer_event_ptr(renderer: number, index: number): number;
  _subtile_renderer_style_ptr(renderer: number, index: number): number;
  _subtile_renderer_set_event_string(renderer: number, index: number, field: number, dataPtr: number, dataSize: number): number;
  _subtile_renderer_set_style_string(renderer: number, index: number, field: number, dataPtr: number, dataSize: number): number;
  _subtile_renderer_remove_event(renderer: number, index: number): number;
  _subtile_renderer_remove_style(renderer: number, index: number): number;
  _subtile_renderer_remove_all_events(renderer: number): number;
  _subtile_renderer_style_override(renderer: number, stylePtr: number, bits: number, fontScale: number): number;
  _subtile_renderer_style_override_from_index(renderer: number, index: number, bits: number, fontScale: number): number;
  _subtile_renderer_disable_style_override(renderer: number): number;
  _subtile_renderer_has_frame_atlas?(): number;
  _subtile_renderer_pack_atlas?(renderer: number, imagePtr: number, maxSize: number, padding: number, maxPages: number, outHeaderPtr: number): number;
  _subtile_renderer_atlas_reset?(renderer: number): void;
  _subtile_renderer_composite_rgba_dirty?(
    renderer: number,
    imagePtr: number,
    canvasWidth: number,
    canvasHeight: number,
    colorMatrixPtr: number,
    colorOffsetPtr: number,
    outStatePtr: number,
  ): number;
  _subtile_renderer_prune_events?(renderer: number, deadlineSeconds: number): number;
  _subtile_renderer_configure_prune?(renderer: number, delaySeconds: number): number;
  _subtile_renderer_splice_events?(renderer: number, firstEid: number, nRemove: number, dataPtr: number, dataSize: number): number;
  _subtile_renderer_set_style_line?(renderer: number, sid: number, dataPtr: number, dataSize: number): number;
  _subtile_renderer_reset_layout_state?(renderer: number): number;
  _subtile_renderer_events_modified?(renderer: number, firstEid: number): number;
  _subtile_renderer_event_time_range?(renderer: number, outRangeMsPtr: number): number;
  _subtile_renderer_missing_font_count?(renderer: number): number;
  _subtile_renderer_get_missing_font?(renderer: number, index: number, outNamePtr: number, outCap: number, outMetaPtr: number): number;
  _subtile_renderer_clear_missing_fonts?(renderer: number): void;
}

export type SubtileWasmLoader = (options?: Record<string, unknown>) => Promise<SubtileWasmModule>;

export interface NativeRendererSize {
  readonly frameWidth: number;
  readonly frameHeight: number;
  readonly storageWidth: number;
  readonly storageHeight: number;
}

export interface NativeRenderResult {
  readonly head: number;
  readonly changed: number;
  readonly imageCount: number;
}
