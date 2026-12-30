import { describe, expect, it, vi } from "vitest";
import {
  Canvas2DAssRenderer,
  collectCodepoints,
  deriveWasmVariantUrls,
  matchFontSubsets,
  parseUnicodeRange,
  resolveWasmVariantChain,
  supportsWasmSimd,
  WasmHeap,
} from "../src";
import type { SubtileWasmModule } from "../src";

describe("wasm variant resolution", () => {
  it("detects WebAssembly SIMD128 support cleanly in modern runtimes", () => {
    expect(supportsWasmSimd()).toBe(true);
  });

  it("prefers simd-mt on isolated non-Firefox browsers with fallback chain", () => {
    expect(
      resolveWasmVariantChain("auto", {
        crossOriginIsolated: true,
        hasSharedArrayBuffer: true,
        supportsSimd: true,
        userAgent: "Chrome/130.0",
      }),
    ).toEqual(["simd-mt", "simd-st", "baseline-st"]);
  });

  it("skips simd-mt on Firefox and non-isolated pages", () => {
    expect(
      resolveWasmVariantChain("auto", {
        crossOriginIsolated: true,
        hasSharedArrayBuffer: true,
        supportsSimd: true,
        userAgent: "Firefox/162.0",
      }),
    ).toEqual(["simd-st", "baseline-st"]);

    expect(
      resolveWasmVariantChain("auto", {
        crossOriginIsolated: false,
        hasSharedArrayBuffer: false,
        supportsSimd: true,
        userAgent: "Chrome/130.0",
      }),
    ).toEqual(["simd-st", "baseline-st"]);
  });

  it("falls back to baseline-st when SIMD is unavailable", () => {
    expect(
      resolveWasmVariantChain("auto", {
        crossOriginIsolated: true,
        hasSharedArrayBuffer: true,
        supportsSimd: false,
        userAgent: "Safari/15.0",
      }),
    ).toEqual(["baseline-st"]);
  });

  it("derives all three variant URLs from subtile-libass.js", () => {
    const urls = deriveWasmVariantUrls("http://localhost:5174/subtile-wasm/subtile-libass.js");
    expect(urls["simd-mt"]).toBe("http://localhost:5174/subtile-wasm/subtile-libass-simd-mt.js");
    expect(urls["simd-st"]).toBe("http://localhost:5174/subtile-wasm/subtile-libass-simd-st.js");
    expect(urls["baseline-st"]).toBe("http://localhost:5174/subtile-wasm/subtile-libass-baseline-st.js");
  });
});

describe("font subset lazy matching", () => {
  it("parses CSS unicode-range tokens including wildcards", () => {
    expect(parseUnicodeRange("U+0000-00FF, U+304?, U+4E00")).toEqual([
      { start: 0x0000, end: 0x00ff },
      { start: 0x3040, end: 0x304f },
      { start: 0x4e00, end: 0x4e00 },
    ]);
  });

  it("selects only the slices covering characters present in the script", () => {
    const subsets = [
      { src: "/fonts/latin.woff2", unicodeRange: "U+0000-00FF", scripts: ["latn"] },
      { src: "/fonts/jp.woff2", unicodeRange: "U+3040-30FF", scripts: ["hira", "kana"] },
      { src: "/fonts/hang.woff2", scripts: ["hang"] },
    ];
    const english = matchFontSubsets(subsets, collectCodepoints("Hello world!"));
    expect(english.map((s) => s.src)).toEqual(["/fonts/latin.woff2"]);

    const japanese = matchFontSubsets(subsets, collectCodepoints("こんにちは"));
    expect(japanese.map((s) => s.src)).toEqual(["/fonts/jp.woff2"]);
  });
});

describe("Canvas2DAssRenderer renderRgbaDirty", () => {
  it("clears stale region when hasContent is false and hadPrevious is true", () => {
    const putImageData = vi.fn();
    const clearRect = vi.fn();
    const fakeCtx = {
      createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
      putImageData,
      clearRect,
    };
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: (id: string) => (id === "2d" ? fakeCtx : null),
    } as unknown as HTMLCanvasElement;

    const heap = new WasmHeap({ wasmMemory: { buffer: new ArrayBuffer(1024) } } as unknown as SubtileWasmModule);
    const renderer = new Canvas2DAssRenderer({ canvas: fakeCanvas, width: 16, height: 16 });
    const cleared = renderer.renderRgbaDirty(
      heap,
      { bufferPtr: 0, dirtyX0: 2, dirtyY0: 3, dirtyX1: 8, dirtyY1: 7, hasContent: false, hadPrevious: true },
      16,
      16,
    );

    expect(cleared).toBe(true);
    expect(clearRect).toHaveBeenCalledWith(2, 3, 6, 4);
    expect(putImageData).not.toHaveBeenCalled();
  });
});
