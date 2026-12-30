import { describe, expect, it } from "vitest";
import { extractAssFontNames, FontRegistry, normalizeFontName } from "../src";

const sampleAss = `[Script Info]
ScriptType: v4.00+

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour
Style: Default, Vesta, 48, &H00FFFFFF
Style: Signs, @Noto Sans CJK JP, 36, &H00FFFFFF

[Events]
Format: Layer, Start, End, Style, Text
Dialogue: 0,0:00:01.00,0:00:04.00,Default,{\\fnComic Sans MS\\b1}hello, still text
Comment: 0,0:00:02.00,0:00:03.00,Signs,{\\fn  }ignored
`;

describe("ASS font extraction", () => {
  it("extracts style font names and inline override fonts", () => {
    expect(extractAssFontNames(sampleAss)).toEqual(["Vesta", "@Noto Sans CJK JP", "Comic Sans MS"]);
  });

  it("normalizes aliases without losing vertical font matches", () => {
    expect(normalizeFontName("  @Noto   Sans CJK JP ")).toBe("notosanscjkjp");
  });

  it("normalizes separator-only filename differences", () => {
    expect(normalizeFontName("FOT TsukuCOldMinPr6NR")).toBe(normalizeFontName("FOT-TsukuCOldMin Pr6N R"));
    expect(normalizeFontName("RoughFlowers")).toBe(normalizeFontName("Rough Flowers"));
  });
});

describe("font registry", () => {
  it("returns only attachments requested by a track", () => {
    const registry = new FontRegistry();
    registry.addFonts([
      { name: "Vesta", data: new Uint8Array([1, 2, 3]).buffer },
      { name: "Noto Sans CJK JP", aliases: ["@Noto Sans CJK JP"], data: new Uint8Array([4, 5]).buffer },
      { name: "Unused", data: new Uint8Array([9]).buffer },
    ]);

    const attachments = registry.attachmentsForAss(sampleAss);

    expect(attachments.map((font) => font.name)).toEqual(["Vesta", "Noto Sans CJK JP"]);
    expect(attachments.map((font) => Array.from(new Uint8Array(font.data)))).toEqual([[1, 2, 3], [4, 5]]);
  });

  it("reports requested fonts that have no registered attachment", () => {
    const registry = new FontRegistry();
    registry.addFont({ name: "Vesta", data: new Uint8Array([1]).buffer });

    const selection = registry.selectForAss(sampleAss);

    expect(selection.requested).toEqual(["Vesta", "@Noto Sans CJK JP", "Comic Sans MS"]);
    expect(selection.attachments.map((font) => font.name)).toEqual(["Vesta"]);
    expect(selection.missing).toEqual(["@Noto Sans CJK JP", "Comic Sans MS"]);
    expect(registry.missingFontNamesForAss(sampleAss)).toEqual(["@Noto Sans CJK JP", "Comic Sans MS"]);
  });

  it("clones returned buffers so registry entries survive transfer", () => {
    const registry = new FontRegistry();
    const source = new Uint8Array([7, 8, 9]).buffer;
    registry.addFont({ name: "Demo", data: source });

    const first = registry.attachmentsForFontNames(["Demo"])[0];
    const second = registry.attachmentsForFontNames(["Demo"])[0];

    expect(first?.data).not.toBe(second?.data);
    expect(second).toBeDefined();

    if (!second) {
      throw new Error("expected registry to return demo font");
    }

    expect(Array.from(new Uint8Array(second.data))).toEqual([7, 8, 9]);
  });

  it("matches embedded font families when file names are opaque", () => {
    const registry = new FontRegistry();
    registry.addFont({
      name: "FRABK",
      aliases: ["FRABK.TTF"],
      data: buildSfntFont([
        [1, "Franklin Gothic Book"],
        [4, "Franklin Gothic Book Regular"],
      ]),
    });

    const attachment = registry.attachmentsForFontNames(["Franklin Gothic Book"])[0];

    expect(registry.hasFont("FRABK")).toBe(true);
    expect(registry.hasFont("Franklin Gothic Book")).toBe(true);
    expect(attachment?.name).toBe("Franklin Gothic Book");
  });

  it("does not allow a fallback alias to overwrite an explicitly registered font", () => {
    const registry = new FontRegistry();
    registry.addFont({ name: "Arial", data: new Uint8Array([1, 2, 3]) });
    registry.addFont({ name: "Noto Sans", aliases: ["Arial"], data: new Uint8Array([9, 9, 9]) });

    const attachment = registry.attachmentsForFontNames(["Arial"])[0];
    expect(attachment?.name).toBe("Arial");
    expect(Array.from(new Uint8Array(attachment?.data ?? new ArrayBuffer(0)))).toEqual([1, 2, 3]);
  });
});

function buildSfntFont(names: readonly (readonly [number, string])[]): ArrayBuffer {
  const encodedNames = names.map(([nameId, value]) => ({ nameId, bytes: encodeUtf16Be(value) }));
  const stringStorageOffset = 6 + encodedNames.length * 12;
  const nameTableLength = stringStorageOffset + encodedNames.reduce((total, entry) => total + entry.bytes.byteLength, 0);
  const buffer = new ArrayBuffer(12 + 16 + nameTableLength);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  view.setUint32(0, 0x00010000, false);
  view.setUint16(4, 1, false);
  view.setUint16(6, 16, false);
  view.setUint16(8, 0, false);
  view.setUint16(10, 0, false);
  writeTag(bytes, 12, "name");
  view.setUint32(20, 28, false);
  view.setUint32(24, nameTableLength, false);

  const tableOffset = 28;
  view.setUint16(tableOffset, 0, false);
  view.setUint16(tableOffset + 2, encodedNames.length, false);
  view.setUint16(tableOffset + 4, stringStorageOffset, false);

  let stringOffset = 0;
  for (const [index, entry] of encodedNames.entries()) {
    const recordOffset = tableOffset + 6 + index * 12;
    view.setUint16(recordOffset, 3, false);
    view.setUint16(recordOffset + 2, 1, false);
    view.setUint16(recordOffset + 4, 0x0409, false);
    view.setUint16(recordOffset + 6, entry.nameId, false);
    view.setUint16(recordOffset + 8, entry.bytes.byteLength, false);
    view.setUint16(recordOffset + 10, stringOffset, false);
    bytes.set(entry.bytes, tableOffset + stringStorageOffset + stringOffset);
    stringOffset += entry.bytes.byteLength;
  }

  return buffer;
}

function encodeUtf16Be(value: string): Uint8Array {
  const bytes = new Uint8Array(value.length * 2);

  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);

    bytes[index * 2] = codeUnit >> 8;
    bytes[index * 2 + 1] = codeUnit & 0xff;
  }

  return bytes;
}

function writeTag(bytes: Uint8Array, offset: number, tag: string): void {
  for (let index = 0; index < tag.length; index += 1) {
    bytes[offset + index] = tag.charCodeAt(index);
  }
}