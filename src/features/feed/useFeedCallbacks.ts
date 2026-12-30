import { useCallback, useMemo, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { Detail } from "../../shared/api/types";
import type { PageInput } from "../../shared/model/store";
import type { VideoHandle } from "../playback";
import type { FeedPanel } from "./useFeedViewport";

type FeedZoom = { s: number; x: number; y: number; g: boolean };
type FeedVsize = { key: string; scope: string; w: number; h: number };

export type FeedCallbackInputs<TFit = string> = {
  isDesktop: boolean;
  mediaActive: boolean;
  mode: "home" | "context";
  kind: "video" | "post";
  curId: number;
  curEp: number;
  measurementKey: string;
  permissionKey: string;
  playKey: string;
  playingKey: string;
  lineEpoch: number;
  proxyRetry: number;
  allowed: boolean;
  detail: Detail | undefined;
  autoplayEnded: boolean;
  activeSourceId: string | undefined;
  activeSourceRev: string;
  userId: number | undefined;
  accountScope: string;
  accountGeneration: number;
  originEpoch: number;
  revision: number;
  canAuthors: boolean;
  authorId: number;
  authorName: string;
  videoRef: MutableRefObject<VideoHandle | null>;
  isCurrentPlayback: () => boolean;
  setVsize: Dispatch<SetStateAction<FeedVsize>>;
  onAutoplayPlay: () => void;
  setPaused: Dispatch<SetStateAction<boolean>>;
  setWaiting: Dispatch<SetStateAction<boolean>>;
  setErr: Dispatch<SetStateAction<string>>;
  setPlayingKey: Dispatch<SetStateAction<string>>;
  markStreamHealthy: () => void;
  handleStreamError: (nativeErrorCode?: number) => boolean;
  tryQualityFallback: () => boolean;
  closePanels: () => void;
  push: (page: PageInput) => void;
  setMuted: Dispatch<SetStateAction<boolean>>;
  setZoom: Dispatch<SetStateAction<FeedZoom>>;
  setVideoFit: Dispatch<SetStateAction<TFit>>;
  stepDir: (dir: number) => void;
  setQuickMenu: Dispatch<SetStateAction<"desktop" | "line" | "quality" | null>>;
  setPanel: Dispatch<SetStateAction<FeedPanel>>;
  setSearching: Dispatch<SetStateAction<boolean>>;
};

/** Stabilize hot-path callbacks & memoized props for memo(VideoSurface), memo(FeedItemChrome), and memo(FeedPlayerShellChrome). */
export function useFeedCallbacks<TFit = string>(inputs: FeedCallbackInputs<TFit>) {
  const ref = useRef(inputs);
  ref.current = inputs;

  const diagnosticContext = useMemo(
    () => ({ active: inputs.mediaActive, view: inputs.mode, kind: inputs.kind, video_id: inputs.curId, episode: inputs.curEp }),
    [inputs.mediaActive, inputs.mode, inputs.kind, inputs.curId, inputs.curEp],
  );

  const recoveryKey = useMemo(
    () => JSON.stringify([inputs.lineEpoch, inputs.permissionKey, inputs.playKey, inputs.proxyRetry]),
    [inputs.lineEpoch, inputs.permissionKey, inputs.playKey, inputs.proxyRetry],
  );

  const seasonContext = useMemo(
    () => (inputs.allowed && inputs.kind === "video" && inputs.detail?.id === inputs.curId ? {
      detail: inputs.detail,
      ended: inputs.autoplayEnded,
      scope: JSON.stringify([inputs.activeSourceId, inputs.userId]),
      sourceKey: JSON.stringify([inputs.activeSourceRev, inputs.accountScope, inputs.accountGeneration, inputs.lineEpoch, inputs.originEpoch, inputs.revision]),
    } : undefined),
    [
      inputs.allowed, inputs.kind, inputs.detail, inputs.curId, inputs.autoplayEnded,
      inputs.activeSourceId, inputs.userId, inputs.activeSourceRev, inputs.accountScope,
      inputs.accountGeneration, inputs.lineEpoch, inputs.originEpoch, inputs.revision,
    ],
  );

  const onVideoClick = useCallback(() => {
    const s = ref.current;
    if (s.isDesktop) s.videoRef.current?.toggle();
  }, []);

  const onVideoSize = useCallback((w: number, h: number, key: string) => {
    const s = ref.current;
    if (key !== s.measurementKey || !s.isCurrentPlayback()) return false;
    s.setVsize((prev) => (prev.key === key && prev.scope === s.permissionKey && prev.w === w && prev.h === h ? prev : { key, scope: s.permissionKey, w, h }));
    return true;
  }, []);

  const onVideoPlay = useCallback(() => {
    const s = ref.current;
    if (s.isCurrentPlayback()) { s.onAutoplayPlay(); s.setPaused(false); }
  }, []);

  const onVideoPlaying = useCallback(() => {
    const s = ref.current;
    if (s.isCurrentPlayback()) { s.setPaused(false); s.setWaiting(false); s.setErr(""); s.setPlayingKey(s.playKey); s.markStreamHealthy(); }
  }, []);

  const onVideoPause = useCallback(() => {
    const s = ref.current;
    if (s.isCurrentPlayback()) s.setPaused(true);
  }, []);

  const onVideoWaiting = useCallback(() => {
    const s = ref.current;
    if (s.isCurrentPlayback()) s.setWaiting(true);
  }, []);

  const onVideoSeekWaitResolved = useCallback(() => {
    const s = ref.current;
    if (s.playingKey === s.playKey && s.isCurrentPlayback()) s.setWaiting(false);
  }, []);

  const onVideoClearError = useCallback(() => {
    const s = ref.current;
    if (s.isCurrentPlayback()) s.setErr("");
  }, []);

  const onVideoError = useCallback((m: string, nativeErrorCode?: number) => {
    const s = ref.current;
    if (!s.isCurrentPlayback()) return;
    if (s.mediaActive && s.handleStreamError(nativeErrorCode)) return;
    if (s.tryQualityFallback()) return;
    s.setErr(m); s.setWaiting(false);
  }, []);

  const onOpenAuthor = useCallback(() => {
    const s = ref.current;
    if (s.canAuthors && s.authorId > 0) { s.closePanels(); s.push({ kind: "user", id: s.authorId, name: s.authorName }); }
  }, []);

  const onToggleMuted = useCallback(() => {
    ref.current.setMuted((value) => !value);
  }, []);

  const onVideoFit = useCallback((value: TFit) => {
    const s = ref.current;
    s.setZoom({ s: 1, x: 0, y: 0, g: false });
    s.setVideoFit(value);
  }, []);

  const onNext = useCallback(() => { ref.current.stepDir(1); }, []);
  const onOpenQualityMenu = useCallback(() => { ref.current.setQuickMenu((m) => (m === "quality" ? null : "quality")); }, []);
  const onOpenMore = useCallback(() => { ref.current.setPanel("more"); }, []);
  const onOpenSearch = useCallback(() => { ref.current.closePanels(); ref.current.setSearching(true); }, []);

  return {
    diagnosticContext,
    recoveryKey,
    seasonContext,
    onVideoClick,
    onVideoSize,
    onVideoPlay,
    onVideoPlaying,
    onVideoPause,
    onVideoWaiting,
    onVideoSeekWaitResolved,
    onVideoClearError,
    onVideoError,
    onOpenAuthor,
    onToggleMuted,
    onVideoFit,
    onNext,
    onOpenQualityMenu,
    onOpenMore,
    onOpenSearch,
  };
}
