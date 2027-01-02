import { invoke } from "@tauri-apps/api/core";
import { isAndroid, isHarmony, isIos, LOCAL, platform, playlist } from "../../../shared/api/api";
import { STORAGE_KEYS } from "../../../shared/storage/storage";
import { isDirectMediaUrl, isFlvMediaUrl } from "../mediaTransport";

export const nativePlatform = isAndroid || isIos || isHarmony || ["windows", "macos", "linux"].includes(platform);

export type Preference = "auto" | "native" | "web";
export type DecoderMode = "auto" | "hw-copy" | "sw";
export type NativeBackend = "mpv" | "media3" | "avplayer" | "none";
export type NativeProtocol = "direct" | "hls" | "flv";

export type NativeCapabilities = {
  available: boolean;
  backend: NativeBackend;
  protocols: readonly NativeProtocol[];
  hevc: boolean;
  decoderModes: readonly DecoderMode[];
};

export type PlaybackStats = {
  engine: "mpv" | "media3" | "avplayer" | "web";
  decoderMode: DecoderMode;
  hardware: boolean | null;
  decoder: string;
  videoCodec: string;
  audioCodec: string;
  width: number;
  height: number;
  fps: number;
  droppedFrames: number;
  bufferedSecs: number;
  colorSpace: string;
  protocol: NativeProtocol;
};

export type NativeEngineSnapshot = {
  preference: Preference;
  decoderMode: DecoderMode;
  statsOverlay: boolean;
  capabilities: NativeCapabilities;
  probed: boolean;
};

const EMPTY_CAPS: NativeCapabilities = {
  available: false,
  backend: "none",
  protocols: [],
  hevc: false,
  decoderModes: [],
};

let caps: NativeCapabilities = EMPTY_CAPS;
let probed = false;
let pendingProbe: Promise<NativeCapabilities> | null = null;
let iosNativeUnderlayCount = 0;
let nativeUnderlayCount = 0;
const listeners = new Set<() => void>();
let snapshotCache: NativeEngineSnapshot | null = null;

export function isIosNativeUnderlayActive(): boolean {
  return isIos && iosNativeUnderlayCount > 0;
}

export function setIosNativeUnderlayActive(active: boolean): void {
  if (!isIos) return;
  iosNativeUnderlayCount = Math.max(0, iosNativeUnderlayCount + (active ? 1 : -1));
}

export function isNativeUnderlayActive(): boolean {
  return nativeUnderlayCount > 0;
}

export function setNativeUnderlayActive(active: boolean): void {
  nativeUnderlayCount = Math.max(0, nativeUnderlayCount + (active ? 1 : -1));
}

function notify() {
  snapshotCache = null;
  listeners.forEach((fn) => {
    try { fn(); } catch { /* ignore listener failure */ }
  });
}

export function subscribeNativeEngine(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function preference(): Preference {
  try {
    const mode = localStorage.getItem(STORAGE_KEYS.directPlayer);
    if (mode === "web" || mode === "native") return mode;
  } catch { /* private context */ }
  return "auto";
}

export function setPreference(next: Preference): void {
  try {
    localStorage.setItem(STORAGE_KEYS.directPlayer, next);
  } catch { /* ignore storage errors */ }
  notify();
}

export function decoderMode(): DecoderMode {
  try {
    const mode = localStorage.getItem(STORAGE_KEYS.decoderMode);
    if (mode === "hw-copy" || mode === "sw") return mode;
  } catch { /* private context */ }
  return "auto";
}

export function setDecoderMode(next: DecoderMode): void {
  try {
    localStorage.setItem(STORAGE_KEYS.decoderMode, next);
  } catch { /* ignore storage errors */ }
  notify();
}

export function playbackStatsEnabled(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEYS.playbackStats) === "1";
  } catch {
    return false;
  }
}

export function setPlaybackStatsEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEYS.playbackStats, enabled ? "1" : "0");
  } catch { /* ignore storage errors */ }
  notify();
}

