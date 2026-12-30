import { useCallback, useEffect, useRef, useState } from "react";
import { api, isAndroid, isMobile } from "../../shared/api/api";
import { formatUserError } from "../../shared/api/errorFormat";
import type { DownloadFollowUp, VideoDownloads } from "../../shared/api/types";
import { tr, trDynamic } from "../../shared/i18n";
import { triggerHaptic } from "../../shared/lib/haptics";
import { Button, SegmentedControl } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { ConfirmDialog } from "../../shared/ui/ui";
import { IClose, IRefresh } from "../../shared/ui/icons";
import { useNavigationActions, useSourceState, useToast } from "../../shared/model/store";
import { dismissDownloadTask, downloadTaskForVideo, downloadTaskPercent, startDownloadTask, useDownloadTasks, type DownloadTask, type DownloadTaskKind } from "./downloadTasks";
import { DownloadProgressBar } from "./DownloadPanel";

const PULL_REFRESHING_HEIGHT = 40;
const PULL_TRIGGER_HEIGHT = 50;
const PULL_MAX_HEIGHT = 88;
const PULL_DAMPING_DISTANCE = 100;

export const DOWNLOADS_CHANGED_EVENT = "hg:downloads-changed";

export function notifyDownloadsChanged() {
  window.dispatchEvent(new Event(DOWNLOADS_CHANGED_EVENT));
}

function taskLabel(task: DownloadTask) {
  if (task.queued) return tr("download.queued");
  const ep = task.progress?.ep ?? task.eps[0] ?? 0;
  if (!task.running) return task.kind === "download" ? tr("download.pausedEp", ep) : tr("download.paused");
  return task.kind === "download" ? tr("download.downloadingEp", ep) : tr("download.merging");
}

const ascending = (eps: number[]) => [...new Set(eps)].sort((a, b) => a - b);

function libraryState(v: VideoDownloads) {
  const latest = v.merged[v.merged.length - 1];
  const downloaded = Object.values(v.episodes).filter((e) => e.path);
  const last = Math.max(0, ...(latest ? latest.eps : downloaded.map((e) => e.ep)));
  return {
    latest,
    last,
    // 已有成片时只接在末集之后，保证成片内顺序。
    pending: ascending(downloaded.filter((e) => !e.mergedInto && (!latest || e.ep > last)).map((e) => e.ep)),
    mergedLocal: downloaded.filter((e) => e.mergedInto).map((e) => e.ep),
    cleaned: Boolean(latest?.eps.some((ep) => !v.episodes[ep]?.path)),
  };
}

type MergeAction = {
  video: VideoDownloads;
  kind: DownloadTaskKind;
  eps: number[];
  followUp: DownloadFollowUp;
  title: string;
  body: string;
  note?: string;
};

