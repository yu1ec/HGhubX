import { useSyncExternalStore } from "react";
import { isMobile } from "../../shared/api/api";
import type { DanmakuEpisodeOption, DanmakuServer } from "../../shared/api/types";
import type { LanSyncDanmakuConfig } from "../../shared/lan/types";
import { readStorage, STORAGE_KEYS } from "../../shared/storage/storage";

export type DanmakuAutoMatchMode = "selected" | "all";
export type DanmakuArea = 0.25 | 0.5 | 0.75 | 1;
export type DanmakuSpeed = 0.6 | 1 | 1.35 | 1.7;
export type DanmakuMaxDensity = 25 | 50 | 80 | 120 | 0;

export type DanmakuConfig = {
  /** Last user-modification timestamp (ms); 0 indicates an untouched default config. */
  updatedAt: number;
  enabled: boolean;
  autoMatchMode: DanmakuAutoMatchMode;
  autoLoadSources: Record<string, boolean>;
  servers: DanmakuServer[];
  opacity: number;
  fontSize: number;
  area: DanmakuArea;
  speed: DanmakuSpeed;
  maxOnScreen: DanmakuMaxDensity;
  mergeDuplicates: boolean;
  blockTop: boolean;
  blockBottom: boolean;
  blockScroll: boolean;
  blockColor: boolean;
  blockedKeywords: string[];
};

export type DanmakuSeriesBinding = {
  serverId: string;
  animeId: string;
  animeTitle: string;
  episodes: DanmakuEpisodeOption[];
  manual: boolean;
  updatedAt: number;
  offsets: Record<string, number>;
};

const MAX_BINDINGS = 200;
const MAX_KEYWORDS = 200;
const isTvEdition = import.meta.env.VITE_APP_EDITION === "tv";

function defaultFontSize(): number {
  if (isTvEdition) return 26;
  return isMobile ? 16 : 22;
}

export const DEFAULT_DANMAKU_CONFIG: DanmakuConfig = {
  updatedAt: 0,
  enabled: true,
  autoMatchMode: "selected",
  autoLoadSources: {},
  servers: [],
  opacity: 0.82,
  fontSize: defaultFontSize(),
  area: 0.5,
  speed: 1,
  maxOnScreen: 50,
  mergeDuplicates: true,
  blockTop: false,
  blockBottom: false,
  blockScroll: false,
  blockColor: false,
  blockedKeywords: [],
};

const VALID_AREAS = new Set<number>([0.25, 0.5, 0.75, 1]);
const VALID_SPEEDS = new Set<number>([0.6, 1, 1.35, 1.7]);
const VALID_DENSITIES = new Set<number>([25, 50, 80, 120, 0]);

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function normalizeServer(raw: unknown): DanmakuServer | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const id = typeof o.id === "string" && o.id.trim() ? o.id.trim() : "";
  const url = typeof o.url === "string" ? o.url.trim() : "";
  if (!id || !url) return null;
  const name = typeof o.name === "string" && o.name.trim() ? o.name.trim().slice(0, 48) : url.slice(0, 48);
  const token = typeof o.token === "string" && o.token.trim() ? o.token.trim() : undefined;
  return {
    id,
    name,
    url,
    ...(token ? { token } : {}),
    allowLocalHttp: Boolean(o.allowLocalHttp),
    enabled: o.enabled !== false,
  };
}

