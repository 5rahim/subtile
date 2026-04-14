#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root_dir="$(cd "$script_dir/../.." && pwd)"

# shellcheck source=versions.sh
source "$script_dir/versions.sh"

build_dir="${SUBTILE_NATIVE_BUILD_DIR:-$root_dir/native/.build/wasm}"
src_dir="${SUBTILE_EXTRACT_DIR:-$root_dir/native/.build/src}"
prefix_dir="$build_dir/prefix"
artifact_dir="$root_dir/native/artifacts"
jobs="${MAKE_JOBS:-$(getconf _NPROCESSORS_ONLN 2>/dev/null || printf '4')}"

export EMCC_STRICT=0
export PKG_CONFIG_PATH="$prefix_dir/lib/pkgconfig"
export EM_PKG_CONFIG_PATH="$PKG_CONFIG_PATH"
export CFLAGS="${CFLAGS:-} -Oz -fPIC -pthread"
export CXXFLAGS="${CXXFLAGS:-} -Oz -fPIC -pthread"
export LDFLAGS="${LDFLAGS:-} -Oz"

mkdir -p "$build_dir" "$artifact_dir"
"$script_dir/fetch-sources.sh"

write_meson_cross_file() {
  cat >"$build_dir/emscripten-cross.ini" <<'EOF'
[binaries]
c = 'emcc'
cpp = 'em++'
ar = 'emar'
strip = 'emstrip'
pkgconfig = 'pkg-config'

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

build_freetype() {
  local with_harfbuzz="$1"
  local target="$build_dir/freetype-$with_harfbuzz"
  copy_source freetype "$target"

  pushd "$target" >/dev/null
  emconfigure ./configure \
    --host=wasm32-unknown-emscripten \
    --prefix="$prefix_dir" \
    --enable-static \
    --disable-shared \
    --with-zlib=no \
    --with-bzip2=no \
    --with-png=no \
    --with-harfbuzz="$with_harfbuzz"
  emmake make -j"$jobs"
  emmake make install
  popd >/dev/null
}

build_fribidi() {
  meson setup "$build_dir/fribidi-build" "$src_dir/$(source_directory fribidi)" \
    --cross-file "$build_dir/emscripten-cross.ini" \
    --prefix "$prefix_dir" \
    --libdir lib \
    --buildtype minsize \
    --default-library static \
    -Ddocs=false \
    -Dbin=false \
    -Dtests=false
  meson compile -C "$build_dir/fribidi-build" -j "$jobs"
  meson install -C "$build_dir/fribidi-build"
}

build_harfbuzz() {
  local target="$build_dir/harfbuzz"
  copy_source harfbuzz "$target"

  meson setup "$build_dir/harfbuzz-build" "$target" \
    --cross-file "$build_dir/emscripten-cross.ini" \
    --prefix "$prefix_dir" \
    --libdir lib \
    --buildtype minsize \
    --default-library static \
    -Dglib=disabled \
    -Dgobject=disabled \
    -Dcairo=disabled \
    -Dchafa=disabled \
    -Dicu=disabled \
    -Dgraphite2=disabled \
    -Dfreetype=enabled \
    -Dtests=disabled \
    -Ddocs=disabled \
    -Ddoc_tests=false \
    -Dutilities=disabled \
    -Dbenchmark=disabled \
    -Dintrospection=disabled \
    -Dwith_libstdcxx=false
  meson compile -C "$build_dir/harfbuzz-build" -j "$jobs"
  meson install -C "$build_dir/harfbuzz-build"
}

build_libass() {
  local target="$build_dir/libass"
  copy_source libass "$target"

  pushd "$target" >/dev/null
  if [[ ! -x ./configure ]]; then
    ./autogen.sh
  fi

  # autoconf's unprototyped probes trip wasm function signature checks
  env \
    ac_cv_search_libiconv_open=no \
    ac_cv_search_iconv_open='none required' \
    ac_cv_search_lrint='none required' \
  emconfigure ./configure \
    --host=wasm32-unknown-emscripten \
    --prefix="$prefix_dir" \
    --enable-static \
    --disable-shared \
    --disable-fontconfig \
    --disable-libunibreak \
    --disable-require-system-font-provider \
    --disable-asm \
    --enable-pthreads
  # keep generated autotools files newer than their inputs
  touch aclocal.m4 configure Makefile.in
  env \
    ac_cv_search_libiconv_open=no \
    ac_cv_search_iconv_open='none required' \
    ac_cv_search_lrint='none required' \
    emmake make -j"$jobs"
  emmake make install
  popd >/dev/null
}

link_bridge() {
  local bridge_obj exports runtime_exports loader_path wasm_path
  bridge_obj="$build_dir/bridge.o"
  loader_path="$artifact_dir/subtile-libass.js"
  wasm_path="$artifact_dir/subtile-libass.wasm"
  exports='["_subtile_alloc","_subtile_free","_subtile_ass_image_layout","_subtile_ass_event_layout","_subtile_ass_style_layout","_subtile_ass_track_layout","_subtile_renderer_create","_subtile_renderer_destroy","_subtile_renderer_last_error","_subtile_renderer_set_log_level","_subtile_renderer_resize","_subtile_renderer_set_margins","_subtile_renderer_set_use_margins","_subtile_renderer_set_pixel_aspect","_subtile_renderer_set_font_scale","_subtile_renderer_set_line_spacing","_subtile_renderer_set_line_position","_subtile_renderer_set_shaping_level","_subtile_renderer_set_hinting","_subtile_renderer_set_memory_limits","_subtile_renderer_threads_supported","_subtile_renderer_set_thread_count","_subtile_renderer_reload_fonts","_subtile_renderer_set_default_font","_subtile_renderer_set_fallback_font","_subtile_renderer_add_font","_subtile_renderer_create_track","_subtile_renderer_load_track","_subtile_renderer_process_data","_subtile_renderer_process_codec_private","_subtile_renderer_process_chunk","_subtile_renderer_clear_track","_subtile_renderer_render_frame","_subtile_renderer_last_change","_subtile_renderer_last_image_count","_subtile_renderer_track_color_space","_subtile_renderer_track_ptr","_subtile_renderer_set_check_readorder","_subtile_renderer_step_sub","_subtile_renderer_event_count","_subtile_renderer_style_count","_subtile_renderer_alloc_event","_subtile_renderer_alloc_style","_subtile_renderer_event_ptr","_subtile_renderer_style_ptr","_subtile_renderer_set_event_string","_subtile_renderer_set_style_string","_subtile_renderer_remove_event","_subtile_renderer_remove_style","_subtile_renderer_remove_all_events","_subtile_renderer_style_override","_subtile_renderer_style_override_from_index","_subtile_renderer_disable_style_override"]'
  runtime_exports='["HEAP8","HEAPU8","HEAP16","HEAPU16","HEAP32","HEAPU32","HEAPF64","wasmMemory"]'

  emcc -pthread -Oz -flto -c \
    "$root_dir/native/bridge/bridge.c" \
    -I"$root_dir/native/bridge" \
    -I"$prefix_dir/include" \
    -o "$bridge_obj"

  em++ -pthread -Oz -flto \
    "$bridge_obj" \
    -L"$prefix_dir/lib" \
    -lass -lfreetype -lharfbuzz -lfribidi -lm \
    -o "$loader_path" \
    -sMODULARIZE=1 \
    -sEXPORT_ES6=1 \
    -sINCOMING_MODULE_JS_API='["locateFile","mainScriptUrlOrBlob","wasmBinary","print","printErr"]' \
    -sENVIRONMENT=worker \
    -sPTHREAD_POOL_SIZE='!navigator.userAgent.toLowerCase().includes("firefox") && self.crossOriginIsolated ? Math.min(Math.max(1, (navigator.hardwareConcurrency || 2) - 2), 8) : 0' \
    -sALLOW_MEMORY_GROWTH=1 \
    -sMAXIMUM_MEMORY=2147483648 \
    -sINITIAL_MEMORY=67108864 \
    -sSTACK_SIZE=1048576 \
    -sNO_FILESYSTEM=1 \
    -sASSERTIONS=0 \
    -sMALLOC=emmalloc \
    -sWASM_BIGINT=1 \
    -sEXPORTED_FUNCTIONS="$exports" \
    -sEXPORTED_RUNTIME_METHODS="$runtime_exports"

  node "$script_dir/patch-emgl-high-memory.mjs" "$loader_path"

  if command -v llvm-nm >/dev/null 2>&1; then
    llvm-nm --defined-only "$wasm_path" >"$artifact_dir/subtile-libass.symbols.txt" || true
  fi
}

write_metadata() {
  local emcc_version
  emcc_version="$(emcc --version | head -1 | sed 's/"/\\"/g')"
  cat >"$artifact_dir/build-metadata.json" <<EOF
{
  "emscripten": "${SUBTILE_EMSCRIPTEN_VERSION}",
  "emcc": "$emcc_version",
  "freetype": "${SUBTILE_FREETYPE_VERSION}",
  "fribidi": "${SUBTILE_FRIBIDI_VERSION}",
  "harfbuzz": "${SUBTILE_HARFBUZZ_VERSION}",
  "libass": "${SUBTILE_LIBASS_VERSION}",
  "flags": {
    "strict": false,
    "pthreads": true,
    "allowMemoryGrowth": true,
    "maximumMemory": "2GB",
    "noFilesystem": true
  }
}
EOF
}

rm -rf "$build_dir/fribidi-build" "$build_dir/harfbuzz-build" "$prefix_dir"
mkdir -p "$prefix_dir"
write_meson_cross_file
build_freetype no
build_harfbuzz
build_freetype yes
build_fribidi
build_libass
link_bridge
write_metadata

printf 'native artifacts ready in %s\n' "$artifact_dir"
