import type { ActiveRenderBackend, ActiveWasmVariant, ExecutionMode, RenderBackend, WasmVariant } from "../gpu/renderer-types";
import { resolveWasmVariantChain, supportsWasmSimd } from "../wasm/variants";

export type CapabilityKey =
  | "cross-origin-isolated"
  | "shared-array-buffer"
  | "offscreen-canvas"
  | "render-backend"
  | "webgl2"
  | "webgl1"
  | "canvas2d"
  | "worker-canvas-presentation"
  | "image-bitmap-rendering-context"
  | "request-video-frame-callback"
  | "webgpu"
  | "wasm-simd";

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
  readonly deviceMemory?: number;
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
  readonly Worker?: unknown;
  readonly HTMLVideoElement?: VideoElementConstructorProbe;
  readonly document?: DocumentProbe;
  readonly navigator?: NavigatorProbe;
}

export interface RuntimePlan {
  readonly wasmVariant: ActiveWasmVariant;
  readonly wasmVariantChain: readonly ActiveWasmVariant[];
  readonly executionMode: Exclude<ExecutionMode, "auto">;
  readonly backend: ActiveRenderBackend;
  readonly scheduler: "rvfc" | "raf";
  readonly isLowMemory: boolean;
  readonly defaultGlyphLimit: number;
  readonly defaultBitmapCacheLimit: number;
}

export const requiredCapabilityKeys: readonly CapabilityKey[] = ["render-backend"];

export function detectCapabilities(
  environment: CapabilityProbeEnvironment = globalThis,
): BrowserCapabilities {
  const webgl2Supported = hasContext(environment, "webgl2");
  const webgl1Supported = hasContext(environment, "webgl");
  const canvas2dSupported = hasContext(environment, "2d");
  const simdSupported = supportsWasmSimd();
  const gates: readonly CapabilityGate[] = [
    gate(
      "render-backend",
      "Render backend",
      true,
      webgl2Supported || webgl1Supported || canvas2dSupported,
      "requires WebGL2, WebGL1, or Canvas 2D fallback",
    ),
    gate(
      "cross-origin-isolated",
      "Cross-origin isolation",
      false,
      environment.crossOriginIsolated === true,
      "enables optional pthread Wasm; single-threaded SIMD runs without COOP/COEP",
    ),
    gate(
      "shared-array-buffer",
      "SharedArrayBuffer",
      false,
      typeof environment.SharedArrayBuffer === "function",
      "enables optional Emscripten pthreads and shared Wasm memory",
    ),
    gate(
      "wasm-simd",
      "WebAssembly SIMD128",
      false,
      simdSupported,
      "accelerates native libass blur, blending, and compositing kernels",
    ),
    gate(
      "offscreen-canvas",
      "OffscreenCanvas",
      false,
      typeof environment.OffscreenCanvas === "function",
      "enables worker-side GPU compositing; worker-main-canvas and main-thread fallbacks exist",
    ),
    gate("webgl2", "WebGL2", false, webgl2Supported, "preferred GPU backend with texture arrays"),
    gate("webgl1", "WebGL1", false, webgl1Supported, "fallback GPU backend when WebGL2 is unavailable"),
    gate("canvas2d", "Canvas 2D", false, canvas2dSupported, "software fallback when WebGL is unavailable"),
    gate(
      "worker-canvas-presentation",
      "Worker canvas presentation",
      false,
      hasWorkerCanvasPresentation(environment),
      "direct OffscreenCanvas transfer or ImageBitmapRenderingContext",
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
    gate("webgpu", "WebGPU", false, Boolean(environment.navigator?.gpu), "optional opt-in GPU backend"),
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

export function resolveRuntimePlan(
  environment: CapabilityProbeEnvironment = globalThis,
  overrides: {
    readonly wasmVariant?: WasmVariant;
    readonly executionMode?: ExecutionMode;
    readonly backend?: RenderBackend;
  } = {},
): RuntimePlan {
  const userAgent = environment.navigator?.userAgent ?? "";
  const deviceMemory = environment.navigator?.deviceMemory;
  const isLowMemory = typeof deviceMemory === "number" && Number.isFinite(deviceMemory) && deviceMemory <= 2;

  const wasmVariantChain = resolveWasmVariantChain(overrides.wasmVariant ?? "auto", {
    crossOriginIsolated: environment.crossOriginIsolated === true,
    hasSharedArrayBuffer: typeof environment.SharedArrayBuffer === "function",
    supportsSimd: supportsWasmSimd(),
    userAgent,
  });

  const hasWorker = typeof (environment as { Worker?: unknown }).Worker === "function";
  const hasOffscreen = typeof environment.OffscreenCanvas === "function";
  const canTransfer = hasCanvasTransfer(environment);
  const hasBitmap = hasCanvasContext(environment, "bitmaprenderer");

  let executionMode: Exclude<ExecutionMode, "auto">;
  if (overrides.executionMode && overrides.executionMode !== "auto") {
    executionMode = overrides.executionMode;
  } else if (!hasWorker) {
    executionMode = "main-thread";
  } else if (hasOffscreen && canTransfer) {
    executionMode = "worker-direct";
  } else if (hasOffscreen && hasBitmap) {
    executionMode = "worker-bitmap";
  } else {
    executionMode = "worker-main-canvas";
  }

  let backend: ActiveRenderBackend;
  if (overrides.backend && overrides.backend !== "auto") {
    backend = overrides.backend;
  } else if (hasContext(environment, "webgl2")) {
    backend = "webgl2";
  } else if (hasContext(environment, "webgl")) {
    backend = "webgl1";
  } else {
    backend = "canvas2d";
  }

  const scheduler =
    typeof environment.HTMLVideoElement?.prototype?.requestVideoFrameCallback === "function" ? "rvfc" : "raf";

  return {
    wasmVariant: wasmVariantChain[0] ?? "baseline-st",
    wasmVariantChain,
    executionMode,
    backend,
    scheduler,
    isLowMemory,
    defaultGlyphLimit: isLowMemory ? 1000 : 3000,
    defaultBitmapCacheLimit: isLowMemory ? 32 : 128,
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

function hasContext(environment: CapabilityProbeEnvironment, contextId: string): boolean {
  if (typeof environment.OffscreenCanvas === "function") {
    try {
      const canvas = new environment.OffscreenCanvas(1, 1);
      if (canvas.getContext(contextId, { alpha: true })) {
        return true;
      }
    } catch {
      return false;
    }
  }

  return hasCanvasContext(environment, contextId);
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

function hasCanvasTransfer(environment: CapabilityProbeEnvironment): boolean {
  const documentProbe = environment.document;
  if (!documentProbe) {
    return false;
  }

  try {
    return typeof documentProbe.createElement("canvas").transferControlToOffscreen === "function";
  } catch {
    return false;
  }
}

function hasWorkerCanvasPresentation(environment: CapabilityProbeEnvironment): boolean {
  return hasCanvasTransfer(environment) || hasCanvasContext(environment, "bitmaprenderer");
}
