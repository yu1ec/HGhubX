import { memo, useEffect, useMemo, useState, type MutableRefObject, type ReactNode } from "react";
import { isMobile } from "../../shared/api/api";
import type { CrossSearchViewMode } from "../../shared/storage/storage";
import { Button } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { FilteredContent } from "../../shared/ui/FilteredContent";
import { HorizontalShelf } from "../../shared/ui/HorizontalShelf";
import { SourceIconBadge } from "../../shared/ui/SourceIconBadge";
import { VirtualMediaGrid } from "../../shared/ui/VirtualMediaGrid";
import { Empty, PosterGridSkeleton } from "../../shared/ui/ui";
import { IChevR, IClose, IGrid, IInfo, IList, IRefresh, ISearch } from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";
import {
  isCrossStatusPending,
  type CrossSearchPostItem,
  type CrossSearchScope,
  type CrossSearchSourceStatus,
  type CrossSearchState,
  type CrossSearchVideoItem,
} from "./useCrossSourceSearch";

const getCrossVideoKey = (item: CrossSearchVideoItem) => item.key;
const getCrossPostKey = (item: CrossSearchPostItem) => item.key;
const getCrossVideoTags = (item: CrossSearchVideoItem) => item.video.tags;
const getCrossPostTags = (item: CrossSearchPostItem) => item.post.tags;

type CrossSourceResultsProps = {
  active: boolean;
  wide: boolean;
  tab: "video" | "post";
  submitted: string;
  effectiveSearchScope: CrossSearchScope;
  state: CrossSearchState;
  resultSourceFilter: string;
  onSelectSourceFilter: (sourceId: string) => void;
  viewMode: CrossSearchViewMode;
  onChangeViewMode: (mode: CrossSearchViewMode) => void;
  onStop: () => void;
  onRetrySource: (sourceId: string) => void;
  onRetryFailed: () => void;
  crossScopedVideos: CrossSearchVideoItem[];
  crossScopedPosts: CrossSearchPostItem[];
  crossVisibleCounts: { total: number; bySource: Map<string, number> };
  crossCount: number;
  crossScopedCount: number;
  crossShownVideosRef: MutableRefObject<CrossSearchVideoItem[]>;
  crossShownPostsRef: MutableRefObject<CrossSearchPostItem[]>;
  renderCrossVideoCard: (item: CrossSearchVideoItem) => ReactNode;
  renderCrossPostCard: (item: CrossSearchPostItem) => ReactNode;
  renderCrossVideoCardNoTag: (item: CrossSearchVideoItem) => ReactNode;
  renderCrossPostCardNoTag: (item: CrossSearchPostItem) => ReactNode;
};

/** Round-robin interleave items across sources in flat grid view so Source 1 does not monopolize the fold. */
function interleaveBySource<T extends { sourceId: string }>(items: readonly T[]): T[] {
  if (items.length <= 1) return items as T[];
  const buckets = new Map<string, T[]>();
  for (const item of items) {
    const list = buckets.get(item.sourceId);
    if (list) list.push(item);
    else buckets.set(item.sourceId, [item]);
  }
  if (buckets.size <= 1) return items as T[];
  const queues = [...buckets.values()];
  const out: T[] = [];
  let round = 0;
  while (out.length < items.length) {
    let addedInRound = false;
    for (const q of queues) {
      if (round < q.length) {
        out.push(q[round]);
        addedInRound = true;
      }
    }
    if (!addedInRound) break;
    round += 1;
  }
  return out;
}