function parseCapabilities(raw: unknown): NativeCapabilities {
  if (!raw || typeof raw !== "object") return EMPTY_CAPS;
  const obj = raw as Record<string, unknown>;
  const backend = obj.backend === "mpv" || obj.backend === "media3" || obj.backend === "avplayer"
    ? obj.backend
    : "none";
  const available = obj.available === true && backend !== "none";
  if (!available) return EMPTY_CAPS;
  const protocols = Array.isArray(obj.protocols)
    ? obj.protocols.filter((p): p is NativeProtocol => p === "direct" || p === "hls" || p === "flv")
    : [];
  const decoderModes = Array.isArray(obj.decoderModes)
    ? obj.decoderModes.filter((m): m is DecoderMode => m === "auto" || m === "hw-copy" || m === "sw")
    : [];
  return {
    available: protocols.length > 0,
    backend,
    protocols,
    hevc: obj.hevc === true,
    decoderModes: decoderModes.length ? decoderModes : (backend === "avplayer" ? ["auto"] : ["auto", "hw-copy", "sw"]),
  };
}

export function probeNativeCapabilities(): Promise<NativeCapabilities> {
  if (!nativePlatform || typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) {
    probed = true;
    return Promise.resolve(EMPTY_CAPS);
  }
  if (probed) return Promise.resolve(caps);
  if (!pendingProbe) {
    pendingProbe = invoke<unknown>("native_player_capabilities")
      .then((res) => parseCapabilities(res))
      .catch(() => EMPTY_CAPS)
      .then((parsed) => {
        caps = parsed;
        probed = true;
        pendingProbe = null;
        notify();
        return parsed;
      });
  }
  return pendingProbe;
}

export function getNativeCapabilities(): NativeCapabilities {
  if (!probed && nativePlatform && typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    void probeNativeCapabilities();
  }
  return caps;
}

export function getNativeEngineSnapshot(): NativeEngineSnapshot {
  const currentCaps = getNativeCapabilities();
  const currentPref = preference();
  const currentDec = decoderMode();
  const currentStats = playbackStatsEnabled();
  if (
    snapshotCache &&
    snapshotCache.preference === currentPref &&
    snapshotCache.decoderMode === currentDec &&
    snapshotCache.statsOverlay === currentStats &&
    snapshotCache.capabilities === currentCaps &&
    snapshotCache.probed === probed
  ) {
    return snapshotCache;
  }
  snapshotCache = {
    preference: currentPref,
    decoderMode: currentDec,
    statsOverlay: currentStats,
    capabilities: currentCaps,
    probed,
  };
  return snapshotCache;
}

/** True when the unified native backend is ready and allowed to decode HEVC directly. */
export function nativeProvidesHevc(): boolean {
  return caps.available && caps.hevc && preference() !== "web";
}

export type ResolvedNativeRoute = { route: string; protocol: NativeProtocol };

/** Resolve any playback URL (direct MP4/MKV/WebM/TS, HLS m3u8, or HTTP-FLV) to its local native route. */
export function nativeRoute(src: string, direct = false, flv = false): ResolvedNativeRoute | null {
  if (!nativePlatform || !src || typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) {
    return null;
  }
  try {
    const parsed = new URL(src);
    if (parsed.href.startsWith(`${LOCAL}/`)) {
      if (parsed.pathname === "/seg" && parsed.search.startsWith("?u=")) {
        return { route: `${parsed.pathname}${parsed.search}`, protocol: "direct" };
      }
      if (parsed.pathname === "/hls" && parsed.search.startsWith("?u=")) {
        return { route: `${parsed.pathname}${parsed.search}`, protocol: "hls" };
      }
      if (parsed.pathname === "/flv" && parsed.search.startsWith("?u=")) {
        return { route: `${parsed.pathname}${parsed.search}`, protocol: "flv" };
      }
      return null;
    }
  } catch { /* non-absolute URL handled below */ }
  if (isFlvMediaUrl(src, flv)) {
    return { route: `/flv?u=${encodeURIComponent(src)}`, protocol: "flv" };
  }
  if (isDirectMediaUrl(src, direct)) {
    return { route: `/seg?u=${encodeURIComponent(src)}`, protocol: "direct" };
  }
  const hlsUrl = playlist(src);
  if (hlsUrl.startsWith(`${LOCAL}/hls?`)) {
    return { route: hlsUrl.slice(LOCAL.length), protocol: "hls" };
  }
  return null;
}

