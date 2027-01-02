import { describe, expect, it, vi } from "vitest";
import { Canvas2DAssRenderer, forEachAssImage, videoColorSpaceFromMatrix, WasmHeap } from "../src";
import type { AssImageLayout, SubtileWasmModule } from "../src";

const imageLayout: AssImageLayout = {
  structSize: 32,
  pointerSize: 4,
  w: 0,
  h: 4,
  stride: 8,
  bitmap: 12,
  color: 16,
  dstX: 20,
  dstY: 24,
  next: 28,
  type: -1,
};

function makeFakeModule(buffer: ArrayBufferLike): SubtileWasmModule {
  return {
    wasmMemory: { buffer } as WebAssembly.Memory,
    _subtile_alloc: () => 0,
    _subtile_free: () => undefined,
  } as unknown as SubtileWasmModule;
}

describe("WasmHeap cached views and SAB-safe readCString", () => {
  it("refreshes cached typed-array views when the backing buffer changes", () => {
    const first = new ArrayBuffer(64);
    const second = new ArrayBuffer(128);
    new Uint8Array(first)[4] = 11;
    new Uint8Array(second)[4] = 99;
    let active: ArrayBufferLike = first;
    const heap = new WasmHeap({
      get wasmMemory() {
        return { buffer: active } as WebAssembly.Memory;
      },
    } as unknown as SubtileWasmModule);

    expect(heap.u8[4]).toBe(11);
    const prevI32 = heap.i32;
    active = second;
    expect(heap.u8[4]).toBe(99);
    expect(heap.i32).not.toBe(prevI32);
    expect(heap.u32[1]).toBe(99);
  });

  it("decodes C strings backed by SharedArrayBuffer without throwing", () => {
    const sab = new SharedArrayBuffer(32);
    const bytes = new Uint8Array(sab);
    bytes.set(new TextEncoder().encode("Noto Sans\0"), 4);
    const heap = new WasmHeap(makeFakeModule(sab));
    expect(heap.readCString(4)).toBe("Noto Sans");
  });
});

describe("forEachAssImage zero-alloc fast path", () => {
  it("walks aligned and unaligned ASS_Image nodes identically", () => {
    const buf = new ArrayBuffer(128);
    const dv = new DataView(buf);
    const writeNode = (offset: number, w: number, h: number, stride: number, bitmap: number, color: number, dx: number, dy: number, next: number) => {
      dv.setInt32(offset + 0, w, true);
      dv.setInt32(offset + 4, h, true);
      dv.setInt32(offset + 8, stride, true);
      dv.setUint32(offset + 12, bitmap, true);
      dv.setUint32(offset + 16, color, true);
      dv.setInt32(offset + 20, dx, true);
      dv.setInt32(offset + 24, dy, true);
      dv.setUint32(offset + 28, next, true);
    };

    writeNode(16, 10, 5, 16, 96, 0xff000080, 12, 24, 50);
    writeNode(50, 4, 3, 4, 96, 0x00ff0000, 30, 40, 0);

    const heap = new WasmHeap(makeFakeModule(buf));
    const seen: number[][] = [];
    forEachAssImage(heap, imageLayout, 16, 2, (ptr, w, h, stride, bitmap, color, dx, dy) => {
      seen.push([ptr, w, h, stride, bitmap, color, dx, dy]);
    });

    expect(seen).toEqual([
      [16, 10, 5, 16, 96, 0xff000080, 12, 24],
      [50, 4, 3, 4, 96, 0x00ff0000, 30, 40],
    ]);
  });
});

describe("Canvas2DAssRenderer", () => {
  it("composites dirty rects and clears stale regions on empty frames", () => {
    const putImageData = vi.fn();
    const clearRect = vi.fn();
    const backing = new Uint8ClampedArray(16 * 16 * 4);
    const fakeCtx = {
      createImageData: (w: number, h: number) => ({ width: w, height: h, data: backing }),
      putImageData,
      clearRect,
    };
    const getContext = vi.fn((id: string) => (id === "2d" ? fakeCtx : null));
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext,
    } as unknown as HTMLCanvasElement;

    const buf = new ArrayBuffer(128);
    const dv = new DataView(buf);
    dv.setInt32(16, 2, true);
    dv.setInt32(20, 2, true);
    dv.setInt32(24, 3, true);
    dv.setUint32(28, 64, true);
    dv.setUint32(32, 0xff000000, true);
    dv.setInt32(36, 4, true);
    dv.setInt32(40, 5, true);
    dv.setUint32(44, 0, true);
    new Uint8Array(buf).set([255, 128, 99, 255, 255], 64);

    const heap = new WasmHeap(makeFakeModule(buf));
    const renderer = new Canvas2DAssRenderer({ canvas: fakeCanvas, width: 16, height: 16 });
    expect(getContext).toHaveBeenCalledWith("2d", expect.objectContaining({ desynchronized: false }));
    renderer.render(heap, imageLayout, 16, 1);

    expect(putImageData).toHaveBeenCalledTimes(1);
    expect(putImageData).toHaveBeenCalledWith(expect.anything(), 0, 0, 4, 5, 2, 2);
    const px = (5 * 16 + 4) * 4;
    expect(backing[px]).toBe(255);
    expect(backing[px + 1]).toBe(0);
    expect(backing[px + 2]).toBe(0);
    expect(backing[px + 3]).toBe(255);
    const px2 = (5 * 16 + 5) * 4;
    expect(backing[px2]).toBe(255);
    expect(backing[px2 + 3]).toBe(128);

    renderer.render(heap, imageLayout, 0, 0);
    expect(clearRect).toHaveBeenCalledWith(4, 5, 2, 2);
  });

  it("fills the visible part of a solid image from one mask byte", () => {
    const backing = new Uint8ClampedArray(8 * 8 * 4);
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: () => ({
        createImageData: (w: number, h: number) => ({ width: w, height: h, data: backing }),
        putImageData: () => undefined,
        clearRect: () => undefined,
      }),
    } as unknown as HTMLCanvasElement;

    const buf = new ArrayBuffer(64);
    new Int32Array(buf).set([100_000, 80_000, 0, 48, 0x00ff0000, -10, 2, 0], 4);
    new Uint8Array(buf)[48] = 255;

    const renderer = new Canvas2DAssRenderer({ canvas: fakeCanvas, width: 8, height: 8 });
    renderer.render(new WasmHeap(makeFakeModule(buf)), imageLayout, 16, 1);

    const pixels = new Uint32Array(backing.buffer);
    expect(pixels.slice(0, 16).every((pixel) => pixel === 0)).toBe(true);
    expect(pixels.slice(16).every((pixel) => pixel === 0xff00ff00)).toBe(true);
  });
});

describe("videoColorSpaceFromMatrix", () => {
  it("recognizes bt2020-ncl alongside bt709, bt601, and rgb", () => {
    expect(videoColorSpaceFromMatrix("bt2020-ncl")).toBe("BT2020");
    expect(videoColorSpaceFromMatrix("bt709")).toBe("BT709");
    expect(videoColorSpaceFromMatrix("smpte170m")).toBe("BT601");
    expect(videoColorSpaceFromMatrix("rgb")).toBe("RGB");
    expect(videoColorSpaceFromMatrix("unknown")).toBeNull();
  });
});
