#!/usr/bin/env node
/**
 * Patches generated src-tauri/gen/apple/project.yml to link the pinned
 * strictly LGPLv2.1+ MPVKit Swift Package (`product: MPVKit`, never `MPVKit-GPL`),
 * embeds an LGPL notice file into the iOS bundle, and regenerates the .xcodeproj
 * via xcodegen.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appleDir = path.join(root, "src-tauri", "gen", "apple");
const projectYmlPath = path.join(appleDir, "project.yml");

const MPVKIT_URL = "https://github.com/mpvkit/MPVKit";
const MPVKIT_VERSION = "1.1.1";

function fail(msg) {
  console.error(`[patch-ios-mpvkit] ${msg}`);
  process.exit(1);
}

if (!fs.existsSync(projectYmlPath)) {
  fail(`Missing ${projectYmlPath}; run 'pnpm tauri ios init --ci' first`);
}

let yml = fs.readFileSync(projectYmlPath, "utf8");

// Ensure we never accidentally link the GPL variant.
if (yml.includes("MPVKit-GPL")) {
  fail("Forbidden MPVKit-GPL reference detected in project.yml");
}

// 1. Add top-level SPM package declaration (idempotent).
if (!/^packages:/m.test(yml)) {
  const pkgBlock = [
    "packages:",
    "  MPVKit:",
    `    url: ${MPVKIT_URL}`,
    `    exactVersion: ${MPVKIT_VERSION}`,
    "",
  ].join("\n");
  if (!/^targets:/m.test(yml)) {
    fail("project.yml missing top-level targets: section");
  }
  yml = yml.replace(/^targets:/m, `${pkgBlock}targets:`);
} else if (!yml.includes("MPVKit:")) {
  yml = yml.replace(
    /^packages:\s*\n/m,
    `packages:\n  MPVKit:\n    url: ${MPVKIT_URL}\n    exactVersion: ${MPVKIT_VERSION}\n`,
  );
}

// 2. Attach strictly LGPL product `MPVKit` to the iOS app target dependencies.
const depSnippet = "      - package: MPVKit\n        product: MPVKit\n";
if (!yml.includes("package: MPVKit")) {
  const depAnchor = /(^[ \t]+dependencies:\s*\n)/m;
  if (!depAnchor.test(yml)) {
    fail("project.yml missing target dependencies: section");
  }
  yml = yml.replace(depAnchor, `$1${depSnippet}`);
}

// 3. Stage LGPL notice inside the app target's resource directory so it ships inside the IPA.
const iosTargetDirs = fs
  .readdirSync(appleDir, { withFileTypes: true })
  .filter((d) => d.isDirectory() && d.name.endsWith("_iOS"))
  .map((d) => path.join(appleDir, d.name));
if (iosTargetDirs.length === 0) {
  fail(`No *_iOS directory found under ${appleDir}`);
}
const noticeText = `License notice for bundled iOS MPVKit (LGPLv2.1+)
==================================================

This iOS build links the non-GPL Swift Package product \`MPVKit\`
version ${MPVKIT_VERSION} from ${MPVKIT_URL}.

All components (Libmpv built with -Dgpl=false, FFmpeg built without
--enable-gpl, MoltenVK, Libplacebo, Libass, Libdav1d, and supporting
libraries) are distributed under LGPLv2.1+, LGPLv3, Apache-2.0, BSD,
MIT, ISC, or MPL-1.1 licenses without GPLv2/v3 copyleft components.

LGPL-2.1 license text: https://www.gnu.org/licenses/old-licenses/lgpl-2.1.txt
`;
for (const dir of iosTargetDirs) {
  fs.writeFileSync(path.join(dir, "LIBMPV-LGPL-NOTICE.txt"), noticeText);
}

fs.writeFileSync(projectYmlPath, yml);
console.log(`[patch-ios-mpvkit] Patched ${projectYmlPath} with LGPL MPVKit ${MPVKIT_VERSION}`);

// 4. Preserve existing Info.plist files (which carry Info.ios.plist + setup-ios-project patches)
// across xcodegen regeneration, then regenerate .xcodeproj from updated project.yml.
const savedPlists = [];
for (const dir of iosTargetDirs) {
  const plistPath = path.join(dir, "Info.plist");
  if (fs.existsSync(plistPath)) {
    savedPlists.push([plistPath, fs.readFileSync(plistPath)]);
  }
}

const xcodegenBin =
  ["xcodegen", "/opt/homebrew/bin/xcodegen", "/usr/local/bin/xcodegen"].find((bin) => {
    if (bin.startsWith("/")) return fs.existsSync(bin);
    const probe = spawnSync("which", [bin], { stdio: "ignore" });
    return probe.status === 0;
  }) ?? "xcodegen";

const xcodegen = spawnSync(xcodegenBin, ["generate", "--spec", projectYmlPath], {
  cwd: appleDir,
  stdio: "inherit",
});
if (xcodegen.status !== 0) {
  fail(`xcodegen generate failed with exit ${xcodegen.status ?? "unknown"}`);
}
for (const [plistPath, contents] of savedPlists) {
  fs.writeFileSync(plistPath, contents);
}
console.log("[patch-ios-mpvkit] Regenerated Xcode project with MPVKit SPM dependency (Info.plist preserved)");
