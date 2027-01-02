import { useSyncExternalStore } from "react";
import { normalizePlaybackRate, PLAYBACK_RATES } from "../shared/lib/playbackRates";

export const TV_PLAYBACK_RATES = PLAYBACK_RATES;

type PlaybackPreferences = {
  rate: number;
  quality: "main" | "hevc";
  pictureEnhancement: boolean;
  autoplayNext: boolean;
  skipIntroSecs: number;
  skipOutroSecs: number;
  hlsAdFilter: boolean;
  oledGuard: boolean;
  updatedAt?: number;
};
const KEY = "hghubx_tv_playback_v1";
const LEGACY_KEY = "hghubx-tv-playback-v1";
const normalizeRate = normalizePlaybackRate;
function clampSkipSecs(raw: unknown): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.min(600, Math.round(n)) : 0;
}
function normalizeUpdatedAt(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : undefined;
}
function read(): PlaybackPreferences {
  try {
    let raw = localStorage.getItem(KEY);
    if (raw === null) {
      const legacy = localStorage.getItem(LEGACY_KEY);
      if (legacy !== null) {
        raw = legacy;
        try {
          localStorage.setItem(KEY, legacy);
          if (localStorage.getItem(KEY) === legacy) localStorage.removeItem(LEGACY_KEY);
        } catch { /* retain legacy on write failure */ }
      }
    } else {
      try { localStorage.removeItem(LEGACY_KEY); } catch { /* ignore */ }
    }
    const value = JSON.parse(raw || "{}");
    const updatedAt = normalizeUpdatedAt(value.updatedAt);
    return {
      rate: normalizeRate(value.rate, 1),
      quality: value.quality === "main" ? "main" : "hevc",
      pictureEnhancement: value.pictureEnhancement === true,
      autoplayNext: value.autoplayNext !== false,
      skipIntroSecs: clampSkipSecs(value.skipIntroSecs),
      skipOutroSecs: clampSkipSecs(value.skipOutroSecs),
      hlsAdFilter: value.hlsAdFilter === true,
      oledGuard: value.oledGuard === true,
      ...(updatedAt ? { updatedAt } : {}),
    };
  }
  catch { return { rate: 1, quality: "hevc", pictureEnhancement: false, autoplayNext: true, skipIntroSecs: 0, skipOutroSecs: 0, hlsAdFilter: false, oledGuard: false }; }
}
let state = read();
const listeners = new Set<() => void>();
export function getPlaybackPreferencesUpdatedAt(): number {
  if (state.updatedAt && state.updatedAt > 0) return state.updatedAt;
  const hasNonDefault =
    state.quality === "main" ||
    !state.autoplayNext ||
    state.skipIntroSecs > 0 ||
    state.skipOutroSecs > 0 ||
    state.hlsAdFilter;
  return hasNonDefault ? 1 : 0;
}
export function setPlaybackPreferences(value: Partial<PlaybackPreferences>) {
  const next = { ...state, ...value };
  next.rate = normalizeRate(next.rate, state.rate);
  next.skipIntroSecs = clampSkipSecs(next.skipIntroSecs);
  next.skipOutroSecs = clampSkipSecs(next.skipOutroSecs);
  const explicitTs = normalizeUpdatedAt(value.updatedAt);
  if (explicitTs) {
    next.updatedAt = Math.max(explicitTs, state.updatedAt ?? 0);
  } else {
    const syncedChanged =
      next.quality !== state.quality ||
      next.autoplayNext !== state.autoplayNext ||
      next.skipIntroSecs !== state.skipIntroSecs ||
      next.skipOutroSecs !== state.skipOutroSecs ||
      next.hlsAdFilter !== state.hlsAdFilter;
    if (syncedChanged) {
      next.updatedAt = Math.max(Date.now(), (state.updatedAt ?? 0) + 1);
    }
  }
  state = next;
  try { localStorage.setItem(KEY, JSON.stringify(state)); } finally { listeners.forEach(fn => fn()); }
}
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
export const usePlaybackPreferences = () => useSyncExternalStore(subscribe, () => state);
