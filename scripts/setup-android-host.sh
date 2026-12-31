#!/usr/bin/env bash
# Configure host toolchain for HGhubX standard Android builds (aligned with .github/actions/setup-android-sdk).
# Writes make-friendly exports to the path in HGHUBX_ANDROID_ENV_MK (default: repo root .android-env.mk).
set -euo pipefail

ROOT="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

ANDROID_USE_PROXY="${ANDROID_USE_PROXY:-auto}"
ANDROID_PROXY="${ANDROID_PROXY:-http://127.0.0.1:7890}"
ANDROID_ABI="${ANDROID_ABI:-aarch64}"
ENV_MK="${HGHUBX_ANDROID_ENV_MK:-$ROOT/.android-env.mk}"

NDK_VERSION="28.2.13676358"
BUILD_TOOLS="36.0.0"
PLATFORM_API="android-36"

if [ -n "${ANDROID_SDK_ROOT:-}" ]; then
  SDK="$ANDROID_SDK_ROOT"
elif [ -n "${ANDROID_HOME:-}" ]; then
  SDK="$ANDROID_HOME"
elif [ "$(uname -s)" = "Darwin" ]; then
  SDK="${HOME}/Library/Android/sdk"
else
  SDK="${HOME}/Android/Sdk"
fi

proxy_host() {
  # http://127.0.0.1:7890 -> 127.0.0.1 / 7890
  local url="${ANDROID_PROXY#*://}"
  echo "${url%%/*}"
}

proxy_port() {
  local url="${ANDROID_PROXY#*://}"
  local hostport="${url%%/*}"
  if [ "$hostport" = "$url" ]; then
    case "$ANDROID_PROXY" in
      https://*) echo "443" ;;
      *) echo "80" ;;
    esac
    return
  fi
  if [ "${hostport#*:}" != "$hostport" ]; then
    echo "${hostport#*:}"
  else
    echo "80"
  fi
}

apply_proxy_env() {
  export HTTP_PROXY="$ANDROID_PROXY"
  export HTTPS_PROXY="$ANDROID_PROXY"
  export http_proxy="$ANDROID_PROXY"
  export https_proxy="$ANDROID_PROXY"
  export ALL_PROXY="$ANDROID_PROXY"
  local ph pp
  ph="$(proxy_host)"
  pp="$(proxy_port)"
  export GRADLE_OPTS="${GRADLE_OPTS:-} -Dhttp.proxyHost=${ph} -Dhttp.proxyPort=${pp} -Dhttps.proxyHost=${ph} -Dhttps.proxyPort=${pp}"
}

clear_proxy_env() {
  unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy ALL_PROXY
  GRADLE_OPTS="${GRADLE_OPTS:-}"
  GRADLE_OPTS="$(printf '%s' "$GRADLE_OPTS" | sed -E 's/ -Dhttps?\.proxy[^ ]*//g')"
  export GRADLE_OPTS
}

run_with_proxy() {
  local mode="$ANDROID_USE_PROXY"
  if [ "$mode" = "0" ]; then
    clear_proxy_env
    "$@"
    return
  fi
  if [ "$mode" = "1" ]; then
    apply_proxy_env
    "$@"
    return
  fi
  clear_proxy_env
  if "$@"; then
    return 0
  fi
  echo "Direct network step failed; retrying with proxy ${ANDROID_PROXY} ..."
  apply_proxy_env
  "$@"
}

