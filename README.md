# Subtile

Subtile renders ASS and SSA subtitles for web video using libass compiled to WebAssembly. It runs off the main thread, batches subtitle bitmaps for the GPU, and uses multiple threads when available.

## Usage

Install the package and create a `SubtileVideoRenderer` attached to a `<video>` element and a `<canvas>` overlay.

```ts
import { FontRegistry, SubtileVideoRenderer } from "@caye/subtile";

const video = document.querySelector("video")!;
const canvas = document.querySelector("canvas[data-subtitles]")!;

const fonts = new FontRegistry();
fonts.addFont({
  name: "Noto Sans",
  data: await fetch("/fonts/NotoSans-Regular.ttf").then((res) => res.arrayBuffer()),
});

const renderer = await SubtileVideoRenderer.create({
  video,
  outputCanvas: canvas,
  workerUrl: "/subtile/subtile-worker.js",
  wasmModuleUrl: "/subtile/subtile-libass.js",
  defaultFont: "Noto Sans",
  onError: (error) => console.error(error),
});

const ass = await fetch("/subtitles/episode.ass").then((res) => res.text());
await renderer.loadTrackText(ass, fonts);
```

`SubtileVideoRenderer` stays in sync with video playback and draws each subtitle frame automatically. Call `renderer.destroy()` when you unmount the player or no longer need subtitles.

## Serving worker and WebAssembly files

Subtile loads its worker script and WebAssembly files at runtime over HTTP. Copy `dist/subtile-worker.js` (exported as `@caye/subtile/worker`) and all `subtile-libass*.js` and `subtile-libass*.wasm` files from `native/artifacts/` (exported as `@caye/subtile/wasm/*`) into the same public directory, then pass their URLs as `workerUrl` and `wasmModuleUrl`.

Keeping all WebAssembly files in the same directory lets Subtile pick the right build for each browser automatically.

If you want to enable the multi-threaded WebAssembly build (`simd-mt`), serve your page with cross-origin isolation headers:

```text
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

Cross-origin isolation is optional. When the page does not send cross-origin isolation headers, Subtile uses a single-threaded build instead.

## Common operations

Subtile exposes methods on `SubtileVideoRenderer` for custom players, live edits, and font loading.

- Updating paused frames: call `renderer.repaint()` after changing the track, styles, or events while playback is paused. You can update `renderer.timeOffsetSeconds` at any time.
- Fixed output size: call `renderer.resize({ width, height })` to render at a fixed size, e.g. for frame capture, and call `renderer.resize()` to return to the element size on the page.
- Rendering without a `<video>` element: omit `video` when creating the renderer, then call `renderer.renderAt(mediaTimeSeconds, { width, height })` or `renderer.presentVideoFrame(frame)` for each frame.
- Editing cues and styles: add or change lines with `createEvent`, `createEvents`, `setEvent`, `removeEvent`, `updateStyle`, `setStyleOverride`, and `clearStyleOverride`. For streamed subtitles, use `processDataText` and `processChunkText`.
- Loading fonts on demand: pass a `resolveFont` callback in the renderer options. Subtile calls `resolveFont` whenever a track asks for a font that is not loaded, and accepts either font bytes or `null`.

## Browser support and fallbacks

Subtile picks the fastest WebAssembly build, drawing backend, and presentation path that the current browser supports.

- WebAssembly builds: Subtile prefers `simd-mt` (SIMD with pthreads) when cross-origin isolation and `SharedArrayBuffer` are available. Otherwise Subtile falls back to `simd-st` (single-threaded SIMD) or `baseline-st` (single-threaded without SIMD).
- Drawing backends: Subtile uses WebGL2 by default, and falls back to WebGL1 or Canvas 2D when WebGL2 is unavailable. WebGPU is available as an opt-in backend via `backend: "webgpu"`.
- Presentation and scheduling: Subtile prefers drawing directly to a transferred `OffscreenCanvas` in the worker, and falls back to `ImageBitmapRenderingContext`, main-thread canvas drawing, or `MainThreadSubtileRenderer` when workers are unavailable. Video synchronization uses `requestVideoFrameCallback` when available, with a `requestAnimationFrame` fallback.

## Comparison

Measured on an Apple M3 Pro (cross-origin isolated, WebGL2) against `jassub@2.5.43` and `akarisub@2.0.2`. Lower is better. Numbers in parentheses are relative to Subtile.

Heavy tracks at 1080p (mean across heavy signs, dense vectors, and animated blur):

| Metric | Subtile | JASSUB | Akarisub |
| --- | ---: | ---: | ---: |
| Chromium | 2.4 ms | 3.3 ms (1.4x) | 8.6 ms (3.6x) |
| Firefox | 2.7 ms | 6.6 ms (2.4x) | 10.2 ms (3.8x) |
| WebKit (macOS) | 5.5 ms | 11.5 ms (2.1x) | 14.6 ms (2.7x) |
| Safari (iOS) | 6.3 ms | 25.4 ms (4.0x) | 15.1 ms (2.4x) |
| Chromium, single-threaded | 6.6 ms | 8.0 ms (1.2x) | 8.8 ms (1.3x) |
| Peak Wasm memory | 94 MB | 194 MB (2.1x) | 314 MB (3.3x) |
| Startup | 49 to 81 ms | 106 to 172 ms (2.1x) | 74 to 145 ms (1.7x) |
| Download size (Brotli, no fonts) | 0.52 MB | 0.52 MB (1.0x) | 1.04 MB (2.0x) |

Light dialogue takes 0.1 ms in Chromium and Firefox with Subtile.

Peak WebAssembly memory in Chromium:

| Track | Subtile | JASSUB | Akarisub |
| --- | ---: | ---: | ---: |
| Light dialogue | 16 MB | 36 MB (2.3x) | 32 MB (2.0x) |
| Heavy signs (1080p) | 89 MB | 97 MB (1.1x) | 96 MB (1.1x) |
| Dense vectors (1080p) | 94 MB | 194 MB (2.1x) | 314 MB (3.3x) |
| Animated blur (1080p) | 91 MB | 146 MB (1.6x) | 138 MB (1.5x) |
| Heavy signs (4K) | 113 MB | 162 MB (1.4x) | 166 MB (1.5x) |
| Dense vectors (4K) | 132 MB | 295 MB (2.2x) | Blank |
| Animated blur (4K) | 99 MB | 178 MB (1.8x) | 166 MB (1.7x) |

Edge cases:

| Scenario | Subtile | JASSUB | Akarisub |
| --- | --- | --- | --- |
| 4K dense vectors (Chromium) | Works | Works | Blank |
| Drawing larger than the video | Works | Works | Works |
| No cross-origin isolation | Works | Works | Works |
| No `OffscreenCanvas` | Works | Fails | Works |
| No Web Workers | Works | Fails | Fails |
| Reuse `<canvas>` after `destroy()` | Works | Fails | Fails |
| 20 open/close cycles in iOS Safari | Works | Fails after 4 | Works |

<details>
<summary>Per-track frame times (1080p and 4K)</summary>

Mean frame time at 1080p:

| Browser | Track | Subtile | JASSUB | Akarisub |
| --- | --- | ---: | ---: | ---: |
| Chromium | Light dialogue | 0.1 ms | 0.3 ms (3.0x) | 0.1 ms (1.0x) |
| Chromium | Heavy signs | 1.6 ms | 2.2 ms (1.4x) | 3.3 ms (2.1x) |
| Chromium | Dense vectors | 3.0 ms | 4.0 ms (1.3x) | 10.3 ms (3.4x) |
| Chromium | Animated blur | 2.6 ms | 3.6 ms (1.4x) | 12.3 ms (4.7x) |
| Firefox | Light dialogue | 0.1 ms | 0.3 ms (3.0x) | 0.1 ms (1.0x) |
| Firefox | Heavy signs | 1.6 ms | 5.4 ms (3.4x) | 4.0 ms (2.5x) |
| Firefox | Dense vectors | 3.6 ms | 7.5 ms (2.1x) | 12.5 ms (3.5x) |
| Firefox | Animated blur | 3.0 ms | 6.8 ms (2.3x) | 14.1 ms (4.7x) |
| WebKit (macOS) | Light dialogue | 0.2 ms | 1.1 ms (5.5x) | 0.2 ms (1.0x) |
| WebKit (macOS) | Heavy signs | 3.8 ms | 7.9 ms (2.1x) | 6.6 ms (1.7x) |
| WebKit (macOS) | Dense vectors | 6.9 ms | 15.2 ms (2.2x) | 22.2 ms (3.2x) |
| WebKit (macOS) | Animated blur | 5.8 ms | 11.4 ms (2.0x) | 15.0 ms (2.6x) |
| Safari (iOS) | Heavy signs | 5.5 ms | 32.9 ms (6.0x) | 12.9 ms (2.3x) |
| Safari (iOS) | Dense vectors | 7.4 ms | 19.8 ms (2.7x) | 17.9 ms (2.4x) |
| Safari (iOS) | Animated blur | 6.1 ms | 23.6 ms (3.9x) | 14.5 ms (2.4x) |

Mean frame time in Chromium at 4K:

| Track | Subtile | JASSUB | Akarisub |
| --- | ---: | ---: | ---: |
| Heavy signs | 2.2 ms | 3.1 ms (1.4x) | 4.8 ms (2.2x) |
| Dense vectors | 4.7 ms | 7.3 ms (1.6x) | Blank |
| Animated blur | 4.2 ms | 4.8 ms (1.1x) | 16.4 ms (3.9x) |

</details>

## Building from source

Node.js 22.11 or newer and Docker to compile the native libass WebAssembly artifacts.

```sh
npm install
npm run native:docker
npm run native:smoke
npm run typecheck
npm test
npm run build
```

Run `npm run native:docker` whenever you modify files under `native/`.

## Repository layout

- `src/ass`: TypeScript types for ASS events and styles.
- `src/fonts`: ASS font name extraction, font registry, and unicode subset matching.
- `src/gpu`: WebGL2, WebGL1, WebGPU, and Canvas 2D compositors, texture atlas packing, and color conversion.
- `src/runtime`: browser capability detection and the main-thread renderer.
- `src/video`: `SubtileVideoRenderer` and video synchronization loop.
- `src/wasm`: WebAssembly loader, memory helpers, struct layout readers, and variant selection.
- `src/worker`: worker protocol, worker entrypoint, and main-thread controller.
- `native`: Emscripten Docker build pipeline, pinned library versions, libass patches, C bridge, and smoke test.
- `tests`: Vitest unit tests and benchmarks.

## Third-party notices

The compiled WebAssembly files statically link libass, FreeType, HarfBuzz, FriBidi, Brotli, and the Emscripten runtime. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for versions, upstream sources, and licenses.

## License

Subtile is licensed under the Mozilla Public License 2.0. See [LICENSE](LICENSE) for details.