export const CrossSourceResults = memo(function CrossSourceResults({
  active,
  wide,
  tab,
  submitted,
  effectiveSearchScope,
  state,
  resultSourceFilter,
  onSelectSourceFilter,
  viewMode,
  onChangeViewMode,
  onStop,
  onRetrySource,
  onRetryFailed,
  crossScopedVideos,
  crossScopedPosts,
  crossVisibleCounts,
  crossCount,
  crossScopedCount,
  crossShownVideosRef,
  crossShownPostsRef,
  renderCrossVideoCard,
  renderCrossPostCard,
  renderCrossVideoCardNoTag,
  renderCrossPostCardNoTag,
}: CrossSourceResultsProps) {
  const [showEmptySources, setShowEmptySources] = useState(false);
  const [showFailedDetails, setShowFailedDetails] = useState(false);
  useEffect(() => {
    setShowEmptySources(false);
    setShowFailedDetails(false);
  }, [submitted, effectiveSearchScope, tab]);

  const metrics = useMemo(() => {
    const matched: { status: CrossSearchSourceStatus; count: number; order: number }[] = [];
    const pending: CrossSearchSourceStatus[] = [];
    const failed: CrossSearchSourceStatus[] = [];
    const empty: CrossSearchSourceStatus[] = [];
    state.statuses.forEach((st, idx) => {
      if (isCrossStatusPending(st.status)) {
        pending.push(st);
      } else if (st.status === "error" || st.status === "cancelled") {
        failed.push(st);
      } else {
        const count = crossVisibleCounts.bySource.get(st.sourceId) ?? 0;
        if (count > 0) matched.push({ status: st, count, order: idx });
        else empty.push(st);
      }
    });
    matched.sort((a, b) => (b.count - a.count) || (a.order - b.order));
    const total = state.statuses.length;
    const finished = total - pending.length;
    const progress = total > 0 ? Math.min(1, finished / total) : 0;
    return { matched, pending, failed, empty, total, finished, progress };
  }, [state.statuses, crossVisibleCounts.bySource]);

  const statusBySourceId = useMemo(
    () => new Map(state.statuses.map((st) => [st.sourceId, st])),
    [state.statuses],
  );

  const canGroupView = resultSourceFilter === "all" && metrics.matched.length > 0;
  const effectiveView: CrossSearchViewMode = canGroupView ? viewMode : "grid";
  const emptyRetryVisible = !state.loading && crossScopedCount === 0 && metrics.failed.length > 0;
  const failedDrawerExpanded = metrics.failed.length > 0 && (showFailedDetails || emptyRetryVisible);

  const pillClass = isMobile
    ? "ios-filter-pill is-toolbar-action px-3 text-[12.5px] shrink-0 whitespace-nowrap"
    : "ios-filter-pill is-compact shrink-0 whitespace-nowrap";

  const renderGroupedVideos = (visible: CrossSearchVideoItem[]) => {
    crossShownVideosRef.current = visible;
    if (!visible.length) return null;
    const bySource = new Map<string, CrossSearchVideoItem[]>();
    for (const item of visible) {
      const list = bySource.get(item.sourceId);
      if (list) list.push(item);
      else bySource.set(item.sourceId, [item]);
    }
    const groups = [...bySource.entries()]
      .sort((a, b) => b[1].length - a[1].length);
    return (
      <div className="ios-cross-groups">
        {groups.map(([sourceId, items]) => {
          const st = statusBySourceId.get(sourceId);
          const name = st?.sourceName ?? items[0].sourceName;
          return (
            <section key={sourceId} className="ios-cross-group-section" aria-label={name}>
              <div className="ios-cross-group-head">
                <div className="ios-cross-group-title">
                  <SourceIconBadge
                    source={{ id: sourceId, origins: st?.origins ?? [] }}
                    displayName={name}
                    size="sm"
                  />
                  <span className="truncate font-semibold text-[15px] text-on">{name}</span>
                  <span className="ios-cross-group-count tabular-nums">{items.length}</span>
                </div>
                <Button
                  type="button"
                  className="ios-cross-group-more pressable"
                  onClick={() => onSelectSourceFilter(sourceId)}
                >
                  <span>{tr("common.all")}</span>
                  <IChevR size={14} />
                </Button>
              </div>
              <HorizontalShelf label={name} active={active} itemCount={items.length}>
                {items.map((item) => (
                  <div key={item.key} className="ios-row-card">
                    {renderCrossVideoCardNoTag(item)}
                  </div>
                ))}
              </HorizontalShelf>
            </section>
          );
        })}
      </div>
    );
  };

  const renderGroupedPosts = (visible: CrossSearchPostItem[]) => {
    crossShownPostsRef.current = visible;
    if (!visible.length) return null;
    const bySource = new Map<string, CrossSearchPostItem[]>();
    for (const item of visible) {
      const list = bySource.get(item.sourceId);
      if (list) list.push(item);
      else bySource.set(item.sourceId, [item]);
    }
    const groups = [...bySource.entries()]
      .sort((a, b) => b[1].length - a[1].length);
    return (
      <div className="ios-cross-groups">
        {groups.map(([sourceId, items]) => {
          const st = statusBySourceId.get(sourceId);
          const name = st?.sourceName ?? items[0].sourceName;
          return (
            <section key={sourceId} className="ios-cross-group-section" aria-label={name}>
              <div className="ios-cross-group-head">
                <div className="ios-cross-group-title">
                  <SourceIconBadge
                    source={{ id: sourceId, origins: st?.origins ?? [] }}
                    displayName={name}
                    size="sm"
                  />
                  <span className="truncate font-semibold text-[15px] text-on">{name}</span>
                  <span className="ios-cross-group-count tabular-nums">{items.length}</span>
                </div>
                <Button
                  type="button"
                  className="ios-cross-group-more pressable"
                  onClick={() => onSelectSourceFilter(sourceId)}
                >
                  <span>{tr("common.all")}</span>
                  <IChevR size={14} />
                </Button>
              </div>
              <HorizontalShelf label={name} active={active} itemCount={items.length}>
                {items.map((item) => (
                  <div key={item.key} className="ios-row-card">
                    {renderCrossPostCardNoTag(item)}
                  </div>
                ))}
              </HorizontalShelf>
            </section>
          );
        })}
      </div>
    );
  };

  return (
    <>
      <div className="ios-cross-bar">
        <div className="ios-cross-bar-row">
          <div role="status" className="ios-cross-summary" aria-live="polite">
            {state.loading ? (
              <>
                <Loader className="w-3.5 h-3.5 shrink-0" />
                <span>
                  {crossVisibleCounts.total > 0
                    ? tr("search.crossSourceProgress", metrics.finished, metrics.total, crossVisibleCounts.total)
                    : tr("search.crossSourceSearching", metrics.finished, metrics.total)}
                </span>
              </>
            ) : resultSourceFilter !== "all" ? (
              <span>{tr("search.crossSourceSummary", crossCount, 1)}</span>
            ) : (
              <span>
                {tr("search.crossSourceMatchedSummary", crossCount, metrics.matched.length, metrics.total)}
              </span>
            )}
          </div>
          <div className="ios-cross-actions">
            {state.loading && (
              <Button
                type="button"
                className="ios-cross-action-btn pressable"
                onClick={onStop}
              >
                <IClose size={13} />
                <span>{tr("search.stopSearch")}</span>
              </Button>
            )}
            {metrics.failed.length > 0 && !emptyRetryVisible && (
              <Button
                type="button"
                className="ios-cross-action-btn is-retry pressable"
                onClick={onRetryFailed}
              >
                <IRefresh size={13} />
                <span>{tr("search.retryFailedSources", metrics.failed.length)}</span>
              </Button>
            )}
            {canGroupView && (
              <div className="ios-cross-view-toggle" role="group" aria-label={tr("search.resultLayout")}>
                <Button
                  type="button"
                  aria-label={tr("search.viewGrid")}
                  title={tr("search.viewGrid")}
                  aria-pressed={viewMode === "grid"}
                  className="ios-cross-view-btn"
                  onClick={() => onChangeViewMode("grid")}
                >
                  <IGrid size={14} />
                </Button>
                <Button
                  type="button"
                  aria-label={tr("search.viewGrouped")}
                  title={tr("search.viewGrouped")}
                  aria-pressed={viewMode === "grouped"}
                  className="ios-cross-view-btn"
                  onClick={() => onChangeViewMode("grouped")}
                >
                  <IList size={14} />
                </Button>
              </div>
            )}
          </div>
        </div>
        {state.loading && (
          <div className="ios-cross-progress" aria-hidden="true">
            <div
              className="ios-cross-progress-fill"
              style={{ transform: `scaleX(${Math.max(0.06, metrics.progress)})` }}
            />
          </div>
        )}
      </div>

      {state.statuses.length > 0 && (
        <div
          role="group"
          aria-label={tr("account.filterBySource")}
          data-tab-swipe-ignore=""
          className="ios-cross-sources mb-3 flex items-center gap-1.5 scroll-x pb-0.5"
        >
          <Button
            type="button"
            aria-pressed={resultSourceFilter === "all"}
            onClick={() => onSelectSourceFilter("all")}
            className={pillClass}
          >
            <span>{tr("common.all")}</span>
            <span className="ios-scope-count">{crossVisibleCounts.total}</span>
          </Button>
          {metrics.matched.map(({ status: st, count }) => (
            <Button
              key={st.sourceId}
              type="button"
              aria-pressed={resultSourceFilter === st.sourceId}
              onClick={() => onSelectSourceFilter(resultSourceFilter === st.sourceId ? "all" : st.sourceId)}
              className={pillClass}
            >
              <SourceIconBadge
                source={{ id: st.sourceId, origins: st.origins }}
                displayName={st.sourceName}
                size="xs"
              />
              <span>{st.sourceName}</span>
              <span className="ios-scope-count">{count}</span>
            </Button>
          ))}
          {metrics.pending.length > 0 && metrics.pending.length <= 3 && metrics.pending.map((st) => (
            <span key={st.sourceId} className="ios-cross-pending-chip">
              <Loader className="w-3 h-3 shrink-0" />
              <span>{st.sourceName}</span>
            </span>
          ))}
          {metrics.pending.length > 3 && (
            <span className="ios-cross-pending-chip">
              <Loader className="w-3 h-3 shrink-0" />
              <span>{tr("search.pendingSourcesCount", metrics.pending.length)}</span>
            </span>
          )}
          {metrics.failed.map((st) => (
            <Button
              key={st.sourceId}
              type="button"
              title={st.error || tr("common.retry")}
              onClick={() => onRetrySource(st.sourceId)}
              className={`${pillClass} is-cross-error`}
            >
              <IInfo size={12} />
              <span>{st.sourceName}</span>
            </Button>
          ))}
          {metrics.failed.length > 0 && !emptyRetryVisible && (
            <Button
              type="button"
              aria-expanded={showFailedDetails}
              onClick={() => setShowFailedDetails((prev) => !prev)}
              className={`${pillClass} is-cross-muted`}
            >
              <span>{showFailedDetails ? tr("search.hideErrorDetails") : tr("search.viewErrorDetails")}</span>
            </Button>
          )}
          {metrics.empty.length > 0 && (
            <Button
              type="button"
              aria-expanded={showEmptySources}
              onClick={() => setShowEmptySources((prev) => !prev)}
              className={`${pillClass} is-cross-muted`}
            >
              <span>{tr("search.emptySourcesCount", metrics.empty.length)}</span>
            </Button>
          )}
        </div>
      )}

      {failedDrawerExpanded && (
        <div className="ios-cross-error-drawer mb-3" role="status" aria-label={tr("search.failedSourcesSummary", metrics.failed.length)}>
          {metrics.failed.map((st) => (
            <div key={st.sourceId} className="ios-cross-error-row">
              <div className="ios-cross-error-copy">
                <span className="ios-cross-error-name">{st.sourceName}</span>
                <span className="ios-cross-error-msg">{st.error || tr("search.searchFailed")}</span>
              </div>
              <Button
                type="button"
                className="ios-cross-action-btn is-retry pressable"
                onClick={() => onRetrySource(st.sourceId)}
              >
                <IRefresh size={12} />
                <span>{tr("common.retry")}</span>
              </Button>
            </div>
          ))}
        </div>
      )}

      {showEmptySources && metrics.empty.length > 0 && (
        <div className="ios-cross-empty-drawer mb-3" role="region" aria-label={tr("search.emptySourcesCount", metrics.empty.length)}>
          {metrics.empty.map((st) => (
            <span key={st.sourceId} className="ios-cross-empty-tag">{st.sourceName}</span>
          ))}
        </div>
      )}

      <section aria-label={tr("search.searchResults")} aria-busy={state.loading}>
        {crossScopedCount > 0 ? (
          tab === "post" ? (
            <FilteredContent
              items={crossScopedPosts}
              getTags={getCrossPostTags}
              scopeKey={JSON.stringify(["cross-post", submitted, effectiveSearchScope, resultSourceFilter, effectiveView])}
            >
              {(visible) => {
                if (effectiveView === "grouped") return renderGroupedPosts(visible);
                const ordered = resultSourceFilter === "all" ? interleaveBySource(visible) : visible;
                crossShownPostsRef.current = ordered;
                return ordered.length > 0 ? (
                  <VirtualMediaGrid
                    items={ordered}
                    wide={wide}
                    scopeKey={JSON.stringify(["cross-post", submitted, effectiveSearchScope, resultSourceFilter])}
                    getKey={getCrossPostKey}
                    renderItem={renderCrossPostCard}
                  />
                ) : null;
              }}
            </FilteredContent>
          ) : (
            <FilteredContent
              items={crossScopedVideos}
              getTags={getCrossVideoTags}
              scopeKey={JSON.stringify(["cross-video", submitted, effectiveSearchScope, resultSourceFilter, effectiveView])}
            >
              {(visible) => {
                if (effectiveView === "grouped") return renderGroupedVideos(visible);
                const ordered = resultSourceFilter === "all" ? interleaveBySource(visible) : visible;
                crossShownVideosRef.current = ordered;
                return ordered.length > 0 ? (
                  <VirtualMediaGrid
                    items={ordered}
                    wide={wide}
                    scopeKey={JSON.stringify(["cross-video", submitted, effectiveSearchScope, resultSourceFilter])}
                    getKey={getCrossVideoKey}
                    renderItem={renderCrossVideoCard}
                  />
                ) : null;
              }}
            </FilteredContent>
          )
        ) : state.loading ? (
          <PosterGridSkeleton count={wide ? 10 : 6} wide={wide} />
        ) : (
          <Empty
            icon={<ISearch size={26} />}
            title={tr("search.noMatchingContentFound")}
            sub={tr("search.tryAnotherKeyword")}
            action={metrics.failed.length > 0 ? tr("search.retryFailedSources", metrics.failed.length) : undefined}
            onAction={metrics.failed.length > 0 ? onRetryFailed : undefined}
          />
        )}
      </section>
    </>
  );
});
