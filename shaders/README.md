# Shaders

Shader sources live here when they are shared outside the TypeScript bundle. The primary renderer uses WebGL2 and treats each `ASS_Image` bitmap as an alpha mask with libass-compatible color and alpha math.

The shader pipeline must keep `premultipliedAlpha` disabled and account for padded bitmap rows through `UNPACK_ROW_LENGTH` during texture upload.