java_bin() {
  if [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/java" ]; then
    echo "$JAVA_HOME/bin/java"
  elif command -v java >/dev/null 2>&1; then
    command -v java
  else
    echo ""
  fi
}

java_major() {
  local jb
  jb="$(java_bin)"
  [ -n "$jb" ] || { echo "0"; return; }
  "$jb" -version 2>&1 | awk -F[\".] '/version/ {
    if ($2 == 1) { print $3; exit }
    print $2; exit
  }'
}

find_sdkmanager() {
  local c
  for c in \
    "$SDK/cmdline-tools/latest/bin/sdkmanager" \
    "$SDK/cmdline-tools/bin/sdkmanager" \
    "$SDK/tools/bin/sdkmanager"; do
    if [ -x "$c" ]; then
      echo "$c"
      return 0
    fi
  done
  return 1
}

ndk_prebuilt() {
  local ndk="$1"
  local prebuilt="$ndk/toolchains/llvm/prebuilt"
  [ -d "$prebuilt" ] || return 1
  local tag
  for tag in darwin-aarch64 darwin-arm64 darwin-x86_64 linux-x86_64 linux-aarch64 windows-x86_64; do
  if [ -d "$prebuilt/$tag/sysroot" ]; then
      echo "$prebuilt/$tag"
      return 0
    fi
  done
  for tag in "$prebuilt"/*; do
    if [ -d "$tag/sysroot" ]; then
      echo "$tag"
      return 0
    fi
  done
  return 1
}

libclang_path() {
  local llvm="$1"
  if [ -d "$llvm/lib64" ] && ls "$llvm/lib64"/libclang.so* >/dev/null 2>&1; then
    echo "$llvm/lib64"
  elif [ -d "$llvm/lib" ] && ls "$llvm/lib"/libclang.so* >/dev/null 2>&1; then
    echo "$llvm/lib"
  elif [ -d "$llvm/lib" ] && ls "$llvm/lib"/libclang.dylib* >/dev/null 2>&1; then
    echo "$llvm/lib"
  else
    return 1
  fi
}

rust_target_for_abi() {
  case "$1" in
    aarch64) echo "aarch64-linux-android" ;;
    armv7) echo "armv7-linux-androideabi" ;;
    x86_64) echo "x86_64-linux-android" ;;
    *)
      echo "Unsupported ANDROID_ABI=$1" >&2
      exit 1
      ;;
  esac
}

PNPM="${PNPM:-pnpm}"
if [ -x "$ROOT/pnpm-native" ]; then
  PNPM="$ROOT/pnpm-native"
fi

maj="$(java_major)"
if [ "${maj:-0}" -lt 17 ]; then
  echo "Java 17+ required (found: $(java -version 2>&1 | head -1 || echo 'none'))." >&2
  echo "macOS: brew install openjdk@17 && export JAVA_HOME=\$(/usr/libexec/java_home -v 17)" >&2
  echo "Linux: install OpenJDK 17 (e.g. temurin-17) and set JAVA_HOME." >&2
  exit 1
fi

mkdir -p "$SDK"
export ANDROID_HOME="$SDK"
export ANDROID_SDK_ROOT="$SDK"

run_with_proxy "$PNPM" install --frozen-lockfile

SDKM="$(find_sdkmanager)" || {
  echo "sdkmanager not found under ANDROID_HOME=$SDK" >&2
  echo "Install Android SDK Command-line Tools (latest) via Android Studio SDK Manager or:" >&2
  echo "  https://developer.android.com/studio#command-line-tools-only" >&2
  exit 1
}

MISSING=()
[ -x "$SDK/platform-tools/adb" ] || MISSING+=("platform-tools")
[ -f "$SDK/platforms/$PLATFORM_API/android.jar" ] || MISSING+=("platforms;$PLATFORM_API")
[ -x "$SDK/build-tools/$BUILD_TOOLS/aapt2" ] || MISSING+=("build-tools;$BUILD_TOOLS")
[ -f "$SDK/ndk/$NDK_VERSION/source.properties" ] || MISSING+=("ndk;$NDK_VERSION")

if [ "${#MISSING[@]}" -gt 0 ]; then
  echo "Installing missing Android SDK components: ${MISSING[*]}"
  yes | "$SDKM" --licenses >/dev/null 2>&1 || true
  run_with_proxy "$SDKM" --install "${MISSING[@]}"
else
  echo "Android SDK/NDK components present under $SDK; skipping sdkmanager --install"
  if [ ! -f "$SDK/licenses/android-sdk-license" ]; then
    yes | "$SDKM" --licenses >/dev/null 2>&1 || true
  fi
fi

NDK="$SDK/ndk/$NDK_VERSION"
if [ ! -f "$NDK/source.properties" ]; then
  echo "NDK $NDK_VERSION not found at $NDK after install." >&2
  exit 1
fi

LLVM="$(ndk_prebuilt "$NDK")" || {
  echo "Could not locate NDK LLVM prebuilt under $NDK" >&2
  exit 1
}
SYSROOT="$LLVM/sysroot"
LC_PATH="$(libclang_path "$LLVM" || true)"

RUST_TARGET="$(rust_target_for_abi "$ANDROID_ABI")"
if command -v rustup >/dev/null 2>&1; then
  run_with_proxy rustup target add "$RUST_TARGET"
else
  echo "rustup not found; install Rust via https://rustup.rs" >&2
  exit 1
fi

mkdir -p "$(dirname "$ENV_MK")"
{
  echo "# Generated by scripts/setup-android-host.sh — do not commit."
  echo "export ANDROID_HOME := $SDK"
  echo "export ANDROID_SDK_ROOT := $SDK"
  echo "export NDK_HOME := $NDK"
  echo "export ANDROID_NDK_HOME := $NDK"
  if [ -n "$LC_PATH" ]; then
    echo "export LIBCLANG_PATH := $LC_PATH"
  fi
  echo "export BINDGEN_EXTRA_CLANG_ARGS_aarch64_linux_android := --sysroot=$SYSROOT --target=aarch64-linux-android24"
  echo "export BINDGEN_EXTRA_CLANG_ARGS_armv7_linux_androideabi := --sysroot=$SYSROOT --target=armv7a-linux-androideabi24"
  echo "export BINDGEN_EXTRA_CLANG_ARGS_x86_64_linux_android := --sysroot=$SYSROOT --target=x86_64-linux-android24"
} >"$ENV_MK"

echo "Wrote $ENV_MK"
echo "ANDROID_HOME=$SDK NDK_HOME=$NDK rust target=$RUST_TARGET"