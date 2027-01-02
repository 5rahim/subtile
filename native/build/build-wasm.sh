#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root_dir="$(cd "$script_dir/../.." && pwd)"

# shellcheck source=versions.sh
source "$script_dir/versions.sh"

build_root="${SUBTILE_NATIVE_BUILD_DIR:-$root_dir/native/.build/wasm}"
src_dir="${SUBTILE_EXTRACT_DIR:-$root_dir/native/.build/src}"
artifact_dir="$root_dir/native/artifacts"
jobs="${MAKE_JOBS:-8}"

export EMCC_STRICT=0

EXPORTS='["_subtile_alloc","_subtile_free","_subtile_ass_image_layout","_subtile_ass_event_layout","_subtile_ass_style_layout","_subtile_ass_track_layout","_subtile_renderer_create","_subtile_renderer_destroy","_subtile_renderer_last_error","_subtile_renderer_set_log_level","_subtile_renderer_resize","_subtile_renderer_set_margins","_subtile_renderer_set_use_margins","_subtile_renderer_set_pixel_aspect","_subtile_renderer_set_font_scale","_subtile_renderer_set_line_spacing","_subtile_renderer_set_line_position","_subtile_renderer_set_shaping_level","_subtile_renderer_set_hinting","_subtile_renderer_set_memory_limits","_subtile_renderer_threads_supported","_subtile_renderer_set_thread_count","_subtile_renderer_reload_fonts","_subtile_renderer_set_default_font","_subtile_renderer_set_fallback_font","_subtile_renderer_add_font","_subtile_renderer_add_font_owned","_subtile_renderer_create_track","_subtile_renderer_load_track","_subtile_renderer_process_data","_subtile_renderer_process_codec_private","_subtile_renderer_process_chunk","_subtile_renderer_clear_track","_subtile_renderer_render_frame","_subtile_renderer_last_change","_subtile_renderer_last_image_count","_subtile_renderer_track_color_space","_subtile_renderer_track_ptr","_subtile_renderer_set_check_readorder","_subtile_renderer_step_sub","_subtile_renderer_event_count","_subtile_renderer_style_count","_subtile_renderer_alloc_event","_subtile_renderer_alloc_style","_subtile_renderer_event_ptr","_subtile_renderer_style_ptr","_subtile_renderer_set_event_string","_subtile_renderer_set_style_string","_subtile_renderer_remove_event","_subtile_renderer_remove_style","_subtile_renderer_remove_all_events","_subtile_renderer_style_override","_subtile_renderer_style_override_from_index","_subtile_renderer_disable_style_override","_subtile_renderer_has_frame_atlas","_subtile_renderer_pack_atlas","_subtile_renderer_atlas_reset","_subtile_renderer_composite_rgba_dirty","_subtile_renderer_prune_events","_subtile_renderer_configure_prune","_subtile_renderer_splice_events","_subtile_renderer_set_style_line","_subtile_renderer_reset_layout_state","_subtile_renderer_events_modified","_subtile_renderer_event_time_range","_subtile_renderer_missing_font_count","_subtile_renderer_get_missing_font","_subtile_renderer_clear_missing_fonts"]'
RUNTIME_EXPORTS='["HEAP8","HEAPU8","HEAP16","HEAPU16","HEAP32","HEAPU32","HEAPF32","HEAPF64","wasmMemory"]'

