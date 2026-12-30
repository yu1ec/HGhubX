import { useState, type ReactNode } from "react";
import { Button, Input, SegmentedControl, Surface } from "../../shared/ui/ios/controls";
import { Toggle } from "../../shared/ui/ui";
import {
  IBoltF, IClock, IClose, IComment, ICompress, IDanmaku, IExpand, IGlobe, IHeart, IHeartF,
  IList, ILockF, IMoon, IPip, IRefresh, IStar, IStarF, IVertSwap, IVol, IVolMute,
} from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";
import { triggerHaptic } from "../../shared/lib/haptics";
import {
  clampSleepMinutes,
  clearSleepTimer,
  extendSleepTimer,
  formatSleepRemaining,
  setSleepTimerEndOfEpisode,
  setSleepTimerMinutes,
  SLEEP_TIMER_PRESETS,
  useSleepTimer,
} from "../../shared/model/sleepTimer";
import { VIDEO_FITS, videoFitLabel, type VideoFit } from "../playback/videoFit";
import type { ResolvedQualityOption } from "../playback/qualityPolicy";
import { AutoplaySetting } from "../playback/AutoplaySetting";
import { PLAYBACK_RATES } from "../playback/playbackRates";
import { LanHandoffIcon } from "../settings/lan/lanIcons";

type QuickTile = {
  id: string;
  label: string;
  ariaLabel?: string;
  icon: ReactNode;
  active?: boolean;
  tone?: "like" | "gold";
  toggle?: boolean;
  disabled?: boolean;
  busy?: boolean;
  onClick: () => void;
};

export type PlaybackSettingsPanelProps = {
  tracks?: ReactNode;
  showAutoplay?: boolean;
  rate: number;
  onRate: (rate: number) => void;
  preferHevc: boolean;
  onPreferHevc: (on: boolean) => void;
  qualityOptions?: readonly ResolvedQualityOption[];
  activeQualityId?: string | null;
  onSelectQuality?: (option: ResolvedQualityOption) => void;
  videoFit: VideoFit;
  onVideoFit: (fit: VideoFit) => void;
  hasMedia?: boolean;
  playbackDisabled?: boolean;
  muted?: boolean;
  onToggleMuted?: () => void;
  onLock?: () => void;
  collected?: boolean;
  collectPending?: boolean;
  onFav?: () => void | Promise<void>;
  liked?: boolean;
  likePending?: boolean;
  onLike?: () => void | Promise<void>;
  canComments?: boolean;
  onOpenComments?: () => void;
  canSwipeEpisode?: boolean;
  swipeEp?: boolean;
  onToggleSwipe?: () => void;
  canEpisodes?: boolean;
  onOpenEpisodes?: () => void;
  canLines?: boolean;
  onOpenLines?: () => void;
  onReplay?: () => void;
  onEnterPip?: () => void;
  fs?: boolean;
  fullscreenHidden?: boolean;
  onToggleFullscreen?: () => void;
  onOpenHandoff?: () => void;
  danmakuOn?: boolean;
  onOpenDanmaku?: () => void;
  onClose: () => void;
};

