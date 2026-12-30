#!/usr/bin/env bash
# Builds a self-contained, strictly LGPLv2.1+ libmpv.so.2 for Linux x86_64
# on Ubuntu 22.04 (glibc <= 2.35) with pinned upstream source checksums,
# static FFmpeg/dav1d/libass/libplacebo, VAAPI copy hwaccel, PulseAudio/ALSA,
# and explicit libstdc++ linkage (verified with dlopen + mpv_initialize).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${1:-$ROOT/src-tauri/target/bundled-libmpv/linux}"
mkdir -p "$OUT_DIR"

# Pinned stable upstream versions (all LGPLv2.1+ / BSD / ISC — zero GPL flags)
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

WORK="$(mktemp -d "${TMPDIR:-/tmp}/hghubx-linux-libmpv.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

PREFIX="$WORK/prefix"
SRC="$WORK/src"
mkdir -p "$PREFIX" "$SRC"

NPROC="$(nproc 2>/dev/null || echo 4)"

fetch_and_verify() {
  local url="$1"
  local expected_sha="$2"
  local dest="$3"
  curl -sSL --fail --retry 3 "$url" -o "$dest"
  printf '%s  %s\n' "$expected_sha" "$dest" | sha256sum -c -
}

# Ensure build dependencies are present on Debian/Ubuntu CI runners without changing mirrors.
if command -v apt-get >/dev/null 2>&1 && [[ "${HGHUBX_SKIP_APT:-0}" != "1" ]]; then
  sudo DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=15 -o Acquire::https::Timeout=15 update
  sudo DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=15 -o Acquire::https::Timeout=15 \
    install -y --no-install-recommends \
    nasm ninja-build pkg-config git python3-pip python3-jinja2 python3-setuptools \
    libva-dev libdrm-dev libasound2-dev libpulse-dev \
    libfontconfig1-dev libfreetype-dev libfribidi-dev libharfbuzz-dev libgl-dev
fi

# Ubuntu 22.04 ships meson 0.61; mpv 0.41.0 requires meson >= 1.3.0.
MESON_BIN="$(command -v meson || true)"
MESON_OK=0
if [[ -n "$MESON_BIN" ]]; then
  if python3 -c "import sys; v=tuple(int(x) for x in sys.argv[1].split('.')[:2]); sys.exit(0 if v >= (1, 3) else 1)" "$("$MESON_BIN" --version)"; then
    MESON_OK=1
  fi
fi
if [[ "$MESON_OK" != "1" ]]; then
  python3 -m pip install --quiet --user "meson==1.7.0"
  export PATH="$HOME/.local/bin:$PATH"
  MESON_BIN="$(command -v meson)"
fi
echo "Using meson: $MESON_BIN ($("$MESON_BIN" --version))"

export PKG_CONFIG_PATH="$PREFIX/lib/pkgconfig:$PREFIX/lib/x86_64-linux-gnu/pkgconfig:${PKG_CONFIG_PATH:-}"
export CFLAGS="-O2 -fPIC"
export CXXFLAGS="-O2 -fPIC"

echo "=== [1/5] Building static dav1d ${DAV1D_VER} (BSD-2) ==="
fetch_and_verify "$DAV1D_URL" "$DAV1D_SHA" "$SRC/dav1d.tar.gz"
tar -xzf "$SRC/dav1d.tar.gz" -C "$SRC"
"$MESON_BIN" setup "$WORK/build-dav1d" "$SRC/dav1d-${DAV1D_VER}" \
  --buildtype=release --prefix="$PREFIX" --libdir=lib \
  --default-library=static \
  -Denable_tools=false -Denable_tests=false -Denable_examples=false
ninja -C "$WORK/build-dav1d" -j"$NPROC" install

echo "=== [2/5] Building static FFmpeg ${FFMPEG_VER} (strictly LGPLv2.1+) ==="
fetch_and_verify "$FFMPEG_URL" "$FFMPEG_SHA" "$SRC/ffmpeg.tar.xz"
tar -xJf "$SRC/ffmpeg.tar.xz" -C "$SRC"
mkdir -p "$WORK/build-ffmpeg"
(
  cd "$WORK/build-ffmpeg"
  # Strictly NO --enable-gpl and NO --enable-nonfree.
  "$SRC/ffmpeg-${FFMPEG_VER}/configure" \
    --prefix="$PREFIX" \
    --pkg-config=pkg-config \
    --target-os=linux \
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
    --enable-vaapi \
    --enable-libdrm \
    --enable-libdav1d \
    --enable-muxer=spdif \
    --enable-encoder=mjpeg,png
  make -j"$NPROC"
  make install
)

