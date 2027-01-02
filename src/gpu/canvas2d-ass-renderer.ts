import { forEachAssImage } from "../wasm/ass-image";
import type { AssImageLayout } from "../wasm/layouts";
import type { WasmHeap } from "../wasm/memory";
import { colorTransformFor, identityColorTransform, type ColorTransform, type SubtitleColorSpace, type VideoColorSpace } from "./color";
import type { ActiveTextureUploadMode, AssSurfaceRenderer, RgbaDirtyResult } from "./renderer-types";

type RenderCanvas = OffscreenCanvas | HTMLCanvasElement;
type Context2D = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

export interface Canvas2DAssRendererOptions {
  readonly canvas: RenderCanvas;
  readonly width: number;
  readonly height: number;
}

export class Canvas2DAssRenderer implements AssSurfaceRenderer {
  readonly backend = "canvas2d" as const;
  readonly uploadMode: ActiveTextureUploadMode = "copy";
  readonly canvas: RenderCanvas;
  readonly ctx: Context2D;
  #imageData: ImageData | undefined;
  #pixels32: Uint32Array | undefined;
  #scheduledResize: { width: number; height: number } | undefined;
  #colorTransform: ColorTransform = identityColorTransform;
  #prevMinX = 0;
  #prevMinY = 0;
  #prevMaxX = 0;
  #prevMaxY = 0;
  #minX = 0;
  #minY = 0;
  #maxX = 0;
  #maxY = 0;
  #wasEmpty = true;
  #destroyed = false;
  #activeHeapView: Uint8Array | undefined;

  constructor(options: Canvas2DAssRendererOptions) {
    this.canvas = options.canvas;
    this.canvas.width = options.width;
    this.canvas.height = options.height;

    const context = options.canvas.getContext("2d", {
      alpha: true,
      desynchronized: false,
      willReadFrequently: false,
    });

    if (!context || !("putImageData" in context)) {
      throw new Error("Canvas 2D context unavailable");
    }

    this.ctx = context;
    this.#allocateFramebuffer(options.width, options.height);
  }

  resize(width: number, height: number): void {
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
      throw new Error(`invalid Canvas2D renderer size ${String(width)}x${String(height)}`);
    }

    if (this.canvas.width === width && this.canvas.height === height && !this.#scheduledResize) {
      return;
    }

