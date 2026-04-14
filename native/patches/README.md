# Native Patches

Generated Emscripten loader patches are applied by `native/build/patch-emgl-high-memory.mjs` after linking. The current patch step scans generated WebGL texture upload bindings and replaces signed pointer shifts with unsigned shifts, then fails if any unsafe shift remains.
