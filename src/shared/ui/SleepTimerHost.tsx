import { useEffect } from "react";
import { tr } from "../i18n";
import { useToast } from "../model/store";
import {
  SLEEP_TIMER_FIRED_EVENT,
  SLEEP_TIMER_WARN_EVENT,
  type SleepTimerFiredDetail,
  type SleepTimerWarnDetail,
} from "../model/sleepTimer";

/** Listens for global sleep-timer warnings and triggers across all pages of the standard app. */
export default function SleepTimerHost() {
  const toast = useToast();

  useEffect(() => {
    const onWarn = (event: Event) => {
      const detail = (event as CustomEvent<SleepTimerWarnDetail>).detail;
      if (!detail) return;
      const msg = detail.action === "exit"
        ? tr("sleepTimer.warningExit", detail.seconds)
        : detail.action === "background"
          ? tr("sleepTimer.warningBackground", detail.seconds)
          : tr("sleepTimer.warningPause", detail.seconds);
      toast(msg, "info", "sleep-timer");
    };
    const onFired = (event: Event) => {
      const detail = (event as CustomEvent<SleepTimerFiredDetail>).detail;
      const action = detail?.action ?? "pause";
      const msg = action === "exit"
        ? tr("sleepTimer.exitingNow")
        : action === "background"
          ? tr("sleepTimer.backgroundNow")
          : tr("sleepTimer.pausedNow");
      toast(msg, "info", "sleep-timer");
    };
    window.addEventListener(SLEEP_TIMER_WARN_EVENT, onWarn);
    window.addEventListener(SLEEP_TIMER_FIRED_EVENT, onFired);
    return () => {
      window.removeEventListener(SLEEP_TIMER_WARN_EVENT, onWarn);
      window.removeEventListener(SLEEP_TIMER_FIRED_EVENT, onFired);
    };
  }, [toast]);

  return null;
}
