#!/bin/bash
# Multi-profile Chrome recovery with disposable Chrome for Testing profiles:
# reopen after quit, restart after stall when the other profile was last used, and missing-profile refusal.
set -euo pipefail
cd "$(dirname "$0")/../.."
node tests/bridge/chrome-heal-profile.ts
