#include <emscripten/emmalloc.h>
#include <errno.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#ifdef __EMSCRIPTEN_PTHREADS__
#include <pthread.h>
#endif

#define SMALL_LIMIT 1024
#define GRANULE 16
#define CLASS_COUNT 21
#define SPAN_SHIFT 16
#define SPAN_SIZE (1u << SPAN_SHIFT)
#define SPANS_PER_CHUNK 8

typedef struct Block {
  struct Block *next;
  struct Block *next_batch;
  uint32_t count;
} Block;

typedef struct {
  Block *blocks;
  Block *full;
  uint32_t count;
} Cache;

typedef struct {
  Block *batches;
  uint8_t *fresh;
  uint8_t *fresh_end;
  int lock;
} Central;

static const uint16_t class_sizes[CLASS_COUNT] = {
    0, 16, 32, 48, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 448, 512, 640, 768, 896, 1024,
};
static const uint8_t batch_sizes[CLASS_COUNT] = {
    0, 64, 64, 64, 64, 64, 64, 64, 64, 51, 42, 36, 32, 25, 21, 18, 16, 12, 10, 9, 8,
};
static const uint8_t size_classes[SMALL_LIMIT / GRANULE + 1] = {
    1, 1, 2, 3, 4, 5, 6, 7, 8, [9 ... 10] = 9, [11 ... 12] = 10, [13 ... 14] = 11, [15 ... 16] = 12,
    [17 ... 20] = 13, [21 ... 24] = 14, [25 ... 28] = 15, [29 ... 32] = 16,
    [33 ... 40] = 17, [41 ... 48] = 18, [49 ... 56] = 19, [57 ... 64] = 20,
};
static uint8_t span_classes[1u << (32 - SPAN_SHIFT)];
static Central centrals[CLASS_COUNT];
static uint8_t *chunk;
static uint8_t *chunk_end;
static int chunk_lock;
static _Thread_local Cache caches[CLASS_COUNT];

#ifdef __EMSCRIPTEN_PTHREADS__
static pthread_key_t exit_key;
static _Thread_local bool exit_registered;

static void acquire(int *lock) {
  while (__atomic_exchange_n(lock, 1, __ATOMIC_ACQUIRE)) {
    while (__atomic_load_n(lock, __ATOMIC_RELAXED)) {
    }
  }
}

static void release(int *lock) { __atomic_store_n(lock, 0, __ATOMIC_RELEASE); }
#else
static void acquire(int *lock) { (void)lock; }
static void release(int *lock) { (void)lock; }
#endif

static void give_batch(uint32_t index, Block *batch, uint32_t count) {
  Central *central = &centrals[index];
  batch->count = count;
  acquire(&central->lock);
  batch->next_batch = central->batches;
  central->batches = batch;
  release(&central->lock);
}

#ifdef __EMSCRIPTEN_PTHREADS__
static void flush_thread(void *unused) {
  (void)unused;
  exit_registered = false;
  for (uint32_t i = 1; i < CLASS_COUNT; i++) {
    Cache *cache = &caches[i];
    if (cache->full) give_batch(i, cache->full, batch_sizes[i]);
    if (cache->blocks) give_batch(i, cache->blocks, cache->count);
    *cache = (Cache){0};
  }
}

__attribute__((constructor(100))) static void create_exit_key(void) {
  pthread_key_create(&exit_key, flush_thread);
}
#endif

static uint8_t *take_span(uint32_t index) {
  acquire(&chunk_lock);
  if (chunk == chunk_end) {
    uint32_t spans = SPANS_PER_CHUNK;
    while (!(chunk = emmalloc_memalign(SPAN_SIZE, spans * SPAN_SIZE)) && spans > 1) spans /= 2;
    chunk_end = chunk ? chunk + spans * SPAN_SIZE : NULL;
  }
  uint8_t *span = chunk;
  if (span) {
    chunk += SPAN_SIZE;
    span_classes[(uintptr_t)span >> SPAN_SHIFT] = (uint8_t)index;
  }
  release(&chunk_lock);
  return span;
}

