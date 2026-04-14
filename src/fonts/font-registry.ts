import type { RendererFontAttachment } from "../worker/protocol";

export interface FontRegistryEntry {
  readonly name: string;
  readonly data: ArrayBuffer | ArrayBufferView;
  readonly aliases?: readonly string[];
}

export interface FontRegistrySelection {
  readonly requested: readonly string[];
  readonly attachments: readonly RendererFontAttachment[];
  readonly missing: readonly string[];
}

interface StoredFont {
  readonly canonicalName: string;
  readonly data: ArrayBuffer;
}

export class FontRegistry {
  readonly #fonts = new Map<string, StoredFont>();

  addFont(entry: FontRegistryEntry): void {
    const data = cloneBinarySource(entry.data);
    const embeddedNames = extractEmbeddedFontNames(data);
    const resolvedName = embeddedNames[0] ?? entry.name.trim();
    const canonicalName = normalizeFontName(resolvedName);

    if (!canonicalName) {
      throw new Error("font name must not be empty");
    }

    const storedFont: StoredFont = { canonicalName: resolvedName, data };
    const aliases = new Set<string>([entry.name, ...embeddedNames, ...(entry.aliases ?? [])]);

    for (const alias of aliases) {
      const normalizedAlias = normalizeFontName(alias);

      if (normalizedAlias) {
        this.#fonts.set(normalizedAlias, storedFont);
      }
    }
  }

  addFonts(entries: readonly FontRegistryEntry[]): void {
    for (const entry of entries) {
      this.addFont(entry);
    }
  }

  hasFont(name: string): boolean {
    return this.#fonts.has(normalizeFontName(name));
  }

  attachmentsForAss(ass: string): RendererFontAttachment[] {
    return this.selectForAss(ass).attachments.slice();
  }

  attachmentsForFontNames(fontNames: Iterable<string>): RendererFontAttachment[] {
    return this.selectForFontNames(fontNames).attachments.slice();
  }

  missingFontNamesForAss(ass: string): string[] {
    return this.selectForAss(ass).missing.slice();
  }

  selectForAss(ass: string): FontRegistrySelection {
    return this.selectForFontNames(extractAssFontNames(ass));
  }

  selectForFontNames(fontNames: Iterable<string>): FontRegistrySelection {
    const seen = new Set<StoredFont>();
    const seenMissing = new Set<string>();
    const requested: string[] = [];
    const attachments: RendererFontAttachment[] = [];
    const missing: string[] = [];

    for (const fontName of fontNames) {
      const normalizedName = normalizeFontName(fontName);
      const font = this.#fonts.get(normalizedName);

      if (normalizedName) {
        requested.push(fontName);
      }

      if (!font) {
        if (normalizedName && !seenMissing.has(normalizedName)) {
          seenMissing.add(normalizedName);
          missing.push(fontName);
        }
        continue;
      }

      if (seen.has(font)) {
        continue;
      }

      seen.add(font);
      attachments.push({ name: font.canonicalName, data: font.data.slice(0) });
    }

    return { requested, attachments, missing };
  }
}

export function extractAssFontNames(ass: string): string[] {
  const fontNames = new Set<string>();
  let section = "";
  let styleFormat: readonly string[] = [];
  let eventFormat: readonly string[] = [];

  for (const rawLine of ass.split(/\r\n|\n|\r/u)) {
    const line = rawLine.trim();

    if (!line || line.startsWith(";")) {
      continue;
    }

    const sectionMatch = /^\[([^\]]+)\]$/u.exec(line);

    if (sectionMatch) {
      section = sectionMatch[1]?.trim().toLowerCase() ?? "";
      continue;
    }

    const { key, value } = parseAssKeyValue(line);

    if (!key) {
      continue;
    }

    if (section === "v4+ styles" || section === "v4 styles") {
      if (key === "format") {
        styleFormat = parseFormat(value);
      } else if (key === "style") {
        const fontName = readFormattedField(value, styleFormat, "fontname");

        if (fontName) {
          fontNames.add(fontName);
        }
      }
    } else if (section === "events") {
      if (key === "format") {
        eventFormat = parseFormat(value);
      } else if (key === "dialogue" || key === "comment") {
        const text = readFormattedField(value, eventFormat, "text");

        for (const fontName of extractOverrideFontNames(text)) {
          fontNames.add(fontName);
        }
      }
    }
  }

  return [...fontNames];
}

export function normalizeFontName(value: string): string {
  return value.trim().replace(/^@/u, "").replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
}

function parseAssKeyValue(line: string): { key: string; value: string } {
  const separator = line.indexOf(":");

  if (separator < 0) {
    return { key: "", value: "" };
  }

  return {
    key: line.slice(0, separator).trim().toLowerCase(),
    value: line.slice(separator + 1).trim(),
  };
}

function parseFormat(value: string): string[] {
  return value.split(",").map((field) => field.trim().toLowerCase());
}

function readFormattedField(value: string, format: readonly string[], fieldName: string): string {
  const index = format.indexOf(fieldName);

  if (index < 0) {
    return "";
  }

  return splitAssFields(value, format.length)[index]?.trim() ?? "";
}

function splitAssFields(value: string, expectedFields: number): string[] {
  const fields = value.split(",");

  if (expectedFields <= 0 || fields.length <= expectedFields) {
    return fields;
  }

  return [...fields.slice(0, expectedFields - 1), fields.slice(expectedFields - 1).join(",")];
}

