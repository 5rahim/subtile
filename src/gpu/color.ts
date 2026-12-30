export type SubtitleColorSpace =
  | "BT601"
  | "BT709"
  | "BT2020"
  | "SMPTE240M"
  | "FCC"
  | "BT601_PC"
  | "BT709_PC"
  | "BT2020_PC"
  | "SMPTE240M_PC"
  | "FCC_PC";

export type VideoColorSpace = "RGB" | "BT601" | "BT709" | "BT2020";

export interface ColorTransform {
  readonly matrix: Float32Array;
  readonly offset: Float32Array;
}

interface LumaCoefficients {
  readonly kr: number;
  readonly kb: number;
}

interface ColorSpec {
  readonly luma: LumaCoefficients;
  readonly fullRange: boolean;
}

// Standard ITU-R / SMPTE / FCC luma weights (non-constant luminance).
const lumaByFamily: Readonly<Record<VideoColorSpace | "SMPTE240M" | "FCC", LumaCoefficients>> = {
  RGB: { kr: 0, kb: 0 },
  BT601: { kr: 0.299, kb: 0.114 },
  BT709: { kr: 0.2126, kb: 0.0722 },
  BT2020: { kr: 0.2627, kb: 0.0593 },
  SMPTE240M: { kr: 0.212, kb: 0.087 },
  FCC: { kr: 0.3, kb: 0.11 },
};

const limitedLumaScale = 219 / 255;
const limitedChromaScale = 224 / 255;
const limitedLumaOrigin = 16 / 255;

export const identityColorMatrix = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
export const identityColorOffset = new Float32Array([0, 0, 0]);
export const identityColorTransform: ColorTransform = {
  matrix: identityColorMatrix,
  offset: identityColorOffset,
};

const transformCache = new Map<string, ColorTransform>();

function parseSubtitleSpec(space: SubtitleColorSpace): ColorSpec {
  const fullRange = space.endsWith("_PC");
  const family = (fullRange ? space.slice(0, -3) : space) as keyof typeof lumaByFamily;
  return { luma: lumaByFamily[family], fullRange };
}

function rgbToYcbcrMatrix({ kr, kb }: LumaCoefficients): readonly number[] {
  const kg = 1 - kr - kb;
  const invCbSpan = 0.5 / (1 - kb);
  const invCrSpan = 0.5 / (1 - kr);
  return [
    kr, kg, kb,
    -kr * invCbSpan, -kg * invCbSpan, 0.5,
    0.5, -kg * invCrSpan, -kb * invCrSpan,
  ];
}

function ycbcrToRgbMatrix({ kr, kb }: LumaCoefficients): readonly number[] {
  const kg = 1 - kr - kb;
  const redSpan = 2 * (1 - kr);
  const blueSpan = 2 * (1 - kb);
  return [
    1, 0, redSpan,
    1, -(blueSpan * kb) / kg, -(redSpan * kr) / kg,
    1, blueSpan, 0,
  ];
}

function buildColorTransform(src: ColorSpec, dst: ColorSpec): ColorTransform {
  const sySrc = src.fullRange ? 1 : limitedLumaScale;
  const scSrc = src.fullRange ? 1 : limitedChromaScale;
  const yOriginSrc = src.fullRange ? 0 : limitedLumaOrigin;

  const syDst = dst.fullRange ? 1 : limitedLumaScale;
  const scDst = dst.fullRange ? 1 : limitedChromaScale;
  const yOriginDst = dst.fullRange ? 0 : limitedLumaOrigin;

  const forward = rgbToYcbcrMatrix(src.luma);
  const inverse = ycbcrToRgbMatrix(dst.luma);
  const channelScale = [sySrc / syDst, scSrc / scDst, scSrc / scDst];

  // Store column-major for WebGL uniformMatrix3fv(..., false, matrix).
  const matrix = new Float32Array(9);
  for (let col = 0; col < 3; col += 1) {
    for (let row = 0; row < 3; row += 1) {
      let acc = 0;
      for (let k = 0; k < 3; k += 1) {
        acc += (inverse[row * 3 + k] ?? 0) * (channelScale[k] ?? 1) * (forward[k * 3 + col] ?? 0);
      }
      matrix[col * 3 + row] = acc;
    }
  }

  const bias = (yOriginSrc - yOriginDst) / syDst;
  const offset = new Float32Array([bias, bias, bias]);
  return { matrix, offset };
}

export function unpackAssColor(color: number, target = new Float32Array(4)): Float32Array {
  target[0] = ((color >>> 24) & 0xff) / 255;
  target[1] = ((color >>> 16) & 0xff) / 255;
  target[2] = ((color >>> 8) & 0xff) / 255;
  target[3] = (color & 0xff) / 255;
  return target;
}

export function colorTransformFor(
  subtitleColorSpace?: SubtitleColorSpace | null,
  videoColorSpace?: VideoColorSpace | null,
  fullRange = false,
): ColorTransform {
  if (!subtitleColorSpace || !videoColorSpace || videoColorSpace === "RGB") {
    return identityColorTransform;
  }

  const srcSpec = parseSubtitleSpec(subtitleColorSpace);
  const dstSpec: ColorSpec = { luma: lumaByFamily[videoColorSpace], fullRange };

  if (srcSpec.luma === dstSpec.luma && srcSpec.fullRange === dstSpec.fullRange) {
    return identityColorTransform;
  }

  const cacheKey = `${subtitleColorSpace}>${videoColorSpace}:${fullRange ? "1" : "0"}`;
  const cached = transformCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const computed = buildColorTransform(srcSpec, dstSpec);
  transformCache.set(cacheKey, computed);
  return computed;
}

export function colorMatrixFor(subtitleColorSpace?: SubtitleColorSpace | null, videoColorSpace?: VideoColorSpace | null): Float32Array {
  return colorTransformFor(subtitleColorSpace, videoColorSpace, false).matrix;
}

export function subtitleColorSpaceFromLibass(value: number): SubtitleColorSpace | null {
  switch (value) {
    case 1:
    case 3:
      return "BT601";
    case 4:
      return "BT601_PC";
    case 5:
      return "BT709";
    case 6:
      return "BT709_PC";
    case 7:
      return "SMPTE240M";
    case 8:
      return "SMPTE240M_PC";
    case 9:
      return "FCC";
    case 10:
      return "FCC_PC";
    default:
      return null;
  }
}
