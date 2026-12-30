#!/usr/bin/env bash
# Builds a self-contained, strictly LGPLv2.1+ single-arch libmpv.2.dylib for macOS
# (arm64 or x86_64, MACOSX_DEPLOYMENT_TARGET=11.0) from pinned upstream sources
# with SHA-256 verification, static freetype/fribidi/harfbuzz/dav1d/FFmpeg/libass/libplacebo,
# VideoToolbox hwaccel, CoreAudio output, and zero Homebrew runtime dylib dependencies.
set -euo pipefail

ARCH="${1:-}"
OUT_DIR="${2:-}"
if [[ "$ARCH" != "arm64" && "$ARCH" != "x86_64" ]]; then
  echo "Usage: $0 <arm64|x86_64> [out_dir]" >&2
  exit 1
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${OUT_DIR:-$ROOT/src-tauri/target/bundled-libmpv/macos-${ARCH}}"
mkdir -p "$OUT_DIR"

# Pinned stable upstream versions (strictly LGPLv2.1+ / FTL / MIT / BSD / ISC — zero GPL flags)
FREETYPE_VER="2.13.3"
FREETYPE_URL="https://download.savannah.gnu.org/releases/freetype/freetype-${FREETYPE_VER}.tar.xz"
FREETYPE_SHA="0550350666d427c74daeb85d5ac7bb353acba5f76956395995311a9c6f063289"

FRIBIDI_VER="1.0.16"
FRIBIDI_URL="https://github.com/fribidi/fribidi/releases/download/v${FRIBIDI_VER}/fribidi-${FRIBIDI_VER}.tar.xz"
FRIBIDI_SHA="1b1cde5b235d40479e91be2f0e88a309e3214c8ab470ec8a2744d82a5a9ea05c"

HARFBUZZ_VER="10.4.0"
HARFBUZZ_URL="https://github.com/harfbuzz/harfbuzz/releases/download/${HARFBUZZ_VER}/harfbuzz-${HARFBUZZ_VER}.tar.xz"
HARFBUZZ_SHA="480b6d25014169300669aa1fc39fb356c142d5028324ea52b3a27648b9beaad8"

DAV1D_VER="1.5.2"
DAV1D_URL="https://code.videolan.org/videolan/dav1d/-/archive/${DAV1D_VER}/dav1d-${DAV1D_VER}.tar.gz"
DAV1D_SHA="2fc0810b4cdf72784b3c107827ff10b1d83ec709a1ec1fbdbc6a932daf65ead6"

FFMPEG_VER="8.0.1"
FFMPEG_URL="https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VER}.tar.xz"
FFMPEG_SHA="05ee0b03119b45c0bdb4df654b96802e909e0a752f72e4fe3794f487229e5a41"

LIBASS_VER="0.17.4"
LIBASS_URL="https://github.com/libass/libass/releases/download/${LIBASS_VER}/libass-${LIBASS_VER}.tar.xz"
LIBASS_SHA="78f1179b838d025e9c26e8fef33f8092f65611444ffa1bfc0cfac6a33511a05a"

LIBPLACEBO_VER="v7.351.0"
LIBPLACEBO_REPO="https://code.videolan.org/videolan/libplacebo.git"
LIBPLACEBO_COMMIT="3188549fba13bbdf3a5a98de2a38c2e71f04e21e"

MPV_VER="0.41.0"
MPV_URL="https://github.com/mpv-player/mpv/archive/refs/tags/v${MPV_VER}.tar.gz"
MPV_SHA="ee21092a5ee427353392360929dc64645c54479aefdb5babc5cfbb5fad626209"

