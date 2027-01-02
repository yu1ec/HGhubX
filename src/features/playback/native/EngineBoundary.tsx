import { forwardRef, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type ForwardRefExoticComponent, type RefAttributes } from "react";
import { tr } from "../../../shared/i18n";
import { PageCoveredContext } from "../../../shared/model/pageVisibility";
import type { VideoHandle, VideoSurfaceProps } from "../VideoSurface";
import {
  getNativeEngineSnapshot,
  isAvPlayerUnsupportedSource,
  nativeRoute,
  shouldStartNative,
  subscribeNativeEngine,
  watchFrames,
} from "./engine";
import NativeSurface from "./NativeSurface";

type Transition = { native: boolean; returned: boolean; time: number; wanted: boolean };
type Scope = { route: string; stream?: string; measurement?: string };

export function withNativeEngine(WebSurface: ForwardRefExoticComponent<VideoSurfaceProps & RefAttributes<VideoHandle>>) {
  return forwardRef<VideoHandle, VideoSurfaceProps>(function EngineBoundary(props, forwarded) {
    const covered = useContext(PageCoveredContext);
    const eligible = !covered && props.active !== false;
    const engineSnap = useSyncExternalStore(
      subscribeNativeEngine,
      getNativeEngineSnapshot,
      getNativeEngineSnapshot,
    );
    const resolved = useMemo(
      () => nativeRoute(props.src, props.preferDirect, props.preferFlv),
      [props.src, props.preferDirect, props.preferFlv],
    );
    const route = resolved?.route ?? "";
    const protocol = resolved?.protocol ?? "direct";
    const scope = useMemo<Scope>(
      () => ({ route, stream: props.streamKey, measurement: props.measurementKey }),
      [route, props.streamKey, props.measurementKey],
    );
    const hasWebOnlyEffects = Boolean(props.pictureEnhancement?.enabled || props.ambientGlow || props.srTestOptions);
    const avUnsupported = engineSnap.capabilities.backend === "avplayer" && isAvPlayerUnsupportedSource(props.src);
    const preferNative = !!resolved && !avUnsupported && shouldStartNative(
      engineSnap.preference,
      engineSnap.capabilities,
      protocol,
      hasWebOnlyEffects,
      props.src,
    );
    const canAttemptNative = !!resolved && !avUnsupported && engineSnap.preference !== "web" &&
      engineSnap.capabilities.available && engineSnap.capabilities.protocols.includes(protocol);
    const [attempt, setAttempt] = useState<{ scope: Scope; state: Transition } | null>(null);
    const current = attempt?.scope === scope ? attempt.state : null;
    const resume = useRef<{ scope: Scope; time: number; wanted: boolean } | null>(null);
    const handle = useRef<VideoHandle | null>(null);
    const bind = useCallback((api: VideoHandle | null) => {
      handle.current = api;
      if (typeof forwarded === "function") forwarded(api);
      else if (forwarded) forwarded.current = api;
    }, [forwarded]);
    const latest = useRef(props);
    latest.current = props;
    const useNative = canAttemptNative && (current?.native ?? preferNative);
    const wasNativeRef = useRef(useNative);
    if (useNative && !wasNativeRef.current && handle.current && !current) {
      const video = handle.current.el();
      resume.current = {
        scope,
        time: video && Number.isFinite(video.currentTime) && video.currentTime > 0
          ? video.currentTime
          : props.initialStartTime ?? 0,
        wanted: handle.current.isPlayWanted(),
      };
    }
    wasNativeRef.current = useNative;
    const saved = resume.current?.scope === scope ? resume.current : null;
    const recover = eligible && !useNative && canAttemptNative && !current?.returned;
    const requested = useRef<Scope | null>(null);
    useLayoutEffect(() => {
      requested.current = null;
      if (resume.current?.scope !== scope) resume.current = null;
      if (attempt && attempt.scope !== scope) setAttempt(null);
    }, [scope]);
    useLayoutEffect(() => {
      if (useNative && !eligible) bind(null);
    }, [useNative, eligible, bind]);
    const switchToNative = useCallback(() => {
      const player = handle.current;
      const video = player?.el();
      if (!recover || !player || !video || !player.isActive() || document.hidden) return false;
      if (requested.current === scope) return true;
      requested.current = scope;
      const state = {
        native: true,
        returned: false,
        time: video.currentTime || latest.current.initialStartTime || 0,
        wanted: player.isPlayWanted(),
      };
      setAttempt({ scope, state });
      return true;
    }, [recover, scope]);
    useLayoutEffect(() => {
      const video = handle.current?.el();
      if (recover && video) return watchFrames(video, switchToNative);
      if (current?.returned && eligible && video) {
        // Both decoders have now failed. Do not loop back into silent video.
        return watchFrames(video, () => {
          handle.current?.pause("no_video_frames");
          latest.current.onError?.(tr("player.videoDecodingErrorPleaseRetry"), 3);
        });
      }
    }, [recover, switchToNative, props.src, current?.returned, eligible]);
    const webError = useCallback((message: string, code?: number) => {
      if ((code === 3 || code === 4) && switchToNative()) return;
      latest.current.onError?.(message, code);
    }, [switchToNative]);
    if (useNative) {
      if (!eligible) {
        return <div data-hg-video-surface="1" className="relative isolate h-full w-full bg-black" />;
      }
      return <NativeSurface ref={bind} {...props} route={route}
        remember={(time, wanted) => { resume.current = { scope, time, wanted }; }}
        startAt={saved?.time ?? current?.time ?? props.initialStartTime ?? 0}
        wanted={saved?.wanted ?? current?.wanted ?? props.autoPlay !== false}
        fallback={(time, wanted) => setAttempt({ scope, state: { native: false, returned: true, time, wanted } })} />;
    }
    return <WebSurface {...props} ref={bind} onError={recover ? webError : props.onError}
      initialStartTime={current?.returned ? current.time : saved?.time ?? props.initialStartTime}
      autoPlay={current?.returned ? current.wanted : saved?.wanted ?? props.autoPlay} />;
  });
}