export function DownloadsPage({ onClose, active = true }: { onClose: () => void; active?: boolean }) {
  const toast = useToast();
  const { push } = useNavigationActions();
  const { activeSource } = useSourceState();
  const [checking, setChecking] = useState<number | null>(null);
  const [action, setAction] = useState<MergeAction | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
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
  const ensureMergeStorage = async () => {
    const mergeDir = await api.downloadMergeDir();
    if (mergeDir.custom && isAndroid) {
      const bridge = (window as Window & { __HG_DOWNLOAD__?: { hasStorageAccess?: () => boolean; requestStorageAccess?: () => boolean } }).__HG_DOWNLOAD__;
      if (bridge && typeof bridge.hasStorageAccess === "function" && !bridge.hasStorageAccess()) {
        try { bridge.requestStorageAccess?.(); } catch { /* 权限页打不开时仍提示用户 */ }
        toast(tr("error.downloadMergeDirNeedStorage"));
        return false;
      }
    }
    return true;
  };
  const checkUpdate = async (video: VideoDownloads) => {
    if (video.sourceId && video.sourceId !== activeSource?.id) {
      toast(tr("error.downloadSourceMismatch"));
      return;
    }
    setChecking(video.videoId);
    try {
      const detail = await api.video(video.videoId);
      if (!mounted.current) return;
      const available = (Array.isArray(detail?.episodes) ? detail.episodes : [])
        .map((e) => Number(e?.ep_num)).filter((ep) => Number.isInteger(ep) && ep >= 0);
      if (!available.length) {
        toast(tr("download.episodesUnavailable"));
        return;
      }
      const { latest, last, pending, cleaned } = libraryState(video);
      const fresh = ascending([...available, ...(latest ? pending : [])]).filter((ep) => ep > last && !video.episodes[ep]?.mergedInto);
      if (!fresh.length) {
        toast(tr("download.noNewEpisodes"));
        return;
      }
      setAction({
        video,
        kind: "download",
        eps: latest ? fresh : ascending([...pending, ...fresh]),
        followUp: { cleanup: cleaned, requireMerged: Boolean(latest), sourceId: video.sourceId || activeSource?.id || null },
        title: tr("download.updateMerge"),
        body: latest
          ? tr("download.updateMergeBody", fresh.length, fresh[0], fresh[fresh.length - 1])
          : tr("download.updateFirstMergeBody", fresh.length, fresh[0], fresh[fresh.length - 1]),
        note: cleaned ? tr("download.updateWillClean") : tr("download.updateWillKeep"),
      });
    } catch (e) {
      if (mounted.current) toast(formatUserError(e));
    } finally {
      if (mounted.current) setChecking(null);
    }
  };
  const askMergeClean = (video: VideoDownloads) => {
    const { latest, pending, mergedLocal } = libraryState(video);
    const count = pending.length + mergedLocal.length;
    setAction({
      video,
      kind: "append",
      eps: pending.length ? pending : mergedLocal,
      followUp: { cleanup: true, requireMerged: Boolean(latest), sourceId: null },
      title: tr("download.mergeClean"),
      body: pending.length ? tr("download.mergeCleanBody", count) : tr("download.cleanOnlyBody", count),
    });
  };
  const runAction = async ({ video, kind, eps, followUp }: MergeAction) => {
    setAction(null);
    setPickedTab("downloaded");
    try {
      if (!(await ensureMergeStorage())) return;
      await startDownloadTask(kind, video.videoId, video.title || String(video.videoId), eps, false, followUp);
    } catch (e) {
      toast(formatUserError(e));
    }
  };
  const exportSingle = async (videoId: number, title: string, ep: number) => {
    try {
      if (!(await ensureMergeStorage())) return;
      await startDownloadTask("merge", videoId, title || String(videoId), [ep]);
      await refresh();
    } catch (e) {
      toast(formatUserError(e));
    }
  };
  const singleReadyEp = (videoId: number, eps: number[]) => {
    if (eps.length !== 1) return null;
    const video = list?.find((item) => item.videoId === videoId);
    const rec = video?.episodes[eps[0]];
    return rec?.path && !rec.mergedInto && !video?.merged.length ? rec.ep : null;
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
              const exportEp = task.kind === "download" && !task.running && !task.followUp ? singleReadyEp(task.videoId, task.eps) : null;
              const label = taskLabel(task);
              return (
                <div key={task.id} className="py-3 border-b border-s3">
                  <Button onClick={() => openVideo(task.videoId, task.title, ep)}
                    className="w-full text-left pressable">
                    <div className="text-[14px] font-semibold text-on">{task.title || tr("download.video", task.videoId)}</div>
                    <div className="text-[12px] text-mut tabular-nums mt-0.5">
                      {task.error ? trDynamic(task.error) : `${label}${percent != null ? ` ${percent.toFixed(0)}%` : ""}`}
                    </div>
                  </Button>
                  {task.running && !task.queued && !task.error && <div className="mt-2"><DownloadProgressBar percent={percent} label={tr("download.progressLabel")} /></div>}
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
                    {(!task.running || task.queued) && (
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
          const { latest, last, pending, mergedLocal } = libraryState(v);
          const eps = Object.values(v.episodes);
          const downloaded = eps.filter((e) => e.path);
          const single = downloaded.length === 1 ? downloaded[0] : null;
          const task = tasks.find((item) => item.videoId === v.videoId);
          const busy = Boolean(task);
          const percent = task ? downloadTaskPercent(task) : null;
          return (
            <div key={v.videoId} className="py-3 border-b border-s3">
              <div className="text-[14px] font-semibold text-on">{v.title || tr("download.video", v.videoId)}</div>
              <div className="text-[12px] text-mut tabular-nums mt-0.5">
                {tr("download.episodesDownloaded", eps.filter((e) => e.path || e.mergedInto).length, eps.length)}
                {latest ? ` · ${tr("download.mergedRange", latest.eps[0], latest.eps[latest.eps.length - 1])}` : ""}
              </div>
              {task?.followUp && (
                <div className="mt-2">
                  <div className={`text-[12px] tabular-nums ${task.error ? "text-red-500" : "text-mut"}`}>
                    {task.error ? trDynamic(task.error) : `${taskLabel(task)}${percent != null ? ` ${percent.toFixed(0)}%` : ""}`}
                  </div>
                  {task.queued ? null : task.running
                    ? <div className="mt-2"><DownloadProgressBar percent={percent} label={tr("download.progressLabel")} /></div>
                    : <Button onClick={() => void startDownloadTask(task.kind, task.videoId, task.title, task.eps, true).catch((e) => toast(formatUserError(e)))}
                        className="mt-1 text-[12px] text-primary pressable">{tr("download.resume")}</Button>}
                </div>
              )}
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2 mt-2">
                {latest && (
                  <Button onClick={() => void revealMerged(latest.path)}
                    className="text-[12px] text-primary pressable">{tr("download.revealMerged")}</Button>
                )}
                {(latest || last > 0) && (
                  <Button disabled={busy || checking !== null} aria-busy={checking === v.videoId || undefined} onClick={() => void checkUpdate(v)}
                    className="text-[12px] text-primary pressable">{checking === v.videoId ? tr("download.checkingUpdate") : tr("download.updateMerge")}</Button>
                )}
                {pending.length + mergedLocal.length > 0 && (
                  <Button disabled={busy} onClick={() => askMergeClean(v)}
                    className="text-[12px] text-primary pressable">{tr("download.mergeClean")}</Button>
                )}
                {single && !latest && !single.mergedInto && !busy && (
                  <Button onClick={() => void exportSingle(v.videoId, v.title, single.ep)}
                    className="text-[12px] text-primary pressable">{tr("download.exportToMergeDir")}</Button>
                )}
                <Button onClick={() => void api.downloadDelete(v.videoId, null).then(async () => {
                  const queued = downloadTaskForVideo(v.videoId);
                  if (queued?.queued) await dismissDownloadTask(queued.id);
                  notifyDownloadsChanged();
                  return refresh();
                }).catch((e) => toast(formatUserError(e)))}
                  className="text-[12px] text-red-500 pressable">{tr("download.deleteAll")}</Button>
              </div>
            </div>
          );
        })}
      </div>
      <ConfirmDialog open={action !== null} onClose={() => setAction(null)} title={action?.title ?? ""}
        body={<div className="text-[14px] text-mut"><p>{action?.body}</p>{action?.note && <p className="mt-2">{action.note}</p>}</div>}
        confirmLabel={action?.title ?? ""} danger={Boolean(action?.followUp.cleanup)}
        onConfirm={() => { if (action) void runAction(action); }} />
    </div>
  );
}
