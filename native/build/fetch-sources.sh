#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root_dir="$(cd "$script_dir/../.." && pwd)"

# shellcheck source=versions.sh
source "$script_dir/versions.sh"

sources_dir="${SUBTILE_SOURCES_DIR:-$root_dir/native/sources}"
extract_dir="${SUBTILE_EXTRACT_DIR:-$root_dir/native/.build/src}"

verify_sha256() {
  local sha="$1"
  local file="$2"

  if command -v sha256sum >/dev/null 2>&1; then
    printf '%s  %s\n' "$sha" "$file" | sha256sum -c - >/dev/null
  else
    printf '%s  %s\n' "$sha" "$file" | shasum -a 256 -c - >/dev/null
  fi
}

download_source() {
  local name="$1"
  local url archive sha archive_path partial_path
  url="$(source_url "$name")"
  archive="$(source_archive "$name")"
  sha="$(source_sha256 "$name")"
  archive_path="$sources_dir/$archive"
  partial_path="$archive_path.part"

  if [[ -f "$archive_path" ]] && verify_sha256 "$sha" "$archive_path"; then
    printf 'verified %s\n' "$archive"
    return
  fi

  printf 'fetch %s\n' "$url"
  rm -f "$partial_path"
  curl -L --fail --show-error --output "$partial_path" "$url"
  verify_sha256 "$sha" "$partial_path"
  mv "$partial_path" "$archive_path"
  printf 'verified %s\n' "$archive"
}

extract_source() {
  local name="$1"
  local archive top_dir
  archive="$(source_archive "$name")"
  top_dir="$(source_directory "$name")"

  rm -rf "$extract_dir/$top_dir"
  tar -xf "$sources_dir/$archive" -C "$extract_dir"
  [[ -d "$extract_dir/$top_dir" ]]
}

mkdir -p "$sources_dir" "$extract_dir"

while read -r name; do
  download_source "$name"
  extract_source "$name"
done < <(source_names)

printf 'sources ready in %s\n' "$extract_dir"
