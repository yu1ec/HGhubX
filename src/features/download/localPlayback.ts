import { api } from "../../shared/api/api";
import type { Detail, PlayInfo, VideoDownloads } from "../../shared/api/types";
import { N_ } from "../../shared/i18n";

export type LocalPlayMode = "episodes" | "merged";

export function localEpisodeUrl(videoId: number, ep: number) {
  return `hg-local://download/ep/${videoId}/${ep}`;
}

export function localMergedUrl(videoId: number) {
  return `hg-local://download/merged/${videoId}`;
}

export function localPlayUrl(mode: LocalPlayMode, videoId: number, episode: number) {
  return mode === "merged" ? localMergedUrl(videoId) : localEpisodeUrl(videoId, episode);
}

export function isLocalPlayUrl(url: string) {
  return url.startsWith("hg-local://download/");
}

function downloadedEpisodes(video: VideoDownloads) {
  return Object.values(video.episodes)
    .filter((item) => item.path)
    .map((item) => item.ep)
    .sort((a, b) => a - b);
}

/** 从下载索引合成详情。合并成片按一部连续视频，不展开原剧集。 */
export function detailFromDownloads(video: VideoDownloads, mode: LocalPlayMode): Detail {
  const eps = mode === "merged" ? [1] : downloadedEpisodes(video);
  return {
    id: video.videoId,
    title: video.title,
    description: "",
    cover: "",
    tags: [],
    score: 0,
    episode_count: eps.length,
    total_episodes: eps.length,
    episodes: eps.map((ep) => ({ ep_num: ep, title: "", duration: 0, status: 1 })),
    counts: { collect: 0, comment: 0, hot: 0, like: 0 },
    author: { id: 0, name: "" },
    is_finished: true,
    is_original: 0,
  };
}

export async function loadLocalDetail(id: number, mode: LocalPlayMode): Promise<Detail> {
  const list = await api.downloadList();
  const video = list.find((item) => item.videoId === id);
  if (!video) throw new Error(N_("error.downloadLibraryUnreadable"));
  if (mode === "merged" && !video.merged.length) throw new Error(N_("error.downloadLibraryUnreadable"));
  if (mode === "episodes" && !downloadedEpisodes(video).length) throw new Error(N_("error.downloadLibraryUnreadable"));
  return detailFromDownloads(video, mode);
}

export function localPlayInfo(id: number, episode: number, mode: LocalPlayMode): PlayInfo {
  const url = localPlayUrl(mode, id, mode === "merged" ? 1 : episode);
  return {
    id,
    ep: mode === "merged" ? 1 : episode,
    duration: 0,
    title: "",
    video_url: url,
    streams: { main: url },
  };
}

export function localPlayCapabilities(mode: LocalPlayMode | undefined) {
  return {
    filtering: !mode,
    canPlayMedia: Boolean(mode),
    preferDirect: Boolean(mode),
    canPlayHls: false,
    canPlayMp4: true,
    canPlayFlv: false,
    canRelated: false,
    canSelectEpisodes: mode === "episodes",
  };
}