# Install host-only build tools if missing (never linked into target dylib).
if command -v brew >/dev/null 2>&1 && [[ "${HGHUBX_SKIP_BREW:-0}" != "1" ]]; then
  MISSING=()
  command -v meson >/dev/null 2>&1 || MISSING+=(meson)
  command -v ninja >/dev/null 2>&1 || MISSING+=(ninja)
  command -v pkg-config >/dev/null 2>&1 || MISSING+=(pkg-config)
  command -v nasm >/dev/null 2>&1 || MISSING+=(nasm)
  if [[ "${#MISSING[@]}" -gt 0 ]]; then
    HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_INSTALL_CLEANUP=1 brew install "${MISSING[@]}"
  fi
fi

MESON_BIN="$(command -v meson)"
echo "Using meson: $MESON_BIN ($("$MESON_BIN" --version))"

export MACOSX_DEPLOYMENT_TARGET="11.0"
SDKROOT="$(xcrun --sdk macosx --show-sdk-path)"
export SDKROOT
HOST_ARCH="$(uname -m)"
NPROC="$(sysctl -n hw.ncpu 2>/dev/null || echo 4)"

if [[ "$ARCH" == "arm64" ]]; then
  MESON_CPU_FAMILY="aarch64"
  MESON_CPU="arm64"
  AUTOTOOLS_HOST="aarch64-apple-darwin"
  FFMPEG_ARCH="arm64"
else
  MESON_CPU_FAMILY="x86_64"
  MESON_CPU="x86_64"
  AUTOTOOLS_HOST="x86_64-apple-darwin"
  FFMPEG_ARCH="x86_64"
fi

ARCH_FLAGS="-arch ${ARCH} -mmacosx-version-min=${MACOSX_DEPLOYMENT_TARGET} -isysroot ${SDKROOT}"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/hghubx-macos-libmpv-${ARCH}.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

PREFIX="$WORK/prefix"
SRC="$WORK/src"
mkdir -p "$PREFIX/lib/pkgconfig" "$SRC"

# Provide a minimal system zlib.pc pointing only to Apple SDK libz so pkg-config
# stays completely isolated from Homebrew (/opt/homebrew/lib/pkgconfig).
cat > "$PREFIX/lib/pkgconfig/zlib.pc" <<EOF
prefix=/usr
exec_prefix=\${prefix}
libdir=\${exec_prefix}/lib
includedir=${SDKROOT}/usr/include

Name: zlib
Description: Apple SDK zlib compression library
Version: 1.2.12
Libs: -lz
Cflags:
EOF

export PKG_CONFIG_LIBDIR="$PREFIX/lib/pkgconfig"
export PKG_CONFIG_PATH="$PREFIX/lib/pkgconfig"

fetch_and_verify() {
  local url="$1"
  local expected_sha="$2"
  local dest="$3"
  curl -sSL --fail --retry 3 "$url" -o "$dest"
  printf '%s  %s\n' "$expected_sha" "$dest" | shasum -a 256 -c -
}

# Build Meson machine file (native-file when ARCH == HOST_ARCH, cross-file otherwise).
MESON_MACHINE_FILE="$WORK/meson-${ARCH}.ini"
cat > "$MESON_MACHINE_FILE" <<EOF
[binaries]
c = 'clang'
cpp = 'clang++'
objc = 'clang'
ar = 'ar'
strip = 'strip'
pkg-config = 'pkg-config'

[built-in options]
c_args = ['-arch', '${ARCH}', '-mmacosx-version-min=${MACOSX_DEPLOYMENT_TARGET}', '-isysroot', '${SDKROOT}', '-O2', '-fPIC']
c_link_args = ['-arch', '${ARCH}', '-mmacosx-version-min=${MACOSX_DEPLOYMENT_TARGET}', '-isysroot', '${SDKROOT}']
cpp_args = ['-arch', '${ARCH}', '-mmacosx-version-min=${MACOSX_DEPLOYMENT_TARGET}', '-isysroot', '${SDKROOT}', '-O2', '-fPIC']
cpp_link_args = ['-arch', '${ARCH}', '-mmacosx-version-min=${MACOSX_DEPLOYMENT_TARGET}', '-isysroot', '${SDKROOT}']
objc_args = ['-arch', '${ARCH}', '-mmacosx-version-min=${MACOSX_DEPLOYMENT_TARGET}', '-isysroot', '${SDKROOT}', '-O2', '-fPIC']
objc_link_args = ['-arch', '${ARCH}', '-mmacosx-version-min=${MACOSX_DEPLOYMENT_TARGET}', '-isysroot', '${SDKROOT}']
pkg_config_path = ['${PREFIX}/lib/pkgconfig']
EOF

