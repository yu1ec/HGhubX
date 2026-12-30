import { useCallback, useRef, useState } from "react";
import { api, type InstalledSourceSummary } from "../../shared/api/api";
import { resolveCardKind } from "../../shared/api/cardKind";
import type { Post, VideoCard } from "../../shared/api/types";
import { groupIdsOf, organizationEntry, sourceDisplayName, type SourceOrganization } from "../../shared/model/sourceOrganization";

export type CrossSearchScope = "current" | "all" | "frequent" | "pinned" | string;

export type CrossSearchTarget = {
  id: string;
  name: string;
  active: boolean;
  origins: string[];
};

export type CrossSearchVideoItem = {
  key: string;
  sourceId: string;
  sourceName: string;
  active: boolean;
  video: VideoCard;
};

export type CrossSearchPostItem = {
  key: string;
  sourceId: string;
  sourceName: string;
  active: boolean;
  post: Post;
};

export type CrossSearchSourceStatus = {
  sourceId: string;
  sourceName: string;
  origins: string[];
  status: "queued" | "loading" | "done" | "error" | "cancelled";
  count: number;
  error: string;
};

export type CrossSearchState = {
  keyword: string;
  kind: "video" | "post";
  videos: CrossSearchVideoItem[];
  posts: CrossSearchPostItem[];
  statuses: CrossSearchSourceStatus[];
  loading: boolean;
};

const EMPTY_CROSS_STATE: CrossSearchState = {
  keyword: "",
  kind: "video",
  videos: [],
  posts: [],
  statuses: [],
  loading: false,
};

const CROSS_SEARCH_CONCURRENCY = 4;

export function makeCrossSearchKey(sourceId: string, id: number, kind: "video" | "post" = "video"): string {
  return `${sourceId}\u0000${kind}\u0000${id}`;
}

export function isCrossStatusPending(status: CrossSearchSourceStatus["status"]): boolean {
  return status === "queued" || status === "loading";
}

export function resolveCrossSearchTargets(
  scope: CrossSearchScope,
  sources: readonly InstalledSourceSummary[],
  activeSourceId: string | null | undefined,
  organization: SourceOrganization,
  recentIds: readonly string[],
  kind: "video" | "post" = "video",
  max = Number.POSITIVE_INFINITY,
): CrossSearchTarget[] {
  if (scope === "current") return [];
  const eligible = sources.filter((src) => {
    if (!src.capabilities.search) return false;
    if (kind === "post" && !src.capabilities.posts) return false;
    if (organizationEntry(organization, src.id).archived && src.id !== activeSourceId) return false;
    return true;
  });
  const byId = new Map(eligible.map((src) => [src.id, src]));
  const picked: CrossSearchTarget[] = [];
  const seen = new Set<string>();
  const add = (src: InstalledSourceSummary | undefined) => {
    if (!src || seen.has(src.id) || picked.length >= max) return;
    seen.add(src.id);
    picked.push({
      id: src.id,
      name: sourceDisplayName(src, organization),
      active: src.id === activeSourceId,
      origins: Array.isArray(src.origins) ? src.origins : [],
    });
  };

  const orderSubset = (subset: readonly InstalledSourceSummary[]) => {
    const subsetMap = new Map(subset.map((src) => [src.id, src]));
    if (activeSourceId) add(subsetMap.get(activeSourceId));
    for (const src of subset) {
      if (organizationEntry(organization, src.id).pinned) add(src);
    }
    for (const id of recentIds) {
      add(subsetMap.get(id));
    }
    for (const src of subset) add(src);
    return picked;
  };

  if (scope === "pinned") {
    return orderSubset(eligible.filter((src) => organizationEntry(organization, src.id).pinned));
  }
  if (scope.startsWith("group-")) {
    return orderSubset(eligible.filter((src) => groupIdsOf(organizationEntry(organization, src.id)).includes(scope)));
  }
  // "all" (and legacy "frequent"): active first, then pinned, MRU recent, and all remaining non-archived sources.
  if (activeSourceId) add(byId.get(activeSourceId));
  for (const src of eligible) {
    if (organizationEntry(organization, src.id).pinned) add(src);
  }
  for (const id of recentIds) {
    add(byId.get(id));
  }
  for (const src of eligible) add(src);
  return picked;
}

