#ifndef SUBTILE_BRIDGE_H
#define SUBTILE_BRIDGE_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef enum SubtileError {
  SUBTILE_OK = 0,
  SUBTILE_ERROR_INVALID_ARGUMENT = 1,
  SUBTILE_ERROR_ALLOCATION_FAILED = 2,
  SUBTILE_ERROR_LIBASS_INIT_FAILED = 3,
  SUBTILE_ERROR_RENDERER_INIT_FAILED = 4,
  SUBTILE_ERROR_TRACK_LOAD_FAILED = 5,
  SUBTILE_ERROR_NO_TRACK = 6,
  SUBTILE_ERROR_UNSUPPORTED = 7,
  SUBTILE_ERROR_INDEX_OUT_OF_RANGE = 8,
  SUBTILE_ERROR_TRACK_STATE = 9
} SubtileError;

typedef enum SubtileEventStringField {
  SUBTILE_EVENT_STRING_NAME = 1,
  SUBTILE_EVENT_STRING_EFFECT = 2,
  SUBTILE_EVENT_STRING_TEXT = 3
} SubtileEventStringField;

typedef enum SubtileStyleStringField {
  SUBTILE_STYLE_STRING_NAME = 1,
  SUBTILE_STYLE_STRING_FONT_NAME = 2
} SubtileStyleStringField;

typedef struct SubtileAssImageLayout {
  uint32_t struct_size;
  uint32_t pointer_size;
  uint32_t w_offset;
  uint32_t h_offset;
  uint32_t stride_offset;
  uint32_t bitmap_offset;
  uint32_t color_offset;
  uint32_t dst_x_offset;
  uint32_t dst_y_offset;
  uint32_t next_offset;
  uint32_t type_offset;
} SubtileAssImageLayout;

typedef struct SubtileAssEventLayout {
  uint32_t struct_size;
  uint32_t start_offset;
  uint32_t duration_offset;
  uint32_t read_order_offset;
  uint32_t layer_offset;
  uint32_t style_offset;
  uint32_t name_offset;
  uint32_t margin_l_offset;
  uint32_t margin_r_offset;
  uint32_t margin_v_offset;
  uint32_t effect_offset;
  uint32_t text_offset;
} SubtileAssEventLayout;

typedef struct SubtileAssStyleLayout {
  uint32_t struct_size;
  uint32_t name_offset;
  uint32_t font_name_offset;
  uint32_t font_size_offset;
  uint32_t primary_colour_offset;
  uint32_t secondary_colour_offset;
  uint32_t outline_colour_offset;
  uint32_t back_colour_offset;
  uint32_t bold_offset;
  uint32_t italic_offset;
  uint32_t underline_offset;
  uint32_t strikeout_offset;
  uint32_t scale_x_offset;
  uint32_t scale_y_offset;
  uint32_t spacing_offset;
  uint32_t angle_offset;
  uint32_t border_style_offset;
  uint32_t outline_offset;
  uint32_t shadow_offset;
  uint32_t alignment_offset;
  uint32_t margin_l_offset;
  uint32_t margin_r_offset;
  uint32_t margin_v_offset;
  uint32_t encoding_offset;
  uint32_t treat_fontname_as_pattern_offset;
  uint32_t blur_offset;
  uint32_t justify_offset;
} SubtileAssStyleLayout;

typedef struct SubtileAssTrackLayout {
  uint32_t struct_size;
  uint32_t n_styles_offset;
  uint32_t n_events_offset;
  uint32_t styles_offset;
  uint32_t events_offset;
  uint32_t track_type_offset;
  uint32_t play_res_x_offset;
  uint32_t play_res_y_offset;
  uint32_t timer_offset;
  uint32_t wrap_style_offset;
  uint32_t scaled_border_and_shadow_offset;
  uint32_t kerning_offset;
  uint32_t language_offset;
  uint32_t ycbcr_matrix_offset;
  uint32_t default_style_offset;
  uint32_t layout_res_x_offset;
  uint32_t layout_res_y_offset;
} SubtileAssTrackLayout;

typedef struct SubtileRenderer SubtileRenderer;

void *subtile_alloc(size_t size);
void subtile_free(void *ptr);

int subtile_ass_image_layout(SubtileAssImageLayout *out_layout, size_t out_size);
int subtile_ass_event_layout(SubtileAssEventLayout *out_layout, size_t out_size);
int subtile_ass_style_layout(SubtileAssStyleLayout *out_layout, size_t out_size);
int subtile_ass_track_layout(SubtileAssTrackLayout *out_layout, size_t out_size);

