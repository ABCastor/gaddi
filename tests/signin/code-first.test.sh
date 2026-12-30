#!/usr/bin/env bash
# SIGNIN-CODE-FIRST with a fake op only: no real op, token, item or browser.
set -euo pipefail
cd "$(dirname "$0")/../.."
node tests/signin/code-first.test.ts