function normalizeConfig(raw: unknown): DanmakuConfig {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_DANMAKU_CONFIG };
  const o = raw as Record<string, unknown>;
  const servers = Array.isArray(o.servers)
    ? o.servers.map(normalizeServer).filter((s): s is DanmakuServer => s !== null)
    : [];
  const autoLoadSources: Record<string, boolean> = {};
  if (o.autoLoadSources && typeof o.autoLoadSources === "object") {
    for (const [k, v] of Object.entries(o.autoLoadSources as Record<string, unknown>)) {
      if (typeof v === "boolean" && k.trim()) autoLoadSources[k] = v;
    }
  }
  const blockedKeywords = Array.isArray(o.blockedKeywords)
    ? [...new Set(
        o.blockedKeywords
          .filter((s): s is string => typeof s === "string")
          .map((s) => s.trim())
          .filter(Boolean),
      )].slice(0, MAX_KEYWORDS)
    : [];
  const rawOpacity = Number(o.opacity);
  const rawFont = Number(o.fontSize);
  const rawArea = Number(o.area);
  const rawSpeed = Number(o.speed);
  const rawMax = Number(o.maxOnScreen);
  const rawUpdatedAt = Number(o.updatedAt);
  const hasExistingData = servers.length > 0 || blockedKeywords.length > 0 || Object.keys(autoLoadSources).length > 0;
  const updatedAt = Number.isFinite(rawUpdatedAt) && rawUpdatedAt > 0
    ? Math.floor(rawUpdatedAt)
    : (hasExistingData ? 1 : 0);
  return {
    updatedAt,
    enabled: o.enabled !== false,
    autoMatchMode: o.autoMatchMode === "all" ? "all" : "selected",
    autoLoadSources,
    servers,
    opacity: Number.isFinite(rawOpacity) ? clamp(rawOpacity, 0.2, 1) : DEFAULT_DANMAKU_CONFIG.opacity,
    fontSize: Number.isFinite(rawFont) ? Math.round(clamp(rawFont, 14, 32)) : DEFAULT_DANMAKU_CONFIG.fontSize,
    area: VALID_AREAS.has(rawArea) ? (rawArea as DanmakuArea) : DEFAULT_DANMAKU_CONFIG.area,
    speed: VALID_SPEEDS.has(rawSpeed) ? (rawSpeed as DanmakuSpeed) : DEFAULT_DANMAKU_CONFIG.speed,
    maxOnScreen: VALID_DENSITIES.has(rawMax) ? (rawMax as DanmakuMaxDensity) : DEFAULT_DANMAKU_CONFIG.maxOnScreen,
    mergeDuplicates: o.mergeDuplicates !== false,
    blockTop: Boolean(o.blockTop),
    blockBottom: Boolean(o.blockBottom),
    blockScroll: Boolean(o.blockScroll),
    blockColor: Boolean(o.blockColor),
    blockedKeywords,
  };
}

function loadConfig(): DanmakuConfig {
  try {
    const raw = readStorage(STORAGE_KEYS.danmakuConfig);
    if (!raw) return { ...DEFAULT_DANMAKU_CONFIG };
    return normalizeConfig(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_DANMAKU_CONFIG };
  }
}

function loadBindings(): Record<string, DanmakuSeriesBinding> {
  try {
    const raw = readStorage(STORAGE_KEYS.danmakuBindings);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, DanmakuSeriesBinding>;
  } catch {
    return {};
  }
}

let currentConfig: DanmakuConfig = loadConfig();
let currentBindings: Record<string, DanmakuSeriesBinding> = loadBindings();
const configListeners = new Set<() => void>();
const bindingListeners = new Set<() => void>();

function persistConfig(next: DanmakuConfig): void {
  currentConfig = next;
  try {
    localStorage.setItem(STORAGE_KEYS.danmakuConfig, JSON.stringify(next));
  } catch {
    /* ignore storage quota failures */
  }
  configListeners.forEach((fn) => fn());
}

function persistBindings(next: Record<string, DanmakuSeriesBinding>): void {
  const entries = Object.entries(next);
  if (entries.length > MAX_BINDINGS) {
    entries.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
    next = Object.fromEntries(entries.slice(0, MAX_BINDINGS));
  }
  currentBindings = next;
  try {
    localStorage.setItem(STORAGE_KEYS.danmakuBindings, JSON.stringify(next));
  } catch {
    /* ignore storage quota failures */
  }
  bindingListeners.forEach((fn) => fn());
}

