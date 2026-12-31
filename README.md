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

Measured on macOS at 1080p (cross-origin isolated, WebGL2) against `jassub@2.5.41` and `akarisub@2.0.2`.

Mean frame time in Chromium:

| Track | Subtile | JASSUB | Akarisub |
| --- | ---: | ---: | ---: |
| Light dialogue | < 0.1 ms | 0.2 ms | < 0.1 ms |
| Heavy signs | 1.3 ms | 1.7 ms | 3.0 ms |
| Dense vectors | 2.9 ms | 3.3 ms | 9.9 ms |
| Animated blur | 2.8 ms | 3.4 ms | 12.4 ms |

Mean frame time in Firefox:

| Track | Subtile | JASSUB | Akarisub |
| --- | ---: | ---: | ---: |
| Light dialogue | < 0.1 ms | 0.3 ms | < 0.1 ms |
| Heavy signs | 1.8 ms | 7.3 ms | 3.9 ms |
| Dense vectors | 5.1 ms | 6.8 ms | 11.6 ms |
| Animated blur | 3.1 ms | 6.3 ms | 13.9 ms |

Mean frame time in WebKit:

| Track | Subtile | JASSUB | Akarisub |
| --- | ---: | ---: | ---: |
| Light dialogue | 0.2 ms | 0.9 ms | 0.2 ms |
| Heavy signs | 4.3 ms | 6.8 ms | 5.9 ms |
| Dense vectors | 9.5 ms | 20.0 ms | 20.6 ms |
| Animated blur | 5.8 ms | 11.1 ms | 14.0 ms |

Startup time on the same tracks was 45 to 73 ms for Subtile, 69 to 167 ms for JASSUB, and 57 to 123 ms for Akarisub.

Edge cases tested:

| Scenario | Subtile | JASSUB | Akarisub |
| --- | --- | --- | --- |
| 4K dense vectors (Chromium) | Renders | Renders | Drops to blank |
| Reuse `<canvas>` after `destroy()` | Works | Throws | Throws (`offscreenRender`) |
| No `OffscreenCanvas` | Works | Throws | Works |
| No Web Workers | Works | Throws | Throws |
| 4+ heavy tracks in one WebKit tab | Works | Out of memory | Works |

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

The compiled WebAssembly files statically link libass, FreeType, HarfBuzz, FriBidi, Brotli, the Emscripten runtime, and mimalloc. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for versions, upstream sources, and licenses.

## License

Subtile is licensed under the Mozilla Public License 2.0. See [LICENSE](LICENSE) for details.
