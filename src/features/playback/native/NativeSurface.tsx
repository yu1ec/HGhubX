import { forwardRef, useCallback, useLayoutEffect, useRef } from "react";
import { isAndroid, isHarmony, isIos } from "../../../shared/api/api";
import { DanmakuCanvas } from "../../danmaku/DanmakuCanvas";
import type { VideoHandle } from "../VideoSurface";
import { startNative, type NativeProps } from "./controller";
import { PlaybackStatsOverlay } from "./PlaybackStatsOverlay";
import "./native.css";

const usesUnderlay = isAndroid || isIos || isHarmony;

function enhanceFilter(enhancement: NativeProps["pictureEnhancement"]): string | undefined {
  if (usesUnderlay || !enhancement?.enabled) return undefined;
  switch (enhancement.strength) {
    case "strong": return "contrast(1.1) saturate(1.14) brightness(1.02)";
    case "extreme": return "contrast(1.15) saturate(1.2) brightness(1.03)";
    default: return "contrast(1.07) saturate(1.1)";
  }
}

export default forwardRef<VideoHandle, NativeProps>(function NativeSurface(props, forwarded) {
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const media = useRef<HTMLVideoElement>(null);
  const current = useRef(props);
  current.current = props;
  const session = useRef<ReturnType<typeof startNative> | null>(null);
  const { route, streamKey, measurementKey, volume, muted, rate, backgroundPlay, videoElementRef } = props;
  useLayoutEffect(() => {
    const video = media.current!;
    const adapter = startNative(() => current.current, host.current!, video, canvas.current);
    session.current = adapter;
    return () => {
      session.current = null;
      adapter.cleanup();
    };
  }, [route, streamKey, measurementKey]);
  useLayoutEffect(() => {
    const instance = session.current!;
    if (typeof forwarded === "function") forwarded(instance.handle);
    else if (forwarded) forwarded.current = instance.handle;
    if (videoElementRef) videoElementRef.current = media.current;
    return () => {
      if (typeof forwarded === "function") forwarded(null);
      else if (forwarded) forwarded.current = null;
      if (videoElementRef) videoElementRef.current = null;
    };
  }, [forwarded, videoElementRef, route, streamKey, measurementKey]);
  useLayoutEffect(() => { session.current?.handle.mute(!!muted); }, [muted]);
  useLayoutEffect(() => { session.current?.handle.volume(volume ?? 1); }, [volume]);
  useLayoutEffect(() => { session.current?.handle.rate(rate ?? 1); }, [rate]);
  useLayoutEffect(() => { session.current?.adjustFit(); }, [route, streamKey, measurementKey, props.fit]);
  useLayoutEffect(() => { session.current?.applyPlay(); }, [backgroundPlay]);
  const readStats = useCallback(() => session.current?.handle.stats?.() ?? Promise.resolve(null), []);
  const filter = enhanceFilter(props.pictureEnhancement);
  return (
    <div ref={host} data-hg-video-surface="1" className="relative isolate h-full w-full" onClick={props.onClick}>
      <video hidden aria-hidden="true" data-hg-native-proxy="1" ref={media} preload="none" />
      {!usesUnderlay && <canvas ref={canvas} className={`relative z-[1] w-full h-full bg-black ${props.className ?? ""}`}
        style={{ objectFit: props.fit ?? "contain", ...(filter ? { filter } : undefined) }} />}
      {props.danmaku && <DanmakuCanvas videoRef={media} active {...props.danmaku} />}
      <PlaybackStatsOverlay active={props.active !== false} readStats={readStats} />
    </div>
  );
});