/** Backwards-compatible helper returning only the route string for direct media. */
export function directRoute(src: string, direct = false, flv = false): string {
  const resolved = nativeRoute(src, direct, flv);
  return resolved?.protocol === "direct" ? resolved.route : "";
}

const AVPLAYER_UNSUPPORTED_EXT_RE = /\.(?:mkv|webm|ogv|avi|flv)$/i;
const AVPLAYER_UNSUPPORTED_MIME_RE = /(?:^|[^a-z])video[_/](?:x-matroska|webm|ogg|x-msvideo|x-flv)(?:$|[^a-z])/i;

/** Containers AVFoundation cannot demux directly (MKV/WebM/OGV/AVI/FLV require WebView or libmpv). */
export function isAvPlayerUnsupportedSource(src: string): boolean {
  if (!src) return false;
  try {
    const parsed = new URL(src);
    const wrapped = parsed.href.startsWith(`${LOCAL}/`) ? parsed.searchParams.get("u") : null;
    const target = wrapped ? new URL(wrapped) : parsed;
    if (AVPLAYER_UNSUPPORTED_EXT_RE.test(target.pathname)) return true;
    const mimeHint = target.searchParams.get("mime_type") || target.searchParams.get("mime") || target.searchParams.get("content_type");
    if (mimeHint && AVPLAYER_UNSUPPORTED_MIME_RE.test(mimeHint)) return true;
    return false;
  } catch {
    return AVPLAYER_UNSUPPORTED_EXT_RE.test(src);
  }
}

/** Decide whether playback should start in the unified native engine rather than WebView. */
export function shouldStartNative(
  pref: Preference,
  capabilities: NativeCapabilities,
  protocol: NativeProtocol,
  hasWebOnlyEffects: boolean,
  src = "",
): boolean {
  if (pref === "web") return false;
  if (capabilities.backend === "avplayer" && isAvPlayerUnsupportedSource(src)) return false;
  if (!capabilities.available || !capabilities.protocols.includes(protocol)) return false;
  if (pref === "native") return true;
  // On Android/iOS/HarmonyOS, native underlay renders beneath the WebView so DOM pixel-readback effects
  // (PictureEnhancement / AmbientGlow) require WebView unless the user forces native.
  if ((isAndroid || isIos || isHarmony) && hasWebOnlyEffects) return false;
  return true;
}

// A timeupdate/playing event proves the media clock is running, not that
// the decoder delivered pictures. Never count seeks, background or stalls.
export function watchFrames(video: HTMLVideoElement, failed: () => void) {
  let start = 0, last = -1, travel = 0, frames = -1;
  let stopped = false;
  const reset = () => { start = 0; last = -1; travel = 0; frames = -1; };
  const sample = () => {
    if (stopped || document.hidden || video.paused || video.seeking || video.ended ||
        video.readyState < 2 || video.error || !video.isConnected) { reset(); return; }
    const time = video.currentTime;
    const delta = time - last;
    let total = -1;
    try {
      total = video.getVideoPlaybackQuality?.().totalVideoFrames ??
        (video as HTMLVideoElement & { webkitDecodedFrameCount?: number }).webkitDecodedFrameCount ?? -1;
    } catch { /* unsupported by older WebViews */ }
    const hasSize = video.videoWidth > 0 && video.videoHeight > 0;
    // Unknown counters and a non-zero size are not evidence of decoder failure.
    if (hasSize && total <= 0 || total > frames || last < 0 || delta < 0 || delta > Math.max(1, video.playbackRate * 1.4)) {
      reset();
    } else if (delta > 0) {
      start ||= performance.now();
      travel += delta;
      if (travel >= 2.5 && performance.now() - start >= (hasSize ? 6000 : 3200)) {
        stopped = true;
        failed();
      }
    }
    last = time;
    frames = total;
  };
  const events = ["pause", "seeking", "waiting", "emptied", "ratechange"];
  events.forEach(key => video.addEventListener(key, reset));
  video.addEventListener("timeupdate", sample);
  document.addEventListener("visibilitychange", reset);
  return () => {
    stopped = true;
    events.forEach(key => video.removeEventListener(key, reset));
    video.removeEventListener("timeupdate", sample);
    document.removeEventListener("visibilitychange", reset);
  };
}
