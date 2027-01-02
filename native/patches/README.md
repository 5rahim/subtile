# Native patches

`native/build/build-wasm.sh` applies these patches to the pinned sources before it builds them:

- `libass-0.17.5-subtile.patch`: the thread pool, sharded caches, SIMD code, bitmap pool, and solid images. An `ASS_Image` with a `stride` of 0 is solid: every pixel has the value 255 and `bitmap` points to one such byte.
- `freetype-2.15.0-subtile.patch`: gives the auto-hinter its own glyph callbacks, so HarfBuzz can be built without its OpenType font functions.
- `harfbuzz-15.2.0-subtile.patch`: lets HarfBuzz compile with `HB_NO_OT_FONT`.

`native/build/patch-emgl-high-memory.mjs` runs after linking. It scans the generated WebGL texture upload bindings, replaces signed pointer shifts with unsigned shifts, and fails if an unsafe shift remains.

`native/build/guard-bulk-memory.mjs` runs on the threaded build. V8 checks `memory.copy` and `memory.fill` against a memory size that each thread caches, so both can trap on a valid address after another thread grows the memory. The script sends every such instruction through a function that refreshes the cached size when an address is past it.
