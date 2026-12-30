#!/usr/bin/env node
/** Generate the iOS square artwork from the unmasked source before every build. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { readOpaqueIcon } from "./icon-png.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = join(root, "src-tauri", "icons", "ios", "source.svg");
const target = join(root, "src-tauri", "icons", "ios");
const catalog = JSON.parse(readFileSync(join(root, "scripts", "fixtures", "ios-appicon-contents.json"), "utf8"));
const slots = catalog.images;

if (!existsSync(source)) throw new Error(`Missing iOS source: ${source}`);
const sourceSvg = readFileSync(source, "utf8");
if (/\brx\s*=|\bstroke\s*=/.test(sourceSvg.split("<g", 1)[0])) {
  throw new Error("iOS background must be square and unmasked; remove background rx/stroke");
}

const temp = mkdtempSync(join(tmpdir(), "hghubx-ios-icons-"));
try {
  // Invoke the installed Tauri CLI through the current Node process. Spawning
  // A package-manager wrapper from a Tauri beforeBuildCommand returns EINVAL on Windows runners.
  const tauriCli = join(root, "node_modules", "@tauri-apps", "cli", "tauri.js");
  execFileSync(process.execPath, [tauriCli, "icon", "--output", temp, source], { cwd: root, stdio: "inherit" });
  const generated = join(temp, "ios");
  const generatedNames = readdirSync(generated).filter(name => name.endsWith(".png")).sort();
  const expectedNames = slots.map(slot => slot.filename).sort();
  if (JSON.stringify(generatedNames) !== JSON.stringify(expectedNames)) throw new Error("Tauri generated iOS slots differ from Contents.json");
  for (const slot of slots) {
    const [width, height] = slot.size.split("x").map(value => Number(value) * Number(slot.scale[0]));
    const sourcePng = join(generated, slot.filename);
    const info = readOpaqueIcon(readFileSync(sourcePng));
    if (info.width !== width || info.height !== height) throw new Error(`Wrong dimensions for ${slot.filename}`);
    copyFileSync(sourcePng, join(target, slot.filename));
  }
  console.log(`[icons] generated and verified iOS artwork: ${slots.length} opaque slots`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