    this.#scheduledResize = { width, height };
  }

  setUploadMode(): void {
    return undefined;
  }

  renderRgbaDirty(heap: WasmHeap, rgba: RgbaDirtyResult, canvasWidth: number, canvasHeight: number): boolean {
    if (this.#destroyed) {
      throw new Error("Canvas2D ASS renderer is destroyed");
    }

    if (this.canvas.width !== canvasWidth || this.canvas.height !== canvasHeight) {
      this.canvas.width = canvasWidth;
      this.canvas.height = canvasHeight;
      this.#allocateFramebuffer(canvasWidth, canvasHeight);
    }

    const x0 = Math.max(0, rgba.dirtyX0);
    const y0 = Math.max(0, rgba.dirtyY0);
    const x1 = Math.min(canvasWidth, rgba.dirtyX1);
    const y1 = Math.min(canvasHeight, rgba.dirtyY1);
    const w = x1 - x0;
    const h = y1 - y0;

    if (!rgba.hasContent) {
      if (rgba.hadPrevious && w > 0 && h > 0) {
        this.ctx.clearRect(x0, y0, w, h);
      }
      this.#wasEmpty = true;
      return true;
    }

    if (w <= 0 || h <= 0) {
      return true;
    }

    const totalBytes = canvasWidth * canvasHeight * 4;
    const heapView = heap.u8;

    if (rgba.bufferPtr + totalBytes > heapView.byteLength) {
      return false;
    }

    const isShared = typeof SharedArrayBuffer === "function" && heapView.buffer instanceof SharedArrayBuffer;

    if (!isShared && this.#imageData && heapView.buffer instanceof ArrayBuffer) {
      const view = new Uint8ClampedArray(heapView.buffer, rgba.bufferPtr, totalBytes);
      const imageData = new ImageData(view, canvasWidth, canvasHeight);
      this.ctx.putImageData(imageData, 0, 0, x0, y0, w, h);
    } else if (this.#imageData) {
      const dst = this.#imageData.data;
      const rowStride = canvasWidth * 4;
      const dirtyBytes = w * 4;
      for (let y = y0; y < y1; y += 1) {
        const rowOff = y * rowStride + x0 * 4;
        dst.set(heapView.subarray(rgba.bufferPtr + rowOff, rgba.bufferPtr + rowOff + dirtyBytes), rowOff);
      }
      this.ctx.putImageData(this.#imageData, 0, 0, x0, y0, w, h);
    } else {
      return false;
    }

    this.#prevMinX = x0;
    this.#prevMinY = y0;
    this.#prevMaxX = x1;
    this.#prevMaxY = y1;
    this.#wasEmpty = false;
    return true;
  }

  setColorMatrix(subtitleColorSpace?: SubtitleColorSpace | null, videoColorSpace?: VideoColorSpace | null, fullRange = false): void {
    this.#colorTransform = colorTransformFor(subtitleColorSpace, videoColorSpace, fullRange);
  }

  render(heap: WasmHeap, layout: AssImageLayout, head: number, imageCount: number): void {
    if (this.#destroyed) {
      throw new Error("Canvas2D ASS renderer is destroyed");
    }

    if (this.#scheduledResize) {
      const { width, height } = this.#scheduledResize;
      this.#scheduledResize = undefined;
      this.canvas.width = width;
      this.canvas.height = height;
      this.#allocateFramebuffer(width, height);
    }

    const pixels = this.#pixels32;
    const imageData = this.#imageData;

    if (!pixels || !imageData) {
      return;
    }

    const canvasW = this.canvas.width;
    const canvasH = this.canvas.height;

    if (!this.#wasEmpty) {
      const clearX0 = Math.max(0, this.#prevMinX);
      const clearY0 = Math.max(0, this.#prevMinY);
      const clearX1 = Math.min(canvasW, this.#prevMaxX);
      const clearY1 = Math.min(canvasH, this.#prevMaxY);

      for (let y = clearY0; y < clearY1; y += 1) {
        const row = y * canvasW;
        pixels.fill(0, row + clearX0, row + clearX1);
      }
    }

    if (head === 0 || imageCount === 0) {
      if (!this.#wasEmpty) {
        this.ctx.clearRect(this.#prevMinX, this.#prevMinY, this.#prevMaxX - this.#prevMinX, this.#prevMaxY - this.#prevMinY);
        this.#wasEmpty = true;
        this.#prevMinX = 0;
        this.#prevMinY = 0;
        this.#prevMaxX = 0;
        this.#prevMaxY = 0;
      }
      return;
    }

    this.#activeHeapView = heap.u8;
    this.#minX = canvasW;
    this.#minY = canvasH;
    this.#maxX = 0;
    this.#maxY = 0;

    forEachAssImage(heap, layout, head, imageCount, this.#compositeNode);

    const hasNew = this.#maxX > this.#minX && this.#maxY > this.#minY;

    if (!hasNew) {
      if (!this.#wasEmpty) {
        this.ctx.clearRect(this.#prevMinX, this.#prevMinY, this.#prevMaxX - this.#prevMinX, this.#prevMaxY - this.#prevMinY);
        this.#wasEmpty = true;
      }
      return;
    }

    this.#unpremultiply(imageData.data);

    const dirtyX0 = this.#wasEmpty ? this.#minX : Math.min(this.#prevMinX, this.#minX);
    const dirtyY0 = this.#wasEmpty ? this.#minY : Math.min(this.#prevMinY, this.#minY);
    const dirtyX1 = this.#wasEmpty ? this.#maxX : Math.max(this.#prevMaxX, this.#maxX);
    const dirtyY1 = this.#wasEmpty ? this.#maxY : Math.max(this.#prevMaxY, this.#maxY);

    this.ctx.putImageData(imageData, 0, 0, dirtyX0, dirtyY0, dirtyX1 - dirtyX0, dirtyY1 - dirtyY0);

    this.#prevMinX = this.#minX;
    this.#prevMinY = this.#minY;
    this.#prevMaxX = this.#maxX;
    this.#prevMaxY = this.#maxY;
    this.#wasEmpty = false;
  }

  transferToImageBitmap(): ImageBitmap {
    if (!("transferToImageBitmap" in this.canvas)) {
      throw new Error("canvas does not support transferToImageBitmap");
    }

    return this.canvas.transferToImageBitmap();
  }

  destroy(): void {
    this.#destroyed = true;
    this.#imageData = undefined;
    this.#pixels32 = undefined;
  }

  #allocateFramebuffer(width: number, height: number): void {
    this.#imageData = this.ctx.createImageData(width, height);
    this.#pixels32 = new Uint32Array(this.#imageData.data.buffer);
    this.#prevMinX = 0;
    this.#prevMinY = 0;
    this.#prevMaxX = 0;
    this.#prevMaxY = 0;
    this.#wasEmpty = true;
  }

  #unpremultiply(data: Uint8ClampedArray): void {
    const width = this.canvas.width;

    for (let y = this.#minY; y < this.#maxY; y += 1) {
      const end = (y * width + this.#maxX) * 4;
      for (let offset = (y * width + this.#minX) * 4; offset < end; offset += 4) {
        const alpha = data[offset + 3] ?? 0;

        if (alpha === 0 || alpha === 255) {
          continue;
        }

        const scale = 255 / alpha;
        data[offset] = (data[offset] ?? 0) * scale;
        data[offset + 1] = (data[offset + 1] ?? 0) * scale;
        data[offset + 2] = (data[offset + 2] ?? 0) * scale;
      }
    }
  }

  #compositeNode = (
    _pointer: number,
    w: number,
    h: number,
    stride: number,
    bitmap: number,
    color: number,
    dstX: number,
    dstY: number,
  ): void => {
    const heapView = this.#activeHeapView;
    const pixels = this.#pixels32;

    if (!heapView || !pixels || w <= 0 || h <= 0 || (stride < w && stride !== 0) || bitmap <= 0) {
      return;
    }

    if (stride !== 0 && bitmap + stride * (h - 1) + w > heapView.byteLength) {
      throw new Error(`wasm range ${String(bitmap)}:${String(stride * (h - 1) + w)} exceeds heap size ${String(heapView.byteLength)}`);
    }

    const canvasW = this.canvas.width;
    const canvasH = this.canvas.height;
    const xStart = Math.max(0, dstX);
    const yStart = Math.max(0, dstY);
    const xEnd = Math.min(canvasW, dstX + w);
    const yEnd = Math.min(canvasH, dstY + h);

    if (xStart >= xEnd || yStart >= yEnd) {
      return;
    }

    if (xStart < this.#minX) this.#minX = xStart;
    if (yStart < this.#minY) this.#minY = yStart;
    if (xEnd > this.#maxX) this.#maxX = xEnd;
    if (yEnd > this.#maxY) this.#maxY = yEnd;

    const rawR = ((color >>> 24) & 0xff) / 255;
    const rawG = ((color >>> 16) & 0xff) / 255;
    const rawB = ((color >>> 8) & 0xff) / 255;
    const srcAlpha = 255 - (color & 0xff);

    const m = this.#colorTransform.matrix;
    const o = this.#colorTransform.offset;
    const sr = clampByte(((m[0] ?? 0) * rawR + (m[3] ?? 0) * rawG + (m[6] ?? 0) * rawB + (o[0] ?? 0)) * 255);
    const sg = clampByte(((m[1] ?? 0) * rawR + (m[4] ?? 0) * rawG + (m[7] ?? 0) * rawB + (o[1] ?? 0)) * 255);
    const sb = clampByte(((m[2] ?? 0) * rawR + (m[5] ?? 0) * rawG + (m[8] ?? 0) * rawB + (o[2] ?? 0)) * 255);

    const srcStep = stride === 0 ? 0 : 1;
    const srcXOffset = (xStart - dstX) * srcStep;
    const srcYOffset = yStart - dstY;
    const imageData = this.#imageData;

    if (!imageData) {
      return;
    }

    const data = imageData.data;

    for (let y = yStart, sy = srcYOffset; y < yEnd; y += 1, sy += 1) {
      let srcRow = bitmap + sy * stride + srcXOffset;
      let dstByte = (y * canvasW + xStart) * 4;

      for (let x = xStart; x < xEnd; x += 1, srcRow += srcStep, dstByte += 4) {
        const mask = heapView[srcRow] ?? 0;

        if (mask === 0) {
          continue;
        }

        const k = ((mask * srcAlpha) + 127) / 255 | 0;

        if (k === 0) {
          continue;
        }

        const invK = 255 - k;
        const dr = data[dstByte] ?? 0;
        const dg = data[dstByte + 1] ?? 0;
        const db = data[dstByte + 2] ?? 0;
        const da = data[dstByte + 3] ?? 0;

        data[dstByte] = ((sr * k + dr * invK) + 127) / 255 | 0;
        data[dstByte + 1] = ((sg * k + dg * invK) + 127) / 255 | 0;
        data[dstByte + 2] = ((sb * k + db * invK) + 127) / 255 | 0;
        data[dstByte + 3] = Math.min(255, k + (((da * invK) + 127) / 255 | 0));
      }
    }
  };
}

function clampByte(value: number): number {
  if (value <= 0) return 0;
  if (value >= 255) return 255;
  return Math.round(value);
}
