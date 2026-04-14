export type SubtitleColorSpace = "BT601" | "BT709" | "SMPTE240M" | "FCC";
export type VideoColorSpace = "RGB" | "BT601" | "BT709";

export const identityColorMatrix = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);

const colorMatrixConversionMap = {
  BT601: {
    BT709: new Float32Array([1.0863, 0.0965, -0.01411, -0.0723, 0.8451, -0.0277, -0.0141, 0.0584, 1.0418]),
    BT601: identityColorMatrix,
  },
  BT709: {
    BT601: new Float32Array([0.9137, 0.0784, 0.0079, -0.1049, 1.1722, -0.0671, 0.0096, 0.0322, 0.9582]),
    BT709: identityColorMatrix,
  },
  FCC: {
    BT709: new Float32Array([1.0873, -0.0736, -0.0137, 0.0974, 0.8494, 0.0531, -0.0127, -0.0251, 1.0378]),
    BT601: new Float32Array([1.001, -0.0008, -0.0002, 0.0009, 1.005, -0.006, 0.0013, 0.0027, 0.996]),
  },
  SMPTE240M: {
    BT709: new Float32Array([0.9993, 0.0006, 0.0001, -0.0004, 0.9812, 0.0192, -0.0034, -0.0114, 1.0148]),
    BT601: new Float32Array([0.913, 0.0774, 0.0096, -0.1051, 1.1508, -0.0456, 0.0063, 0.0207, 0.973]),
  },
} satisfies Record<SubtitleColorSpace, Partial<Record<Exclude<VideoColorSpace, "RGB">, Float32Array>>>;

export function unpackAssColor(color: number, target = new Float32Array(4)): Float32Array {
  target[0] = ((color >>> 24) & 0xff) / 255;
  target[1] = ((color >>> 16) & 0xff) / 255;
  target[2] = ((color >>> 8) & 0xff) / 255;
  target[3] = (color & 0xff) / 255;
  return target;
}

export function colorMatrixFor(subtitleColorSpace?: SubtitleColorSpace | null, videoColorSpace?: VideoColorSpace | null): Float32Array {
  if (!subtitleColorSpace || !videoColorSpace || videoColorSpace === "RGB") {
    return identityColorMatrix;
  }

  return colorMatrixConversionMap[subtitleColorSpace][videoColorSpace];
}

export function subtitleColorSpaceFromLibass(value: number): SubtitleColorSpace | null {
  switch (value) {
    case 1:
    case 3:
    case 4:
      return "BT601";
    case 5:
    case 6:
      return "BT709";
    case 7:
    case 8:
      return "SMPTE240M";
    case 9:
    case 10:
      return "FCC";
    default:
      return null;
  }
}
