# Native build

The `native/` directory compiles libass and its C bridge to WebAssembly.

## Directories

- `bridge`: C bridge (`bridge.h`, `bridge.c`) and C atlas packer (`subtile_atlas.h`, `subtile_atlas.c`).
- `build`: Dockerized Emscripten build pipeline (`versions.sh`, `fetch-sources.sh`, `build-wasm.sh`, `docker-build.sh`).
- `patches`: libass source patches and Emscripten loader post-processing.
- `sources`: verified upstream source tarballs (populated at build time).
- `artifacts`: compiled WebAssembly modules, JavaScript loaders, symbols, and build metadata (populated at build time).

## Artifacts

The build links libass, FreeType, HarfBuzz, FriBidi, and Brotli statically with Emscripten (version pinned in `native/build/versions.sh`). System font providers are disabled, and fonts are passed in memory through the bridge.

The build emits the following WebAssembly variants under `native/artifacts/`:

- `subtile-libass-simd-mt`: SIMD128 with Emscripten pthreads and `mimalloc` (also copied to `subtile-libass.{js,wasm}`).
- `subtile-libass-simd-st`: single-threaded SIMD128 with `dlmalloc`.
- `subtile-libass-baseline-st`: single-threaded WebAssembly without SIMD with `dlmalloc`.

The bridge exports numeric C functions without Embind for renderer lifecycle, track loading and streaming, frame rendering, skyline atlas packing, dirty rectangle RGBA compositing, font management, event and style edits, style overrides, and struct layout inspection.

## Commands

Run the full build in Docker:

```sh
npm run native:docker
```

Smoke-test the compiled artifacts:

```sh
npm run native:smoke
```

For a local Emscripten toolchain outside Docker:

```sh
npm run native:fetch
npm run native:build
```
