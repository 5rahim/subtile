export type CapabilityKey =
  | "cross-origin-isolated"
  | "shared-array-buffer"
  | "offscreen-canvas"
  | "webgl2"
  | "worker-canvas-presentation"
  | "image-bitmap-rendering-context"
  | "request-video-frame-callback"
  | "webgpu";

export interface CapabilityGate {
  readonly key: CapabilityKey;
  readonly label: string;
  readonly required: boolean;
  readonly supported: boolean;
  readonly detail: string;
}

export interface BrowserCapabilities {
  readonly ready: boolean;
  readonly gates: readonly CapabilityGate[];
}

export interface CapabilitySummary {
  readonly ready: boolean;
  readonly missingRequired: readonly CapabilityGate[];
  readonly optional: readonly CapabilityGate[];
}

export interface CanvasProbe {
  getContext(contextId: string, options?: unknown): unknown;
  transferControlToOffscreen?: unknown;
}

export interface DocumentProbe {
  createElement(tagName: "canvas"): CanvasProbe;
}

export type OffscreenCanvasProbeConstructor = new (width: number, height: number) => CanvasProbe;

export interface NavigatorProbe {
  readonly gpu?: unknown;
  readonly userAgent?: string;
}

export interface VideoElementPrototypeProbe {
  readonly requestVideoFrameCallback?: unknown;
}

export interface VideoElementConstructorProbe {
  readonly prototype?: VideoElementPrototypeProbe;
}

export interface CapabilityProbeEnvironment {
  readonly crossOriginIsolated?: boolean;
  readonly SharedArrayBuffer?: unknown;
  readonly OffscreenCanvas?: OffscreenCanvasProbeConstructor;
  readonly HTMLVideoElement?: VideoElementConstructorProbe;
  readonly document?: DocumentProbe;
  readonly navigator?: NavigatorProbe;
}

export const requiredCapabilityKeys: readonly CapabilityKey[] = [
  "cross-origin-isolated",
  "shared-array-buffer",
  "offscreen-canvas",
  "webgl2",
  "worker-canvas-presentation",
];

export function detectCapabilities(
  environment: CapabilityProbeEnvironment = globalThis,
): BrowserCapabilities {
  const gates: readonly CapabilityGate[] = [
    gate(
      "cross-origin-isolated",
      "Cross-origin isolation",
      true,
      environment.crossOriginIsolated === true,
      "required for the pthread-enabled Wasm artifact and SharedArrayBuffer-backed memory",
    ),
    gate(
      "shared-array-buffer",
      "SharedArrayBuffer",
      true,
      typeof environment.SharedArrayBuffer === "function",
      "required for Emscripten pthreads and shared Wasm memory",
    ),
    gate(
      "offscreen-canvas",
      "OffscreenCanvas",
      true,
      typeof environment.OffscreenCanvas === "function",
      "required for worker-side GPU rendering",
    ),
    gate("webgl2", "WebGL2", true, hasWebGl2(environment), "required primary GPU backend"),
    gate(
      "worker-canvas-presentation",
      "Worker canvas presentation",
      true,
      hasWorkerCanvasPresentation(environment),
      "required to present worker-rendered subtitles, preferably through direct OffscreenCanvas transfer",
    ),
    gate(
      "image-bitmap-rendering-context",
      "ImageBitmapRenderingContext",
      false,
      hasCanvasContext(environment, "bitmaprenderer"),
      "fallback presentation path when direct canvas transfer is unavailable",
    ),
    gate(
      "request-video-frame-callback",
      "requestVideoFrameCallback",
      false,
      typeof environment.HTMLVideoElement?.prototype?.requestVideoFrameCallback === "function",
      "preferred for video-time synchronized rendering; requestAnimationFrame fallback is available",
    ),
    gate(
      "webgpu",
      "WebGPU",
      false,
      Boolean(environment.navigator?.gpu),
      "optional future GPU backend",
    ),
  ];

  return {
    ready: gates.every((capabilityGate) => !capabilityGate.required || capabilityGate.supported),
    gates,
  };
}

export function createCapabilitySummary(
  capabilities: BrowserCapabilities = detectCapabilities(),
): CapabilitySummary {
  return {
    ready: capabilities.ready,
    missingRequired: capabilities.gates.filter(
      (capabilityGate) => capabilityGate.required && !capabilityGate.supported,
    ),
    optional: capabilities.gates.filter((capabilityGate) => !capabilityGate.required),
  };
}

function gate(
  key: CapabilityKey,
  label: string,
  required: boolean,
  supported: boolean,
  detail: string,
): CapabilityGate {
  return { key, label, required, supported, detail };
}

function hasWebGl2(environment: CapabilityProbeEnvironment): boolean {
  if (typeof environment.OffscreenCanvas === "function") {
    try {
      const canvas = new environment.OffscreenCanvas(1, 1);
      if (canvas.getContext("webgl2", { alpha: true })) {
        return true;
      }
    } catch {
      return false;
    }
  }

  return hasCanvasContext(environment, "webgl2");
}

function hasCanvasContext(environment: CapabilityProbeEnvironment, contextId: string): boolean {
  const documentProbe = environment.document;

  if (!documentProbe) {
    return false;
  }

  try {
    return Boolean(documentProbe.createElement("canvas").getContext(contextId));
  } catch {
    return false;
  }
}

function hasWorkerCanvasPresentation(environment: CapabilityProbeEnvironment): boolean {
  const documentProbe = environment.document;

  if (!documentProbe) {
    return false;
  }

  try {
    const canvas = documentProbe.createElement("canvas");
    return typeof canvas.transferControlToOffscreen === "function" || Boolean(canvas.getContext("bitmaprenderer"));
  } catch {
    return false;
  }
}
