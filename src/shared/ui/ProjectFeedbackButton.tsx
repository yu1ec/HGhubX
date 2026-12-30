import { api } from "../api/api";
import { tr } from "../i18n";
import { copyText } from "../lib/clipboard";
import { useToast } from "../model/store";
import { IChevR, IInfo, ISendF } from "./icons";
import { Button } from "./ios/controls";

const FEEDBACK_URLS = {
  issues: "https://github.com/yu1ec/HGhubX/issues",
  telegram: "https://t.me/HGhubX",
} as const;

export default function ProjectFeedbackButton({ channel, className = "" }: {
  channel: keyof typeof FEEDBACK_URLS;
  className?: string;
}) {
  const toast = useToast();
  const issues = channel === "issues";

  const open = async () => {
    const url = FEEDBACK_URLS[channel];
    try {
      await api.openUrl(url);
    } catch {
      try {
        await copyText(url);
        toast(tr("common.linkCopied"), "ok");
      } catch {
        toast(tr("common.copyFailed"), "info");
      }
    }
  };

  return (
    <Button onClick={() => void open()}
      className={`w-full min-h-11 flex items-center gap-2 rounded-(--r-sm) text-left text-on pressable ${className}`}>
      {issues ? <IInfo size={16} className="text-mut shrink-0" /> : <ISendF size={15} className="text-mut shrink-0" />}
      <span className="min-w-0 flex-1 text-[13px]">
        {issues ? tr("shared.troubleImporting") : tr("shared.joinTheTelegramFeedbackGroup")}
      </span>
      {issues ? (
        <>
          <span className="shrink-0 text-[12px] text-mut font-medium">GitHub Issues</span>
          <IChevR size={14} className="text-mut shrink-0" />
        </>
      ) : <span className="shrink-0 text-[12px] text-primary">{tr("shared.open")}</span>}
    </Button>
  );
}