export function getDanmakuConfig(): DanmakuConfig {
  return currentConfig;
}

export function subscribeDanmakuConfig(listener: () => void): () => void {
  configListeners.add(listener);
  return () => configListeners.delete(listener);
}

export function useDanmakuConfig(): DanmakuConfig {
  return useSyncExternalStore(subscribeDanmakuConfig, getDanmakuConfig, getDanmakuConfig);
}

export function updateDanmakuConfig(patch: Partial<DanmakuConfig>): void {
  persistConfig(normalizeConfig({ ...currentConfig, ...patch, updatedAt: Date.now() }));
}

export function setSourceDanmakuAutoLoad(sourceId: string, enabled: boolean): void {
  const id = sourceId.trim();
  if (!id) return;
  persistConfig({
    ...currentConfig,
    updatedAt: Date.now(),
    autoLoadSources: { ...currentConfig.autoLoadSources, [id]: enabled },
  });
}

export function shouldAutoLoadDanmaku(config: DanmakuConfig, sourceId: string, hasBinding: boolean): boolean {
  if (!config.enabled) return false;
  if (hasBinding) return true;
  if (config.autoMatchMode === "all") return true;
  return Boolean(sourceId && config.autoLoadSources[sourceId] === true);
}

export function createDanmakuServerId(): string {
  return `dm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function addDanmakuServer(server: Omit<DanmakuServer, "id"> & { id?: string }): DanmakuServer | null {
  const normalized = normalizeServer({ ...server, id: server.id || createDanmakuServerId() });
  if (!normalized) return null;
  persistConfig({ ...currentConfig, updatedAt: Date.now(), servers: [...currentConfig.servers, normalized] });
  return normalized;
}

export function updateDanmakuServer(id: string, patch: Partial<Omit<DanmakuServer, "id">>): void {
  const next = currentConfig.servers.map((srv) => {
    if (srv.id !== id) return srv;
    const merged = normalizeServer({ ...srv, ...patch, id });
    return merged ?? srv;
  });
  persistConfig({ ...currentConfig, updatedAt: Date.now(), servers: next });
}

export function removeDanmakuServer(id: string): void {
  persistConfig({ ...currentConfig, updatedAt: Date.now(), servers: currentConfig.servers.filter((srv) => srv.id !== id) });
}

export function moveDanmakuServer(id: string, delta: -1 | 1): void {
  const idx = currentConfig.servers.findIndex((s) => s.id === id);
  const nextIdx = idx + delta;
  if (idx < 0 || nextIdx < 0 || nextIdx >= currentConfig.servers.length) return;
  const list = [...currentConfig.servers];
  const [item] = list.splice(idx, 1);
  list.splice(nextIdx, 0, item);
  persistConfig({ ...currentConfig, updatedAt: Date.now(), servers: list });
}

function normalizedServerUrlKey(url: string): string {
  return url.trim().replace(/\/+$/, "").toLowerCase();
}

/** Export danmaku servers & filter rules for encrypted LAN sync (keeps device-local font size/style). */
export function exportDanmakuConfigForLan(installedSourceIds?: Iterable<string>): LanSyncDanmakuConfig {
  const cfg = currentConfig;
  const allowed = installedSourceIds ? new Set(installedSourceIds) : null;
  const autoLoadSources: Record<string, boolean> = {};
  for (const [sid, val] of Object.entries(cfg.autoLoadSources)) {
    if (typeof val === "boolean" && (!allowed || allowed.has(sid))) {
      autoLoadSources[sid] = val;
    }
  }
  return {
    updatedAt: cfg.updatedAt,
    enabled: cfg.enabled,
    autoMatchMode: cfg.autoMatchMode,
    ...(Object.keys(autoLoadSources).length > 0 ? { autoLoadSources } : {}),
    servers: cfg.servers.map((s) => ({
      id: s.id,
      name: s.name,
      url: s.url,
      ...(s.token ? { token: s.token } : {}),
      allowLocalHttp: s.allowLocalHttp,
      enabled: s.enabled,
    })),
    mergeDuplicates: cfg.mergeDuplicates,
    blockTop: cfg.blockTop,
    blockBottom: cfg.blockBottom,
    blockScroll: cfg.blockScroll,
    blockColor: cfg.blockColor,
    blockedKeywords: [...cfg.blockedKeywords],
  };
}

export type DanmakuLanMergeResult = {
  addedServers: number;
  updatedServers: number;
  addedKeywords: number;
  changed: boolean;
};

/** Upsert a single danmaku server (e.g. pushed from LAN browser page) by normalized URL. */
export function mergeSingleDanmakuServer(
  raw: Omit<DanmakuServer, "id"> & { id?: string },
): { added: boolean; server: DanmakuServer } | null {
  const normalized = normalizeServer({ ...raw, id: raw.id || createDanmakuServerId() });
  if (!normalized) return null;
  const targetKey = normalizedServerUrlKey(normalized.url);
  const existingIdx = currentConfig.servers.findIndex((s) => normalizedServerUrlKey(s.url) === targetKey);
  if (existingIdx >= 0) {
    const prev = currentConfig.servers[existingIdx];
    const updated: DanmakuServer = {
      ...prev,
      name: normalized.name,
      url: normalized.url,
      ...(normalized.token ? { token: normalized.token } : prev.token ? { token: prev.token } : {}),
      allowLocalHttp: normalized.allowLocalHttp,
      enabled: normalized.enabled,
    };
    const nextServers = [...currentConfig.servers];
    nextServers[existingIdx] = updated;
    persistConfig({ ...currentConfig, updatedAt: Date.now(), servers: nextServers });
    return { added: false, server: updated };
  }
  const usedIds = new Set(currentConfig.servers.map((s) => s.id));
  const id = usedIds.has(normalized.id) ? createDanmakuServerId() : normalized.id;
  const inserted = { ...normalized, id };
  persistConfig({ ...currentConfig, updatedAt: Date.now(), servers: [...currentConfig.servers, inserted] });
  return { added: true, server: inserted };
}

/** Merge incoming LAN danmaku servers & filter rules without clobbering device-local font size/style. */
export function mergeIncomingDanmakuConfig(
  incoming: LanSyncDanmakuConfig | null | undefined,
  installedSourceIds?: Iterable<string>,
): DanmakuLanMergeResult {
  if (!incoming || typeof incoming !== "object") {
    return { addedServers: 0, updatedServers: 0, addedKeywords: 0, changed: false };
  }
  const local = currentConfig;
  const incomingUpdatedAt = typeof incoming.updatedAt === "number" && Number.isFinite(incoming.updatedAt) && incoming.updatedAt > 0
    ? Math.floor(incoming.updatedAt)
    : (Array.isArray(incoming.servers) && incoming.servers.length > 0 ? 1 : 0);
  const incomingIsNewer =
    incomingUpdatedAt > local.updatedAt ||
    (local.updatedAt === 0 && Array.isArray(incoming.servers) && incoming.servers.length > 0);

  let addedServers = 0;
  let updatedServers = 0;
  const nextServers = local.servers.map((s) => ({ ...s }));
  const byUrl = new Map<string, number>();
  const usedIds = new Set<string>();
  nextServers.forEach((s, idx) => {
    byUrl.set(normalizedServerUrlKey(s.url), idx);
    usedIds.add(s.id);
  });

  for (const raw of Array.isArray(incoming.servers) ? incoming.servers : []) {
    const clean = normalizeServer({ ...raw, id: raw.id || createDanmakuServerId() });
    if (!clean) continue;
    const key = normalizedServerUrlKey(clean.url);
    const existingIdx = byUrl.get(key);
    if (existingIdx !== undefined) {
      const prev = nextServers[existingIdx];
      const shouldUpdateFields = incomingIsNewer || (!prev.token && Boolean(clean.token));
      if (shouldUpdateFields) {
        const nextItem: DanmakuServer = {
          ...prev,
          name: incomingIsNewer ? clean.name : prev.name,
          url: incomingIsNewer ? clean.url : prev.url,
          ...(clean.token ? { token: clean.token } : prev.token ? { token: prev.token } : {}),
          allowLocalHttp: incomingIsNewer ? clean.allowLocalHttp : prev.allowLocalHttp,
          enabled: incomingIsNewer ? clean.enabled : prev.enabled,
        };
        const changedItem =
          nextItem.name !== prev.name ||
          nextItem.url !== prev.url ||
          nextItem.token !== prev.token ||
          nextItem.allowLocalHttp !== prev.allowLocalHttp ||
          nextItem.enabled !== prev.enabled;
        if (changedItem) {
          nextServers[existingIdx] = nextItem;
          updatedServers += 1;
        }
      }
    } else if (nextServers.length < 32) {
      const id = usedIds.has(clean.id) ? createDanmakuServerId() : clean.id;
      usedIds.add(id);
      const inserted = { ...clean, id };
      byUrl.set(key, nextServers.length);
      nextServers.push(inserted);
      addedServers += 1;
    }
  }

  const seenKw = new Set(local.blockedKeywords.map((k) => k.toLowerCase()));
  const nextKeywords = [...local.blockedKeywords];
  let addedKeywords = 0;
  for (const rawKw of Array.isArray(incoming.blockedKeywords) ? incoming.blockedKeywords : []) {
    const kw = typeof rawKw === "string" ? rawKw.trim() : "";
    if (!kw) continue;
    const lower = kw.toLowerCase();
    if (!seenKw.has(lower) && nextKeywords.length < MAX_KEYWORDS) {
      seenKw.add(lower);
      nextKeywords.push(kw);
      addedKeywords += 1;
    }
  }

  const allowedSources = installedSourceIds ? new Set(installedSourceIds) : null;
  const nextAutoLoad = { ...local.autoLoadSources };
  let autoLoadChanged = false;
  if (incoming.autoLoadSources && typeof incoming.autoLoadSources === "object") {
    for (const [sid, val] of Object.entries(incoming.autoLoadSources)) {
      if (typeof val !== "boolean" || !sid.trim()) continue;
      if (allowedSources && !allowedSources.has(sid)) continue;
      if (incomingIsNewer || !(sid in nextAutoLoad)) {
        if (nextAutoLoad[sid] !== val) {
          nextAutoLoad[sid] = val;
          autoLoadChanged = true;
        }
      }
    }
  }

  let scalarChanged = false;
  const nextCfg: DanmakuConfig = {
    ...local,
    updatedAt: Math.max(local.updatedAt, incomingUpdatedAt),
    servers: nextServers,
    blockedKeywords: nextKeywords,
    autoLoadSources: nextAutoLoad,
  };
  if (incomingIsNewer) {
    if (typeof incoming.enabled === "boolean" && nextCfg.enabled !== incoming.enabled) {
      nextCfg.enabled = incoming.enabled;
      scalarChanged = true;
    }
    if ((incoming.autoMatchMode === "selected" || incoming.autoMatchMode === "all") && nextCfg.autoMatchMode !== incoming.autoMatchMode) {
      nextCfg.autoMatchMode = incoming.autoMatchMode;
      scalarChanged = true;
    }
    if (typeof incoming.mergeDuplicates === "boolean" && nextCfg.mergeDuplicates !== incoming.mergeDuplicates) {
      nextCfg.mergeDuplicates = incoming.mergeDuplicates;
      scalarChanged = true;
    }
    if (typeof incoming.blockTop === "boolean" && nextCfg.blockTop !== incoming.blockTop) {
      nextCfg.blockTop = incoming.blockTop;
      scalarChanged = true;
    }
    if (typeof incoming.blockBottom === "boolean" && nextCfg.blockBottom !== incoming.blockBottom) {
      nextCfg.blockBottom = incoming.blockBottom;
      scalarChanged = true;
    }
    if (typeof incoming.blockScroll === "boolean" && nextCfg.blockScroll !== incoming.blockScroll) {
      nextCfg.blockScroll = incoming.blockScroll;
      scalarChanged = true;
    }
    if (typeof incoming.blockColor === "boolean" && nextCfg.blockColor !== incoming.blockColor) {
      nextCfg.blockColor = incoming.blockColor;
      scalarChanged = true;
    }
  }

  const changed = addedServers > 0 || updatedServers > 0 || addedKeywords > 0 || autoLoadChanged || scalarChanged;
  if (changed) {
    persistConfig(normalizeConfig(nextCfg));
  }
  return { addedServers, updatedServers, addedKeywords, changed };
}

export function danmakuSeriesKey(sourceId: string, videoId: number): string {
  return `${sourceId || "default"}:${videoId}`;
}

export function getDanmakuBinding(sourceId: string, videoId: number): DanmakuSeriesBinding | null {
  if (!videoId) return null;
  return currentBindings[danmakuSeriesKey(sourceId, videoId)] ?? null;
}

export function saveDanmakuBinding(
  sourceId: string,
  videoId: number,
  binding: Omit<DanmakuSeriesBinding, "updatedAt" | "offsets"> & { offsets?: Record<string, number> },
): void {
  if (!videoId) return;
  const key = danmakuSeriesKey(sourceId, videoId);
  const prev = currentBindings[key];
  persistBindings({
    ...currentBindings,
    [key]: {
      ...binding,
      offsets: binding.offsets ?? prev?.offsets ?? {},
      updatedAt: Date.now(),
    },
  });
}

export function clearDanmakuBinding(sourceId: string, videoId: number): void {
  if (!videoId) return;
  const key = danmakuSeriesKey(sourceId, videoId);
  if (!(key in currentBindings)) return;
  const next = { ...currentBindings };
  delete next[key];
  persistBindings(next);
}

export function getDanmakuOffset(sourceId: string, videoId: number, epNum: number): number {
  const binding = getDanmakuBinding(sourceId, videoId);
  const val = binding?.offsets?.[String(epNum)];
  return typeof val === "number" && Number.isFinite(val) ? val : 0;
}

export function setDanmakuOffset(sourceId: string, videoId: number, epNum: number, offsetSec: number): void {
  if (!videoId) return;
  const key = danmakuSeriesKey(sourceId, videoId);
  const prev = currentBindings[key];
  const rounded = Math.round(clamp(offsetSec, -600, 600) * 10) / 10;
  const nextOffsets = { ...(prev?.offsets ?? {}) };
  if (rounded === 0) delete nextOffsets[String(epNum)];
  else nextOffsets[String(epNum)] = rounded;
  if (!prev) {
    if (rounded === 0) return;
    persistBindings({
      ...currentBindings,
      [key]: {
        serverId: "",
        animeId: "",
        animeTitle: "",
        episodes: [],
        manual: false,
        updatedAt: Date.now(),
        offsets: nextOffsets,
      },
    });
    return;
  }
  persistBindings({
    ...currentBindings,
    [key]: { ...prev, offsets: nextOffsets, updatedAt: Date.now() },
  });
}

export function subscribeDanmakuBindings(listener: () => void): () => void {
  bindingListeners.add(listener);
  return () => bindingListeners.delete(listener);
}

export function getDanmakuServerById(id: string): DanmakuServer | undefined {
  return currentConfig.servers.find((s) => s.id === id);
}

export function getEnabledDanmakuServers(config: DanmakuConfig = currentConfig): DanmakuServer[] {
  return config.servers.filter((s) => s.enabled && s.url.trim().length > 0);
}
