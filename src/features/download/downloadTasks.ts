import { useEffect, useSyncExternalStore } from "react";
import { Channel } from "@tauri-apps/api/core";
import { api } from "../../shared/api/api";
import { formatUserError } from "../../shared/api/errorFormat";
import { N_, tr } from "../../shared/i18n";
import type { DownloadEpisodeProgress, DownloadFollowUp, DownloadProgress, DownloadTaskRecord } from "../../shared/api/types";
import { readStorage, STORAGE_KEYS } from "../../shared/storage/storage";

type AndroidDownloadBridge = {
  setDownloadKeepAlive?: (active: boolean, title: string, text: string, channel: string) => void;
  requestNotificationPermission?: () => void;
};

let keepAliveCount = 0;

function syncDownloadKeepAlive(active: boolean) {
  const bridge = (window as Window & { __HG_ANDROID__?: AndroidDownloadBridge }).__HG_ANDROID__;
  if (!bridge) return;
  try {
    if (active && typeof bridge.requestNotificationPermission === "function") {
      bridge.requestNotificationPermission();
    }
    if (typeof bridge.setDownloadKeepAlive === "function") {
      bridge.setDownloadKeepAlive(
        active,
        tr("download.keepAliveTitle"),
        tr("download.keepAliveText"),
        tr("download.keepAliveChannel"),
      );
    }
  } catch { /* 后台保活失败时仍继续当前下载 */ }
}

function retainDownloadKeepAlive() {
  keepAliveCount += 1;
  if (keepAliveCount === 1) syncDownloadKeepAlive(true);
}

function releaseDownloadKeepAlive() {
  keepAliveCount = Math.max(0, keepAliveCount - 1);
  if (keepAliveCount === 0) syncDownloadKeepAlive(false);
}

export type DownloadTaskKind = "download" | "merge" | "append";

export type DownloadTask = {
  id: string;
  videoId: number;
  title: string;
  kind: DownloadTaskKind;
  eps: number[];
  progress: DownloadProgress | null;
  error: string;
  running: boolean;
  /** 排队中的任务仍算 running，沿用防重复启动与后台保活。 */
  queued: boolean;
  followUp: DownloadFollowUp | null;
  episodeConcurrency: number;
  episodeProgress: DownloadEpisodeProgress[];
};

const clampEpisodeConcurrency = (value: number | undefined) => {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 5 ? n : 1;
};

let tasks: DownloadTask[] = [];
const listeners = new Set<() => void>();
let hydratePromise: Promise<void> | null = null;

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function recordOf(task: DownloadTask): DownloadTaskRecord {
  return {
    id: task.id,
    videoId: task.videoId,
    title: task.title,
    kind: task.kind,
    eps: task.eps,
    qualityId: null,
    error: task.error,
    ep: task.progress?.ep ?? task.eps[0] ?? null,
    percent: task.progress?.percent ?? null,
    episodeConcurrency: task.episodeConcurrency,
    followUp: task.followUp,
  };
}

function fromRecord(record: DownloadTaskRecord): DownloadTask {
  const percent = record.percent;
  return {
    id: record.id,
    videoId: record.videoId,
    title: record.title,
    kind: record.kind,
    eps: record.eps,
    error: record.error,
    running: false,
    queued: false,
    followUp: record.followUp ?? null,
    episodeConcurrency: clampEpisodeConcurrency(record.episodeConcurrency),
    episodeProgress: record.eps.map((ep) => ({ ep, status: "waiting" as const, percent: null })),
    progress: percent == null && record.ep == null ? null : {
      phase: record.kind === "download" ? "episode" : "merge",
      ep: record.ep,
      done: 0,
      total: 0,
      percent,
    },
  };
}

async function persistTask(task: DownloadTask) {
  try { await api.downloadSaveTask(recordOf(task)); } catch { /* 落盘失败仍继续当前下载 */ }
}

export function getDownloadTasks() {
  return tasks;
}

