# Shaders

Vertex and fragment shaders live inline inside the GPU renderer modules (`src/gpu/webgl2-ass-renderer.ts`, `src/gpu/webgl1-ass-renderer.ts`, and `src/gpu/webgpu-ass-renderer.ts`).

The pipeline renders each `ASS_Image` bitmap as a single-channel coverage mask with premultiplied alpha blending (`ONE`, `ONE_MINUS_SRC_ALPHA`) and canvas `premultipliedAlpha: true`. When color-space correction is active, a column-major 3x3 matrix and TV/PC bias vector derived from ITU-R/SMPTE/FCC luma coefficients are applied before premultiplying alpha.
