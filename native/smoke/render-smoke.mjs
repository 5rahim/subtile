import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const rootUrl = new URL("../../", import.meta.url);
const fontPath = chooseFontPath();
const fontFamily = fontPath.includes("DejaVu") ? "DejaVu Sans" : "Arial";
const woff2Path = process.env.SUBTILE_SMOKE_WOFF2 || null;

const variants = [
  { name: "subtile-libass-simd-mt", expectThreads: true },
  { name: "subtile-libass-simd-st", expectThreads: false },
  { name: "subtile-libass-baseline-st", expectThreads: false },
];

const fontBytes = await readFile(fontPath);
const woff2Bytes = woff2Path && existsSync(woff2Path) ? await readFile(woff2Path) : null;

for (const variant of variants) {
  const loaderUrl = new URL(`native/artifacts/${variant.name}.js`, rootUrl);
  const wasmUrl = new URL(`native/artifacts/${variant.name}.wasm`, rootUrl);

  if (!existsSync(fileURLToPath(loaderUrl)) || !existsSync(fileURLToPath(wasmUrl))) {
    throw new Error(`missing artifact for ${variant.name}`);
  }

  if (variant.expectThreads && typeof globalThis.Worker === "undefined") {
    const wasmBytes = await readFile(wasmUrl);
    console.log(
      JSON.stringify({
        variant: variant.name,
        wasmBytes: wasmBytes.byteLength,
        skippedInNode: "built with -sENVIRONMENT=worker (no global Web Worker in Node); verified in browser harness",
      }),
    );
    continue;
  }

  globalThis.self = { location: { href: loaderUrl.href } };
  const [{ default: createSubtileLibass }, wasmBinary] = await Promise.all([
    import(`${loaderUrl.href}?t=${Date.now()}`),
    readFile(wasmUrl),
  ]);

  const messages = [];
  const module = await createSubtileLibass({ wasmBinary, printErr: (message) => messages.push(message) });
  const threadsSupported = module._subtile_renderer_threads_supported() === 1;
  const hasAtlas = module._subtile_renderer_has_frame_atlas?.() === 1;

  if (threadsSupported !== variant.expectThreads) {
    throw new Error(`${variant.name}: expected threadsSupported=${String(variant.expectThreads)}, got ${String(threadsSupported)}`);
  }

  const renderer = module._subtile_renderer_create(640, 360, 0, 0);
  if (!renderer) {
    throw new Error(`${variant.name}: renderer create failed with canvas-only storage size (0,0)`);
  }

  try {
    module._subtile_renderer_set_log_level(renderer, 1);
    const threadCount = module._subtile_renderer_set_thread_count(renderer, variant.expectThreads ? 2 : 1);
    addFont(module, renderer, "Arial", fontBytes);
    module._subtile_renderer_reload_fonts(renderer);

    loadTrack(module, renderer, sampleAss("Arial", 0, 0));
    const imagePtr = module._subtile_renderer_render_frame(renderer, 1.0, 1);
    const imageCount = module._subtile_renderer_last_image_count(renderer);
    const change = module._subtile_renderer_last_change(renderer);

    if (!imagePtr || imageCount <= 0) {
      throw new Error(`${variant.name}: expected non-empty frame`);
    }

    if (hasAtlas) {
      const headerPtr = module._subtile_alloc(12 * 4);
      try {
        const packStatus = module._subtile_renderer_pack_atlas(renderer, imagePtr, 2048, 0, 16, headerPtr);
        const i32 = new Int32Array(module.wasmMemory.buffer, headerPtr, 12);
        if (packStatus !== 1 || i32[1] <= 0 || i32[6] <= 0) {
          throw new Error(`${variant.name}: pack_atlas failed (status=${packStatus}, instances=${i32[1]}, pages=${i32[6]})`);
        }
        const atlasInstances = i32[1];
        const atlasSize = `${i32[4]}x${i32[5]}x${i32[6]}`;
        const dirtyBands = i32[9];
        const repeatStatus = module._subtile_renderer_pack_atlas(renderer, imagePtr, 2048, 0, 16, headerPtr);
        const repeat = new Int32Array(module.wasmMemory.buffer, headerPtr, 12);
        if (repeatStatus !== 1 || repeat[7] !== 0 || repeat[8] !== 0 || repeat[11] !== 1) {
          throw new Error(`${variant.name}: pack_atlas repeat did not reuse static atlas`);
        }
        console.log(
          JSON.stringify({
            variant: variant.name,
            wasmBytes: wasmBinary.byteLength,
            threadsSupported,
            threadCount,
            imageCount,
            change,
            hasAtlas,
            atlasInstances,
            atlasSize,
            dirtyBands,
          }),
        );
      } finally {
        module._subtile_free(headerPtr);
      }
    } else {
      console.log(
        JSON.stringify({
          variant: variant.name,
          wasmBytes: wasmBinary.byteLength,
          threadsSupported,
          threadCount,
          imageCount,
          change,
          hasAtlas,
        }),
      );
    }

    const rgbaStatePtr = module._subtile_alloc(7 * 4);
    try {
      const ok = module._subtile_renderer_composite_rgba_dirty(renderer, imagePtr, 640, 360, 0, 0, rgbaStatePtr);
      const st = new Int32Array(module.wasmMemory.buffer, rgbaStatePtr, 7);
      if (ok !== 1 || st[5] !== 1 || st[3] <= st[1] || st[4] <= st[2]) {
        throw new Error(`${variant.name}: composite_rgba_dirty failed`);
      }
    } finally {
      module._subtile_free(rgbaStatePtr);
    }

    loadTrack(module, renderer, sampleAss(fontFamily, 0, 1));
    module._subtile_renderer_clear_missing_fonts(renderer);
    module._subtile_renderer_render_frame(renderer, 1.0, 1);
    if (module._subtile_renderer_missing_font_count(renderer) !== 0) {
      throw new Error(`${variant.name}: a loaded font was reported as missing`);
    }

    const early = module._subtile_renderer_render_frame(renderer, -0.5, 0);
    if (early || module._subtile_renderer_last_image_count(renderer) !== 0 || module._subtile_renderer_last_change(renderer) === 0) {
      throw new Error(`${variant.name}: a time before the start did not clear the frame`);
    }

    loadTrack(module, renderer, sampleAss("Subtile Absent", 0, 2));
    module._subtile_renderer_render_frame(renderer, 1.0, 1);
    if (module._subtile_renderer_missing_font_count(renderer) !== 1) {
      throw new Error(`${variant.name}: an absent font was not reported as missing`);
    }

    module._subtile_renderer_prune_events(renderer, 10.0);
    if (module._subtile_renderer_event_count(renderer) !== 0) {
      throw new Error(`${variant.name}: prune_events did not clear expired event`);
    }

    const spliceLine = new TextEncoder().encode("Dialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,Spliced line");
    const splicePtr = module._subtile_alloc(spliceLine.byteLength);
    try {
      module.HEAPU8.set(spliceLine, splicePtr);
      const added = module._subtile_renderer_splice_events(renderer, 0, 0, splicePtr, spliceLine.byteLength);
      if (added !== -1 && (added !== 1 || module._subtile_renderer_event_count(renderer) !== 1)) {
        throw new Error(`${variant.name}: splice_events failed (added=${added})`);
      }
    } finally {
      module._subtile_free(splicePtr);
    }

    if (woff2Bytes) {
      addFont(module, renderer, "Liberation Sans", woff2Bytes);
      module._subtile_renderer_reload_fonts(renderer);
      loadTrack(module, renderer, sampleAss("Liberation Sans", 1, 1));
      const woffImg = module._subtile_renderer_render_frame(renderer, 1.0, 1);
      if (!woffImg || module._subtile_renderer_last_image_count(renderer) <= 0) {
        throw new Error(`${variant.name}: WOFF2 font rendered 0 images`);
      }
    }
    module._subtile_renderer_set_log_level(renderer, 4);
    messages.length = 0;
    loadTrack(module, renderer, sampleAss("Arial", 2, 0));
    module._subtile_renderer_set_log_level(renderer, 1);
    if (!messages.some((message) => /^Subtile: Added subtitle file: <memory> \(\d+ styles, 1 events\)$/.test(message))) {
      throw new Error(`${variant.name}: unexpected log output ${JSON.stringify(messages)}`);
    }

    loadTrack(module, renderer, drawingAss(140_000, 80_000));
    const coverPtr = module._subtile_renderer_render_frame(renderer, 1.0, 1);
    const cover = compositeFrame(module, renderer, coverPtr);
    if (cover.width !== 640 || cover.height !== 360 || cover.pixels.some((pixel) => pixel !== 0xff_ff_ff_ff)) {
      throw new Error(`${variant.name}: a huge drawing did not cover the frame (${cover.width}x${cover.height})`);
    }

    loadTrack(module, renderer, drawingAss(640, 360, "\\1a&H80&\\1c&H2060C0&"));
    const glass = compositeFrame(module, renderer, module._subtile_renderer_render_frame(renderer, 1.0, 1));
    const [red, green, blue, alpha] = new Uint8Array(glass.pixels.buffer, 0, 4);
    if (Math.abs(red - 0xc0) > 1 || Math.abs(green - 0x60) > 1 || Math.abs(blue - 0x20) > 1 || alpha !== 127) {
      throw new Error(`${variant.name}: a half-transparent drawing has the color ${red},${green},${blue},${alpha}`);
    }

    for (const tags of ["\\blur3\\be3\\bord0", "\\blur6\\be8\\bord5"]) {
      loadTrack(module, renderer, shapeAss(`\\an5\\pos(320,180)${tags}`, "m 0 0 l 20 0 20 20 0 20"));
      const alpha = frameAlpha(compositeFrame(module, renderer, module._subtile_renderer_render_frame(renderer, 1.0, 1)));
      const mirrored = alpha.every((value, index) => Math.abs(value - alpha[alpha.length - 1 - index]) <= 2);
      if (!mirrored || alpha[180 * 640 + 320] === 0) {
        throw new Error(`${variant.name}: a centered square with ${tags} is not symmetric`);
      }
    }

    loadTrack(module, renderer, shapeAss("\\an7\\pos(-128,-48)\\bord0", "m 0 0 b 1280 0 1280 1280 0 1280"));
    const curve = frameAlpha(compositeFrame(module, renderer, module._subtile_renderer_render_frame(renderer, 1.0, 1)));
    if (curve[639] !== 0 || curve[180 * 640] !== 255) {
      throw new Error(`${variant.name}: a curve that starts on the edge of the visible part was drawn as a rectangle`);
    }

    loadTrack(module, renderer, shapeAss("\\an5\\pos(106,-51)\\org(570,58)\\bord70\\frx-62\\fry-2", "m 0 0 l 45 0 15 43 0 46"));
    const border = frameAlpha(compositeFrame(module, renderer, module._subtile_renderer_render_frame(renderer, 1.0, 1)));
    const borderPixels = border.reduce((total, value) => total + (value === 255 ? 1 : 0), 0);
    if (borderPixels < 4000) {
      throw new Error(`${variant.name}: a tilted border that reaches into the frame covers only ${borderPixels} pixels`);
    }

    loadTrack(module, renderer, rotationAss());
    for (let frame = 0; frame < 100; frame += 1) {
      if (!module._subtile_renderer_render_frame(renderer, frame / 24, 0)) {
        throw new Error(`${variant.name}: rotating text is missing at frame ${frame}`);
      }
    }

    const heapMiB = module.wasmMemory.buffer.byteLength / 2 ** 20;
    if (heapMiB > 96) {
      throw new Error(`${variant.name}: huge drawing and rotating text grew the heap to ${heapMiB} MiB`);
    }

    module._subtile_renderer_set_memory_limits(renderer, 8000, 16);
    let settledBytes = 0;
    for (let index = 0; index < 12_000; index += 1) {
      loadTrack(module, renderer, shapeAss(`\\an5\\pos(${index % 600},${index % 300})\\bord2`, `m 0 0 l ${10 + (index % 50)} 0 ${5 + ((index >> 5) % 50)} ${5 + ((index >> 9) % 40)}`));
      module._subtile_renderer_render_frame(renderer, 1.0, 1);
      if (index === 6_000) settledBytes = module.wasmMemory.buffer.byteLength;
    }
    if (module.wasmMemory.buffer.byteLength > settledBytes) {
      throw new Error(`${variant.name}: the heap kept growing while new drawings replaced old ones`);
    }
  } finally {
    module._subtile_renderer_destroy(renderer);
  }

  const legacyCharsets = [
    { encodingId: 2, character: "\u65e5", code: 0x93fa },
    { encodingId: 3, character: "\u4e00", code: 0xd2bb },
    { encodingId: 4, character: "\u4e00", code: 0xa440 },
    { encodingId: 5, character: "\ud55c", code: 0xc7d1 },
  ];
  for (const { encodingId, character, code } of legacyCharsets) {
    const font = withLegacyCharmap(fontBytes, encodingId, [["A".charCodeAt(0), 36], [code, 36]]);
    const expected = renderText(module, font, "A");
    const actual = renderText(module, font, character);
    if (expected.pixels.length === 0 || Buffer.compare(Buffer.from(expected.pixels.buffer), Buffer.from(actual.pixels.buffer)) !== 0) {
      throw new Error(`${variant.name}: character map (3, ${encodingId}) did not find U+${character.charCodeAt(0).toString(16)}`);
    }
  }
}

