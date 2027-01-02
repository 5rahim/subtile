import { describe, expect, it } from "vitest";
import { WasmHeap } from "../src";
import type { AssImageLayout, SubtileWasmModule } from "../src";
import type { PackedAtlasResult } from "../src/gpu/renderer-types";
import { WebGL2AssRenderer } from "../src/gpu/webgl2-ass-renderer";

const layout: AssImageLayout = {
  structSize: 32,
  pointerSize: 4,
  w: 0,
  h: 4,
  stride: 8,
  bitmap: 12,
  color: 16,
  dstX: 20,
  dstY: 24,
  next: 28,
  type: -1,
};

const nodePtr = 16;
const pixelsPtr = 1024;

function recordingCanvas() {
  const textures: { width: number; height: number; depth: number }[] = [];
  const outside: string[] = [];
  const draws: number[] = [];
  let uploads = 0;
  const constants = new Map<string, number>();
  const calls: Record<string, (...args: number[]) => unknown> = {
    getParameter: () => 8192,
    getShaderParameter: () => true,
    getProgramParameter: () => true,
    texImage3D: (_target, _level, _format, width = 0, height = 0, depth = 0) => textures.push({ width, height, depth }),
    texSubImage3D: (_target, _level, x = 0, y = 0, layer = 0, width = 0, height = 0, layers = 0) => {
      uploads += 1;
      const texture = textures.at(-1);
      if (!texture || x + width > texture.width || y + height > texture.height || layer + layers > texture.depth) {
        outside.push(`${String(width)}x${String(height)} at ${String(x)},${String(y)} page ${String(layer)}`);
      }
    },
  };
  calls.drawArraysInstanced = (_mode, _first, _count, instances = 0) => draws.push(instances);
  const gl = new Proxy(calls, {
    has: () => true,
    get: (_target, name) => {
      const key = String(name);
      if (/^[A-Z0-9_]+$/u.test(key)) {
        if (!constants.has(key)) {
          constants.set(key, constants.size + 1);
        }
        return constants.get(key);
      }
      return calls[key] ?? (() => ({}));
    },
  });
  const canvas = { width: 0, height: 0, getContext: () => gl, addEventListener: () => undefined };
  return { canvas: canvas as unknown as HTMLCanvasElement, textures, outside, draws, uploads: () => uploads };
}

function shapeHeap(width: number, height: number, stride = width): WasmHeap {
  const buffer = new ArrayBuffer(8 * 1024 * 1024);
  new Int32Array(buffer, nodePtr, 8).set([width, height, stride, pixelsPtr, 0, 0, 0, 0]);
  return new WasmHeap({ wasmMemory: { buffer } as WebAssembly.Memory } as unknown as SubtileWasmModule);
}

function packedAtlas(width: number, height: number): PackedAtlasResult {
  return {
    status: 1,
    instanceCount: 1,
    instancesPtr: nodePtr,
    bufferPtr: pixelsPtr,
    width,
    height,
    pages: 1,
    pixelsChanged: true,
    instancesChanged: true,
    dirtyBandCount: 0,
    dirtyBandsPtr: 0,
    reusedStatic: false,
  };
}

describe("WebGL2 atlas", () => {
  it.each([
    ["wide and short", 2880, 468],
    ["narrow and tall", 468, 2880],
  ])("fits a large shape after a %s packed frame", (_name, width, height) => {
    const { canvas, textures, outside } = recordingCanvas();
    const renderer = new WebGL2AssRenderer({ canvas, width: 3840, height: 2160, uploadMode: "direct" });
    const heap = shapeHeap(1600, 1600);

    renderer.renderAtlas(heap, packedAtlas(width, height));
    renderer.render(heap, layout, nodePtr, 1);
    expect(outside).toEqual([]);

    const allocations = textures.length;
    renderer.renderAtlas(heap, packedAtlas(width, height));
    renderer.render(heap, layout, nodePtr, 1);
    expect(outside).toEqual([]);
    expect(textures).toHaveLength(allocations);
  });

  it("draws a solid image larger than any texture without uploading it", () => {
    const { canvas, textures, draws, uploads } = recordingCanvas();
    const renderer = new WebGL2AssRenderer({ canvas, width: 1920, height: 1080, uploadMode: "direct" });

    renderer.render(shapeHeap(100_000, 80_000, 0), layout, nodePtr, 1);
    expect(uploads()).toBe(0);
    expect(draws).toEqual([1]);
    expect(Math.max(...textures.map(({ width, height }) => Math.max(width, height)))).toBeLessThanOrEqual(4096);
  });
});
