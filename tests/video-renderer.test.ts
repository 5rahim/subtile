import { describe, expect, it } from "vitest";
import { computeSubtileRenderSize, computeVideoDisplayRect, isLateVideoFrame, isVideoRepaintDiscontinuity, videoColorSpaceFromMatrix } from "../src";

describe("video color-space mapping", () => {
  it("maps WebCodecs matrix names to renderer color spaces", () => {
    expect(videoColorSpaceFromMatrix("bt709")).toBe("BT709");
    expect(videoColorSpaceFromMatrix("bt470bg")).toBe("BT601");
    expect(videoColorSpaceFromMatrix("smpte170m")).toBe("BT601");
    expect(videoColorSpaceFromMatrix("rgb")).toBe("RGB");
  });

  it("ignores unknown browser matrix names", () => {
    expect(videoColorSpaceFromMatrix("smpte240m")).toBeNull();
    expect(videoColorSpaceFromMatrix(null)).toBeNull();
  });
});

describe("render prescale sizing", () => {
  it("keeps default render dimensions unchanged", () => {
    expect(computeSubtileRenderSize(1920, 1080)).toEqual({ width: 1920, height: 1080 });
  });

  it("matches compatible downscale thresholds", () => {
    expect(computeSubtileRenderSize(3840, 2160, { prescaleFactor: 0.5, prescaleHeightLimit: 1080 })).toEqual({
      width: 1920,
      height: 1080,
    });
  });

  it("caps render height while preserving aspect ratio", () => {
    expect(computeSubtileRenderSize(2560, 1440, { maxRenderHeight: 720 })).toEqual({ width: 1280, height: 720 });
  });
});

describe("video frame scheduling", () => {
  it("detects frames that are already too late to present", () => {
    expect(isLateVideoFrame(1125, 1000, 100)).toBe(true);
    expect(isLateVideoFrame(1080, 1000, 100)).toBe(false);
  });

  it("ignores missing expected display time from fallback schedulers", () => {
    expect(isLateVideoFrame(1125, undefined, 100)).toBe(false);
  });

  it("can disable late-frame dropping with an infinite threshold", () => {
    expect(isLateVideoFrame(1500, 1000, Number.POSITIVE_INFINITY)).toBe(false);
  });

  it("forces a repaint after timeline discontinuities only", () => {
    expect(isVideoRepaintDiscontinuity(null, 10)).toBe(false);
    expect(isVideoRepaintDiscontinuity(10, 10.04)).toBe(false);
    expect(isVideoRepaintDiscontinuity(10, 10.3)).toBe(true);
    expect(isVideoRepaintDiscontinuity(10, 9.7)).toBe(true);
  });
});

describe("video display rect", () => {
  it("matches the object-contain rectangle for wide containers", () => {
    const element = fakeElement({ clientWidth: 1000, clientHeight: 600, offsetLeft: 10, offsetTop: 20 });

    expect(computeVideoDisplayRect(element, 1920, 1080)).toEqual({
      x: 10,
      y: 38.75,
      width: 1000,
      height: 562.5,
    });
  });

  it("centers portrait or narrow video content horizontally", () => {
    const element = fakeElement({ clientWidth: 1000, clientHeight: 600, offsetLeft: 10, offsetTop: 20 });

    expect(computeVideoDisplayRect(element, 4, 3)).toEqual({
      x: 110,
      y: 20,
      width: 800,
      height: 600,
    });
  });
});

function fakeElement({
  clientWidth,
  clientHeight,
  offsetLeft,
  offsetTop,
}: {
  readonly clientWidth: number;
  readonly clientHeight: number;
  readonly offsetLeft: number;
  readonly offsetTop: number;
}): HTMLElement {
  return {
    clientWidth,
    clientHeight,
    offsetLeft,
    offsetTop,
    getBoundingClientRect: () => ({ width: clientWidth, height: clientHeight }),
  } as HTMLElement;
}
