#!/usr/bin/env bash
set -euo pipefail

readonly SUBTILE_EMSCRIPTEN_VERSION="6.0.12"
readonly SUBTILE_FREETYPE_VERSION="2.15.0"
readonly SUBTILE_FRIBIDI_VERSION="1.0.18"
readonly SUBTILE_HARFBUZZ_VERSION="15.2.0"
readonly SUBTILE_BROTLI_VERSION="1.2.1"
readonly SUBTILE_LIBASS_VERSION="0.17.5"

source_names() {
  printf '%s\n' brotli freetype fribidi harfbuzz libass
}

source_version() {
  case "$1" in
    brotli) printf '%s\n' "$SUBTILE_BROTLI_VERSION" ;;
    freetype) printf '%s\n' "$SUBTILE_FREETYPE_VERSION" ;;
    fribidi) printf '%s\n' "$SUBTILE_FRIBIDI_VERSION" ;;
    harfbuzz) printf '%s\n' "$SUBTILE_HARFBUZZ_VERSION" ;;
    libass) printf '%s\n' "$SUBTILE_LIBASS_VERSION" ;;
    *) printf 'unknown source: %s\n' "$1" >&2; return 1 ;;
  esac
}

source_url() {
  case "$1" in
    brotli) printf '%s\n' "https://github.com/google/brotli/archive/refs/tags/v${SUBTILE_BROTLI_VERSION}.tar.gz" ;;
    freetype) printf '%s\n' "https://download.savannah.gnu.org/releases/freetype/freetype-${SUBTILE_FREETYPE_VERSION}.tar.xz" ;;
    fribidi) printf '%s\n' "https://github.com/fribidi/fribidi/releases/download/v${SUBTILE_FRIBIDI_VERSION}/fribidi-${SUBTILE_FRIBIDI_VERSION}.tar.xz" ;;
    harfbuzz) printf '%s\n' "https://github.com/harfbuzz/harfbuzz/releases/download/${SUBTILE_HARFBUZZ_VERSION}/harfbuzz-${SUBTILE_HARFBUZZ_VERSION}.tar.xz" ;;
    libass) printf '%s\n' "https://github.com/libass/libass/releases/download/${SUBTILE_LIBASS_VERSION}/libass-${SUBTILE_LIBASS_VERSION}.tar.xz" ;;
    *) printf 'unknown source: %s\n' "$1" >&2; return 1 ;;
  esac
}

source_sha256() {
  case "$1" in
    brotli) printf '%s\n' "98d35d11a78dc453aebb7d10c3748f3f73ff78c8267c0dc697b8631f67bf7e8f" ;;
    freetype) printf '%s\n' "93cd47eb719c325107f2d3cf087d06299e944c3b48a40b55537302304dea1dd5" ;;
    fribidi) printf '%s\n' "1de5e8073d035388b71d0b2d452b1da1f8caeea8a7702997b401fe1b6250727f" ;;
    harfbuzz) printf '%s\n' "e2ec49090744383cdbe7df808c1cedaafba06a97be8dc4211fe546ba585f12cb" ;;
    libass) printf '%s\n' "2dca25c0e0c837ddf00b52011b3f82cac1e4ddd3ad018227806b0c2288864acc" ;;
    *) printf 'unknown source: %s\n' "$1" >&2; return 1 ;;
  esac
}

source_archive() {
  case "$1" in
    brotli) printf '%s\n' "brotli-${SUBTILE_BROTLI_VERSION}.tar.gz" ;;
    *)
      local url
      url="$(source_url "$1")"
      printf '%s\n' "${url##*/}"
      ;;
  esac
}

source_directory() {
  printf '%s-%s\n' "$1" "$(source_version "$1")"
}
