#!/usr/bin/env node
// Refresh tracked assets only. Never overwrite the padded macOS ICNS or iOS catalog.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readOpaqueIcon, roundedIcon } from "./icon-png.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "node_modules", "@tauri-apps", "cli", "tauri.js");
const icons = join(root, "src-tauri", "icons");
const square = readFileSync(join(icons, "ios/source.svg"), "utf8");
const temp = mkdtempSync(join(tmpdir(), "hg-launcher-"));

function rasterize(name, svg, sizes) {
  const input = join(temp, name + ".svg");
  const out = join(temp, name);
  writeFileSync(input, svg);
  execFileSync(process.execPath, [cli, "icon", input, "--output", out,
    ...sizes.flatMap(size => ["--png", String(size)])], { cwd: root });
  return size => readFileSync(join(out, size + "x" + size + ".png"));
}

// One PNG per Windows size; keep 32 first for older icon readers.
function ico(images) {
  const directory = Buffer.alloc(6 + images.length * 16);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(images.length, 4);
  let offset = directory.length;
  images.forEach((png, i) => {
    const size = png.readUInt32BE(16);
    const p = 6 + i * 16;
    directory[p] = directory[p + 1] = size === 256 ? 0 : size;
    directory.writeUInt16LE(1, p + 4);
    directory.writeUInt16LE(32, p + 6);
    directory.writeUInt32LE(png.length, p + 8);
    directory.writeUInt32LE(offset, p + 12);
    offset += png.length;
  });
  return Buffer.concat([directory, ...images]);
}

try {
  const win = [32, 16, 20, 24, 28, 40, 48, 56, 60, 64, 80, 96, 128, 256];
  const desktop = { "32x32": 32, "64x64": 64, "128x128": 128, "128x128@2x": 256, icon: 512 };
  const densities = { mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 };
  const sizes = new Set([...win, ...Object.values(desktop), ...Object.values(densities)]);
  const png = rasterize("square", square, [...sizes]);
  const rounded = size => roundedIcon(png(size), 17.455 / 64);
  for (const [name, size] of Object.entries(desktop)) {
    writeFileSync(join(icons, name + ".png"), rounded(size));
  }
  writeFileSync(join(icons, "icon.ico"), ico(win.map(rounded)));

  // Android 7 fallback only. The adaptive foreground has its own safe zone.
  for (const [density, size] of Object.entries(densities)) {
    const dir = join(icons, "android/mipmap-" + density);
    writeFileSync(join(dir, "ic_launcher.png"), png(size));
    writeFileSync(join(dir, "ic_launcher_round.png"), roundedIcon(png(size), 0.5));
  }

  // HarmonyOS applies its own launcher mask. Separate the solid base from the mark.
  const rect = square.match(/<rect\b[^>]*\/>/g);
  if (rect?.length !== 1 || !square.includes("<g ")) throw new Error("Unexpected icon layers");
  const background = rasterize("background", square.split("<g ")[0] + "</svg>", [512])(512);
  readOpaqueIcon(background);
  const foreground = rasterize("foreground", square.replace(rect[0], ""), [512])(512);
  mkdirSync(join(icons, "ohos"), { recursive: true });
  writeFileSync(join(icons, "ohos/app-background.png"), background);
  writeFileSync(join(icons, "ohos/app-foreground.png"), foreground);
  writeFileSync(join(icons, "ohos/app-starticon.png"), rounded(512));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