SubtileRenderer *subtile_renderer_create(int frame_width, int frame_height, int storage_width, int storage_height);
void subtile_renderer_destroy(SubtileRenderer *renderer);
int subtile_renderer_last_error(SubtileRenderer *renderer);
int subtile_renderer_set_log_level(SubtileRenderer *renderer, int level);
int subtile_renderer_resize(SubtileRenderer *renderer, int frame_width, int frame_height, int storage_width, int storage_height);
int subtile_renderer_set_margins(SubtileRenderer *renderer, int top, int bottom, int left, int right);
int subtile_renderer_set_use_margins(SubtileRenderer *renderer, int use_margins);
int subtile_renderer_set_pixel_aspect(SubtileRenderer *renderer, double pixel_aspect);
int subtile_renderer_set_font_scale(SubtileRenderer *renderer, double font_scale);
int subtile_renderer_set_line_spacing(SubtileRenderer *renderer, double line_spacing);
int subtile_renderer_set_line_position(SubtileRenderer *renderer, double line_position);
int subtile_renderer_set_shaping_level(SubtileRenderer *renderer, int shaping_level);
int subtile_renderer_set_hinting(SubtileRenderer *renderer, int hinting);
int subtile_renderer_set_memory_limits(SubtileRenderer *renderer, int glyph_limit, int bitmap_cache_limit);
int subtile_renderer_threads_supported(void);
int subtile_renderer_set_thread_count(SubtileRenderer *renderer, int thread_count);
int subtile_renderer_reload_fonts(SubtileRenderer *renderer);
int subtile_renderer_set_default_font(SubtileRenderer *renderer, const char *name, int name_size);
int subtile_renderer_set_fallback_font(SubtileRenderer *renderer, const char *name, int name_size, const unsigned char *data, int data_size);
int subtile_renderer_add_font(SubtileRenderer *renderer, const char *name, int name_size, const unsigned char *data, int data_size);
int subtile_renderer_add_font_owned(SubtileRenderer *renderer, const char *name, int name_size, unsigned char *data, int data_size);
int subtile_renderer_create_track(SubtileRenderer *renderer);
int subtile_renderer_load_track(SubtileRenderer *renderer, const unsigned char *data, int data_size);
int subtile_renderer_process_data(SubtileRenderer *renderer, const unsigned char *data, int data_size);
int subtile_renderer_process_codec_private(SubtileRenderer *renderer, const unsigned char *data, int data_size);
int subtile_renderer_process_chunk(SubtileRenderer *renderer, const unsigned char *data, int data_size, double time_seconds, double duration_seconds);
void subtile_renderer_clear_track(SubtileRenderer *renderer);
void *subtile_renderer_render_frame(SubtileRenderer *renderer, double time_seconds, int force_repaint);
int subtile_renderer_last_change(SubtileRenderer *renderer);
int subtile_renderer_last_image_count(SubtileRenderer *renderer);
int subtile_renderer_track_color_space(SubtileRenderer *renderer);
void *subtile_renderer_track_ptr(SubtileRenderer *renderer);
int subtile_renderer_set_check_readorder(SubtileRenderer *renderer, int check_readorder);
double subtile_renderer_step_sub(SubtileRenderer *renderer, double time_seconds, int movement);
int subtile_renderer_event_count(SubtileRenderer *renderer);
int subtile_renderer_style_count(SubtileRenderer *renderer);
int subtile_renderer_alloc_event(SubtileRenderer *renderer);
int subtile_renderer_alloc_style(SubtileRenderer *renderer);
void *subtile_renderer_event_ptr(SubtileRenderer *renderer, int index);
void *subtile_renderer_style_ptr(SubtileRenderer *renderer, int index);
int subtile_renderer_set_event_string(SubtileRenderer *renderer, int index, int field, const char *data, int data_size);
int subtile_renderer_set_style_string(SubtileRenderer *renderer, int index, int field, const char *data, int data_size);
int subtile_renderer_remove_event(SubtileRenderer *renderer, int index);
int subtile_renderer_remove_style(SubtileRenderer *renderer, int index);
int subtile_renderer_remove_all_events(SubtileRenderer *renderer);
int subtile_renderer_style_override(SubtileRenderer *renderer, const void *style, int bits, double font_scale);
int subtile_renderer_style_override_from_index(SubtileRenderer *renderer, int index, int bits, double font_scale);
int subtile_renderer_disable_style_override(SubtileRenderer *renderer);

int subtile_renderer_has_frame_atlas(void);
int subtile_renderer_pack_atlas(SubtileRenderer *renderer, const void *image_ptr, int max_size, int padding, int max_pages, int32_t *out_header);
void subtile_renderer_atlas_reset(SubtileRenderer *renderer);
int subtile_renderer_composite_rgba_dirty(SubtileRenderer *renderer, const void *image_ptr, int canvas_w, int canvas_h, const float *color_matrix, const float *color_offset, int32_t *out_state);
int subtile_renderer_prune_events(SubtileRenderer *renderer, double deadline_seconds);
int subtile_renderer_configure_prune(SubtileRenderer *renderer, double delay_seconds);
int subtile_renderer_splice_events(SubtileRenderer *renderer, int first_eid, int n_remove, const char *data, int data_size);
int subtile_renderer_set_style_line(SubtileRenderer *renderer, int sid, const char *data, int data_size);
int subtile_renderer_reset_layout_state(SubtileRenderer *renderer);
int subtile_renderer_events_modified(SubtileRenderer *renderer, int first_eid);
int subtile_renderer_event_time_range(SubtileRenderer *renderer, int32_t *out_range_ms);
int subtile_renderer_missing_font_count(SubtileRenderer *renderer);
int subtile_renderer_get_missing_font(SubtileRenderer *renderer, int index, char *out_name, int out_cap, int32_t *out_meta);
void subtile_renderer_clear_missing_fonts(SubtileRenderer *renderer);

#ifdef __cplusplus
}
#endif

#endif
