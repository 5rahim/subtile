#include "subtile_atlas.h"

#include <math.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define SUBTILE_ATLAS_MIN_DIM 256
#define SUBTILE_ATLAS_ALIGN 64
#define SUBTILE_ATLAS_SHRINK_FRAMES 240

typedef struct AtlasEntry {
  const uint8_t *bitmap;
  int32_t w;
  int32_t h;
  int32_t stride;
  int32_t atlas_x;
  int32_t atlas_y;
  int32_t page;
} AtlasEntry;

typedef struct AtlasHashSlot {
  const uint8_t *bitmap;
  int32_t w;
  int32_t h;
  int32_t stride;
  int32_t entry_index;
  uint32_t stamp;
} AtlasHashSlot;

struct SubtileAtlas {
  SubtileAtlasQuad *quads;
  int quad_cap;

  AtlasEntry *entries;
  int entry_cap;

  int *order;
  int order_cap;

  int *item_to_entry;
  int item_map_cap;

  AtlasHashSlot *hash;
  int hash_cap;
  uint32_t hash_stamp;

  uint8_t *pixels;
  size_t pixel_cap;
  int oversized_frames;

  SubtileAtlasBand *bands;
  int band_cap;

  int *page_used_h;
  int page_cap;

  int prev_width;
  int prev_height;
  int prev_pages;
  int has_prev;
};

static inline uint32_t hash_bitmap_key(const uint8_t *bitmap, int32_t w, int32_t h, int32_t stride) {
  uint32_t hval = (uint32_t)(uintptr_t)bitmap ^ 0x9e3779b9u;
  hval *= 0x85ebca6bu;
  hval ^= (uint32_t)w * 0x27d4eb2fu;
  hval ^= (uint32_t)h * 0x165667b1u;
  hval ^= (uint32_t)stride * 0x517cc1b7u;
  hval ^= hval >> 15;
  return hval;
}

static inline int is_drawable(const ASS_Image *img) {
  return img->w > 0 && img->h > 0 && img->bitmap && (img->stride >= img->w || img->stride == 0);
}

static inline int align_up(int value, int align) {
  return ((value + align - 1) / align) * align;
}

static int grow_ptr(void **buf, int *cap, int needed, size_t elem_size) {
  if (needed <= *cap) {
    return 1;
  }
  int next = *cap > 0 ? *cap * 2 : 128;
  while (next < needed) {
    if (next > 0x3fffffff) {
      next = needed;
      break;
    }
    next *= 2;
  }
  void *grown = realloc(*buf, (size_t)next * elem_size);
  if (!grown) {
    return 0;
  }
  *buf = grown;
  *cap = next;
  return 1;
}

static int ensure_hash_capacity(SubtileAtlas *atlas, int item_count) {
  int wanted = 128;
  while (wanted < item_count * 2) {
    wanted *= 2;
  }
  if (wanted <= atlas->hash_cap) {
    atlas->hash_stamp += 1;
    if (atlas->hash_stamp == 0) {
      memset(atlas->hash, 0, (size_t)atlas->hash_cap * sizeof(AtlasHashSlot));
      atlas->hash_stamp = 1;
    }
    return 1;
  }
  AtlasHashSlot *grown = (AtlasHashSlot *)calloc((size_t)wanted, sizeof(AtlasHashSlot));
  if (!grown) {
    return 0;
  }
  free(atlas->hash);
  atlas->hash = grown;
  atlas->hash_cap = wanted;
  atlas->hash_stamp = 1;
  return 1;
}