SIMD_FEATURES="-msimd128 -mnontrapping-fptoint -mbulk-memory -msign-ext -mmutable-globals -mreference-types"
# Browsers silently fall back to the slow baseline build when a SIMD build needs anything newer than SIMD.
WASM_FEATURE_LIMIT="--mvp-features --enable-simd --enable-threads --enable-bulk-memory --enable-bulk-memory-opt --enable-nontrapping-float-to-int --enable-sign-ext --enable-mutable-globals --enable-reference-types --enable-call-indirect-overlong"
COMMON_OPT="-DNDEBUG -flto -fno-exceptions -fno-unwind-tables -fno-asynchronous-unwind-tables -fno-math-errno"
COLD_OPT="-Oz $COMMON_OPT"
HOT_OPT="-O3 $COMMON_OPT -ffp-contract=fast -fno-trapping-math -fno-signed-zeros"
LIBASS_COLD_OBJECTS="libass/ass.lo libass/ass_arabic_charmap.lo libass/ass_font.lo libass/ass_fontselect.lo libass/ass_library.lo libass/ass_render_api.lo libass/ass_shaper.lo libass/ass_string.lo libass/ass_utils.lo"
HB_SIZE_FLAGS_COMMON="-DHB_NO_DRAW -DHB_NO_COLOR -DHB_NO_BITMAP -DHB_NO_MATH -DHB_NO_META -DHB_NO_STYLE -DHB_NO_SVG -DHB_NO_BUFFER_SERIALIZE -DHB_NO_BUFFER_MESSAGE -DHB_NO_BUFFER_VERIFY -DHB_NO_SETLOCALE -DHB_NO_GETENV -DHB_NO_ERRNO -DHB_NO_OPEN -DHB_NO_MMAP -DHB_NO_ATEXIT -DHB_NO_NAME -DHB_NO_FACE_COLLECT_UNICODES -DHB_NO_HINTING -DHB_NO_LAYOUT_FEATURE_PARAMS -DHB_NO_LAYOUT_RARELY_USED -DHB_NO_LAYOUT_UNUSED -DHB_NO_METRICS -DHB_NO_OT_FETCH -DHB_NO_OT_FONT_GLYPH_NAMES -DHB_NO_OT_NAME_LANGUAGE_AAT -DHB_NO_UCD_UNASSIGNED -DHB_NO_OT_FONT -DHB_NO_VERTICAL -DHB_NO_SUBSET_DEPEND -DHB_NO_BEYOND_64K -DHB_NO_FALLBACK_SHAPE"

mkdir -p "$build_root" "$artifact_dir"
"$script_dir/fetch-sources.sh"

write_meson_cross_file() {
  local target_file="$1"
  local extra_flags="$2"
  local c_args=""
  local sep=""
  for f in $extra_flags; do
    c_args="${c_args}${sep}'${f}'"
    sep=", "
  done

  cat >"$target_file" <<EOF
[binaries]
c = 'emcc'
cpp = 'em++'
ar = 'emar'
strip = 'emstrip'
pkgconfig = 'pkg-config'

[built-in options]
c_args = [${c_args}]
cpp_args = [${c_args}]
c_link_args = [${c_args}]
cpp_link_args = [${c_args}]

[host_machine]
system = 'emscripten'
cpu_family = 'wasm32'
cpu = 'wasm32'
endian = 'little'

[properties]
needs_exe_wrapper = true
EOF
}

copy_source() {
  local name="$1"
  local target="$2"
  local top_dir
  top_dir="$(source_directory "$name")"
  rm -rf "$target"
  cp -R "$src_dir/$top_dir" "$target"
}

build_brotli() {
  local work="$1"
  local prefix="$2"
  local flags="$3"
  local target="$work/brotli"
  copy_source brotli "$target"

  CFLAGS="$flags" CXXFLAGS="$flags" emcmake cmake -S "$target" -B "$work/brotli-build" \
    -DCMAKE_INSTALL_PREFIX="$prefix" \
    -DCMAKE_INSTALL_LIBDIR=lib \
    -DCMAKE_BUILD_TYPE=Release \
    -DBUILD_SHARED_LIBS=OFF \
    -DBROTLI_DISABLE_TESTS=ON
  emmake cmake --build "$work/brotli-build" -j"$jobs" --target brotlicommon brotlidec
  mkdir -p "$prefix/lib/pkgconfig" "$prefix/include"
  cp -R "$target/c/include/brotli" "$prefix/include/"
  for lib in brotlicommon brotlidec; do
    if [[ -f "$work/brotli-build/lib${lib}.a" ]]; then
      cp "$work/brotli-build/lib${lib}.a" "$prefix/lib/lib${lib}.a"
    elif [[ -f "$work/brotli-build/lib${lib}-static.a" ]]; then
      cp "$work/brotli-build/lib${lib}-static.a" "$prefix/lib/lib${lib}.a"
    else
      echo "missing built brotli library: $lib" >&2
      exit 1
    fi
  done
  cat >"$prefix/lib/pkgconfig/libbrotlicommon.pc" <<EOF
prefix=$prefix
libdir=\${prefix}/lib
includedir=\${prefix}/include
Name: libbrotlicommon
Version: ${SUBTILE_BROTLI_VERSION}
Description: Brotli common dictionary library
Libs: -L\${libdir} -lbrotlicommon
Cflags: -I\${includedir}
EOF
  cat >"$prefix/lib/pkgconfig/libbrotlidec.pc" <<EOF
prefix=$prefix
libdir=\${prefix}/lib
includedir=\${prefix}/include
Name: libbrotlidec
Version: ${SUBTILE_BROTLI_VERSION}
Description: Brotli decoder library
Requires.private: libbrotlicommon
Libs: -L\${libdir} -lbrotlidec -lbrotlicommon
Cflags: -I\${includedir}
EOF
}

