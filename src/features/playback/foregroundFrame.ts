// WebView2 may keep advancing the audio clock without presenting a new frame
// after occlusion. A timeupdate alone cannot tell us the video is visible.
export function watchForegroundFrame(video: HTMLVideoElement, eligible: () => boolean, nudge: (time: number) => void) {
  if (typeof video.requestVideoFrameCallback !== "function") return;
  let frame: number | undefined;
  let timer: number | undefined;

  function cancel() {
    if (frame !== undefined) video.cancelVideoFrameCallback(frame);
    frame = undefined;
    window.clearTimeout(timer);
    timer = undefined;
  }

  const usable = () => !document.hidden && eligible() && video.isConnected &&
    !video.error && !video.ended && !video.seeking && video.videoWidth > 0 && video.videoHeight > 0;

  function check() {
    cancel();
    if (!usable()) return;
    const source = video.currentSrc;
    const start = video.currentTime;
    frame = video.requestVideoFrameCallback(() => {
      frame = undefined;
      cancel();
    });
    timer = window.setTimeout(() => {
      cancel();
      if (!usable() || video.paused || video.readyState < 3 || !source || video.currentSrc !== source) return;
      const now = video.currentTime;
      if (!Number.isFinite(now) || now - start < 0.5 || !Number.isFinite(video.duration)) return;
      // One buffered, same-position seek. No play(), source reset or retry loop.
      for (let i = 0; i < video.buffered.length; i++) {
        if (video.buffered.start(i) <= now && now < video.buffered.end(i)) {
          nudge(now);
          return;
        }
      }
    }, 2000);
  }

  const invalidate = ["pause", "seeking", "emptied", "ended", "error"];
  invalidate.forEach(event => video.addEventListener(event, cancel));
  document.addEventListener("visibilitychange", check);
  window.addEventListener("focus", check);
  return () => {
    cancel();
    invalidate.forEach(event => video.removeEventListener(event, cancel));
    document.removeEventListener("visibilitychange", check);
    window.removeEventListener("focus", check);
  };
}