static void sort_entries_by_height_desc(const AtlasEntry *entries, int *order, int count) {
  for (int i = 0; i < count; i += 1) {
    order[i] = i;
  }
  if (count <= 32) {
    for (int i = 1; i < count; i += 1) {
      int idx = order[i];
      int h = entries[idx].h;
      int w = entries[idx].w;
      int j = i - 1;
      while (j >= 0 && (entries[order[j]].h < h || (entries[order[j]].h == h && entries[order[j]].w < w))) {
        order[j + 1] = order[j];
        j -= 1;
      }
      order[j + 1] = idx;
    }
    return;
  }

  for (int start = (count - 2) / 2; start >= 0; start -= 1) {
    int root = start;
    for (;;) {
      int left = root * 2 + 1;
      if (left >= count) {
        break;
      }
      int smallest = root;
      int sh = entries[order[smallest]].h;
      int sw = entries[order[smallest]].w;
      int lh = entries[order[left]].h;
      int lw = entries[order[left]].w;
      if (lh < sh || (lh == sh && lw < sw)) {
        smallest = left;
        sh = lh;
        sw = lw;
      }
      int right = left + 1;
      if (right < count) {
        int rh = entries[order[right]].h;
        int rw = entries[order[right]].w;
        if (rh < sh || (rh == sh && rw < sw)) {
          smallest = right;
        }
      }
      if (smallest == root) {
        break;
      }
      int tmp = order[root];
      order[root] = order[smallest];
      order[smallest] = tmp;
      root = smallest;
    }
  }

  for (int end = count - 1; end > 0; end -= 1) {
    int tmp = order[0];
    order[0] = order[end];
    order[end] = tmp;
    int root = 0;
    for (;;) {
      int left = root * 2 + 1;
      if (left >= end) {
        break;
      }
      int smallest = root;
      int sh = entries[order[smallest]].h;
      int sw = entries[order[smallest]].w;
      int lh = entries[order[left]].h;
      int lw = entries[order[left]].w;
      if (lh < sh || (lh == sh && lw < sw)) {
        smallest = left;
        sh = lh;
        sw = lw;
      }
      int right = left + 1;
      if (right < end) {
        int rh = entries[order[right]].h;
        int rw = entries[order[right]].w;
        if (rh < sh || (rh == sh && rw < sw)) {
          smallest = right;
        }
      }
      if (smallest == root) {
        break;
      }
      int swap = order[root];
      order[root] = order[smallest];
      order[smallest] = swap;
      root = smallest;
    }
  }
}

static int pack_shelves(
  SubtileAtlas *atlas,
  int entry_count,
  int page_w,
  int max_h,
  int padding,
  int max_pages,
  int *out_pages,
  int *out_max_used_h
) {
  int page = 0;
  int cur_x = 0;
  int cur_y = 0;
  int row_h = 0;
  int max_used_h = 0;

  if (!grow_ptr((void **)&atlas->page_used_h, &atlas->page_cap, max_pages, sizeof(int))) {
    return -1;
  }

  for (int k = 0; k < entry_count; k += 1) {
    AtlasEntry *entry = &atlas->entries[atlas->order[k]];
    int ew = entry->w;
    int eh = entry->h;
    if (ew > page_w || eh > max_h) {
      return 0;
    }

    if (cur_x > 0 && cur_x + ew > page_w) {
      cur_y += row_h + padding;
      cur_x = 0;
      row_h = 0;
    }

    if (cur_y + eh > max_h) {
      atlas->page_used_h[page] = cur_y + row_h;
      if (atlas->page_used_h[page] > max_used_h) {
        max_used_h = atlas->page_used_h[page];
      }
      page += 1;
      if (page >= max_pages) {
        return 0;
      }
      cur_x = 0;
      cur_y = 0;
      row_h = 0;
    }

    entry->atlas_x = cur_x;
    entry->atlas_y = cur_y;
    entry->page = page;
    cur_x += ew + padding;
    if (eh > row_h) {
      row_h = eh;
    }
  }

  atlas->page_used_h[page] = cur_y + row_h;
  if (atlas->page_used_h[page] > max_used_h) {
    max_used_h = atlas->page_used_h[page];
  }
  *out_pages = page + 1;
  *out_max_used_h = max_used_h;
  return 1;
}

static void fail_header(int32_t *out_header) {
  memset(out_header, 0, 12 * sizeof(int32_t));
  out_header[0] = -1;
}

SubtileAtlas *subtile_atlas_create(void) {
  return (SubtileAtlas *)calloc(1, sizeof(SubtileAtlas));
}

void subtile_atlas_destroy(SubtileAtlas *atlas) {
  if (!atlas) {
    return;
  }
  free(atlas->quads);
  free(atlas->entries);
  free(atlas->order);
  free(atlas->item_to_entry);
  free(atlas->hash);
  free(atlas->pixels);
  free(atlas->bands);
  free(atlas->page_used_h);
  free(atlas);
}

void subtile_atlas_reset(SubtileAtlas *atlas) {
  if (!atlas) {
    return;
  }
  atlas->has_prev = 0;
  atlas->prev_width = 0;
  atlas->prev_height = 0;
  atlas->prev_pages = 0;
}

