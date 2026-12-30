import { useEffect, useSyncExternalStore } from "react";
import { Channel } from "@tauri-apps/api/core";
import { api } from "../../shared/api/api";
import { formatUserError } from "../../shared/api/errorFormat";
import { N_, tr } from "../../shared/i18n";
import type { DownloadFollowUp, DownloadProgress, DownloadTaskRecord } from "../../shared/api/types";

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
  followUp: DownloadFollowUp | null;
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
    followUp: record.followUp ?? null,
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

export async function dismissDownloadTask(id: string) {
  tasks = tasks.filter((task) => task.id !== id);
  emit();
  try { await api.downloadRemoveTask(id, true); } catch { /* 界面已移除，磁盘任务下次启动再清 */ }
}

async function withRetry(attempts: number, run: () => Promise<unknown>) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await run();
      return;
    } catch (e) {
      if (attempt + 1 >= attempts) throw e;
      await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
    }
  }
}

/** 每次按最新索引计算待办，中断后续传不会重复下载或合并。 */
async function runFollowUp(task: DownloadTask, followUp: DownloadFollowUp, channel: Channel<DownloadProgress>) {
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
    await withRetry(3, () => api.downloadEpisodes(videoId, title, toDownload, null, true, channel, followUp.sourceId));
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
  const next: DownloadTask = {
    id, videoId, title, kind, eps, progress: existing?.progress ?? null, error: "", running: true,
    followUp: followUp ?? (resume ? existing?.followUp ?? null : null),
  };
  tasks = [...tasks, next];
  emit();
  retainDownloadKeepAlive();
  try {
    await persistTask(next);
    const channel = new Channel<DownloadProgress>();
    let lastPersist = 0;
    channel.onmessage = (progress) => {
      // 后续步骤的下载完成消息晚到时，不覆盖合并阶段。
      if (next.followUp && progress.phase === "done") return;
      tasks = tasks.map((task) => task.id === id ? { ...task, progress } : task);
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
      try { await runFollowUp(next, next.followUp, channel); } catch (e) { lastError = e ?? new Error(); }
    }
    for (let attempt = 0; !next.followUp && attempt < attempts; attempt += 1) {
      try {
        if (kind === "download") await api.downloadEpisodes(videoId, title || String(videoId), eps, null, resume || attempt > 0, channel);
        else if (kind === "merge") await api.downloadMerge(videoId, title || String(videoId), eps, channel);
        else await api.downloadAppend(videoId, title || String(videoId), eps, channel);
        lastError = undefined;
        break;
      } catch (e) {
        lastError = e;
        if (attempt + 1 >= attempts) break;
        await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
      }
    }
    if (lastError === undefined) {
      tasks = tasks.filter((task) => task.id !== id);
      emit();
      try { await api.downloadRemoveTask(id, false); } catch { /* 完成后索引已写入 */ }
      window.dispatchEvent(new Event("hg:downloads-changed"));
    } else {
      const error = formatUserError(lastError);
      tasks = tasks.map((task) => task.id === id ? { ...task, error, running: false } : task);
      emit();
      const failed = tasks.find((task) => task.id === id);
      if (failed) await persistTask(failed);
      window.dispatchEvent(new Event("hg:downloads-changed"));
      throw lastError;
    }
  } finally {
    releaseDownloadKeepAlive();
  }
}

export function downloadTaskPercent(task: DownloadTask): number | null {
  if (task.kind !== "download") return null;
  const pct = task.progress?.percent;
  if (pct == null || !Number.isFinite(pct)) return null;
  return Math.max(0, Math.min(100, pct));
}
