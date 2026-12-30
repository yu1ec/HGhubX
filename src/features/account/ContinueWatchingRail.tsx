import { memo } from "react";
import { isMobile } from "../../shared/api/api";
import type { Detail } from "../../shared/api/types";
import type { WatchProgress } from "../../shared/model/store";
import { tr } from "../../shared/i18n";
import { Button } from "../../shared/ui/ios/controls";
import { Img } from "../../shared/ui/ui";
import { HorizontalShelf } from "../../shared/ui/HorizontalShelf";
import type { CoverAspect } from "../../shared/ui/coverFit";
import { IChevR, IPlayF } from "../../shared/ui/icons";

export type ContinueWatchingItem = {
  row: WatchProgress;
  detail: Detail | undefined;
  ep: number;
  t: number;
  progressText: string;
  pct: number | null;
};

/** Single wide resume card or horizontal continue-watching rail for Profile. */
export const ContinueWatchingRail = memo(function ContinueWatchingRail({
  items,
  active,
  compactDesktop,
  coverRefreshTick,
  coverFailedKeys,
  coverAspects,
  onOpen,
  onCoverDimensions,
  onCoverError,
}: {
  items: readonly ContinueWatchingItem[];
  active: boolean;
  compactDesktop: boolean;
  coverRefreshTick: number;
  coverFailedKeys: Readonly<Record<string, true>>;
  coverAspects: Readonly<Record<string, CoverAspect>>;
  onOpen: (item: ContinueWatchingItem) => void;
  onCoverDimensions: (coverKey: string, w: number, h: number) => void;
  onCoverError: (id: number, coverUrl: string, coverKey: string) => void;
}) {
  if (!items.length) return null;

  const renderCard = (item: ContinueWatchingItem, mode: "single" | "rail") => {
    const coverUrl = item.detail?.cover?.trim() || "";
    const coverKey = coverUrl ? `${item.row.id}:${coverUrl}:${coverRefreshTick}` : "";
    const showCover = Boolean(coverKey) && !coverFailedKeys[coverKey];
    const thumbAspect = coverAspects[coverKey];
    const isSingle = mode === "single";
    return (
      <Button
        key={item.row.id}
        data-card=""
        data-continue-watching=""
        onClick={() => onOpen(item)}
        aria-label={item.detail?.title
          ? `${tr("feed.continueWatching")} ${item.detail.title} ${item.progressText}`
          : `${tr("feed.continueWatching")} ${item.progressText}`}
        className={`continue-card ${isSingle ? "is-single" : "is-rail"} pressable a-rise`}
      >
        <span className="continue-card-thumb" data-thumb-aspect={thumbAspect}>
          {showCover ? (
            <>
              <Img
                key={coverRefreshTick}
                src={coverUrl}
                fallbacks={item.detail?.cover_fallbacks}
                alt=""
                eager
                onDimensions={(w, h) => onCoverDimensions(coverKey, w, h)}
                onError={() => onCoverError(item.row.id, coverUrl, coverKey)}
              />
              <span aria-hidden="true" className="continue-card-play">
                <IPlayF size={12} />
              </span>
            </>
          ) : (
            <span aria-hidden="true" className="continue-card-fallback">
              <IPlayF size={15} />
            </span>
          )}
        </span>
        <span className="continue-card-copy">
          {isSingle && item.detail?.title ? (
            <>
              <span className="continue-card-meta-row">
                <span className="continue-card-tag">{tr("feed.continueWatching")}</span>
                <span aria-hidden="true" className="continue-card-dot">·</span>
                <span className="continue-card-progress">{item.progressText}</span>
              </span>
              <span className="continue-card-title is-single">{item.detail.title}</span>
            </>
          ) : item.detail?.title ? (
            <>
              <span className="continue-card-title">{item.detail.title}</span>
              <span className="continue-card-progress">{item.progressText}</span>
            </>
          ) : (
            <>
              <span className="continue-card-title">{tr("feed.continueWatching")}</span>
              <span className="continue-card-progress">{item.progressText}</span>
            </>
          )}
          {item.pct !== null && (
            <span className="continue-card-bar" aria-hidden="true">
              <span style={{ width: `${item.pct}%` }} />
            </span>
          )}
        </span>
        {isSingle && <IChevR aria-hidden="true" size={16} className="continue-card-chev" />}
      </Button>
    );
  };

  if (items.length === 1) {
    return (
      <div className={`${compactDesktop ? "mt-2.5" : "mt-4"} shrink-0`}>
        {renderCard(items[0], "single")}
      </div>
    );
  }

  return (
    <section
      className={`continue-watching-section ${compactDesktop ? "mt-3" : "mt-4"} shrink-0`}
      aria-label={tr("feed.continueWatching")}
    >
      <div className="continue-watching-head">
        <h2 className="continue-watching-title">{tr("feed.continueWatching")}</h2>
        <span className="continue-watching-count">{items.length}</span>
      </div>
      <HorizontalShelf
        label={tr("feed.continueWatching")}
        active={active}
        itemCount={items.length}
        bleed={isMobile}
        className="continue-watching-shelf"
        railClassName="continue-watching-rail"
      >
        {items.map((item) => renderCard(item, "rail"))}
      </HorizontalShelf>
    </section>
  );
});
