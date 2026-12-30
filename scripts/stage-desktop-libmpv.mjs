#!/usr/bin/env node
// Fetches/builds, verifies (SHA-256, ABI, LGPL license, dynamic deps), and stages
// desktop LGPLv2.1+ libmpv 2 runtime libraries plus a Tauri --config overlay for
// Windows (NSIS + portable), macOS (arm64 / x86_64), and Linux (deb / rpm).
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stageBase = path.join(root, "src-tauri", "target", "bundled-libmpv");
const cacheDir = path.join(stageBase, "cache");

const MPV_NATIVES_TAG = "v0.41.0";
const MPV_NATIVES_BASE = `https://github.com/kirbylink/mpv-natives/releases/download/${MPV_NATIVES_TAG}`;

const PINNED = {
  notice: {
    name: "LICENSE-NOTICE.txt",
    url: `${MPV_NATIVES_BASE}/LICENSE-NOTICE.txt`,
    sha256: "94c35c61b64ec29341e03adcbc9b237f9b5959098752a442cb881668cf69df1c",
  },
  windows: {
    name: "mpv-natives-windows-x86_64-0.41.0.dll",
    url: `${MPV_NATIVES_BASE}/mpv-natives-windows-x86_64-0.41.0.dll`,
    sha256: "b70fb7f0252a7c93bdda06468d36542ad0662a4946a17e1adc56cff0de81024f",
  },
};

const REQUIRED_SYMBOLS = [
  "mpv_client_api_version",
  "mpv_create",
  "mpv_set_option_string",
  "mpv_initialize",
  "mpv_terminate_destroy",
  "mpv_command",
  "mpv_set_property",
  "mpv_get_property",
  "mpv_get_property_string",
  "mpv_set_property_string",
  "mpv_free",
  "mpv_wait_event",
  "mpv_stream_cb_add_ro",
  "mpv_render_context_create",
  "mpv_render_context_set_update_callback",
  "mpv_render_context_update",
  "mpv_render_context_render",
  "mpv_render_context_free",
];

function fail(msg) {
  console.error(`[stage-desktop-libmpv] ${msg}`);
  process.exit(1);
}

function sha256File(filePath) {
  const hash = createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  if (res.status !== 0) {
    const detail = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
    fail(`Command failed (${cmd} ${args.join(" ")}): exit=${res.status}\n${detail}`);
  }
  return res.stdout ?? "";
}

function ensureDownloaded(asset) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const dest = path.join(cacheDir, asset.name);
  if (fs.existsSync(dest)) {
    const got = sha256File(dest);
    if (got === asset.sha256) {
      return dest;
    }
    fs.rmSync(dest, { force: true });
  }
  console.log(`[stage-desktop-libmpv] Downloading ${asset.name}...`);
  const tmp = `${dest}.part`;
  run("curl", ["-sSL", "--fail", "--retry", "3", asset.url, "-o", tmp], { stdio: "inherit" });
  const got = sha256File(tmp);
  if (got !== asset.sha256) {
    fs.rmSync(tmp, { force: true });
    fail(`SHA-256 mismatch for ${asset.name}: expected ${asset.sha256}, got ${got}`);
  }
  fs.renameSync(tmp, dest);
  return dest;
}

function assertBinaryLgplStrings(filePath) {
  const buf = fs.readFileSync(filePath);
  if (!buf.includes(Buffer.from("-Dgpl=false")) && !buf.includes(Buffer.from("gpl=false"))) {
    fail(`${path.basename(filePath)} missing LGPL configuration marker (-Dgpl=false)`);
  }
  if (buf.includes(Buffer.from("--enable-gpl"))) {
    fail(`${path.basename(filePath)} contains forbidden GPL FFmpeg flag (--enable-gpl)`);
  }
  for (const sym of REQUIRED_SYMBOLS) {
    if (!buf.includes(Buffer.from(sym))) {
      fail(`${path.basename(filePath)} missing required symbol string: ${sym}`);
    }
  }
}