function renderText(module, font, text) {
  const renderer = module._subtile_renderer_create(640, 360, 0, 0);
  try {
    addFont(module, renderer, fontFamily, font);
    module._subtile_renderer_reload_fonts(renderer);
    loadTrack(module, renderer, sampleAss(fontFamily, 0, 0).replace(/Subtile smoke.*$/, text));
    return compositeFrame(module, renderer, module._subtile_renderer_render_frame(renderer, 1.0, 1));
  } finally {
    module._subtile_renderer_destroy(renderer);
  }
}

function compositeFrame(module, renderer, imagePtr) {
  const statePtr = module._subtile_alloc(7 * 4);
  try {
    if (module._subtile_renderer_composite_rgba_dirty(renderer, imagePtr, 640, 360, 0, 0, statePtr) !== 1) {
      throw new Error("composite_rgba_dirty failed");
    }
    const [buffer, x0, y0, x1, y1] = new Int32Array(module.wasmMemory.buffer, statePtr, 5);
    const frame = new Uint32Array(module.wasmMemory.buffer, buffer >>> 0, 640 * 360);
    const width = x1 - x0;
    const height = y1 - y0;
    const pixels = new Uint32Array(Math.max(0, width * height));
    for (let row = 0; row < height; row += 1) {
      pixels.set(frame.subarray((y0 + row) * 640 + x0, (y0 + row) * 640 + x1), row * width);
    }
    return { x0, y0, width, height, pixels };
  } finally {
    module._subtile_free(statePtr);
  }
}

