import { type ReactNode, memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type FocusEvent } from "react";
import { api, catalogSortDefaultKey } from "../shared/api/api";
import { N_, tr, useLocale, type MessageKey } from "../shared/i18n";
import { useContentPreferences } from "../shared/model/contentPreferences";
import { contentKey, needsLibraryMetadata, type TvContent } from "./model";
import { rankCard, videoCard } from "./catalogCards";
import { qualifyVisiblePosts } from "./postEligibility";
import { indexMetadata } from "./search/catalog";
import { formatTvDisplayError, useTvAutoRetryOnCookies, type TvDisplayError } from "./siteAccessError";
import { useTvLibrary, useTvSource } from "./TvProvider";
import { IFilm, IHistory, IFlame, IStarF } from "../shared/ui/icons";
import { TvCard, TvCoverImg, TvStatus } from "./ui";
import { computeProgressRatio, formatLibraryProgress, LibraryCard } from "./LibraryCard";

const SPOTLIGHT_RAPID_WINDOW_MS = 120;
const SPOTLIGHT_DEBOUNCE_MS = 100;

async function resolveTvHomeRowItems(
  rawItems: TvContent[],
  source: string,
  isCurrent: () => boolean,
  isAllowed: (content: TvContent) => boolean,
): Promise<TvContent[]> {
  if (!rawItems.some((item) => item.kind === "post")) return rawItems;
  const eligible = await qualifyVisiblePosts(rawItems, { source, isCurrent, allowed: isAllowed });
  if (!isCurrent()) return [];
  const playableKeys = new Set(eligible.items.map(contentKey));
  return rawItems.filter((item) => item.kind === "video" || playableKeys.has(contentKey(item)));
}

type HomeRow = (
  | { kind: "history" | "builtin"; title: MessageKey }
  | { kind?: undefined; title: string }
) & { id: string; items: TvContent[] };

type SpotlightItem = { content: TvContent; resumeText?: string };

type SpotlightStore = {
  get: () => string | null;
  set: (next: string | null) => void;
  subscribe: (listener: () => void) => () => void;
};

