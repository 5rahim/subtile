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
    const primaryNames = new Set<string>([entry.name, ...embeddedNames]);

    for (const primary of primaryNames) {
      const normalizedPrimary = normalizeFontName(primary);

      if (normalizedPrimary) {
        this.#fonts.set(normalizedPrimary, storedFont);
      }
    }

    for (const alias of entry.aliases ?? []) {
      const normalizedAlias = normalizeFontName(alias);

      if (normalizedAlias && !this.#fonts.has(normalizedAlias)) {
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
  const len = ass.length;
  let styleFontNameIndex = -1;
  let styleFieldCount = 0;
  let pos = 0;
  let section = 0; // 0: other, 1: styles, 2: events

  while (pos < len) {
    let lfPos = ass.indexOf("\n", pos);
    if (lfPos < 0) {
      lfPos = len;
    }

    let lineEnd = lfPos;
    if (lineEnd > pos && ass.charCodeAt(lineEnd - 1) === 13) {
      lineEnd -= 1;
    }

    const nextPos = lfPos + 1;
    let start = pos;
    let end = lineEnd;
    pos = nextPos;

    while (start < end && isAssWhitespace(ass.charCodeAt(start))) {
      start += 1;
    }
    while (end > start && isAssWhitespace(ass.charCodeAt(end - 1))) {
      end -= 1;
    }
    if (start >= end || ass.charCodeAt(start) === 59 /* ; */) {
      continue;
    }

    const first = ass.charCodeAt(start);
    if (first === 91 /* [ */ && ass.charCodeAt(end - 1) === 93 /* ] */) {
      const header = ass.slice(start + 1, end - 1).trim().toLowerCase();
      section = header === "v4+ styles" || header === "v4 styles" ? 1 : header === "events" ? 2 : 0;
      continue;
    }

    if (section === 1) {
      const colon = ass.indexOf(":", start);
      if (colon < 0 || colon >= end) {
        continue;
      }
      let keyEnd = colon;
      while (keyEnd > start && isAssWhitespace(ass.charCodeAt(keyEnd - 1))) {
        keyEnd -= 1;
      }
      const keyLen = keyEnd - start;
      let valStart = colon + 1;
      while (valStart < end && isAssWhitespace(ass.charCodeAt(valStart))) {
        valStart += 1;
      }
      if (keyLen === 6 && startsWithIgnoreCase(ass, start, "format")) {
        const format = parseFormat(ass.slice(valStart, end));
        styleFieldCount = format.length;
        styleFontNameIndex = format.indexOf("fontname");
      } else if (keyLen === 5 && startsWithIgnoreCase(ass, start, "style") && styleFontNameIndex >= 0) {
        const fontName = sliceCsvField(ass, valStart, end, styleFontNameIndex, styleFieldCount);
        if (fontName) {
          fontNames.add(fontName);
        }
      }
      continue;
    }

    if (section === 2) {
      // Scan the Events section for \fn tags up to the next section header.
      let eventsEnd = len;
      let searchSec = ass.indexOf("\n[", start);
      while (searchSec >= 0 && searchSec < len) {
        const secEnd = ass.indexOf("\n", searchSec + 1);
        const rawEnd = secEnd < 0 ? len : secEnd;
        const sStart = searchSec + 1;
        let sEnd = rawEnd > sStart && ass.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
        while (sEnd > sStart && isAssWhitespace(ass.charCodeAt(sEnd - 1))) {
          sEnd -= 1;
        }
        if (sEnd > sStart && ass.charCodeAt(sEnd - 1) === 93 /* ] */) {
          eventsEnd = searchSec;
          break;
        }
        searchSec = secEnd < 0 ? -1 : ass.indexOf("\n[", secEnd);
      }

      if (ass.includes("\r", start) && !ass.includes("\n", start)) {
        // Pure bare-CR fallback
        const lines = ass.slice(start, eventsEnd).split("\r");
        for (const rawLine of lines) {
          const trimmed = rawLine.trim();
          const low = trimmed.slice(0, 9).toLowerCase();
          if (low.startsWith("dialogue:") || low.startsWith("comment:")) {
            collectOverrideFontNames(trimmed, 0, trimmed.length, fontNames);
          }
        }
      } else {
        let fnPos = ass.indexOf("\\fn", start);
        while (fnPos >= 0 && fnPos < eventsEnd) {
          const openBrace = ass.lastIndexOf("{", fnPos);
          const closeBrace = ass.lastIndexOf("}", fnPos);
          if (openBrace > closeBrace && openBrace >= start) {
            const lineStart = ass.lastIndexOf("\n", openBrace) + 1;
            let ls = lineStart;
            while (ls < openBrace && isAssWhitespace(ass.charCodeAt(ls))) {
              ls += 1;
            }
            if (startsWithIgnoreCase(ass, ls, "dialogue:") || startsWithIgnoreCase(ass, ls, "comment:")) {
              const blockClose = ass.indexOf("}", fnPos + 3);
              const blockEnd = blockClose >= 0 && blockClose < eventsEnd ? blockClose : eventsEnd;
              let nameStart = fnPos + 3;
              let nameEnd = nameStart;
              while (nameEnd < blockEnd) {
                const ch = ass.charCodeAt(nameEnd);
                if (ch === 92 /* \ */ || ch === 10 /* \n */ || ch === 13 /* \r */) {
                  break;
                }
                nameEnd += 1;
              }
              while (nameStart < nameEnd && isAssWhitespace(ass.charCodeAt(nameStart))) {
                nameStart += 1;
              }
              while (nameEnd > nameStart && isAssWhitespace(ass.charCodeAt(nameEnd - 1))) {
                nameEnd -= 1;
              }
              if (nameStart < nameEnd) {
                fontNames.add(ass.slice(nameStart, nameEnd));
              }
              fnPos = ass.indexOf("\\fn", nameEnd);
              continue;
            }
          }
          fnPos = ass.indexOf("\\fn", fnPos + 3);
        }
      }

      if (eventsEnd >= len) {
        break;
      }
      pos = eventsEnd + 1;
      section = 0;
    }
  }

  return [...fontNames];
}

export function normalizeFontName(value: string): string {
  return value.trim().replace(/^@/u, "").replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
}

function isAssWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 13 || code === 10 || code === 11 || code === 12 || code === 0xa0 || code === 0xfeff;
}

