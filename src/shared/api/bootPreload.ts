import { invoke } from "@tauri-apps/api/core";

let preloadedSourceState: Promise<unknown> | null = null;
let preloadedBoot: Promise<unknown> | null = null;

/**
 * Starts initial `source_state` and `app_boot` IPCs in parallel with lazy-loading
 * `AcceptedApp` so the Rust backend resolves them while the WebView downloads, parses,
 * and mounts the main shell. Safe no-op outside the Tauri runtime.
 */
export function preloadBootIpcs(): void {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
  if (!preloadedSourceState) {
    const p = invoke("source_state");
    p.catch(() => {});
    preloadedSourceState = p;
  }
  if (!preloadedBoot) {
    const p = invoke("app_boot");
    p.catch(() => {});
    preloadedBoot = p;
  }
}

export function takePreloadedSourceState<T>(): Promise<T> | null {
  const p = preloadedSourceState;
  preloadedSourceState = null;
  return p as Promise<T> | null;
}

export function takePreloadedBoot<T>(): Promise<T> | null {
  const p = preloadedBoot;
  preloadedBoot = null;
  return p as Promise<T> | null;
}
