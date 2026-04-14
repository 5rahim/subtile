#!/usr/bin/env bash
set -euo pipefail

readonly SUBTILE_EMSCRIPTEN_VERSION="3.1.74"
readonly SUBTILE_FREETYPE_VERSION="2.13.3"
readonly SUBTILE_FRIBIDI_VERSION="1.0.16"
readonly SUBTILE_HARFBUZZ_VERSION="10.2.0"
readonly SUBTILE_LIBASS_VERSION="19bc3778f039323a8acad9869a79fa9132617e86"

source_names() {
  printf '%s\n' freetype fribidi harfbuzz libass
}

source_version() {
  case "$1" in
    freetype) printf '%s\n' "$SUBTILE_FREETYPE_VERSION" ;;
    fribidi) printf '%s\n' "$SUBTILE_FRIBIDI_VERSION" ;;
    harfbuzz) printf '%s\n' "$SUBTILE_HARFBUZZ_VERSION" ;;
    libass) printf '%s\n' "$SUBTILE_LIBASS_VERSION" ;;
    *) printf 'unknown source: %s\n' "$1" >&2; return 1 ;;
  esac
}

source_url() {
  case "$1" in
    freetype) printf '%s\n' "https://download.savannah.gnu.org/releases/freetype/freetype-${SUBTILE_FREETYPE_VERSION}.tar.xz" ;;
    fribidi) printf '%s\n' "https://github.com/fribidi/fribidi/releases/download/v${SUBTILE_FRIBIDI_VERSION}/fribidi-${SUBTILE_FRIBIDI_VERSION}.tar.xz" ;;
    harfbuzz) printf '%s\n' "https://github.com/harfbuzz/harfbuzz/releases/download/${SUBTILE_HARFBUZZ_VERSION}/harfbuzz-${SUBTILE_HARFBUZZ_VERSION}.tar.xz" ;;
    libass) printf '%s\n' "https://github.com/libass/libass/archive/${SUBTILE_LIBASS_VERSION}.tar.gz" ;;
    *) printf 'unknown source: %s\n' "$1" >&2; return 1 ;;
  esac
}

source_sha256() {
  case "$1" in
    freetype) printf '%s\n' "0550350666d427c74daeb85d5ac7bb353acba5f76956395995311a9c6f063289" ;;
    fribidi) printf '%s\n' "1b1cde5b235d40479e91be2f0e88a309e3214c8ab470ec8a2744d82a5a9ea05c" ;;
    harfbuzz) printf '%s\n' "620e3468faec2ea8685d32c46a58469b850ef63040b3565cde05959825b48227" ;;
    libass) printf '%s\n' "077a640d0b8a733de7e9d962a0c31afd344a48998ae6889db6cc6ac979fb0cb4" ;;
    *) printf 'unknown source: %s\n' "$1" >&2; return 1 ;;
  esac
}

source_archive() {
  local url
  url="$(source_url "$1")"
  printf '%s\n' "${url##*/}"
}

source_directory() {
  printf '%s-%s\n' "$1" "$(source_version "$1")"
}
