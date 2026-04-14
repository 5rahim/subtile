# Subtile

Subtile renders ASS and SSA subtitles for web video using libass compiled to WebAssembly, running in a web worker with WebGL2 compositing.

## Commands

```sh
npm install
npm run native:docker
npm run native:smoke
npm run typecheck
npm test
npm run build
```

## Usage

```ts
import { FontRegistry, SubtileVideoRenderer } from "subtile";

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
  wasmModuleUrl: new URL("/subtile-libass.js", location.href).toString(),
  defaultFont: "Noto Sans",
  uploadMode: "auto",
});

const ass = await fetch("/subtitles/episode.ass").then((res) => res.text());
await renderer.loadTrackText(ass, fonts);
```

## Layout

- `src/runtime`: browser capability checks.
- `src/worker`: worker protocol, worker entrypoint, and presentation controller.
- `src/video`: HTML video integration loop.
- `src/fonts`: ASS font extraction and font registry.
- `src/gpu`: WebGL2 compositing and color conversion.
- `src/wasm`: Wasm heap management and native renderer host.
- `native`: Emscripten Docker build pipeline and C bridge.
- `tests`: Vitest unit tests.