if [[ "$ARCH" != "$HOST_ARCH" ]]; then
  cat >> "$MESON_MACHINE_FILE" <<EOF

[properties]
pkg_config_libdir = '${PREFIX}/lib/pkgconfig'

[host_machine]
system = 'darwin'
cpu_family = '${MESON_CPU_FAMILY}'
cpu = '${MESON_CPU}'
endian = 'little'
EOF
  MESON_MACHINE_FLAG="--cross-file"
else
  MESON_MACHINE_FLAG="--native-file"
fi

echo "=== [1/8] Building static FreeType ${FREETYPE_VER} (${ARCH}, FTL) ==="
fetch_and_verify "$FREETYPE_URL" "$FREETYPE_SHA" "$SRC/freetype.tar.xz"
tar -xJf "$SRC/freetype.tar.xz" -C "$SRC"
"$MESON_BIN" setup "$WORK/build-freetype" "$SRC/freetype-${FREETYPE_VER}" \
  "$MESON_MACHINE_FLAG" "$MESON_MACHINE_FILE" \
  --buildtype=release --prefix="$PREFIX" --libdir=lib --default-library=static \
  -Dzlib=system -Dbrotli=disabled -Dbzip2=disabled -Dharfbuzz=disabled -Dpng=disabled -Dtests=disabled
ninja -C "$WORK/build-freetype" -j"$NPROC" install

echo "=== [2/8] Building static FriBidi ${FRIBIDI_VER} (${ARCH}, LGPLv2.1+) ==="
fetch_and_verify "$FRIBIDI_URL" "$FRIBIDI_SHA" "$SRC/fribidi.tar.xz"
tar -xJf "$SRC/fribidi.tar.xz" -C "$SRC"
"$MESON_BIN" setup "$WORK/build-fribidi" "$SRC/fribidi-${FRIBIDI_VER}" \
  "$MESON_MACHINE_FLAG" "$MESON_MACHINE_FILE" \
  --buildtype=release --prefix="$PREFIX" --libdir=lib --default-library=static \
  -Ddocs=false -Dtests=false -Dbin=false
ninja -C "$WORK/build-fribidi" -j"$NPROC" install

echo "=== [3/8] Building static HarfBuzz ${HARFBUZZ_VER} (${ARCH}, MIT) ==="
fetch_and_verify "$HARFBUZZ_URL" "$HARFBUZZ_SHA" "$SRC/harfbuzz.tar.xz"
tar -xJf "$SRC/harfbuzz.tar.xz" -C "$SRC"
"$MESON_BIN" setup "$WORK/build-harfbuzz" "$SRC/harfbuzz-${HARFBUZZ_VER}" \
  "$MESON_MACHINE_FLAG" "$MESON_MACHINE_FILE" \
  --buildtype=release --prefix="$PREFIX" --libdir=lib --default-library=static \
  -Dfreetype=enabled -Dcoretext=enabled \
  -Dglib=disabled -Dgobject=disabled -Dcairo=disabled -Dchafa=disabled -Dicu=disabled \
  -Dgraphite=disabled -Dgraphite2=disabled -Dintrospection=disabled \
  -Ddocs=disabled -Ddoc_tests=false -Dtests=disabled -Dutilities=disabled -Dbenchmark=disabled
ninja -C "$WORK/build-harfbuzz" -j"$NPROC" install

