#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
mkdir -p public
rm -f public/capture-extension.zip
if command -v zip >/dev/null 2>&1; then
  (cd capture-extension && zip -qr ../public/capture-extension.zip .)
else
  printf '%s\n' 'zip command not found; use scripts/build-extension.ps1 on Windows' >&2
  exit 1
fi
