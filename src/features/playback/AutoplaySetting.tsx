import { tr } from "../../shared/i18n";
import { usePreferences, type AutoplayMode } from "../../shared/model/store";
import { Button, SegmentedControl } from "../../shared/ui/ios/controls";
import { INext } from "../../shared/ui/icons";

export function AutoplaySetting({ inPlayer = false }: { inPlayer?: boolean }) {
  const { autoplayMode, setAutoplayMode } = usePreferences();
  const choices: [AutoplayMode, string][] = [
    ["off", tr("feed.autoplay.off")],
    ["series", tr("feed.autoplay.series")],
    ["playlist", tr("feed.autoplay.playlist")],
  ];
  const title = tr("feed.autoplay.title");
  return (
    <div className={inPlayer ? "ios-settings-row playback-setting-row playback-setting-fit-row" : "ios-settings-row flex-wrap"}>
      <span className="ios-setting-icon" aria-hidden="true"><INext size={16} /></span>
      <span className={inPlayer ? "playback-setting-title text-[14px] text-on whitespace-nowrap" : "playback-setting-title flex-1 text-[14px] text-on whitespace-nowrap"}>{title}</span>
      <SegmentedControl className={inPlayer ? "playback-setting-size" : "w-full"} aria-label={title}
        activeIndex={choices.findIndex(([value]) => value === autoplayMode)}>
        {choices.map(([value, label]) => (
          <Button key={value} type="button" aria-pressed={autoplayMode === value} onClick={() => setAutoplayMode(value)}>
            {label}
          </Button>
        ))}
      </SegmentedControl>
    </div>
  );
}
