import { useEffect, useState, useSyncExternalStore } from "react";
import { tr } from "../../../shared/i18n";
import {
  getNativeEngineSnapshot,
  subscribeNativeEngine,
  type PlaybackStats,
} from "./engine";

type Props = {
  active: boolean;
  readStats: () => Promise<PlaybackStats | null>;
};

export function PlaybackStatsOverlay({ active, readStats }: Props) {
  const { statsOverlay } = useSyncExternalStore(
    subscribeNativeEngine,
    getNativeEngineSnapshot,
    getNativeEngineSnapshot,
  );
  const [stats, setStats] = useState<PlaybackStats | null>(null);

  useEffect(() => {
    if (!statsOverlay || !active) {
      setStats(null);
      return;
    }
    let live = true;
    let timer = 0;
    const poll = async () => {
      if (!live || document.hidden) return;
      try {
        const next = await readStats();
        if (live && next) setStats(next);
      } catch { /* nonfatal telemetry read */ }
      if (live && !document.hidden) {
        timer = window.setTimeout(poll, 1000);
      }
    };
    const onVisibility = () => {
      window.clearTimeout(timer);
      if (!document.hidden && live) void poll();
    };
    document.addEventListener("visibilitychange", onVisibility);
    void poll();
    return () => {
      live = false;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [statsOverlay, active, readStats]);

  if (!statsOverlay || !active || !stats) return null;

  const engineLabel = stats.engine === "mpv"
    ? "libmpv"
    : stats.engine === "media3"
      ? "Media3"
      : stats.engine === "avplayer"
        ? "AVPlayer"
        : tr("player.engineWeb");
  const hwLabel = stats.hardware === true
    ? tr("player.statsHw")
    : stats.hardware === false
      ? tr("player.statsSw")
      : tr("player.statsAuto");
  const decoderDetail = stats.decoder && stats.decoder !== "sw" ? `${hwLabel} · ${stats.decoder}` : hwLabel;
  const videoParts = [
    stats.videoCodec ? stats.videoCodec.toUpperCase() : "",
    stats.width > 0 && stats.height > 0 ? `${stats.width}×${stats.height}` : "",
    stats.fps > 0 ? `${stats.fps} fps` : "",
    stats.colorSpace ? stats.colorSpace.toUpperCase() : "",
  ].filter(Boolean);
  const audioPart = stats.audioCodec ? stats.audioCodec.toUpperCase() : "";

  return (
    <div
      aria-live="off"
      data-hg-playback-stats="1"
      className="pointer-events-none select-none absolute left-3 top-3 z-[25] max-w-[min(320px,calc(100%-24px))] rounded-lg bg-black/72 px-2.5 py-1.5 font-mono text-[11px] leading-[1.45] text-white/92 backdrop-blur-xs border border-white/12 tabular-nums"
    >
      <div className="truncate font-semibold">
        {engineLabel} · {decoderDetail}
      </div>
      {videoParts.length > 0 && (
        <div className="truncate text-white/80">
          {videoParts.join(" · ")}{audioPart ? ` / ${audioPart}` : ""}
        </div>
      )}
      <div className="truncate text-white/70">
        {tr("player.statsBufferAndDrops", stats.bufferedSecs.toFixed(1), stats.droppedFrames, stats.protocol.toUpperCase())}
      </div>
    </div>
  );
}
