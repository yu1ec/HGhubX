import { useEffect, useState, useSyncExternalStore, type RefObject } from "react";
import { fmtTime } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import { IChevR, ILayers } from "../../shared/ui/icons";
import { Button } from "../../shared/ui/ios/controls";
import { Modal } from "../../shared/ui/ios/overlays";
import { DialogHeader } from "../../shared/ui/ui";
import type { VideoHandle } from "./VideoSurface";
import {
  getNativeEngineSnapshot,
  setDecoderMode,
  setPlaybackStatsEnabled,
  subscribeNativeEngine,
  type DecoderMode,
} from "./native/engine";
import type { TrackKind, TrackList } from "./native/tracks";

type Props = { video: RefObject<VideoHandle | null>; row?: boolean };

export function TrackMenu({ video, row }: Props) {
  const [owner, setOwner] = useState<VideoHandle | null>(null);
  const [list, setList] = useState<TrackList>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const engineSnap = useSyncExternalStore(
    subscribeNativeEngine,
    getNativeEngineSnapshot,
    getNativeEngineSnapshot,
  );
  useEffect(() => {
    if (!owner) return;
    let live = true;
    const load = async () => {
      try {
        const result = await owner.tracks?.();
        if (live && owner === video.current) setList(result);
      } catch { if (live) setFailed(true); }
    };
    void load();
    return () => { live = false; };
  }, [owner, video]);

  const close = () => setOwner(null);
  async function select(kind: TrackKind, id: number) {
    if (!owner?.selectTrack || busy || owner !== video.current) return;
    setBusy(true);
    setFailed(false);
    try {
      await owner.selectTrack(kind, id);
      if (owner !== video.current) return;
      setList(prev => {
        if (!prev) return prev;
        const key = kind === "audio" ? "audio" : "subtitles";
        return { ...prev, [key]: prev[key].map(t => ({ ...t, selected: t.id === id })) };
      });
    } catch { setFailed(true); }
    finally { setBusy(false); }
  }
  async function switchDecoder(mode: DecoderMode) {
    setDecoderMode(mode);
    if (owner && owner === video.current && owner.setDecoderMode) {
      setBusy(true);
      try { await owner.setDecoderMode(mode); }
      catch { /* nonfatal runtime switch */ }
      finally { setBusy(false); }
    }
  }
  const choices = (kind: TrackKind, items: TrackList["audio"]) => {
    if (!items.length) return null;
    const subtitle = kind === "subtitle";
    const options = subtitle ? [
      { id: -1, title: tr("player.subtitleOff"), language: "", selected: !items.some(t => t.selected) }, ...items,
    ] : items;
    return <section>
      <h3 className="mb-2 text-sm font-semibold">{subtitle ? tr("player.subtitles") : tr("player.audioTracks")}</h3>
      <div className="flex flex-wrap gap-2">
        {options.map((track, i) => <Button key={track.id} aria-pressed={track.selected} disabled={busy}
          className="max-w-full min-h-11 rounded-(--r-ctl) px-3 text-sm break-words bg-s1 aria-pressed:bg-primary aria-pressed:text-white"
          onClick={() => void select(kind, track.id)}>
          {track.title.trim() || tr("player.trackNumber", subtitle ? i : i + 1)}
          {track.language && track.language !== track.title && <small className="ml-2">{track.language}</small>}
        </Button>)}
      </div>
    </section>;
  };
  const entries = list?.chapters ?? [];
  const title = tr("player.tracks");
  const showDecoderSwitch = engineSnap.capabilities.available && engineSnap.capabilities.decoderModes.length > 1;
  const decoderOptions: readonly { value: DecoderMode; label: string }[] = [
    { value: "auto", label: tr("player.decoderAuto") },
    { value: "hw-copy", label: tr("player.decoderHwCopy") },
    { value: "sw", label: tr("player.decoderSw") },
  ];
  return <>
    <Button className={row ? "ios-settings-row playback-setting-row w-full" : "player-control pressable"} aria-label={title}
      title={title} onClick={() => {
        setList(undefined); setFailed(false); setBusy(false); setOwner(video.current);
      }}>{row ? (
        <>
          <span className="ios-setting-icon" aria-hidden="true"><ILayers size={16} /></span>
          <span className="flex-1 min-w-0 text-left text-[14px] text-on">{title}</span>
          <IChevR size={15} className="shrink-0 text-mut" aria-hidden="true" />
        </>
      ) : <ILayers size={16} />}</Button>
    {owner && <Modal open onClose={close} label={title} width={480}>
      <DialogHeader title={title} onClose={close} />
      <div className="scroll-y max-h-[60vh] overflow-y-auto grid gap-4 p-4 text-on">
        {showDecoderSwitch && (
          <section>
            <h3 className="mb-2 text-sm font-semibold">{tr("player.decoderMode")}</h3>
            <div className="flex flex-wrap gap-2">
              {decoderOptions.map((opt) => (
                <Button
                  key={opt.value}
                  aria-pressed={engineSnap.decoderMode === opt.value}
                  disabled={busy}
                  className="max-w-full min-h-11 rounded-(--r-ctl) px-3 text-sm bg-s1 aria-pressed:bg-primary aria-pressed:text-white"
                  onClick={() => void switchDecoder(opt.value)}
                >
                  {opt.label}
                </Button>
              ))}
            </div>
          </section>
        )}
        <section>
          <div className="flex items-center justify-between gap-3">
            <h3 className="text-sm font-semibold">{tr("player.playbackStats")}</h3>
            <Button
              aria-pressed={engineSnap.statsOverlay}
              className="min-h-10 rounded-(--r-ctl) px-3 text-sm bg-s1 aria-pressed:bg-primary aria-pressed:text-white"
              onClick={() => setPlaybackStatsEnabled(!engineSnap.statsOverlay)}
            >
              {engineSnap.statsOverlay ? tr("common.on") : tr("common.off")}
            </Button>
          </div>
        </section>
        {failed && <p role="alert">{tr("player.trackFailed")}</p>}
        {!list && !failed && <p role="status">{tr("common.loadingPending")}</p>}
        {list && !list.audio.length && !list.subtitles.length && !entries.length && <p>{tr("category.noContent")}</p>}
        {list && choices("audio", list.audio)}
        {list && choices("subtitle", list.subtitles)}
        {!!entries.length && <section><h3 className="text-sm font-semibold">{tr("player.chapters")}</h3>
          {entries.map(({ time, title: name }, index) => <Button key={index}
            className="flex w-full gap-3 min-h-11 items-center text-left text-sm" onClick={() => {
              if (video.current === owner) owner.seek(time, "chapter");
              close();
            }}><span className="tabular-nums text-mut">{fmtTime(time)}</span>
            {name.trim() || tr("player.chapterNumber", index + 1)}</Button>)}
        </section>}
      </div>
    </Modal>}
  </>;
}
