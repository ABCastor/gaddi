#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
# The production verifier is an optional dependency island. Release checks opt into the lockfile explicitly.
if [[ ! -d phone-verifier/node_modules/@simplewebauthn/server ]]; then
  (cd phone-verifier && npm ci --ignore-scripts --no-audit --no-fund)
fi
bash phone-verifier/check.sh
