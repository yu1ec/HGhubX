import { useState } from "react";
import { api, isMobile } from "../../shared/api/api";
import { formatUserError } from "../../shared/api/errorFormat";
import type { DanmakuServer } from "../../shared/api/types";
import { tr } from "../../shared/i18n";
import { Button, Input, SegmentedControl, Surface } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { IChevronDown, IChevronUp, IChevR, IClose, IDanmaku, IPlus, IRefresh, ISettings, ITrash } from "../../shared/ui/icons";
import { ConfirmDialog, DialogHeader, Modal, Sheet, Toggle } from "../../shared/ui/ui";
import {
  addDanmakuServer,
  moveDanmakuServer,
  removeDanmakuServer,
  updateDanmakuConfig,
  updateDanmakuServer,
  useDanmakuConfig,
  type DanmakuArea,
  type DanmakuMaxDensity,
  type DanmakuSpeed,
} from "./danmakuStore";
import "./danmaku.css";

const AREA_OPTIONS: readonly DanmakuArea[] = [0.25, 0.5, 0.75, 1];
const SPEED_OPTIONS: readonly DanmakuSpeed[] = [0.6, 1, 1.35, 1.7];
const DENSITY_OPTIONS: readonly DanmakuMaxDensity[] = [25, 50, 80, 120, 0];