function startsWithIgnoreCase(source: string, offset: number, lowerTarget: string): boolean {
  for (let i = 0; i < lowerTarget.length; i += 1) {
    const ch = source.charCodeAt(offset + i);
    const lower = ch >= 65 && ch <= 90 ? ch + 32 : ch;
    if (lower !== lowerTarget.charCodeAt(i)) {
      return false;
    }
  }
  return true;
}

function parseFormat(value: string): string[] {
  return value.split(",").map((field) => field.trim().toLowerCase());
}

function findCsvFieldRange(
  source: string,
  start: number,
  end: number,
  targetIndex: number,
  expectedFields: number,
): [number, number] | null {
  let fieldStart = start;
  for (let index = 0; index < targetIndex; index += 1) {
    const comma = source.indexOf(",", fieldStart);
    if (comma < 0 || comma >= end) {
      return null;
    }
    fieldStart = comma + 1;
  }

  if (expectedFields > 0 && targetIndex === expectedFields - 1) {
    return [fieldStart, end];
  }

  const nextComma = source.indexOf(",", fieldStart);
  const fieldEnd = nextComma >= 0 && nextComma < end ? nextComma : end;
  return [fieldStart, fieldEnd];
}

function sliceCsvField(source: string, start: number, end: number, targetIndex: number, expectedFields: number): string {
  const range = findCsvFieldRange(source, start, end, targetIndex, expectedFields);
  if (!range) {
    return "";
  }
  let s = range[0];
  let e = range[1];
  while (s < e && isAssWhitespace(source.charCodeAt(s))) {
    s += 1;
  }
  while (e > s && isAssWhitespace(source.charCodeAt(e - 1))) {
    e -= 1;
  }
  return s < e ? source.slice(s, e) : "";
}

function collectOverrideFontNames(source: string, start: number, end: number, out: Set<string>): void {
  let pos = source.indexOf("{", start);
  while (pos >= 0 && pos < end) {
    const close = source.indexOf("}", pos + 1);
    const blockEnd = close >= 0 && close < end ? close : end;
    let fnPos = source.indexOf("\\fn", pos + 1);
    while (fnPos >= 0 && fnPos < blockEnd) {
      let nameStart = fnPos + 3;
      let nameEnd = nameStart;
      while (nameEnd < blockEnd && source.charCodeAt(nameEnd) !== 92 /* \ */) {
        nameEnd += 1;
      }
      while (nameStart < nameEnd && isAssWhitespace(source.charCodeAt(nameStart))) {
        nameStart += 1;
      }
      while (nameEnd > nameStart && isAssWhitespace(source.charCodeAt(nameEnd - 1))) {
        nameEnd -= 1;
      }
      if (nameStart < nameEnd) {
        out.add(source.slice(nameStart, nameEnd));
      }
      fnPos = source.indexOf("\\fn", nameEnd);
    }
    if (close < 0 || close >= end) {
      break;
    }
    pos = source.indexOf("{", close + 1);
  }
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