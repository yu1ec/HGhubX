import { useSyncExternalStore } from "react";
import { tr } from "../../../shared/i18n";
import { IBoltF, IInfo, ISpark } from "../../../shared/ui/icons";
import { SourceSelect } from "../../../shared/ui/SourceSelect";
import { Toggle } from "../../../shared/ui/ui";
import {
  getNativeEngineSnapshot,
  nativePlatform,
  setDecoderMode,
  setPlaybackStatsEnabled,
  setPreference,
  subscribeNativeEngine,
  type DecoderMode,
  type Preference,
} from "./engine";

export function EngineChoice({ tv = false }: { tv?: boolean }) {
  const snap = useSyncExternalStore(
    subscribeNativeEngine,
    getNativeEngineSnapshot,
    getNativeEngineSnapshot,
  );
  const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  const showNativeControls = nativePlatform && inTauri;

  const engineLabel = tr("player.directEngine");
  const engineOptions = [
    { value: "auto", label: tr("player.engineAuto") },
    { value: "native", label: tr("player.engineNative") },
    { value: "web", label: tr("player.engineWeb") },
  ] as const;

  const decoderLabel = tr("player.decoderMode");
  const decoderOptions = [
    { value: "auto", label: tr("player.decoderAuto") },
    { value: "hw-copy", label: tr("player.decoderHwCopy") },
    { value: "sw", label: tr("player.decoderSw") },
  ] as const;

  const statsLabel = tr("player.playbackStats");

  const backendName = snap.capabilities.backend === "mpv"
    ? "libmpv"
    : snap.capabilities.backend === "avplayer"
      ? "AVPlayer"
      : "Media3";
  const showDecoderMode = showNativeControls && snap.capabilities.decoderModes.length > 1;
  const backendHint = snap.capabilities.available
    ? tr("player.engineDetected", backendName)
    : snap.probed
      ? tr("player.engineFallbackWeb")
      : "";

  if (tv) {
    return (
      <>
        {showNativeControls && (
          <>
            <div className="tv-pref-card tv-pref-toggle-row">
              <h3>{engineLabel}</h3>
              <div className="tv-options" role="radiogroup" aria-label={engineLabel} data-tv-region="direct-engine">
                {engineOptions.map(option => (
                  <button
                    key={option.value}
                    role="radio"
                    aria-checked={snap.preference === option.value}
                    data-tv-focus={`direct-engine-${option.value}`}
                    onClick={() => setPreference(option.value as Preference)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="tv-pref-card tv-pref-toggle-row">
              <h3>{decoderLabel}</h3>
              <div className="tv-options" role="radiogroup" aria-label={decoderLabel} data-tv-region="decoder-mode">
                {decoderOptions.map(option => (
                  <button
                    key={option.value}
                    role="radio"
                    aria-checked={snap.decoderMode === option.value}
                    data-tv-focus={`decoder-mode-${option.value}`}
                    onClick={() => setDecoderMode(option.value as DecoderMode)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
          </>
        )}
        <div className="tv-pref-card tv-pref-toggle-row">
          <h3>{statsLabel}</h3>
          <div className="tv-options" role="radiogroup" aria-label={statsLabel} data-tv-region="playback-stats">
            <button
              role="radio"
              aria-checked={!snap.statsOverlay}
              data-tv-focus="playback-stats-off"
              onClick={() => setPlaybackStatsEnabled(false)}
            >
              {tr("common.off")}
            </button>
            <button
              role="radio"
              aria-checked={snap.statsOverlay}
              data-tv-focus="playback-stats-on"
              onClick={() => setPlaybackStatsEnabled(true)}
            >
              {tr("common.on")}
            </button>
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      {showNativeControls && (
        <>
          <div className="ios-settings-row ios-select-row">
            <span className="ios-setting-icon" aria-hidden="true"><IBoltF size={16} /></span>
            <div className="flex-1 min-w-0">
              <div className="text-[14px] text-on">{engineLabel}</div>
              {backendHint && <div className="text-[12px] text-mut">{backendHint}</div>}
            </div>
            <SourceSelect
              inline
              align="end"
              className="ios-select-control"
              label={engineLabel}
              value={snap.preference}
              groups={[{ options: engineOptions }]}
              onChange={(next) => setPreference(next as Preference)}
            />
          </div>
          {showDecoderMode && (
            <div className="ios-settings-row ios-select-row">
              <span className="ios-setting-icon" aria-hidden="true"><ISpark size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{decoderLabel}</div>
                <div className="text-[12px] text-mut">{tr("player.decoderModeDesc")}</div>
              </div>
              <SourceSelect
                inline
                align="end"
                className="ios-select-control"
                label={decoderLabel}
                value={snap.decoderMode}
                groups={[{ options: decoderOptions }]}
                onChange={(next) => setDecoderMode(next as DecoderMode)}
              />
            </div>
          )}
        </>
      )}
      <div className="ios-settings-row">
        <span className="ios-setting-icon" aria-hidden="true"><IInfo size={16} /></span>
        <div className="flex-1 min-w-0">
          <div className="text-[14px] text-on">{statsLabel}</div>
        </div>
        <Toggle desktop on={snap.statsOverlay} onChange={setPlaybackStatsEnabled} label={statsLabel} />
      </div>
    </>
  );
}