echo "=== [4/8] Building static dav1d ${DAV1D_VER} (${ARCH}, BSD-2) ==="
fetch_and_verify "$DAV1D_URL" "$DAV1D_SHA" "$SRC/dav1d.tar.gz"
tar -xzf "$SRC/dav1d.tar.gz" -C "$SRC"
"$MESON_BIN" setup "$WORK/build-dav1d" "$SRC/dav1d-${DAV1D_VER}" \
  "$MESON_MACHINE_FLAG" "$MESON_MACHINE_FILE" \
  --buildtype=release --prefix="$PREFIX" --libdir=lib --default-library=static \
  -Denable_tools=false -Denable_tests=false -Denable_examples=false
ninja -C "$WORK/build-dav1d" -j"$NPROC" install

echo "=== [5/8] Building static FFmpeg ${FFMPEG_VER} (${ARCH}, strictly LGPLv2.1+) ==="
fetch_and_verify "$FFMPEG_URL" "$FFMPEG_SHA" "$SRC/ffmpeg.tar.xz"
tar -xJf "$SRC/ffmpeg.tar.xz" -C "$SRC"
mkdir -p "$WORK/build-ffmpeg"
(
  cd "$WORK/build-ffmpeg"
  FFMPEG_EXTRA=()
  if [[ "$ARCH" != "$HOST_ARCH" ]]; then
    FFMPEG_EXTRA+=(--enable-cross-compile)
  fi
  # Strictly NO --enable-gpl and NO --enable-nonfree.
  "$SRC/ffmpeg-${FFMPEG_VER}/configure" \
    --prefix="$PREFIX" \
    --pkg-config=pkg-config \
    --pkg-config-flags="--static" \
    --target-os=darwin \
    --arch="$FFMPEG_ARCH" \
    --cc="clang ${ARCH_FLAGS}" \
    --cxx="clang++ ${ARCH_FLAGS}" \
    --objcc="clang ${ARCH_FLAGS}" \
    --ar=ar \
    --ranlib=ranlib \
    --nm=nm \
    --strip=strip \
    --extra-ldflags="${ARCH_FLAGS}" \
    --enable-pic \
    --disable-shared \
    --enable-static \
    --disable-doc \
    --disable-programs \
    --disable-debug \
    --disable-autodetect \
    --enable-pthreads \
    --enable-zlib \
    --enable-iconv \
    --enable-videotoolbox \
    --enable-audiotoolbox \
    --enable-libdav1d \
    --enable-muxer=spdif \
    --enable-encoder=mjpeg,png \
    ${FFMPEG_EXTRA[@]+"${FFMPEG_EXTRA[@]}"}
  make -j"$NPROC"
  make install
)

echo "=== [6/8] Building static libass ${LIBASS_VER} (${ARCH}, ISC) ==="
fetch_and_verify "$LIBASS_URL" "$LIBASS_SHA" "$SRC/libass.tar.xz"
tar -xJf "$SRC/libass.tar.xz" -C "$SRC"
mkdir -p "$WORK/build-libass" "$WORK/bin"
cat > "$WORK/bin/pkg-config-static" <<'EOF'
#!/usr/bin/env bash
exec pkg-config --static "$@"
EOF
chmod +x "$WORK/bin/pkg-config-static"
(
  cd "$WORK/build-libass"
  LIBASS_EXTRA=()
  if [[ "$ARCH" != "$HOST_ARCH" ]]; then
    LIBASS_EXTRA+=(--host="$AUTOTOOLS_HOST")
  fi
  CC="clang ${ARCH_FLAGS}" \
  CXX="clang++ ${ARCH_FLAGS}" \
  CFLAGS="-O2 -fPIC ${ARCH_FLAGS}" \
  CXXFLAGS="-O2 -fPIC ${ARCH_FLAGS}" \
  LDFLAGS="${ARCH_FLAGS} -lc++" \
  PKG_CONFIG="$WORK/bin/pkg-config-static" \
  "$SRC/libass-${LIBASS_VER}/configure" \
    --prefix="$PREFIX" \
    --disable-shared \
    --enable-static \
    --with-pic \
    --enable-coretext \
    --disable-fontconfig \
    --disable-libunibreak \
    --disable-test \
    --disable-profile \
    ${LIBASS_EXTRA[@]+"${LIBASS_EXTRA[@]}"}
  make -j"$NPROC"
  make install
)

