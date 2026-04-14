import { subtileNativeErrorNames, type SubtileNativeErrorCode } from "./exports";

export class SubtileNativeError extends Error {
  constructor(
    readonly operation: string,
    readonly code: SubtileNativeErrorCode,
  ) {
    const nativeErrorNames: Partial<Record<number, string>> = subtileNativeErrorNames;
    super(`${operation} failed: ${nativeErrorNames[code] ?? `native error ${String(code)}`}`);
    this.name = "SubtileNativeError";
  }
}

export class SubtileMemoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SubtileMemoryError";
  }
}
