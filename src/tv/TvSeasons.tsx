import { useState } from "react";
import type { Detail } from "../shared/api/types";
import { tr } from "../shared/i18n";
import type { SeasonItem } from "../shared/model/seasonMatch";
import { useSeasons } from "../shared/model/useSeasons";
import type { TvContent } from "./model";
import { useTvSource } from "./TvProvider";
import { TvModal } from "./ui";

export function useTvSeasons(detail: Detail | undefined, sourceKey: string, enabled: boolean, browsing = enabled) {
  const { activeSource, source, sourceState } = useTvSource();
  return useSeasons({
    detail, enabled, browsing, scope: JSON.stringify(["tv", activeSource?.id ?? source]),
    sourceKey: JSON.stringify([sourceKey, activeSource?.version, activeSource?.installedAt]),
    canSearch: sourceState === "unsupported" || !!activeSource?.capabilities.search,
  });
}

export function seasonContent({ id, title, cover, tags }: SeasonItem): TvContent {
  return { kind: "video", id, title, cover, tags, hot: 0 };
}

export function seasonLabel(v: SeasonItem) {
  return v.season ? `${tr("series.season", v.season)} · ${v.title}` : v.title;
}

export function TvSeasonModal({ series, currentId, onSeason, onClose }: {
  series: ReturnType<typeof useTvSeasons>;
  currentId: number;
  onSeason: (target: TvContent) => void;
  onClose: () => void;
}) {
  const { activeSource, sourceState } = useTvSource();
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState<{ id: number; remove: boolean }>();
  const target = pending && (pending.remove ? series.seasons : series.suggestions).find(v => v.id === pending.id);
  return (
    <TvModal id="tv-seasons" title={tr("series.seasons")} onClose={onClose}>
      {(sourceState === "unsupported" || activeSource?.capabilities.search) && (
        <form className="tv-season-search" data-tv-region="season-search" onSubmit={e => {
          e.preventDefault();
          if (query.trim()) series.search(query);
        }}>
          <input className="tv-input" data-tv-focus="season:query" type="search" value={query} onChange={e => setQuery(e.target.value)}
            placeholder={tr("series.search")} aria-label={tr("series.search")} />
          <button data-tv-focus="season:search" type="submit" disabled={!query.trim() || series.searching}>{tr("common.search")}</button>
          <button data-tv-focus="season:refresh" type="button" onClick={() => { setQuery(""); series.refresh(); }}>{tr("common.refresh")}</button>
        </form>
      )}
      {series.searching ? <p role="status">{tr("common.loading")}</p> : series.failed
        ? <p role="status">{tr("series.failed")}</p>
        : !series.suggestions.length && series.seasons.length < 2 && <p>{tr("series.empty")}</p>}
      {series.seasons.map(v => (
        <div key={v.id} className="tv-season-row">
          <button data-tv-focus={`season:play:${v.id}`} aria-pressed={v.id === currentId}
            onClick={() => v.id === currentId ? onClose() : onSeason(seasonContent(v))}>{seasonLabel(v)}</button>
          {v.id !== currentId && <button data-tv-focus={`season:remove:${v.id}`}
            onClick={() => setPending({ id: v.id, remove: true })}>{tr("series.unlink")}</button>}
        </div>
      ))}
      {series.suggestions.length > 0 && <h3>{tr("series.possible")}</h3>}
      {series.suggestions.map(v => (
        <div key={v.id} className="tv-season-row">
          <span>{v.title}{v.author && ` · ${v.author}`}</span>
          <button data-tv-focus={`season:add:${v.id}`} onClick={() => setPending({ id: v.id, remove: false })}>{tr("series.link")}</button>
        </div>
      ))}
      {pending && target && (
        <TvModal id="tv-confirm-season" title={pending.remove ? tr("series.unlink") : tr("series.link")} onClose={() => setPending(undefined)}>
          <p>{target.title}</p>
          <button data-tv-focus="season:confirm" onClick={() => {
            if (pending.remove) series.unlink(target);
            else series.link(target);
            setPending(undefined);
          }}>{tr("tvSync.confirm")}</button>
        </TvModal>
      )}
    </TvModal>
  );
}
