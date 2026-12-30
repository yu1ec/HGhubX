import { api, isMobile, platform } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import { applyIncomingSourceOrganization } from "../../shared/lan/merge";
import type { LanDeviceKind, LanSyncPayload } from "../../shared/lan/types";
import { notifySourceChanged } from "../../shared/lib/sourceEvents";
import { mergeContentPreferences } from "../../shared/model/contentPreferences";
import type { AccountState } from "../../shared/model/store";
import { autoLineEnabled, setAutoLine } from "../../shared/network/autoLine";
import { mergeIncomingDanmakuConfig } from "../danmaku/danmakuStore";
export {
  enterLanInterconnectForeground,
  isLanInterconnectForegroundActive,
  leaveLanInterconnectForeground,
} from "./lanForeground";

export function standardDeviceKind(): LanDeviceKind {
  return isMobile ? "phone" : "desktop";
}

export function defaultStandardDeviceName(): string {
  if (platform === "ios") return "iPhone";
  if (platform === "android") return tr("tvSync.androidPhone");
  if (platform === "harmony") return "HarmonyOS";
  if (platform === "macos") return "Mac";
  if (platform === "windows") return "Windows";
  return "Linux";
}

export function notifyLanSourceChanged(): void {
  notifySourceChanged();
}

export type StandardLanSyncContext = {
  installedSourceIds?: Iterable<string>;
  activeSourceId?: string | null;
  accountScope: string;
  mergePeerLibraries: AccountState["mergePeerLibraries"];
  setPreferHevc: (on: boolean) => void;
  setSkipIntroSecs?: (secs: number) => void;
  setSkipOutroSecs?: (secs: number) => void;
  setHlsAdFilter?: (on: boolean) => void;
  setAutoplayNext?: (on: boolean) => void;
};

/** Apply an incoming v2 LAN sync payload safely for Standard edition (source-scoped, non-destructive). */
export async function applyStandardLanSyncPayload(
  payload: LanSyncPayload,
  ctx: StandardLanSyncContext,
): Promise<string> {
  let installedIds: string[] | undefined;
  let activeSid: string | null = ctx.activeSourceId?.trim() || null;
  try {
    const state = await api.sourceState();
    installedIds = state.sources.map((s) => s.id);
    if (state.activeSourceId?.trim()) {
      activeSid = state.activeSourceId.trim();
    }
  } catch {
    installedIds = ctx.installedSourceIds ? [...ctx.installedSourceIds] : undefined;
  }

  let pulled = 0;
  const extras: string[] = [];
  if (payload.libraries) {
    const res = ctx.mergePeerLibraries(payload.libraries, installedIds, ctx.accountScope);
    pulled += res.addedFavs + res.addedPostFavs + res.updatedHistory;
  }
  if (payload.contentPrefs) {
    mergeContentPreferences({
      blockedTags: payload.contentPrefs.blockedTags,
      pinnedTags: payload.contentPrefs.pinnedTags,
    });
  }
  if (payload.sourceOrg) {
    applyIncomingSourceOrganization(payload.sourceOrg, installedIds);
  }
  if (payload.danmakuConfig) {
    const dmRes = mergeIncomingDanmakuConfig(payload.danmakuConfig, installedIds);
    if (dmRes.changed) extras.push(tr("lan.danmakuSynced"));
  }
  if (payload.playbackPrefs) {
    const pb = payload.playbackPrefs;
    if (typeof pb.preferHevc === "boolean") {
      ctx.setPreferHevc(pb.preferHevc);
    }
    if (typeof pb.skipIntroSecs === "number" && Number.isFinite(pb.skipIntroSecs)) {
      ctx.setSkipIntroSecs?.(pb.skipIntroSecs);
    }
    if (typeof pb.skipOutroSecs === "number" && Number.isFinite(pb.skipOutroSecs)) {
      ctx.setSkipOutroSecs?.(pb.skipOutroSecs);
    }
    if (typeof pb.hlsAdFilter === "boolean") {
      ctx.setHlsAdFilter?.(pb.hlsAdFilter);
    }
    if (typeof pb.autoplayNext === "boolean") {
      ctx.setAutoplayNext?.(pb.autoplayNext);
    }
    const activeLine = activeSid && pb.lineBySource ? pb.lineBySource[activeSid] : undefined;
    let lineApplied = false;
    if (typeof pb.autoLine === "boolean") {
      await setAutoLine(pb.autoLine).catch(() => {});
      if (!pb.autoLine && activeLine) {
        await api.lineSet(activeLine).then(() => { lineApplied = true; }).catch(() => {});
      }
    } else if (activeLine && !autoLineEnabled()) {
      await api.lineSet(activeLine).then(() => { lineApplied = true; }).catch(() => {});
    }
    if (lineApplied) {
      window.dispatchEvent(new Event("hg:line-changed"));
    }
  }
  if (payload.networkProxy) {
    const px = payload.networkProxy;
    if (px.mode === "system" || px.mode === "off" || (px.mode === "custom" && px.url?.trim())) {
      await api
        .proxySet(px.mode, px.mode === "custom" ? (px.url?.trim() || "") : "")
        .then(() => {
          window.dispatchEvent(new Event("hg:proxy-changed"));
          extras.push(tr("lan.proxySynced"));
        })
        .catch(() => {});
    }
  }
  const parts = [
    ...(pulled > 0 ? [tr("tvSync.pulled", pulled)] : []),
    ...extras,
  ];
  return parts.length > 0
    ? `${tr("lan.syncComplete")} · ${parts.join(" · ")}`
    : tr("lan.syncComplete");
}
