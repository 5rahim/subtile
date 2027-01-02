#include "bridge.h"
#include "subtile_atlas.h"
#include "subtile_format.h"

#include <ass/ass.h>
#include <emscripten/console.h>
#include <emscripten/emscripten.h>
#include <math.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#ifdef __wasm_simd128__
#include <wasm_simd128.h>
#endif

#ifdef __EMSCRIPTEN_PTHREADS__
#include <pthread.h>
#define SUBTILE_HAS_PTHREADS 1
#else
#define SUBTILE_HAS_PTHREADS 0
#endif

#define SUBTILE_DEFAULT_FONT "sans-serif"
#define SUBTILE_DEFAULT_LOG_LEVEL 5
#define SUBTILE_MAX_THREADS 8
#define SUBTILE_MAX_MISSING_FONTS 64
#define SUBTILE_MAX_FONT_NAME 128

typedef struct SubtileMissingFont {
  char family[SUBTILE_MAX_FONT_NAME];
  uint32_t code;
  uint32_t bold;
  uint32_t italic;
  uint32_t stage;
} SubtileMissingFont;

#if SUBTILE_HAS_PTHREADS && defined(LIBASS_HAS_FRAME_DISPATCH)
typedef struct SubtileFramePool {
  pthread_mutex_t lock;
  pthread_cond_t work_cv;
  pthread_cond_t done_cv;
  pthread_t workers[SUBTILE_MAX_THREADS];
  int worker_count;
  int shutdown;
  uint64_t generation;
  ASS_FrameJob active_job;
  void *active_jobs;
  unsigned active_count;
  unsigned next_index;
  int active_workers;
} SubtileFramePool;
#endif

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
  int fonts_dirty;
  int thread_count;

  const void *last_atlas_ptr;
  const void *last_atlas_image;
  int last_atlas_max_size;
  int last_atlas_padding;
  int last_atlas_max_pages;
  int last_atlas_valid;
  SubtileAtlas *subtile_atlas;
  int32_t last_atlas_header[12];

#ifdef LIBASS_HAS_ATLAS_DIRTY_REGIONS
  ASS_AtlasDirtyBand *dirty_bands;
  int dirty_band_cap;
#endif

  uint8_t *rgba_buffer;
  int rgba_w;
  int rgba_h;
  int prev_min_x;
  int prev_min_y;
  int prev_max_x;
  int prev_max_y;
  int prev_has_content;

  SubtileMissingFont missing_fonts[SUBTILE_MAX_MISSING_FONTS];
  int missing_font_count;
#if SUBTILE_HAS_PTHREADS
  pthread_mutex_t missing_font_lock;
  int missing_font_lock_inited;
#endif

  double prune_delay_seconds;

#if SUBTILE_HAS_PTHREADS && defined(LIBASS_HAS_FRAME_DISPATCH)
  SubtileFramePool *pool;
#endif
};

static int valid_frame_size(int value) {
  return value > 0;
}