export function hydrateDownloadTasks() {
  if (!hydratePromise) {
    hydratePromise = (async () => {
      try {
        const saved = await api.downloadTasks();
        const running = tasks.filter((task) => task.running);
        const runningVideos = new Set(running.map((task) => task.videoId));
        tasks = [...running, ...saved.filter((record) => !runningVideos.has(record.videoId)).map(fromRecord)];
        emit();
      } catch {
        hydratePromise = null;
      }
    })();
  }
  return hydratePromise;
}

export function useDownloadTasks() {
  useEffect(() => { void hydrateDownloadTasks(); }, []);
  return useSyncExternalStore(subscribe, getDownloadTasks, getDownloadTasks);
}

export function downloadTaskForVideo(videoId: number) {
  return tasks.find((task) => task.videoId === videoId && task.running) ?? null;
}

export function downloadTaskAnyForVideo(videoId: number) {
  return downloadTaskForVideo(videoId) ?? tasks.find((task) => task.videoId === videoId) ?? null;
}

const openDownloadPanels = new Set<number>();

export function isDownloadPanelOpen(videoId: number) {
  return openDownloadPanels.has(videoId);
}

export function setDownloadPanelOpen(videoId: number, open: boolean) {
  if (open) openDownloadPanels.add(videoId);
  else openDownloadPanels.delete(videoId);
}

export const DOWNLOAD_CONCURRENCY_OPTIONS = [1, 2, 3, 4, 5];

let concurrency = DOWNLOAD_CONCURRENCY_OPTIONS.find((n) => String(n) === readStorage(STORAGE_KEYS.downloadConcurrency)) ?? 1;
let activeDownloads = 0;
type Waiter = { id: string; saved: Promise<void>; settle: (granted: boolean) => void };
let waiters: Waiter[] = [];

function scheduleDownloads() {
  while (waiters.length && activeDownloads < concurrency) {
    const waiter = waiters.shift()!;
    activeDownloads += 1;
    tasks = tasks.map((task) => task.id === waiter.id ? { ...task, queued: false } : task);
    waiter.settle(true);
  }
  emit();
}

const getConcurrency = () => concurrency;

export function useDownloadConcurrency() {
  return useSyncExternalStore(subscribe, getConcurrency, getConcurrency);
}

/** 写入失败时抛出并保留原上限。 */
export function setDownloadConcurrency(value: number) {
  localStorage.setItem(STORAGE_KEYS.downloadConcurrency, String(value));
  concurrency = value;
  scheduleDownloads();
}

export async function pauseDownloadTask(id: string) {
  const task = tasks.find((item) => item.id === id);
  if (!task) return;
  if (task.queued) {
    const waiter = waiters.find((item) => item.id === id);
    if (waiter) {
      waiters = waiters.filter((item) => item !== waiter);
      waiter.settle(false);
    }
    tasks = tasks.map((item) => item.id === id ? { ...item, running: false, queued: false } : item);
    emit();
    const paused = tasks.find((item) => item.id === id);
    if (paused) await persistTask(paused);
    return;
  }
  if (!task.running) return;
  try { await api.downloadPause(task.videoId); } catch { /* 后端暂停失败时仍等当前请求结束 */ }
}

export async function setTaskEpisodeConcurrency(id: string, value: number) {
  const next = clampEpisodeConcurrency(value);
  const task = tasks.find((item) => item.id === id);
  if (!task) return;
  tasks = tasks.map((item) => item.id === id ? { ...item, episodeConcurrency: next } : item);
  emit();
  const current = tasks.find((item) => item.id === id);
  if (current) await persistTask(current);
  if (task.running && !task.queued) {
    try { await api.downloadSetEpisodeConcurrency(task.videoId, next); } catch { /* 运行中调整失败时下次继续仍用已保存值 */ }
  }
}

export async function dismissDownloadTask(id: string) {
  tasks = tasks.filter((task) => task.id !== id);
  emit();
  const waiter = waiters.find((item) => item.id === id);
  if (waiter) {
    waiters = waiters.filter((item) => item !== waiter);
    waiter.settle(false);
    // 等入队时的写入结束再删，避免排队任务又被写回磁盘。
    await waiter.saved;
  }
  try { await api.downloadRemoveTask(id, true); } catch { /* 界面已移除，磁盘任务下次启动再清 */ }
}

