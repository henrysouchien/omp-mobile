#!/usr/bin/env bash
# Start the Metro dev server for Debug builds of the iOS app (scripts/ios-build.sh <udid> Debug).
#
#   scripts/ios-metro.sh [extra `expo start` args]
#
# PORT overrides the default 8081. Stop with Ctrl-C.
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../apps/ios" && pwd)"
cd "$APP_DIR"
exec npx expo start --port "${PORT:-8081}" "$@"
