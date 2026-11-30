#!/usr/bin/env bash
# README visuals, in two parts (docs/media/README.md):
#   bash docs/media/render.sh approval   approval.png: the shipping card, offscreen, from a synthetic request. Safe anywhere.
#   bash docs/media/render.sh demo       browser.png and demo.gif: a live demo through an installed, running Gaddi.
set -euo pipefail
cd "$(dirname "$0")/../.."
case "${1:-}" in
  approval)
    mkdir -p tests/.state/readme app/build/module-cache
    SOURCES=()
    for file in app/Sources/*.swift; do [[ "$(basename "$file")" == main.swift ]] || SOURCES+=("$file"); done
    DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}" /usr/bin/xcrun swiftc -swift-version 5 \
      -module-cache-path app/build/module-cache \
      -framework AppKit -framework CryptoKit -framework LocalAuthentication -framework Security -framework UserNotifications -framework SwiftUI \
      "${SOURCES[@]}" docs/media/render-approval.swift -o tests/.state/readme/render
    tests/.state/readme/render tests/.state/readme docs/media/approval.png
    ;;
  demo)
    # Needs the installed Gaddi, its broker and Chrome: never run it from an agent's test round.
    GADDI_DEMO_CAPTURE=1 python3 docs/media/demo.py
    vhs docs/media/demo.tape
    ;;
  *) echo "usage: bash docs/media/render.sh approval|demo" >&2; exit 2 ;;
esac