build_freetype() {
  local work="$1"
  local prefix="$2"
  local flags="$3"
  local target="$work/freetype"
  copy_source freetype "$target"
  (cd "$target" && git apply "$root_dir/native/patches/freetype-$SUBTILE_FREETYPE_VERSION-subtile.patch")

  # libass draws glyph outlines itself, so no FreeType rasterizer is needed. Type 1 stays for
  # old .pfb fonts and gzip for WOFF 1.
  sed -i -E \
    -e 's/^(FONT_MODULES \+= (cid|hvf|pfr|type42|winfonts|pcf|bdf))$/# \1/' \
    -e 's/^(RASTER_MODULES \+= (smooth|raster|svg|sdf))$/# \1/' \
    -e 's/^(AUX_MODULES \+= (cache|lzw|bzip2))$/# \1/' \
    -e 's/^(BASE_EXTENSIONS \+= (ftbdf|ftcid|ftgxval|ftotval|ftpfr|ftwinfnt)\.c)$/# \1/' \
    "$target/modules.cfg"
  sed -i -E \
    -e 's/^#define (FT_CONFIG_OPTION_(ENVIRONMENT_PROPERTIES|USE_LZW|INCREMENTAL|SVG)|TT_CONFIG_OPTION_(COLOR_LAYERS|BDF|VARC))$/\/* #undef \1 *\//' \
    -e 's/^#undef +(T1_CONFIG_OPTION_NO_AFM)$/#define \1/' \
    "$target/include/freetype/config/ftoption.h"

  pushd "$target" >/dev/null
  # Disable AX_PTHREAD -pthread probing via Autoconf env/cache flags (no source patch).
  env \
    "ac_cv_prog_ax_pthread_config=no" \
    "ax_cv_PTHREAD_CLANG=yes" \
    "ax_cv_PTHREAD_CLANG_NO_WARN_FLAG=unknown" \
    "ax_cv_PTHREAD_JOINABLE_ATTR=unknown" \
    "ax_cv_PTHREAD_PRIO_INHERIT=no" \
    "ax_cv_PTHREAD_SPECIAL_FLAGS=no" \
    "PTHREAD_CFLAGS=-Wno-unused-command-line-argument" \
    "PTHREAD_LIBS=" \
    PKG_CONFIG_PATH="$prefix/lib/pkgconfig" \
    EM_PKG_CONFIG_PATH="$prefix/lib/pkgconfig" \
    CFLAGS="$flags -I$prefix/include/harfbuzz" \
    CXXFLAGS="$flags -I$prefix/include/harfbuzz" \
    LDFLAGS="$flags -L$prefix/lib" \
    BROTLI_CFLAGS="-I$prefix/include" \
    BROTLI_LIBS="-L$prefix/lib -lbrotlidec -lbrotlicommon" \
    HARFBUZZ_CFLAGS="-I$prefix/include/harfbuzz" \
    HARFBUZZ_LIBS="-L$prefix/lib -lharfbuzz" \
    emconfigure ./configure \
      --build="$(gcc -dumpmachine)" \
      --host=wasm32-unknown-emscripten \
      --prefix="$prefix" \
      --enable-static \
      --disable-shared \
      --with-brotli=yes \
      --with-zlib=no \
      --with-bzip2=no \
      --with-png=no \
      --with-harfbuzz=yes
  emmake make -j"$jobs"
  emmake make install
  popd >/dev/null
}

build_fribidi() {
  local work="$1"
  local prefix="$2"
  local cross_file="$3"
  rm -rf "$work/fribidi-build"
  copy_source fribidi "$work/fribidi"
  sed -i "s/^COMPRESSION='2'$/COMPRESSION='4'/" "$work/fribidi/gen.tab/meson.build"
  rm "$work"/fribidi/lib/{bidi-type,joining-type,arabic-shaping,mirroring,brackets,brackets-type}.tab.i
  meson setup "$work/fribidi-build" "$work/fribidi" \
    --cross-file "$cross_file" \
    --prefix "$prefix" \
    --libdir lib \
    --buildtype release \
    --default-library static \
    -Ddeprecated=false \
    -Ddocs=false \
    -Dbin=false \
    -Dtests=false
  meson compile -C "$work/fribidi-build" -j "$jobs"
  meson install -C "$work/fribidi-build"
}

