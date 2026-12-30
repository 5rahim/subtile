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
  readonly #decoder = new TextDecoder();
  #cachedBuffer: ArrayBufferLike | undefined;
  #cachedU8: Uint8Array | undefined;
  #cachedI32: Int32Array | undefined;
  #cachedU32: Uint32Array | undefined;
  #cachedF32: Float32Array | undefined;
  #cachedDataView: DataView | undefined;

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

  #syncViews(): ArrayBufferLike {
    const buf = this.buffer;

    if (buf !== this.#cachedBuffer) {
      this.#cachedBuffer = buf;
      const moduleHeap = this.#module.HEAPU8;
      this.#cachedU8 = moduleHeap?.buffer === buf ? moduleHeap : new Uint8Array(buf);
      this.#cachedI32 = undefined;
      this.#cachedU32 = undefined;
      this.#cachedF32 = undefined;
      this.#cachedDataView = undefined;
    }

    return buf;
  }

  get u8(): Uint8Array {
    const buf = this.#syncViews();
    if (!this.#cachedU8) {
      this.#cachedU8 = new Uint8Array(buf);
    }
    return this.#cachedU8;
  }

  get i32(): Int32Array {
    const buf = this.#syncViews();
    this.#cachedI32 ??= new Int32Array(buf);
    return this.#cachedI32;
  }

  get u32(): Uint32Array {
    const buf = this.#syncViews();
    this.#cachedU32 ??= new Uint32Array(buf);
    return this.#cachedU32;
  }

  get f32(): Float32Array {
    const buf = this.#syncViews();
    this.#cachedF32 ??= new Float32Array(buf);
    return this.#cachedF32;
  }

  freshU8(): Uint8Array {
    const buf = this.buffer;
    this.#cachedBuffer = buf;
    const view = new Uint8Array(buf);
    this.#cachedU8 = view;
    this.#cachedI32 = undefined;
    this.#cachedU32 = undefined;
    this.#cachedF32 = undefined;
    this.#cachedDataView = undefined;
    return view;
  }

  get dataView(): DataView {
    const buf = this.#syncViews();
    this.#cachedDataView ??= new DataView(buf);
    return this.#cachedDataView;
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
    const bytes = this.#encoder.encode(value);

    if (bytes.byteLength > 0) {
      return this.writeBytes(bytes);
    }

    // empty names, effects and texts are normal in ASS, and the native side needs a real pointer
    const { ptr } = this.malloc(1);
    return { ptr, size: 0 };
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
    let end = ptr;
    const limit = Math.min(heap.byteLength, ptr + maxBytes);

    while (end < limit && heap[end] !== 0) {
      end += 1;
    }

    if (end === limit) {
      throw new SubtileMemoryError(`unterminated c string at ${String(ptr)}`);
    }

    const slice = heap.subarray(ptr, end);
    const isShared = typeof SharedArrayBuffer === "function" && slice.buffer instanceof SharedArrayBuffer;
    return this.#decoder.decode(isShared ? slice.slice() : slice);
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