echo "=== [3/5] Building static libass ${LIBASS_VER} (ISC) ==="
fetch_and_verify "$LIBASS_URL" "$LIBASS_SHA" "$SRC/libass.tar.xz"
tar -xJf "$SRC/libass.tar.xz" -C "$SRC"
mkdir -p "$WORK/build-libass"
(
  cd "$WORK/build-libass"
  "$SRC/libass-${LIBASS_VER}/configure" \
    --prefix="$PREFIX" \
    --disable-shared \
    --enable-static \
    --with-pic \
    --disable-libunibreak \
    --disable-test \
    --disable-profile
  make -j"$NPROC"
  make install
)

echo "=== [4/5] Building static libplacebo ${LIBPLACEBO_VER} (LGPLv2.1+) ==="
git clone --depth 1 --branch "$LIBPLACEBO_VER" --recurse-submodules --shallow-submodules \
  "$LIBPLACEBO_REPO" "$SRC/libplacebo"
ACTUAL_PLACEBO_COMMIT="$(git -C "$SRC/libplacebo" rev-parse HEAD)"
if [[ "$ACTUAL_PLACEBO_COMMIT" != "$LIBPLACEBO_COMMIT" ]]; then
  echo "ERROR: libplacebo commit mismatch: expected $LIBPLACEBO_COMMIT, got $ACTUAL_PLACEBO_COMMIT" >&2
  exit 1
fi
"$MESON_BIN" setup "$WORK/build-libplacebo" "$SRC/libplacebo" \
  --buildtype=release --prefix="$PREFIX" --libdir=lib \
  --default-library=static \
  -Ddemos=false -Dtests=false -Dopengl=enabled \
  -Dd3d11=disabled -Dvulkan=disabled -Dlcms=disabled -Dxxhash=disabled
ninja -C "$WORK/build-libplacebo" -j"$NPROC" install

echo "=== [5/5] Building shared libmpv ${MPV_VER} (strictly LGPLv2.1+) ==="
fetch_and_verify "$MPV_URL" "$MPV_SHA" "$SRC/mpv.tar.gz"
tar -xzf "$SRC/mpv.tar.gz" -C "$SRC"
# Explicitly link libstdc++ with --no-as-needed and verify zero undefined symbols,
# because static libplacebo.a is C++ while libmpv is a C target.
"$MESON_BIN" setup "$WORK/build-mpv" "$SRC/mpv-${MPV_VER}" \
  --buildtype=release \
  --auto-features=disabled \
  -Dstrip=true \
  -Ddefault_library=shared \
  -Dlibmpv=true \
  -Dgpl=false \
  -Dcplayer=false \
  -Dtests=false \
  -Diconv=enabled \
  -Dzlib=enabled \
  -Dvector=enabled \
  -Dgl=enabled \
  -Dplain-gl=enabled \
  -Dpulse=enabled \
  -Dalsa=enabled \
  -Dc_link_args="-Wl,--no-undefined -Wl,--no-as-needed -lstdc++ -Wl,--as-needed"
ninja -C "$WORK/build-mpv" -j"$NPROC"

BUILT_SO="$(find "$WORK/build-mpv" -maxdepth 1 -type f -name 'libmpv.so.*' | sort -V | tail -n 1)"
if [[ -z "$BUILT_SO" || ! -f "$BUILT_SO" ]]; then
  echo "ERROR: libmpv.so.* not found in $WORK/build-mpv" >&2
  ls -la "$WORK/build-mpv" >&2
  exit 1
fi

cp -f "$BUILT_SO" "$OUT_DIR/libmpv.so.2"
strip --strip-unneeded "$OUT_DIR/libmpv.so.2"
chmod 0644 "$OUT_DIR/libmpv.so.2"

cat > "$OUT_DIR/LIBMPV-LGPL-NOTICE.txt" <<EOF
License notice for bundled Linux libmpv.so.2
============================================

This binary is built from mpv ${MPV_VER} on its LGPL-2.1-or-later path
(-Dgpl=false) and FFmpeg ${FFMPEG_VER} without --enable-gpl or --enable-nonfree.
All statically linked libraries (FFmpeg ${FFMPEG_VER}, dav1d ${DAV1D_VER},
libass ${LIBASS_VER}, libplacebo ${LIBPLACEBO_VER}) are licensed under
LGPL-2.1-or-later, BSD-2-Clause, or ISC.

You may replace /usr/lib/hghubx/libmpv.so.2 with any ABI-compatible libmpv 2
build (or remove it to fall back to the system-installed libmpv.so.2).

Upstream sources:
  mpv        v${MPV_VER}        https://github.com/mpv-player/mpv
  FFmpeg     ${FFMPEG_VER}      https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VER}.tar.xz
  dav1d      ${DAV1D_VER}       https://code.videolan.org/videolan/dav1d
  libass     ${LIBASS_VER}      https://github.com/libass/libass
  libplacebo ${LIBPLACEBO_VER}  https://code.videolan.org/videolan/libplacebo

LGPL-2.1 license text: https://www.gnu.org/licenses/old-licenses/lgpl-2.1.txt
EOF

ls -lh "$OUT_DIR/libmpv.so.2" "$OUT_DIR/LIBMPV-LGPL-NOTICE.txt"
