import type { Episode, VideoCard } from "../api/types";
import { tr } from "../i18n";

type EpisodeLabelCard = Pick<VideoCard, "episode_count" | "total_episodes" | "is_finished" | "update_label">;

export function episodeDisplayTitle(episode: Episode | undefined): string | undefined {
  if (typeof episode?.title !== "string") return undefined;
  const title = episode.title.trim();
  if (!title) return undefined;
  // A title that only repeats the episode number adds no information in compact grids.
  const numberOnly = /^(?:第\s*(\d+)\s*集|(?:ep(?:isode)?\.?\s*)?(\d+))$/i.exec(title);
  return numberOnly && Number(numberOnly[1] ?? numberOnly[2]) === episode.ep_num ? undefined : title;
}

function completedEpisodeLabel(v: Pick<VideoCard, "episode_count" | "total_episodes">): string {
  const total = Number(v.total_episodes) > 0 ? Number(v.total_episodes) : Number(v.episode_count);
  return total > 0 ? tr("account.allEps", total) : tr("account.completed");
}

export function cardEpisodeLabel(v: EpisodeLabelCard): string {
  if (v.is_finished) return completedEpisodeLabel(v);
  const custom = typeof v.update_label === "string" ? v.update_label.trim() : "";
  return custom ? tr("account.updatedTo", custom) : tr("account.updatedToEp", v.episode_count);
}
