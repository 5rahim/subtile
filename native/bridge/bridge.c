#include "bridge.h"

#include <ass/ass.h>
#include <emscripten/emscripten.h>
#include <math.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define SUBTILE_DEFAULT_FONT "sans-serif"
#define SUBTILE_DEFAULT_LOG_LEVEL 5

struct SubtileRenderer {
  ASS_Library *library;
  ASS_Renderer *renderer;
  ASS_Track *track;
  char *default_font;
  SubtileError last_error;
  int last_change;
  int last_image_count;
  int track_color_space;
  int log_level;
};

static int valid_size(int value) {
  return value > 0;
}

static int fail(SubtileRenderer *renderer, SubtileError error) {
  if (renderer) {
    renderer->last_error = error;
  }

  return 0;
}

static int valid_index(int index, int count) {
  return index >= 0 && index < count;
}

static char *copy_c_string(const char *value, int value_size) {
  if (!value || value_size < 0) {
    return NULL;
  }

  char *copy = (char *)malloc((size_t)value_size + 1);
  if (!copy) {
    return NULL;
  }

  if (value_size > 0) {
    memcpy(copy, value, (size_t)value_size);
  }

  copy[value_size] = '\0';
  return copy;
}

static char *copy_ass_string(const char *value, int value_size) {
  if (!value || value_size < 0) {
    return NULL;
  }

  char *copy = (char *)ass_malloc((size_t)value_size + 1);
  if (!copy) {
    return NULL;
  }

  if (value_size > 0) {
    memcpy(copy, value, (size_t)value_size);
  }

  copy[value_size] = '\0';
  return copy;
}

static int replace_ass_string(SubtileRenderer *renderer, char **target, const char *value, int value_size) {
  if (!target || !value || value_size < 0) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  char *copy = copy_ass_string(value, value_size);
  if (!copy) {
    return fail(renderer, SUBTILE_ERROR_ALLOCATION_FAILED);
  }

  ass_free(*target);
  *target = copy;
  renderer->last_error = SUBTILE_OK;
  return 1;
}

static char *copy_empty_ass_string(void) {
  static const char empty[] = "";
  return copy_ass_string(empty, 0);
}

static ASS_Event *event_at(SubtileRenderer *renderer, int index) {
  if (!renderer || !renderer->track || !valid_index(index, renderer->track->n_events)) {
    fail(renderer, renderer && !renderer->track ? SUBTILE_ERROR_NO_TRACK : SUBTILE_ERROR_INDEX_OUT_OF_RANGE);
    return NULL;
  }

  return &renderer->track->events[index];
}

static ASS_Style *style_at(SubtileRenderer *renderer, int index) {
  if (!renderer || !renderer->track || !valid_index(index, renderer->track->n_styles)) {
    fail(renderer, renderer && !renderer->track ? SUBTILE_ERROR_NO_TRACK : SUBTILE_ERROR_INDEX_OUT_OF_RANGE);
    return NULL;
  }

  return &renderer->track->styles[index];
}

static void log_callback(int level, const char *fmt, va_list args, void *data) {
  SubtileRenderer *renderer = (SubtileRenderer *)data;
  int log_level = renderer ? renderer->log_level : SUBTILE_DEFAULT_LOG_LEVEL;

  if (level > log_level) {
    return;
  }

  fputs("Subtile: ", stderr);
  vfprintf(stderr, fmt, args);
  fputc('\n', stderr);
}

static void threaded_log_callback(int level, const char *fmt, va_list args, void *data) {
  (void)level;
  (void)fmt;
  (void)args;
  (void)data;
}