function verifyPythonDlopen(libPath) {
  const script = `
import ctypes, sys
lib = ctypes.CDLL(sys.argv[1])
lib.mpv_client_api_version.restype = ctypes.c_ulong
ver = lib.mpv_client_api_version()
major, minor = ver >> 16, ver & 0xffff
assert major == 2, f"Expected libmpv major 2, got {major}.{minor}"
for sym in ${JSON.stringify(REQUIRED_SYMBOLS)}:
    assert hasattr(lib, sym), f"Missing symbol {sym}"
lib.mpv_create.restype = ctypes.c_void_p
lib.mpv_set_option_string.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_char_p]
lib.mpv_initialize.argtypes = [ctypes.c_void_p]
lib.mpv_get_property_string.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
lib.mpv_get_property_string.restype = ctypes.c_void_p
lib.mpv_free.argtypes = [ctypes.c_void_p]
lib.mpv_terminate_destroy.argtypes = [ctypes.c_void_p]
h = lib.mpv_create()
assert h, "mpv_create returned null"
assert lib.mpv_set_option_string(h, b"config", b"no") >= 0
assert lib.mpv_set_option_string(h, b"vo", b"libmpv") >= 0
rc = lib.mpv_initialize(h)
assert rc >= 0, f"mpv_initialize failed: {rc}"
cfg_p = lib.mpv_get_property_string(h, b"mpv-configuration")
cfg = ctypes.c_char_p(cfg_p).value.decode("utf-8", "replace") if cfg_p else ""
if cfg_p: lib.mpv_free(cfg_p)
ver_p = lib.mpv_get_property_string(h, b"mpv-version")
mpv_ver = ctypes.c_char_p(ver_p).value.decode("utf-8", "replace") if ver_p else ""
if ver_p: lib.mpv_free(ver_p)
lib.mpv_terminate_destroy(h)
assert "gpl=false" in cfg, f"Expected gpl=false in mpv-configuration, got: {cfg}"
assert "--enable-gpl" not in cfg, f"Forbidden --enable-gpl in mpv-configuration: {cfg}"
print(f"Verified runtime dlopen OK: {mpv_ver} (API {major}.{minor}, LGPL)")
`;
  const py = process.platform === "win32" ? "python" : "python3";
  run(py, ["-c", script, libPath], { stdio: "inherit" });
}

function stageWindows() {
  const outDir = path.join(stageBase, "windows");
  fs.mkdirSync(outDir, { recursive: true });
  const dllSrc = ensureDownloaded(PINNED.windows);
  const noticeSrc = ensureDownloaded(PINNED.notice);

  const dllOut = path.join(outDir, "libmpv-2.dll");
  const noticeOut = path.join(outDir, "LIBMPV-LGPL-NOTICE.txt");
  fs.copyFileSync(dllSrc, dllOut);
  fs.copyFileSync(noticeSrc, noticeOut);

  // Verify PE32+ x86_64 signature
  const buf = fs.readFileSync(dllOut);
  if (buf.length < 0x100 || buf.toString("ascii", 0, 2) !== "MZ") {
    fail("libmpv-2.dll is not a valid PE binary");
  }
  const peOff = buf.readUInt32LE(0x3c);
  if (buf.toString("ascii", peOff, peOff + 4) !== "PE\0\0" || buf.readUInt16LE(peOff + 4) !== 0x8664) {
    fail("libmpv-2.dll is not an x86_64 PE binary");
  }
  assertBinaryLgplStrings(dllOut);

  if (process.platform === "win32") {
    verifyPythonDlopen(dllOut);
  }

  const bundleConf = {
    bundle: {
      resources: {
        "target/bundled-libmpv/windows/libmpv-2.dll": "lib/libmpv-2.dll",
        "target/bundled-libmpv/windows/LIBMPV-LGPL-NOTICE.txt": "lib/LIBMPV-LGPL-NOTICE.txt",
      },
    },
  };
  const confPath = path.join(outDir, "tauri.bundle.json");
  fs.writeFileSync(confPath, `${JSON.stringify(bundleConf, null, 2)}\n`);
  console.log(`[stage-desktop-libmpv] Staged Windows LGPL libmpv-2.dll (${(buf.length / 1048576).toFixed(1)} MiB) -> ${confPath}`);
}