function ServerEditorDialog({
  open,
  initial,
  onClose,
}: {
  open: boolean;
  initial: DanmakuServer | null;
  onClose: () => void;
}) {
  const [name, setName] = useState(initial?.name ?? "");
  const [url, setUrl] = useState(initial?.url ?? "");
  const [token, setToken] = useState(initial?.token ?? "");
  const [allowLocalHttp, setAllowLocalHttp] = useState(initial?.allowLocalHttp ?? false);
  const [testing, setTesting] = useState(false);
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [err, setErr] = useState("");

  const handleTest = async () => {
    const target = url.trim();
    if (!target) {
      setErr(tr("danmaku.serverUrlRequired"));
      return;
    }
    setErr("");
    setTestMsg(null);
    setTesting(true);
    try {
      const res = await api.danmakuTestServer({
        serverUrl: target,
        token: token.trim() || null,
        allowLocalHttp,
      });
      if (res.ok) {
        setTestMsg({ ok: true, text: tr("danmaku.testOkMs", res.latencyMs) });
      } else {
        setTestMsg({
          ok: false,
          text: res.message ? formatUserError(res.message) : tr("danmaku.testFailed"),
        });
      }
    } catch (e) {
      setTestMsg({ ok: false, text: formatUserError(e) });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = () => {
    const target = url.trim();
    if (!target) {
      setErr(tr("danmaku.serverUrlRequired"));
      return;
    }
    if (!/^https?:\/\//i.test(target)) {
      setErr(tr("danmaku.serverUrlInvalid"));
      return;
    }
    if (!allowLocalHttp && /^http:\/\//i.test(target)) {
      setErr(tr("danmaku.enableLocalHttpHint"));
      return;
    }
    const cleanName = name.trim() || target.replace(/^https?:\/\//i, "").split("/")[0] || tr("danmaku.title");
    if (initial) {
      updateDanmakuServer(initial.id, {
        name: cleanName,
        url: target,
        token: token.trim() || undefined,
        allowLocalHttp,
      });
    } else {
      addDanmakuServer({
        name: cleanName,
        url: target,
        token: token.trim() || undefined,
        allowLocalHttp,
        enabled: true,
      });
    }
    onClose();
  };

  const body = (
    <div data-sheet-body="" className="hg-dm-sheet hg-dm-sheet-dialog">
      <DialogHeader
        title={initial ? tr("danmaku.editServer") : tr("danmaku.addServer")}
        onClose={onClose}
      />
      <div className="hg-dm-scroll">
      <div className="hg-dm-field">
        <label htmlFor="hg-dm-name">{tr("danmaku.serverName")}</label>
        <Input
          id="hg-dm-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={tr("danmaku.serverNamePlaceholder")}
        />
      </div>
      <div className="hg-dm-field">
        <label htmlFor="hg-dm-url">{tr("danmaku.serverUrl")}</label>
        <Input
          id="hg-dm-url"
          value={url}
          onChange={(e) => { setUrl(e.target.value); setErr(""); setTestMsg(null); }}
          placeholder="https://danmu.example.com/token"
        />
      </div>
      <div className="hg-dm-field">
        <label htmlFor="hg-dm-token">{tr("danmaku.serverToken")}</label>
        <Input
          id="hg-dm-token"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder={tr("danmaku.serverTokenPlaceholder")}
        />
      </div>
      <div className="hg-dm-row">
        <div className="flex-1 min-w-0">
          <div className="text-[13.5px] text-on">{tr("danmaku.allowLocalHttp")}</div>
          <div className="text-[12px] text-mut">{tr("danmaku.allowLocalHttpDesc")}</div>
        </div>
        <Toggle
          desktop
          on={allowLocalHttp}
          onChange={setAllowLocalHttp}
          label={tr("danmaku.allowLocalHttp")}
        />
      </div>
      {err && <div className="text-[12.5px] text-err" role="alert">{err}</div>}
      {testMsg && (
        <div className={`text-[12.5px] ${testMsg.ok ? "text-ok" : "text-err"}`} role="status">
          {testMsg.text}
        </div>
      )}
      </div>
      <div className="hg-dm-footer">
        <Button type="button" variant="secondary" disabled={testing} onClick={() => void handleTest()}>
          {testing ? <Loader className="w-4 h-4 spinner" /> : <IRefresh size={14} />}
          <span>{tr("danmaku.testConnection")}</span>
        </Button>
        <Button type="button" variant="primary" onClick={handleSave}>
          {tr("common.save")}
        </Button>
      </div>
    </div>
  );

  if (isMobile) {
    return (
      <Sheet open={open} onClose={onClose} label={initial ? tr("danmaku.editServer") : tr("danmaku.addServer")} avoidNativeKeyboard>
        {body}
      </Sheet>
    );
  }
  return (
    <Modal open={open} onClose={onClose} width={460} label={initial ? tr("danmaku.editServer") : tr("danmaku.addServer")}>
      {body}
    </Modal>
  );
}

export function DanmakuStyleControls() {
  const cfg = useDanmakuConfig();
  const [kwInput, setKwInput] = useState("");

  const addKeyword = () => {
    const val = kwInput.trim();
    if (!val) return;
    if (!cfg.blockedKeywords.includes(val)) {
      updateDanmakuConfig({ blockedKeywords: [...cfg.blockedKeywords, val] });
    }
    setKwInput("");
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="hg-dm-field">
        <div className="flex items-center justify-between text-[13px]">
          <span className="text-on">{tr("danmaku.opacity")}</span>
          <span className="text-mut tabular-nums">{Math.round(cfg.opacity * 100)}%</span>
        </div>
        <input
          type="range"
          className="hg-dm-range"
          min={20}
          max={100}
          step={2}
          aria-label={tr("danmaku.opacity")}
          value={Math.round(cfg.opacity * 100)}
          onChange={(e) => updateDanmakuConfig({ opacity: Number(e.target.value) / 100 })}
        />
      </div>
      <div className="hg-dm-field">
        <div className="flex items-center justify-between text-[13px]">
          <span className="text-on">{tr("danmaku.fontSize")}</span>
          <span className="text-mut tabular-nums">{cfg.fontSize}px</span>
        </div>
        <input
          type="range"
          className="hg-dm-range"
          min={14}
          max={32}
          step={1}
          aria-label={tr("danmaku.fontSize")}
          value={cfg.fontSize}
          onChange={(e) => updateDanmakuConfig({ fontSize: Number(e.target.value) })}
        />
      </div>
      <div className="hg-dm-field">
        <label>{tr("danmaku.area")}</label>
        <SegmentedControl
          className="w-full"
          aria-label={tr("danmaku.area")}
          activeIndex={Math.max(0, AREA_OPTIONS.indexOf(cfg.area))}
        >
          {AREA_OPTIONS.map((a) => (
            <Button key={a} type="button" aria-pressed={cfg.area === a} onClick={() => updateDanmakuConfig({ area: a })}>
              {a === 1 ? tr("danmaku.areaFull") : `${Math.round(a * 100)}%`}
            </Button>
          ))}
        </SegmentedControl>
      </div>
      <div className="hg-dm-field">
        <label>{tr("danmaku.speed")}</label>
        <SegmentedControl
          className="w-full"
          aria-label={tr("danmaku.speed")}
          activeIndex={Math.max(0, SPEED_OPTIONS.indexOf(cfg.speed))}
        >
          {SPEED_OPTIONS.map((sp) => (
            <Button key={sp} type="button" aria-pressed={cfg.speed === sp} onClick={() => updateDanmakuConfig({ speed: sp })}>
              {sp === 0.6 ? tr("danmaku.speedSlow") : sp === 1 ? tr("danmaku.speedNormal") : sp === 1.35 ? tr("danmaku.speedFast") : tr("danmaku.speedVeryFast")}
            </Button>
          ))}
        </SegmentedControl>
      </div>
      <div className="hg-dm-field">
        <label>{tr("danmaku.maxDensity")}</label>
        {isMobile ? (
          <div className="ios-option-grid w-full" data-count={DENSITY_OPTIONS.length} role="group" aria-label={tr("danmaku.maxDensity")}>
            {DENSITY_OPTIONS.map((d) => (
              <Button
                key={d}
                type="button"
                aria-pressed={cfg.maxOnScreen === d}
                onClick={() => updateDanmakuConfig({ maxOnScreen: d })}
                className="ios-filter-pill is-toolbar-action min-h-10 px-2 text-[12.5px] whitespace-nowrap"
              >
                {d === 0 ? tr("danmaku.unlimited") : String(d)}
              </Button>
            ))}
          </div>
        ) : (
          <SegmentedControl
            className="w-full"
            aria-label={tr("danmaku.maxDensity")}
            activeIndex={Math.max(0, DENSITY_OPTIONS.indexOf(cfg.maxOnScreen))}
          >
            {DENSITY_OPTIONS.map((d) => (
              <Button key={d} type="button" aria-pressed={cfg.maxOnScreen === d} onClick={() => updateDanmakuConfig({ maxOnScreen: d })}>
                {d === 0 ? tr("danmaku.unlimited") : String(d)}
              </Button>
            ))}
          </SegmentedControl>
        )}
      </div>
      <Surface className="hg-dm-group">
        <div className="hg-dm-row">
          <span className="text-[13.5px] text-on">{tr("danmaku.mergeDuplicates")}</span>
          <Toggle desktop on={cfg.mergeDuplicates} onChange={(v) => updateDanmakuConfig({ mergeDuplicates: v })} label={tr("danmaku.mergeDuplicates")} />
        </div>
        <div className="hg-dm-row">
          <span className="text-[13.5px] text-on">{tr("danmaku.blockTop")}</span>
          <Toggle desktop on={cfg.blockTop} onChange={(v) => updateDanmakuConfig({ blockTop: v })} label={tr("danmaku.blockTop")} />
        </div>
        <div className="hg-dm-row">
          <span className="text-[13.5px] text-on">{tr("danmaku.blockBottom")}</span>
          <Toggle desktop on={cfg.blockBottom} onChange={(v) => updateDanmakuConfig({ blockBottom: v })} label={tr("danmaku.blockBottom")} />
        </div>
        <div className="hg-dm-row">
          <span className="text-[13.5px] text-on">{tr("danmaku.blockScroll")}</span>
          <Toggle desktop on={cfg.blockScroll} onChange={(v) => updateDanmakuConfig({ blockScroll: v })} label={tr("danmaku.blockScroll")} />
        </div>
        <div className="hg-dm-row">
          <span className="text-[13.5px] text-on">{tr("danmaku.blockColor")}</span>
          <Toggle desktop on={cfg.blockColor} onChange={(v) => updateDanmakuConfig({ blockColor: v })} label={tr("danmaku.blockColor")} />
        </div>
      </Surface>
      <div className="hg-dm-field">
        <label htmlFor="hg-dm-kw">{tr("danmaku.blockedKeywords")}</label>
        <div className="flex items-stretch gap-2">
          <Input
            id="hg-dm-kw"
            className={`flex-1 min-w-0 ${isMobile ? "min-h-11 text-[16px]" : "min-h-10"}`}
            value={kwInput}
            onChange={(e) => setKwInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addKeyword(); } }}
            placeholder={tr("danmaku.blockedKeywordsPlaceholder")}
          />
          <Button type="button" variant="secondary" className={isMobile ? "min-h-11 px-4 shrink-0" : "min-h-10 px-4 shrink-0"} onClick={addKeyword}>{tr("common.add")}</Button>
        </div>
        {cfg.blockedKeywords.length > 0 && (
          <div className="flex flex-wrap gap-1.5 pt-1">
            {cfg.blockedKeywords.map((kw) => (
              <span key={kw} className="hg-dm-chip">
                <span>{kw}</span>
                <button
                  type="button"
                  aria-label={tr("common.remove")}
                  onClick={() => updateDanmakuConfig({ blockedKeywords: cfg.blockedKeywords.filter((k) => k !== kw) })}
                >
                  <IClose size={11} />
                </button>
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function DanmakuServerManagerModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const cfg = useDanmakuConfig();
  const [editing, setEditing] = useState<DanmakuServer | null | undefined>(undefined);
  const [deleting, setDeleting] = useState<DanmakuServer | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; text: string }>>({});

  const runTest = async (srv: DanmakuServer) => {
    setTestingId(srv.id);
    try {
      const res = await api.danmakuTestServer({
        serverUrl: srv.url,
        token: srv.token || null,
        allowLocalHttp: srv.allowLocalHttp,
      });
      setTestResults((prev) => ({
        ...prev,
        [srv.id]: res.ok
          ? { ok: true, text: tr("danmaku.testOkMs", res.latencyMs) }
          : { ok: false, text: res.message ? formatUserError(res.message) : tr("danmaku.testFailed") },
      }));
    } catch (e) {
      setTestResults((prev) => ({ ...prev, [srv.id]: { ok: false, text: formatUserError(e) } }));
    } finally {
      setTestingId(null);
    }
  };

  const content = (
    <div data-sheet-body="" className="hg-dm-sheet hg-dm-sheet-dialog">
      <DialogHeader
        title={tr("danmaku.serversTitle")}
        onClose={onClose}
      />
      <div className="hg-dm-scroll">
      <Surface className="hg-dm-group">
        <div className="hg-dm-row-stack">
          <div className="flex-1 min-w-0">
            <div className="text-[13.5px] text-on">{tr("danmaku.autoMatchMode")}</div>
            <div className="text-[12px] text-mut">{tr("danmaku.autoMatchModeDesc")}</div>
          </div>
          <SegmentedControl
            className="w-full"
            aria-label={tr("danmaku.autoMatchMode")}
            activeIndex={cfg.autoMatchMode === "all" ? 1 : 0}
          >
            <Button type="button" aria-pressed={cfg.autoMatchMode === "selected"} onClick={() => updateDanmakuConfig({ autoMatchMode: "selected" })}>
              {tr("danmaku.autoMatchSelected")}
            </Button>
            <Button type="button" aria-pressed={cfg.autoMatchMode === "all"} onClick={() => updateDanmakuConfig({ autoMatchMode: "all" })}>
              {tr("danmaku.autoMatchAll")}
            </Button>
          </SegmentedControl>
        </div>
      </Surface>
      <div className="hg-dm-section-head">
        <span className="text-[13px] font-medium text-on">
          {tr("danmaku.serversTitle")}{cfg.servers.length > 0 ? ` (${cfg.servers.length})` : ""}
        </span>
        <Button type="button" variant="primary" className="min-h-9 px-3.5 text-[12.5px] inline-flex items-center gap-1.5" onClick={() => setEditing(null)}>
          <IPlus size={14} />
          <span>{tr("danmaku.addServer")}</span>
        </Button>
      </div>
      {cfg.servers.length === 0 ? (
        <Surface className="p-4 text-center text-[13px] text-mut">
          {tr("danmaku.noServersHint")}
        </Surface>
      ) : (
        <div className="flex flex-col gap-2">
          {cfg.servers.map((srv, idx) => {
            const trs = testResults[srv.id];
            return (
              <div key={srv.id} className="hg-dm-server-card">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="text-[14px] font-medium text-on truncate">{srv.name}</div>
                    <div className="text-[11.5px] text-mut truncate">
                      {srv.url}
                      {srv.allowLocalHttp ? ` · ${tr("danmaku.localHttpBadge")}` : ""}
                    </div>
                  </div>
                  <Toggle
                    desktop
                    on={srv.enabled}
                    onChange={(on) => updateDanmakuServer(srv.id, { enabled: on })}
                    label={srv.name}
                  />
                </div>
                {trs && (
                  <div className={`text-[12px] ${trs.ok ? "text-ok" : "text-err"}`}>{trs.text}</div>
                )}
                <div className="hg-dm-card-actions">
                  {cfg.servers.length > 1 && (
                    <div className="flex items-center gap-1.5">
                      <Button
                        type="button"
                        variant="secondary"
                        className="hg-dm-icon-act"
                        aria-label={tr("danmaku.moveUp")}
                        title={tr("danmaku.moveUp")}
                        disabled={idx === 0}
                        onClick={() => moveDanmakuServer(srv.id, -1)}
                      >
                        <IChevronUp size={15} />
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        className="hg-dm-icon-act"
                        aria-label={tr("danmaku.moveDown")}
                        title={tr("danmaku.moveDown")}
                        disabled={idx === cfg.servers.length - 1}
                        onClick={() => moveDanmakuServer(srv.id, 1)}
                      >
                        <IChevronDown size={15} />
                      </Button>
                    </div>
                  )}
                  <div className="ml-auto flex items-center gap-1.5">
                    <Button
                      type="button"
                      variant="secondary"
                      className="hg-dm-card-btn"
                      disabled={testingId === srv.id}
                      onClick={() => void runTest(srv)}
                    >
                      {testingId === srv.id ? <Loader className="w-3.5 h-3.5 spinner" /> : tr("danmaku.testConnection")}
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      className="hg-dm-card-btn"
                      onClick={() => setEditing(srv)}
                    >
                      {tr("common.edit")}
                    </Button>
                    <Button
                      type="button"
                      variant="danger"
                      className="hg-dm-icon-act"
                      aria-label={tr("common.delete")}
                      title={tr("common.delete")}
                      onClick={() => setDeleting(srv)}
                    >
                      <ITrash size={15} />
                    </Button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
      <div className="pt-2 border-t border-[var(--ios-edge)] shrink-0">
        <div className="text-[13px] font-medium text-on mb-2">{tr("danmaku.styleAndFilters")}</div>
        <DanmakuStyleControls />
      </div>
      </div>
      {editing !== undefined && (
        <ServerEditorDialog
          key={editing?.id ?? "new"}
          open
          initial={editing}
          onClose={() => setEditing(undefined)}
        />
      )}
      <ConfirmDialog
        open={Boolean(deleting)}
        onClose={() => setDeleting(null)}
        title={tr("danmaku.deleteServerTitle")}
        body={tr("danmaku.deleteServerBody", deleting?.name ?? "")}
        confirmLabel={tr("common.delete")}
        onConfirm={() => {
          if (deleting) removeDanmakuServer(deleting.id);
          setDeleting(null);
        }}
      />
    </div>
  );

  if (isMobile) {
    return (
      <Sheet open={open} onClose={onClose} label={tr("danmaku.title")} avoidNativeKeyboard>
        {content}
      </Sheet>
    );
  }
  return (
    <Modal open={open} onClose={onClose} width={540} label={tr("danmaku.title")}>
      {content}
    </Modal>
  );
}

export default function DanmakuSettings() {
  const cfg = useDanmakuConfig();
  const [managerOpen, setManagerOpen] = useState(false);
  const enabledCount = cfg.servers.filter((s) => s.enabled).length;

  return (
    <>
      <div className="ios-settings-row">
        <span className="ios-setting-icon"><IDanmaku size={16} /></span>
        <div className="flex-1 min-w-0">
          <div className="text-[14px] text-on">{tr("danmaku.title")}</div>
        </div>
        <Toggle
          desktop
          on={cfg.enabled}
          onChange={(on) => updateDanmakuConfig({ enabled: on })}
          label={tr("danmaku.title")}
        />
      </div>
      <Button type="button" onClick={() => setManagerOpen(true)} className="ios-settings-row text-left pressable">
        <span className="ios-setting-icon"><ISettings size={16} /></span>
        <div className="flex-1 min-w-0">
          <div className="text-[14px] text-on">{tr("danmaku.manageServers")}</div>
          <div className="text-[12px] text-mut">
            {cfg.servers.length > 0
              ? tr("danmaku.settingsSummary", enabledCount, cfg.servers.length)
              : tr("danmaku.noServersShort")}
          </div>
        </div>
        <IChevR size={15} className="text-mut" />
      </Button>
      {managerOpen && <DanmakuServerManagerModal open={managerOpen} onClose={() => setManagerOpen(false)} />}
    </>
  );
}
