#!/bin/bash
# Offscreen renders of every tab, the panel and the window, light and dark, from synthetic snapshots (app/Tools/Render.swift).
# Nothing appears on screen; no broker, key or browser is used.   Usage: bash app/render.sh <output directory>
set -euo pipefail
APP_DIR="$(cd "$(dirname "$0")" && pwd)"
OUT="${1:?usage: bash app/render.sh <output directory>}"
DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
export DEVELOPER_DIR
mkdir -p "$APP_DIR/build/module-cache"
SOURCES=()
for file in "$APP_DIR"/Sources/*.swift; do [[ "$(basename "$file")" == main.swift ]] || SOURCES+=("$file"); done
/usr/bin/xcrun swiftc -swift-version 5 -O -target "$(uname -m)-apple-macosx26.0" -sdk "$(/usr/bin/xcrun --sdk macosx --show-sdk-path)" \
  -module-cache-path "$APP_DIR/build/module-cache" \
  -framework AppKit -framework LocalAuthentication -framework Security -framework UserNotifications -framework CryptoKit -framework SwiftUI \
  "${SOURCES[@]}" "$APP_DIR/Tools/Render.swift" -o "$APP_DIR/build/render"
"$APP_DIR/build/render" "$OUT"
