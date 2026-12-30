/**
 * Runtime HEVC (H.265) decode capability probe.
 *
 * Sources may offer a distinct HEVC stream next to the AVC one. `preferHevc` defaults to true, so an
 * environment without HEVC decoding would silently pick the HEVC stream: MP4 containers stay parseable and
 * the audio track keeps playing while the video track never decodes, which surfaces as "sound but frozen
 * picture" without ever raising `video.error`. Probing first lets the quality plan avoid that stream
 * outright instead of waiting for an error that never arrives.
 */

import { nativeProvidesHevc } from "./native/engine";

/** `hvc1`/`hev1` profile strings covering Main and Main10 up to 4K. */
const HEVC_PROBES = [
  'video/mp4; codecs="hvc1.1.6.L93.B0"',
  'video/mp4; codecs="hvc1.1.6.L120.B0"',
  'video/mp4; codecs="hev1.1.6.L93.B0"',
  'video/mp4; codecs="hvc1.2.4.L120.B0"',
] as const;

let cached: boolean | undefined;

/**
 * Returns whether this environment can decode HEVC. Probes `canPlayType` on a detached `<video>` and, when
 * available, `MediaSource.isTypeSupported` for the same codec strings. The result is cached because the
 * answer cannot change within a session and the probe is cheap but not free.
 *
 * Unknown (no probe surface at all) is reported as unsupported: falling back to the AVC stream is always
 * playable, whereas assuming HEVC support risks a silent black screen.
 */
export function canDecodeHevc(): boolean {
  if (nativeProvidesHevc()) return true;
  if (cached !== undefined) return cached;
  cached = probeHevc();
  return cached;
}

/** Test seam: forget the cached answer so a different environment can be probed. */
export function resetHevcCapabilityCache(): void {
  cached = undefined;
}

function probeHevc(): boolean {
  if (typeof document === "undefined") return false;
  try {
    const video = document.createElement("video");
    const canPlay = typeof video.canPlayType === "function" ? video.canPlayType.bind(video) : null;
    if (canPlay && HEVC_PROBES.some((probe) => canPlay(probe) === "probably")) return true;
  } catch {
    // Probe surfaces can throw under restricted WebViews; treat as unsupported.
  }
  try {
    const scope = globalThis as { MediaSource?: { isTypeSupported?: (mime: string) => boolean } };
    const isTypeSupported = scope.MediaSource?.isTypeSupported;
    if (typeof isTypeSupported === "function" && HEVC_PROBES.some((probe) => isTypeSupported(probe))) return true;
  } catch {
    // Same as above.
  }
  return false;
}
