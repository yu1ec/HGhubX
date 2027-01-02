import type { Post, SourceCategory, VideoCard } from "../../shared/api/types";

export type CachedCategoryPreviewEntry = {
  loading: false;
  videos?: VideoCard[];
  posts?: Post[];
};

export type CategoryOverviewSnapshot = {
  byChannel: Map<string, CachedCategoryPreviewEntry>;
  runtimeCategories: SourceCategory[] | null;
  savedAt: number;
};

const MAX_CATEGORY_OVERVIEW_SNAPSHOTS = 8;
const CATEGORY_OVERVIEW_TTL_MS = 5 * 60_000;
const cache = new Map<string, CategoryOverviewSnapshot>();
let listenerBound = false;

function bindClearListeners(): void {
  if (listenerBound || typeof window === "undefined") return;
  listenerBound = true;
  const clearAll = () => cache.clear();
  window.addEventListener("hg:home-cache-clear", clearAll);
  window.addEventListener("hg:proxy-changed", clearAll);
  window.addEventListener("hg:line-changed", clearAll);
}

function touch(key: string, snap: CategoryOverviewSnapshot): void {
  cache.delete(key);
  cache.set(key, snap);
  while (cache.size > MAX_CATEGORY_OVERVIEW_SNAPSHOTS) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function readCategoryOverviewSnapshot(key: string): CategoryOverviewSnapshot | null {
  bindClearListeners();
  if (!key) return null;
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.savedAt > CATEGORY_OVERVIEW_TTL_MS) {
    cache.delete(key);
    return null;
  }
  touch(key, hit);
  return hit;
}

export function writeCategoryPreviewEntry(
  key: string,
  channelId: string,
  entry: CachedCategoryPreviewEntry,
): void {
  bindClearListeners();
  if (!key || !channelId) return;
  const existing = readCategoryOverviewSnapshot(key);
  const byChannel = existing ? new Map(existing.byChannel) : new Map<string, CachedCategoryPreviewEntry>();
  byChannel.set(channelId, entry);
  touch(key, {
    byChannel,
    runtimeCategories: existing?.runtimeCategories ?? null,
    savedAt: Date.now(),
  });
}

export function writeCategoryRuntimeCategories(key: string, items: SourceCategory[]): void {
  bindClearListeners();
  if (!key) return;
  const existing = readCategoryOverviewSnapshot(key);
  const byChannel = existing ? new Map(existing.byChannel) : new Map<string, CachedCategoryPreviewEntry>();
  touch(key, {
    byChannel,
    runtimeCategories: items,
    savedAt: Date.now(),
  });
}

export function deleteCategoryOverviewSnapshot(key: string): void {
  if (!key) return;
  cache.delete(key);
}

export function clearCategoryOverviewSnapshots(): void {
  cache.clear();
}
