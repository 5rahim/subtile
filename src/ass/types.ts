export interface SubtileEvent {
  readonly startMs: number;
  readonly durationMs: number;
  readonly readOrder: number;
  readonly layer: number;
  readonly styleIndex: number;
  readonly marginLeft: number;
  readonly marginRight: number;
  readonly marginVertical: number;
  readonly name: string;
  readonly effect: string;
  readonly text: string;
}

export type SubtileEventPatch = Partial<SubtileEvent>;

export interface SubtileStyle {
  readonly name: string;
  readonly fontFamily: string;
  readonly fontSize: number;
  readonly primaryColor: number;
  readonly secondaryColor: number;
  readonly outlineColor: number;
  readonly backColor: number;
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
  readonly marginLeft: number;
  readonly marginRight: number;
  readonly marginVertical: number;
  readonly encoding: number;
  readonly treatFontNameAsPattern: number;
  readonly blur: number;
  readonly justify: number;
}

export type SubtileStylePatch = Partial<SubtileStyle>;
