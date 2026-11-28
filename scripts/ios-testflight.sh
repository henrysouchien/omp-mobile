#!/usr/bin/env bash
# Archive OMP Mobile (Release, JS bundle embedded) and upload it to App Store Connect for TestFlight.
#
#   scripts/ios-testflight.sh <APPLE_TEAM_ID> [--archive-only]
#
# Signing is automatic (-allowProvisioningUpdates): Xcode must be signed in to an Apple ID on the team, and mints the
# Apple Distribution certificate, the explicit App ID and the App Store profile on first use. The upload needs an App
# Store Connect app record for bundle id dev.omp.mobile (created once on appstoreconnect.apple.com). The build number is
# the UTC minute (YYYYMMDDHHMM), so every upload is higher than the last; the version stays app.config.ts's `version`.
# --archive-only stops after the archive (no export, no upload).
set -euo pipefail

usage() {
  echo "usage: $0 <APPLE_TEAM_ID> [--archive-only]" >&2
  exit 2
}

TEAM_ID=""
ARCHIVE_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --archive-only) ARCHIVE_ONLY=1 ;;
    -h | --help) usage ;;
    -*) usage ;;
    *) if [[ -z "$TEAM_ID" ]]; then TEAM_ID="$arg"; else usage; fi ;;
  esac
done
[[ -n "$TEAM_ID" ]] || usage
[[ "$TEAM_ID" =~ ^[A-Z0-9]{10}$ ]] || { echo "APPLE_TEAM_ID must be 10 uppercase letters/digits: $TEAM_ID" >&2; exit 2; }

SCHEME="OMPMobile"
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../apps/ios" && pwd)"
POD="${POD:-/opt/homebrew/bin/pod}"
BUILD_NUMBER="$(date -u +%Y%m%d%H%M)"
OUT_DIR="/tmp/omp-mobile-dd/testflight/$BUILD_NUMBER"
ARCHIVE="$OUT_DIR/$SCHEME.xcarchive"
LOG_DIR="/tmp/omp-mobile-dd/logs"
mkdir -p "$OUT_DIR" "$LOG_DIR"

step() { printf '\n==> %s\n' "$*"; }
# Runs xcodebuild with its log in a file; on failure prints the errors and the log path.
xcb() {
  local log="$1"
  shift
  if ! xcodebuild "$@" >"$log" 2>&1; then
    grep -E "error:|\*\* (ARCHIVE|EXPORT) FAILED \*\*" "$log" | head -40 >&2 || true
    echo "xcodebuild failed; full log: $log" >&2
    exit 1
  fi
}

cd "$APP_DIR"
export APPLE_TEAM_ID="$TEAM_ID" OMP_IOS_BUILD_NUMBER="$BUILD_NUMBER"

step "expo prebuild --platform ios (team $TEAM_ID, build $BUILD_NUMBER)"
CI=1 npx expo prebuild --platform ios --no-install

step "pod install"
"$POD" install --project-directory=ios

step "xcodebuild archive (log: $LOG_DIR/xcodebuild-archive.log)"
xcb "$LOG_DIR/xcodebuild-archive.log" \
  -workspace "ios/${SCHEME}.xcworkspace" \
  -scheme "$SCHEME" \
  -configuration Release \
  -destination "generic/platform=iOS" \
  -archivePath "$ARCHIVE" \
  -allowProvisioningUpdates \
  "DEVELOPMENT_TEAM=$TEAM_ID" \
  CODE_SIGN_STYLE=Automatic \
  archive
echo "archive: $ARCHIVE"
[[ $ARCHIVE_ONLY == 1 ]] && exit 0

cat >"$OUT_DIR/ExportOptions.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>upload</string>
  <key>teamID</key><string>$TEAM_ID</string>
  <key>signingStyle</key><string>automatic</string>
  <key>uploadSymbols</key><true/>
  <key>manageAppVersionAndBuildNumber</key><false/>
</dict>
</plist>
PLIST

step "export + upload to App Store Connect (log: $LOG_DIR/xcodebuild-upload.log)"
xcb "$LOG_DIR/xcodebuild-upload.log" \
  -exportArchive \
  -archivePath "$ARCHIVE" \
  -exportOptionsPlist "$OUT_DIR/ExportOptions.plist" \
  -exportPath "$OUT_DIR/export" \
  -allowProvisioningUpdates
echo "uploaded build $BUILD_NUMBER; it appears in TestFlight after App Store Connect finishes processing"
