import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { tr } from "../../shared/i18n";
import { useSleepTimer } from "../../shared/model/sleepTimer";
import type { AutoplayMode } from "../../shared/model/store";
import { Button } from "../../shared/ui/ios/controls";
import type { PlaybackClock } from "../playback/playbackClock";

type Options = {
  scope: string;
  mode: AutoplayMode;
  enabled: boolean;
  showNotice: boolean;
  clock: PlaybackClock;
  duration: number;
  nextEpisode?: number;
  lastEpisode: boolean;
  nextVideoId?: number;
  canAdvance: () => boolean;
  pickEp: (episode: number) => void;
  advanceAfterEnd: (expectedId: number) => void;
};

// Read the media clock, not a wall-clock timer: buffering and pause never advance the list.
function UpNext({ clock, duration, cancel }: Pick<Options, "clock" | "duration"> & { cancel: () => void }) {
  const sleep = useSleepTimer();
  const countdown = () => {
    const remaining = duration - clock.getSnapshot();
    return remaining > 0 && remaining <= 5 ? Math.ceil(remaining) : 0;
  };
  const seconds = useSyncExternalStore(clock.subscribe, countdown, countdown);
  if (!seconds || sleep.mode === "episode" || (sleep.mode === "countdown" && sleep.remainingMs <= 5000)) return null;
  return (
    <div className="absolute z-[45] left-1/2 -translate-x-1/2 flex items-center gap-2 pl-4 pr-1 rounded-full bg-black/80 text-white text-[13px] whitespace-nowrap"
      style={{ bottom: "calc(env(safe-area-inset-bottom, 0px) + 124px)" }}
      data-no-edge-back="" onPointerDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}>
      <span className="tabular-nums">{tr("feed.autoplay.nextInSeconds", seconds)}</span>
      <Button className="min-h-11 min-w-11 px-3 rounded-full text-white pressable" onClick={cancel}>
        {tr("common.cancel")}
      </Button>
    </div>
  );
}

export function useFeedAutoplay({
  scope, mode, enabled, showNotice, clock, duration, nextEpisode, lastEpisode, nextVideoId, canAdvance, pickEp, advanceAfterEnd,
}: Options) {
  const [ended, setEnded] = useState("");
  const [cancelled, setCancelled] = useState(false);
  const cancelRef = useRef(false);
  const finishedRef = useRef(false);
  const reset = () => {
    finishedRef.current = false;
    cancelRef.current = false;
    setCancelled(false);
    setEnded("");
  };
  useEffect(reset, [scope, mode]);
  const nextVideo = mode === "playlist" && nextEpisode === undefined && nextVideoId !== undefined;
  const cancel = () => {
    cancelRef.current = true;
    setCancelled(true);
  };
  const onEnded = () => {
    if (!enabled || !canAdvance() || finishedRef.current) return;
    finishedRef.current = true;
    if (mode !== "off" && nextEpisode !== undefined) pickEp(nextEpisode);
    else if (nextVideo && !cancelRef.current) advanceAfterEnd(nextVideoId);
    else if (lastEpisode) setEnded(scope);
  };
  return {
    onEnded,
    ended: ended === scope,
    onPlay: () => { if (finishedRef.current) reset(); },
    notice: enabled && showNotice && nextVideo && !cancelled && duration > 1 && Number.isFinite(duration)
      ? <UpNext clock={clock} duration={duration} cancel={cancel} /> : null,
  };
}
