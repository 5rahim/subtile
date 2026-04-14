import type { AssImageLayout } from "./layouts";
import type { WasmHeap } from "./memory";

export interface AssImageSnapshot {
  readonly pointer: number;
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

  let count = 0;
  let pointer = head;

  while (pointer !== 0) {
    if (count >= maxImages) {
      throw new Error(`ASS_Image list exceeded expected count ${String(maxImages)}`);
    }

    const image = readAssImage(heap, layout, pointer);
    visitor(image.pointer, image.w, image.h, image.stride, image.bitmap, image.color, image.dstX, image.dstY, image.type);
    pointer = image.next;
    count += 1;
  }

  return count;
}
