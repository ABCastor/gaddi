#!/bin/bash
# Renders the production SwiftUI views offscreen (never on screen) and checks them through their probes: tests/app/card.swift.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
STATE="$REPO/tests/.state/app-card-$$"
mkdir -p "$STATE" "$REPO/app/build/module-cache"
SOURCES=()
for file in "$REPO"/app/Sources/*.swift; do [[ "$(basename "$file")" == main.swift ]] || SOURCES+=("$file"); done
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer /usr/bin/xcrun swiftc -whole-module-optimization -swift-version 5 \
  -module-cache-path "$REPO/app/build/module-cache" \
  -framework AppKit -framework CryptoKit -framework LocalAuthentication -framework Security -framework UserNotifications -framework SwiftUI \
  "${SOURCES[@]}" "$REPO/tests/app/shots.swift" "$REPO/tests/app/card.swift" -o "$STATE/card"
"$STATE/card" "$STATE"
