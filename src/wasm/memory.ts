import type { SubtileWasmModule } from "./exports";
import { SubtileMemoryError } from "./errors";

export type BinarySource = ArrayBufferLike | ArrayBufferView;

export interface WasmAllocation {
  readonly ptr: number;
  readonly size: number;
}

export class WasmHeap {
  readonly #module: SubtileWasmModule;
  readonly #allocations = new Set<number>();
  readonly #encoder = new TextEncoder();

  constructor(module: SubtileWasmModule) {
    this.#module = module;
  }

  get buffer(): ArrayBufferLike {
    const memory = this.#module.wasmMemory;

    if (memory) {
      return memory.buffer;
    }

    const heap = this.#module.HEAPU8;

    if (!heap) {
      throw new SubtileMemoryError("wasm module does not expose HEAPU8 or wasmMemory");
    }

    return heap.buffer;
  }

  get u8(): Uint8Array {
    const heap = this.#module.HEAPU8;

    if (heap?.buffer === this.buffer) {
      return heap;
    }

    return new Uint8Array(this.buffer);
  }

  freshU8(): Uint8Array {
    return new Uint8Array(this.buffer);
  }

  get dataView(): DataView {
    return new DataView(this.buffer);
  }

  malloc(size: number): WasmAllocation {
    if (!Number.isSafeInteger(size) || size <= 0) {
      throw new SubtileMemoryError(`invalid wasm allocation size ${String(size)}`);
    }

    const ptr = this.#module._subtile_alloc(size);

    if (!Number.isSafeInteger(ptr) || ptr <= 0) {
      throw new SubtileMemoryError(`wasm allocation failed for ${String(size)} bytes`);
    }

    this.assertRange(ptr, size);
    this.#allocations.add(ptr);
    return { ptr, size };
  }

  free(allocation: WasmAllocation | number): void {
    const ptr = typeof allocation === "number" ? allocation : allocation.ptr;

    if (!this.#allocations.delete(ptr)) {
      throw new SubtileMemoryError(`attempted to free unknown wasm pointer ${String(ptr)}`);
    }

    this.#module._subtile_free(ptr);
  }

  writeBytes(source: BinarySource): WasmAllocation {
    const bytes = toUint8Array(source);
    const allocation = this.malloc(bytes.byteLength);
    this.u8.set(bytes, allocation.ptr);
    return allocation;
  }

  writeUtf8(value: string): WasmAllocation {
    return this.writeBytes(this.#encoder.encode(value));
  }

  withBytes<T>(source: BinarySource, callback: (allocation: WasmAllocation) => T): T {
    const allocation = this.writeBytes(source);

    try {
      return callback(allocation);
    } finally {
      this.free(allocation);
    }
  }

  withUtf8<T>(value: string, callback: (allocation: WasmAllocation) => T): T {
    const allocation = this.writeUtf8(value);

    try {
      return callback(allocation);
    } finally {
      this.free(allocation);
    }
  }

  readCString(ptr: number, maxBytes = 1 << 20): string {
    this.assertPointer(ptr);
    const heap = this.u8;
    const decoder = new TextDecoder();
    let end = ptr;
    const limit = Math.min(heap.byteLength, ptr + maxBytes);

    while (end < limit && heap[end] !== 0) {
      end += 1;
    }

    if (end === limit) {
      throw new SubtileMemoryError(`unterminated c string at ${String(ptr)}`);
    }

    return decoder.decode(heap.subarray(ptr, end));
  }

  assertPointer(ptr: number): void {
    if (!Number.isSafeInteger(ptr) || ptr <= 0 || ptr >= this.u8.byteLength) {
      throw new SubtileMemoryError(`wasm pointer ${String(ptr)} is out of range`);
    }
  }

  assertRange(ptr: number, byteLength: number): void {
    if (!Number.isSafeInteger(ptr) || !Number.isSafeInteger(byteLength) || ptr <= 0 || byteLength < 0) {
      throw new SubtileMemoryError(`invalid wasm range ${String(ptr)}:${String(byteLength)}`);
    }

    if (ptr + byteLength > this.u8.byteLength) {
      throw new SubtileMemoryError(
        `wasm range ${String(ptr)}:${String(byteLength)} exceeds heap size ${String(this.u8.byteLength)}`,
      );
    }
  }

  hasLiveAllocations(): boolean {
    return this.#allocations.size > 0;
  }
}

export function toUint8Array(source: BinarySource): Uint8Array {
  if (source instanceof Uint8Array) {
    return source;
  }

  if (ArrayBuffer.isView(source)) {
    return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  }

  return new Uint8Array(source);
}