int subtile_atlas_pack(
  SubtileAtlas *atlas,
  const ASS_Image *head,
  int max_size,
  int padding,
  int max_pages,
  int32_t *out_header
) {
  if (!atlas || !out_header || max_size <= 0 || padding < 0 || max_pages <= 0) {
    if (out_header) {
      fail_header(out_header);
    }
    return -1;
  }

  if (!head) {
    memset(out_header, 0, 12 * sizeof(int32_t));
    out_header[0] = 1;
    atlas->has_prev = 0;
    return 1;
  }

  int raw_count = 0;
  for (const ASS_Image *cur = head; cur; cur = cur->next) {
    if (is_drawable(cur)) {
      raw_count += 1;
    }
  }

  if (raw_count == 0) {
    memset(out_header, 0, 12 * sizeof(int32_t));
    out_header[0] = 1;
    atlas->has_prev = 0;
    return 1;
  }

  if (
    !grow_ptr((void **)&atlas->quads, &atlas->quad_cap, raw_count, sizeof(SubtileAtlasQuad)) ||
    !grow_ptr((void **)&atlas->entries, &atlas->entry_cap, raw_count, sizeof(AtlasEntry)) ||
    !grow_ptr((void **)&atlas->order, &atlas->order_cap, raw_count, sizeof(int)) ||
    !grow_ptr((void **)&atlas->item_to_entry, &atlas->item_map_cap, raw_count, sizeof(int)) ||
    !ensure_hash_capacity(atlas, raw_count)
  ) {
    fail_header(out_header);
    return -1;
  }

  const uint32_t stamp = atlas->hash_stamp;
  const uint32_t mask = (uint32_t)(atlas->hash_cap - 1);
  int item_count = 0;
  int entry_count = 0;
  int max_w = 0;
  int max_h = 0;
  uint64_t total_area = 0;
  const uint8_t *solid = NULL;

  for (const ASS_Image *cur = head; cur; cur = cur->next) {
    if (!is_drawable(cur)) {
      continue;
    }
    SubtileAtlasQuad *q = &atlas->quads[item_count];
    q->dst_x = cur->dst_x;
    q->dst_y = cur->dst_y;
    q->w = cur->w;
    q->h = cur->h;
    q->color = cur->color;

    if (cur->stride == 0) {
      solid = cur->bitmap;
      atlas->item_to_entry[item_count++] = -1;
      continue;
    }

    if (cur->w > max_size || cur->h > max_size) {
      fail_header(out_header);
      return -1;
    }

    uint32_t slot_idx = hash_bitmap_key(cur->bitmap, cur->w, cur->h, cur->stride) & mask;
    int entry_idx = -1;

    for (;;) {
      AtlasHashSlot *slot = &atlas->hash[slot_idx];
      if (slot->stamp != stamp) {
        entry_idx = entry_count++;
        AtlasEntry *e = &atlas->entries[entry_idx];
        e->bitmap = cur->bitmap;
        e->w = cur->w;
        e->h = cur->h;
        e->stride = cur->stride;
        e->atlas_x = 0;
        e->atlas_y = 0;
        e->page = 0;

        slot->bitmap = cur->bitmap;
        slot->w = cur->w;
        slot->h = cur->h;
        slot->stride = cur->stride;
        slot->entry_index = entry_idx;
        slot->stamp = stamp;

        if (cur->w > max_w) {
          max_w = cur->w;
        }
        if (cur->h > max_h) {
          max_h = cur->h;
        }
        total_area += (uint64_t)(cur->w + padding) * (uint64_t)(cur->h + padding);
        break;
      }
      if (
        slot->bitmap == cur->bitmap &&
        slot->w == cur->w &&
        slot->h == cur->h &&
        slot->stride == cur->stride
      ) {
        entry_idx = slot->entry_index;
        break;
      }
      slot_idx = (slot_idx + 1u) & mask;
    }

    atlas->item_to_entry[item_count++] = entry_idx;
  }

  if (entry_count == 0) {
    atlas->entries[entry_count++] = (AtlasEntry){ .bitmap = solid, .w = 1, .h = 1, .stride = 1 };
    max_w = 1;
    max_h = 1;
    total_area = 1;
  }

  sort_entries_by_height_desc(atlas->entries, atlas->order, entry_count);

  int est_side = (int)ceil(sqrt((double)total_area * 1.12));
  int page_w = align_up(est_side, SUBTILE_ATLAS_ALIGN);
  if (page_w < SUBTILE_ATLAS_MIN_DIM) {
    page_w = SUBTILE_ATLAS_MIN_DIM;
  }
  if (page_w < max_w) {
    page_w = align_up(max_w, SUBTILE_ATLAS_ALIGN);
  }
  if (page_w > max_size) {
    page_w = max_size;
  }

  int pages = 0;
  int max_used_h = 0;
  int packed_ok = 0;
  int orig_height_cap = max_size;

  for (;;) {
    int height_cap = page_w;
    if (height_cap < max_h) {
      height_cap = max_h;
    }
    if (height_cap > max_size) {
      height_cap = max_size;
    }
    int status = pack_shelves(atlas, entry_count, page_w, height_cap, padding, max_pages, &pages, &max_used_h);
    if (status < 0) {
      fail_header(out_header);
      return -1;
    }
    if (status == 1) {
      orig_height_cap = height_cap;
      packed_ok = 1;
      break;
    }
    if (page_w >= max_size) {
      break;
    }
    int next_w = page_w * 2;
    page_w = next_w > max_size ? max_size : next_w;
  }

  if (!packed_ok || pages <= 0) {
    fail_header(out_header);
    return -1;
  }

  int page_h = align_up(max_used_h, SUBTILE_ATLAS_ALIGN);
  if (page_h < SUBTILE_ATLAS_ALIGN) {
    page_h = SUBTILE_ATLAS_ALIGN;
  }
  if (page_h > max_size) {
    page_h = max_size;
  }

  // Keep previous page dimensions when they already fit closely to avoid GPU texture reallocs.
  if (
    atlas->has_prev &&
    atlas->prev_width >= page_w &&
    atlas->prev_height >= page_h &&
    atlas->prev_pages >= pages &&
    atlas->prev_width <= page_w * 2 &&
    atlas->prev_height <= page_h * 2 &&
    atlas->prev_pages <= max_pages
  ) {
    if (page_w < atlas->prev_width) {
      int orig_w = page_w;
      if (pack_shelves(atlas, entry_count, atlas->prev_width, atlas->prev_height, padding, max_pages, &pages, &max_used_h) == 1) {
        page_w = atlas->prev_width;
        page_h = atlas->prev_height;
      } else {
        pack_shelves(atlas, entry_count, orig_w, orig_height_cap, padding, max_pages, &pages, &max_used_h);
      }
    } else if (page_h < atlas->prev_height) {
      page_h = atlas->prev_height;
    }
  }

  size_t page_bytes = (size_t)page_w * (size_t)page_h;
  size_t total_bytes = page_bytes * (size_t)pages;
  atlas->oversized_frames = total_bytes < atlas->pixel_cap / 4 ? atlas->oversized_frames + 1 : 0;
  if (total_bytes > atlas->pixel_cap || atlas->oversized_frames >= SUBTILE_ATLAS_SHRINK_FRAMES) {
    free(atlas->pixels);
    atlas->pixels = (uint8_t *)malloc(total_bytes);
    atlas->pixel_cap = atlas->pixels ? total_bytes : 0;
    atlas->oversized_frames = 0;
    atlas->has_prev = 0;
    if (!atlas->pixels) {
      fail_header(out_header);
      return -1;
    }
  }

  if (!grow_ptr((void **)&atlas->bands, &atlas->band_cap, pages, sizeof(SubtileAtlasBand))) {
    fail_header(out_header);
    return -1;
  }

  for (int i = 0; i < entry_count; i += 1) {
    const AtlasEntry *e = &atlas->entries[i];
    uint8_t *dst_base = atlas->pixels + (size_t)e->page * page_bytes + (size_t)e->atlas_y * (size_t)page_w + (size_t)e->atlas_x;
    const uint8_t *src = e->bitmap;
    size_t row_w = (size_t)e->w;
    if (e->stride == e->w && row_w == (size_t)page_w && e->atlas_x == 0) {
      memcpy(dst_base, src, row_w * (size_t)e->h);
    } else {
      for (int row = 0; row < e->h; row += 1) {
        memcpy(dst_base + (size_t)row * (size_t)page_w, src + (size_t)row * (size_t)e->stride, row_w);
      }
    }
  }

  int dirty_count = 0;
  for (int p = 0; p < pages; p += 1) {
    int band_h = atlas->page_used_h[p];
    if (band_h > page_h) {
      band_h = page_h;
    }
    if (band_h > 0) {
      atlas->bands[dirty_count].page = p;
      atlas->bands[dirty_count].y = 0;
      atlas->bands[dirty_count].h = band_h;
      dirty_count += 1;
    }
  }

  for (int i = 0; i < item_count; i += 1) {
    SubtileAtlasQuad *q = &atlas->quads[i];
    if (atlas->item_to_entry[i] < 0) {
      q->atlas_x = -1;
      q->atlas_y = -1;
      q->page = -1;
      continue;
    }
    const AtlasEntry *e = &atlas->entries[atlas->item_to_entry[i]];
    q->atlas_x = e->atlas_x;
    q->atlas_y = e->atlas_y;
    q->page = e->page;
  }

  atlas->prev_width = page_w;
  atlas->prev_height = page_h;
  atlas->prev_pages = pages;
  atlas->has_prev = 1;

  out_header[0] = 1;
  out_header[1] = item_count;
  out_header[2] = (int32_t)(uint32_t)(uintptr_t)atlas->quads;
  out_header[3] = (int32_t)(uint32_t)(uintptr_t)atlas->pixels;
  out_header[4] = page_w;
  out_header[5] = page_h;
  out_header[6] = pages;
  out_header[7] = 1;
  out_header[8] = 1;
  out_header[9] = dirty_count;
  out_header[10] = dirty_count > 0 ? (int32_t)(uint32_t)(uintptr_t)atlas->bands : 0;
  out_header[11] = 0;
  return 1;
}