function createSpotlightStore(): SpotlightStore {
  let value: string | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (next) => {
      if (value === next) return;
      value = next;
      listeners.forEach((fn) => fn());
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

const HomeSpotlight = memo(function HomeSpotlight({
  store,
  spotlightMap,
  defaultSpotlight,
}: {
  store: SpotlightStore;
  spotlightMap: Map<string, SpotlightItem>;
  defaultSpotlight: SpotlightItem | null;
}) {
  useLocale();
  const focusedKey = useSyncExternalStore(store.subscribe, store.get);
  const spotlight = (focusedKey ? spotlightMap.get(focusedKey) : undefined) ?? defaultSpotlight;
  if (!spotlight) return null;
  const { content } = spotlight;
  const type = content.kind === "post" ? tr("common.posts")
    : content.episodeCount ? tr("tv.eps", content.episodeCount) : "";
  const tags = content.tags.filter(Boolean).slice(0, 3);
  return (
    <div className="tv-spotlight" aria-hidden="true">
      {spotlight.content.cover && (
        <div className="tv-spotlight-backdrop">
          <TvCoverImg src={spotlight.content.cover} fallbacks={spotlight.content.coverFallbacks} loading="eager" />
        </div>
      )}
      <div className="tv-spotlight-copy">
        <div className="tv-spotlight-title">{spotlight.content.title}</div>
        <div className="tv-spotlight-meta">
          {!!content.score && (
            <span className="tv-spotlight-score"><IStarF />{content.score.toFixed(1)}</span>
          )}
          {type && <span>{type}</span>}
          {tags.map((tag, index) => <span key={index}>{tag}</span>)}
          {!type && !tags.length && !spotlight.resumeText && <span>{tr("tv.viewDetails")}</span>}
          {spotlight.resumeText && (
            <span className="tv-spotlight-resume">{spotlight.resumeText}</span>
          )}
        </div>
        {spotlight.content.description && (
          <p className="tv-spotlight-desc">{spotlight.content.description}</p>
        )}
      </div>
    </div>
  );
});

// Keep ordinal changes local: an arrow press must not rebuild the poster list.
function HomeShelf({ row, title, onTrackFocus, children }: {
  row: HomeRow;
  title: string;
  onTrackFocus: (event: FocusEvent<HTMLDivElement>) => void;
  children: ReactNode;
}) {
  const [slot, setSlot] = useState(0);
  const count = row.items.length;
  const position = Math.min(slot + 1, count);
  const Icon = row.kind === "history" ? IHistory : row.kind === "builtin" && row.title === "common.popular" ? IFlame : IFilm;
  return (
    <section className="tv-shelf">
      <h2>
        <Icon /><span className="tv-shelf-name">{title}</span>
        <span className="tv-shelf-position" aria-hidden="true">
          <span className="tv-shelf-meter"><span style={{ transform: `scaleX(${position / count})` }} /></span>
          <b>{position}</b><span>/</span>{count}
        </span>
      </h2>
      <div
        className="tv-shelf-track"
        data-tv-region={`home-${row.id}`}
        data-tv-columns={count}
        data-tv-scroll-id={`home-${row.id}`}
        onFocusCapture={event => {
          const item = event.target.closest(".tv-shelf-track > *");
          if (item) setSlot(Math.max(0, Array.prototype.indexOf.call(event.currentTarget.children, item)));
          onTrackFocus(event);
        }}
      >
        {children}
      </div>
    </section>
  );
}

export default memo(function HomePage({ onOpen, active = true }: { onOpen: (content: TvContent) => void; active?: boolean }) {
  const locale = useLocale();
  const { source, sourceKey, activeSource, sourceState, error: providerError } = useTvSource();
  const library = useTvLibrary(active);
  const { blockReason, revision } = useContentPreferences();
  const [rows, setRows] = useState<HomeRow[]>([]);
  const [loadError, setErrorState] = useState<(TvDisplayError & { identity: string }) | null>(null);
  const [busy, setBusy] = useState(true);
  const [retry, setRetry] = useState(0);
  const spotlightStoreRef = useRef<SpotlightStore | null>(null);
  if (!spotlightStoreRef.current) spotlightStoreRef.current = createSpotlightStore();
  const spotlightStore = spotlightStoreRef.current;
  const fulfilled = useRef("");
  const partial = useRef<{ identity: string; items: TvContent[] } | null>(null);
  const spotlightTimerRef = useRef(0);
  const lastSpotlightMoveRef = useRef(0);
  const canHome = !activeSource || activeSource.capabilities.home;
  const canRank = sourceState === "unsupported" || Boolean(activeSource?.capabilities.catalog.rankings);
  const videoChannels = activeSource?.capabilities.catalog.categories
    ? (activeSource.catalog?.channels?.filter((ch) => ch.kind !== "post") ?? [])
    : [];
  const shelfChannels = videoChannels.slice(0, canRank ? 1 : 3);
  const shelfChannelKey = shelfChannels.map((c) => c.id).join(",");
  const identity = `${sourceKey}:${activeSource?.id ?? ""}:${shelfChannelKey}:${retry}:${revision}`;
  const errorState = loadError?.identity === identity ? loadError : null;
  const error = errorState?.message ?? "";

  useEffect(() => {
    if (!source) {
      if (providerError) setBusy(false);
      return;
    }
    if (!active) return;
    if (!canHome) {
      partial.current = null;
      fulfilled.current = "";
      setRows([]);
      setBusy(false);
      setErrorState(null);
      return;
    }
    if (fulfilled.current === identity) return;
    let current = true;
    fulfilled.current = "";
    // 详情盖住页面会取消本次请求。返回同一代次时保留片架及焦点，只补副片架。
    const cached = partial.current?.identity === identity ? partial.current.items : null;
    if (!cached) {
      partial.current = null;
      setBusy(true);
      setRows([]);
    }
    setErrorState(null);
    void (async () => {
      try {
        const feedTask = cached ? null : api.feed(1, 15);
        const extraTasks: Promise<HomeRow | null>[] = [];
        if (canRank) {
          extraTasks.push(
            api.rank("hot").then((popular) => {
              const items = popular.items.slice(0, 15).map(rankCard);
              return items.length > 0
                ? { id: "热门", title: N_("common.popular"), kind: "builtin" as const, items }
                : null;
            }),
          );
        }
        for (let idx = 0; idx < shelfChannels.length; idx++) {
          const ch = shelfChannels[idx];
          extraTasks.push(
            api.category(ch.id, 1, 15, catalogSortDefaultKey(ch.sorts) || undefined).then(async (res) => {
              const items = await resolveTvHomeRowItems(
                res.items.map(videoCard),
                source,
                () => current,
                (content) => !blockReason(content.tags),
              );
              return items.length > 0
                ? { id: `ch-${idx}-${ch.id}`, title: ch.label, items }
                : null;
            }),
          );
        }
        const extraSettledTask = extraTasks.length ? Promise.allSettled(extraTasks) : Promise.resolve([]);
        const next: HomeRow[] = [];
        let recItems = cached ?? [];
        if (feedTask) {
          const recommendation = await feedTask;
          if (!current) return;
          recItems = await resolveTvHomeRowItems(
            recommendation.items.map(videoCard),
            source,
            () => current,
            (content) => !blockReason(content.tags),
          );
          if (!current) return;
        }
        if (recItems.length > 0) {
          next.push({ id: "推荐", title: N_("common.recommended"), kind: "builtin", items: recItems });
        }
        // 副片架可能很慢。只在推荐确实有可展示内容时提前解除加载态。
        if (!cached && extraTasks.length && recItems.some(item => !blockReason(item.tags))) {
          partial.current = { identity, items: recItems };
          setRows(next.slice());
          setBusy(false);
        }
        const settled = await extraSettledTask;
        if (!current) return;
        for (const result of settled) {
          if (result.status === "fulfilled" && result.value) {
            next.push(result.value);
          }
        }
        partial.current = null;
        fulfilled.current = identity;
        setRows(next);
        void indexMetadata(source, next.flatMap((row) => row.items)).catch(() => {});
      } catch (e) {
        if (current) setErrorState({ ...formatTvDisplayError(e), identity });
      } finally {
        if (current) setBusy(false);
      }
    })();
    return () => { current = false; };
  }, [sourceKey, source, providerError, retry, revision, active, identity, canHome, canRank, shelfChannelKey]);

  useTvAutoRetryOnCookies({
    enabled: active && canHome && !busy && Boolean(errorState?.needsSiteAccess),
    activeSourceId: activeSource?.id ?? null,
    onRetry: () => {
      fulfilled.current = "";
      setRetry((r) => r + 1);
    },
  });

  const historyEntries = useMemo(
    () => library.filter((entry) => entry.progress).sort((a, b) => b.progress!.updatedAt - a.progress!.updatedAt).slice(0, 15),
    [library],
  );
  const historyByKey = useMemo(
    () => new Map(historyEntries.map((entry) => [contentKey(entry.content), entry])),
    [historyEntries],
  );

  const visibleRows = useMemo<HomeRow[]>(() => {
    const out: HomeRow[] = [];
    if (historyEntries.length > 0) {
      out.push({
        id: "继续观看",
        title: N_("feed.continueWatching"),
        kind: "history",
        items: historyEntries.map((entry) => entry.content),
      });
    }
    for (const row of rows) {
      const items = row.items.filter((content) => !blockReason(content.tags));
      if (items.length > 0) out.push({ ...row, items });
    }
    return out;
  }, [historyEntries, rows, blockReason]);

  const { spotlightMap, defaultSpotlight } = useMemo(() => {
    const map = new Map<string, SpotlightItem>();
    let fallback: SpotlightItem | null = null;
    for (const row of visibleRows) {
      for (const content of row.items) {
        if (needsLibraryMetadata(content) || blockReason(content.tags)) continue;
        const key = contentKey(content);
        if (map.has(key)) continue;
        const hist = historyByKey.get(key);
        const entry: SpotlightItem = {
          content,
          resumeText: hist?.progress ? formatLibraryProgress(content, hist.progress, false) : undefined,
        };
        map.set(key, entry);
        if (!fallback) fallback = entry;
      }
    }
    return { spotlightMap: map, defaultSpotlight: fallback };
  }, [visibleRows, historyByKey, blockReason, locale]);

  const spotlightMapRef = useRef(spotlightMap);
  spotlightMapRef.current = spotlightMap;

  useEffect(() => () => { window.clearTimeout(spotlightTimerRef.current); }, []);

  const handleTrackFocus = useCallback((event: FocusEvent<HTMLDivElement>) => {
    const card = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-tv-focus]");
    const key = card?.getAttribute("data-tv-focus");
    if (!key || !spotlightMapRef.current.has(key)) return;
    const now = performance.now();
    const rapid = now - lastSpotlightMoveRef.current < SPOTLIGHT_RAPID_WINDOW_MS;
    lastSpotlightMoveRef.current = now;
    window.clearTimeout(spotlightTimerRef.current);
    spotlightTimerRef.current = 0;
    if (!rapid) {
      spotlightStore.set(key);
      return;
    }
    spotlightTimerRef.current = window.setTimeout(() => {
      spotlightTimerRef.current = 0;
      spotlightStore.set(key);
    }, SPOTLIGHT_DEBOUNCE_MS);
  }, [spotlightStore]);

  return (
    <>
      <header className="tv-page-heading">
        <h1>{tr("nav.home")}</h1>
      </header>
      <HomeSpotlight store={spotlightStore} spotlightMap={spotlightMap} defaultSpotlight={defaultSpotlight} />
      {canHome && (busy || error || visibleRows.length === 0) && (
        <TvStatus
          busy={busy}
          error={error}
          needsSiteAccess={Boolean(errorState?.needsSiteAccess)}
          empty={!busy && !error && visibleRows.length === 0 ? tr("tv.noContentToDisplayOnThis") : undefined}
          onRetry={() => setRetry((r) => r + 1)}
        />
      )}
      {!canHome && !historyEntries.length && (
        <TvStatus empty={tr("tv.homeRecommendationsAreDisabledForThe")} />
      )}
      {visibleRows.map((row) => (
        <HomeShelf key={row.id} row={row} title={row.kind ? tr(row.title) : row.title} onTrackFocus={handleTrackFocus}>
          {row.items.map((content) => {
            const key = contentKey(content);
            if (row.kind === "history") {
              const hist = historyByKey.get(key);
              return (
                <LibraryCard
                  key={key}
                  content={content}
                  onOpen={onOpen}
                  active={active}
                  progress={computeProgressRatio(hist?.progress)}
                  resumeText={hist?.progress ? formatLibraryProgress(content, hist.progress, false) : undefined}
                />
              );
            }
            return <TvCard key={key} content={content} onOpen={onOpen} preFiltered />;
          })}
        </HomeShelf>
      ))}
    </>
  );
});
