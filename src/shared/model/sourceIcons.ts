import { useCallback, useEffect, useSyncExternalStore } from "react";
import { api, hasBrowsableSourceOrigin, type InstalledSourceSummary } from "../api/api";
import { isDemoOfflineSource } from "../lib/demoSource";

type IconSourceLike = Pick<InstalledSourceSummary, "id" | "origins"> & {
  runtimeKind?: string;
};

const iconCache = new Map<string, string | null>();
const queuedIds = new Set<string>();
const pendingQueue: string[] = [];
const primingIds = new Set<string>();
const listenersById = new Map<string, Set<() => void>>();
let activeRequests = 0;
let cacheEpoch = 0;
let pumpScheduled = false;
const MAX_CONCURRENT = 3;

function emitId(id: string) {
  const set = listenersById.get(id);
  if (!set) return;
  for (const listener of set) listener();
}

function emitAll() {
  for (const set of listenersById.values()) {
    for (const listener of set) listener();
  }
}

function subscribeId(id: string, listener: () => void) {
  if (!id) return () => {};
  let set = listenersById.get(id);
  if (!set) {
    set = new Set();
    listenersById.set(id, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) listenersById.delete(id);
  };
}

function getCachedIcon(id: string): string | null {
  if (!id) return null;
  const cached = iconCache.get(id);
  return typeof cached === "string" ? cached : null;
}

function canFetchIcon(source: IconSourceLike | null | undefined): source is IconSourceLike {
  if (!source || !source.id) return false;
  if (isDemoOfflineSource({ id: source.id })) return false;
  return hasBrowsableSourceOrigin(source.origins);
}

function schedulePump() {
  if (pumpScheduled) return;
  pumpScheduled = true;
  queueMicrotask(() => {
    pumpScheduled = false;
    pumpQueue();
  });
}

function pumpQueue() {
  let cursor = 0;
  while (activeRequests < MAX_CONCURRENT && cursor < pendingQueue.length) {
    const id = pendingQueue[cursor];
    if (!id) {
      pendingQueue.splice(cursor, 1);
      continue;
    }
    if (iconCache.has(id)) {
      pendingQueue.splice(cursor, 1);
      queuedIds.delete(id);
      continue;
    }
    // Wait for an in-flight batch `sourceIconsCached` covering this ID before issuing a single-icon IPC.
    if (primingIds.has(id)) {
      cursor += 1;
      continue;
    }
    pendingQueue.splice(cursor, 1);
    const epoch = cacheEpoch;
    activeRequests += 1;
    void api.sourceIconGet(id)
      .then((uri) => {
        if (epoch !== cacheEpoch) return;
        const prev = iconCache.get(id);
        iconCache.set(id, uri);
        if (prev !== uri) emitId(id);
      })
      .finally(() => {
        activeRequests = Math.max(0, activeRequests - 1);
        if (epoch === cacheEpoch) queuedIds.delete(id);
        pumpQueue();
      });
  }
}

export function clearSourceIconMemoryCache() {
  cacheEpoch += 1;
  iconCache.clear();
  queuedIds.clear();
  primingIds.clear();
  pendingQueue.length = 0;
  emitAll();
}

if (typeof window !== "undefined") {
  window.addEventListener("hg:home-cache-clear", clearSourceIconMemoryCache);
}

/** Batch-load already disk-cached icons in one IPC round-trip (zero network). */
export function primeCachedSourceIcons(sources: readonly IconSourceLike[] | null | undefined) {
  if (!sources || sources.length === 0) return;
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const src of sources) {
    if (canFetchIcon(src) && !iconCache.has(src.id) && !primingIds.has(src.id) && !seen.has(src.id)) {
      seen.add(src.id);
      ids.push(src.id);
      primingIds.add(src.id);
    }
  }
  if (!ids.length) return;
  const epoch = cacheEpoch;
  void api.sourceIconsCached(ids)
    .then((map) => {
      if (epoch !== cacheEpoch) return;
      for (const [id, uri] of Object.entries(map)) {
        if (typeof uri === "string" && uri.startsWith("data:image/") && iconCache.get(id) !== uri) {
          iconCache.set(id, uri);
          emitId(id);
        }
      }
    })
    .finally(() => {
      if (epoch === cacheEpoch) {
        for (const id of ids) primingIds.delete(id);
        pumpQueue();
      }
    });
}

export function requestSourceIcon(source: IconSourceLike | null | undefined) {
  if (!canFetchIcon(source)) return;
  if (iconCache.has(source.id) || queuedIds.has(source.id)) return;
  queuedIds.add(source.id);
  pendingQueue.push(source.id);
  schedulePump();
}

export function useSourceIcon(source: IconSourceLike | null | undefined): string | null {
  const id = source?.id ?? "";
  const eligible = canFetchIcon(source);
  const subscribe = useCallback((listener: () => void) => subscribeId(id, listener), [id]);
  const getSnapshot = useCallback(() => getCachedIcon(id), [id]);
  const uri = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    if (!eligible || !source || iconCache.has(source.id)) return;
    requestSourceIcon(source);
  }, [eligible, id, uri, source]);

  return uri;
}
