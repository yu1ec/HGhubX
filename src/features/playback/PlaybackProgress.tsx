import { memo, useLayoutEffect, useRef, useSyncExternalStore, type HTMLAttributes } from "react";
import { fmtTime } from "../../shared/api/api";
import type { PlaybackClock } from "./playbackClock";

type PreviewStore = {
  getSnapshot: () => number | null;
  subscribe: (listener: () => void) => () => void;
};

const noopSubscribe = () => () => {};
const subscribeDocVisible = (listener: () => void) => {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
};
const getDocVisible = () => (typeof document === "undefined" ? true : !document.hidden);

function stripTransformTransition(transition?: string): string | undefined {
  if (!transition || transition === "none") return transition;
  const kept = transition
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part && !/^(transform|all)\b/i.test(part));
  return kept.length ? kept.join(", ") : undefined;
}

function clampProgress(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

/** Imperative GPU transform subscriber: zero React re-renders during 4 Hz playback ticks or 60 Hz scrubs. */
export const PlaybackProgress = memo(function PlaybackProgress({ clock, duration, preview = null, previewStore, position = false, active = true, ...props }: HTMLAttributes<HTMLDivElement> & {
  clock: PlaybackClock;
  duration: number;
  preview?: number | null;
  previewStore?: PreviewStore;
  position?: boolean;
  active?: boolean;
}) {
  const docVisible = useSyncExternalStore(subscribeDocVisible, getDocVisible, getDocVisible);
  const live = active && docVisible;
  const elRef = useRef<HTMLDivElement>(null);

  const computeValue = () => {
    const livePreview = previewStore ? previewStore.getSnapshot() : null;
    const activePreview = livePreview ?? preview;
    return clampProgress(activePreview ?? (duration > 0 ? clock.getSnapshot() / duration : 0));
  };
  const initialValue = computeValue();

  useLayoutEffect(() => {
    const apply = () => {
      const el = elRef.current;
      if (!el) return;
      const value = computeValue();
      el.style.transform = position
        ? `translate3d(${value * 100}%, 0, 0)`
        : `scaleX(${value})`;
    };
    apply();
    const unsubClock = live ? clock.subscribe(apply) : undefined;
    const unsubPreview = previewStore ? previewStore.subscribe(apply) : undefined;
    return () => {
      unsubClock?.();
      unsubPreview?.();
    };
  }, [clock, duration, preview, previewStore, position, live]);

  if (position) {
    // Translate a 100%-width track wrapper so % is relative to the track, not the knob width.
    return (
      <div
        ref={elRef}
        className="absolute inset-0 pointer-events-none"
        style={{ transform: `translate3d(${initialValue * 100}%, 0, 0)` }}
      >
        <div {...props} style={{ ...props.style, left: 0 }} />
      </div>
    );
  }
  const cleanTransition = stripTransformTransition(props.style?.transition);
  return (
    <div
      ref={elRef}
      {...props}
      style={{
        ...props.style,
        transition: cleanTransition,
        width: "100%",
        transformOrigin: "left center",
        transform: `scaleX(${initialValue})`,
      }}
    />
  );
});

export const PlaybackTime = memo(function PlaybackTime({ clock, duration, padMinutes = false, active = true, ...props }: HTMLAttributes<HTMLSpanElement> & {
  clock: PlaybackClock;
  /** When provided, renders "current / total" in one label. */
  duration?: number;
  padMinutes?: boolean;
  active?: boolean;
}) {
  const docVisible = useSyncExternalStore(subscribeDocVisible, getDocVisible, getDocVisible);
  const live = active && docVisible;
  const getSecondSnapshot = () => {
    const value = clock.getSnapshot();
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  };
  const time = useSyncExternalStore(live ? clock.subscribe : noopSubscribe, getSecondSnapshot, getSecondSnapshot);
  const format = (value: number) => {
    if (!padMinutes) return fmtTime(value);
    const safe = Number.isFinite(value) && value > 0 ? value : 0;
    const minutes = Math.floor(safe / 60).toString().padStart(2, "0");
    const seconds = Math.floor(safe % 60).toString().padStart(2, "0");
    return `${minutes}:${seconds}`;
  };
  return <span {...props}>{format(time)}{duration !== undefined && <> / {format(duration)}</>}</span>;
});
