import type { AssImageLayout } from "../wasm/layouts";
import type { WasmHeap } from "../wasm/memory";
import type { ActiveRenderBackend, ActiveTextureUploadMode } from "./renderer-types";

export const atlasTileStep = 128;
export const atlasPreferredPages = 4;
export const atlasAreaDimCeiling = 2048;
export const atlasMaxPageBudget = 64;
export const atlasShrinkDelayMs = 15_000;
const packedAtlasSmallArea = 3 * 1024 * 1024;
const packedAtlasMaxArea = 32 * 1024 * 1024;
const packedAtlasImageArea = { direct: 16 * 1024, copy: 64 * 1024 };

export const atlasRound = atlasTileStep;
export const atlasMaxScreens = atlasMaxPageBudget;
export const atlasIdleMs = atlasShrinkDelayMs;

const coordRadix = 16384;
const coordLayerStride = coordRadix * coordRadix;

export function align16(value: number): number {
  return (value + 15) & ~15;
}

export function roundAtlasSize(value: number): number {
  return Math.max(atlasTileStep, Math.ceil(value / atlasTileStep) * atlasTileStep);
}

export function packAtlasPosition(x: number, y: number, layer: number): number {
  return layer * coordLayerStride + y * coordRadix + x;
}

// many small images are faster in one atlas. large images are
// faster one by one.
export function shouldUsePackedAtlas(
  heap: WasmHeap,
  layout: AssImageLayout,
  head: number,
  imageCount: number,
  backend: ActiveRenderBackend,
  uploadMode: ActiveTextureUploadMode,
): boolean {
  if (head === 0 || imageCount === 0 || backend !== "webgl2") {
    return true;
  }

  const i32 = heap.i32;
  const u32 = heap.u32;
  const wOff = layout.w >> 2;
  const hOff = layout.h >> 2;
  const strideOff = layout.stride >> 2;
  const nextOff = layout.next >> 2;
  let ptr = head;
  let totalArea = 0;
  let uploads = 0;
  let steps = 0;

  while (ptr !== 0 && steps < imageCount) {
    const base = ptr >> 2;
    const w = i32[base + wOff] ?? 0;
    const h = i32[base + hOff] ?? 0;
    if (w > 0 && h > 0 && i32[base + strideOff] !== 0) {
      totalArea += w * h;
      uploads += 1;
    }
    ptr = u32[base + nextOff] ?? 0;
    steps += 1;
  }

  return totalArea <= packedAtlasSmallArea || totalArea <= Math.min(packedAtlasMaxArea, uploads * packedAtlasImageArea[uploadMode]);
}

export function unpackAtlasX(packed: number): number {
  return packed % coordRadix;
}

export function unpackAtlasY(packed: number): number {
  return Math.floor(packed / coordRadix) % coordRadix;
}

export function unpackAtlasLayer(packed: number): number {
  return Math.floor(packed / coordLayerStride);
}

// Mix bitmap pointer and dimensions into a safe 53-bit integer key.
export function computeAtlasSourceKey(bitmap: number, width: number, height: number, stride: number): number {
  const ptr = bitmap >>> 0;
  let lo = Math.imul(ptr ^ 0x9e3779b1, 0x85ebca6b);
  lo = Math.imul(lo ^ (width + Math.imul(height, 4099)), 0xc2b2ae35);
  lo = Math.imul(lo ^ stride, 0x27d4eb2f);
  lo ^= lo >>> 15;

  let hi = Math.imul(ptr ^ (stride << 3), 0x517cc1b7);
  hi = Math.imul(hi ^ ((width << 12) ^ height), 0x165667b1);
  hi ^= hi >>> 13;

  return (lo >>> 0) + (hi & 0x1fffff) * 4294967296;
}

class AtlasShelfPage {
  spanX: Int32Array;
  spanTop: Int32Array;
  spanW: Int32Array;
  count = 1;

  constructor(width: number, initialSlots = 48) {
    this.spanX = new Int32Array(initialSlots);
    this.spanTop = new Int32Array(initialSlots);
    this.spanW = new Int32Array(initialSlots);
    this.spanX[0] = 0;
    this.spanTop[0] = 0;
    this.spanW[0] = width;
  }

  reset(width: number): void {
    this.count = 1;
    this.spanX[0] = 0;
    this.spanTop[0] = 0;
    this.spanW[0] = width;
  }

  private ensureSlots(needed: number): void {
    if (needed <= this.spanX.length) {
      return;
    }

    const nextSize = Math.max(needed, this.spanX.length * 2);
    const nextX = new Int32Array(nextSize);
    const nextTop = new Int32Array(nextSize);
    const nextW = new Int32Array(nextSize);
    nextX.set(this.spanX.subarray(0, this.count));
    nextTop.set(this.spanTop.subarray(0, this.count));
    nextW.set(this.spanW.subarray(0, this.count));
    this.spanX = nextX;
    this.spanTop = nextTop;
    this.spanW = nextW;
  }

  locate(w: number, h: number, pageW: number, pageH: number, out: Int32Array): boolean {
    const limitY = pageH - h;
    let bestY = limitY + 1;
    let bestSlot = -1;
    const len = this.count;
    const xs = this.spanX;
    const tops = this.spanTop;

    for (let i = 0; i < len; i += 1) {
      const startX = xs[i] ?? 0;
      const rightEdge = startX + w;
      if (rightEdge > pageW) {
        break;
      }

      let ridge = tops[i] ?? 0;
      if (ridge >= bestY) {
        continue;
      }

      for (let j = i + 1; j < len; j += 1) {
        if ((xs[j] ?? 0) >= rightEdge) {
          break;
        }
        const neighbor = tops[j] ?? 0;
        if (neighbor > ridge) {
          ridge = neighbor;
          if (ridge >= bestY) {
            break;
          }
        }
      }

      if (ridge < bestY) {
        bestY = ridge;
        bestSlot = i;
      }
    }

    if (bestSlot < 0) {
      return false;
    }

    out[0] = bestSlot;
    out[1] = bestY;
    return true;
  }

