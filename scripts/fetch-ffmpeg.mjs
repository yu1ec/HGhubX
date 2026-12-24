#!/usr/bin/env node
// 下载内置 ffmpeg 到 src-tauri/bin/ffmpeg-<target-triple>（Tauri externalBin）。
// 桌面：johnvansickle（Linux）、evermeet（macOS）与 BtbN（Windows）；
// Android 使用 Tyrrrz/FFmpegBin 的 NDK/PIE 预编译包，并附带 NDK 的 libc++_shared.so；
// HarmonyOS 暂复用 Linux arm64 静态包。
// iOS 沙箱禁止 exec 外部二进制，不在此拉取 CLI。
// 用法：node scripts/fetch-ffmpeg.mjs [target-triple]  （默认当前平台）
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const force = process.argv.includes("--force");
const tripleArg = process.argv.slice(2).find((arg) => arg !== "--force");
const triple = tripleArg ?? hostTriple();

const FFMPEG_BIN_91 = "https://github.com/Tyrrrz/FFmpegBin/releases/download/9.1";
const SOURCES = {
  "x86_64-unknown-linux-gnu": { url: process.env.FFMPEG_LINUX_X64 ?? "https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz", pick: "ffmpeg" },
  "aarch64-unknown-linux-gnu": { url: process.env.FFMPEG_LINUX_ARM64 ?? "https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-arm64-static.tar.xz", pick: "ffmpeg" },
  "aarch64-unknown-linux-ohos": { url: process.env.FFMPEG_OHOS_ARM64 ?? "https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-arm64-static.tar.xz", pick: "ffmpeg" },
  "x86_64-apple-darwin": { url: process.env.FFMPEG_MAC_X64 ?? "https://evermeet.cx/ffmpeg/ffmpeg-7.1.zip", pick: "ffmpeg" },
  "aarch64-apple-darwin": { url: process.env.FFMPEG_MAC_ARM64 ?? "https://evermeet.cx/ffmpeg/ffmpeg-7.1.zip", pick: "ffmpeg" },
  "x86_64-pc-windows-msvc": { url: process.env.FFMPEG_WIN_X64 ?? "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip", pick: "ffmpeg.exe" },
  "aarch64-linux-android": {
    url: process.env.FFMPEG_ANDROID_ARM64 ?? `${FFMPEG_BIN_91}/ffmpeg-android-arm64.zip`,
    pick: "ffmpeg",
    sha256: process.env.FFMPEG_ANDROID_ARM64 ? "" : "f8f1e5aa4f0e1367ebcafa7e9f9d44956c4e55407b0366aa74edd4087ac9c83c",
    androidPie: true,
  },
  "armv7-linux-androideabi": {
    url: process.env.FFMPEG_ANDROID_ARM ?? `${FFMPEG_BIN_91}/ffmpeg-android-arm.zip`,
    pick: "ffmpeg",
    sha256: process.env.FFMPEG_ANDROID_ARM ? "" : "345ee0a5db7c5a2fb475d9b4c4f2d6f166806b09f93ca72af0459409915088a9",
    androidPie: true,
  },
  "x86_64-linux-android": {
    url: process.env.FFMPEG_ANDROID_X64 ?? `${FFMPEG_BIN_91}/ffmpeg-android-x64.zip`,
    pick: "ffmpeg",
    sha256: process.env.FFMPEG_ANDROID_X64 ? "" : "c3bdc713fd1ff7844f3a42fc071395832771eaf9070a8fbcb4367f3b01a1d0ad",
    androidPie: true,
  },
};

function hostTriple() {
  const arch = process.arch === "arm64" ? "aarch64" : process.arch === "arm" ? "armv7" : "x86_64";
  if (process.platform === "darwin") return `${arch === "armv7" ? "aarch64" : arch}-apple-darwin`;
  if (process.platform === "win32") return "x86_64-pc-windows-msvc";
  return `${arch === "armv7" ? "aarch64" : arch}-unknown-linux-gnu`;
}

function elfType(path) {
  const fd = readFileSync(path);
  if (fd.length < 18 || fd[0] !== 0x7f || fd[1] !== 0x45 || fd[2] !== 0x4c || fd[3] !== 0x46) return null;
  return fd.readUInt16LE(16);
}

function isUsable(path, src) {
  if (!existsSync(path) || statSync(path).size < 1024) return false;
  if (src.androidPie && elfType(path) !== 3) return false; // ET_DYN / PIE
  return true;
}

const ANDROID_ABI = {
  "aarch64-linux-android": { abi: "arm64-v8a", ndkTriple: "aarch64-linux-android" },
  "armv7-linux-androideabi": { abi: "armeabi-v7a", ndkTriple: "arm-linux-androideabi" },
  "x86_64-linux-android": { abi: "x86_64", ndkTriple: "x86_64-linux-android" },
};

function ndkRoot() {
  for (const key of ["ANDROID_NDK_HOME", "NDK_HOME", "ANDROID_NDK_ROOT"]) {
    const value = process.env[key];
    if (value && existsSync(value)) return value;
  }
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  if (!sdk) return null;
  const ndkDir = join(sdk, "ndk");
  if (existsSync(ndkDir)) {
    const versions = readdirSync(ndkDir).filter((name) => existsSync(join(ndkDir, name, "toolchains"))).sort().reverse();
    if (versions[0]) return join(ndkDir, versions[0]);
  }
  const bundle = join(sdk, "ndk-bundle");
  return existsSync(bundle) ? bundle : null;
}

