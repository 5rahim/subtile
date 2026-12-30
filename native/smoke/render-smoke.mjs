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

  const module = await createSubtileLibass({ wasmBinary, printErr: () => undefined });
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
  } finally {
    module._subtile_renderer_destroy(renderer);
  }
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
