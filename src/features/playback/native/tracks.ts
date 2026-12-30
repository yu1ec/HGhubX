export type Track = { id: number; title: string; language: string; selected: boolean };
export type Chapter = { title: string; time: number };
export type TrackList = { audio: Track[]; subtitles: Track[]; chapters: Chapter[] };
export type TrackKind = "audio" | "subtitle";

type Audio = { label: string; language: string; enabled: boolean };
function webTracks(video: HTMLVideoElement) {
  const audio = Array.from((video as HTMLVideoElement & { audioTracks?: ArrayLike<Audio> }).audioTracks ?? []);
  const text = Array.from(video.textTracks ?? []);
  const subtitles = text.filter(t => t.kind === "subtitles" || t.kind === "captions");
  return { audio, subtitles, chapters: text.find(t => t.kind === "chapters") };
}

export async function readWebTracks(video: HTMLVideoElement | null): Promise<TrackList> {
  if (!video) throw new Error();
  const { audio, subtitles, chapters } = webTracks(video);
  if (chapters?.mode === "disabled") chapters.mode = "hidden";
  const cues = Array.from(chapters?.cues ?? []).slice(0, 1000);
  return {
    audio: audio.map((t, id) => ({ id, title: t.label, language: t.language, selected: t.enabled })),
    subtitles: subtitles.map((t, id) => ({ id, title: t.label, language: t.language, selected: t.mode === "showing" })),
    chapters: cues.filter(c => Number.isFinite(c.startTime) && c.startTime >= 0).map(c => ({
      time: c.startTime, title: String((c as VTTCue).text ?? "").slice(0, 256),
    })),
  };
}

export async function selectWebTrack(video: HTMLVideoElement | null, kind: TrackKind, id: number) {
  if (!video || !Number.isInteger(id)) throw new Error();
  const { audio, subtitles } = webTracks(video);
  if (kind === "audio") {
    if (!audio[id]) throw new Error();
    audio[id].enabled = true;
    if (!audio[id].enabled) throw new Error();
    audio.forEach((t, i) => { if (i !== id) t.enabled = false; });
  } else {
    if (id !== -1 && !subtitles[id]) throw new Error();
    subtitles.forEach((t, i) => { t.mode = i === id ? "showing" : "disabled"; });
  }
}
