export type FontSourceBytes = string | ArrayBuffer | Uint8Array;

export interface FontSubsetDescriptor {
  readonly src: FontSourceBytes;
  readonly unicodeRange?: string;
  readonly scripts?: readonly string[];
}

export type AvailableFontEntry = FontSourceBytes | FontSubsetDescriptor | readonly FontSubsetDescriptor[];

export interface UnicodeRange {
  readonly start: number;
  readonly end: number;
}

const scriptRanges: Readonly<Record<string, readonly UnicodeRange[]>> = {
  latn: [
    { start: 0x0000, end: 0x024f },
    { start: 0x1e00, end: 0x1eff },
  ],
  cyrl: [{ start: 0x0400, end: 0x052f }],
  grek: [{ start: 0x0370, end: 0x03ff }],
  arab: [
    { start: 0x0600, end: 0x06ff },
    { start: 0x0750, end: 0x077f },
  ],
  hebr: [{ start: 0x0590, end: 0x05ff }],
  thai: [{ start: 0x0e00, end: 0x0e7f }],
  hira: [{ start: 0x3040, end: 0x309f }],
  kana: [{ start: 0x30a0, end: 0x30ff }],
  hani: [
    { start: 0x3400, end: 0x4dbf },
    { start: 0x4e00, end: 0x9fff },
    { start: 0xf900, end: 0xfaff },
  ],
  hang: [
    { start: 0x1100, end: 0x11ff },
    { start: 0x3130, end: 0x318f },
    { start: 0xac00, end: 0xd7af },
  ],
  cjk: [
    { start: 0x3000, end: 0x30ff },
    { start: 0x3400, end: 0x4dbf },
    { start: 0x4e00, end: 0x9fff },
    { start: 0xac00, end: 0xd7af },
    { start: 0xff00, end: 0xffef },
  ],
  jp: [
    { start: 0x3000, end: 0x30ff },
    { start: 0x4e00, end: 0x9fff },
  ],
  kr: [
    { start: 0x1100, end: 0x11ff },
    { start: 0x3130, end: 0x318f },
    { start: 0xac00, end: 0xd7af },
  ],
};

export function normalizeFontSource(entry: AvailableFontEntry): readonly FontSubsetDescriptor[] {
  if (typeof entry === "string" || entry instanceof ArrayBuffer || entry instanceof Uint8Array) {
    return [{ src: entry }];
  }

  if (Array.isArray(entry)) {
    return entry as readonly FontSubsetDescriptor[];
  }

  return [entry as FontSubsetDescriptor];
}

export function parseUnicodeRange(value: string): UnicodeRange[] {
  const ranges: UnicodeRange[] = [];

  for (const part of value.split(",")) {
    const token = part.trim().toUpperCase();
    if (!token.startsWith("U+")) {
      continue;
    }

    const body = token.slice(2);
    const dash = body.indexOf("-");

    if (dash >= 0) {
      const start = Number.parseInt(body.slice(0, dash), 16);
      const end = Number.parseInt(body.slice(dash + 1), 16);
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
        ranges.push({ start, end });
      }
      continue;
    }

    if (body.includes("?")) {
      const start = Number.parseInt(body.replaceAll("?", "0"), 16);
      const end = Number.parseInt(body.replaceAll("?", "F"), 16);
      if (Number.isFinite(start) && Number.isFinite(end)) {
        ranges.push({ start, end });
      }
      continue;
    }

    const cp = Number.parseInt(body, 16);
    if (Number.isFinite(cp)) {
      ranges.push({ start: cp, end: cp });
    }
  }

  return ranges;
}

export function collectCodepoints(text: string): Set<number> {
  const points = new Set<number>();

  for (let i = 0; i < text.length; i += 1) {
    const cp = text.codePointAt(i);
    if (cp !== undefined) {
      points.add(cp);
      if (cp > 0xffff) {
        i += 1;
      }
    }
  }

  return points;
}

export function matchFontSubsets(
  entry: AvailableFontEntry,
  codepoints: ReadonlySet<number>,
): FontSubsetDescriptor[] {
  const descriptors = normalizeFontSource(entry);

  if (descriptors.length <= 1 || codepoints.size === 0) {
    return descriptors.slice();
  }

  const matched: FontSubsetDescriptor[] = [];

  for (const desc of descriptors) {
    if (!desc.unicodeRange && (!desc.scripts || desc.scripts.length === 0)) {
      matched.push(desc);
      continue;
    }

    let hit = false;

    if (desc.unicodeRange) {
      const ranges = parseUnicodeRange(desc.unicodeRange);
      for (const cp of codepoints) {
        if (ranges.some((r) => cp >= r.start && cp <= r.end)) {
          hit = true;
          break;
        }
      }
    }

    if (!hit && desc.scripts) {
      for (const script of desc.scripts) {
        const ranges = scriptRanges[script.trim().toLowerCase()];
        if (!ranges) {
          hit = true;
          break;
        }
        for (const cp of codepoints) {
          if (ranges.some((r) => cp >= r.start && cp <= r.end)) {
            hit = true;
            break;
          }
        }
        if (hit) {
          break;
        }
      }
    }

    if (hit) {
      matched.push(desc);
    }
  }

  if (matched.length > 0) {
    return matched;
  }
  const first = descriptors[0];
  return first ? [first] : [];
}
