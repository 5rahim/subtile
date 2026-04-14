import type { WasmHeap } from "./memory";

export interface AssImageLayout {
  readonly structSize: number;
  readonly pointerSize: number;
  readonly w: number;
  readonly h: number;
  readonly stride: number;
  readonly bitmap: number;
  readonly color: number;
  readonly dstX: number;
  readonly dstY: number;
  readonly next: number;
  readonly type: number;
}

export interface AssEventLayout {
  readonly structSize: number;
  readonly start: number;
  readonly duration: number;
  readonly readOrder: number;
  readonly layer: number;
  readonly style: number;
  readonly name: number;
  readonly marginL: number;
  readonly marginR: number;
  readonly marginV: number;
  readonly effect: number;
  readonly text: number;
}

export interface AssStyleLayout {
  readonly structSize: number;
  readonly name: number;
  readonly fontName: number;
  readonly fontSize: number;
  readonly primaryColour: number;
  readonly secondaryColour: number;
  readonly outlineColour: number;
  readonly backColour: number;
  readonly bold: number;
  readonly italic: number;
  readonly underline: number;
  readonly strikeOut: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly spacing: number;
  readonly angle: number;
  readonly borderStyle: number;
  readonly outline: number;
  readonly shadow: number;
  readonly alignment: number;
  readonly marginL: number;
  readonly marginR: number;
  readonly marginV: number;
  readonly encoding: number;
  readonly treatFontnameAsPattern: number;
  readonly blur: number;
  readonly justify: number;
}

export interface AssTrackLayout {
  readonly structSize: number;
  readonly nStyles: number;
  readonly nEvents: number;
  readonly styles: number;
  readonly events: number;
  readonly trackType: number;
  readonly playResX: number;
  readonly playResY: number;
  readonly timer: number;
  readonly wrapStyle: number;
  readonly scaledBorderAndShadow: number;
  readonly kerning: number;
  readonly language: number;
  readonly ycbcrMatrix: number;
  readonly defaultStyle: number;
  readonly layoutResX: number;
  readonly layoutResY: number;
}

const imageLayoutFields = ["structSize", "pointerSize", "w", "h", "stride", "bitmap", "color", "dstX", "dstY", "next", "type"] as const;
const eventLayoutFields = ["structSize", "start", "duration", "readOrder", "layer", "style", "name", "marginL", "marginR", "marginV", "effect", "text"] as const;
const styleLayoutFields = ["structSize", "name", "fontName", "fontSize", "primaryColour", "secondaryColour", "outlineColour", "backColour", "bold", "italic", "underline", "strikeOut", "scaleX", "scaleY", "spacing", "angle", "borderStyle", "outline", "shadow", "alignment", "marginL", "marginR", "marginV", "encoding", "treatFontnameAsPattern", "blur", "justify"] as const;
const trackLayoutFields = ["structSize", "nStyles", "nEvents", "styles", "events", "trackType", "playResX", "playResY", "timer", "wrapStyle", "scaledBorderAndShadow", "kerning", "language", "ycbcrMatrix", "defaultStyle", "layoutResX", "layoutResY"] as const;

export function readUint32Layout<T extends readonly string[]>(
  heap: WasmHeap,
  fields: T,
  fill: (ptr: number, byteLength: number) => number,
): Record<T[number], number> {
  const byteLength = fields.length * Uint32Array.BYTES_PER_ELEMENT;

  return heap.withBytes(new Uint8Array(byteLength), ({ ptr }) => {
    if (fill(ptr, byteLength) !== 1) {
      throw new Error("native layout query failed");
    }

    const view = heap.dataView;
    const result = {} as Record<T[number], number>;

    for (let index = 0; index < fields.length; index += 1) {
      const field = fields[index] as T[number];
      result[field] = view.getUint32(ptr + index * Uint32Array.BYTES_PER_ELEMENT, true);
    }

    return result;
  });
}

export function readAssImageLayout(heap: WasmHeap, fill: (ptr: number, byteLength: number) => number): AssImageLayout {
  return readUint32Layout(heap, imageLayoutFields, fill);
}

export function readAssEventLayout(heap: WasmHeap, fill: (ptr: number, byteLength: number) => number): AssEventLayout {
  return readUint32Layout(heap, eventLayoutFields, fill);
}

export function readAssStyleLayout(heap: WasmHeap, fill: (ptr: number, byteLength: number) => number): AssStyleLayout {
  return readUint32Layout(heap, styleLayoutFields, fill);
}

export function readAssTrackLayout(heap: WasmHeap, fill: (ptr: number, byteLength: number) => number): AssTrackLayout {
  return readUint32Layout(heap, trackLayoutFields, fill);
}
