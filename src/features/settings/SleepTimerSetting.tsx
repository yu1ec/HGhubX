import { useState } from "react";
import { isMobile } from "../../shared/api/api";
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
  sleepTimerActionKind,
  useSleepTimer,
} from "../../shared/model/sleepTimer";
import { useToast } from "../../shared/model/store";
import { IMoon } from "../../shared/ui/icons";
import { Button, Input } from "../../shared/ui/ios/controls";

export function describeSleepTimerStatus(
  sleep: ReturnType<typeof useSleepTimer>,
): string {
  const action = sleepTimerActionKind();
  if (sleep.mode === "countdown") {
    const rem = formatSleepRemaining(sleep.remainingMs);
    return action === "exit"
      ? tr("sleepTimer.remainingExit", rem)
      : action === "background"
        ? tr("sleepTimer.remainingBackground", rem)
        : tr("sleepTimer.remainingPause", rem);
  }
  if (sleep.mode === "episode") {
    return action === "exit"
      ? tr("sleepTimer.afterEpisodeExit")
      : action === "background"
        ? tr("sleepTimer.afterEpisodeBackground")
        : tr("sleepTimer.afterEpisodePause");
  }
  return action === "exit"
    ? tr("sleepTimer.descExit")
    : action === "background"
      ? tr("sleepTimer.descBackground")
      : tr("sleepTimer.descPause");
}

export default function SleepTimerSetting() {
  const sleep = useSleepTimer();
  const toast = useToast();
  const [customDraft, setCustomDraft] = useState("");
  const [showCustom, setShowCustom] = useState(false);

  const pickOff = () => {
    triggerHaptic("tap");
    clearSleepTimer();
    setShowCustom(false);
    toast(tr("sleepTimer.cancelled"), "info", "sleep-timer");
  };

  const pickEpisode = () => {
    triggerHaptic("tap");
    setSleepTimerEndOfEpisode();
    setShowCustom(false);
    toast(tr("sleepTimer.setEpisode"), "ok", "sleep-timer");
  };

  const pickMinutes = (mins: number) => {
    triggerHaptic("tap");
    const clamped = clampSleepMinutes(mins);
    setSleepTimerMinutes(clamped);
    setShowCustom(false);
    toast(tr("sleepTimer.setMinutes", clamped), "ok", "sleep-timer");
  };

  const handleExtend = () => {
    triggerHaptic("tap");
    const next = extendSleepTimer(15);
    toast(tr("sleepTimer.extended", formatSleepRemaining(next.remainingMs)), "ok", "sleep-timer");
  };

  const commitCustom = () => {
    const parsed = Number(customDraft.trim());
    if (!Number.isFinite(parsed) || parsed < 1) return;
    pickMinutes(parsed);
    setCustomDraft("");
  };

  const activePreset = sleep.mode === "countdown" && (SLEEP_TIMER_PRESETS as readonly number[]).includes(sleep.durationMinutes)
    ? sleep.durationMinutes
    : null;

  return (
    <div className="ios-settings-row flex-wrap sleep-timer-setting-row">
      <span className="ios-setting-icon" aria-hidden="true"><IMoon size={16} /></span>
      <div className="flex-1 min-w-[140px]">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
          <span className="text-[14px] text-on">{tr("sleepTimer.title")}</span>
          {sleep.mode !== "off" && (
            <span className="sleep-timer-live-pill">
              {sleep.mode === "countdown" ? formatSleepRemaining(sleep.remainingMs) : tr("sleepTimer.afterEpisodeShort")}
            </span>
          )}
        </div>
        <div className="text-[12px] text-mut">{describeSleepTimerStatus(sleep)}</div>
      </div>
      {sleep.mode === "countdown" && (
        <Button
          type="button"
          variant="secondary"
          onClick={handleExtend}
          className={isMobile ? "min-h-11 px-3 text-[12px] font-semibold shrink-0" : "min-h-8 px-2.5 text-[12px] font-semibold shrink-0"}
        >
          {tr("sleepTimer.extend15")}
        </Button>
      )}
      <div className="basis-full pt-1 flex flex-wrap items-center gap-1.5" role="group" aria-label={tr("sleepTimer.title")}>
        <Button
          type="button"
          aria-pressed={sleep.mode === "off"}
          onClick={pickOff}
          className={`ios-filter-pill ${isMobile ? "is-toolbar-action" : "!min-h-8 !px-3 !py-1 !text-[12.5px]"}`}
        >
          {tr("common.off")}
        </Button>
        <Button
          type="button"
          aria-pressed={sleep.mode === "episode"}
          onClick={pickEpisode}
          className={`ios-filter-pill ${isMobile ? "is-toolbar-action" : "!min-h-8 !px-3 !py-1 !text-[12.5px]"}`}
        >
          {tr("sleepTimer.afterEpisode")}
        </Button>
        {SLEEP_TIMER_PRESETS.map((mins) => (
          <Button
            key={mins}
            type="button"
            aria-pressed={activePreset === mins}
            onClick={() => pickMinutes(mins)}
            className={`ios-filter-pill ${isMobile ? "is-toolbar-action" : "!min-h-8 !px-3 !py-1 !text-[12.5px]"}`}
          >
            {tr("sleepTimer.minutes", mins)}
          </Button>
        ))}
        <Button
          type="button"
          aria-pressed={showCustom || (sleep.mode === "countdown" && activePreset === null)}
          onClick={() => setShowCustom((prev) => !prev)}
          className={`ios-filter-pill ${isMobile ? "is-toolbar-action" : "!min-h-8 !px-3 !py-1 !text-[12.5px]"}`}
        >
          {tr("sleepTimer.custom")}
        </Button>
      </div>
      {showCustom && (
        <div className="basis-full flex items-center gap-2 pt-1 sleep-timer-custom-row">
          <Input
            type="text"
            inputMode="numeric"
            value={customDraft}
            placeholder={tr("sleepTimer.customPlaceholder")}
            aria-label={tr("sleepTimer.custom")}
            onChange={(e) => setCustomDraft(e.target.value.replace(/[^\d]/g, "").slice(0, 3))}
            onKeyDown={(e) => { if (e.key === "Enter") commitCustom(); }}
            className="flex-1 min-w-0 max-w-[160px]"
          />
          <Button
            type="button"
            variant="primary"
            disabled={!customDraft.trim() || Number(customDraft.trim()) < 1}
            onClick={commitCustom}
            className={isMobile ? "min-h-11 px-4 text-[13px] font-semibold" : "min-h-9 px-3.5 text-[13px] font-semibold"}
          >
            {tr("sleepTimer.apply")}
          </Button>
        </div>
      )}
    </div>
  );
}