function stageMacos(arch) {
  if (arch !== "arm64" && arch !== "x86_64") {
    fail(`macOS requires --arch arm64|x86_64, got ${JSON.stringify(arch)}`);
  }
  const outDir = path.join(stageBase, `macos-${arch}`);
  fs.mkdirSync(outDir, { recursive: true });

  const dylibOut = path.join(outDir, "libmpv.2.dylib");
  const noticeOut = path.join(outDir, "LIBMPV-LGPL-NOTICE.txt");

  if (!fs.existsSync(dylibOut) || !fs.existsSync(noticeOut)) {
    console.log(`[stage-desktop-libmpv] Building macOS (${arch}) LGPL libmpv.2.dylib from pinned sources...`);
    run("bash", [path.join(root, "scripts", "build-macos-libmpv-lgpl.sh"), arch, outDir], { stdio: "inherit" });
  } else {
    console.log(`[stage-desktop-libmpv] Using cached macOS (${arch}) LGPL libmpv.2.dylib, running verification...`);
  }

  fs.chmodSync(dylibOut, 0o644);
  run("install_name_tool", ["-id", "@rpath/libmpv.2.dylib", dylibOut]);
  run("codesign", ["--force", "--sign", "-", "--timestamp=none", dylibOut]);

  const actualArchs = run("lipo", ["-archs", dylibOut]).trim();
  if (actualArchs !== arch) {
    fail(`libmpv.2.dylib expected single slice '${arch}', got '${actualArchs}'`);
  }
  const otoolOut = run("otool", ["-L", dylibOut]);
  const badDeps = otoolOut
    .split(/\r?\n/)
    .slice(1)
    .map((l) => l.trim().split(/\s+/)[0])
    .filter(
      (dep) =>
        dep &&
        dep !== "@rpath/libmpv.2.dylib" &&
        !dep.startsWith("/System/Library/") &&
        !dep.startsWith("/usr/lib/"),
    );
  if (badDeps.length > 0) {
    fail(`libmpv.2.dylib links non-system libraries: ${badDeps.join(", ")}`);
  }
  const exported = new Set(
    run("nm", ["-gU", dylibOut])
      .split(/\r?\n/)
      .map((l) => l.trim().split(/\s+/).pop() ?? ""),
  );
  const missingSyms = REQUIRED_SYMBOLS.filter((sym) => !exported.has(`_${sym}`));
  if (missingSyms.length > 0) {
    fail(`libmpv.2.dylib missing exported symbols: ${missingSyms.join(", ")}`);
  }
  assertBinaryLgplStrings(dylibOut);

  if (process.platform === "darwin" && ((arch === "arm64" && process.arch === "arm64") || (arch === "x86_64" && process.arch === "x64"))) {
    verifyPythonDlopen(dylibOut);
  }

  const bundleConf = {
    build: {
      beforeBuildCommand: "",
    },
    bundle: {
      macOS: {
        frameworks: [`target/bundled-libmpv/macos-${arch}/libmpv.2.dylib`],
        files: {
          "Resources/lib/LIBMPV-LGPL-NOTICE.txt": `target/bundled-libmpv/macos-${arch}/LIBMPV-LGPL-NOTICE.txt`,
        },
        dmg: {
          background: "target/dmg-background.tiff",
        },
      },
    },
  };
  const confPath = path.join(outDir, "tauri.bundle.json");
  fs.writeFileSync(confPath, `${JSON.stringify(bundleConf, null, 2)}\n`);
  const sizeMiB = (fs.statSync(dylibOut).size / 1048576).toFixed(1);
  console.log(`[stage-desktop-libmpv] Staged macOS (${arch}) LGPL libmpv.2.dylib (${sizeMiB} MiB) -> ${confPath}`);
}

