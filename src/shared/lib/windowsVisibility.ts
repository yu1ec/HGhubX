import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { platform } from "../api/api";

let installed = false;

/**
 * Windows WebView2 不在最小化时调用 `ICoreWebView2Controller::SetIsVisible(false)` 以保留 DWM 缓存帧，
 * 避免还原时先闪宿主底色再跳回界面；但 WebView2 子窗口默认不会随顶层 `IsIconic` 触发 `visibilitychange`。
 * 本桥接监听宿主去重派发的 `hg:window-minimized`，并在监听就绪后补采一次 `isMinimized()` 对齐初值，
 * 与原生 `Document.prototype` 语义合并，维持播放器暂停、帧轮询、微光采样、Feed 重锚与本地刷盘等 `document.hidden` 契约。
 */
export function initWindowsVisibility(): void {
  if (installed || platform !== "windows") return;
  if (typeof window === "undefined" || typeof document === "undefined") return;
  if (!("__TAURI_INTERNALS__" in window)) return;
  if (document.documentElement.dataset.appEdition === "tv") return;

  const hiddenGet = Object.getOwnPropertyDescriptor(Document.prototype, "hidden")?.get;
  const stateGet = Object.getOwnPropertyDescriptor(Document.prototype, "visibilityState")?.get;
  if (!hiddenGet || !stateGet) return;

  const readNativeHidden = (): boolean => {
    try {
      return Boolean(hiddenGet.call(document));
    } catch {
      return false;
    }
  };
  const readNativeState = (): DocumentVisibilityState => {
    try {
      const value = stateGet.call(document);
      return value === "hidden" || value === "visible" ? value : (readNativeHidden() ? "hidden" : "visible");
    } catch {
      return readNativeHidden() ? "hidden" : "visible";
    }
  };

  let hostMinimized = false;
  let lastEffectiveHidden = readNativeHidden();
  let dispatchingSynthetic = false;
  let hostEventSeq = 0;

  try {
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => hostMinimized || readNativeHidden(),
    });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: (): DocumentVisibilityState => (hostMinimized ? "hidden" : readNativeState()),
    });
  } catch {
    return;
  }

  installed = true;

  document.addEventListener("visibilitychange", (event) => {
    if (dispatchingSynthetic) return;
    if (hostMinimized) {
      if (lastEffectiveHidden) {
        event.stopImmediatePropagation();
      } else {
        lastEffectiveHidden = true;
      }
      return;
    }
    lastEffectiveHidden = Boolean(document.hidden);
  }, true);

  const applyMinimized = (minimized: boolean) => {
    const nextHost = Boolean(minimized);
    if (nextHost === hostMinimized) return;
    hostMinimized = nextHost;
    const effective = hostMinimized || readNativeHidden();
    if (effective === lastEffectiveHidden) return;
    lastEffectiveHidden = effective;
    dispatchingSynthetic = true;
    try {
      document.dispatchEvent(new Event("visibilitychange"));
    } finally {
      dispatchingSynthetic = false;
    }
  };

  try {
    void listen<boolean>("hg:window-minimized", (event) => {
      hostEventSeq += 1;
      applyMinimized(Boolean(event.payload));
    }).then(() => {
      const seq = hostEventSeq;
      void getCurrentWindow().isMinimized().then((minimized) => {
        if (hostEventSeq !== seq) return;
        applyMinimized(Boolean(minimized));
      }).catch(() => {});
    }).catch(() => {});
  } catch { /* ignore */ }
}
