#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root_dir="$(cd "$script_dir/../.." && pwd)"

# shellcheck source=versions.sh
source "$script_dir/versions.sh"

image_name="subtile-emscripten:${SUBTILE_EMSCRIPTEN_VERSION}"

docker build \
  --file "$script_dir/Dockerfile" \
  --tag "$image_name" \
  "$script_dir"

docker run --rm \
  --volume "$root_dir:/workspace" \
  --workdir /workspace \
  --env MAKE_JOBS="${MAKE_JOBS:-}" \
  "$image_name"