echo "=== [7/8] Building static libplacebo ${LIBPLACEBO_VER} (${ARCH}, LGPLv2.1+) ==="
git clone --depth 1 --branch "$LIBPLACEBO_VER" --recurse-submodules --shallow-submodules \
  "$LIBPLACEBO_REPO" "$SRC/libplacebo"
ACTUAL_PLACEBO_COMMIT="$(git -C "$SRC/libplacebo" rev-parse HEAD)"
if [[ "$ACTUAL_PLACEBO_COMMIT" != "$LIBPLACEBO_COMMIT" ]]; then
  echo "ERROR: libplacebo commit mismatch: expected $LIBPLACEBO_COMMIT, got $ACTUAL_PLACEBO_COMMIT" >&2
  exit 1
fi
"$MESON_BIN" setup "$WORK/build-libplacebo" "$SRC/libplacebo" \
  "$MESON_MACHINE_FLAG" "$MESON_MACHINE_FILE" \
  --buildtype=release --prefix="$PREFIX" --libdir=lib --default-library=static \
  -Ddemos=false -Dtests=false -Dopengl=disabled \
  -Dd3d11=disabled -Dvulkan=disabled -Dlcms=disabled -Dxxhash=disabled
ninja -C "$WORK/build-libplacebo" -j"$NPROC" install

echo "=== [8/8] Building shared libmpv ${MPV_VER} (${ARCH}, strictly LGPLv2.1+) ==="
fetch_and_verify "$MPV_URL" "$MPV_SHA" "$SRC/mpv.tar.gz"
tar -xzf "$SRC/mpv.tar.gz" -C "$SRC"
# mpv 0.41.0 gates osdep/utils-mac.c (cfstr_from_cstr / cfstr_get_cstr) under cocoa,
# while coreaudio (ao_coreaudio_utils.c / ao_coreaudio_properties.c) requires them
# even with -Dcocoa=disabled. Move osdep/utils-mac.c to the unconditional darwin block.
python3 - "$SRC/mpv-${MPV_VER}/meson.build" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
src = p.read_text(encoding="utf-8")
old_darwin = "if darwin\n    path_source = files('osdep/path-darwin.c')\n    timer_source = files('osdep/timer-darwin.c')\nendif"
new_darwin = "if darwin\n    path_source = files('osdep/path-darwin.c')\n    timer_source = files('osdep/timer-darwin.c')\n    sources += files('osdep/utils-mac.c')\nendif"
old_cocoa = "    sources += files('osdep/language-mac.c',\n                     'osdep/utils-mac.c',\n"
new_cocoa = "    sources += files('osdep/language-mac.c',\n"
assert src.count(old_darwin) == 1, "expected darwin osdep block in mpv meson.build"
assert src.count(old_cocoa) == 1, "expected cocoa utils-mac.c entry in mpv meson.build"
p.write_text(src.replace(old_darwin, new_darwin, 1).replace(old_cocoa, new_cocoa, 1), encoding="utf-8")
PY
MPV_LINK_ARGS="['-arch','${ARCH}','-mmacosx-version-min=${MACOSX_DEPLOYMENT_TARGET}','-isysroot','${SDKROOT}','-lc++','-Wl,-undefined,error','-Wl,-dead_strip_dylibs','-framework','Foundation','-framework','CoreFoundation','-framework','CoreServices','-framework','CoreText','-framework','ApplicationServices','-framework','VideoToolbox','-framework','CoreVideo','-framework','CoreMedia','-framework','AudioToolbox','-framework','CoreAudio','-framework','AudioUnit','-framework','Security']"
"$MESON_BIN" setup "$WORK/build-mpv" "$SRC/mpv-${MPV_VER}" \
  "$MESON_MACHINE_FLAG" "$MESON_MACHINE_FILE" \
  --buildtype=release \
  --auto-features=disabled \
  -Db_lundef=true \
  -Ddefault_library=shared \
  -Dlibmpv=true \
  -Dgpl=false \
  -Dcplayer=false \
  -Dtests=false \
  -Diconv=enabled \
  -Dzlib=enabled \
  -Dvector=enabled \
  -Dcoreaudio=enabled \
  -Dgl=disabled \
  -Dcocoa=disabled \
  -Dc_link_args="$MPV_LINK_ARGS" \
  -Dobjc_link_args="$MPV_LINK_ARGS"
