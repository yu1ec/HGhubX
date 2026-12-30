import { useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import {
  getNativeEngineSnapshot,
  setDecoderMode,
  setPlaybackStatsEnabled,
  subscribeNativeEngine,
  type DecoderMode,
} from "../../features/playback/native/engine";
import type { TrackList } from "../../features/playback/native/tracks";
import type { VideoHandle } from "../../features/playback/VideoSurface";
import { fmtTime } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import { focusElement } from "../remote";
import { TvModal } from "../ui";

type Props = {
  video: RefObject<VideoHandle | null>;
  onSeek: (time: number) => void;
  onClose: () => void;
};

export default function TrackModal({ video, onSeek, onClose }: Props) {
  const [list, setList] = useState<TrackList | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const engineSnap = useSyncExternalStore(
    subscribeNativeEngine,
    getNativeEngineSnapshot,
    getNativeEngineSnapshot,
  );
  const body = useRef<HTMLDivElement>(null);
  const owner = useRef<HTMLVideoElement | null>(null);
  const generation = useRef(0);

  useLayoutEffect(() => {
    const token = ++generation.current;
    const handle = video.current;
    owner.current = handle?.el() ?? null;
    async function load() {
      try {
        const result = await handle?.tracks?.();
        if (generation.current !== token) return;
        if (owner.current !== video.current?.el()) throw new Error();
        setList(result ?? { audio: [], subtitles: [], chapters: [] });
      } catch {
        if (generation.current === token) setFailed(true);
      }
    }
    void load();
    return () => { generation.current++; };
  }, [video]);

  useLayoutEffect(() => {
    const root = body.current;
    if (!root || !list || root.contains(document.activeElement)) return;
    const first = root.querySelector<HTMLElement>("button[aria-pressed=true]") ?? root.querySelector("button");
    if (first) focusElement(first);
  }, [list]);

  async function select(kind: "audio" | "subtitle", id: number) {
    if (busy || !list) return;
    const token = generation.current;
    setBusy(true);
    setFailed(false);
    try {
      const handle = video.current;
      if (!handle?.selectTrack || handle.el() !== owner.current) throw new Error();
      await handle.selectTrack(kind, id);
      if (generation.current !== token) return;
      if (video.current?.el() !== owner.current) throw new Error();
      const field = kind === "audio" ? "audio" : "subtitles";
      setList({ ...list, [field]: list[field].map(track => ({ ...track, selected: track.id === id })) });
    } catch {
      if (generation.current === token) setFailed(true);
    } finally {
      if (generation.current === token) setBusy(false);
    }
  }

  async function switchDecoder(mode: DecoderMode) {
    setDecoderMode(mode);
    const handle = video.current;
    if (handle?.setDecoderMode && handle.el() === owner.current) {
      setBusy(true);
      try { await handle.setDecoderMode(mode); }
      catch { /* nonfatal runtime switch */ }
      finally { setBusy(false); }
    }
  }

  function group(kind: "audio" | "subtitle", tracks: TrackList["audio"]) {
    if (!tracks.length) return null;
    const heading = kind === "audio" ? tr("player.audioTracks") : tr("player.subtitles");
    return (
      <>
        <h3>{heading}</h3>
        <div data-tv-region={`tracks-${kind}`} role="group" aria-label={heading} className="tv-player-options-row">
          {kind === "subtitle" && (
            <button data-tv-focus="tracks:subtitle:off" aria-pressed={!tracks.some(t => t.selected)}
              aria-disabled={busy} onClick={() => void select(kind, -1)}>{tr("player.subtitleOff")}</button>
          )}
          {tracks.map((track, index) => (
            <button key={track.id} data-tv-focus={`tracks:${kind}:${track.id}`} aria-pressed={track.selected}
              aria-disabled={busy} onClick={() => void select(kind, track.id)}>
              {track.title.trim() || tr("player.trackNumber", index + 1)}
              {track.language && track.language !== track.title && <small> {track.language}</small>}
            </button>
          ))}
        </div>
      </>
    );
  }

  const entries = (list?.chapters ?? [])
    .filter(entry => Number.isFinite(entry.time) && entry.time >= 0);
  const showDecoderSwitch = engineSnap.capabilities.available || Boolean(video.current?.setDecoderMode);
  const decoderOptions: readonly { value: DecoderMode; label: string }[] = [
    { value: "auto", label: tr("player.decoderAuto") },
    { value: "hw-copy", label: tr("player.decoderHwCopy") },
    { value: "sw", label: tr("player.decoderSw") },
  ];
  return (
    <TvModal id="player-tracks" title={tr("player.tracks")} onClose={onClose}>
      <div ref={body} aria-busy={busy}>
        {showDecoderSwitch && (
          <>
            <h3>{tr("player.decoderMode")}</h3>
            <div data-tv-region="tracks-decoder" role="group" aria-label={tr("player.decoderMode")} className="tv-player-options-row">
              {decoderOptions.map((opt) => (
                <button
                  key={opt.value}
                  data-tv-focus={`tracks:decoder:${opt.value}`}
                  aria-pressed={engineSnap.decoderMode === opt.value}
                  aria-disabled={busy}
                  onClick={() => void switchDecoder(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </>
        )}
        <h3>{tr("player.playbackStats")}</h3>
        <div data-tv-region="tracks-stats" role="group" aria-label={tr("player.playbackStats")} className="tv-player-options-row">
          <button
            data-tv-focus="tracks:stats:toggle"
            aria-pressed={engineSnap.statsOverlay}
            onClick={() => setPlaybackStatsEnabled(!engineSnap.statsOverlay)}
          >
            {engineSnap.statsOverlay ? tr("common.on") : tr("common.off")}
          </button>
        </div>
        {failed && <p role="alert">{tr("player.trackFailed")}</p>}
        {!failed && (!list || busy) && <p role="status">{tr("common.loadingPending")}</p>}
        {list && !list.audio.length && !list.subtitles.length && !entries.length && <p>{tr("category.noContent")}</p>}
        {list && group("audio", list.audio)}
        {list && group("subtitle", list.subtitles)}
        {entries.length > 0 && (
          <>
            <h3>{tr("player.chapters")}</h3>
            <div data-tv-region="tracks-chapters" className="tv-player-options-row">
              {entries.map(({ title, time }, index) => (
                <button key={index} data-tv-focus={`tracks:chapter:${index}`} onClick={() => onSeek(time)}>
                  {fmtTime(time)} {title.trim() || tr("player.chapterNumber", index + 1)}
                </button>
              ))}
            </div>
          </>
        )}
      </div>
    </TvModal>
  );
}
