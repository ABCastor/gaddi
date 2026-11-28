#!/usr/bin/env bash
# KIND-TABLE, KIND-SETTINGS, KIND-SIGNED, KIND-CARD and KIND-GRANT rules, pure; the broker wiring is tests/gates/kinds.test.sh.
# The falsification run breaks each rule in a disposable copy and wants its check to turn red.
set -euo pipefail
cd "$(dirname "$0")/../.."
env -u GADDI_POLICY_OFF node tests/policy/kinds.ts
node tests/policy/kinds.falsify.ts