function frameAlpha({ x0, y0, width, height, pixels }) {
  const alpha = new Uint8Array(640 * 360);
  for (let row = 0; row < height; row += 1) {
    for (let column = 0; column < width; column += 1) {
      alpha[(y0 + row) * 640 + x0 + column] = pixels[row * width + column] >>> 24;
    }
  }
  return alpha;
}

function withLegacyCharmap(font, encodingId, mappings) {
  const charmap = Buffer.alloc(28 + mappings.length * 12);
  charmap.writeUInt16BE(1, 2);
  charmap.writeUInt16BE(3, 4);
  charmap.writeUInt16BE(encodingId, 6);
  charmap.writeUInt32BE(12, 8);
  charmap.writeUInt16BE(12, 12);
  charmap.writeUInt32BE(charmap.length - 12, 16);
  charmap.writeUInt32BE(mappings.length, 24);
  mappings.forEach(([code, glyph], index) => {
    charmap.writeUInt32BE(code, 28 + index * 12);
    charmap.writeUInt32BE(code, 32 + index * 12);
    charmap.writeUInt32BE(glyph, 36 + index * 12);
  });

  const padded = Buffer.alloc((font.length + 3) & ~3);
  font.copy(padded);
  for (let record = 12; record < 12 + font.readUInt16BE(4) * 16; record += 16) {
    const tag = font.toString("latin1", record, record + 4);
    if (tag === "cmap") {
      padded.writeUInt32BE(padded.length, record + 8);
      padded.writeUInt32BE(charmap.length, record + 12);
    } else if (tag === "post") {
      padded.writeUInt32BE(0x00030000, font.readUInt32BE(record + 8));
    }
  }
  return Buffer.concat([padded, charmap]);
}