build_harfbuzz() {
  local work="$1"
  local prefix="$2"
  local flags="$3"
  local use_mt="${4:-no}"
  local target="$work/harfbuzz"
  local hb_mt_flag="-DHB_NO_MT"
  if [[ "$use_mt" == "yes" ]]; then
    hb_mt_flag="-DHAVE_PTHREAD"
  fi
  copy_source harfbuzz "$target"
  (cd "$target" && git apply "$root_dir/native/patches/harfbuzz-$SUBTILE_HARFBUZZ_VERSION-subtile.patch")

  rm -rf "$work/harfbuzz-build"
  CFLAGS="$HB_SIZE_FLAGS_COMMON $hb_mt_flag $flags" \
  CXXFLAGS="$HB_SIZE_FLAGS_COMMON $hb_mt_flag $flags" \
  emcmake cmake -S "$target" -B "$work/harfbuzz-build" \
    -DCMAKE_INSTALL_PREFIX="$prefix" \
    -DCMAKE_INSTALL_LIBDIR=lib \
    -DCMAKE_BUILD_TYPE=Release \
    -DHB_HAVE_FREETYPE=OFF \
    -DHB_BUILD_UTILS=OFF \
    -DHB_BUILD_SUBSET=OFF \
    -DHB_BUILD_RASTER=OFF \
    -DHB_BUILD_VECTOR=OFF \
    -DHB_BUILD_GPU=OFF
  emmake cmake --build "$work/harfbuzz-build" -j"$jobs"
  emmake cmake --install "$work/harfbuzz-build"
}

build_libass() {
  local work="$1"
  local prefix="$2"
  local flags="$3"
  local out_lib="$4"
  local suffix="$5"
  local target="$work/libass-$suffix"
  copy_source libass "$target"
  (cd "$target" && git apply "$root_dir/native/patches/libass-0.17.5-subtile.patch")

  pushd "$target" >/dev/null
  if [[ ! -x ./configure ]]; then
    ./autogen.sh
  fi

  PKG_CONFIG_PATH="$prefix/lib/pkgconfig" \
  EM_PKG_CONFIG_PATH="$prefix/lib/pkgconfig" \
  CFLAGS="$flags" \
  CXXFLAGS="$flags" \
  LDFLAGS="$flags -L$prefix/lib" \
  ac_cv_search_libiconv_open=no \
  ac_cv_search_iconv_open=no \
  ac_cv_search_lrint='none required' \
  emconfigure ./configure \
    --host=wasm32-unknown-emscripten \
    --prefix="$prefix" \
    --enable-static \
    --disable-shared \
    --enable-large-tiles \
    --disable-fontconfig \
    --disable-libunibreak \
    --disable-require-system-font-provider \
    --disable-asm
  touch aclocal.m4 configure Makefile.in
  PKG_CONFIG_PATH="$prefix/lib/pkgconfig" \
  EM_PKG_CONFIG_PATH="$prefix/lib/pkgconfig" \
  ac_cv_search_libiconv_open=no \
  ac_cv_search_iconv_open=no \
  ac_cv_search_lrint='none required' \
  emmake make -j"$jobs" CFLAGS="$(sed -n 's/^CFLAGS = //p' Makefile) -Oz" $LIBASS_COLD_OBJECTS
  PKG_CONFIG_PATH="$prefix/lib/pkgconfig" \
  EM_PKG_CONFIG_PATH="$prefix/lib/pkgconfig" \
  ac_cv_search_libiconv_open=no \
  ac_cv_search_iconv_open=no \
  ac_cv_search_lrint='none required' \
  emmake make -j"$jobs" libass/libass.la
  cp libass/.libs/libass.a "$out_lib"
  emmake make -j"$jobs" install
  popd >/dev/null
}