static int apply_default_fonts(SubtileRenderer *renderer) {
  if (!renderer || !renderer->renderer || !renderer->default_font) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_set_fonts(renderer->renderer, NULL, renderer->default_font, ASS_FONTPROVIDER_NONE, NULL, 1);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

static long long seconds_to_ms(double seconds) {
  return (long long)llround(seconds * 1000.0);
}

static void update_track_metadata(SubtileRenderer *renderer) {
  renderer->track_color_space = renderer->track ? renderer->track->YCbCrMatrix : 0;
}

static void initialize_event(ASS_Event *event) {
  event->Name = copy_empty_ass_string();
  event->Effect = copy_empty_ass_string();
  event->Text = copy_empty_ass_string();
}

static void initialize_style(ASS_Style *style) {
  style->Name = copy_empty_ass_string();
  style->FontName = copy_empty_ass_string();
  style->FontSize = 20.0;
  style->ScaleX = 1.0;
  style->ScaleY = 1.0;
  style->BorderStyle = 1;
  style->Alignment = VALIGN_SUB | HALIGN_CENTER;
  style->Encoding = 1;
  style->Justify = ASS_JUSTIFY_AUTO;
}

EMSCRIPTEN_KEEPALIVE
void *subtile_alloc(size_t size) {
  if (size == 0) {
    return NULL;
  }

  return malloc(size);
}

EMSCRIPTEN_KEEPALIVE
void subtile_free(void *ptr) {
  free(ptr);
}

EMSCRIPTEN_KEEPALIVE
int subtile_ass_image_layout(SubtileAssImageLayout *out_layout, size_t out_size) {
  if (!out_layout || out_size < sizeof(SubtileAssImageLayout)) {
    return 0;
  }

  out_layout->struct_size = (uint32_t)sizeof(ASS_Image);
  out_layout->pointer_size = (uint32_t)sizeof(void *);
  out_layout->w_offset = (uint32_t)offsetof(ASS_Image, w);
  out_layout->h_offset = (uint32_t)offsetof(ASS_Image, h);
  out_layout->stride_offset = (uint32_t)offsetof(ASS_Image, stride);
  out_layout->bitmap_offset = (uint32_t)offsetof(ASS_Image, bitmap);
  out_layout->color_offset = (uint32_t)offsetof(ASS_Image, color);
  out_layout->dst_x_offset = (uint32_t)offsetof(ASS_Image, dst_x);
  out_layout->dst_y_offset = (uint32_t)offsetof(ASS_Image, dst_y);
  out_layout->next_offset = (uint32_t)offsetof(ASS_Image, next);
  out_layout->type_offset = (uint32_t)offsetof(ASS_Image, type);
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_ass_event_layout(SubtileAssEventLayout *out_layout, size_t out_size) {
  if (!out_layout || out_size < sizeof(SubtileAssEventLayout)) {
    return 0;
  }

  out_layout->struct_size = (uint32_t)sizeof(ASS_Event);
  out_layout->start_offset = (uint32_t)offsetof(ASS_Event, Start);
  out_layout->duration_offset = (uint32_t)offsetof(ASS_Event, Duration);
  out_layout->read_order_offset = (uint32_t)offsetof(ASS_Event, ReadOrder);
  out_layout->layer_offset = (uint32_t)offsetof(ASS_Event, Layer);
  out_layout->style_offset = (uint32_t)offsetof(ASS_Event, Style);
  out_layout->name_offset = (uint32_t)offsetof(ASS_Event, Name);
  out_layout->margin_l_offset = (uint32_t)offsetof(ASS_Event, MarginL);
  out_layout->margin_r_offset = (uint32_t)offsetof(ASS_Event, MarginR);
  out_layout->margin_v_offset = (uint32_t)offsetof(ASS_Event, MarginV);
  out_layout->effect_offset = (uint32_t)offsetof(ASS_Event, Effect);
  out_layout->text_offset = (uint32_t)offsetof(ASS_Event, Text);
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_ass_style_layout(SubtileAssStyleLayout *out_layout, size_t out_size) {
  if (!out_layout || out_size < sizeof(SubtileAssStyleLayout)) {
    return 0;
  }

  out_layout->struct_size = (uint32_t)sizeof(ASS_Style);
  out_layout->name_offset = (uint32_t)offsetof(ASS_Style, Name);
  out_layout->font_name_offset = (uint32_t)offsetof(ASS_Style, FontName);
  out_layout->font_size_offset = (uint32_t)offsetof(ASS_Style, FontSize);
  out_layout->primary_colour_offset = (uint32_t)offsetof(ASS_Style, PrimaryColour);
  out_layout->secondary_colour_offset = (uint32_t)offsetof(ASS_Style, SecondaryColour);
  out_layout->outline_colour_offset = (uint32_t)offsetof(ASS_Style, OutlineColour);
  out_layout->back_colour_offset = (uint32_t)offsetof(ASS_Style, BackColour);
  out_layout->bold_offset = (uint32_t)offsetof(ASS_Style, Bold);
  out_layout->italic_offset = (uint32_t)offsetof(ASS_Style, Italic);
  out_layout->underline_offset = (uint32_t)offsetof(ASS_Style, Underline);
  out_layout->strikeout_offset = (uint32_t)offsetof(ASS_Style, StrikeOut);
  out_layout->scale_x_offset = (uint32_t)offsetof(ASS_Style, ScaleX);
  out_layout->scale_y_offset = (uint32_t)offsetof(ASS_Style, ScaleY);
  out_layout->spacing_offset = (uint32_t)offsetof(ASS_Style, Spacing);
  out_layout->angle_offset = (uint32_t)offsetof(ASS_Style, Angle);
  out_layout->border_style_offset = (uint32_t)offsetof(ASS_Style, BorderStyle);
  out_layout->outline_offset = (uint32_t)offsetof(ASS_Style, Outline);
  out_layout->shadow_offset = (uint32_t)offsetof(ASS_Style, Shadow);
  out_layout->alignment_offset = (uint32_t)offsetof(ASS_Style, Alignment);
  out_layout->margin_l_offset = (uint32_t)offsetof(ASS_Style, MarginL);
  out_layout->margin_r_offset = (uint32_t)offsetof(ASS_Style, MarginR);
  out_layout->margin_v_offset = (uint32_t)offsetof(ASS_Style, MarginV);
  out_layout->encoding_offset = (uint32_t)offsetof(ASS_Style, Encoding);
  out_layout->treat_fontname_as_pattern_offset = (uint32_t)offsetof(ASS_Style, treat_fontname_as_pattern);
  out_layout->blur_offset = (uint32_t)offsetof(ASS_Style, Blur);
  out_layout->justify_offset = (uint32_t)offsetof(ASS_Style, Justify);
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_ass_track_layout(SubtileAssTrackLayout *out_layout, size_t out_size) {
  if (!out_layout || out_size < sizeof(SubtileAssTrackLayout)) {
    return 0;
  }

  out_layout->struct_size = (uint32_t)sizeof(ASS_Track);
  out_layout->n_styles_offset = (uint32_t)offsetof(ASS_Track, n_styles);
  out_layout->n_events_offset = (uint32_t)offsetof(ASS_Track, n_events);
  out_layout->styles_offset = (uint32_t)offsetof(ASS_Track, styles);
  out_layout->events_offset = (uint32_t)offsetof(ASS_Track, events);
  out_layout->track_type_offset = (uint32_t)offsetof(ASS_Track, track_type);
  out_layout->play_res_x_offset = (uint32_t)offsetof(ASS_Track, PlayResX);
  out_layout->play_res_y_offset = (uint32_t)offsetof(ASS_Track, PlayResY);
  out_layout->timer_offset = (uint32_t)offsetof(ASS_Track, Timer);
  out_layout->wrap_style_offset = (uint32_t)offsetof(ASS_Track, WrapStyle);
  out_layout->scaled_border_and_shadow_offset = (uint32_t)offsetof(ASS_Track, ScaledBorderAndShadow);
  out_layout->kerning_offset = (uint32_t)offsetof(ASS_Track, Kerning);
  out_layout->language_offset = (uint32_t)offsetof(ASS_Track, Language);
  out_layout->ycbcr_matrix_offset = (uint32_t)offsetof(ASS_Track, YCbCrMatrix);
  out_layout->default_style_offset = (uint32_t)offsetof(ASS_Track, default_style);
  out_layout->layout_res_x_offset = (uint32_t)offsetof(ASS_Track, LayoutResX);
  out_layout->layout_res_y_offset = (uint32_t)offsetof(ASS_Track, LayoutResY);
  return 1;
}

EMSCRIPTEN_KEEPALIVE
SubtileRenderer *subtile_renderer_create(int frame_width, int frame_height, int storage_width, int storage_height) {
  if (!valid_size(frame_width) || !valid_size(frame_height) || !valid_size(storage_width) || !valid_size(storage_height)) {
    return NULL;
  }

  SubtileRenderer *renderer = (SubtileRenderer *)calloc(1, sizeof(SubtileRenderer));
  if (!renderer) {
    return NULL;
  }

  renderer->library = ass_library_init();
  if (!renderer->library) {
    renderer->last_error = SUBTILE_ERROR_LIBASS_INIT_FAILED;
    free(renderer);
    return NULL;
  }

  renderer->log_level = SUBTILE_DEFAULT_LOG_LEVEL;
  renderer->default_font = copy_c_string(SUBTILE_DEFAULT_FONT, (int)strlen(SUBTILE_DEFAULT_FONT));
  if (!renderer->default_font) {
    ass_library_done(renderer->library);
    free(renderer);
    return NULL;
  }

  ass_set_message_cb(renderer->library, log_callback, renderer);
  ass_set_extract_fonts(renderer->library, 1);

  renderer->renderer = ass_renderer_init(renderer->library);
  if (!renderer->renderer) {
    ass_library_done(renderer->library);
    free(renderer->default_font);
    free(renderer);
    return NULL;
  }

  ass_set_frame_size(renderer->renderer, frame_width, frame_height);
  ass_set_storage_size(renderer->renderer, storage_width, storage_height);
  apply_default_fonts(renderer);
  renderer->last_error = SUBTILE_OK;
  return renderer;
}

EMSCRIPTEN_KEEPALIVE
void subtile_renderer_destroy(SubtileRenderer *renderer) {
  if (!renderer) {
    return;
  }

  if (renderer->track) {
    ass_free_track(renderer->track);
  }

  if (renderer->renderer) {
    ass_renderer_done(renderer->renderer);
  }

  if (renderer->library) {
    ass_library_done(renderer->library);
  }

  free(renderer->default_font);
  free(renderer);
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_last_error(SubtileRenderer *renderer) {
  if (!renderer) {
    return SUBTILE_ERROR_INVALID_ARGUMENT;
  }

  return renderer->last_error;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_set_log_level(SubtileRenderer *renderer, int level) {
  if (!renderer || level < 0 || level > 7) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  renderer->log_level = level;
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_resize(SubtileRenderer *renderer, int frame_width, int frame_height, int storage_width, int storage_height) {
  if (!renderer || !valid_size(frame_width) || !valid_size(frame_height) || !valid_size(storage_width) || !valid_size(storage_height)) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_set_frame_size(renderer->renderer, frame_width, frame_height);
  ass_set_storage_size(renderer->renderer, storage_width, storage_height);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_set_margins(SubtileRenderer *renderer, int top, int bottom, int left, int right) {
  if (!renderer) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_set_margins(renderer->renderer, top, bottom, left, right);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_set_use_margins(SubtileRenderer *renderer, int use_margins) {
  if (!renderer) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_set_use_margins(renderer->renderer, use_margins ? 1 : 0);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_set_pixel_aspect(SubtileRenderer *renderer, double pixel_aspect) {
  if (!renderer || !isfinite(pixel_aspect) || pixel_aspect < 0.0) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_set_pixel_aspect(renderer->renderer, pixel_aspect);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_set_font_scale(SubtileRenderer *renderer, double font_scale) {
  if (!renderer || !isfinite(font_scale) || font_scale <= 0.0) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_set_font_scale(renderer->renderer, font_scale);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_set_line_spacing(SubtileRenderer *renderer, double line_spacing) {
  if (!renderer || !isfinite(line_spacing)) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_set_line_spacing(renderer->renderer, line_spacing);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_set_line_position(SubtileRenderer *renderer, double line_position) {
  if (!renderer || !isfinite(line_position)) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_set_line_position(renderer->renderer, line_position);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_set_shaping_level(SubtileRenderer *renderer, int shaping_level) {
  if (!renderer || shaping_level < ASS_SHAPING_SIMPLE || shaping_level > ASS_SHAPING_COMPLEX) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_set_shaper(renderer->renderer, (ASS_ShapingLevel)shaping_level);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_set_hinting(SubtileRenderer *renderer, int hinting) {
  if (!renderer || hinting < ASS_HINTING_NONE || hinting > ASS_HINTING_NATIVE) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_set_hinting(renderer->renderer, (ASS_Hinting)hinting);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_set_memory_limits(SubtileRenderer *renderer, int glyph_limit, int bitmap_cache_limit) {
  if (!renderer || glyph_limit < 0 || bitmap_cache_limit < 0) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_set_cache_limits(renderer->renderer, glyph_limit, bitmap_cache_limit);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_threads_supported(void) {
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_set_thread_count(SubtileRenderer *renderer, int thread_count) {
  if (!renderer || thread_count < 0) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_set_message_cb(renderer->library, thread_count == 1 ? log_callback : threaded_log_callback, renderer);
  renderer->last_error = SUBTILE_OK;
  return (int)ass_set_threads(renderer->renderer, (unsigned)thread_count);
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_reload_fonts(SubtileRenderer *renderer) {
  return apply_default_fonts(renderer);
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_set_default_font(SubtileRenderer *renderer, const char *name, int name_size) {
  if (!renderer || !name || name_size < 0) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  char *font_name = copy_c_string(name, name_size);
  if (!font_name) {
    return fail(renderer, SUBTILE_ERROR_ALLOCATION_FAILED);
  }

  free(renderer->default_font);
  renderer->default_font = font_name;
  return apply_default_fonts(renderer);
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_add_font(SubtileRenderer *renderer, const char *name, int name_size, const unsigned char *data, int data_size) {
  if (!renderer || !name || name_size < 0 || !data || data_size <= 0) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  char *font_name = copy_c_string(name, name_size);
  if (!font_name) {
    return fail(renderer, SUBTILE_ERROR_ALLOCATION_FAILED);
  }

  ass_add_font(renderer->library, font_name, (char *)data, data_size);
  free(font_name);
  return apply_default_fonts(renderer);
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_set_fallback_font(SubtileRenderer *renderer, const char *name, int name_size, const unsigned char *data, int data_size) {
  if (!renderer || !name || name_size < 0 || !data || data_size <= 0) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  char *font_name = copy_c_string(name, name_size);
  if (!font_name) {
    return fail(renderer, SUBTILE_ERROR_ALLOCATION_FAILED);
  }

  ass_add_font(renderer->library, font_name, (char *)data, data_size);
  free(renderer->default_font);
  renderer->default_font = font_name;
  return apply_default_fonts(renderer);
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_create_track(SubtileRenderer *renderer) {
  if (!renderer) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ASS_Track *track = ass_new_track(renderer->library);
  if (!track) {
    return fail(renderer, SUBTILE_ERROR_ALLOCATION_FAILED);
  }

  if (renderer->track) {
    ass_free_track(renderer->track);
  }

  renderer->track = track;
  update_track_metadata(renderer);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_load_track(SubtileRenderer *renderer, const unsigned char *data, int data_size) {
  if (!renderer || !data || data_size <= 0) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ASS_Track *track = ass_read_memory(renderer->library, (char *)data, data_size, NULL);
  if (!track) {
    return fail(renderer, SUBTILE_ERROR_TRACK_LOAD_FAILED);
  }

  if (renderer->track) {
    ass_free_track(renderer->track);
  }

  renderer->track = track;
  update_track_metadata(renderer);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_process_data(SubtileRenderer *renderer, const unsigned char *data, int data_size) {
  if (!renderer || !renderer->track || !data || data_size <= 0) {
    return fail(renderer, renderer && !renderer->track ? SUBTILE_ERROR_NO_TRACK : SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_process_data(renderer->track, (const char *)data, data_size);
  update_track_metadata(renderer);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_process_codec_private(SubtileRenderer *renderer, const unsigned char *data, int data_size) {
  if (!renderer || !renderer->track || !data || data_size <= 0) {
    return fail(renderer, renderer && !renderer->track ? SUBTILE_ERROR_NO_TRACK : SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_process_codec_private(renderer->track, (const char *)data, data_size);
  update_track_metadata(renderer);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_process_chunk(SubtileRenderer *renderer, const unsigned char *data, int data_size, double time_seconds, double duration_seconds) {
  if (!renderer || !renderer->track || !data || data_size <= 0 || !isfinite(time_seconds) || !isfinite(duration_seconds) || time_seconds < 0.0 || duration_seconds < 0.0) {
    return fail(renderer, renderer && !renderer->track ? SUBTILE_ERROR_NO_TRACK : SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_process_chunk(renderer->track, (const char *)data, data_size, seconds_to_ms(time_seconds), seconds_to_ms(duration_seconds));
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
void subtile_renderer_clear_track(SubtileRenderer *renderer) {
  if (!renderer) {
    return;
  }

  if (renderer->track) {
    ass_free_track(renderer->track);
    renderer->track = NULL;
  }

  update_track_metadata(renderer);
  renderer->last_image_count = 0;
  renderer->last_change = 0;
  renderer->last_error = SUBTILE_OK;
}

EMSCRIPTEN_KEEPALIVE
void *subtile_renderer_render_frame(SubtileRenderer *renderer, double time_seconds, int force_repaint) {
  if (!renderer || !renderer->track || !isfinite(time_seconds) || time_seconds < 0.0) {
    fail(renderer, renderer && !renderer->track ? SUBTILE_ERROR_NO_TRACK : SUBTILE_ERROR_INVALID_ARGUMENT);
    return NULL;
  }

  int change = 0;
  int count = 0;
  ASS_Image *image = ass_render_frame(renderer->renderer, renderer->track, seconds_to_ms(time_seconds), &change);

  for (ASS_Image *current = image; current; current = current->next) {
    count += 1;
  }

  renderer->last_change = change;
  renderer->last_image_count = count;
  renderer->last_error = SUBTILE_OK;

  if (!force_repaint && change == 0) {
    return NULL;
  }

  return image;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_last_change(SubtileRenderer *renderer) {
  if (!renderer) {
    return 0;
  }

  return renderer->last_change;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_last_image_count(SubtileRenderer *renderer) {
  if (!renderer) {
    return 0;
  }

  return renderer->last_image_count;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_track_color_space(SubtileRenderer *renderer) {
  if (!renderer) {
    return 0;
  }

  return renderer->track_color_space;
}

EMSCRIPTEN_KEEPALIVE
void *subtile_renderer_track_ptr(SubtileRenderer *renderer) {
  if (!renderer || !renderer->track) {
    fail(renderer, renderer ? SUBTILE_ERROR_NO_TRACK : SUBTILE_ERROR_INVALID_ARGUMENT);
    return NULL;
  }

  renderer->last_error = SUBTILE_OK;
  return renderer->track;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_set_check_readorder(SubtileRenderer *renderer, int check_readorder) {
  if (!renderer || !renderer->track) {
    return fail(renderer, renderer ? SUBTILE_ERROR_NO_TRACK : SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_set_check_readorder(renderer->track, check_readorder ? 1 : 0);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
double subtile_renderer_step_sub(SubtileRenderer *renderer, double time_seconds, int movement) {
  if (!renderer || !renderer->track || !isfinite(time_seconds) || time_seconds < 0.0) {
    fail(renderer, renderer && !renderer->track ? SUBTILE_ERROR_NO_TRACK : SUBTILE_ERROR_INVALID_ARGUMENT);
    return 0.0;
  }

  renderer->last_error = SUBTILE_OK;
  return (double)ass_step_sub(renderer->track, seconds_to_ms(time_seconds), movement) / 1000.0;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_event_count(SubtileRenderer *renderer) {
  if (!renderer || !renderer->track) {
    return 0;
  }

  return renderer->track->n_events;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_style_count(SubtileRenderer *renderer) {
  if (!renderer || !renderer->track) {
    return 0;
  }

  return renderer->track->n_styles;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_alloc_event(SubtileRenderer *renderer) {
  if (!renderer || !renderer->track) {
    return fail(renderer, renderer ? SUBTILE_ERROR_NO_TRACK : SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  int index = ass_alloc_event(renderer->track);
  if (index < 0) {
    fail(renderer, SUBTILE_ERROR_ALLOCATION_FAILED);
    return -1;
  }

  initialize_event(&renderer->track->events[index]);
  renderer->last_error = SUBTILE_OK;
  return index;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_alloc_style(SubtileRenderer *renderer) {
  if (!renderer || !renderer->track) {
    return fail(renderer, renderer ? SUBTILE_ERROR_NO_TRACK : SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  int index = ass_alloc_style(renderer->track);
  if (index < 0) {
    fail(renderer, SUBTILE_ERROR_ALLOCATION_FAILED);
    return -1;
  }

  initialize_style(&renderer->track->styles[index]);
  renderer->last_error = SUBTILE_OK;
  return index;
}

EMSCRIPTEN_KEEPALIVE
void *subtile_renderer_event_ptr(SubtileRenderer *renderer, int index) {
  return event_at(renderer, index);
}

EMSCRIPTEN_KEEPALIVE
void *subtile_renderer_style_ptr(SubtileRenderer *renderer, int index) {
  return style_at(renderer, index);
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_set_event_string(SubtileRenderer *renderer, int index, int field, const char *data, int data_size) {
  ASS_Event *event = event_at(renderer, index);
  if (!event) {
    return 0;
  }

  switch (field) {
    case SUBTILE_EVENT_STRING_NAME:
      return replace_ass_string(renderer, &event->Name, data, data_size);
    case SUBTILE_EVENT_STRING_EFFECT:
      return replace_ass_string(renderer, &event->Effect, data, data_size);
    case SUBTILE_EVENT_STRING_TEXT:
      return replace_ass_string(renderer, &event->Text, data, data_size);
    default:
      return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_set_style_string(SubtileRenderer *renderer, int index, int field, const char *data, int data_size) {
  ASS_Style *style = style_at(renderer, index);
  if (!style) {
    return 0;
  }

  switch (field) {
    case SUBTILE_STYLE_STRING_NAME:
      return replace_ass_string(renderer, &style->Name, data, data_size);
    case SUBTILE_STYLE_STRING_FONT_NAME:
      return replace_ass_string(renderer, &style->FontName, data, data_size);
    default:
      return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_remove_event(SubtileRenderer *renderer, int index) {
  if (!renderer || !renderer->track || !valid_index(index, renderer->track->n_events)) {
    return fail(renderer, renderer && !renderer->track ? SUBTILE_ERROR_NO_TRACK : SUBTILE_ERROR_INDEX_OUT_OF_RANGE);
  }

  int count_after = renderer->track->n_events - index - 1;
  ass_free_event(renderer->track, index);

  if (count_after > 0) {
    memmove(&renderer->track->events[index], &renderer->track->events[index + 1], (size_t)count_after * sizeof(ASS_Event));
  }

  renderer->track->n_events -= 1;
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_remove_style(SubtileRenderer *renderer, int index) {
  if (!renderer || !renderer->track || !valid_index(index, renderer->track->n_styles)) {
    return fail(renderer, renderer && !renderer->track ? SUBTILE_ERROR_NO_TRACK : SUBTILE_ERROR_INDEX_OUT_OF_RANGE);
  }

  int count_after = renderer->track->n_styles - index - 1;
  ass_free_style(renderer->track, index);

  if (count_after > 0) {
    memmove(&renderer->track->styles[index], &renderer->track->styles[index + 1], (size_t)count_after * sizeof(ASS_Style));
  }

  renderer->track->n_styles -= 1;

  for (int event_index = 0; event_index < renderer->track->n_events; event_index += 1) {
    ASS_Event *event = &renderer->track->events[event_index];
    if (event->Style == index) {
      event->Style = renderer->track->default_style >= 0 && renderer->track->default_style < renderer->track->n_styles ? renderer->track->default_style : 0;
    } else if (event->Style > index) {
      event->Style -= 1;
    }
  }

  if (renderer->track->default_style == index) {
    renderer->track->default_style = 0;
  } else if (renderer->track->default_style > index) {
    renderer->track->default_style -= 1;
  }

  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_remove_all_events(SubtileRenderer *renderer) {
  if (!renderer || !renderer->track) {
    return fail(renderer, renderer ? SUBTILE_ERROR_NO_TRACK : SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_flush_events(renderer->track);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_style_override(SubtileRenderer *renderer, const void *style, int bits, double font_scale) {
  if (!renderer || !style || bits < 0 || !isfinite(font_scale) || font_scale <= 0.0) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ASS_Style style_copy = *(const ASS_Style *)style;
  int override_bits = bits == 0 ? ASS_OVERRIDE_BIT_STYLE | ASS_OVERRIDE_BIT_SELECTIVE_FONT_SCALE : bits;
  ass_set_selective_style_override_enabled(renderer->renderer, override_bits);
  ass_set_selective_style_override(renderer->renderer, &style_copy);
  ass_set_font_scale(renderer->renderer, font_scale);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_style_override_from_index(SubtileRenderer *renderer, int index, int bits, double font_scale) {
  ASS_Style *style = style_at(renderer, index);
  if (!style) {
    return 0;
  }

  return subtile_renderer_style_override(renderer, style, bits, font_scale);
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_disable_style_override(SubtileRenderer *renderer) {
  if (!renderer) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_set_selective_style_override_enabled(renderer->renderer, 0);
  ass_set_font_scale(renderer->renderer, 1.0);
  renderer->last_error = SUBTILE_OK;
  return 1;
}