function isPausedError(error: unknown) {
  return String(error).includes("error.downloadPaused") || formatUserError(error).includes("error.downloadPaused");
}

async function withRetry(attempts: number, run: () => Promise<unknown>) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await run();
      return;
    } catch (e) {
      if (isPausedError(e) || attempt + 1 >= attempts) throw e;
      await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
    }
  }
}

/** 每次按最新索引计算待办，中断后续传不会重复下载或合并。 */
async function runFollowUp(task: DownloadTask, followUp: DownloadFollowUp, channel: Channel<DownloadProgress>, queuedSource: string | null) {
  const { videoId, eps } = task;
  const title = task.title || String(videoId);
  const pending = async () => {
    const video = (await api.downloadList()).find((item) => item.videoId === videoId);
    if (!video) throw new Error(N_("error.downloadLibraryUnreadable"));
    if (followUp.requireMerged && !video.merged.length) throw new Error(N_("error.downloadNoMergedFile"));
    return eps.filter((ep) => !video.episodes[ep]?.mergedInto);
  };
  const toDownload = await pending();
  if (task.kind === "download" && toDownload.length) {
    await withRetry(3, () => api.downloadEpisodes(videoId, title, toDownload, null, true, channel, followUp.sourceId || queuedSource, task.episodeConcurrency));
  }
  const merging: DownloadTask = { ...task, kind: "append", progress: null };
  tasks = tasks.map((item) => item.id === task.id ? merging : item);
  emit();
  await persistTask(merging);
  await withRetry(2, async () => {
    const toMerge = await pending();
    if (!toMerge.length) return;
    if (followUp.sourceId && (await api.sourceState()).activeSourceId !== followUp.sourceId) {
      throw new Error(N_("error.downloadSourceMismatch"));
    }
    await api.downloadAppend(videoId, title, toMerge, channel, followUp.cleanup);
  });
  if (followUp.cleanup) await api.downloadCleanMerged(videoId);
}