function extractOverrideFontNames(text: string): string[] {
  const fontNames: string[] = [];
  const overrideBlocks = text.match(/\{[^}]*\}/gu) ?? [];

  for (const block of overrideBlocks) {
    const matches = block.matchAll(/\\fn([^\\}]*)/gu);

    for (const match of matches) {
      const fontName = match[1]?.trim() ?? "";

      if (fontName) {
        fontNames.push(fontName);
      }
    }
  }

  return fontNames;
}

function cloneBinarySource(source: ArrayBuffer | ArrayBufferView): ArrayBuffer {
  if (source instanceof ArrayBuffer) {
    return source.slice(0);
  }

  const bytes = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function extractEmbeddedFontNames(data: ArrayBuffer): string[] {
  const view = new DataView(data);
  const names: string[] = [];
  const seen = new Set<string>();

  if (readTag(view, 0) === "ttcf") {
    const fontCount = safeUint32(view, 8);

    if (fontCount === null) {
      return names;
    }

    for (let index = 0; index < fontCount; index += 1) {
      const offset = safeUint32(view, 12 + index * 4);

      if (offset !== null) {
        collectSfntFontNames(view, offset, seen, names);
      }
    }

    return names;
  }

  collectSfntFontNames(view, 0, seen, names);
  return names;
}

function collectSfntFontNames(view: DataView, sfntOffset: number, seen: Set<string>, names: string[]): void {
  const numTables = safeUint16(view, sfntOffset + 4);

  if (numTables === null) {
    return;
  }

  const tableRecordsOffset = sfntOffset + 12;
  let nameTableOffset = -1;
  let nameTableLength = 0;

  for (let index = 0; index < numTables; index += 1) {
    const recordOffset = tableRecordsOffset + index * 16;

    if (readTag(view, recordOffset) !== "name") {
      continue;
    }

    const offset = safeUint32(view, recordOffset + 8);
    const length = safeUint32(view, recordOffset + 12);

    if (offset === null || length === null) {
      return;
    }

    nameTableOffset = sfntOffset + offset;
    nameTableLength = length;
    break;
  }

  if (nameTableOffset < 0 || !canRead(view, nameTableOffset, nameTableLength)) {
    return;
  }

  const count = safeUint16(view, nameTableOffset + 2);
  const stringStorageOffset = safeUint16(view, nameTableOffset + 4);

  if (count === null || stringStorageOffset === null) {
    return;
  }

  const recordsOffset = nameTableOffset + 6;
  const stringsBase = nameTableOffset + stringStorageOffset;
  const candidates: { readonly priority: number; readonly order: number; readonly value: string }[] = [];

  for (let index = 0; index < count; index += 1) {
    const recordOffset = recordsOffset + index * 12;
    const platformId = safeUint16(view, recordOffset);
    const nameId = safeUint16(view, recordOffset + 6);
    const length = safeUint16(view, recordOffset + 8);
    const offset = safeUint16(view, recordOffset + 10);

    if (platformId === null || nameId === null || length === null || offset === null) {
      continue;
    }

    const priority = namePriority(nameId);

    if (priority === null) {
      continue;
    }

    const value = decodeFontName(view, stringsBase + offset, length, platformId);

    if (value) {
      candidates.push({ priority, order: index, value });
    }
  }

  candidates.sort((left, right) => left.priority - right.priority || left.order - right.order);

  for (const candidate of candidates) {
    if (seen.has(candidate.value)) {
      continue;
    }

    seen.add(candidate.value);
    names.push(candidate.value);
  }
}

function namePriority(nameId: number): number | null {
  switch (nameId) {
    case 16:
      return 0;
    case 1:
      return 1;
    case 4:
      return 2;
    case 6:
      return 3;
    case 17:
      return 4;
    case 2:
      return 5;
    default:
      return null;
  }
}

function decodeFontName(view: DataView, byteOffset: number, length: number, platformId: number): string {
  if (!canRead(view, byteOffset, length) || length === 0) {
    return "";
  }

  if (platformId === 0 || platformId === 3) {
    let value = "";

    for (let index = 0; index + 1 < length; index += 2) {
      value += String.fromCharCode(view.getUint16(byteOffset + index, false));
    }

    return collapseWhitespace(value);
  }

  let value = "";

  for (let index = 0; index < length; index += 1) {
    value += String.fromCharCode(view.getUint8(byteOffset + index));
  }

  return collapseWhitespace(value);
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function readTag(view: DataView, byteOffset: number): string {
  if (!canRead(view, byteOffset, 4)) {
    return "";
  }

  return String.fromCharCode(
    view.getUint8(byteOffset),
    view.getUint8(byteOffset + 1),
    view.getUint8(byteOffset + 2),
    view.getUint8(byteOffset + 3),
  );
}

function safeUint16(view: DataView, byteOffset: number): number | null {
  return canRead(view, byteOffset, 2) ? view.getUint16(byteOffset, false) : null;
}

function safeUint32(view: DataView, byteOffset: number): number | null {
  return canRead(view, byteOffset, 4) ? view.getUint32(byteOffset, false) : null;
}

function canRead(view: DataView, byteOffset: number, length: number): boolean {
  return byteOffset >= 0 && length >= 0 && byteOffset + length <= view.byteLength;
}