link_variant() {
  local name="$1"
  local work="$2"
  local prefix="$3"
  local libass_a="$4"
  local flags="$5"
  local extra_link="$6"
  local bridge_obj="$work/bridge-$name.o"
  local atlas_obj="$work/subtile-atlas-$name.o"
  local charset_obj="$work/subtile-charset-$name.o"
  local malloc_obj="$work/subtile-malloc-$name.o"
  local format_obj="$work/subtile-format-$name.o"
  local loader_path="$artifact_dir/$name.js"
  local wasm_path="$artifact_dir/$name.wasm"

  # shellcheck disable=SC2086
  emcc $flags -DSUBTILE_USE_ASS_SET_THREADS=1 -DLIBASS_HAS_ADD_FONT_REF=1 -DSUBTILE_HAS_EVENT_CACHE=1 -c \
    "$root_dir/native/bridge/bridge.c" \
    -I"$root_dir/native/bridge" \
    -I"$prefix/include" \
    -o "$bridge_obj"

  # shellcheck disable=SC2086
  emcc $flags -c \
    "$root_dir/native/bridge/subtile_atlas.c" \
    -I"$root_dir/native/bridge" \
    -I"$prefix/include" \
    -o "$atlas_obj"

  # shellcheck disable=SC2086
  emcc $flags -c "$root_dir/native/bridge/subtile_charset.c" -o "$charset_obj"

  # shellcheck disable=SC2086
  emcc $flags -Oz -c "$root_dir/native/bridge/subtile_format.c" -o "$format_obj"

  # shellcheck disable=SC2086
  emcc $flags -fno-lto -fno-builtin -c "$root_dir/native/bridge/subtile_malloc.c" -o "$malloc_obj"

  # shellcheck disable=SC2086
  em++ $flags \
    "$bridge_obj" \
    "$atlas_obj" \
    "$charset_obj" \
    "$malloc_obj" \
    "$format_obj" \
    "$libass_a" \
    -L"$prefix/lib" \
    -lfreetype -lharfbuzz -lfribidi -lbrotlidec -lbrotlicommon -lm \
    -Oz \
    -o "$loader_path" \
    -sMODULARIZE=1 \
    -sEXPORT_ES6=1 \
    -sINCOMING_MODULE_JS_API='["locateFile","mainScriptUrlOrBlob","wasmBinary","print","printErr","noExitRuntime"]' \
    -sNO_FILESYSTEM=1 \
    -sASSERTIONS=0 \
    -sSTACK_OVERFLOW_CHECK=0 \
    -sEXIT_RUNTIME=0 \
    -sALLOW_MEMORY_GROWTH=1 \
    -sMEMORY_GROWTH_LINEAR_STEP=4194304 \
    -sEXPORTED_FUNCTIONS="$EXPORTS" \
    -sEXPORTED_RUNTIME_METHODS="$RUNTIME_EXPORTS" \
    $extra_link

  node "$script_dir/patch-emgl-high-memory.mjs" "$loader_path"
  if [[ " $flags " == *" -pthread "* ]]; then
    # shellcheck disable=SC2086
    node "$script_dir/guard-bulk-memory.mjs" "$wasm_path" "$(em-config BINARYEN_ROOT)/bin/wasm-opt" $WASM_FEATURE_LIMIT
  fi
  # shellcheck disable=SC2086
  "$(em-config BINARYEN_ROOT)/bin/wasm-opt" "$wasm_path" $WASM_FEATURE_LIMIT -q -o /dev/null
  ls -lh "$loader_path" "$wasm_path"
}

