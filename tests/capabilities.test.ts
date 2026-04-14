import { describe, expect, it } from "vitest";
import { createCapabilitySummary, detectCapabilities, type CapabilityProbeEnvironment } from "../src";

class WorkingOffscreenCanvas {
  constructor(
    readonly width: number,
    readonly height: number,
  ) {}

  getContext(contextId: string): object | null {
    return contextId === "webgl2" ? {} : null;
  }
}

const workingDocument = {
  createElement() {
    return {
      getContext(contextId: string): object | null {
        return contextId === "bitmaprenderer" ? {} : null;
      },
    };
  },
};

const directCanvasDocument = {
  createElement() {
    return {
      getContext(): null {
        return null;
      },
      transferControlToOffscreen(): object {
        return {};
      },
    };
  },
};

describe("capability detection", () => {
  it("accepts isolated browser runtime with required rendering features", () => {
    const capabilities = detectCapabilities({
      crossOriginIsolated: true,
      SharedArrayBuffer,
      OffscreenCanvas: WorkingOffscreenCanvas,
      HTMLVideoElement: {
        prototype: {
          requestVideoFrameCallback: () => 0,
        },
      },
      document: workingDocument,
      navigator: { gpu: {} },
    });

    expect(capabilities.ready).toBe(true);
    expect(createCapabilitySummary(capabilities).missingRequired).toHaveLength(0);
  });

  it("rejects runtimes without isolation or shared memory", () => {
    const capabilities = detectCapabilities({
      crossOriginIsolated: false,
      OffscreenCanvas: WorkingOffscreenCanvas,
      HTMLVideoElement: {
        prototype: {
          requestVideoFrameCallback: () => 0,
        },
      },
      document: workingDocument,
    });

    const summary = createCapabilitySummary(capabilities);

    expect(capabilities.ready).toBe(false);
    expect(summary.missingRequired.map((capabilityGate) => capabilityGate.key)).toEqual([
      "cross-origin-isolated",
      "shared-array-buffer",
    ]);
  });

  it("rejects runtime without webgl2 upload path", () => {
    const brokenOffscreenCanvas: CapabilityProbeEnvironment["OffscreenCanvas"] = class {
      getContext(): null {
        return null;
      }
    };

    const capabilities = detectCapabilities({
      crossOriginIsolated: true,
      SharedArrayBuffer,
      OffscreenCanvas: brokenOffscreenCanvas,
      HTMLVideoElement: {
        prototype: {
          requestVideoFrameCallback: () => 0,
        },
      },
      document: workingDocument,
    });

    expect(createCapabilitySummary(capabilities).missingRequired.map(({ key }) => key)).toContain(
      "webgl2",
    );
  });

  it("accepts direct transferred canvas without bitmaprenderer fallback", () => {
    const capabilities = detectCapabilities({
      crossOriginIsolated: true,
      SharedArrayBuffer,
      OffscreenCanvas: WorkingOffscreenCanvas,
      HTMLVideoElement: {
        prototype: {
          requestVideoFrameCallback: () => 0,
        },
      },
      document: directCanvasDocument,
    });

    const summary = createCapabilitySummary(capabilities);

    expect(capabilities.ready).toBe(true);
    expect(summary.missingRequired.map(({ key }) => key)).not.toContain("image-bitmap-rendering-context");
    expect(summary.optional.map(({ key }) => key)).toContain("image-bitmap-rendering-context");
  });

  it("keeps runtimes without requestVideoFrameCallback eligible through fallback timing", () => {
    const capabilities = detectCapabilities({
      crossOriginIsolated: true,
      SharedArrayBuffer,
      OffscreenCanvas: WorkingOffscreenCanvas,
      HTMLVideoElement: { prototype: {} },
      document: workingDocument,
    });

    const summary = createCapabilitySummary(capabilities);

    expect(capabilities.ready).toBe(true);
    expect(summary.missingRequired.map(({ key }) => key)).not.toContain("request-video-frame-callback");
    expect(summary.optional.map(({ key }) => key)).toContain("request-video-frame-callback");
  });
});