  commit(slot: number, y: number, w: number, h: number): number {
    const startX = this.spanX[slot] ?? 0;
    const endX = startX + w;
    const nextTop = y + h;
    let cover = slot;

    while (cover < this.count && (this.spanX[cover] ?? 0) + (this.spanW[cover] ?? 0) <= endX) {
      cover += 1;
    }

    if (cover < this.count && (this.spanX[cover] ?? 0) < endX) {
      this.spanW[cover] = (this.spanW[cover] ?? 0) - (endX - (this.spanX[cover] ?? 0));
      this.spanX[cover] = endX;
    }

    const delta = 1 - (cover - slot);
    if (delta > 0) {
      this.ensureSlots(this.count + delta);
    }

    const xs = this.spanX;
    const tops = this.spanTop;
    const ws = this.spanW;

    if (delta !== 0) {
      xs.copyWithin(slot + 1, cover, this.count);
      tops.copyWithin(slot + 1, cover, this.count);
      ws.copyWithin(slot + 1, cover, this.count);
      this.count += delta;
    }

    xs[slot] = startX;
    tops[slot] = nextTop;
    ws[slot] = w;

    if (slot + 1 < this.count && tops[slot + 1] === nextTop) {
      ws[slot] = (ws[slot] ?? 0) + (ws[slot + 1] ?? 0);
      xs.copyWithin(slot + 1, slot + 2, this.count);
      tops.copyWithin(slot + 1, slot + 2, this.count);
      ws.copyWithin(slot + 1, slot + 2, this.count);
      this.count -= 1;
    }

    if (slot > 0 && tops[slot - 1] === nextTop) {
      ws[slot - 1] = (ws[slot - 1] ?? 0) + (ws[slot] ?? 0);
      xs.copyWithin(slot, slot + 1, this.count);
      tops.copyWithin(slot, slot + 1, this.count);
      ws.copyWithin(slot, slot + 1, this.count);
      this.count -= 1;
    }

    return startX;
  }
}

export class SkylineAtlas {
  readonly #pages: AtlasShelfPage[] = [];
  readonly #probe = new Int32Array(2);
  readonly #memo = new Map<number, number>();
  #activePages = 0;
  #width = 0;
  #height = 0;
  #padding = 1;
  #reuseOlderPages = true;
  #lastX = 0;
  #lastY = 0;
  #lastLayer = 0;
  #lastCached = false;

  get pageCount(): number {
    return this.#activePages;
  }

  get resultX(): number {
    return this.#lastX;
  }

  get resultY(): number {
    return this.#lastY;
  }

  get resultLayer(): number {
    return this.#lastLayer;
  }

  get resultWasCached(): boolean {
    return this.#lastCached;
  }

  begin(width: number, height: number, padding = 1, reuseOlderPages = true): void {
    this.#width = width + padding;
    this.#height = height + padding;
    this.#padding = padding;
    this.#reuseOlderPages = reuseOlderPages;
    this.#activePages = 0;
    this.#memo.clear();
  }

  pack(packWidth: number, height: number, sourceKey = 0): boolean {
    if (sourceKey !== 0) {
      const prior = this.#memo.get(sourceKey);
      if (prior !== undefined) {
        this.#lastX = unpackAtlasX(prior);
        this.#lastY = unpackAtlasY(prior);
        this.#lastLayer = unpackAtlasLayer(prior);
        this.#lastCached = true;
        return true;
      }
    }

    const slotW = packWidth + this.#padding;
    const slotH = height + this.#padding;
    if (slotW > this.#width || slotH > this.#height) {
      this.#lastCached = false;
      return false;
    }

    let pageIndex = this.#reuseOlderPages ? 0 : Math.max(0, this.#activePages - 1);
    while (pageIndex < this.#activePages) {
      if (this.#pages[pageIndex]?.locate(slotW, slotH, this.#width, this.#height, this.#probe)) {
        break;
      }
      pageIndex += 1;
    }

    if (pageIndex === this.#activePages) {
      let page = this.#pages[pageIndex];
      if (!page) {
        page = new AtlasShelfPage(this.#width);
        this.#pages.push(page);
      } else {
        page.reset(this.#width);
      }
      this.#activePages += 1;
      if (!this.#reuseOlderPages) {
        this.#memo.clear();
      }
      this.#probe[0] = 0;
      this.#probe[1] = 0;
    }

    const page = this.#pages[pageIndex];
    if (!page) {
      throw new Error(`missing atlas page ${String(pageIndex)}`);
    }

    const y = this.#probe[1] ?? 0;
    const x = page.commit(this.#probe[0] ?? 0, y, slotW, slotH);

    this.#lastX = x;
    this.#lastY = y;
    this.#lastLayer = pageIndex;
    this.#lastCached = false;

    if (sourceKey !== 0) {
      this.#memo.set(sourceKey, packAtlasPosition(x, y, pageIndex));
    }

    return true;
  }
}

export function computeTargetAtlasSize(
  maxWidth: number,
  maxHeight: number,
  totalArea: number,
  maxTextureSize: number,
): number {
  const floorDim = Math.max(maxWidth, maxHeight, atlasTileStep);
  const perPageArea = Math.max(1, totalArea / atlasPreferredPages);
  const estDim = Math.min(atlasAreaDimCeiling, Math.ceil(Math.sqrt(perPageArea)));
  return Math.min(maxTextureSize, roundAtlasSize(Math.max(floorDim, estDim)));
}
