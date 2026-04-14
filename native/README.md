# Native Layout

Native code owns the libass WebAssembly artifact and its stable numeric ABI.

Expected directories:

- `bridge` for C bridge source and exported headers.
- `build` for Dockerized Emscripten build scripts.
- `sources` for verified native release archives.
- `patches` for source or generated glue patches.
- `artifacts` for versioned Wasm, JavaScript loader, symbols, and metadata output.

The native pipeline links FreeType, FriBidi, HarfBuzz, and libass statically into a pthread-enabled Emscripten artifact. System font providers stay disabled; fonts enter through in-memory libass APIs. The final link uses `EMCC_STRICT=0` because Emscripten 3.1.74 rejects pthread links under `STRICT=1`.

The bridge exports the native actions needed without using embind: renderer lifecycle, track load/free/stream processing, forced or change-aware frame rendering, image count/change state, track color-space reporting, memory fonts, default font reloads, cache limits, margins, event/style allocation and mutation, style overrides, and direct struct layout introspection for zero-copy TypeScript traversal.

Run the full build in a clean Emscripten container:

```sh
npm run native:docker
```

For local Emscripten environments:

```sh
npm run native:fetch
npm run native:build
```

