#!/bin/bash
# Start on the Mac once. No authentication is requested until the owner compares both screens.
set -eu
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
cd "$(dirname "$0")"
node manage.mjs pair
exec node device-check.mjs
