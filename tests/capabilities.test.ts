import { describe, expect, it } from "vitest";
import { createCapabilitySummary, detectCapabilities, resolveRuntimePlan, type CapabilityProbeEnvironment } from "../src";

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
  it("accepts isolated browser runtime with full GPU rendering features", () => {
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

  it("keeps non-isolated runtimes eligible through single-threaded Wasm fallback", () => {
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

    expect(capabilities.ready).toBe(true);
    const plan = resolveRuntimePlan({
      crossOriginIsolated: false,
      OffscreenCanvas: WorkingOffscreenCanvas,
      document: workingDocument,
      Worker: class FakeWorker {
        readonly stub = true;
      },
    });
    expect(plan.wasmVariant).not.toBe("simd-mt");
  });

  it("accepts runtimes with webgl1 or canvas2d fallback when webgl2 is unavailable", () => {
    const webgl1OnlyCanvas: CapabilityProbeEnvironment["OffscreenCanvas"] = class {
      getContext(contextId: string): object | null {
        return contextId === "webgl" ? {} : null;
      }
    };
    const webgl1Capabilities = detectCapabilities({
      crossOriginIsolated: true,
      SharedArrayBuffer,
      OffscreenCanvas: webgl1OnlyCanvas,
      HTMLVideoElement: { prototype: { requestVideoFrameCallback: () => 0 } },
      document: workingDocument,
    });
    expect(webgl1Capabilities.ready).toBe(true);
    expect(createCapabilitySummary(webgl1Capabilities).missingRequired).toHaveLength(0);

    const canvas2dOnlyCanvas: CapabilityProbeEnvironment["OffscreenCanvas"] = class {
      getContext(contextId: string): object | null {
        return contextId === "2d" ? {} : null;
      }
    };
    const canvas2dCapabilities = detectCapabilities({
      crossOriginIsolated: true,
      SharedArrayBuffer,
      OffscreenCanvas: canvas2dOnlyCanvas,
      HTMLVideoElement: { prototype: { requestVideoFrameCallback: () => 0 } },
      document: workingDocument,
    });
    expect(canvas2dCapabilities.ready).toBe(true);
  });

  it("rejects runtime without any supported render backend", () => {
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
      "render-backend",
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

    expect(capabilities.ready).toBe(true);
    expect(createCapabilitySummary(capabilities).optional.map(({ key }) => key)).toContain("image-bitmap-rendering-context");
  });

  it("selects main-thread and worker-main-canvas fallbacks cleanly", () => {
    const mainThreadPlan = resolveRuntimePlan({
      document: workingDocument,
      navigator: { deviceMemory: 2 },
    });
    expect(mainThreadPlan.executionMode).toBe("main-thread");
    expect(mainThreadPlan.isLowMemory).toBe(true);
    expect(mainThreadPlan.defaultGlyphLimit).toBe(1000);
    expect(mainThreadPlan.defaultBitmapCacheLimit).toBe(32);

    const noOffscreenPlan = resolveRuntimePlan({
      document: {
        createElement() {
          return {
            getContext(id: string): object | null {
              return id === "2d" ? {} : null;
            },
          };
        },
      },
      Worker: class FakeWorker {
        readonly stub = true;
      },
    });
    expect(noOffscreenPlan.executionMode).toBe("worker-main-canvas");
    expect(noOffscreenPlan.backend).toBe("canvas2d");
  });
});
