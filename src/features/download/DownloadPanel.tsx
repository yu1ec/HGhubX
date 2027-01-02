import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../../shared/api/api";
import { formatUserError } from "../../shared/api/errorFormat";
import type { Episode, VideoDownloads } from "../../shared/api/types";
import { tr, trDynamic } from "../../shared/i18n";
import { Button } from "../../shared/ui/ios/controls";
import { IClose } from "../../shared/ui/icons";
import { useToast } from "../../shared/model/store";
import { downloadTaskAnyForVideo, downloadTaskPercent, downloadTaskWaitLabel, startDownloadTask, useDownloadTasks } from "./downloadTasks";

function DownloadProgressBar({ percent, label }: { percent: number | null; label: string }) {
  return (
    <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined}
      className="h-1.5 rounded-full bg-s3 overflow-hidden">
      <div className={`h-full bg-primary ${percent == null ? "w-1/3 animate-pulse" : ""}`}
        style={percent == null ? undefined : { width: `${percent}%` }} />
    </div>
  );
}

export function DownloadPanel({ videoId, title, episodes, onClose }: {
  videoId: number; title: string; episodes: Episode[]; onClose: () => void;
}) {
  const toast = useToast();
  const tasks = useDownloadTasks();
  const task = downloadTaskAnyForVideo(videoId) ?? tasks.find((item) => item.videoId === videoId) ?? null;
  const busy = Boolean(task?.running);
  const [entry, setEntry] = useState<VideoDownloads | null>(null);
  const [ffmpeg, setFfmpeg] = useState<string | null | undefined>(undefined);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    try {
      const list = await api.downloadList();
      setEntry(list.find((v) => v.videoId === videoId) ?? null);
    } catch { /* 列表读取失败保留上次状态 */ }
  }, [videoId]);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => { void api.downloadFfmpeg().then(setFfmpeg).catch(() => setFfmpeg(null)); }, []);
  useEffect(() => {
    const onChanged = () => { void refresh(); };
    window.addEventListener("hg:downloads-changed", onChanged);
    return () => window.removeEventListener("hg:downloads-changed", onChanged);
  }, [refresh]);

  const byEp = useMemo(() => new Map(Object.values(entry?.episodes ?? {}).map((r) => [r.ep, r])), [entry]);
  const hasMerged = (entry?.merged.length ?? 0) > 0;
  const toggle = (ep: number) => setSelected((s) => {
    const next = new Set(s);
    if (next.has(ep)) next.delete(ep); else next.add(ep);
    return next;
  });
  const selectAll = () => setSelected(new Set(episodes.map((e) => e.ep_num)));
  const invert = () => setSelected((s) => new Set(episodes.map((e) => e.ep_num).filter((ep) => !s.has(ep))));

  const run = async (kind: "download" | "merge" | "append", eps: number[], resume = false) => {
    if (!eps.length || busy) return;
    setError("");
    try {
      await startDownloadTask(kind, videoId, title || String(videoId), eps, resume);
      await refresh();
    } catch (e) {
      setError(formatUserError(e));
    }
  };

  const unmergedSelected = [...selected].filter((ep) => !byEp.get(ep)?.mergedInto);
  const downloadedSelected = unmergedSelected.filter((ep) => byEp.get(ep)?.path);
  const progress = task?.progress ?? null;
  const percent = task ? downloadTaskPercent(task) : null;
  const waitLabel = task ? downloadTaskWaitLabel(task) : null;
  const progressLabel = task?.queued ? tr("download.queued") : !task?.running
    ? (task?.kind === "download" ? tr("download.pausedEp", progress?.ep ?? task?.eps[0] ?? 0) : tr("download.paused"))
    : waitLabel
      ? waitLabel
      : progress?.phase === "merge" || task?.kind !== "download"
        ? tr("download.merging")
        : tr("download.downloadingEp", progress?.ep ?? task?.eps[0] ?? 0);

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="shrink-0 flex items-center gap-2 px-4 py-2 min-h-[52px]">
        <span className="text-[14px] font-bold text-on">{tr("download.title")}</span>
        <span className="text-[12px] text-mut">{tr("download.selectedCount", selected.size)}</span>
        <Button onClick={onClose} aria-label={tr("common.close")} className="ml-auto ios-icon-button"><IClose size={15} /></Button>
      </div>
      {ffmpeg === null && <div className="shrink-0 px-4 pb-2 text-[12px] text-amber-500">{tr("download.ffmpegMissing")}</div>}
      {hasMerged && (
        <div className="shrink-0 px-4 pb-2 text-[12px] text-mut">
          {tr("download.mergedExists", entry!.merged[entry!.merged.length - 1].eps.length, entry!.merged[entry!.merged.length - 1].eps[0], entry!.merged[entry!.merged.length - 1].eps[entry!.merged[entry!.merged.length - 1].eps.length - 1])}
        </div>
      )}
      <div className="shrink-0 flex items-center gap-2 px-4 pb-2">
        <Button onClick={selectAll} className="ios-filter-pill min-h-[36px] px-3 text-[12px] pressable">{tr("download.selectAll")}</Button>
        <Button onClick={invert} className="ios-filter-pill min-h-[36px] px-3 text-[12px] pressable">{tr("download.invert")}</Button>
        <span className="ml-auto" />
        <Button disabled={!selected.size || busy} onClick={() => void run("download", [...selected])} className="ios-filter-pill min-h-[36px] px-3 text-[12px] pressable">{tr("download.downloadSelected")}</Button>
        {hasMerged
          ? <Button disabled={!downloadedSelected.length || busy} onClick={() => void run("append", downloadedSelected)} className="ios-filter-pill min-h-[36px] px-3 text-[12px] pressable">{tr("download.appendMerge")}</Button>
          : <Button disabled={!downloadedSelected.length || busy} onClick={() => void run("merge", downloadedSelected)} className="ios-filter-pill min-h-[36px] px-3 text-[12px] pressable">{tr("download.mergeSelected")}</Button>}
      </div>
      {task && (
        <div className="shrink-0 px-4 pb-2">
          <div className="text-[12px] text-mut tabular-nums mb-1">
            {progressLabel}{percent != null ? ` ${percent.toFixed(0)}%` : ""}
          </div>
          {!task.queued && <DownloadProgressBar percent={percent} label={tr("download.progressLabel")} />}
          {!busy && (
            <Button onClick={() => void run(task.kind, task.eps, true)}
              className="mt-2 text-[12px] text-primary pressable">{tr("download.resume")}</Button>
          )}
        </div>
      )}
      {(error || task?.error) && <div className="shrink-0 px-4 pb-2 text-[12px] text-red-500">{trDynamic(error || task?.error || "")}</div>}
      <div className="flex-1 min-h-0 scroll-y px-4 pb-4">
        {episodes.map((e) => {
          const rec = byEp.get(e.ep_num);
          const merged = Boolean(rec?.mergedInto);
          const checked = selected.has(e.ep_num);
          return (
            <div key={e.ep_num} className="flex items-center gap-2 py-1.5">
              <Button role="checkbox" aria-checked={checked} onClick={() => toggle(e.ep_num)}
                className={`shrink-0 w-5 h-5 rounded border flex items-center justify-center pressable ${checked ? "bg-primary border-primary text-on-primary" : "border-mut text-transparent"}`}>
                ✓
              </Button>
              <span className="text-[13px] tabular-nums">{tr("common.ep", e.ep_num)}</span>
              {merged && <span className="text-[11px] px-1.5 py-0.5 rounded bg-s3 text-mut">{tr("download.mergedBadge")}</span>}
              {rec?.downloaded && <span className="text-[11px] px-1.5 py-0.5 rounded bg-s3 text-on/80">{tr("download.downloadedBadge")}</span>}
              <span className="ml-auto flex items-center gap-2">
                <Button onClick={() => void api.downloadMark(videoId, e.ep_num, !rec?.downloaded).then(() => { window.dispatchEvent(new Event("hg:downloads-changed")); return refresh(); }).catch((err) => toast(formatUserError(err)))}
                  className="text-[12px] text-mut pressable">{rec?.downloaded ? tr("download.unmarkDownloaded") : tr("download.markDownloaded")}</Button>
                <Button disabled={busy} onClick={() => void run("download", [e.ep_num])}
                  className="text-[12px] text-primary pressable">{rec?.path ? tr("download.redownload") : tr("download.download")}</Button>
              </span>
            </div>
          );
        })}
        {!episodes.length && <div className="text-center text-[12px] text-dim py-8">{tr("feed.noEpisodes")}</div>}
      </div>
    </div>
  );
}

export { DownloadProgressBar };
