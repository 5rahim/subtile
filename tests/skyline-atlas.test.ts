import { describe, expect, it } from "vitest";
import {
  align16,
  computeAtlasSourceKey,
  computeTargetAtlasSize,
  packAtlasPosition,
  shouldUsePackedAtlas,
  SkylineAtlas,
  unpackAtlasLayer,
  unpackAtlasX,
  unpackAtlasY,
  WasmHeap,
} from "../src";
import type { AssImageLayout, SubtileWasmModule } from "../src";

describe("skyline atlas helpers", () => {
  it("aligns widths up to 16-pixel multiples", () => {
    expect(align16(1)).toBe(16);
    expect(align16(16)).toBe(16);
    expect(align16(17)).toBe(32);
  });

  it("round-trips packed atlas coordinates across layers", () => {
    const packed = packAtlasPosition(1023, 517, 11);
    expect(unpackAtlasX(packed)).toBe(1023);
    expect(unpackAtlasY(packed)).toBe(517);
    expect(unpackAtlasLayer(packed)).toBe(11);
  });

  it("keeps source keys within safe integer range for large wasm heap offsets", () => {
    const a = computeAtlasSourceKey(16 * 1024 * 1024, 42, 18, 48);
    const b = computeAtlasSourceKey(16 * 1024 * 1024 + 64, 42, 18, 48);
    expect(Number.isSafeInteger(a)).toBe(true);
    expect(Number.isSafeInteger(b)).toBe(true);
    expect(a).not.toBe(b);
  });

  it("computes bounded atlas dimensions", () => {
    expect(computeTargetAtlasSize(10, 10, 100, 4096)).toBe(128);
    expect(computeTargetAtlasSize(300, 120, 4 * 512 * 512, 4096)).toBe(512);
    expect(computeTargetAtlasSize(2048, 512, 10_000_000, 1024)).toBe(1024);
  });
});

describe("SkylineAtlas", () => {
  it("packs rectangles without overlap and reuses cached keys", () => {
    const atlas = new SkylineAtlas();
    atlas.begin(64, 64, 1, true);

    expect(atlas.pack(20, 20, 101)).toBe(true);
    expect(atlas.resultWasCached).toBe(false);
    expect(atlas.resultX).toBe(0);
    expect(atlas.resultY).toBe(0);
    expect(atlas.resultLayer).toBe(0);

    expect(atlas.pack(20, 20, 101)).toBe(true);
    expect(atlas.resultWasCached).toBe(true);
    expect(atlas.resultX).toBe(0);
    expect(atlas.resultY).toBe(0);

    expect(atlas.pack(30, 20, 102)).toBe(true);
    expect(atlas.resultWasCached).toBe(false);
    expect(atlas.resultX).toBe(21);
    expect(atlas.resultY).toBe(0);
    expect(atlas.resultLayer).toBe(0);
  });

  it("spills into a second page when the first page is full", () => {
    const atlas = new SkylineAtlas();
    atlas.begin(64, 64, 1, true);

    expect(atlas.pack(40, 40, 1)).toBe(true);
    expect(atlas.resultLayer).toBe(0);

    expect(atlas.pack(40, 40, 2)).toBe(true);
    expect(atlas.resultLayer).toBe(1);
    expect(atlas.pageCount).toBe(2);
  });

  it("invalidates prior-page cache entries when anyPage is false", () => {
    const atlas = new SkylineAtlas();
    atlas.begin(64, 64, 1, false);

    expect(atlas.pack(40, 40, 1)).toBe(true);
    expect(atlas.resultLayer).toBe(0);

    expect(atlas.pack(40, 40, 2)).toBe(true);
    expect(atlas.resultLayer).toBe(1);

    expect(atlas.pack(40, 40, 1)).toBe(true);
    expect(atlas.resultWasCached).toBe(false);
    expect(atlas.resultLayer).toBe(2);
  });

  it("rejects rectangles larger than the page", () => {
    const atlas = new SkylineAtlas();
    atlas.begin(32, 32, 1, true);
    expect(atlas.pack(40, 16, 1)).toBe(false);
  });
});

describe("shouldUsePackedAtlas", () => {
  const layout: AssImageLayout = {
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

  function makeHeap(items: readonly (readonly [width: number, height: number, stride?: number])[]): WasmHeap {
    const buf = new ArrayBuffer((items.length + 1) * 32);
    const dv = new DataView(buf);
    items.forEach(([w, h, stride = w], index) => {
      const off = (index + 1) * 32;
      dv.setInt32(off, w, true);
      dv.setInt32(off + 4, h, true);
      dv.setInt32(off + 8, stride, true);
      dv.setUint32(off + 28, index + 1 < items.length ? (index + 2) * 32 : 0, true);
    });
    return new WasmHeap({
      wasmMemory: { buffer: buf } as WebAssembly.Memory,
      _subtile_alloc: () => 0,
      _subtile_free: () => undefined,
    } as unknown as SubtileWasmModule);
  }

  it("keeps packed atlas for normal glyph frames and non-direct backends", () => {
    const small = makeHeap([[200, 100], [300, 120]]);
    expect(shouldUsePackedAtlas(small, layout, 32, 2, "webgl2", "direct")).toBe(true);
    expect(shouldUsePackedAtlas(small, layout, 32, 2, "webgl2", "copy")).toBe(true);

    const large = makeHeap([[2000, 1000], [1500, 1000]]);
    expect(shouldUsePackedAtlas(large, layout, 32, 2, "webgpu", "copy")).toBe(true);
    expect(shouldUsePackedAtlas(large, layout, 32, 2, "webgl1", "copy")).toBe(true);
  });

  it("bypasses packed atlas for huge WebGL2 direct frames over 3 MiB", () => {
    const large = makeHeap([[2000, 1000], [1500, 1000]]);
    expect(shouldUsePackedAtlas(large, layout, 32, 2, "webgl2", "direct")).toBe(false);
  });

  it("uploads a few large WebGL2 copy images one by one", () => {
    const large = makeHeap([[3000, 2000], [2000, 1500]]);
    expect(shouldUsePackedAtlas(large, layout, 32, 2, "webgl2", "copy")).toBe(false);
    expect(shouldUsePackedAtlas(large, layout, 32, 2, "webgpu", "copy")).toBe(true);
  });

  it("packs many small images even when they cover a large area", () => {
    const many = makeHeap(Array.from({ length: 1000 }, () => [100, 100] as const));
    expect(shouldUsePackedAtlas(many, layout, 32, 1000, "webgl2", "direct")).toBe(true);
    expect(shouldUsePackedAtlas(many, layout, 32, 1000, "webgl2", "copy")).toBe(true);
  });

  it("limits the packed atlas to 32 MiB", () => {
    const many = makeHeap(Array.from({ length: 4000 }, () => [100, 100] as const));
    expect(shouldUsePackedAtlas(many, layout, 32, 4000, "webgl2", "copy")).toBe(false);
  });

  it("does not count solid images", () => {
    const solid = makeHeap([[100_000, 80_000, 0], [200, 100]]);
    expect(shouldUsePackedAtlas(solid, layout, 32, 2, "webgl2", "direct")).toBe(true);
  });
});
