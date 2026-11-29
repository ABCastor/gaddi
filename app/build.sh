#!/bin/bash
set -euo pipefail
APP_DIR="$(cd "$(dirname "$0")" && pwd)"
DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
export DEVELOPER_DIR
BUNDLE="$APP_DIR/build/Gaddi.app"
mkdir -p "$BUNDLE/Contents/MacOS" "$APP_DIR/build/module-cache"
SDK="$(/usr/bin/xcrun --sdk macosx --show-sdk-path)"
ARCH="$(uname -m)"
/usr/bin/xcrun swiftc -whole-module-optimization -swift-version 5 -O -target "$ARCH-apple-macosx26.0" -sdk "$SDK" \
  -module-cache-path "$APP_DIR/build/module-cache" \
  -framework AppKit -framework LocalAuthentication -framework Security \
  -framework UserNotifications -framework CryptoKit -framework SwiftUI \
  "$APP_DIR"/Sources/*.swift -o "$BUNDLE/Contents/MacOS/Gaddi"
cp "$APP_DIR/Info.plist" "$BUNDLE/Contents/Info.plist"
mkdir -p "$BUNDLE/Contents/Resources"
# The app is set in the system face (Crossfeed's design); no font travels with it. A bundle built before keeps none.
rm -rf "$BUNDLE/Contents/Resources/Fonts"
cp "$APP_DIR/Gaddi.icns" "$BUNDLE/Contents/Resources/Gaddi.icns"
/usr/bin/codesign -s - --force --deep "$BUNDLE" >&2
printf '%s\n' "$BUNDLE"
