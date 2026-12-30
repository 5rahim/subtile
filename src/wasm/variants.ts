import type { ActiveWasmVariant, WasmVariant } from "../gpu/renderer-types";

export interface WasmVariantUrls {
  readonly "simd-mt"?: string;
  readonly "simd-st"?: string;
  readonly "baseline-st"?: string;
}

export interface WasmVariantEnvironment {
  readonly crossOriginIsolated?: boolean;
  readonly hasSharedArrayBuffer?: boolean;
  readonly supportsSimd?: boolean;
  readonly userAgent?: string;
  readonly allowThreads?: boolean;
}

let cachedSimdSupport: boolean | undefined;

export function supportsWasmSimd(): boolean {
  if (cachedSimdSupport !== undefined) {
    return cachedSimdSupport;
  }

  try {
    cachedSimdSupport = WebAssembly.validate(
      new Uint8Array([
        0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
        0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b,
        0x03, 0x02, 0x01, 0x00,
        0x0a, 0x08, 0x01, 0x06, 0x00, 0x41, 0x00, 0xfd, 0x0f, 0x0b,
      ]),
    );
  } catch {
    cachedSimdSupport = false;
  }

  return cachedSimdSupport;
}

export function resolveWasmVariantChain(
  requested: WasmVariant = "auto",
  env: WasmVariantEnvironment = defaultWasmEnvironment(),
): ActiveWasmVariant[] {
  const canMt =
    (env.allowThreads ?? true) &&
    env.crossOriginIsolated === true &&
    env.hasSharedArrayBuffer === true &&
    !(env.userAgent ?? "").toLowerCase().includes("firefox");
  const canSimd = env.supportsSimd ?? false;

  if (requested === "baseline-st") {
    return ["baseline-st"];
  }

  if (requested === "simd-st") {
    return canSimd ? ["simd-st", "baseline-st"] : ["baseline-st"];
  }

  if (requested === "simd-mt") {
    if (canMt && canSimd) {
      return ["simd-mt", "simd-st", "baseline-st"];
    }
    return canSimd ? ["simd-st", "baseline-st"] : ["baseline-st"];
  }

  if (canMt && canSimd) {
    return ["simd-mt", "simd-st", "baseline-st"];
  }

  if (canSimd) {
    return ["simd-st", "baseline-st"];
  }

  return ["baseline-st"];
}

export function deriveWasmVariantUrls(wasmModuleUrl: string, overrides?: WasmVariantUrls): Record<ActiveWasmVariant, string> {
  const replaced = (variant: ActiveWasmVariant): string => {
    const url = new URL(wasmModuleUrl, typeof location !== "undefined" ? location.href : "http://localhost/");
    if (/subtile-libass(?:-(?:simd-mt|simd-st|baseline-st))?\.js$/u.test(url.pathname)) {
      url.pathname = url.pathname.replace(/subtile-libass(?:-(?:simd-mt|simd-st|baseline-st))?\.js$/u, `subtile-libass-${variant}.js`);
      return url.toString();
    }
    return wasmModuleUrl;
  };

  return {
    "simd-mt": overrides?.["simd-mt"] ?? replaced("simd-mt"),
    "simd-st": overrides?.["simd-st"] ?? replaced("simd-st"),
    "baseline-st": overrides?.["baseline-st"] ?? replaced("baseline-st"),
  };
}

function defaultWasmEnvironment(): WasmVariantEnvironment {
  return {
    crossOriginIsolated: globalThis.crossOriginIsolated,
    hasSharedArrayBuffer: typeof globalThis.SharedArrayBuffer === "function",
    supportsSimd: supportsWasmSimd(),
    userAgent: typeof navigator === "undefined" ? "" : navigator.userAgent,
  };
}
