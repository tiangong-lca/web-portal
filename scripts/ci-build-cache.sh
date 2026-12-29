#!/usr/bin/env bash
# The host stores opaque blobs. Only the producing job supplies their digests.
set -euo pipefail
dir=test-results/ci-production-build
socket=/ci-cache/build.sock
files=(manifest.json next-build.tar.gz)
transfer=(curl --disable --noproxy '*' --unix-socket "$socket" --fail --silent --show-error --max-time 20)

case "$1" in
  publish)
    hashes=()
    for file in "${files[@]}"; do
      hash=$(sha256sum "$dir/$file")
      hash=${hash%% *}
      "${transfer[@]}" --upload-file "$dir/$file" "http://localhost/$hash" --output /dev/null
      hashes+=("$hash")
    done
    printf 'receipt=%s.%s\n' "${hashes[@]}" >> "$GITHUB_OUTPUT"
    ;;
  fetch)
    [[ "$BUILD_RECEIPT" =~ ^([a-f0-9]{64})\.([a-f0-9]{64})$ ]] || exit 1
    hashes=("${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}")
    mkdir -p "$dir"
    tmp=$(mktemp -d "$dir/.fetch.XXXXXXXX")
    trap 'rm -rf "$tmp"' EXIT
    for i in "${!files[@]}"; do
      file=$tmp/${files[i]}
      "${transfer[@]}" "http://localhost/${hashes[i]}" --output "$file"
      printf '%s  %s\n' "${hashes[i]}" "$file" | sha256sum --check --strict
    done
    mv "$tmp/manifest.json" "$tmp/next-build.tar.gz" "$dir/"
    if [ -n "${GITHUB_OUTPUT:-}" ]; then
      printf 'hit=true\n' >> "$GITHUB_OUTPUT"
    fi
    ;;
  *) exit 2 ;;
esac
