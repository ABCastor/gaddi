#!/bin/bash
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
STATE="$REPO/tests/.state/app-visibility-$$"
mkdir -p "$STATE" "$REPO/app/build/module-cache"
node "$REPO/tests/app/background.ts"
if node "$REPO/tests/app/background.ts" AUTO_FOCUS > "$STATE/focus-mutation.log" 2>&1; then
  echo 'FAIL automatic focus mutation passed'; exit 1
fi
grep -Fq 'automatic approval presentation must not take focus' "$STATE/focus-mutation.log"
echo 'FALSIFIED automatic focus: routing automatic presentation through the explicit activating open fails the focus check'
for entry in 'SHEET_STAYS§SHEET-CLEAR: the panel closes before the Touch ID sheet' 'ALERT_COVERED§SHEET-CLEAR: the panel closes before the phone alert' \
             'HOLD_TAB§HOLD-QUIET: a hold switches no tab of a surface the user is in'; do
  name="${entry%%§*}"; expect="${entry#*§}"
  if node "$REPO/tests/app/background.ts" "$name" > "$STATE/$name.log" 2>&1; then echo "FAIL $name mutation passed"; exit 1; fi
  grep -Fq "$expect" "$STATE/$name.log" || { tail -5 "$STATE/$name.log"; echo "FAIL $name: \"$expect\" must fail"; exit 1; }
  echo "FALSIFIED $name: \"$expect\" failed"
done
compile() {
  DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer /usr/bin/xcrun swiftc -whole-module-optimization -swift-version 5 \
    -module-cache-path "$REPO/app/build/module-cache" -framework AppKit -framework CryptoKit \
    "$REPO/app/Sources/SocketClient.swift" "$1" "$REPO/app/Sources/Words.swift" \
    "$REPO/tests/app/visibility.swift" -o "$2"
}
compile "$REPO/app/Sources/Protocol.swift" "$STATE/visibility"
"$STATE/visibility"
python3 - "$REPO/app/Sources/Protocol.swift" "$STATE/Protocol.swift" <<'PY'
from pathlib import Path
import sys
source = Path(sys.argv[1]).read_text()
old = 'presented = pending\n        return true'
assert source.count(old) == 1
Path(sys.argv[2]).write_text(source.replace(old, 'presented = pending\n        return false'))
PY
compile "$STATE/Protocol.swift" "$STATE/no-presentation"
if "$STATE/no-presentation" > "$STATE/mutation.log" 2>&1; then
  echo 'FAIL invisible approval mutation passed'; exit 1
fi
grep -Fq 'FAIL pending snapshot presents even without notifications or events' "$STATE/mutation.log"
echo 'FALSIFIED invisible approvals: suppressing automatic presentation fails the original notification-independent visibility path'
python3 - "$REPO/app/Sources/Protocol.swift" "$STATE/Protocol-dismiss.swift" <<'PY'
from pathlib import Path
import sys
source = Path(sys.argv[1]).read_text()
old = 'reviewing = false\n        return true'
assert source.count(old) == 1
Path(sys.argv[2]).write_text(source.replace(old, 'reviewing = false\n        return false'))
PY
compile "$STATE/Protocol-dismiss.swift" "$STATE/no-dismissal"
if "$STATE/no-dismissal" > "$STATE/dismissal-mutation.log" 2>&1; then
  echo 'FAIL stale review mutation passed'; exit 1
fi
grep -Fq 'FAIL the last approval closes its finished review' "$STATE/dismissal-mutation.log"
echo 'FALSIFIED stale review: retaining the last resolved approval window fails the queue lifecycle check'
python3 - "$REPO/app/Sources/Protocol.swift" "$STATE/Protocol-float.swift" <<'PY'
from pathlib import Path
import sys
source = Path(sys.argv[1]).read_text()
old = 'release(floating && now.timeIntervalSince(openedAt) >= Self.handbackGrace)'
assert source.count(old) == 1
Path(sys.argv[2]).write_text(source.replace(old, 'release(floating)'))
PY
compile "$STATE/Protocol-float.swift" "$STATE/no-handback"
if "$STATE/no-handback" > "$STATE/float-mutation.log" 2>&1; then
  echo 'FAIL review handback mutation passed'; exit 1
fi
grep -Fq 'FAIL the activation macOS hands back right after a banner does not bury the review' "$STATE/float-mutation.log"
echo 'FALSIFIED review float: dropping the review on the first activation elsewhere buries it after a banner opens it'
