import { describe, expect, it } from "vitest";
import {
  assColorToPremultipliedSource,
  colorMatrixFor,
  colorTransformFor,
  compositeAssImagePixel,
  copyStrideRows,
  identityColorOffset,
  premultipliedToStraight,
  shouldUseDirectHeapUpload,
  straightToPremultiplied,
  subtitleColorSpaceFromLibass,
  unpackAssColor,
  validateWebGL2TextureRequirements,
} from "../src";

describe("ASS color unpacking", () => {
  it("keeps libass RGBA channel order for shaders", () => {
    const color = unpackAssColor(0x3366cc80);

    expect(color[0]).toBeCloseTo(0x33 / 255);
    expect(color[1]).toBeCloseTo(0x66 / 255);
    expect(color[2]).toBeCloseTo(0xcc / 255);
    expect(color[3]).toBeCloseTo(0x80 / 255);
  });
});

describe("ASS color-space conversion", () => {
  it("uses the BT.601 to BT.709 conversion matrix", () => {
    const matrix = colorMatrixFor("BT601", "BT709");
    const expected = [1.0863, 0.0965, -0.01411, -0.0723, 0.8451, -0.0277, -0.0141, 0.0584, 1.0418];

    expected.forEach((value, index) => expect(matrix[index]).toBeCloseTo(value));
  });

  it("falls back to identity when libass reports RGB or unknown matrix data", () => {
    expect(colorMatrixFor(subtitleColorSpaceFromLibass(0), "BT709")).toBe(colorMatrixFor());
    expect(colorMatrixFor("BT709", "RGB")).toBe(colorMatrixFor());
  });

  it("maps libass YCbCr matrix constants including full-range variants", () => {
    expect(subtitleColorSpaceFromLibass(3)).toBe("BT601");
    expect(subtitleColorSpaceFromLibass(4)).toBe("BT601_PC");
    expect(subtitleColorSpaceFromLibass(5)).toBe("BT709");
    expect(subtitleColorSpaceFromLibass(6)).toBe("BT709_PC");
    expect(subtitleColorSpaceFromLibass(7)).toBe("SMPTE240M");
    expect(subtitleColorSpaceFromLibass(8)).toBe("SMPTE240M_PC");
    expect(subtitleColorSpaceFromLibass(9)).toBe("FCC");
    expect(subtitleColorSpaceFromLibass(10)).toBe("FCC_PC");
  });

  it("applies limited and full-range offsets for TV/PC conversions", () => {
    const tvToPc = colorTransformFor("BT601", "BT709", true);
    expect(tvToPc.matrix[0]).toBeCloseTo(0.948465);
    expect(tvToPc.offset[0]).toBeCloseTo(0.062745);

    const pcToTv = colorTransformFor("BT709_PC", "BT709", false);
    expect(pcToTv.matrix[0]).toBeCloseTo(1.143918);
    expect(pcToTv.offset[0]).toBeCloseTo(-0.073059);

    const tvToTv = colorTransformFor("BT601", "BT709", false);
    expect(tvToTv.offset).toStrictEqual(identityColorOffset);
  });
});

describe("WebGL2 upload compatibility", () => {
  it("keeps direct heap uploads for Chromium-style user agents", () => {
    expect(shouldUseDirectHeapUpload("auto", "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36")).toBe(true);
  });

  it("uses the copy fallback for Firefox and Safari in auto mode", () => {
    expect(shouldUseDirectHeapUpload("auto", "Mozilla/5.0 Firefox/126.0")).toBe(false);
    expect(shouldUseDirectHeapUpload("auto", "Mozilla/5.0 AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15")).toBe(false);
  });

  it("allows explicit upload mode overrides", () => {
    expect(shouldUseDirectHeapUpload("direct", "Mozilla/5.0 Firefox/126.0")).toBe(true);
    expect(shouldUseDirectHeapUpload("copy", "Mozilla/5.0 Chrome/125.0.0.0")).toBe(false);
  });
});

describe("ASS bitmap stride copying", () => {
  it("packs padded rows without carrying stride bytes into the alpha mask", () => {
    const source = new Uint8Array([99, 10, 11, 12, 88, 89, 20, 21, 22, 77, 78, 30, 31, 32, 66, 67]);
    const packed = copyStrideRows(source, 1, 3, 3, 5);

    expect(Array.from(packed)).toEqual([10, 11, 12, 20, 21, 22, 30, 31, 32]);
  });

  it("rejects impossible stride geometry before uploading garbage", () => {
    expect(() => copyStrideRows(new Uint8Array(8), 0, 4, 2, 3)).toThrow("invalid stride copy");
  });
});

describe("ASS mask compositing", () => {
  it("combines mask coverage with inverted ASS alpha", () => {
    expect(assColorToPremultipliedSource(0xff000080, 128)).toEqual({ r: 64, g: 0, b: 0, a: 64 });
  });

  it("uses premultiplied source-over math for overlapping images", () => {
    const destination = straightToPremultiplied({ r: 0, g: 0, b: 255, a: 128 });
    const composited = compositeAssImagePixel(destination, 0xff000000, 128);

    expect(composited).toEqual({ r: 128, g: 0, b: 64, a: 192 });
    expect(premultipliedToStraight(composited)).toEqual({ r: 170, g: 0, b: 85, a: 192 });
  });
});

describe("WebGL2 texture capability checks", () => {
  it("accepts masks inside texture and layer limits", () => {
    expect(() =>
      validateWebGL2TextureRequirements({ maxTextureSize: 4096, maxArrayTextureLayers: 128 }, { width: 1920, height: 1080, layers: 64 }),
    ).not.toThrow();
  });

  it("rejects masks that cannot fit in the active WebGL2 backend", () => {
    expect(() =>
      validateWebGL2TextureRequirements({ maxTextureSize: 1024, maxArrayTextureLayers: 32 }, { width: 1920, height: 1080, layers: 64 }),
    ).toThrow("MAX_TEXTURE_SIZE");
    expect(() =>
      validateWebGL2TextureRequirements({ maxTextureSize: 4096, maxArrayTextureLayers: 32 }, { width: 512, height: 512, layers: 64 }),
    ).toThrow("texture layers");
  });
});