ninja -C "$WORK/build-mpv" -j"$NPROC"

BUILT_DYLIB="$(find "$WORK/build-mpv" -maxdepth 1 -type f -name 'libmpv*.dylib' | head -n 1)"
if [[ -z "$BUILT_DYLIB" || ! -f "$BUILT_DYLIB" ]]; then
  echo "ERROR: libmpv*.dylib not found in $WORK/build-mpv" >&2
  ls -la "$WORK/build-mpv" >&2
  exit 1
fi

cp -f "$BUILT_DYLIB" "$OUT_DIR/libmpv.2.dylib"
chmod 0644 "$OUT_DIR/libmpv.2.dylib"
strip -x "$OUT_DIR/libmpv.2.dylib"
install_name_tool -id "@rpath/libmpv.2.dylib" "$OUT_DIR/libmpv.2.dylib"
codesign --force --sign - --timestamp=none "$OUT_DIR/libmpv.2.dylib"

cat > "$OUT_DIR/LIBMPV-LGPL-NOTICE.txt" <<EOF
License notice for bundled macOS libmpv.2.dylib (${ARCH})
=========================================================

This binary is built from mpv ${MPV_VER} on its LGPL-2.1-or-later path
(-Dgpl=false) and FFmpeg ${FFMPEG_VER} without --enable-gpl or --enable-nonfree.
All statically linked libraries (FFmpeg ${FFMPEG_VER}, dav1d ${DAV1D_VER},
libass ${LIBASS_VER}, libplacebo ${LIBPLACEBO_VER}, FreeType ${FREETYPE_VER},
FriBidi ${FRIBIDI_VER}, HarfBuzz ${HARFBUZZ_VER}) are licensed under
LGPL-2.1-or-later, FreeType License (FTL), MIT, BSD-2-Clause, or ISC.

You may replace Contents/Frameworks/libmpv.2.dylib with any ABI-compatible
libmpv 2 build (or remove it to fall back to a system-installed libmpv.2.dylib).

Upstream sources:
  mpv        v${MPV_VER}        https://github.com/mpv-player/mpv
  FFmpeg     ${FFMPEG_VER}      https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VER}.tar.xz
  dav1d      ${DAV1D_VER}       https://code.videolan.org/videolan/dav1d
  libass     ${LIBASS_VER}      https://github.com/libass/libass
  libplacebo ${LIBPLACEBO_VER}  https://code.videolan.org/videolan/libplacebo
  FreeType   ${FREETYPE_VER}    https://download.savannah.gnu.org/releases/freetype/
  FriBidi    ${FRIBIDI_VER}     https://github.com/fribidi/fribidi
  HarfBuzz   ${HARFBUZZ_VER}    https://github.com/harfbuzz/harfbuzz

LGPL-2.1 license text: https://www.gnu.org/licenses/old-licenses/lgpl-2.1.txt
EOF

ls -lh "$OUT_DIR/libmpv.2.dylib" "$OUT_DIR/LIBMPV-LGPL-NOTICE.txt"
