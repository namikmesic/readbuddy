#!/usr/bin/env bash
# Downloads a prebuilt PDFium (Chrome's PDF engine, as a shared library) into
# src-tauri/pdfium/. The Rust app loads it from there at startup.
#
# Builds come from https://github.com/bblanchon/pdfium-binaries
# Pin a specific build with e.g.: PDFIUM_VERSION=8125 scripts/get-pdfium.sh
set -euo pipefail

arch="$(uname -m)"
# A terminal running under Rosetta reports x86_64 even on Apple Silicon.
# Rust (and therefore the app) is arm64 there, so it needs the arm64 library.
if [[ "$(uname -s)" == Darwin && "$(sysctl -n sysctl.proc_translated 2>/dev/null)" == 1 ]]; then
  arch=arm64
fi

case "$(uname -s)-$arch" in
  Darwin-arm64)            asset=pdfium-mac-arm64 ;;
  Darwin-x86_64)           asset=pdfium-mac-x64 ;;
  Linux-x86_64)            asset=pdfium-linux-x64 ;;
  Linux-aarch64)           asset=pdfium-linux-arm64 ;;
  MINGW*|MSYS*|CYGWIN*)    asset=pdfium-win-x64 ;;
  *) echo "Unsupported platform: $(uname -s)-$arch" >&2; exit 1 ;;
esac

if [[ -n "${PDFIUM_VERSION:-}" ]]; then
  url="https://github.com/bblanchon/pdfium-binaries/releases/download/chromium%2F${PDFIUM_VERSION}/${asset}.tgz"
else
  url="https://github.com/bblanchon/pdfium-binaries/releases/latest/download/${asset}.tgz"
fi

dest="$(cd "$(dirname "$0")/.." && pwd)/src-tauri/pdfium"
rm -rf "$dest" && mkdir -p "$dest"

echo "Downloading $url"
curl -fL "$url" | tar -xz -C "$dest"
echo "Installed PDFium into $dest:"
ls -l "$dest"/lib "$dest"/bin 2>/dev/null || true
