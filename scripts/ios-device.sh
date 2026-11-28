#!/usr/bin/env bash
# Build OMP Mobile (Release, JS bundle embedded) for a physical iPhone, install it and launch it.
#
#   scripts/ios-device.sh <APPLE_TEAM_ID> [device-udid] [--print]
#
# Signing is automatic (-allowProvisioningUpdates -allowProvisioningDeviceRegistration) with the given team; Xcode
# must be signed in to an Apple ID on that team. The build targets the device itself (platform=iOS,id=<udid>) so a
# first build registers it and mints the development certificate/profile. Without a device argument the single
# connected physical iOS device is used. A launch refused because the phone is locked is a warning, not a failure.
# --print echoes every command (prebuild, pod install, xcodebuild, devicectl) without running any.
set -euo pipefail

usage() {
  echo "usage: $0 <APPLE_TEAM_ID> [device-udid] [--print]" >&2
  exit 2
}

TEAM_ID=""
DEVICE=""
PRINT=0
for arg in "$@"; do
  case "$arg" in
    --print) PRINT=1 ;;
    -h | --help) usage ;;
    -*) usage ;;
    *)
      if [[ -z "$TEAM_ID" ]]; then TEAM_ID="$arg"
      elif [[ -z "$DEVICE" ]]; then DEVICE="$arg"
      else usage; fi
      ;;
  esac
done
[[ -n "$TEAM_ID" ]] || usage
[[ "$TEAM_ID" =~ ^[A-Z0-9]{10}$ ]] || { echo "APPLE_TEAM_ID must be 10 uppercase letters/digits: $TEAM_ID" >&2; exit 2; }

BUNDLE_ID="dev.omp.mobile"
SCHEME="OMPMobile"
CONFIG="Release"
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../apps/ios" && pwd)"
DERIVED_DATA="/tmp/omp-mobile-dd/device"
APP_PATH="$DERIVED_DATA/Build/Products/${CONFIG}-iphoneos/${SCHEME}.app"
POD="${POD:-/opt/homebrew/bin/pod}"
LOG_DIR="/tmp/omp-mobile-dd/logs"
BUILD_LOG="$LOG_DIR/xcodebuild-device.log"

step() { printf '\n==> %s\n' "$*"; }
# Prints a command shell-quoted; runs it unless --print.
run() {
  printf '+'; printf ' %q' "$@"; printf '\n'
  [[ $PRINT == 1 ]] || "$@"
}

# The one connected physical iOS device's UDID (accepted by both xcodebuild -destination id= and devicectl --device).
detect_device() {
  local json
  json="$(mktemp -t omp-mobile-devices)"
  xcrun devicectl list devices --json-output "$json" >/dev/null
  bun -e '
    const devices = (await Bun.file(process.argv[1]).json()).result.devices.filter(
      (d) => d.hardwareProperties?.platform === "iOS" && d.hardwareProperties?.reality === "physical",
    );
    if (devices.length !== 1) {
      console.error(`expected exactly one physical iOS device, found ${devices.length}:`);
      for (const d of devices) console.error(`  ${d.identifier}  ${d.deviceProperties?.name ?? "?"}`);
      process.exit(1);
    }
    console.log(devices[0].hardwareProperties.udid);
  ' "$json"
  rm -f "$json"
}

if [[ -z "$DEVICE" ]]; then
  if [[ $PRINT == 1 ]]; then DEVICE="<device-udid>"; else DEVICE="$(detect_device)"; fi
fi

XCODEBUILD=(
  xcodebuild
  -workspace "ios/${SCHEME}.xcworkspace"
  -scheme "$SCHEME"
  -configuration "$CONFIG"
  -destination "platform=iOS,id=$DEVICE"
  -allowProvisioningUpdates
  -allowProvisioningDeviceRegistration
  "DEVELOPMENT_TEAM=$TEAM_ID"
  CODE_SIGN_STYLE=Automatic
  -derivedDataPath "$DERIVED_DATA"
  build
)

cd "$APP_DIR"
# app.config.ts writes APPLE_TEAM_ID into the generated project as ios.appleTeamId.
export APPLE_TEAM_ID="$TEAM_ID"

step "expo prebuild --platform ios (APPLE_TEAM_ID=$TEAM_ID)"
run env CI=1 npx expo prebuild --platform ios --no-install

step "pod install"
run "$POD" install --project-directory=ios

step "xcodebuild $CONFIG for platform=iOS,id=$DEVICE (log: $BUILD_LOG)"
if [[ $PRINT == 1 ]]; then
  run "${XCODEBUILD[@]}"
else
  mkdir -p "$LOG_DIR"
  printf '+'; printf ' %q' "${XCODEBUILD[@]}"; printf '\n'
  set +e
  "${XCODEBUILD[@]}" >"$BUILD_LOG" 2>&1
  STATUS=$?
  set -e
  if [[ $STATUS -ne 0 ]]; then
    grep -E "error:|\*\* BUILD FAILED \*\*" "$BUILD_LOG" | head -40 >&2 || true
    echo "xcodebuild failed ($STATUS); full log: $BUILD_LOG" >&2
    exit "$STATUS"
  fi
  grep -E "\*\* BUILD SUCCEEDED \*\*" "$BUILD_LOG"
  [[ -d "$APP_PATH" ]] || { echo "missing app bundle: $APP_PATH" >&2; exit 1; }
fi

step "install + launch on $DEVICE"
run xcrun devicectl device install app --device "$DEVICE" "$APP_PATH"
if [[ $PRINT == 1 ]]; then
  run xcrun devicectl device process launch --device "$DEVICE" "$BUNDLE_ID"
else
  printf '+'; printf ' %q' xcrun devicectl device process launch --device "$DEVICE" "$BUNDLE_ID"; printf '\n'
  set +e
  LAUNCH_OUT="$(xcrun devicectl device process launch --device "$DEVICE" "$BUNDLE_ID" 2>&1)"
  STATUS=$?
  set -e
  printf '%s\n' "$LAUNCH_OUT"
  if [[ $STATUS -ne 0 ]]; then
    if grep -q "Locked" <<<"$LAUNCH_OUT"; then
      echo "warning: installed, but the phone is locked so it could not be launched; unlock the phone and open the app" >&2
    else
      exit "$STATUS"
    fi
  fi
fi