export function useCrossSourceSearch() {
  const [state, setState] = useState<CrossSearchState>(EMPTY_CROSS_STATE);
  const seqRef = useRef(0);
  const targetsRef = useRef<CrossSearchTarget[]>([]);
  const queryRef = useRef<{ keyword: string; kind: "video" | "post" }>({ keyword: "", kind: "video" });
  const statusesRef = useRef<CrossSearchSourceStatus[]>([]);
  statusesRef.current = state.statuses;

  const clear = useCallback(() => {
    seqRef.current += 1;
    targetsRef.current = [];
    setState(EMPTY_CROSS_STATE);
  }, []);

  const fetchOne = useCallback(async (
    seq: number,
    target: CrossSearchTarget,
    keyword: string,
    kind: "video" | "post",
  ) => {
    setState((prev) => {
      if (seqRef.current !== seq) return prev;
      const statuses = prev.statuses.map((row) =>
        row.sourceId === target.id && row.status !== "loading"
          ? { ...row, status: "loading" as const, error: "" }
          : row,
      );
      return { ...prev, statuses };
    });
    try {
      const res = kind === "post"
        ? await api.sourceSearch<Post>(target.id, keyword, 1, 20, "post")
        : await api.sourceSearch<VideoCard>(target.id, keyword, 1, 20, "video");
      if (seqRef.current !== seq) return;
      const rawItems = Array.isArray(res?.items) ? res.items : [];
      if (kind === "post") {
        const seen = new Set<string>();
        const added: CrossSearchPostItem[] = [];
        for (const item of rawItems as Post[]) {
          const dedupKey = `post:${item?.id}`;
          if (!item || !Number.isSafeInteger(item.id) || seen.has(dedupKey)) continue;
          seen.add(dedupKey);
          added.push({
            key: makeCrossSearchKey(target.id, item.id, "post"),
            sourceId: target.id,
            sourceName: target.name,
            active: target.active,
            post: item,
          });
        }
        setState((prev) => {
          if (seqRef.current !== seq) return prev;
          const statuses = prev.statuses.map((row) =>
            row.sourceId === target.id
              ? { ...row, status: "done" as const, count: added.length, error: "" }
              : row,
          );
          const filtered = prev.posts.filter((item) => item.sourceId !== target.id);
          return {
            ...prev,
            posts: [...filtered, ...added],
            statuses,
            loading: statuses.some((row) => isCrossStatusPending(row.status)),
          };
        });
      } else {
        const seen = new Set<string>();
        const added: CrossSearchVideoItem[] = [];
        for (const item of rawItems as VideoCard[]) {
          const itemKind = resolveCardKind(item);
          const dedupKey = `${itemKind}:${item?.id}`;
          if (!item || !Number.isSafeInteger(item.id) || seen.has(dedupKey)) continue;
          seen.add(dedupKey);
          added.push({
            key: makeCrossSearchKey(target.id, item.id, itemKind),
            sourceId: target.id,
            sourceName: target.name,
            active: target.active,
            video: item,
          });
        }
        setState((prev) => {
          if (seqRef.current !== seq) return prev;
          const statuses = prev.statuses.map((row) =>
            row.sourceId === target.id
              ? { ...row, status: "done" as const, count: added.length, error: "" }
              : row,
          );
          const filtered = prev.videos.filter((item) => item.sourceId !== target.id);
          return {
            ...prev,
            videos: [...filtered, ...added],
            statuses,
            loading: statuses.some((row) => isCrossStatusPending(row.status)),
          };
        });
      }
    } catch (error) {
      if (seqRef.current !== seq) return;
      const message = error instanceof Error ? error.message : String(error || "");
      setState((prev) => {
        if (seqRef.current !== seq) return prev;
        const statuses = prev.statuses.map((row) =>
          row.sourceId === target.id
            ? { ...row, status: "error" as const, count: 0, error: message }
            : row,
        );
        return {
          ...prev,
          statuses,
          loading: statuses.some((row) => isCrossStatusPending(row.status)),
        };
      });
    }
  }, []);

  const runQueue = useCallback((seq: number, targets: readonly CrossSearchTarget[], keyword: string, kind: "video" | "post") => {
    const queue = [...targets];
    const workerCount = Math.min(CROSS_SEARCH_CONCURRENCY, queue.length);
    for (let i = 0; i < workerCount; i++) {
      void (async () => {
        while (seqRef.current === seq && queue.length > 0) {
          const next = queue.shift();
          if (!next) break;
          await fetchOne(seq, next, keyword, kind);
        }
      })();
    }
  }, [fetchOne]);

  const search = useCallback((keyword: string, kind: "video" | "post", targets: readonly CrossSearchTarget[]) => {
    const trimmed = keyword.trim();
    const seq = ++seqRef.current;
    if (!trimmed || !targets.length) {
      targetsRef.current = [];
      setState(EMPTY_CROSS_STATE);
      return;
    }
    targetsRef.current = [...targets];
    queryRef.current = { keyword: trimmed, kind };
    setState({
      keyword: trimmed,
      kind,
      videos: [],
      posts: [],
      statuses: targets.map((t, index) => ({
        sourceId: t.id,
        sourceName: t.name,
        origins: t.origins,
        status: index < CROSS_SEARCH_CONCURRENCY ? "loading" : "queued",
        count: 0,
        error: "",
      })),
      loading: true,
    });
    runQueue(seq, targets, trimmed, kind);
  }, [runQueue]);

  const stop = useCallback(() => {
    seqRef.current += 1;
    setState((prev) => {
      if (!prev.loading) return prev;
      const statuses = prev.statuses.map((row) =>
        isCrossStatusPending(row.status)
          ? { ...row, status: "cancelled" as const }
          : row,
      );
      return { ...prev, statuses, loading: false };
    });
  }, []);

  const retrySource = useCallback((sourceId: string) => {
    const target = targetsRef.current.find((t) => t.id === sourceId);
    const { keyword, kind } = queryRef.current;
    if (!target || !keyword) return;
    const seq = seqRef.current;
    setState((prev) => {
      if (seqRef.current !== seq) return prev;
      const statuses = prev.statuses.map((row) =>
        row.sourceId === sourceId ? { ...row, status: "loading" as const, error: "" } : row,
      );
      return { ...prev, statuses, loading: true };
    });
    void fetchOne(seq, target, keyword, kind);
  }, [fetchOne]);

  const retryFailed = useCallback(() => {
    const { keyword, kind } = queryRef.current;
    if (!keyword) return;
    const retryIds = new Set(
      statusesRef.current
        .filter((row) => row.status === "error" || row.status === "cancelled")
        .map((row) => row.sourceId),
    );
    const retryTargets = targetsRef.current.filter((t) => retryIds.has(t.id));
    if (!retryTargets.length) return;
    const seq = seqRef.current;
    setState((prev) => {
      if (seqRef.current !== seq) return prev;
      const statuses = prev.statuses.map((row) =>
        retryIds.has(row.sourceId) ? { ...row, status: "queued" as const, error: "" } : row,
      );
      return { ...prev, statuses, loading: true };
    });
    runQueue(seq, retryTargets, keyword, kind);
  }, [runQueue]);

  return { state, search, stop, retrySource, retryFailed, clear };
}
