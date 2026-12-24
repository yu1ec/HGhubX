#!/usr/bin/env node
// Inject Android folder picker for download merge directory.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const javaRoot = join(root, "src-tauri", "gen", "android", "app", "src", "main", "java", "com");
const manifestPath = join(root, "src-tauri", "gen", "android", "app", "src", "main", "AndroidManifest.xml");
const filePathsPath = join(root, "src-tauri", "gen", "android", "app", "src", "main", "res", "xml", "file_paths.xml");
const helperSrc = join(root, "src-tauri", "android", "DownloadDirPicker.kt");

function findActivity() {
  for (const pkg of ["pghugx", "hghubx"]) {
    const path = join(javaRoot, pkg, "app", "MainActivity.kt");
    if (existsSync(path)) return { path, pkg };
  }
  return null;
}

const found = findActivity();
if (!found || !existsSync(manifestPath) || !existsSync(helperSrc)) {
  console.log("[download-dir] Android 跳过：gen/android 还没生成");
  process.exit(0);
}

const helperDest = join(dirname(found.path), "DownloadDirPicker.kt");
const helperBody = readFileSync(helperSrc, "utf8").replace(/^package .+$/m, `package com.${found.pkg}.app`);
if (!existsSync(helperDest) || readFileSync(helperDest, "utf8") !== helperBody) {
  writeFileSync(helperDest, helperBody);
}

let activity = readFileSync(found.path, "utf8");
if (!activity.includes("__HG_DOWNLOAD__")) {
  if (!activity.includes("import android.webkit.WebView")) {
    activity = activity.replace(/^(package .+\n)/, "$1\nimport android.webkit.WebView\n");
  }
  if (activity.includes("fun attachWebViewBridges")) {
    activity = activity.replace(
      'webView.addJavascriptInterface(AppBridge(), "__HG_ANDROID__")',
      'webView.addJavascriptInterface(AppBridge(), "__HG_ANDROID__")\n      webView.addJavascriptInterface(DownloadDirBridge(this), "__HG_DOWNLOAD__")',
    );
  } else if (activity.includes("override fun onWebViewCreate")) {
    activity = activity.replace(
      /override fun onWebViewCreate\(webView: WebView\) \{\n(\s*)super\.onWebViewCreate\(webView\)/,
      'override fun onWebViewCreate(webView: WebView) {\n$1super.onWebViewCreate(webView)\n$1webView.addJavascriptInterface(DownloadDirBridge(this), "__HG_DOWNLOAD__")',
    );
  } else {
    activity = activity.replace(
      /\n\}\s*$/,
      `
  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    webView.addJavascriptInterface(DownloadDirBridge(this), "__HG_DOWNLOAD__")
  }
}
`,
    );
  }
  writeFileSync(found.path, activity);
}

let manifest = readFileSync(manifestPath, "utf8");
let manifestChanged = false;
if (!manifest.includes("MANAGE_EXTERNAL_STORAGE")) {
  manifest = manifest.replace(
    '<uses-permission android:name="android.permission.INTERNET" />',
    `<uses-permission android:name="android.permission.INTERNET" />
    <uses-permission android:name="android.permission.MANAGE_EXTERNAL_STORAGE" />
    <uses-permission android:name="android.permission.WRITE_EXTERNAL_STORAGE" android:maxSdkVersion="29" />
    <uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE" android:maxSdkVersion="32" />`,
  );
  manifestChanged = true;
}
if (!manifest.includes("requestLegacyExternalStorage")) {
  manifest = manifest.replace(
    /<application\b/,
    '<application android:requestLegacyExternalStorage="true"',
  );
  manifestChanged = true;
}
if (!manifest.includes("DownloadDirPickerActivity")) {
  manifest = manifest.replace(
    /<\/application>/,
    `        <activity
            android:name=".DownloadDirPickerActivity"
            android:exported="false"
            android:theme="@android:style/Theme.Translucent.NoTitleBar" />
    </application>`,
  );
  manifestChanged = true;
}
if (manifestChanged) writeFileSync(manifestPath, manifest);

if (existsSync(filePathsPath)) {
  let paths = readFileSync(filePathsPath, "utf8");
  if (!paths.includes('name="hg_download_data"')) {
    paths = paths.replace(
      /<\/paths\s*>/,
      '    <root-path name="hg_download_data" path="data/" />\n</paths>',
    );
    writeFileSync(filePathsPath, paths);
  }
}

console.log("[download-dir] Android 合并目录选择桥接已写入");
