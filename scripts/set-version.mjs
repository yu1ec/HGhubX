#!/usr/bin/env node
/**
 * 写版本号，并同步算出 Android versionCode。
 *
 * 用法：
 *   node scripts/set-version.mjs 3.9.3+pg.1
 *   node scripts/set-version.mjs --target tv 3.9.3+pg.1
 *
 * 分叉版本号：`x.y.z+pg.n`。`x.y.z` 跟随所基于的上游版本，`n` 是本仓库修订号。
 * 以后从 main 同步上游后，先升 `x.y.z`，再把 `n` 重置为 1。
 *
 * Android versionCode 必须高于官方公式，否则无法覆盖安装：
 *   (major * 1_000_000 + minor * 1_000 + patch) * 100 + n
 *   3.9.3+pg.1 -> 300900301
 * TV 版仍只写 src-tauri/tauri.tv.conf.json。
 */
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
let target = "standard";
const positional = [];
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--target") {
    target = (args[++i] || "").trim();
  } else if (arg.startsWith("--target=")) {
    target = arg.slice("--target=".length).trim();
  } else {
    positional.push(arg);
  }
}

if (target !== "standard" && target !== "tv") {
  console.error(`不支持的 target: ${target}（仅支持 standard 或 tv）`);
  process.exit(1);
}

const raw = (positional[0] || "").trim();
if (!raw) {
  console.error("用法: node scripts/set-version.mjs [--target standard|tv] <major.minor.patch[+pg.n]>");
  process.exit(1);
}

const m = /^(\d+)\.(\d+)\.(\d+)(?:\+pg\.(\d+))?$/.exec(raw);
if (!m) {
  console.error(`版本号格式不对: ${raw}（要 1.2.3 或 1.2.3+pg.1 这种）`);
  process.exit(1);
}

const major = Number(m[1]);
const minor = Number(m[2]);
const patch = Number(m[3]);
const revision = m[4] == null ? 0 : Number(m[4]);
if (major > 99 || minor > 999 || patch > 999 || revision > 99) {
  console.error("major 超过 99，或 minor / patch 超过 999，或 pg 修订号超过 99，versionCode 会撞车，换个号");
  process.exit(1);
}
const versionCode = (major * 1_000_000 + minor * 1_000 + patch) * 100 + revision;

const root = path.resolve(process.cwd());

function update(rel, fn) {
  const p = path.join(root, rel);
  const json = JSON.parse(fs.readFileSync(p, "utf8"));
  fn(json);
  fs.writeFileSync(p, JSON.stringify(json, null, 2) + "\n");
  console.log(`  ${rel} -> ${json.version}${json.bundle?.android?.versionCode ? ` (versionCode ${json.bundle.android.versionCode})` : ""}`);
}

if (target === "tv") {
  update("src-tauri/tauri.tv.conf.json", (j) => {
    j.version = raw;
    j.bundle = j.bundle ?? {};
    j.bundle.android = { ...(j.bundle.android ?? {}), versionCode };
  });
  console.log(`target=tv  versionName=${raw}  versionCode=${versionCode}`);
  process.exit(0);
}

update("package.json", (j) => {
  j.version = raw;
});

update("src-tauri/tauri.conf.json", (j) => {
  j.version = raw;
  j.bundle = j.bundle ?? {};
  j.bundle.android = { ...(j.bundle.android ?? {}), versionCode };
});

/* Cargo 侧也要跟着走：`check_update` 里的「当前版本」读的是 CARGO_PKG_VERSION，
   只改 package.json 会出现「关于页 1.2.1、更新检查 1.2.0」的错位。 */
const CARGO_PKG = "pghugx";

function setCargoToml(rel) {
  const p = path.join(root, rel);
  const lines = fs.readFileSync(p, "utf8").split("\n");
  let done = false;
  const out = lines.map((line) => {
    // 只换 [package] 段的第一处裸 version（依赖里的 { version = "1" } 不匹配行首）
    if (!done && /^version\s*=\s*"/.test(line)) {
      done = true;
      return line.replace(/^version\s*=\s*"[^"]*"/, `version = "${raw}"`);
    }
    return line;
  });
  if (!done) throw new Error(`${rel} 里没找到 version = "..."`);
  fs.writeFileSync(p, out.join("\n"));
  console.log(`  ${rel} -> ${raw}`);
}

function setCargoLock(rel, pkgName) {
  const p = path.join(root, rel);
  const blocks = fs.readFileSync(p, "utf8").split("[[package]]");
  let done = false;
  const out = blocks.map((block) => {
    const name = /^\s*name\s*=\s*"([^"]+)"/m.exec(block);
    if (!name || name[1] !== pkgName) return block;
    done = true;
    return block.replace(/(^\s*version\s*=\s*)"[^"]*"/m, `$1"${raw}"`);
  });
  if (!done) throw new Error(`${rel} 里没找到 ${pkgName}`);
  fs.writeFileSync(p, out.join("[[package]]"));
  console.log(`  ${rel} -> ${raw} (${pkgName})`);
}

setCargoToml("src-tauri/Cargo.toml");
setCargoLock("src-tauri/Cargo.lock", CARGO_PKG);

console.log(`versionName=${raw}  versionCode=${versionCode}`);
