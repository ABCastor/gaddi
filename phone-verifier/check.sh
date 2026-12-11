#!/usr/bin/env bash
# Optional phone subsystem: install this package's pinned verifier separately, never as a base broker dependency.
set -euo pipefail
cd "$(dirname "$0")/.."
node phone-verifier/device-slot.test.mjs
node phone-web/test/devices.test.mjs
node phone-verifier/broker.test.mjs
TEST_FILE="$PWD/tests/gates/phone-passkey.test.sh"
source tests/gates/_lib.sh
set +e # gate_main checks the deliberately non-zero ungated run itself.
gate_main