export async function startDownloadTask(kind: DownloadTaskKind, videoId: number, title: string, eps: number[], resume = false, followUp?: DownloadFollowUp) {
  if (!eps.length) return;
  if (tasks.some((task) => task.videoId === videoId && task.running)) return;
  const existing = tasks.find((task) => task.videoId === videoId);
  const id = existing?.id ?? `${videoId}-${Date.now()}`;
  tasks = tasks.filter((task) => task.videoId !== videoId);
  const limited = kind === "download";
  const queued = limited && activeDownloads >= concurrency;
  const next: DownloadTask = {
    id, videoId, title, kind, eps, progress: existing?.progress ?? null, error: "", running: true, queued,
    followUp: followUp ?? (resume ? existing?.followUp ?? null : null),
    episodeConcurrency: existing?.episodeConcurrency ?? 1,
    episodeProgress: eps.map((ep) => ({ ep, status: "waiting" as const, percent: null })),
  };
  tasks = [...tasks, next];
  // 名额与排队顺序在首个 await 前确定。
  let holdsSlot = limited && !queued;
  if (holdsSlot) activeDownloads += 1;
  const saved = persistTask(next);
  const turn = queued
    ? new Promise<boolean>((settle) => { waiters.push({ id, saved, settle }); })
    : Promise.resolve(true);
  // 排队期间可能切换视频源，记下入队时的源交给后端核对。
  const sourceAtEnqueue = queued
    ? api.sourceState().then((state) => state?.activeSourceId ?? null, () => null)
    : Promise.resolve(null);
  emit();
  retainDownloadKeepAlive();
  try {
    await saved;
    holdsSlot = (await turn) && limited;
    if (queued && !holdsSlot) return;
    const queuedSource = await sourceAtEnqueue;
    const channel = new Channel<DownloadProgress>();
    let lastPersist = 0;
    channel.onmessage = (progress) => {
      // 后续步骤的下载完成消息晚到时，不覆盖合并阶段。
      if (next.followUp && progress.phase === "done") return;
      tasks = tasks.map((task) => {
        if (task.id !== id) return task;
        const episodeProgress = progress.episodes?.length
          ? progress.episodes
          : progress.ep != null
            ? task.episodeProgress.map((item) => item.ep === progress.ep
              ? { ...item, status: progress.percent === 100 ? "done" as const : "downloading" as const, percent: progress.percent }
              : item)
            : task.episodeProgress;
        return { ...task, progress, episodeProgress };
      });
      emit();
      const now = Date.now();
      if (now - lastPersist >= 1000) {
        lastPersist = now;
        const current = tasks.find((task) => task.id === id);
        if (current) void persistTask(current);
      }
    };
    const attempts = kind === "download" ? 3 : 2;
    let lastError: unknown;
    if (next.followUp) {
      try { await runFollowUp(next, next.followUp, channel, queuedSource); } catch (e) { lastError = e ?? new Error(); }
    }
    for (let attempt = 0; !next.followUp && attempt < attempts; attempt += 1) {
      try {
        if (kind === "download") await api.downloadEpisodes(videoId, title || String(videoId), eps, null, resume || attempt > 0, channel, queuedSource, next.episodeConcurrency);
        else if (kind === "merge") await api.downloadMerge(videoId, title || String(videoId), eps, channel);
        else await api.downloadAppend(videoId, title || String(videoId), eps, channel);
        lastError = undefined;
        break;
      } catch (e) {
        lastError = e;
        if (isPausedError(e) || attempt + 1 >= attempts) break;
        await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
      }
    }
    if (lastError === undefined) {
      tasks = tasks.filter((task) => task.id !== id);
      emit();
      try { await api.downloadRemoveTask(id, false); } catch { /* 完成后索引已写入 */ }
      window.dispatchEvent(new Event("hg:downloads-changed"));
      if (kind === "download" && !next.followUp) {
        try {
          const detail = await api.video(videoId);
          const listed = Array.isArray(detail?.episodes) ? detail.episodes : [];
          if (listed.length === 1) {
            const only = Number(listed[0]?.ep_num);
            const video = (await api.downloadList()).find((item) => item.videoId === videoId);
            if (Number.isInteger(only) && video && !video.merged.length && video.episodes[only]?.path) {
              await startDownloadTask("merge", videoId, title || String(videoId), [only]);
            }
          }
        } catch { /* 自动合并失败时留在已下载，可手动合并 */ }
      }
    } else {
      const paused = isPausedError(lastError);
      if (paused) {
        tasks = tasks.map((task) => task.id === id ? { ...task, error: "", running: false, queued: false } : task);
        emit();
        const current = tasks.find((task) => task.id === id);
        if (current) await persistTask(current);
        window.dispatchEvent(new Event("hg:downloads-changed"));
        return;
      }
      const error = formatUserError(lastError);
      tasks = tasks.map((task) => task.id === id ? { ...task, error, running: false } : task);
      emit();
      const failed = tasks.find((task) => task.id === id);
      if (failed) await persistTask(failed);
      window.dispatchEvent(new Event("hg:downloads-changed"));
      throw lastError;
    }
  } finally {
    if (holdsSlot) {
      activeDownloads -= 1;
      scheduleDownloads();
    }
    releaseDownloadKeepAlive();
  }
}

export function downloadTaskWaitLabel(task: DownloadTask): string | null {
  if (!task.running || task.queued || task.kind !== "download") return null;
  if (task.progress?.waitReason === "rateLimit") return tr("download.rateLimitedWait");
  if (task.progress?.waitReason === "playback") return tr("download.playbackYieldWait");
  return null;
}

export function downloadTaskPercent(task: DownloadTask): number | null {
  if (task.kind !== "download") return null;
  const pct = task.progress?.percent;
  if (pct == null || !Number.isFinite(pct)) return null;
  return Math.max(0, Math.min(100, pct));
}