export function PlaybackSettingsPanel({
  tracks, showAutoplay = false, rate, onRate, preferHevc, onPreferHevc, qualityOptions, activeQualityId = null, onSelectQuality, videoFit, onVideoFit,
  hasMedia = true, playbackDisabled = false,
  muted = false, onToggleMuted, onLock,
  collected = false, collectPending = false, onFav,
  liked = false, likePending = false, onLike,
  canComments = false, onOpenComments,
  canSwipeEpisode = false, swipeEp = false, onToggleSwipe,
  canEpisodes = false, onOpenEpisodes,
  canLines = false, onOpenLines,
  onReplay, onEnterPip, fs = false, fullscreenHidden = false, onToggleFullscreen,
  onOpenHandoff, danmakuOn = false, onOpenDanmaku, onClose,
}: PlaybackSettingsPanelProps) {
  const sleep = useSleepTimer();
  const [showCustomSleep, setShowCustomSleep] = useState(false);
  const [customSleepDraft, setCustomSleepDraft] = useState("");
  const tiles: QuickTile[] = [];
  if (canEpisodes && onOpenEpisodes) {
    tiles.push({
      id: "episodePicker",
      label: tr("common.episodes"),
      icon: <IList size={18} />,
      onClick: onOpenEpisodes,
    });
  }
  if (canSwipeEpisode && onToggleSwipe) {
    tiles.push({
      id: "swipeEpisode",
      label: tr("feed.swipeEp"),
      ariaLabel: swipeEp ? tr("feed.disableEpisodeSwipe") : tr("feed.enableEpisodeSwipe"),
      icon: <IVertSwap size={18} />,
      active: swipeEp,
      toggle: true,
      disabled: playbackDisabled,
      onClick: onToggleSwipe,
    });
  }
  if (hasMedia && !playbackDisabled && onReplay) {
    tiles.push({
      id: "replay",
      label: tr("feed.replayEpisode"),
      icon: <IRefresh size={18} />,
      onClick: onReplay,
    });
  }
  if (hasMedia && onToggleMuted) {
    tiles.push({
      id: "mute",
      label: muted ? tr("feed.unmute") : tr("common.mute"),
      icon: muted ? <IVolMute size={18} /> : <IVol size={18} />,
      active: muted,
      toggle: true,
      disabled: playbackDisabled,
      onClick: onToggleMuted,
    });
  }
  if (canLines && onOpenLines) {
    tiles.push({
      id: "lines",
      label: tr("common.switchLine"),
      icon: <IGlobe size={18} />,
      onClick: onOpenLines,
    });
  }
  if (hasMedia && !playbackDisabled && onOpenDanmaku) {
    tiles.push({
      id: "danmaku",
      label: tr("danmaku.title"),
      icon: <IDanmaku size={18} />,
      active: danmakuOn,
      toggle: true,
      onClick: onOpenDanmaku,
    });
  }
  if (hasMedia && !playbackDisabled && onEnterPip) {
    tiles.push({
      id: "pip",
      label: tr("player.pip"),
      icon: <IPip size={18} />,
      onClick: onEnterPip,
    });
  }
  if (hasMedia && !playbackDisabled && onLock) {
    tiles.push({
      id: "lockControls",
      label: tr("feed.lockScreen"),
      icon: <ILockF size={18} />,
      onClick: onLock,
    });
  }
  if (fullscreenHidden && hasMedia && !playbackDisabled && onToggleFullscreen) {
    tiles.push({
      id: "fullscreen",
      label: fs ? tr("feed.exitFullscreen") : tr("common.fullscreen"),
      icon: fs ? <ICompress size={18} /> : <IExpand size={18} />,
      onClick: onToggleFullscreen,
    });
  }
  if (fs && onLike) {
    tiles.push({
      id: "like",
      label: liked ? tr("feed.liked") : tr("common.likes"),
      ariaLabel: tr("common.likes"),
      icon: liked ? <IHeartF size={18} /> : <IHeart size={18} />,
      active: liked,
      tone: "like",
      toggle: true,
      disabled: likePending,
      busy: likePending,
      onClick: () => { void onLike(); },
    });
  }
  if (fs && onFav) {
    tiles.push({
      id: "favorite",
      label: collected ? tr("feed.savedToFavorites") : tr("common.favorites"),
      icon: collected ? <IStarF size={18} /> : <IStar size={18} />,
      active: collected,
      tone: "gold",
      toggle: true,
      disabled: collectPending,
      busy: collectPending,
      onClick: () => { void onFav(); },
    });
  }
  if (fs && canComments && onOpenComments) {
    tiles.push({
      id: "comments",
      label: tr("common.comments"),
      icon: <IComment size={18} />,
      onClick: onOpenComments,
    });
  }

  return <div className="playback-settings-sheet" data-sheet-body="">
    <header className="playback-settings-header">
      <h2>{tr("feed.playbackSettings")}</h2>
      <Button aria-label={tr("feed.closePlaybackSettings")} className="ios-icon-button" onClick={onClose}><IClose size={18} /></Button>
    </header>
    <div className="playback-settings-list">
      {tiles.length > 0 && (
        <div className="playback-quick-grid" data-tile-count={tiles.length} role="group" aria-label={tr("feed.quickActions")}>
          {tiles.map(tile => (
            <Button
              key={tile.id}
              type="button"
              data-quick-action={tile.id}
              disabled={tile.disabled}
              aria-busy={tile.busy}
              aria-pressed={tile.toggle ? tile.active : undefined}
              aria-label={tile.ariaLabel ?? tile.label}
              onClick={tile.onClick}
              className={`playback-quick-tile pressable${tile.active ? " is-on" : ""}${tile.tone ? ` is-${tile.tone}` : ""}`}
            >
              <span className="playback-quick-tile-icon" aria-hidden="true">{tile.icon}</span>
              <span className="playback-quick-tile-label">{tile.label}</span>
            </Button>
          ))}
        </div>
      )}
      {hasMedia && (
        <Surface className="ios-setting-group playback-settings-group">
          {qualityOptions && qualityOptions.length >= 2 && onSelectQuality && (
            <div className="ios-settings-row playback-setting-row playback-setting-rate-row">
              <span className="ios-setting-icon"><IBoltF size={16} /></span>
              <div className="playback-setting-copy flex-1 min-w-0">
                <div className="playback-setting-title text-[14px] text-on">{tr("player.quality")}</div>
              </div>
              <div className="playback-setting-qualities scroll-x" role="group" aria-label={tr("player.quality")}>
                <div className="ios-segmented-items playback-quality-pills">
                  {qualityOptions.map((opt) => {
                    const active = opt.id === activeQualityId;
                    const showBadge = Boolean(opt.badge && opt.badge !== opt.label);
                    return (
                      <Button
                        key={opt.id}
                        type="button"
                        className={`playback-rate-pill playback-quality-pill pressable${active ? " is-active" : ""}`}
                        aria-pressed={active}
                        aria-label={tr("feed.currentQuality", opt.label)}
                        onClick={() => {
                          triggerHaptic("tap");
                          onSelectQuality(opt);
                        }}
                      >
                        <span>{opt.label}</span>
                        {showBadge && <span className="playback-quality-pill-badge">{opt.badge}</span>}
                      </Button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
          <div className="ios-settings-row playback-setting-row">
            <span className="ios-setting-icon"><IBoltF size={16} /></span>
            <div className="playback-setting-copy flex-1 min-w-0">
              <div className="playback-setting-title text-[14px] text-on">{tr("feed.preferHd")}</div>
              <div className="playback-setting-desc text-[12px] text-mut">{tr("feed.preferHdWhenEnabledDefaultTo")}</div>
            </div>
            <Toggle desktop on={preferHevc} onChange={onPreferHevc} label={tr("feed.preferHd")} />
          </div>
          <div className="ios-settings-row playback-setting-row playback-setting-fit-row">
            <span className="ios-setting-icon"><IExpand size={16} /></span>
            <div className="playback-setting-title text-[14px] text-on">{tr("feed.aspectFit")}</div>
            <SegmentedControl className="playback-setting-size" aria-label={tr("feed.aspectFit")} activeIndex={VIDEO_FITS.indexOf(videoFit)}>
              {VIDEO_FITS.map(value => (
                <Button key={value} aria-pressed={videoFit === value} onClick={() => onVideoFit(value)}>{videoFitLabel(value)}</Button>
              ))}
            </SegmentedControl>
          </div>
          {showAutoplay && <AutoplaySetting inPlayer />}
          {tracks}
          <div className="ios-settings-row playback-setting-row playback-setting-rate-row">
            <span className="ios-setting-icon"><IClock size={16} /></span>
            <div className="playback-setting-copy flex-1 min-w-0">
              <div className="playback-setting-title text-[14px] text-on">{tr("common.speed")}</div>
            </div>
            <div className="playback-setting-rates scroll-x" role="group" aria-label={tr("feed.playbackSpeed")}>
              <div className="ios-segmented-items playback-rate-pills">
                {PLAYBACK_RATES.map(value => (
                  <Button key={value} type="button"
                    className={`playback-rate-pill pressable${rate === value ? " is-active" : ""}`}
                    aria-pressed={rate === value} aria-label={tr("feed.speedX", value)} onClick={() => onRate(value)}>
                    {value}×
                  </Button>
                ))}
              </div>
            </div>
          </div>
          <div className="ios-settings-row playback-setting-row playback-setting-rate-row playback-setting-sleep-row">
            <span className="ios-setting-icon"><IMoon size={16} /></span>
            <div className="playback-setting-copy flex-1 min-w-0">
              <div className="flex items-center justify-between gap-2 min-w-0">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="playback-setting-title text-[14px] text-on">{tr("sleepTimer.title")}</span>
                  {sleep.mode !== "off" && (
                    <span className="sleep-timer-live-pill">
                      {sleep.mode === "countdown" ? formatSleepRemaining(sleep.remainingMs) : tr("sleepTimer.afterEpisodeShort")}
                    </span>
                  )}
                </div>
                {sleep.mode === "countdown" && (
                  <Button
                    type="button"
                    className="playback-sleep-extend pressable"
                    onClick={() => {
                      triggerHaptic("tap");
                      extendSleepTimer(15);
                    }}
                  >
                    {tr("sleepTimer.extend15")}
                  </Button>
                )}
              </div>
            </div>
            <div className="playback-setting-sleep scroll-x" role="group" aria-label={tr("sleepTimer.title")}>
              <div className="ios-segmented-items playback-sleep-pills">
                <Button
                  type="button"
                  className={`playback-sleep-pill pressable${sleep.mode === "off" ? " is-active" : ""}`}
                  aria-pressed={sleep.mode === "off"}
                  onClick={() => {
                    triggerHaptic("tap");
                    clearSleepTimer();
                    setShowCustomSleep(false);
                  }}
                >
                  {tr("common.off")}
                </Button>
                <Button
                  type="button"
                  className={`playback-sleep-pill pressable${sleep.mode === "episode" ? " is-active" : ""}`}
                  aria-pressed={sleep.mode === "episode"}
                  onClick={() => {
                    triggerHaptic("tap");
                    setSleepTimerEndOfEpisode();
                    setShowCustomSleep(false);
                  }}
                >
                  {tr("sleepTimer.afterEpisodeShort")}
                </Button>
                {SLEEP_TIMER_PRESETS.map((mins) => {
                  const active = sleep.mode === "countdown" && sleep.durationMinutes === mins;
                  return (
                    <Button
                      key={mins}
                      type="button"
                      className={`playback-sleep-pill pressable${active ? " is-active" : ""}`}
                      aria-pressed={active}
                      aria-label={tr("sleepTimer.minutes", mins)}
                      onClick={() => {
                        triggerHaptic("tap");
                        setSleepTimerMinutes(mins);
                        setShowCustomSleep(false);
                      }}
                    >
                      {tr("sleepTimer.minutesShort", mins)}
                    </Button>
                  );
                })}
                <Button
                  type="button"
                  className={`playback-sleep-pill pressable${showCustomSleep || (sleep.mode === "countdown" && !(SLEEP_TIMER_PRESETS as readonly number[]).includes(sleep.durationMinutes)) ? " is-active" : ""}`}
                  aria-pressed={showCustomSleep}
                  onClick={() => {
                    triggerHaptic("tap");
                    setShowCustomSleep((prev) => !prev);
                  }}
                >
                  {tr("sleepTimer.custom")}
                </Button>
              </div>
            </div>
            {showCustomSleep && (
              <div className="playback-sleep-custom-row">
                <Input
                  type="text"
                  inputMode="numeric"
                  aria-label={tr("sleepTimer.custom")}
                  placeholder={tr("sleepTimer.customPlaceholder")}
                  value={customSleepDraft}
                  onChange={(e) => setCustomSleepDraft(e.target.value.replace(/[^\d]/g, "").slice(0, 3))}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      const mins = Number(customSleepDraft.trim());
                      if (Number.isFinite(mins) && mins >= 1) {
                        triggerHaptic("tap");
                        setSleepTimerMinutes(clampSleepMinutes(mins));
                        setCustomSleepDraft("");
                        setShowCustomSleep(false);
                      }
                    }
                  }}
                  className="flex-1 min-w-0"
                />
                <Button
                  type="button"
                  variant="primary"
                  disabled={!customSleepDraft.trim() || Number(customSleepDraft.trim()) < 1}
                  onClick={() => {
                    const mins = Number(customSleepDraft.trim());
                    if (!Number.isFinite(mins) || mins < 1) return;
                    triggerHaptic("tap");
                    setSleepTimerMinutes(clampSleepMinutes(mins));
                    setCustomSleepDraft("");
                    setShowCustomSleep(false);
                  }}
                  className="min-h-10 px-4 text-[13px] font-semibold shrink-0"
                >
                  {tr("sleepTimer.apply")}
                </Button>
              </div>
            )}
          </div>
        </Surface>
      )}
      {onOpenHandoff && (
        <Button type="button" onClick={onOpenHandoff} className="playback-handoff-btn pressable">
          <LanHandoffIcon size={16} />
          <span>{tr("lan.handoffTitle")}</span>
        </Button>
      )}
    </div>
  </div>;
}