build_family() {
  local family="$1"
  local cold_flags="$2"
  local hot_flags="$3"
  local build_mt="$4"
  local work="$build_root/$family"
  local prefix="$work/prefix"
  rm -rf "$work"
  mkdir -p "$prefix"

  printf '\n=== building native family: %s ===\n' "$family"
  write_meson_cross_file "$work/emscripten-cross.ini" "$cold_flags"
  build_brotli "$work" "$prefix" "$cold_flags"
  build_harfbuzz "$work" "$prefix" "$cold_flags" no
  build_freetype "$work" "$prefix" "$cold_flags"
  build_fribidi "$work" "$prefix" "$work/emscripten-cross.ini"
  build_libass "$work" "$prefix" "$hot_flags" "$prefix/lib/libass-st.a" st

  if [[ "$build_mt" == "yes" ]]; then
    local mt_work="$work/mt"
    local mt_prefix="$mt_work/prefix"
    mkdir -p "$mt_prefix"
    write_meson_cross_file "$mt_work/emscripten-cross.ini" "$cold_flags -pthread"
    build_brotli "$mt_work" "$mt_prefix" "$cold_flags -pthread"
    build_harfbuzz "$mt_work" "$mt_prefix" "$cold_flags -pthread" yes
    build_freetype "$mt_work" "$mt_prefix" "$cold_flags -pthread"
    build_fribidi "$mt_work" "$mt_prefix" "$mt_work/emscripten-cross.ini"
    build_libass "$mt_work" "$mt_prefix" "$hot_flags -pthread" "$mt_prefix/lib/libass-mt.a" mt
    link_variant "subtile-libass-simd-mt" "$mt_work" "$mt_prefix" "$mt_prefix/lib/libass-mt.a" "$hot_flags -pthread" \
      "-sENVIRONMENT=worker -sMALLOC=emmalloc -sINITIAL_MEMORY=16777216 -sMAXIMUM_MEMORY=2147483648 -sBINARYEN_EXTRA_PASSES=--skip-pass=memory-packing -sSTACK_SIZE=524288 -sDEFAULT_PTHREAD_STACK_SIZE=262144 -sPTHREAD_POOL_SIZE=Module.pthreadPoolSize||0 -sPTHREAD_POOL_SIZE_STRICT=0"
    link_variant "subtile-libass-simd-st" "$work" "$prefix" "$prefix/lib/libass-st.a" "$hot_flags" \
      "-sENVIRONMENT=worker,web -sMALLOC=emmalloc -sINITIAL_MEMORY=16777216 -sMAXIMUM_MEMORY=1073741824 -sSTACK_SIZE=524288"
  else
    link_variant "subtile-libass-baseline-st" "$work" "$prefix" "$prefix/lib/libass-st.a" "$hot_flags" \
      "-sENVIRONMENT=worker,web -sMALLOC=emmalloc -sINITIAL_MEMORY=16777216 -sMAXIMUM_MEMORY=536870912 -sSTACK_SIZE=524288"
  fi
}

build_family "simd" "$COLD_OPT $SIMD_FEATURES" "$HOT_OPT $SIMD_FEATURES" "yes"
build_family "baseline" "$COLD_OPT" "$HOT_OPT" "no"

# Sync the default artifact path with the simd-mt build.
cp -f "$artifact_dir/subtile-libass-simd-mt.js" "$artifact_dir/subtile-libass.js"
cp -f "$artifact_dir/subtile-libass-simd-mt.wasm" "$artifact_dir/subtile-libass.wasm"

if command -v llvm-nm >/dev/null 2>&1; then
  llvm-nm --defined-only "$artifact_dir/subtile-libass-simd-mt.wasm" >"$artifact_dir/subtile-libass.symbols.txt" || true
fi

emcc_version="$(emcc --version | head -1 | sed 's/"/\\"/g')"
cat >"$artifact_dir/build-metadata.json" <<EOF
{
  "emscripten": "${SUBTILE_EMSCRIPTEN_VERSION}",
  "emcc": "$emcc_version",
  "brotli": "${SUBTILE_BROTLI_VERSION}",
  "freetype": "${SUBTILE_FREETYPE_VERSION}",
  "fribidi": "${SUBTILE_FRIBIDI_VERSION}",
  "harfbuzz": "${SUBTILE_HARFBUZZ_VERSION}",
  "libass": "${SUBTILE_LIBASS_VERSION}",
  "libassSource": "upstream-0.17.5+subtile-patch",
  "variants": [
    "subtile-libass-simd-mt",
    "subtile-libass-simd-st",
    "subtile-libass-baseline-st"
  ],
  "flags": {
    "opt": "-O3 + fp-contract (libass/bridge/atlas), -Oz (setup-only libass files, freetype), -Oz + HB_NO_* (harfbuzz), -Oz (fribidi/brotli), -flto",
    "subtileAtlas": true,
    "subtileMtPool": "sharded-worker-renderers",
    "subtileEventCache": true,
    "largeTiles": true,
    "brotli": true,
    "fontconfig": false,
    "noFilesystem": true,
    "hbNoMt": "st-only",
    "malloc": "emmalloc + subtile_malloc.c thread caches"
  }
}
EOF

printf '\nnative artifacts ready in %s\n' "$artifact_dir"
ls -lh "$artifact_dir"/*.wasm "$artifact_dir"/*.js
