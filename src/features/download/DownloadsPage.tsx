import { useCallback, useEffect, useRef, useState } from "react";
import { api, isAndroid, isMobile } from "../../shared/api/api";
import { formatUserError } from "../../shared/api/errorFormat";
import type { VideoDownloads } from "../../shared/api/types";
import { tr, trDynamic } from "../../shared/i18n";
import { triggerHaptic } from "../../shared/lib/haptics";
import { Button, SegmentedControl } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { IClose, IRefresh } from "../../shared/ui/icons";
import { useNavigationActions, useToast } from "../../shared/model/store";
import { dismissDownloadTask, downloadTaskPercent, startDownloadTask, useDownloadTasks } from "./downloadTasks";
import { DownloadProgressBar } from "./DownloadPanel";

const PULL_REFRESHING_HEIGHT = 40;
const PULL_TRIGGER_HEIGHT = 50;
const PULL_MAX_HEIGHT = 88;
const PULL_DAMPING_DISTANCE = 100;

export const DOWNLOADS_CHANGED_EVENT = "hg:downloads-changed";

export function notifyDownloadsChanged() {
  window.dispatchEvent(new Event(DOWNLOADS_CHANGED_EVENT));
}

export function DownloadsPage({ onClose, active = true }: { onClose: () => void; active?: boolean }) {
  const toast = useToast();
  const { push } = useNavigationActions();
  const tasks = useDownloadTasks();
  const [list, setList] = useState<VideoDownloads[] | null>(null);
  const [error, setError] = useState("");
  const [pickedTab, setPickedTab] = useState<"tasks" | "downloaded" | null>(null);
  const [pull, setPull] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const refreshingRef = useRef(false);
  const refresh = useCallback(async () => {
    refreshingRef.current = true;
    setRefreshing(true);
    try {
      setList(await api.downloadList());
      setError("");
    } catch (e) {
      setError(formatUserError(e));
    } finally {
      refreshingRef.current = false;
      setRefreshing(false);
      setPull(0);
    }
  }, []);
  useEffect(() => { if (active) void refresh(); }, [active, refresh]);
  useEffect(() => {
    const onChanged = () => { void refresh(); };
    window.addEventListener(DOWNLOADS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(DOWNLOADS_CHANGED_EVENT, onChanged);
  }, [refresh]);
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !isMobile) return;
    let tracking = false;
    let startX = 0;
    let startY = 0;
    let current = 0;
    const setVisual = (value: number) => { current = value; setPull(value); };
    const onStart = (event: TouchEvent) => {
      if (refreshingRef.current || event.touches.length !== 1 || scroller.scrollTop > 1) {
        tracking = false;
        return;
      }
      tracking = true;
      startX = event.touches[0].clientX;
      startY = event.touches[0].clientY;
      current = 0;
    };
    const onMove = (event: TouchEvent) => {
      if (!tracking) return;
      const dx = event.touches[0].clientX - startX;
      const dy = event.touches[0].clientY - startY;
      if (scroller.scrollTop > 1) {
        tracking = false;
        setVisual(0);
        return;
      }
      if (current === 0 && (dy <= 0 || Math.abs(dx) > Math.abs(dy))) {
        tracking = false;
        return;
      }
      if (dy <= 0) {
        setVisual(0);
        return;
      }
      if (dy > 8) {
        if (event.cancelable) event.preventDefault();
        const next = Math.min(PULL_MAX_HEIGHT, PULL_MAX_HEIGHT * (1 - Math.exp(-(dy - 8) / PULL_DAMPING_DISTANCE)));
        if (next >= PULL_TRIGGER_HEIGHT && current < PULL_TRIGGER_HEIGHT) triggerHaptic("tap");
        setVisual(next);
      }
    };
    const finish = (cancelled: boolean) => {
      if (!tracking) return;
      tracking = false;
      if (!cancelled && current >= PULL_TRIGGER_HEIGHT) void refresh();
      else setVisual(0);
    };
    const onEnd = () => finish(false);
    const onCancel = () => finish(true);
    scroller.addEventListener("touchstart", onStart, { passive: true });
    scroller.addEventListener("touchmove", onMove, { passive: false });
    scroller.addEventListener("touchend", onEnd);
    scroller.addEventListener("touchcancel", onCancel);
    return () => {
      scroller.removeEventListener("touchstart", onStart);
      scroller.removeEventListener("touchmove", onMove);
      scroller.removeEventListener("touchend", onEnd);
      scroller.removeEventListener("touchcancel", onCancel);
    };
  }, [refresh]);

  const revealMerged = async (path: string) => {
    try {
      if (isAndroid) {
        const bridge = (window as Window & { __HG_DOWNLOAD__?: { revealFile?: (path: string) => string } }).__HG_DOWNLOAD__;
        if (!bridge || typeof bridge.revealFile !== "function") {
          toast(tr("error.downloadRevealFailed"));
          return;
        }
        // Chromium JavaBridge 要求方法留在注入对象上调用。
        if (bridge.revealFile(path) !== "ok") toast(tr("error.downloadRevealFailed"));
        return;
      }
      await api.downloadReveal(path);
    } catch (e) {
      toast(formatUserError(e));
    }
  };

  const openVideo = (videoId: number, title: string, ep?: number | null) => {
    onClose();
    push({ kind: "feed", videoIds: [videoId], index: 0, title: title || tr("download.video", videoId), startEp: ep ?? undefined });
  };
  const exportSingle = async (videoId: number, title: string, ep: number) => {
    try {
      const mergeDir = await api.downloadMergeDir();
      if (mergeDir.custom && isAndroid) {
        const bridge = (window as Window & { __HG_DOWNLOAD__?: { hasStorageAccess?: () => boolean; requestStorageAccess?: () => boolean } }).__HG_DOWNLOAD__;
        if (bridge && typeof bridge.hasStorageAccess === "function" && !bridge.hasStorageAccess()) {
          try { bridge.requestStorageAccess?.(); } catch { /* 权限页打不开时仍提示用户 */ }
          toast(tr("error.downloadMergeDirNeedStorage"));
          return;
        }
      }
      await startDownloadTask("merge", videoId, title || String(videoId), [ep]);
      await refresh();
    } catch (e) {
      toast(formatUserError(e));
    }
  };
  const singleReadyEp = (videoId: number, eps: number[]) => {
    if (eps.length !== 1) return null;
    const rec = list?.find((item) => item.videoId === videoId)?.episodes[eps[0]];
    return rec?.path && !rec.mergedInto ? rec.ep : null;
  };
  const pullReady = pull >= PULL_TRIGGER_HEIGHT;
  // 用户未手动切栏前跟随任务有无，兼容异步恢复的任务。
  const tab = pickedTab ?? (tasks.length ? "tasks" : "downloaded");
  const tabs = [
    ["tasks", tr("download.tasksTitle"), error && !tasks.length ? null : tasks.length],
    ["downloaded", tr("download.downloadedBadge"), list?.length ?? null],
  ] as const;
  return (
    <div className="absolute inset-0 bg-bg flex flex-col z-20">
      <div className="shrink-0 flex items-center gap-2 px-4 py-2 min-h-[52px]" style={{ paddingTop: "calc(var(--sat, 0px) + 8px)" }}>
        <span className="text-[14px] font-bold text-on">{tr("download.libraryTitle")}</span>
        {!isMobile && (
          <Button onClick={() => void refresh()} disabled={refreshing} aria-label={tr("common.refresh")}
            className="ml-auto ios-icon-button">
            {refreshing ? <Loader className="w-4 h-4" /> : <IRefresh size={15} />}
          </Button>
        )}
        <Button onClick={onClose} aria-label={tr("common.close")} className={`${isMobile ? "ml-auto" : ""} ios-icon-button`}><IClose size={15} /></Button>
      </div>
      <div className="shrink-0 px-4 pb-2">
        <SegmentedControl className={isMobile ? "" : "is-compact"} aria-label={tr("download.libraryTitle")} activeIndex={tab === "tasks" ? 0 : 1}>
          {tabs.map(([key, label, count]) => (
            <Button key={key} aria-pressed={tab === key} onClick={() => {
              setPickedTab(key);
              if (key !== tab && scrollerRef.current) scrollerRef.current.scrollTop = 0;
            }}>
              <span>{label}{count != null && <> <span className="text-[12px] opacity-80 tabular-nums">{count}</span></>}</span>
            </Button>
          ))}
        </SegmentedControl>
      </div>
      <div ref={scrollerRef} className="flex-1 min-h-0 scroll-y px-4 pb-4" style={{ touchAction: "pan-y" }}>
        {isMobile && (
          <div
            role={refreshing || pull > 0 ? "status" : undefined}
            aria-hidden={!(refreshing || pull > 0) || undefined}
            className="flex items-center justify-center gap-2 text-[12px] text-mut overflow-hidden"
            style={{ height: refreshing ? PULL_REFRESHING_HEIGHT : pull }}
          >
            {refreshing ? <Loader className="w-4 h-4" /> : <IRefresh size={14} className={pullReady ? "text-primary rotate-180" : ""} />}
            <span>{refreshing ? tr("account.refreshing") : pullReady ? tr("account.releaseToRefresh") : tr("account.pullDownToRefresh")}</span>
          </div>
        )}
        {error && <div className="text-[12px] text-red-500 py-2">{error}</div>}
        {tab === "tasks" && tasks.length > 0 && (
          <div className="pb-1">
            {tasks.map((task) => {
              const percent = downloadTaskPercent(task);
              const ep = task.progress?.ep ?? task.eps[0] ?? null;
              const exportEp = task.kind === "download" && !task.running ? singleReadyEp(task.videoId, task.eps) : null;
              const label = !task.running
                ? (task.kind === "download" ? tr("download.pausedEp", ep ?? 0) : tr("download.paused"))
                : task.kind === "download"
                  ? tr("download.downloadingEp", ep ?? 0)
                  : tr("download.merging");
              return (
                <div key={task.id} className="py-3 border-b border-s3">
                  <Button onClick={() => openVideo(task.videoId, task.title, ep)}
                    className="w-full text-left pressable">
                    <div className="text-[14px] font-semibold text-on">{task.title || tr("download.video", task.videoId)}</div>
                    <div className="text-[12px] text-mut tabular-nums mt-0.5">
                      {task.error ? trDynamic(task.error) : `${label}${percent != null ? ` ${percent.toFixed(0)}%` : ""}`}
                    </div>
                  </Button>
                  {task.running && !task.error && <div className="mt-2"><DownloadProgressBar percent={percent} label={tr("download.progressLabel")} /></div>}
                  <div className="flex items-center gap-3 mt-2">
                    {!task.running && (
                      <Button onClick={() => void startDownloadTask(task.kind, task.videoId, task.title, task.eps, true).catch((e) => toast(formatUserError(e)))}
                        className="text-[12px] text-primary pressable">{tr("download.resume")}</Button>
                    )}
                    <Button onClick={() => openVideo(task.videoId, task.title, ep)}
                      className="text-[12px] text-primary pressable">{tr("download.openVideo")}</Button>
                    {exportEp != null && (
                      <Button onClick={() => void exportSingle(task.videoId, task.title, exportEp)}
                        className="text-[12px] text-primary pressable">{tr("download.exportToMergeDir")}</Button>
                    )}
                    {!task.running && (
                      <Button onClick={() => void dismissDownloadTask(task.id)}
                        className="text-[12px] text-mut pressable">{tr("common.remove")}</Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {list !== null && !error && !(tab === "tasks" ? tasks : list).length && (
          <div className="text-center text-[12px] text-dim py-8">{tab === "tasks" ? tr("download.tasksEmpty") : tr("download.libraryEmpty")}</div>
        )}
        {tab === "downloaded" && list?.map((v) => {
          const latest = v.merged[v.merged.length - 1];
          const eps = Object.values(v.episodes);
          const downloaded = eps.filter((e) => e.path);
          const single = downloaded.length === 1 ? downloaded[0] : null;
          const busy = tasks.some((task) => task.videoId === v.videoId);
          return (
            <div key={v.videoId} className="py-3 border-b border-s3">
              <div className="text-[14px] font-semibold text-on">{v.title || tr("download.video", v.videoId)}</div>
              <div className="text-[12px] text-mut tabular-nums mt-0.5">
                {tr("download.episodesDownloaded", downloaded.length, eps.length)}
                {latest ? ` · ${tr("download.mergedRange", latest.eps[0], latest.eps[latest.eps.length - 1])}` : ""}
              </div>
              {latest && (
                <div className="flex items-center gap-3 mt-2">
                  <Button onClick={() => void revealMerged(latest.path)}
                    className="text-[12px] text-primary pressable">{tr("download.revealMerged")}</Button>
                </div>
              )}
              <div className="flex items-center gap-3 mt-2">
                {single && !single.mergedInto && !busy && (
                  <Button onClick={() => void exportSingle(v.videoId, v.title, single.ep)}
                    className="text-[12px] text-primary pressable">{tr("download.exportToMergeDir")}</Button>
                )}
                <Button onClick={() => void api.downloadDelete(v.videoId, null).then(() => { notifyDownloadsChanged(); return refresh(); }).catch((e) => toast(formatUserError(e)))}
                  className="text-[12px] text-red-500 pressable">{tr("download.deleteAll")}</Button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