function addFont(module, renderer, name, bytes) {
  const encodedName = new TextEncoder().encode(name);
  const namePtr = module._subtile_alloc(encodedName.byteLength);
  const dataPtr = module._subtile_alloc(bytes.byteLength);

  const u8 = new Uint8Array(module.wasmMemory.buffer);
  u8.set(encodedName, namePtr);
  u8.set(bytes, dataPtr);

  try {
    if (!module._subtile_renderer_add_font(renderer, namePtr, encodedName.byteLength, dataPtr, bytes.byteLength)) {
      throw new Error(`font add failed ${String(module._subtile_renderer_last_error(renderer))}`);
    }
  } finally {
    module._subtile_free(namePtr);
    module._subtile_free(dataPtr);
  }
}

function loadTrack(module, renderer, ass) {
  const data = new TextEncoder().encode(ass);
  const ptr = module._subtile_alloc(data.byteLength);
  new Uint8Array(module.wasmMemory.buffer).set(data, ptr);

  try {
    if (!module._subtile_renderer_load_track(renderer, ptr, data.byteLength)) {
      throw new Error(`track load failed ${String(module._subtile_renderer_last_error(renderer))}`);
    }
  } finally {
    module._subtile_free(ptr);
  }
}

function sampleAss(fontName, iteration, replacement) {
  return `[Script Info]
ScriptType: v4.00+
PlayResX: 640
PlayResY: 360
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,${fontName},36,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,2,0,2,20,20,24,1
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,Subtile smoke ${iteration}.${replacement}`;
}

function drawingAss(width, height, tags = "") {
  return shapeAss(`\\an7\\pos(0,0)\\bord0${tags}`, `m 0 0 l ${width} 0 ${width} ${height} 0 ${height}`);
}

function shapeAss(tags, shape) {
  return sampleAss("Arial", 0, 0).replace(/Subtile smoke.*$/, `{\\shad0${tags}\\p1}${shape}{\\p0}`);
}

function rotationAss() {
  return sampleAss("Arial", 0, 0).replace(
    /Subtile smoke.*$/,
    "{\\an5\\pos(320,180)\\fs120\\t(\\frx360\\fry720\\frz360)}ROTATE",
  );
}

function chooseFontPath() {
  const candidates = [
    process.env.SUBTILE_SMOKE_FONT,
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/dejavu/DejaVuSans.ttf",
  ].filter(Boolean);

  const font = candidates.find((candidate) => existsSync(candidate));

  if (!font) {
    throw new Error(`set SUBTILE_SMOKE_FONT to a readable ttf file; tried ${candidates.join(", ")}`);
  }

  return fileURLToPath(pathToFileURL(font));
}