static Block *take_batch(uint32_t index, uint32_t *count) {
  Central *central = &centrals[index];
  const uint32_t size = class_sizes[index];
  acquire(&central->lock);
  Block *batch = central->batches;
  if (batch) {
    central->batches = batch->next_batch;
    *count = batch->count;
  } else {
    if (central->fresh_end - central->fresh < (ptrdiff_t)size) {
      central->fresh = take_span(index);
      central->fresh_end = central->fresh ? central->fresh + SPAN_SIZE : NULL;
    }
    uint32_t wanted = batch_sizes[index];
    uint32_t made = 0;
    while (made < wanted && central->fresh_end - central->fresh >= (ptrdiff_t)size) {
      Block *block = (Block *)central->fresh;
      central->fresh += size;
      block->next = batch;
      batch = block;
      made++;
    }
    *count = made;
  }
  release(&central->lock);
  return batch;
}

static __attribute__((noinline)) bool refill(Cache *cache, uint32_t index) {
  if (cache->full) {
    cache->blocks = cache->full;
    cache->full = NULL;
    cache->count = batch_sizes[index];
    return true;
  }
#ifdef __EMSCRIPTEN_PTHREADS__
  if (!exit_registered) {
    exit_registered = true;
    pthread_setspecific(exit_key, caches);
  }
#endif
  cache->blocks = take_batch(index, &cache->count);
  return cache->blocks;
}

static __attribute__((noinline)) void spill(Cache *cache, uint32_t index) {
  if (cache->full) give_batch(index, cache->full, batch_sizes[index]);
  cache->full = cache->blocks;
  cache->blocks = NULL;
  cache->count = 0;
}

static uint32_t class_of(const void *pointer) { return span_classes[(uintptr_t)pointer >> SPAN_SHIFT]; }

void *malloc(size_t size) {
  if (size > SMALL_LIMIT) return emmalloc_malloc(size);
  const uint32_t index = size_classes[(size + GRANULE - 1) / GRANULE];
  Cache *cache = &caches[index];
  if (!cache->blocks && !refill(cache, index)) {
    errno = ENOMEM;
    return NULL;
  }
  Block *block = cache->blocks;
  cache->blocks = block->next;
  cache->count--;
  return block;
}

void free(void *pointer) {
  const uint32_t index = class_of(pointer);
  if (!index) {
    emmalloc_free(pointer);
    return;
  }
  Cache *cache = &caches[index];
  Block *block = pointer;
  block->next = cache->blocks;
  cache->blocks = block;
  if (++cache->count >= batch_sizes[index]) spill(cache, index);
}

void *calloc(size_t count, size_t size) {
  size_t bytes;
  if (__builtin_mul_overflow(count, size, &bytes)) {
    errno = ENOMEM;
    return NULL;
  }
  void *pointer = malloc(bytes);
  if (pointer) memset(pointer, 0, bytes);
  return pointer;
}

void *realloc(void *pointer, size_t size) {
  if (!pointer) return malloc(size);
  if (!size) {
    free(pointer);
    return NULL;
  }
  const uint32_t index = class_of(pointer);
  if (!index && size > SMALL_LIMIT) return emmalloc_realloc(pointer, size);
  const size_t old_size = index ? class_sizes[index] : emmalloc_usable_size(pointer);
  if (index && size <= old_size) return pointer;
  void *moved = malloc(size);
  if (!moved) return NULL;
  memcpy(moved, pointer, size < old_size ? size : old_size);
  free(pointer);
  return moved;
}

void *memalign(size_t alignment, size_t size) {
  return alignment <= GRANULE ? malloc(size) : emmalloc_memalign(alignment, size);
}

void *aligned_alloc(size_t alignment, size_t size) { return memalign(alignment, size); }

int posix_memalign(void **result, size_t alignment, size_t size) {
  if (alignment < sizeof(void *) || (alignment & (alignment - 1))) return EINVAL;
  *result = memalign(alignment, size);
  return *result ? 0 : ENOMEM;
}

size_t malloc_usable_size(void *pointer) {
  const uint32_t index = class_of(pointer);
  return index ? class_sizes[index] : emmalloc_usable_size(pointer);
}
