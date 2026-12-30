import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { isAndroid, isHarmony, isIos } from "../api/api";
import {
  BOLD_TEXT_PREFERENCES,
  normalizeBoldTextPreference,
  readBoldTextPreference,
  STORAGE_KEYS,
  writeBoldTextPreference,
  type BoldTextPreference,
} from "../storage/storage";

export { BOLD_TEXT_PREFERENCES, type BoldTextPreference };

export type BoldTextSnapshot = {
  preference: BoldTextPreference;
  resolved: boolean;
  systemBold: boolean | null;
};

type AndroidBoldBridge = {
  getFontWeightAdjustment?: () => number;
};

type BoldWindow = Window & {
  __HG_ANDROID__?: AndroidBoldBridge;
  __HG_SYSTEM_BOLD_TEXT__?: boolean | null;
};

function hasTauriInternals(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function readInjectedSystemBold(): boolean | null {
  if (typeof window === "undefined") return null;
  const win = window as BoldWindow;
  if (isAndroid) {
    try {
      const fn = win.__HG_ANDROID__?.getFontWeightAdjustment;
      if (typeof fn === "function") {
        const adj = fn.call(win.__HG_ANDROID__);
        if (typeof adj === "number" && Number.isFinite(adj) && adj >= 0) {
          return adj > 0;
        }
        return null;
      }
    } catch { /* ignore */ }
  }
  if (typeof win.__HG_SYSTEM_BOLD_TEXT__ === "boolean") {
    return win.__HG_SYSTEM_BOLD_TEXT__;
  }
  return null;
}

function resolveBoldText(preference: BoldTextPreference, systemBold: boolean | null): boolean {
  if (preference === "on") return true;
  if (preference === "off") return false;
  return systemBold === true;
}

function applyBoldTextDom(enabled: boolean): void {
  if (typeof document === "undefined") return;
  document.documentElement.classList.toggle("font-bold", enabled);
}

let preference: BoldTextPreference = readBoldTextPreference();
let systemBold: boolean | null = readInjectedSystemBold();
let snapshot: BoldTextSnapshot = {
  preference,
  resolved: resolveBoldText(preference, systemBold),
  systemBold,
};
let initialized = false;
const listeners = new Set<() => void>();

function syncSnapshot(notify: boolean): boolean {
  const resolved = resolveBoldText(preference, systemBold);
  applyBoldTextDom(resolved);
  if (
    snapshot.preference === preference &&
    snapshot.resolved === resolved &&
    snapshot.systemBold === systemBold
  ) {
    return false;
  }
  snapshot = { preference, resolved, systemBold };
  if (notify) {
    listeners.forEach((fn) => fn());
  }
  return true;
}

function acceptNativeSystemBold(next: boolean | null): boolean {
  if (systemBold === next) {
    applyBoldTextDom(resolveBoldText(preference, systemBold));
    return false;
  }
  systemBold = next;
  return syncSnapshot(true);
}

export function refreshNativeSystemBoldText(): Promise<boolean> {
  if (isAndroid) {
    return Promise.resolve(acceptNativeSystemBold(readInjectedSystemBold()));
  }
  if ((isIos || isHarmony) && hasTauriInternals()) {
    try {
      return invoke<boolean | null>("system_bold_text")
        .then((value) => acceptNativeSystemBold(typeof value === "boolean" ? value : null))
        .catch(() => false);
    } catch {
      return Promise.resolve(false);
    }
  }
  return Promise.resolve(false);
}

/**
 * 在标准版与 TV 版入口同步初始化字体加粗类名并订阅原生系统粗体变化：
 * - iOS：`UIAccessibilityIsBoldTextEnabled` + `hg:system-bold-text` Tauri 事件；
 * - Android 12+：`__HG_ANDROID__.getFontWeightAdjustment()` + `hg:system-bold-text` DOM 事件；
 * - HarmonyOS：`WindowBridgePlugin` `fontWeightScale` + `hg:system-bold-text` Tauri 事件；
 * - 桌面端与 Android 11 及以下：保持 `systemBold = null`（自动档按常规字重渲染，支持手动开启/关闭）。
 */
export function initBoldText(): void {
  const nextPref = readBoldTextPreference();
  if (nextPref !== preference) {
    preference = nextPref;
  }
  const injected = readInjectedSystemBold();
  if (injected !== null && systemBold === null) {
    systemBold = injected;
  }
  syncSnapshot(false);

  if (initialized || typeof window === "undefined") return;
  initialized = true;

  window.addEventListener("hg:system-bold-text", (event) => {
    const detail = (event as CustomEvent<unknown>).detail;
    if (typeof detail === "boolean" || detail === null) {
      acceptNativeSystemBold(detail);
    }
  });

  if ((isIos || isHarmony) && hasTauriInternals()) {
    void refreshNativeSystemBoldText();
    try {
      void listen<boolean>("hg:system-bold-text", (event) => {
        acceptNativeSystemBold(typeof event.payload === "boolean" ? event.payload : null);
      }).catch(() => {});
    } catch { /* ignore */ }
  }

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) return;
      void refreshNativeSystemBoldText();
    });
  }

  window.addEventListener("storage", (event) => {
    if (event.key !== null && event.key !== STORAGE_KEYS.boldText) return;
    preference = readBoldTextPreference();
    syncSnapshot(true);
  });
}

export function setBoldTextPreference(next: BoldTextPreference): void {
  const normalized = normalizeBoldTextPreference(next);
  preference = normalized;
  writeBoldTextPreference(normalized);
  syncSnapshot(true);
}

export function getBoldTextSnapshot(): BoldTextSnapshot {
  return snapshot;
}

function subscribeBoldText(listener: () => void): () => void {
  initBoldText();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useBoldText(): BoldTextSnapshot & {
  setPreference: (next: BoldTextPreference) => void;
} {
  const state = useSyncExternalStore(subscribeBoldText, getBoldTextSnapshot, getBoldTextSnapshot);
  return {
    ...state,
    setPreference: setBoldTextPreference,
  };
}
