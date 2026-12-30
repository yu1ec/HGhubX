#!/usr/bin/env bash
# 照上游 Minireel/HGhubX scripts/build-ios-unsigned.sh 重写（9ca6972）。
# 关键点：不再用 cargo 直出静态库 + -Wl,-undefined,dynamic_lookup，
# 而是让 tauri ios build 的 options server 活着，由 Xcode 自己跑 Build Rust Code，
# 并把 Swift 兼容库目录指到 Xcode toolchain 里（Xcode 26 挪了位置）。
set -euo pipefail

VERSION="${1:?Usage: build-ios-unsigned.sh VERSION}"
HGHUBX_IOS_MPV="${HGHUBX_IOS_MPV:-1}"
ROOT="$(pwd)"
LOG="$ROOT/ios-build-session.log"
ADDR_FILE="$(node -p "require('os').tmpdir() + '/' + require('./src-tauri/tauri.conf.json').identifier + '-server-addr'")"
SPM_DIR="$ROOT/src-tauri/target/ios-spm"
mkdir -p artifacts
rm -f "$ADDR_FILE"

# init writes Tauri template icons; generate square opaque artwork and replace it
# before either build starts. Pass HGHUBX_SKIP_IOS_ICONS=1 to tauri ios build below
# so beforeBuildCommand does not regenerate/resync icons a second time.
node scripts/generate-ios-icons.mjs
node scripts/sync-ios-icons.mjs --required
# 启动屏背景色与 launch.css 对齐，消除原生启动屏 -> WebView 的闪烁
node scripts/patch-ios-splash.mjs

TAURI_FEATURES="custom-protocol"
EXTRA_XCODE_ARGS=()
if [[ "$HGHUBX_IOS_MPV" == "1" ]]; then
  node scripts/patch-ios-mpvkit.mjs
  TAURI_FEATURES="custom-protocol,ios-mpv"
  mkdir -p "$SPM_DIR"
  EXTRA_XCODE_ARGS+=(-clonedSourcePackagesDirPath "$SPM_DIR")
fi

# 把 UILaunchScreen 指向刚生成的 LaunchBackground 颜色（iOS 14+ 纯色启动屏），
# 并确保 xcodegen 重建工程后仍保留横竖屏与相机权限配置。
for plist in $(find src-tauri/gen/apple -name "Info.plist" 2>/dev/null); do
  for key in "UISupportedInterfaceOrientations" "UISupportedInterfaceOrientations~iphone"; do
    /usr/libexec/PlistBuddy -c "Delete :${key}" "$plist" 2>/dev/null || true
    /usr/libexec/PlistBuddy -c "Add :${key} array" "$plist"
    /usr/libexec/PlistBuddy -c "Add :${key}:0 string UIInterfaceOrientationPortrait" "$plist"
    /usr/libexec/PlistBuddy -c "Add :${key}:1 string UIInterfaceOrientationLandscapeLeft" "$plist"
    /usr/libexec/PlistBuddy -c "Add :${key}:2 string UIInterfaceOrientationLandscapeRight" "$plist"
  done
  /usr/libexec/PlistBuddy -c "Delete :UILaunchStoryboardName" "$plist" 2>/dev/null || true
  /usr/libexec/PlistBuddy -c "Delete :UILaunchScreen" "$plist" 2>/dev/null || true
  /usr/libexec/PlistBuddy -c "Add :UILaunchScreen dict" "$plist"
  /usr/libexec/PlistBuddy -c "Add :UILaunchScreen:UIColorName string LaunchBackground" "$plist"
done

# Tauri 没有 ios --no-sign。让它的 release options server 一直活着，
# 否则 Xcode 的 Build Rust Code 阶段连不上它会直接 panic。
HGHUBX_SKIP_IOS_ICONS=1 pnpm tauri ios build --open --ci --features "$TAURI_FEATURES" >"$LOG" 2>&1 &
SESSION_PID=$!
cleanup() {
  kill "$SESSION_PID" 2>/dev/null || true
  cat "$LOG"
}
trap cleanup EXIT
for ((attempt = 0; attempt < 240; attempt++)); do
  if ! kill -0 "$SESSION_PID" 2>/dev/null; then
    echo "Tauri build session exited before becoming ready" >&2
    exit 1
  fi
  if [[ -s "$ADDR_FILE" ]]; then
    break
  fi
  sleep 1
done
if [[ ! -s "$ADDR_FILE" ]]; then
  echo "Timed out waiting for the Tauri build options server" >&2
  exit 1
fi

