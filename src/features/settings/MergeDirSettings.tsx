import { useCallback, useEffect, useState } from "react";
import { api, isAndroid, isMobile } from "../../shared/api/api";
import { formatUserError } from "../../shared/api/errorFormat";
import type { DownloadMergeDir } from "../../shared/api/types";
import { tr } from "../../shared/i18n";
import { Button, Input } from "../../shared/ui/ios/controls";
import { IFileText } from "../../shared/ui/icons";
import { useToast } from "../../shared/model/store";

type DownloadDirBridge = {
  pickDirectory?: () => string;
  hasStorageAccess?: () => boolean;
  requestStorageAccess?: () => boolean;
};

function downloadBridge(): DownloadDirBridge | undefined {
  return (window as Window & { __HG_DOWNLOAD__?: DownloadDirBridge }).__HG_DOWNLOAD__;
}

function ensureAndroidStorageAccess(toast: (message: string) => void): boolean {
  if (!isAndroid) return true;
  const bridge = downloadBridge();
  if (!bridge || typeof bridge.hasStorageAccess !== "function") return true;
  // Chromium JavaBridge 要求方法留在注入对象上调用。
  if (bridge.hasStorageAccess()) return true;
  try { bridge.requestStorageAccess?.(); } catch { /* 权限页打不开时仍提示用户 */ }
  toast(tr("error.downloadMergeDirNeedStorage"));
  return false;
}

export default function MergeDirSettings() {
  const toast = useToast();
  const [mergeDir, setMergeDir] = useState<DownloadMergeDir | null>(null);
  const [draft, setDraft] = useState("");
  const loadMergeDir = useCallback(async () => {
    try {
      const next = await api.downloadMergeDir();
      setMergeDir(next);
      setDraft(next.dir);
    } catch (e) {
      toast(formatUserError(e));
    }
  }, [toast]);
  useEffect(() => { void loadMergeDir(); }, [loadMergeDir]);

  const saveMergeDir = async (dir: string | null) => {
    try {
      const next = await api.downloadSetMergeDir(dir);
      setMergeDir(next);
      setDraft(next.dir);
      toast(tr("download.mergeDirSaved"));
    } catch (e) {
      if (dir !== null && isAndroid) {
        const bridge = downloadBridge();
        if (bridge && typeof bridge.hasStorageAccess === "function" && !bridge.hasStorageAccess()) {
          ensureAndroidStorageAccess(toast);
          return;
        }
      }
      toast(formatUserError(e));
    }
  };

  const pickMergeDir = async () => {
    if (!ensureAndroidStorageAccess(toast)) return;
    try {
      let picked = "";
      if (isAndroid) {
        const bridge = downloadBridge();
        if (!bridge || typeof bridge.pickDirectory !== "function") {
          toast(tr("error.downloadMergeDirPickFailed"));
          return;
        }
        picked = bridge.pickDirectory() ?? "";
      } else {
        picked = (await api.downloadPickMergeDir()) ?? "";
      }
      if (picked) await saveMergeDir(picked);
    } catch (e) {
      toast(formatUserError(e));
    }
  };

  return (
    <div className="ios-settings-row flex-wrap">
      <span className="ios-setting-icon"><IFileText size={16} /></span>
      <div className="flex-1 min-w-0">
        <div className="text-[14px] text-on">{tr("download.mergeDir")}</div>
      </div>
      <div className="basis-full pt-0.5 flex flex-col gap-2">
        <Input value={draft} onChange={(e) => setDraft(e.target.value)} aria-label={tr("download.mergeDir")}
          className="w-full" spellCheck={false} autoCapitalize="off" autoCorrect="off" />
        <div className="flex items-center gap-3">
          {(!isMobile || isAndroid) && (
            <Button onClick={() => void pickMergeDir()} className="text-[12px] text-primary pressable">{tr("download.chooseMergeDir")}</Button>
          )}
          <Button onClick={() => void saveMergeDir(draft)} className="text-[12px] text-primary pressable">{tr("download.saveMergeDir")}</Button>
          <Button disabled={!mergeDir?.custom} onClick={() => void saveMergeDir(null)} className="text-[12px] text-mut pressable">{tr("download.resetMergeDir")}</Button>
        </div>
      </div>
    </div>
  );
}
