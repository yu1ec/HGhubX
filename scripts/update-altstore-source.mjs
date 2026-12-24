#!/usr/bin/env node
// 发版后把新版本写入仓库根目录 altstore.json（AltStore / SideStore 源）。
// 用法：node scripts/update-altstore-source.mjs <version> [--ipa <本地 ipa 路径>] [--size <字节数>] [--date YYYY-MM-DD] [--notes "说明"]
// 默认下载正式 IPA；--ipa 使用本地文件，--size 可校验预期字节数。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    ipa: { type: "string" },
    size: { type: "string" },
    date: { type: "string" },
    notes: { type: "string" },
  },
});
const [version] = positionals;
if (positionals.length !== 1 || !/^\d+\.\d+\.\d+(?:\+pg\.\d+)?$/.test(version)) {
  console.error("用法: node scripts/update-altstore-source.mjs <x.y.z+pg.n> [--ipa file] [--size bytes] [--date YYYY-MM-DD] [--notes text]");
  process.exit(1);
}

const REPO = "yu1ec/HGhubX";
const asset = `HGhubX_${version}_ios.ipa`;
const downloadURL = `https://github.com/${REPO}/releases/download/v${version}/${asset}`;

async function downloadIpa() {
  const res = await fetch(downloadURL, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`下载 ${asset} 失败: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

// Python 3 标准库同时支持 ZIP 和二进制 plist，不依赖 Xcode。
const readIpaMetadata = String.raw`
import io, json, plistlib, re, sys, zipfile

with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as ipa:
    roots = [name for name in ipa.namelist() if re.fullmatch(r"Payload/[^/]+\.app/Info\.plist", name)]
    if len(roots) != 1:
        sys.exit("IPA 必须包含一个主应用 Info.plist")
    info = plistlib.loads(ipa.read(roots[0]))
print(json.dumps({
    "bundleIdentifier": info["CFBundleIdentifier"],
    "version": info["CFBundleShortVersionString"],
    "minOSVersion": info["MinimumOSVersion"],
    "privacy": {key: text for key, text in info.items() if "UsageDescription" in key},
}))
`;

const file = path.join(process.cwd(), "altstore.json");
const source = JSON.parse(fs.readFileSync(file, "utf8"));
const app = source.apps[0];
const ipa = options.ipa === undefined ? await downloadIpa() : fs.readFileSync(options.ipa);
const size = ipa.length;
if (options.size !== undefined && Number(options.size) !== size) {
  throw new Error(`IPA 大小与 --size 不符: ${size} != ${options.size}`);
}
const python = process.platform === "win32" ? "python" : "python3";
const metadata = JSON.parse(execFileSync(python, ["-c", readIpaMetadata], { input: ipa, encoding: "utf8" }));
if (metadata.bundleIdentifier !== app.bundleIdentifier || metadata.version !== version) {
  throw new Error(`IPA 包名或版本不匹配: ${metadata.bundleIdentifier} ${metadata.version}`);
}
if (typeof metadata.minOSVersion !== "string" || !/^\d+(\.\d+){1,2}$/.test(metadata.minOSVersion)) {
  throw new Error(`IPA 的 MinimumOSVersion 无效: ${metadata.minOSVersion}`);
}

const existing = app.versions.find((entry) => entry.version === version);
app.appPermissions = {
  entitlements: app.appPermissions?.entitlements ?? [],
  // 应用级声明也覆盖仍在 versions 里的旧版本。
  privacy: { ...app.appPermissions?.privacy, ...metadata.privacy },
};
const entry = {
  version,
  date: options.date ?? existing?.date ?? new Date().toISOString().slice(0, 10),
  size,
  downloadURL,
  localizedDescription: options.notes ?? existing?.localizedDescription ?? `HGhubX ${version}`,
  minOSVersion: metadata.minOSVersion,
};
app.versions = [entry, ...app.versions.filter((v) => v.version !== version)];
fs.writeFileSync(file, `${JSON.stringify(source, null, 2)}\n`);
console.log(`altstore.json -> ${version} (${size} bytes)`);