# 工程名 / scheme 动态取（我们的 productName 是 HGhubX）
PROJECT="$(cd src-tauri/gen/apple && ls -d *.xcodeproj | head -1)"
SCHEME="$(cd src-tauri/gen/apple && xcodebuild -list -project "$PROJECT" 2>/dev/null | awk '/Schemes:/{f=1;next} f&&NF{print $1;exit}')"
if [[ -z "$PROJECT" || -z "$SCHEME" ]]; then
  echo "Cannot resolve xcodeproj / scheme: '$PROJECT' / '$SCHEME'" >&2
  ls -la src-tauri/gen/apple >&2 || true
  exit 1
fi
echo "project=$PROJECT scheme=$SCHEME ios_mpv=$HGHUBX_IOS_MPV"

if [[ "$HGHUBX_IOS_MPV" == "1" ]]; then
  xcodebuild -resolvePackageDependencies \
    -project "src-tauri/gen/apple/$PROJECT" \
    -scheme "$SCHEME" \
    -clonedSourcePackagesDirPath "$SPM_DIR"
fi

# Xcode 生成的配置是小写 release；Swift 兼容库要显式指到 toolchain 里
XCODE_TOOLCHAIN="$(xcode-select -p)/Toolchains/XcodeDefault.xctoolchain"
test -d "$XCODE_TOOLCHAIN/usr/lib/swift/iphoneos"

xcodebuild build \
  -toolchain com.apple.dt.toolchain.XcodeDefault \
  -project "src-tauri/gen/apple/$PROJECT" \
  -scheme "$SCHEME" \
  -configuration release \
  -sdk iphoneos \
  -destination 'generic/platform=iOS' \
  -derivedDataPath "$ROOT/build_output" \
  "${EXTRA_XCODE_ARGS[@]}" \
  TOOLCHAIN_DIR="$XCODE_TOOLCHAIN" \
  CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY=""

APP_DIR="$ROOT/build_output/Build/Products/release-iphoneos"
APP="$(ls -d "$APP_DIR"/*.app 2>/dev/null | head -1)"
if [[ -z "$APP" ]]; then
  echo "No .app produced under $APP_DIR" >&2
  exit 1
fi
EXECUTABLE=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$APP/Info.plist")
test -s "$APP/$EXECUTABLE"
file "$APP/$EXECUTABLE" | grep "Mach-O.*arm64"

# Clear extended attributes and apply an ad-hoc signature so iOS sideloaders
# see a valid LC_CODE_SIGNATURE load command and _CodeSignature directory.
xattr -cr "$APP"
codesign --force --deep --sign - --timestamp=none "$APP"
codesign --verify --deep --strict "$APP"
otool -l "$APP/$EXECUTABLE" | grep -q "LC_CODE_SIGNATURE"

# 注意：Tauri 会把整份配置（含 devUrl）嵌进二进制，release 包里也能 grep 到
# localhost:1420，不能据此判定 dev build。真正的判据是上面 file 出的
# release 产物 + Xcode 用的是 release 配置。
strings "$APP/$EXECUTABLE" > "$ROOT/ios-binary-strings.txt"
if [[ "$HGHUBX_IOS_MPV" == "1" ]]; then
  test -f "$APP/LIBMPV-LGPL-NOTICE.txt"
  if ! grep -Fq "gpl=false" "$ROOT/ios-binary-strings.txt"; then
    echo "ERROR: iOS binary missing LGPL libmpv marker (gpl=false)" >&2
    exit 1
  fi
  if grep -Fq -- "--enable-gpl" "$ROOT/ios-binary-strings.txt"; then
    echo "ERROR: iOS binary contains forbidden GPL FFmpeg flag (--enable-gpl)" >&2
    exit 1
  fi
  echo "Verified iOS LGPL MPVKit linked cleanly (gpl=false, LIBMPV-LGPL-NOTICE.txt present)"
fi
if grep -F "localhost:1420" "$ROOT/ios-binary-strings.txt" >/dev/null; then
  echo "info: binary embeds devUrl string (normal for Tauri release builds)"
fi

PACKAGE_DIR=$(mktemp -d)
mkdir -p "$PACKAGE_DIR/Payload"
cp -R "$APP" "$PACKAGE_DIR/Payload/"
xattr -cr "$PACKAGE_DIR/Payload"
IPA="$ROOT/artifacts/HGhubX_${VERSION}_ios.ipa"
rm -f "$IPA"
(cd "$PACKAGE_DIR" && zip -qrX "$IPA" Payload)
unzip -tq "$IPA"
ls -lh "$IPA"
