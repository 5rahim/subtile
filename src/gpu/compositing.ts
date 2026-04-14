export interface RgbaByteColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

export type PremultipliedRgbaByteColor = RgbaByteColor;

const byteMax = 255;

export function unpackAssColorBytes(color: number): RgbaByteColor {
  return {
    r: (color >>> 24) & 0xff,
    g: (color >>> 16) & 0xff,
    b: (color >>> 8) & 0xff,
    a: color & 0xff,
  };
}

export function assMaskSourceAlpha(mask: number, assAlpha: number): number {
  return divideByteProduct(clampByte(mask) * (byteMax - clampByte(assAlpha)));
}

export function assColorToPremultipliedSource(color: number, mask: number): PremultipliedRgbaByteColor {
  const source = unpackAssColorBytes(color);
  const alpha = assMaskSourceAlpha(mask, source.a);

  return {
    r: divideByteProduct(source.r * alpha),
    g: divideByteProduct(source.g * alpha),
    b: divideByteProduct(source.b * alpha),
    a: alpha,
  };
}

export function compositeAssImagePixel(
  destination: PremultipliedRgbaByteColor,
  color: number,
  mask: number,
): PremultipliedRgbaByteColor {
  const source = assColorToPremultipliedSource(color, mask);
  const inverseAlpha = byteMax - source.a;

  return {
    r: clampByte(source.r + divideByteProduct(clampByte(destination.r) * inverseAlpha)),
    g: clampByte(source.g + divideByteProduct(clampByte(destination.g) * inverseAlpha)),
    b: clampByte(source.b + divideByteProduct(clampByte(destination.b) * inverseAlpha)),
    a: clampByte(source.a + divideByteProduct(clampByte(destination.a) * inverseAlpha)),
  };
}

export function straightToPremultiplied(color: RgbaByteColor): PremultipliedRgbaByteColor {
  const alpha = clampByte(color.a);

  return {
    r: divideByteProduct(clampByte(color.r) * alpha),
    g: divideByteProduct(clampByte(color.g) * alpha),
    b: divideByteProduct(clampByte(color.b) * alpha),
    a: alpha,
  };
}

export function premultipliedToStraight(color: PremultipliedRgbaByteColor): RgbaByteColor {
  const alpha = clampByte(color.a);

  if (alpha === 0) {
    return { r: 0, g: 0, b: 0, a: 0 };
  }

  return {
    r: clampByte(Math.round((clampByte(color.r) * byteMax) / alpha)),
    g: clampByte(Math.round((clampByte(color.g) * byteMax) / alpha)),
    b: clampByte(Math.round((clampByte(color.b) * byteMax) / alpha)),
    a: alpha,
  };
}

function divideByteProduct(value: number): number {
  return Math.trunc((value + 127) / byteMax);
}

function clampByte(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }

  return Math.min(byteMax, Math.max(0, Math.round(value)));
}