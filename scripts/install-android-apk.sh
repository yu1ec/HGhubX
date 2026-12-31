#!/usr/bin/env bash
# Install the local standard-edition debug APK onto a connected Android device.
# One ready device: install immediately. Multiple: prompt, then install.
set -euo pipefail

ROOT="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

find_adb() {
  if command -v adb >/dev/null 2>&1; then
    command -v adb
    return 0
  fi
  local sdk=""
  if [ -n "${ANDROID_HOME:-}" ]; then
    sdk="$ANDROID_HOME"
  elif [ -n "${ANDROID_SDK_ROOT:-}" ]; then
    sdk="$ANDROID_SDK_ROOT"
  elif [ "$(uname -s)" = "Darwin" ]; then
    sdk="${HOME}/Library/Android/sdk"
  else
    sdk="${HOME}/Android/Sdk"
  fi
  if [ -x "$sdk/platform-tools/adb" ]; then
    echo "$sdk/platform-tools/adb"
    return 0
  fi
  return 1
}

apk_abi_for_device() {
  case "$1" in
    arm64-v8a) echo "arm64" ;;
    armeabi-v7a|armeabi) echo "arm" ;;
    x86_64) echo "x86_64" ;;
    x86) echo "x86" ;;
    *) echo "$1" ;;
  esac
}

ADB="$(find_adb)" || {
  echo "adb not found. Install Android SDK platform-tools, or set ANDROID_HOME / ANDROID_SDK_ROOT." >&2
  exit 1
}

VERSION="$(node -p "require('./package.json').version")"
shopt -s nullglob
APKS=(artifacts/HGhubX_"${VERSION}"_*-debug.apk)
shopt -u nullglob
if [ "${#APKS[@]}" -eq 0 ]; then
  echo "No debug APK for version ${VERSION} under artifacts/. Run: make android-apk" >&2
  exit 1
fi

DEVICES=()
SKIPPED=()
while IFS= read -r line; do
  [ -n "$line" ] || continue
  case "$line" in
    "List of devices attached"*) continue ;;
  esac
  serial="${line%%[[:space:]]*}"
  rest="${line#"$serial"}"
  rest="${rest#"${rest%%[![:space:]]*}"}"
  state="${rest%%[[:space:]]*}"
  [ -n "$serial" ] || continue
  if [ "$state" = "device" ]; then
    DEVICES+=("$serial")
  else
    SKIPPED+=("$serial ($state)")
  fi
done < <("$ADB" devices)

if [ "${#SKIPPED[@]}" -gt 0 ]; then
  echo "Skipping devices not ready: ${SKIPPED[*]}" >&2
fi

if [ "${#DEVICES[@]}" -eq 0 ]; then
  echo "No Android device in 'device' state. Connect a phone/emulator and enable USB debugging." >&2
  exit 1
fi

SERIAL=""
if [ -n "${ANDROID_SERIAL:-}" ]; then
  for serial in "${DEVICES[@]}"; do
    if [ "$serial" = "$ANDROID_SERIAL" ]; then
      SERIAL="$serial"
      break
    fi
  done
  if [ -z "$SERIAL" ]; then
    echo "ANDROID_SERIAL=$ANDROID_SERIAL is not among ready devices: ${DEVICES[*]}" >&2
    exit 1
  fi
elif [ "${#DEVICES[@]}" -eq 1 ]; then
  SERIAL="${DEVICES[0]}"
else
  if [ ! -t 0 ]; then
    echo "Multiple Android devices connected; re-run in a terminal or set ANDROID_SERIAL." >&2
    i=1
    for serial in "${DEVICES[@]}"; do
      model="$("$ADB" -s "$serial" shell getprop ro.product.model 2>/dev/null | tr -d '\r')"
      echo "  $i) $serial  ${model:-unknown}" >&2
      i=$((i + 1))
    done
    exit 1
  fi
  echo "Multiple Android devices:"
  i=1
  for serial in "${DEVICES[@]}"; do
    model="$("$ADB" -s "$serial" shell getprop ro.product.model 2>/dev/null | tr -d '\r')"
    echo "  $i) $serial  ${model:-unknown}"
    i=$((i + 1))
  done
  choice=""
  while true; do
    printf "Select device [1-%s]: " "${#DEVICES[@]}"
    if ! IFS= read -r choice; then
      echo "No selection; aborted." >&2
      exit 1
    fi
    case "$choice" in
      ''|*[!0-9]*) echo "Enter a number from 1 to ${#DEVICES[@]}." ;;
      *)
        if [ "$choice" -ge 1 ] && [ "$choice" -le "${#DEVICES[@]}" ]; then
          SERIAL="${DEVICES[$((choice - 1))]}"
          break
        fi
        echo "Enter a number from 1 to ${#DEVICES[@]}."
        ;;
    esac
  done
fi

APK=""
if [ "${#APKS[@]}" -eq 1 ]; then
  APK="${APKS[0]}"
else
  device_abi="$("$ADB" -s "$SERIAL" shell getprop ro.product.cpu.abi 2>/dev/null | tr -d '\r')"
  want="$(apk_abi_for_device "$device_abi")"
  MATCHED=()
  for apk in "${APKS[@]}"; do
    base="$(basename "$apk")"
    case "$base" in
      HGhubX_"${VERSION}"_"${want}"-debug.apk) MATCHED+=("$apk") ;;
    esac
  done
  if [ "${#MATCHED[@]}" -eq 1 ]; then
    APK="${MATCHED[0]}"
  else
    echo "Multiple debug APKs for version ${VERSION}; could not uniquely match device ABI '${device_abi:-unknown}'." >&2
    for apk in "${APKS[@]}"; do
      echo "  $apk" >&2
    done
    exit 1
  fi
fi

echo "Installing $APK -> $SERIAL"
"$ADB" -s "$SERIAL" install -r "$APK"