static int valid_storage_size(int value) {
  return value >= 0;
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

static void record_missing_font(SubtileRenderer *renderer, const char *family, uint32_t bold, uint32_t italic, uint32_t stage, uint32_t code) {
  if (!renderer || !family || family[0] == '\0') {
    return;
  }

#if SUBTILE_HAS_PTHREADS
  if (renderer->missing_font_lock_inited) {
    pthread_mutex_lock(&renderer->missing_font_lock);
  }
#endif

  size_t len = strlen(family);
  if (len >= SUBTILE_MAX_FONT_NAME) {
    len = SUBTILE_MAX_FONT_NAME - 1;
  }

  for (int i = 0; i < renderer->missing_font_count; i += 1) {
    SubtileMissingFont *entry = &renderer->missing_fonts[i];
    if (entry->bold == bold && entry->italic == italic && strncmp(entry->family, family, SUBTILE_MAX_FONT_NAME) == 0) {
#if SUBTILE_HAS_PTHREADS
      if (renderer->missing_font_lock_inited) {
        pthread_mutex_unlock(&renderer->missing_font_lock);
      }
#endif
      return;
    }
  }

  if (renderer->missing_font_count < SUBTILE_MAX_MISSING_FONTS) {
    SubtileMissingFont *slot = &renderer->missing_fonts[renderer->missing_font_count];
    memcpy(slot->family, family, len);
    slot->family[len] = '\0';
    slot->code = code;
    slot->bold = bold;
    slot->italic = italic;
    slot->stage = stage;
    renderer->missing_font_count += 1;
  }

#if SUBTILE_HAS_PTHREADS
  if (renderer->missing_font_lock_inited) {
    pthread_mutex_unlock(&renderer->missing_font_lock);
  }
#endif
}

static void parse_fontselect_log(SubtileRenderer *renderer, const char *message) {
  if (!renderer || !message) {
    return;
  }
  const char *marker = strstr(message, "fontselect:");
  if (!marker) {
    return;
  }
  marker += strlen("fontselect:");
  while (*marker == ' ') {
    marker += 1;
  }
  if (*marker == '(') {
    return;
  }
  const char *open = strchr(marker, '(');
  if (!open) {
    return;
  }
  open += 1;
  const char *comma1 = strchr(open, ',');
  if (!comma1 || comma1 <= open) {
    return;
  }
  size_t len = (size_t)(comma1 - open);
  while (len > 0 && open[len - 1] == ' ') {
    len -= 1;
  }
  if (len == 0) {
    return;
  }
  if (len >= SUBTILE_MAX_FONT_NAME) {
    len = SUBTILE_MAX_FONT_NAME - 1;
  }
  char family[SUBTILE_MAX_FONT_NAME];
  memcpy(family, open, len);
  family[len] = '\0';
  unsigned weight = 400;
  unsigned italic = 0;
  char *end;
  const unsigned long parsed_weight = strtoul(comma1 + 1, &end, 10);
  if (end != comma1 + 1) {
    weight = (unsigned)parsed_weight;
    if (*end == ',') {
      italic = (unsigned)strtoul(end + 1, NULL, 10);
    }
  }
  record_missing_font(renderer, family, weight >= 600 ? 1u : 0u, italic ? 1u : 0u, 0u, 0u);
}

static void log_callback(int level, const char *fmt, va_list args, void *data) {
  SubtileRenderer *renderer = (SubtileRenderer *)data;
  int log_level = renderer ? renderer->log_level : SUBTILE_DEFAULT_LOG_LEVEL;
  int want_print = level <= log_level;
#ifndef LIBASS_HAS_FONT_DIAGNOSTICS
  int want_fontselect = fmt && strstr(fmt, "fontselect:") != NULL;
#else
  int want_fontselect = 0;
#endif

  if (!want_print && !want_fontselect) {
    return;
  }

  char formatted[512];
  va_list copy;
  va_copy(copy, args);
  subtile_format(formatted, sizeof(formatted), fmt, copy);
  va_end(copy);

#ifndef LIBASS_HAS_FONT_DIAGNOSTICS
  if (want_fontselect) {
    parse_fontselect_log(renderer, formatted);
  }
#endif

  if (!want_print) {
    return;
  }

  static const char prefix[] = "Subtile: ";
  char line[sizeof(prefix) + sizeof(formatted)];
  memcpy(line, prefix, sizeof(prefix) - 1);
  strcpy(line + sizeof(prefix) - 1, formatted);
  emscripten_err(line);
}

#ifdef LIBASS_HAS_FONT_DIAGNOSTICS
static void font_selected_cb(void *data, const ASS_FontSelection *selection) {
  SubtileRenderer *renderer = (SubtileRenderer *)data;
  if (!renderer || !selection || !selection->requested_family || selection->requested_family[0] == '\0') {
    return;
  }

  if (selection->stage == ASS_FONT_STAGE_DEFAULT_FAMILY || selection->stage == ASS_FONT_STAGE_FALLBACK) {
    record_missing_font(renderer, selection->requested_family, selection->bold, selection->italic, (uint32_t)selection->stage, selection->code);
  }
}

static void font_missing_cb(void *data, uint32_t code, const char *family, unsigned bold, unsigned italic) {
  SubtileRenderer *renderer = (SubtileRenderer *)data;
  record_missing_font(renderer, family, bold, italic, 0, code);
}

static const ASS_FontDiagnostics subtile_font_diagnostics = {
  .version = ASS_FONT_DIAGNOSTICS_VERSION,
  .selected = font_selected_cb,
  .face_opened = NULL,
  .glyph_simulated = NULL,
  .glyph_missing = font_missing_cb,
};
#endif

static int flush_fonts(SubtileRenderer *renderer) {
  if (!renderer || !renderer->renderer || !renderer->default_font) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_set_fonts(renderer->renderer, NULL, renderer->default_font, ASS_FONTPROVIDER_NONE, NULL, 1);
  renderer->fonts_dirty = 0;
  renderer->last_atlas_valid = 0;
  renderer->last_error = SUBTILE_OK;
  return 1;
}

static long long seconds_to_ms(double seconds) {
  return (long long)llround(seconds * 1000.0);
}

static void update_track_metadata(SubtileRenderer *renderer) {
  renderer->track_color_space = renderer->track ? renderer->track->YCbCrMatrix : 0;
}

static void invalidate_atlas(SubtileRenderer *renderer) {
  renderer->last_atlas_valid = 0;
  renderer->last_atlas_ptr = NULL;
  renderer->last_atlas_image = NULL;
#ifdef SUBTILE_HAS_EVENT_CACHE
  if (renderer->renderer) {
    ass_clear_event_cache(renderer->renderer);
  }
#endif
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

#if SUBTILE_HAS_PTHREADS && defined(LIBASS_HAS_FRAME_DISPATCH)
static void *frame_pool_worker(void *arg) {
  SubtileFramePool *pool = (SubtileFramePool *)arg;
  uint64_t seen_generation = 0;

  pthread_mutex_lock(&pool->lock);
  for (;;) {
    while (!pool->shutdown && pool->generation == seen_generation) {
      pthread_cond_wait(&pool->work_cv, &pool->lock);
    }

    if (pool->shutdown) {
      pthread_mutex_unlock(&pool->lock);
      return NULL;
    }

    seen_generation = pool->generation;
    ASS_FrameJob job = pool->active_job;
    void *jobs = pool->active_jobs;
    unsigned count = pool->active_count;
    pool->active_workers += 1;

    for (;;) {
      unsigned index = pool->next_index;
      if (index >= count) {
        break;
      }
      pool->next_index = index + 1;
      pthread_mutex_unlock(&pool->lock);
      job(jobs, index);
      pthread_mutex_lock(&pool->lock);
    }

    pool->active_workers -= 1;
    if (pool->active_workers == 0 && pool->next_index >= pool->active_count) {
      pthread_cond_signal(&pool->done_cv);
    }
  }
}

static int frame_pool_dispatch(void *opaque, ASS_FrameJob job, void *jobs, unsigned count) {
  SubtileFramePool *pool = (SubtileFramePool *)opaque;
  if (!pool || count <= 1 || pool->worker_count <= 0) {
    for (unsigned i = 0; i < count; i += 1) {
      job(jobs, i);
    }
    return 0;
  }

  pthread_mutex_lock(&pool->lock);
  pool->active_job = job;
  pool->active_jobs = jobs;
  pool->active_count = count;
  pool->next_index = 0;
  pool->active_workers += 1;
  pool->generation += 1;
  pthread_cond_broadcast(&pool->work_cv);

  for (;;) {
    unsigned index = pool->next_index;
    if (index >= count) {
      break;
    }
    pool->next_index = index + 1;
    pthread_mutex_unlock(&pool->lock);
    job(jobs, index);
    pthread_mutex_lock(&pool->lock);
  }

  pool->active_workers -= 1;
  while (pool->active_workers > 0) {
    pthread_cond_wait(&pool->done_cv, &pool->lock);
  }
  pthread_mutex_unlock(&pool->lock);
  return 0;
}

static void destroy_frame_pool(SubtileRenderer *renderer) {
  if (!renderer->pool) {
    return;
  }

  ass_set_frame_dispatch(renderer->renderer, NULL, NULL);
  SubtileFramePool *pool = renderer->pool;
  pthread_mutex_lock(&pool->lock);
  pool->shutdown = 1;
  pthread_cond_broadcast(&pool->work_cv);
  pthread_mutex_unlock(&pool->lock);

  for (int i = 0; i < pool->worker_count; i += 1) {
    pthread_join(pool->workers[i], NULL);
  }

  pthread_cond_destroy(&pool->done_cv);
  pthread_cond_destroy(&pool->work_cv);
  pthread_mutex_destroy(&pool->lock);
  free(pool);
  renderer->pool = NULL;
}

static int ensure_frame_pool(SubtileRenderer *renderer, int requested_threads) {
  int extra = requested_threads - 1;
  if (extra > SUBTILE_MAX_THREADS) {
    extra = SUBTILE_MAX_THREADS;
  }
  if (extra <= 0) {
    destroy_frame_pool(renderer);
    renderer->thread_count = 1;
    return 1;
  }

  if (renderer->pool && renderer->pool->worker_count == extra) {
    renderer->thread_count = extra + 1;
    return renderer->thread_count;
  }

  destroy_frame_pool(renderer);
  SubtileFramePool *pool = (SubtileFramePool *)calloc(1, sizeof(SubtileFramePool));
  if (!pool) {
    renderer->thread_count = 1;
    return 1;
  }

  if (pthread_mutex_init(&pool->lock, NULL) != 0) {
    free(pool);
    renderer->thread_count = 1;
    return 1;
  }

  if (pthread_cond_init(&pool->work_cv, NULL) != 0) {
    pthread_mutex_destroy(&pool->lock);
    free(pool);
    renderer->thread_count = 1;
    return 1;
  }

  if (pthread_cond_init(&pool->done_cv, NULL) != 0) {
    pthread_cond_destroy(&pool->work_cv);
    pthread_mutex_destroy(&pool->lock);
    free(pool);
    renderer->thread_count = 1;
    return 1;
  }

  for (int i = 0; i < extra; i += 1) {
    if (pthread_create(&pool->workers[i], NULL, frame_pool_worker, pool) != 0) {
      break;
    }
    pool->worker_count += 1;
  }

  if (pool->worker_count == 0) {
    pthread_cond_destroy(&pool->done_cv);
    pthread_cond_destroy(&pool->work_cv);
    pthread_mutex_destroy(&pool->lock);
    free(pool);
    renderer->thread_count = 1;
    return 1;
  }

  renderer->pool = pool;
  renderer->thread_count = pool->worker_count + 1;
  ass_set_frame_dispatch(renderer->renderer, frame_pool_dispatch, pool);
  return renderer->thread_count;
}
#endif

static void release_font_owned(void *opaque) {
  free(opaque);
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
  if (!valid_frame_size(frame_width) || !valid_frame_size(frame_height) || !valid_storage_size(storage_width) || !valid_storage_size(storage_height)) {
    return NULL;
  }

  SubtileRenderer *renderer = (SubtileRenderer *)calloc(1, sizeof(SubtileRenderer));
  if (!renderer) {
    return NULL;
  }

  renderer->library = ass_library_init();
  if (!renderer->library) {
    free(renderer);
    return NULL;
  }

#if SUBTILE_HAS_PTHREADS
  if (pthread_mutex_init(&renderer->missing_font_lock, NULL) == 0) {
    renderer->missing_font_lock_inited = 1;
  }
#endif

  renderer->log_level = SUBTILE_DEFAULT_LOG_LEVEL;
  renderer->thread_count = 1;
  renderer->prune_delay_seconds = -1.0;
  renderer->default_font = copy_c_string(SUBTILE_DEFAULT_FONT, (int)strlen(SUBTILE_DEFAULT_FONT));
  if (!renderer->default_font) {
    ass_library_done(renderer->library);
    free(renderer);
    return NULL;
  }

  ass_set_message_cb(renderer->library, log_callback, renderer);
#ifdef LIBASS_HAS_FONT_DIAGNOSTICS
  ass_set_font_diagnostics(renderer->library, &subtile_font_diagnostics, renderer);
#endif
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
  flush_fonts(renderer);
  renderer->last_error = SUBTILE_OK;
  return renderer;
}

EMSCRIPTEN_KEEPALIVE
void subtile_renderer_destroy(SubtileRenderer *renderer) {
  if (!renderer) {
    return;
  }

#if SUBTILE_HAS_PTHREADS && defined(LIBASS_HAS_FRAME_DISPATCH)
  destroy_frame_pool(renderer);
#endif

#ifdef LIBASS_HAS_FRAME_ATLAS
  if (renderer->renderer) {
    ass_frame_atlas_reset(renderer->renderer);
  }
#endif

#ifdef LIBASS_HAS_ATLAS_DIRTY_REGIONS
  free(renderer->dirty_bands);
#endif

  if (renderer->subtile_atlas) {
    subtile_atlas_destroy(renderer->subtile_atlas);
    renderer->subtile_atlas = NULL;
  }

  free(renderer->rgba_buffer);

  if (renderer->track) {
    ass_free_track(renderer->track);
  }

  if (renderer->renderer) {
    ass_renderer_done(renderer->renderer);
  }

  if (renderer->library) {
    ass_library_done(renderer->library);
  }

#if SUBTILE_HAS_PTHREADS
  if (renderer->missing_font_lock_inited) {
    pthread_mutex_destroy(&renderer->missing_font_lock);
    renderer->missing_font_lock_inited = 0;
  }
#endif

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
  if (!renderer || !valid_frame_size(frame_width) || !valid_frame_size(frame_height) || !valid_storage_size(storage_width) || !valid_storage_size(storage_height)) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_set_frame_size(renderer->renderer, frame_width, frame_height);
  ass_set_storage_size(renderer->renderer, storage_width, storage_height);
  invalidate_atlas(renderer);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_set_margins(SubtileRenderer *renderer, int top, int bottom, int left, int right) {
  if (!renderer) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_set_margins(renderer->renderer, top, bottom, left, right);
  invalidate_atlas(renderer);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_set_use_margins(SubtileRenderer *renderer, int use_margins) {
  if (!renderer) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_set_use_margins(renderer->renderer, use_margins ? 1 : 0);
  invalidate_atlas(renderer);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_set_pixel_aspect(SubtileRenderer *renderer, double pixel_aspect) {
  if (!renderer || !isfinite(pixel_aspect) || pixel_aspect < 0.0) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_set_pixel_aspect(renderer->renderer, pixel_aspect);
  invalidate_atlas(renderer);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_set_font_scale(SubtileRenderer *renderer, double font_scale) {
  if (!renderer || !isfinite(font_scale) || font_scale <= 0.0) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_set_font_scale(renderer->renderer, font_scale);
  invalidate_atlas(renderer);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_set_line_spacing(SubtileRenderer *renderer, double line_spacing) {
  if (!renderer || !isfinite(line_spacing)) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_set_line_spacing(renderer->renderer, line_spacing);
  invalidate_atlas(renderer);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_set_line_position(SubtileRenderer *renderer, double line_position) {
  if (!renderer || !isfinite(line_position)) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_set_line_position(renderer->renderer, line_position);
  invalidate_atlas(renderer);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_set_shaping_level(SubtileRenderer *renderer, int shaping_level) {
  if (!renderer || shaping_level < ASS_SHAPING_SIMPLE || shaping_level > ASS_SHAPING_COMPLEX) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_set_shaper(renderer->renderer, (ASS_ShapingLevel)shaping_level);
  invalidate_atlas(renderer);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_set_hinting(SubtileRenderer *renderer, int hinting) {
  if (!renderer || hinting < ASS_HINTING_NONE || hinting > ASS_HINTING_NATIVE) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_set_hinting(renderer->renderer, (ASS_Hinting)hinting);
  invalidate_atlas(renderer);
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
#if SUBTILE_HAS_PTHREADS && (defined(LIBASS_HAS_FRAME_DISPATCH) || defined(SUBTILE_USE_ASS_SET_THREADS))
  return 1;
#else
  return 0;
#endif
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_set_thread_count(SubtileRenderer *renderer, int thread_count) {
  if (!renderer || thread_count < 0) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  renderer->last_error = SUBTILE_OK;
#if SUBTILE_HAS_PTHREADS && defined(SUBTILE_USE_ASS_SET_THREADS)
  unsigned requested = thread_count <= 0 ? 1u : (unsigned)thread_count;
  if (requested > SUBTILE_MAX_THREADS) {
    requested = SUBTILE_MAX_THREADS;
  }
  unsigned applied = ass_set_threads(renderer->renderer, requested);
  renderer->thread_count = applied > 0u ? (int)applied : 1;
  return renderer->thread_count;
#elif SUBTILE_HAS_PTHREADS && defined(LIBASS_HAS_FRAME_DISPATCH)
  if (thread_count == 0) {
    thread_count = 1;
  }
  return ensure_frame_pool(renderer, thread_count);
#else
  renderer->thread_count = 1;
  return 1;
#endif
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_reload_fonts(SubtileRenderer *renderer) {
  return flush_fonts(renderer);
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
  renderer->fonts_dirty = 1;
  renderer->last_error = SUBTILE_OK;
  return 1;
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
  renderer->fonts_dirty = 1;
  renderer->last_error = SUBTILE_OK;
  return 1;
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
  renderer->fonts_dirty = 1;
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_add_font_owned(SubtileRenderer *renderer, const char *name, int name_size, unsigned char *data, int data_size) {
  if (!renderer || !name || name_size < 0 || !data || data_size <= 0) {
    free(data);
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  char *font_name = copy_c_string(name, name_size);
  if (!font_name) {
    free(data);
    return fail(renderer, SUBTILE_ERROR_ALLOCATION_FAILED);
  }

#ifdef LIBASS_HAS_ADD_FONT_REF
  ass_add_font_ref(renderer->library, font_name, (const char *)data, (size_t)data_size, release_font_owned, data);
#else
  ass_add_font(renderer->library, font_name, (char *)data, data_size);
  free(data);
#endif
  free(font_name);
  renderer->fonts_dirty = 1;
  renderer->last_error = SUBTILE_OK;
  return 1;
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
  if (renderer->prune_delay_seconds >= 0.0) {
    ass_configure_prune(renderer->track, seconds_to_ms(renderer->prune_delay_seconds));
  }
  update_track_metadata(renderer);
  invalidate_atlas(renderer);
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
  if (renderer->prune_delay_seconds >= 0.0) {
    ass_configure_prune(renderer->track, seconds_to_ms(renderer->prune_delay_seconds));
  }
  update_track_metadata(renderer);
  invalidate_atlas(renderer);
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
  invalidate_atlas(renderer);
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
  invalidate_atlas(renderer);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_process_chunk(SubtileRenderer *renderer, const unsigned char *data, int data_size, double time_seconds, double duration_seconds) {
  if (!renderer || !renderer->track || !data || data_size <= 0 || !isfinite(time_seconds) || !isfinite(duration_seconds) || time_seconds < 0.0 || duration_seconds < 0.0) {
    return fail(renderer, renderer && !renderer->track ? SUBTILE_ERROR_NO_TRACK : SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_process_chunk(renderer->track, (const char *)data, data_size, seconds_to_ms(time_seconds), seconds_to_ms(duration_seconds));
  invalidate_atlas(renderer);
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
  invalidate_atlas(renderer);
  renderer->last_image_count = 0;
  renderer->last_change = 0;
  renderer->last_error = SUBTILE_OK;
}

EMSCRIPTEN_KEEPALIVE
void *subtile_renderer_render_frame(SubtileRenderer *renderer, double time_seconds, int force_repaint) {
  if (!renderer || !renderer->track || !isfinite(time_seconds)) {
    fail(renderer, renderer && !renderer->track ? SUBTILE_ERROR_NO_TRACK : SUBTILE_ERROR_INVALID_ARGUMENT);
    return NULL;
  }

  if (renderer->fonts_dirty) {
    flush_fonts(renderer);
  }

  int change = 0;
  int count = 0;
  ASS_Image *image = ass_render_frame(renderer->renderer, renderer->track, seconds_to_ms(time_seconds), &change);

  for (ASS_Image *current = image; current; current = current->next) {
    count += 1;
  }

  if (change != 0) {
    renderer->last_atlas_valid = 0;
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
  return renderer ? renderer->last_change : 0;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_last_image_count(SubtileRenderer *renderer) {
  return renderer ? renderer->last_image_count : 0;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_track_color_space(SubtileRenderer *renderer) {
  return renderer ? renderer->track_color_space : 0;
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
  return renderer && renderer->track ? renderer->track->n_events : 0;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_style_count(SubtileRenderer *renderer) {
  return renderer && renderer->track ? renderer->track->n_styles : 0;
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
  invalidate_atlas(renderer);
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
  invalidate_atlas(renderer);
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

  invalidate_atlas(renderer);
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

  invalidate_atlas(renderer);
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
  invalidate_atlas(renderer);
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

  invalidate_atlas(renderer);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_remove_all_events(SubtileRenderer *renderer) {
  if (!renderer || !renderer->track) {
    return fail(renderer, renderer ? SUBTILE_ERROR_NO_TRACK : SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_flush_events(renderer->track);
  invalidate_atlas(renderer);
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
  invalidate_atlas(renderer);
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
  invalidate_atlas(renderer);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_has_frame_atlas(void) {
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_pack_atlas(SubtileRenderer *renderer, const void *image_ptr, int max_size, int padding, int max_pages, int32_t *out_header) {
  if (!renderer || !out_header || max_size <= 0 || padding < 0 || max_pages <= 0) {
    if (out_header) {
      memset(out_header, 0, 12 * sizeof(int32_t));
      out_header[0] = -1;
    }
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT) - 1;
  }

#ifdef LIBASS_HAS_FRAME_ATLAS
  if (
    renderer->last_atlas_valid &&
    renderer->last_atlas_ptr &&
    renderer->last_atlas_image == image_ptr &&
    renderer->last_atlas_max_size == max_size &&
    renderer->last_atlas_padding == padding &&
    renderer->last_atlas_max_pages == max_pages
  ) {
    const ASS_Atlas *cached = (const ASS_Atlas *)renderer->last_atlas_ptr;
    out_header[0] = 1;
    out_header[1] = cached->n_instances;
    out_header[2] = (int32_t)(uint32_t)(uintptr_t)cached->instances;
    out_header[3] = (int32_t)(uint32_t)(uintptr_t)cached->buffer;
    out_header[4] = cached->width;
    out_header[5] = cached->height;
    out_header[6] = cached->n_pages;
    out_header[7] = 0;
    out_header[8] = 0;
    out_header[9] = 0;
    out_header[10] = 0;
    out_header[11] = 1;
    renderer->last_error = SUBTILE_OK;
    return 1;
  }

  const ASS_Atlas *atlas = ass_frame_pack_atlas(renderer->renderer, (ASS_Image *)image_ptr, max_size, padding, max_pages);
  if (!atlas) {
    invalidate_atlas(renderer);
    memset(out_header, 0, 12 * sizeof(int32_t));
    out_header[0] = -1;
    return -1;
  }

  int dirty_count = 0;
  int32_t dirty_ptr = 0;
#ifdef LIBASS_HAS_ATLAS_DIRTY_REGIONS
  if (atlas->pixels_changed) {
    int needed = ass_frame_atlas_dirty_bands(renderer->renderer, NULL, 0);
    if (needed > 0) {
      if (needed > renderer->dirty_band_cap) {
        ASS_AtlasDirtyBand *grown = (ASS_AtlasDirtyBand *)realloc(renderer->dirty_bands, (size_t)needed * sizeof(ASS_AtlasDirtyBand));
        if (grown) {
          renderer->dirty_bands = grown;
          renderer->dirty_band_cap = needed;
        }
      }
      if (renderer->dirty_bands && renderer->dirty_band_cap >= needed) {
        dirty_count = ass_frame_atlas_dirty_bands(renderer->renderer, renderer->dirty_bands, renderer->dirty_band_cap);
        dirty_ptr = (int32_t)(uint32_t)(uintptr_t)renderer->dirty_bands;
      }
    }
  }
#endif

  renderer->last_atlas_ptr = atlas;
  renderer->last_atlas_image = image_ptr;
  renderer->last_atlas_max_size = max_size;
  renderer->last_atlas_padding = padding;
  renderer->last_atlas_max_pages = max_pages;
  renderer->last_atlas_valid = 1;

  out_header[0] = 1;
  out_header[1] = atlas->n_instances;
  out_header[2] = (int32_t)(uint32_t)(uintptr_t)atlas->instances;
  out_header[3] = (int32_t)(uint32_t)(uintptr_t)atlas->buffer;
  out_header[4] = atlas->width;
  out_header[5] = atlas->height;
  out_header[6] = atlas->n_pages;
  out_header[7] = atlas->pixels_changed ? 1 : 0;
  out_header[8] = atlas->instances_changed ? 1 : 0;
  out_header[9] = dirty_count;
  out_header[10] = dirty_ptr;
  out_header[11] = 0;
  renderer->last_error = SUBTILE_OK;
  return 1;
#else
  if (
    renderer->last_atlas_valid &&
    renderer->last_atlas_image == image_ptr &&
    renderer->last_atlas_max_size == max_size &&
    renderer->last_atlas_padding == padding &&
    renderer->last_atlas_max_pages == max_pages
  ) {
    memcpy(out_header, renderer->last_atlas_header, 12 * sizeof(int32_t));
    out_header[7] = 0;
    out_header[8] = 0;
    out_header[9] = 0;
    out_header[10] = 0;
    out_header[11] = 1;
    renderer->last_error = SUBTILE_OK;
    return 1;
  }

  if (!renderer->subtile_atlas) {
    renderer->subtile_atlas = subtile_atlas_create();
    if (!renderer->subtile_atlas) {
      memset(out_header, 0, 12 * sizeof(int32_t));
      out_header[0] = -1;
      return fail(renderer, SUBTILE_ERROR_ALLOCATION_FAILED) - 1;
    }
  }

  int status = subtile_atlas_pack(renderer->subtile_atlas, (const ASS_Image *)image_ptr, max_size, padding, max_pages, out_header);
  if (status <= 0) {
    invalidate_atlas(renderer);
    renderer->last_error = SUBTILE_ERROR_ALLOCATION_FAILED;
    return status;
  }

  memcpy(renderer->last_atlas_header, out_header, 12 * sizeof(int32_t));
  renderer->last_atlas_image = image_ptr;
  renderer->last_atlas_max_size = max_size;
  renderer->last_atlas_padding = padding;
  renderer->last_atlas_max_pages = max_pages;
  renderer->last_atlas_valid = 1;
  renderer->last_error = SUBTILE_OK;
  return 1;
#endif
}

EMSCRIPTEN_KEEPALIVE
void subtile_renderer_atlas_reset(SubtileRenderer *renderer) {
  if (!renderer) {
    return;
  }

  invalidate_atlas(renderer);
  if (renderer->subtile_atlas) {
    subtile_atlas_reset(renderer->subtile_atlas);
  }
#ifdef LIBASS_HAS_FRAME_ATLAS
  if (renderer->renderer) {
    ass_frame_atlas_reset(renderer->renderer);
  }
#endif
}

static inline uint8_t clamp_u8_float(float v) {
  if (v <= 0.0f) return 0;
  if (v >= 255.0f) return 255;
  return (uint8_t)(v + 0.5f);
}

static void unpremultiply(uint8_t *fb, int canvas_w, int x0, int y0, int x1, int y1) {
  uint32_t scale[256];
  scale[0] = 0;
  for (uint32_t alpha = 1; alpha < 256; alpha += 1) {
    scale[alpha] = ((255u << 16) + alpha / 2) / alpha;
  }

  for (int y = y0; y < y1; y += 1) {
    uint8_t *px = fb + ((size_t)y * (size_t)canvas_w + (size_t)x0) * 4;
    for (int x = x0; x < x1; x += 1, px += 4) {
      uint32_t alpha = px[3];
      if (alpha == 0u || alpha == 255u) {
        continue;
      }
      px[0] = (uint8_t)((px[0] * scale[alpha] + 0x8000u) >> 16);
      px[1] = (uint8_t)((px[1] * scale[alpha] + 0x8000u) >> 16);
      px[2] = (uint8_t)((px[2] * scale[alpha] + 0x8000u) >> 16);
    }
  }
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_composite_rgba_dirty(
  SubtileRenderer *renderer,
  const void *image_ptr,
  int canvas_w,
  int canvas_h,
  const float *color_matrix,
  const float *color_offset,
  int32_t *out_state
) {
  if (!renderer || !out_state || canvas_w <= 0 || canvas_h <= 0) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  size_t byte_count = (size_t)canvas_w * (size_t)canvas_h * 4;
  if (renderer->rgba_w != canvas_w || renderer->rgba_h != canvas_h || !renderer->rgba_buffer) {
    uint8_t *next = (uint8_t *)calloc(1, byte_count);
    if (!next) {
      return fail(renderer, SUBTILE_ERROR_ALLOCATION_FAILED);
    }
    free(renderer->rgba_buffer);
    renderer->rgba_buffer = next;
    renderer->rgba_w = canvas_w;
    renderer->rgba_h = canvas_h;
    renderer->prev_has_content = 0;
    renderer->prev_min_x = 0;
    renderer->prev_min_y = 0;
    renderer->prev_max_x = 0;
    renderer->prev_max_y = 0;
  }

  uint8_t *fb = renderer->rgba_buffer;
  int clear_x0 = renderer->prev_min_x;
  int clear_y0 = renderer->prev_min_y;
  int clear_x1 = renderer->prev_max_x;
  int clear_y1 = renderer->prev_max_y;
  int had_prev = renderer->prev_has_content;

  if (had_prev) {
    size_t row_bytes = (size_t)(clear_x1 - clear_x0) * 4;
    for (int y = clear_y0; y < clear_y1; y += 1) {
      memset(fb + ((size_t)y * (size_t)canvas_w + (size_t)clear_x0) * 4, 0, row_bytes);
    }
  }

  int min_x = canvas_w;
  int min_y = canvas_h;
  int max_x = 0;
  int max_y = 0;

  for (const ASS_Image *img = (const ASS_Image *)image_ptr; img; img = img->next) {
    if (img->w <= 0 || img->h <= 0 || (img->stride < img->w && img->stride != 0) || !img->bitmap) {
      continue;
    }

    int x0 = img->dst_x < 0 ? 0 : img->dst_x;
    int y0 = img->dst_y < 0 ? 0 : img->dst_y;
    int x1 = img->dst_x + img->w > canvas_w ? canvas_w : img->dst_x + img->w;
    int y1 = img->dst_y + img->h > canvas_h ? canvas_h : img->dst_y + img->h;
    if (x0 >= x1 || y0 >= y1) {
      continue;
    }

    if (x0 < min_x) min_x = x0;
    if (y0 < min_y) min_y = y0;
    if (x1 > max_x) max_x = x1;
    if (y1 > max_y) max_y = y1;

    uint32_t c = img->color;
    uint32_t src_alpha = 255u - (c & 0xffu);
    if (src_alpha == 0u) {
      continue;
    }

    float r = (float)((c >> 24) & 0xffu) * (1.0f / 255.0f);
    float g = (float)((c >> 16) & 0xffu) * (1.0f / 255.0f);
    float b = (float)((c >> 8) & 0xffu) * (1.0f / 255.0f);

    uint8_t sr, sg, sb;
    if (color_matrix && color_offset) {
      sr = clamp_u8_float((color_matrix[0] * r + color_matrix[3] * g + color_matrix[6] * b + color_offset[0]) * 255.0f);
      sg = clamp_u8_float((color_matrix[1] * r + color_matrix[4] * g + color_matrix[7] * b + color_offset[1]) * 255.0f);
      sb = clamp_u8_float((color_matrix[2] * r + color_matrix[5] * g + color_matrix[8] * b + color_offset[2]) * 255.0f);
    } else {
      sr = (uint8_t)((c >> 24) & 0xffu);
      sg = (uint8_t)((c >> 16) & 0xffu);
      sb = (uint8_t)((c >> 8) & 0xffu);
    }

    int sx_off = x0 - img->dst_x;
    int sy_off = y0 - img->dst_y;
    int span_w = x1 - x0;
    int step = img->stride ? 1 : 0;

#ifdef __wasm_simd128__
    v128_t v_sa = wasm_u16x8_splat((uint16_t)src_alpha);
    v128_t v_255 = wasm_u16x8_splat(255);
    v128_t v_127 = wasm_u16x8_splat(127);
#endif

    for (int y = y0, sy = sy_off; y < y1; y += 1, sy += 1) {
      const uint8_t *src = img->bitmap + (size_t)sy * (size_t)img->stride + (size_t)(sx_off * step);
      uint8_t *dst = fb + ((size_t)y * (size_t)canvas_w + (size_t)x0) * 4;
      int x = 0;

#ifdef __wasm_simd128__
      for (; x + 4 <= span_w; x += 4, src += 4 * step, dst += 16) {
        uint32_t m4;
        memcpy(&m4, src, 4);
        if (m4 == 0u) {
          continue;
        }
        v128_t m_raw = wasm_u32x4_splat(m4);
        v128_t m_bytes = wasm_i8x16_shuffle(m_raw, m_raw, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3);
        v128_t m_lo = wasm_u16x8_extend_low_u8x16(m_bytes);
        v128_t m_hi = wasm_u16x8_extend_high_u8x16(m_bytes);

        v128_t prod_lo = wasm_i16x8_add(wasm_i16x8_mul(m_lo, v_sa), v_127);
        v128_t prod_hi = wasm_i16x8_add(wasm_i16x8_mul(m_hi, v_sa), v_127);
        v128_t k_lo = wasm_u16x8_shr(wasm_i16x8_add(wasm_i16x8_add(prod_lo, wasm_u16x8_shr(prod_lo, 8)), wasm_u16x8_splat(1)), 8);
        v128_t k_hi = wasm_u16x8_shr(wasm_i16x8_add(wasm_i16x8_add(prod_hi, wasm_u16x8_shr(prod_hi, 8)), wasm_u16x8_splat(1)), 8);

        v128_t d_raw = wasm_v128_load(dst);
        v128_t d_lo = wasm_u16x8_extend_low_u8x16(d_raw);
        v128_t d_hi = wasm_u16x8_extend_high_u8x16(d_raw);

        v128_t inv_lo = wasm_i16x8_sub(v_255, k_lo);
        v128_t inv_hi = wasm_i16x8_sub(v_255, k_hi);

        v128_t src_color = wasm_u16x8_make((uint16_t)sr, (uint16_t)sg, (uint16_t)sb, 255, (uint16_t)sr, (uint16_t)sg, (uint16_t)sb, 255);

        v128_t out_lo_num = wasm_i16x8_add(wasm_i16x8_add(wasm_i16x8_mul(src_color, k_lo), wasm_i16x8_mul(d_lo, inv_lo)), v_127);
        v128_t out_hi_num = wasm_i16x8_add(wasm_i16x8_add(wasm_i16x8_mul(src_color, k_hi), wasm_i16x8_mul(d_hi, inv_hi)), v_127);

        v128_t out_lo = wasm_u16x8_shr(wasm_i16x8_add(wasm_i16x8_add(out_lo_num, wasm_u16x8_shr(out_lo_num, 8)), wasm_u16x8_splat(1)), 8);
        v128_t out_hi = wasm_u16x8_shr(wasm_i16x8_add(wasm_i16x8_add(out_hi_num, wasm_u16x8_shr(out_hi_num, 8)), wasm_u16x8_splat(1)), 8);

        wasm_v128_store(dst, wasm_u8x16_narrow_i16x8(out_lo, out_hi));
      }
#endif

      for (; x < span_w; x += 1, src += step, dst += 4) {
        uint32_t mask = src[0];
        if (mask == 0u) {
          continue;
        }
        uint32_t k = (mask * src_alpha + 127u) / 255u;
        if (k == 0u) {
          continue;
        }
        uint32_t inv_k = 255u - k;
        dst[0] = (uint8_t)((sr * k + dst[0] * inv_k + 127u) / 255u);
        dst[1] = (uint8_t)((sg * k + dst[1] * inv_k + 127u) / 255u);
        dst[2] = (uint8_t)((sb * k + dst[2] * inv_k + 127u) / 255u);
        dst[3] = (uint8_t)((255u * k + dst[3] * inv_k + 127u) / 255u);
      }
    }
  }

  int has_new = (max_x > min_x && max_y > min_y) ? 1 : 0;
  if (has_new) {
    unpremultiply(fb, canvas_w, min_x, min_y, max_x, max_y);
  }

  int dirty_x0 = 0;
  int dirty_y0 = 0;
  int dirty_x1 = 0;
  int dirty_y1 = 0;

  if (has_new && had_prev) {
    dirty_x0 = min_x < clear_x0 ? min_x : clear_x0;
    dirty_y0 = min_y < clear_y0 ? min_y : clear_y0;
    dirty_x1 = max_x > clear_x1 ? max_x : clear_x1;
    dirty_y1 = max_y > clear_y1 ? max_y : clear_y1;
  } else if (has_new) {
    dirty_x0 = min_x;
    dirty_y0 = min_y;
    dirty_x1 = max_x;
    dirty_y1 = max_y;
  } else if (had_prev) {
    dirty_x0 = clear_x0;
    dirty_y0 = clear_y0;
    dirty_x1 = clear_x1;
    dirty_y1 = clear_y1;
  }

  renderer->prev_has_content = has_new;
  renderer->prev_min_x = has_new ? min_x : 0;
  renderer->prev_min_y = has_new ? min_y : 0;
  renderer->prev_max_x = has_new ? max_x : 0;
  renderer->prev_max_y = has_new ? max_y : 0;

  out_state[0] = (int32_t)(uint32_t)(uintptr_t)fb;
  out_state[1] = dirty_x0;
  out_state[2] = dirty_y0;
  out_state[3] = dirty_x1;
  out_state[4] = dirty_y1;
  out_state[5] = has_new;
  out_state[6] = had_prev;
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_prune_events(SubtileRenderer *renderer, double deadline_seconds) {
  if (!renderer || !renderer->track || !isfinite(deadline_seconds)) {
    return fail(renderer, renderer && !renderer->track ? SUBTILE_ERROR_NO_TRACK : SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  ass_prune_events(renderer->track, seconds_to_ms(deadline_seconds));
  invalidate_atlas(renderer);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_configure_prune(SubtileRenderer *renderer, double delay_seconds) {
  if (!renderer || !isfinite(delay_seconds)) {
    return fail(renderer, SUBTILE_ERROR_INVALID_ARGUMENT);
  }

  renderer->prune_delay_seconds = delay_seconds;
  if (renderer->track) {
    ass_configure_prune(renderer->track, delay_seconds < 0.0 ? -1 : seconds_to_ms(delay_seconds));
  }
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_splice_events(SubtileRenderer *renderer, int first_eid, int n_remove, const char *data, int data_size) {
  if (!renderer || !renderer->track || first_eid < 0 || n_remove < 0 || data_size < 0 || (!data && data_size > 0)) {
    return fail(renderer, renderer && !renderer->track ? SUBTILE_ERROR_NO_TRACK : SUBTILE_ERROR_INVALID_ARGUMENT);
  }

#ifdef LIBASS_HAS_TRACK_SPLICE_EVENTS
  int added = ass_track_splice_events(renderer->track, first_eid, n_remove, data ? data : "", (size_t)data_size);
  invalidate_atlas(renderer);
  renderer->last_error = SUBTILE_OK;
  return added;
#else
  (void)first_eid;
  (void)n_remove;
  (void)data;
  (void)data_size;
  return fail(renderer, SUBTILE_ERROR_UNSUPPORTED) - 1;
#endif
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_set_style_line(SubtileRenderer *renderer, int sid, const char *data, int data_size) {
  if (!renderer || !renderer->track || !data || data_size <= 0) {
    return fail(renderer, renderer && !renderer->track ? SUBTILE_ERROR_NO_TRACK : SUBTILE_ERROR_INVALID_ARGUMENT);
  }

#ifdef LIBASS_HAS_TRACK_SET_STYLE
  int ok = ass_track_set_style(renderer->track, sid, data, (size_t)data_size);
  invalidate_atlas(renderer);
  renderer->last_error = ok == 0 ? SUBTILE_OK : SUBTILE_ERROR_INVALID_ARGUMENT;
  return ok == 0 ? 1 : 0;
#else
  (void)sid;
  (void)data;
  (void)data_size;
  return fail(renderer, SUBTILE_ERROR_UNSUPPORTED);
#endif
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_reset_layout_state(SubtileRenderer *renderer) {
  if (!renderer || !renderer->track) {
    return fail(renderer, renderer ? SUBTILE_ERROR_NO_TRACK : SUBTILE_ERROR_INVALID_ARGUMENT);
  }

#ifdef LIBASS_HAS_TRACK_SPLICE_EVENTS
  ass_track_reset_layout_state(renderer->track);
#endif
  invalidate_atlas(renderer);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_events_modified(SubtileRenderer *renderer, int first_eid) {
  if (!renderer || !renderer->track || first_eid < 0) {
    return fail(renderer, renderer && !renderer->track ? SUBTILE_ERROR_NO_TRACK : SUBTILE_ERROR_INVALID_ARGUMENT);
  }

#ifdef LIBASS_HAS_TRACK_EVENTS_MODIFIED
  ass_track_events_modified(renderer->track, first_eid);
#endif
  invalidate_atlas(renderer);
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_event_time_range(SubtileRenderer *renderer, int32_t *out_range_ms) {
  if (!renderer || !renderer->track || !out_range_ms || renderer->track->n_events <= 0) {
    return 0;
  }

  long long min_start = renderer->track->events[0].Start;
  long long max_end = renderer->track->events[0].Start + renderer->track->events[0].Duration;

  for (int i = 1; i < renderer->track->n_events; i += 1) {
    long long s = renderer->track->events[i].Start;
    long long e = s + renderer->track->events[i].Duration;
    if (s < min_start) min_start = s;
    if (e > max_end) max_end = e;
  }

  if (min_start < 0) min_start = 0;
  if (max_end < min_start) max_end = min_start;
  out_range_ms[0] = min_start > INT32_MAX ? INT32_MAX : (int32_t)min_start;
  out_range_ms[1] = max_end > INT32_MAX ? INT32_MAX : (int32_t)max_end;
  renderer->last_error = SUBTILE_OK;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_missing_font_count(SubtileRenderer *renderer) {
  if (!renderer) {
    return 0;
  }
#if SUBTILE_HAS_PTHREADS
  if (renderer->missing_font_lock_inited) {
    pthread_mutex_lock(&renderer->missing_font_lock);
    int count = renderer->missing_font_count;
    pthread_mutex_unlock(&renderer->missing_font_lock);
    return count;
  }
#endif
  return renderer->missing_font_count;
}

EMSCRIPTEN_KEEPALIVE
int subtile_renderer_get_missing_font(SubtileRenderer *renderer, int index, char *out_name, int out_cap, int32_t *out_meta) {
  if (!renderer || !out_name || out_cap <= 0 || !out_meta) {
    return 0;
  }

#if SUBTILE_HAS_PTHREADS
  if (renderer->missing_font_lock_inited) {
    pthread_mutex_lock(&renderer->missing_font_lock);
  }
#endif

  int written = 0;
  if (valid_index(index, renderer->missing_font_count)) {
    const SubtileMissingFont *entry = &renderer->missing_fonts[index];
    size_t len = strlen(entry->family);
    if ((int)len >= out_cap) {
      len = (size_t)out_cap - 1;
    }
    memcpy(out_name, entry->family, len);
    out_name[len] = '\0';
    out_meta[0] = (int32_t)entry->code;
    out_meta[1] = (int32_t)entry->bold;
    out_meta[2] = (int32_t)entry->italic;
    out_meta[3] = (int32_t)entry->stage;
    written = (int)len;
  }

#if SUBTILE_HAS_PTHREADS
  if (renderer->missing_font_lock_inited) {
    pthread_mutex_unlock(&renderer->missing_font_lock);
  }
#endif
  return written;
}

EMSCRIPTEN_KEEPALIVE
void subtile_renderer_clear_missing_fonts(SubtileRenderer *renderer) {
  if (!renderer) {
    return;
  }
#if SUBTILE_HAS_PTHREADS
  if (renderer->missing_font_lock_inited) {
    pthread_mutex_lock(&renderer->missing_font_lock);
    renderer->missing_font_count = 0;
    pthread_mutex_unlock(&renderer->missing_font_lock);
    return;
  }
#endif
  renderer->missing_font_count = 0;
}