function ndkPrebuilt(ndk) {
  const prebuilt = join(ndk, "toolchains/llvm/prebuilt");
  if (!existsSync(prebuilt)) return null;
  for (const tag of ["darwin-aarch64", "darwin-arm64", "darwin-x86_64", "linux-x86_64", "linux-aarch64", "windows-x86_64"]) {
    const path = join(prebuilt, tag);
    if (existsSync(join(path, "sysroot"))) return path;
  }
  const hit = readdirSync(prebuilt).find((name) => existsSync(join(prebuilt, name, "sysroot")));
  return hit ? join(prebuilt, hit) : null;
}

function copyAndroidLibcxx(targetTriple) {
  const mapped = ANDROID_ABI[targetTriple];
  if (!mapped) return;
  const dest = join(root, "src-tauri/bin", `libc++_shared-${mapped.abi}.so`);
  if (existsSync(dest) && statSync(dest).size > 1024) {
    console.log(`libc++_shared -> ${dest} (cached)`);
    return;
  }
  const ndk = ndkRoot();
  const prebuilt = ndk ? ndkPrebuilt(ndk) : null;
  const src = prebuilt ? join(prebuilt, "sysroot/usr/lib", mapped.ndkTriple, "libc++_shared.so") : "";
  if (!src || !existsSync(src)) {
    console.error(`Android ffmpeg needs NDK libc++_shared.so for ${targetTriple}; set ANDROID_NDK_HOME.`);
    process.exit(1);
  }
  mkdirSync(join(root, "src-tauri/bin"), { recursive: true });
  copyFileSync(src, dest);
  console.log(`libc++_shared -> ${dest}`);
}

if (triple.includes("apple-ios")) {
  console.log(`skip ffmpeg fetch for ${triple}: iOS sandbox cannot exec a bundled CLI`);
  process.exit(0);
}

const src = SOURCES[triple];
if (!src?.url) {
  console.error(`No ffmpeg source for ${triple}; set FFMPEG_* env var for a prebuilt static binary.`);
  process.exit(1);
}

const outDir = join(root, "src-tauri/bin");
mkdirSync(outDir, { recursive: true });
const dest = join(outDir, `ffmpeg-${triple}${triple.includes("windows") ? ".exe" : ""}`);
if (!force && isUsable(dest, src)) {
  const now = new Date();
  utimesSync(dest, now, now);
  if (src.androidPie) copyAndroidLibcxx(triple);
  console.log(`ffmpeg -> ${dest} (cached)`);
  process.exit(0);
}

const tmp = join(outDir, `.fetch-${triple}`);
mkdirSync(tmp, { recursive: true });
const archive = join(tmp, "ffmpeg.archive");
const curlBase = ["-fL", "--http1.1", "--retry", "5", "--retry-delay", "2", "--retry-all-errors", "-o", archive];
try {
  execFileSync("curl", [...curlBase, "-C", "-", src.url], { stdio: "inherit" });
} catch (err) {
  if (!existsSync(archive) || statSync(archive).size < 1024) throw err;
  rmSync(archive, { force: true });
  execFileSync("curl", [...curlBase, src.url], { stdio: "inherit" });
}
if (src.sha256) {
  const actual = createHash("sha256").update(readFileSync(archive)).digest("hex");
  if (actual !== src.sha256) {
    console.error(`ffmpeg archive sha256 mismatch for ${triple}: ${actual}`);
    rmSync(tmp, { recursive: true, force: true });
    process.exit(1);
  }
}

const isZip = src.url.includes(".zip") || readFileSync(archive).subarray(0, 2).equals(Buffer.from("PK"));
if (isZip) {
  try {
    execFileSync("unzip", ["-o", archive, "-d", tmp], { stdio: "inherit" });
  } catch {
    execFileSync("tar", ["-xf", archive, "-C", tmp], { stdio: "inherit" });
  }
} else {
  execFileSync("tar", ["-xf", archive, "-C", tmp], { stdio: "inherit" });
}

const find = (dir) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { const hit = find(p); if (hit) return hit; }
    else if (name === src.pick) return p;
  }
  return null;
};
const found = find(tmp);
if (!found) { console.error(`ffmpeg binary ${src.pick} not found in ${src.url}`); process.exit(1); }
if (src.androidPie && elfType(found) !== 3) {
  console.error(`Android ffmpeg must be a PIE (ET_DYN) executable: ${found}`);
  process.exit(1);
}
renameSync(found, dest);
if (!triple.includes("windows")) chmodSync(dest, 0o755);
// 预编译包内文件时间可能早于已生成的 jniLibs，Tauri 会因此跳过覆盖。
const now = new Date();
utimesSync(dest, now, now);
rmSync(tmp, { recursive: true, force: true });
if (src.androidPie) copyAndroidLibcxx(triple);
console.log(`ffmpeg -> ${dest} (${existsSync(dest)})`);