function stageLinux() {
  const outDir = path.join(stageBase, "linux");
  fs.mkdirSync(outDir, { recursive: true });
  const soOut = path.join(outDir, "libmpv.so.2");
  const noticeOut = path.join(outDir, "LIBMPV-LGPL-NOTICE.txt");

  if (!fs.existsSync(soOut) || !fs.existsSync(noticeOut)) {
    console.log("[stage-desktop-libmpv] Building Linux LGPL libmpv.so.2 from pinned sources...");
    run("bash", [path.join(root, "scripts", "build-linux-libmpv-lgpl.sh"), outDir], { stdio: "inherit" });
  } else {
    console.log("[stage-desktop-libmpv] Using cached Linux LGPL libmpv.so.2, running verification...");
  }

  const dynOut = run("readelf", ["-d", soOut]);
  if (!/SONAME.*\[libmpv\.so\.2\]/.test(dynOut)) {
    fail("libmpv.so.2 missing expected SONAME [libmpv.so.2]");
  }
  const needed = [...dynOut.matchAll(/\(NEEDED\).*\[([^\]]+)\]/g)].map((m) => m[1]);
  const allowed = new Set([
    "libc.so.6",
    "libm.so.6",
    "libstdc++.so.6",
    "libgcc_s.so.1",
    "libz.so.1",
    "libasound.so.2",
    "libpulse.so.0",
    "libva.so.2",
    "libva-drm.so.2",
    "libdrm.so.2",
    "libfontconfig.so.1",
    "libfreetype.so.6",
    "libfribidi.so.0",
    "libharfbuzz.so.0",
    "libpthread.so.0",
    "libdl.so.2",
    "librt.so.1",
  ]);
  const unexpected = needed.filter((lib) => !allowed.has(lib));
  if (unexpected.length > 0) {
    fail(`libmpv.so.2 has unexpected DT_NEEDED entries: ${unexpected.join(", ")}`);
  }
  if (!needed.includes("libstdc++.so.6")) {
    fail(`libmpv.so.2 must explicitly link libstdc++.so.6 (got: ${needed.join(", ")})`);
  }

  const verOut = run("readelf", ["--version-info", soOut]);
  const glibcVers = [...new Set([...verOut.matchAll(/GLIBC_(\d+)\.(\d+)/g)].map((m) => `${m[1]}.${m[2]}`))];
  for (const v of glibcVers) {
    const [maj, min] = v.split(".").map(Number);
    if (maj > 2 || (maj === 2 && min > 35)) {
      fail(`libmpv.so.2 requires GLIBC_${v} (> 2.35), breaking Ubuntu 22.04 / Debian 12 compatibility`);
    }
  }

  assertBinaryLgplStrings(soOut);
  verifyPythonDlopen(soOut);

  const bundleConf = {
    bundle: {
      linux: {
        deb: {
          files: {
            "/usr/lib/hghubx/libmpv.so.2": "target/bundled-libmpv/linux/libmpv.so.2",
            "/usr/lib/hghubx/LIBMPV-LGPL-NOTICE.txt": "target/bundled-libmpv/linux/LIBMPV-LGPL-NOTICE.txt",
          },
        },
        rpm: {
          files: {
            "/usr/lib/hghubx/libmpv.so.2": "target/bundled-libmpv/linux/libmpv.so.2",
            "/usr/lib/hghubx/LIBMPV-LGPL-NOTICE.txt": "target/bundled-libmpv/linux/LIBMPV-LGPL-NOTICE.txt",
          },
        },
      },
    },
  };
  const confPath = path.join(outDir, "tauri.bundle.json");
  fs.writeFileSync(confPath, `${JSON.stringify(bundleConf, null, 2)}\n`);
  const sizeMiB = (fs.statSync(soOut).size / 1048576).toFixed(1);
  console.log(`[stage-desktop-libmpv] Staged Linux LGPL libmpv.so.2 (${sizeMiB} MiB, needed=[${needed.join(", ")}]) -> ${confPath}`);
}

const args = process.argv.slice(2);
const platform = args[0];
const archIdx = args.indexOf("--arch");
const arch = archIdx >= 0 ? args[archIdx + 1] : undefined;

if (platform === "windows") {
  stageWindows();
} else if (platform === "macos") {
  stageMacos(arch);
} else if (platform === "linux") {
  stageLinux();
} else {
  fail("Usage: node scripts/stage-desktop-libmpv.mjs <windows|macos|linux> [--arch arm64|x86_64]");
}
