import type { AssImageLayout } from "./layouts";
import type { WasmHeap } from "./memory";

export interface AssImageSnapshot {
  readonly pointer: number;
  readonly w: number;
  readonly h: number;
  /** Bytes per row. 0 means a solid image: every pixel is 255 and `bitmap` points to a single byte. */
  readonly stride: number;
  readonly bitmap: number;
  readonly color: number;
  readonly dstX: number;
  readonly dstY: number;
  readonly next: number;
  readonly type: number;
}

export type AssImageVisitor = (
  pointer: number,
  w: number,
  h: number,
  stride: number,
  bitmap: number,
  color: number,
  dstX: number,
  dstY: number,
  type: number,
) => void;

export function readAssImage(heap: WasmHeap, layout: AssImageLayout, pointer: number): AssImageSnapshot {
  heap.assertRange(pointer, layout.structSize);

  if (layout.pointerSize !== 4) {
    throw new Error(`unsupported wasm pointer size ${String(layout.pointerSize)}`);
  }

  const view = heap.dataView;

  return {
    pointer,
    w: view.getInt32(pointer + layout.w, true),
    h: view.getInt32(pointer + layout.h, true),
    stride: view.getInt32(pointer + layout.stride, true),
    bitmap: view.getUint32(pointer + layout.bitmap, true),
    color: view.getUint32(pointer + layout.color, true),
    dstX: view.getInt32(pointer + layout.dstX, true),
    dstY: view.getInt32(pointer + layout.dstY, true),
    next: view.getUint32(pointer + layout.next, true),
    type: view.getInt32(pointer + layout.type, true),
  };
}

export function forEachAssImage(
  heap: WasmHeap,
  layout: AssImageLayout,
  head: number,
  maxImages: number,
  visitor: AssImageVisitor,
): number {
  if (head === 0) {
    return 0;
  }

  if (!Number.isSafeInteger(maxImages) || maxImages < 0) {
    throw new Error(`invalid image walk limit ${String(maxImages)}`);
  }

  if (layout.pointerSize !== 4) {
    throw new Error(`unsupported wasm pointer size ${String(layout.pointerSize)}`);
  }

  const aligned =
    (layout.w & 3) === 0 &&
    (layout.h & 3) === 0 &&
    (layout.stride & 3) === 0 &&
    (layout.bitmap & 3) === 0 &&
    (layout.color & 3) === 0 &&
    (layout.dstX & 3) === 0 &&
    (layout.dstY & 3) === 0 &&
    (layout.next & 3) === 0 &&
    (layout.type & 3) === 0;

  let count = 0;
  let pointer = head >>> 0;

  if (aligned) {
    const i32 = heap.i32;
    const u32 = heap.u32;
    const byteLength = i32.byteLength;
    const wWord = layout.w >>> 2;
    const hWord = layout.h >>> 2;
    const strideWord = layout.stride >>> 2;
    const bitmapWord = layout.bitmap >>> 2;
    const colorWord = layout.color >>> 2;
    const dstXWord = layout.dstX >>> 2;
    const dstYWord = layout.dstY >>> 2;
    const nextWord = layout.next >>> 2;
    const typeWord = layout.type >>> 2;

    while (pointer !== 0) {
      if (count >= maxImages) {
        throw new Error(`ASS_Image list exceeded expected count ${String(maxImages)}`);
      }

      if ((pointer & 3) !== 0 || pointer + layout.structSize > byteLength) {
        heap.assertRange(pointer, layout.structSize);
        break;
      }

      const base = pointer >>> 2;
      const w = i32[base + wWord] ?? 0;
      const h = i32[base + hWord] ?? 0;
      const stride = i32[base + strideWord] ?? 0;
      const bitmap = u32[base + bitmapWord] ?? 0;
      const color = u32[base + colorWord] ?? 0;
      const dstX = i32[base + dstXWord] ?? 0;
      const dstY = i32[base + dstYWord] ?? 0;
      const next = u32[base + nextWord] ?? 0;
      const type = i32[base + typeWord] ?? 0;

      visitor(pointer, w, h, stride, bitmap, color, dstX, dstY, type);
      pointer = next;
      count += 1;
    }

    return count;
  }

  const view = heap.dataView;
  const byteLength = view.byteLength;

  while (pointer !== 0) {
    if (count >= maxImages) {
      throw new Error(`ASS_Image list exceeded expected count ${String(maxImages)}`);
    }

    if (pointer + layout.structSize > byteLength) {
      heap.assertRange(pointer, layout.structSize);
    }

    const w = view.getInt32(pointer + layout.w, true);
    const h = view.getInt32(pointer + layout.h, true);
    const stride = view.getInt32(pointer + layout.stride, true);
    const bitmap = view.getUint32(pointer + layout.bitmap, true);
    const color = view.getUint32(pointer + layout.color, true);
    const dstX = view.getInt32(pointer + layout.dstX, true);
    const dstY = view.getInt32(pointer + layout.dstY, true);
    const next = view.getUint32(pointer + layout.next, true);
    const type = view.getInt32(pointer + layout.type, true);

    visitor(pointer, w, h, stride, bitmap, color, dstX, dstY, type);
    pointer = next;
    count += 1;
  }

  return count;
}
