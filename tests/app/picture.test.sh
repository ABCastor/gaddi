#!/bin/bash
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
. "$REPO/tests/app/swift-sources.sh"
STATE="$REPO/tests/.state/app-picture-$$"
mkdir -p "$STATE" "$REPO/app/build/module-cache"
swift_sources "$REPO/app/Sources"
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer /usr/bin/xcrun swiftc -whole-module-optimization -swift-version 5 \
  -module-cache-path "$REPO/app/build/module-cache" \
  -framework AppKit -framework CryptoKit -framework LocalAuthentication -framework Security -framework UserNotifications -framework SwiftUI \
  "${SWIFT_SOURCES[@]}" \
  "$REPO/tests/app/picture.swift" -o "$STATE/picture"
"$STATE/picture" "$STATE"
# Falsify: without the closer look, a narrow view shrinks the target below its floor.
MUTANT="$STATE/mutant"; mkdir -p "$MUTANT"; cp "$REPO"/app/Sources/*.swift "$MUTANT/"
perl -0pi -e 's/let scale = max\(fit, min\(readable, closest\)\) \/\* PICTURE_CLOSER_TEST_POINT \*\//let scale = fit/ or die "PICTURE_CLOSER_TEST_POINT not found\n"' "$MUTANT/Picture.swift"
swift_sources "$MUTANT"
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer /usr/bin/xcrun swiftc -whole-module-optimization -swift-version 5 \
  -module-cache-path "$REPO/app/build/module-cache" \
  -framework AppKit -framework CryptoKit -framework LocalAuthentication -framework Security -framework UserNotifications -framework SwiftUI \
  "${SWIFT_SOURCES[@]}" \
  "$REPO/tests/app/picture.swift" -o "$STATE/picture-mutant"
if out=$("$STATE/picture-mutant" "$STATE" 2>&1); then echo "FAIL app picture: the mutation without the closer look survived"; exit 1; fi
grep -q "FAIL the target is drawn at least 65×20pt" <<<"$out" || { tail -n 3 <<<"$out"; echo "FAIL app picture: the mutation failed for an unrelated reason"; exit 1; }
echo "FALSIFIED app picture: without the closer look a narrow view draws the target below 65×20pt"
# DRAG-PICTURE falsify: a drag drawn with only its start mark must fail the two-mark check by name.
MUTANT="$STATE/mutant-drag"; mkdir -p "$MUTANT"; cp "$REPO"/app/Sources/*.swift "$MUTANT/"
perl -0pi -e 's/let marks = approval\.drag\.map \{ \[\$0\.from, \$0\.to\] \}/let marks = approval.drag.map { [\$0.from] }/ or die "drag marks not found\n"' "$MUTANT/Picture.swift"
swift_sources "$MUTANT"
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer /usr/bin/xcrun swiftc -whole-module-optimization -swift-version 5 \
  -module-cache-path "$REPO/app/build/module-cache" \
  -framework AppKit -framework CryptoKit -framework LocalAuthentication -framework Security -framework UserNotifications -framework SwiftUI \
  "${SWIFT_SOURCES[@]}" \
  "$REPO/tests/app/picture.swift" -o "$STATE/picture-mutant-drag"
if out=$("$STATE/picture-mutant-drag" "$STATE" 2>&1); then echo "FAIL app picture: the one-mark drag mutation survived"; exit 1; fi
grep -q "FAIL ASSERT_DRAG_MARKS: a drag picture keeps both marks" <<<"$out" || { tail -n 3 <<<"$out"; echo "FAIL app picture: the drag mutation failed for an unrelated reason"; exit 1; }
echo "FALSIFIED app picture: a drag drawn with one mark fails ASSERT_DRAG_MARKS"
