#ifndef SUBTILE_ATLAS_H
#define SUBTILE_ATLAS_H

#include <ass/ass.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct SubtileAtlasQuad {
  int32_t dst_x;
  int32_t dst_y;
  int32_t w;
  int32_t h;
  int32_t atlas_x;
  int32_t atlas_y;
  int32_t page;
  uint32_t color;
} SubtileAtlasQuad;

typedef struct SubtileAtlasBand {
  int32_t page;
  int32_t y;
  int32_t h;
} SubtileAtlasBand;

typedef struct SubtileAtlas SubtileAtlas;

SubtileAtlas *subtile_atlas_create(void);
void subtile_atlas_destroy(SubtileAtlas *atlas);
void subtile_atlas_reset(SubtileAtlas *atlas);
int subtile_atlas_pack(
  SubtileAtlas *atlas,
  const ASS_Image *head,
  int max_size,
  int padding,
  int max_pages,
  int32_t *out_header
);

#ifdef __cplusplus
}
#endif

#endif
