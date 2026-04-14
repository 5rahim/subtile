import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const rootUrl = new URL("../../", import.meta.url);
const loaderUrl = new URL("native/artifacts/subtile-libass.js", rootUrl);
const wasmUrl = new URL("native/artifacts/subtile-libass.wasm", rootUrl);
const fontPath = chooseFontPath();

globalThis.self = { location: { href: loaderUrl.href } };

const [{ default: createSubtileLibass }, wasmBinary, fontBytes] = await Promise.all([
  import(loaderUrl.href),
  readFile(wasmUrl),
  readFile(fontPath),
]);

const module = await createSubtileLibass({ wasmBinary });

for (let iteration = 0; iteration < 3; iteration += 1) {
  const renderer = module._subtile_renderer_create(640, 360, 640, 360);

  if (!renderer) {
    throw new Error("renderer create failed");
  }

  module._subtile_renderer_set_log_level(renderer, 1);
  const threadCount = module._subtile_renderer_set_thread_count(renderer, 1);
  addFont(module, renderer, "Arial", fontBytes);

  for (let replacement = 0; replacement < 3; replacement += 1) {
    if (replacement === 2) {
      module._subtile_renderer_clear_track(renderer);

      if (module._subtile_renderer_event_count(renderer) !== 0) {
        throw new Error("expected clear_track to remove active events");
      }
    }

    loadTrack(module, renderer, sampleAss(iteration, replacement));
    const imagePtr = module._subtile_renderer_render_frame(renderer, 1.0, 1);
    const imageCount = module._subtile_renderer_last_image_count(renderer);
    const change = module._subtile_renderer_last_change(renderer);

    if (!imagePtr || imageCount <= 0) {
      throw new Error(`expected non-empty frame on iteration ${String(iteration)} replacement ${String(replacement)}`);
    }

    console.log(JSON.stringify({ iteration, replacement, imagePtr, imageCount, change, threads: module._subtile_renderer_threads_supported(), threadCount }));
  }

  module._subtile_renderer_destroy(renderer);
}

function addFont(module, renderer, name, bytes) {
  const encodedName = new TextEncoder().encode(name);
  const namePtr = module._subtile_alloc(encodedName.byteLength);
  const dataPtr = module._subtile_alloc(bytes.byteLength);

  module.HEAPU8.set(encodedName, namePtr);
  module.HEAPU8.set(bytes, dataPtr);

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

  module.HEAPU8.set(data, ptr);

  try {
    if (!module._subtile_renderer_load_track(renderer, ptr, data.byteLength)) {
      throw new Error(`track load failed ${String(module._subtile_renderer_last_error(renderer))}`);
    }
  } finally {
    module._subtile_free(ptr);
  }
}

function sampleAss(iteration, replacement) {
  return `[Script Info]
ScriptType: v4.00+
PlayResX: 640
PlayResY: 360
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,36,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,2,0,2,20,20,24,1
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