#!/usr/bin/env bash
# Build, install, launch and screenshot the OMP Mobile iOS app on a simulator.
#
#   scripts/ios-build.sh <simulator-udid> [Debug|Release] [--clean]
#
# Release embeds the JS bundle (no Metro). Debug loads JS from Metro: start scripts/ios-metro.sh first.
# Proof of launch is the process still being alive after 4s (iOS 27 kills apps that skip the UIScene
# life cycle right after `simctl launch` returns a pid), then a screenshot at
# /tmp/omp-mobile-ios-<config>.png (SCREENSHOT_DELAY, default 3s, lets the terminal WebView paint).
set -euo pipefail

usage() {
  echo "usage: $0 <simulator-udid> [Debug|Release] [--clean]" >&2
  exit 2
}

UDID=""
CONFIG="Debug"
CLEAN=0
for arg in "$@"; do
  case "$arg" in
    --clean) CLEAN=1 ;;
    Debug | Release) CONFIG="$arg" ;;
    -h | --help) usage ;;
    -*) usage ;;
    *) if [[ -z "$UDID" ]]; then UDID="$arg"; else usage; fi ;;
  esac
done
[[ -n "$UDID" ]] || usage

BUNDLE_ID="dev.omp.mobile"
SCHEME="OMPMobile"
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../apps/ios" && pwd)"
DERIVED_DATA="${DERIVED_DATA:-/tmp/omp-mobile-dd/ios}"
SCREENSHOT="${SCREENSHOT:-/tmp/omp-mobile-ios-${CONFIG}.png}"
POD="${POD:-/opt/homebrew/bin/pod}"
SCREENSHOT_DELAY="${SCREENSHOT_DELAY:-3}"
LOG_DIR="${LOG_DIR:-/tmp/omp-mobile-dd/logs}"
mkdir -p "$LOG_DIR"
BUILD_LOG="$LOG_DIR/xcodebuild-${CONFIG}.log"

step() { printf '\n==> %s\n' "$*"; }

cd "$APP_DIR"

step "expo prebuild --platform ios$([[ $CLEAN == 1 ]] && echo ' --clean')"
PREBUILD_ARGS=(--platform ios --no-install)
[[ $CLEAN == 1 ]] && PREBUILD_ARGS+=(--clean)
CI=1 npx expo prebuild "${PREBUILD_ARGS[@]}"

step "pod install"
(cd ios && "$POD" install)

step "xcodebuild $CONFIG (log: $BUILD_LOG)"
set +e
xcodebuild \
  -workspace "ios/${SCHEME}.xcworkspace" \
  -scheme "$SCHEME" \
  -configuration "$CONFIG" \
  -sdk iphonesimulator \
  -destination "id=$UDID" \
  -derivedDataPath "$DERIVED_DATA" \
  ALWAYS_SEARCH_USER_PATHS=NO \
  build >"$BUILD_LOG" 2>&1
STATUS=$?
set -e
if [[ $STATUS -ne 0 ]]; then
  grep -E "error:|\*\* BUILD FAILED \*\*" "$BUILD_LOG" | head -40 >&2 || true
  echo "xcodebuild failed ($STATUS); full log: $BUILD_LOG" >&2
  exit "$STATUS"
fi
grep -E "\*\* BUILD SUCCEEDED \*\*" "$BUILD_LOG"

APP_PATH="$DERIVED_DATA/Build/Products/${CONFIG}-iphonesimulator/${SCHEME}.app"
[[ -d "$APP_PATH" ]] || { echo "missing app bundle: $APP_PATH" >&2; exit 1; }

step "install + launch on $UDID"
xcrun simctl bootstatus "$UDID" -b >/dev/null
xcrun simctl terminate "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
xcrun simctl install "$UDID" "$APP_PATH"
xcrun simctl launch "$UDID" "$BUNDLE_ID"
sleep 4

step "assert $BUNDLE_ID is alive"
# Match the exact job label: other bundle ids may share this prefix.
if ! xcrun simctl spawn "$UDID" launchctl list | grep -F "UIKitApplication:${BUNDLE_ID}["; then
  echo "$BUNDLE_ID is not running 4s after launch (crashed or killed)." >&2
  exit 1
fi

step "screenshot (after ${SCREENSHOT_DELAY}s more for the WebView's first paint)"
sleep "$SCREENSHOT_DELAY"
xcrun simctl io "$UDID" screenshot "$SCREENSHOT"
echo "screenshot: $SCREENSHOT"
