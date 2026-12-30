import { useEffect, useState } from "react";
import { api } from "../shared/api/api";
import { formatUserError } from "../shared/api/errorFormat";
import type { DanmakuAnimeOption, DanmakuEpisodeOption, DanmakuServer } from "../shared/api/types";
import { tr } from "../shared/i18n";
import {
  addDanmakuServer,
  getEnabledDanmakuServers,
  moveDanmakuServer,
  removeDanmakuServer,
  updateDanmakuConfig,
  updateDanmakuServer,
  useDanmakuConfig,
  type DanmakuArea,
  type DanmakuMaxDensity,
  type DanmakuSpeed,
} from "../features/danmaku/danmakuStore";
import type { DanmakuController } from "../features/danmaku/useDanmakuSession";
import { TvModal } from "./ui";

const AREA_OPTIONS: readonly DanmakuArea[] = [0.25, 0.5, 0.75, 1];
const SPEED_OPTIONS: readonly DanmakuSpeed[] = [0.6, 1, 1.35, 1.7];
const FONT_OPTIONS = [18, 22, 26, 30, 32] as const;
const OPACITY_OPTIONS = [0.4, 0.6, 0.8, 1] as const;
const DENSITY_OPTIONS: readonly DanmakuMaxDensity[] = [25, 50, 80, 120, 0];

export function TvDanmakuSettingsModal({
  onClose,
  onGoSync,
}: {
  onClose: () => void;
  onGoSync?: () => void;
}) {
  const cfg = useDanmakuConfig();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [allowLocalHttp, setAllowLocalHttp] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [testingSrvId, setTestingSrvId] = useState<string | null>(null);
  const [srvTestMsg, setSrvTestMsg] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [kwDraft, setKwDraft] = useState("");

  const resetForm = () => {
    setEditingId(null);
    setName("");
    setUrl("");
    setToken("");
    setAllowLocalHttp(false);
    setMsg(null);
  };

  const beginEdit = (srv: DanmakuServer) => {
    setEditingId(srv.id);
    setName(srv.name);
    setUrl(srv.url);
    setToken(srv.token ?? "");
    setAllowLocalHttp(Boolean(srv.allowLocalHttp));
    setMsg(null);
  };

  const handleTest = async () => {
    const target = url.trim();
    if (!target) {
      setMsg({ ok: false, text: tr("danmaku.serverUrlRequired") });
      return;
    }
    setTesting(true);
    setMsg(null);
    try {
      const res = await api.danmakuTestServer({
        serverUrl: target,
        token: token.trim() || null,
        allowLocalHttp,
      });
      setMsg(res.ok
        ? { ok: true, text: tr("danmaku.testOkMs", res.latencyMs) }
        : { ok: false, text: res.message ? formatUserError(res.message) : tr("danmaku.testFailed") });
    } catch (e) {
      setMsg({ ok: false, text: formatUserError(e) });
    } finally {
      setTesting(false);
    }
  };

  const handleTestServer = async (srv: DanmakuServer) => {
    setTestingSrvId(srv.id);
    try {
      const res = await api.danmakuTestServer({
        serverUrl: srv.url,
        token: srv.token || null,
        allowLocalHttp: srv.allowLocalHttp,
      });
      setSrvTestMsg((prev) => ({
        ...prev,
        [srv.id]: res.ok
          ? { ok: true, text: tr("danmaku.testOkMs", res.latencyMs) }
          : { ok: false, text: res.message ? formatUserError(res.message) : tr("danmaku.testFailed") },
      }));
    } catch (e) {
      setSrvTestMsg((prev) => ({ ...prev, [srv.id]: { ok: false, text: formatUserError(e) } }));
    } finally {
      setTestingSrvId(null);
    }
  };

  const handleSaveServer = () => {
    const target = url.trim();
    if (!target) {
      setMsg({ ok: false, text: tr("danmaku.serverUrlRequired") });
      return;
    }
    if (!/^https?:\/\//i.test(target)) {
      setMsg({ ok: false, text: tr("danmaku.serverUrlInvalid") });
      return;
    }
    if (!allowLocalHttp && /^http:\/\//i.test(target)) {
      setMsg({ ok: false, text: tr("danmaku.enableLocalHttpHint") });
      return;
    }
    const cleanName = name.trim() || target.replace(/^https?:\/\//i, "").split("/")[0] || tr("danmaku.title");
    if (editingId) {
      updateDanmakuServer(editingId, {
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
    resetForm();
  };

  const handleAddKeyword = () => {
    const val = kwDraft.trim();
    if (!val) return;
    if (!cfg.blockedKeywords.some((k) => k.toLowerCase() === val.toLowerCase())) {
      updateDanmakuConfig({ blockedKeywords: [...cfg.blockedKeywords, val] });
    }
    setKwDraft("");
  };

  return (
    <TvModal id="tv-danmaku-settings" title={tr("danmaku.title")} onClose={onClose}>
      <div className="tv-dm-stack">
        {onGoSync && (
          <div className="tv-dm-lan-banner" data-tv-region="dm-lan-shortcut">
            <div className="tv-dm-lan-copy">
              <strong>{tr("tv.syncDanmakuViaLanTitle")}</strong>
              <span>{tr("tv.syncDanmakuViaLanDesc")}</span>
            </div>
            <button
              type="button"
              className="tv-primary"
              data-tv-initial=""
              data-tv-focus="dm-go-sync"
              onClick={onGoSync}
            >
              {tr("lan.quickTransfer")}
            </button>
          </div>
        )}

        <div className="tv-dm-section">
          <h3>{tr("danmaku.serversTitle")}{cfg.servers.length > 0 ? ` (${cfg.servers.length})` : ""}</h3>
          {cfg.servers.length > 0 ? (
            <div className="tv-dm-server-list">
              {cfg.servers.map((srv, idx) => {
                const tRes = srvTestMsg[srv.id];
                return (
                  <div key={srv.id} className="tv-dm-server-card">
                    <div className="tv-dm-server-info">
                      <strong>{srv.name}</strong>
                      <small>
                        {srv.url}
                        {srv.allowLocalHttp ? ` · ${tr("danmaku.localHttpBadge")}` : ""}
                      </small>
                      {tRes && (
                        <span className={`tv-dm-status ${tRes.ok ? "is-ok" : "is-err"}`}>{tRes.text}</span>
                      )}
                    </div>
                    <div className="tv-options" data-tv-region={`dm-srv-${srv.id}`}>
                      <button
                        type="button"
                        data-tv-focus={`dm-srv-toggle-${srv.id}`}
                        aria-pressed={srv.enabled}
                        onClick={() => updateDanmakuServer(srv.id, { enabled: !srv.enabled })}
                      >
                        {srv.enabled ? tr("common.on") : tr("common.off")}
                      </button>
                      <button
                        type="button"
                        data-tv-focus={`dm-srv-test-${srv.id}`}
                        disabled={testingSrvId === srv.id}
                        onClick={() => void handleTestServer(srv)}
                      >
                        {tr("danmaku.testConnection")}
                      </button>
                      <button
                        type="button"
                        data-tv-focus={`dm-srv-edit-${srv.id}`}
                        onClick={() => beginEdit(srv)}
                      >
                        {tr("common.edit")}
                      </button>
                      <button
                        type="button"
                        data-tv-focus={`dm-srv-up-${srv.id}`}
                        aria-label={tr("danmaku.moveUp")}
                        disabled={idx === 0}
                        onClick={() => moveDanmakuServer(srv.id, -1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        data-tv-focus={`dm-srv-down-${srv.id}`}
                        aria-label={tr("danmaku.moveDown")}
                        disabled={idx === cfg.servers.length - 1}
                        onClick={() => moveDanmakuServer(srv.id, 1)}
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        className="tv-danger-btn"
                        data-tv-focus={`dm-srv-del-${srv.id}`}
                        onClick={() => {
                          if (editingId === srv.id) resetForm();
                          removeDanmakuServer(srv.id);
                        }}
                      >
                        {tr("common.delete")}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="tv-dm-muted">{tr("danmaku.noServersHint")}</p>
          )}
        </div>

        <div className="tv-dm-section">
          <h3>{editingId ? tr("danmaku.editServer") : tr("danmaku.addServer")}</h3>
          <div className="tv-dm-form" data-tv-region="dm-srv-form" data-tv-columns="1">
            <input
              type="text"
              className="tv-input"
              data-tv-focus="dm-input-name"
              aria-label={tr("danmaku.serverName")}
              autoComplete="off"
              spellCheck={false}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={tr("danmaku.serverNamePlaceholder")}
            />
            <input
              type="url"
              className="tv-input"
              data-tv-focus="dm-input-url"
              aria-label={tr("danmaku.serverUrl")}
              autoComplete="off"
              spellCheck={false}
              value={url}
              onChange={(e) => { setUrl(e.target.value); setMsg(null); }}
              placeholder="https://danmu.example.com/token"
            />
            <input
              type="text"
              className="tv-input"
              data-tv-focus="dm-input-token"
              aria-label={tr("danmaku.serverToken")}
              autoComplete="off"
              spellCheck={false}
              value={token}
              onChange={(e) => setToken(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); handleSaveServer(); } }}
              placeholder={tr("danmaku.serverTokenPlaceholder")}
            />
          </div>
          <div className="tv-options tv-dm-form-actions" data-tv-region="dm-srv-form-actions">
            <button
              type="button"
              data-tv-focus="dm-form-local-http"
              aria-pressed={allowLocalHttp}
              onClick={() => setAllowLocalHttp((v) => !v)}
            >
              {tr("danmaku.allowLocalHttp")}: {allowLocalHttp ? tr("common.on") : tr("common.off")}
            </button>
            <button
              type="button"
              data-tv-focus="dm-form-test"
              disabled={testing}
              onClick={() => void handleTest()}
            >
              {tr("danmaku.testConnection")}
            </button>
            <button
              type="button"
              className="tv-primary"
              data-tv-focus="dm-form-save"
              onClick={handleSaveServer}
            >
              {tr("common.save")}
            </button>
            {editingId && (
              <button
                type="button"
                data-tv-focus="dm-form-cancel-edit"
                onClick={resetForm}
              >
                {tr("common.cancel")}
              </button>
            )}
          </div>
          {msg && (
            <p role={msg.ok ? "status" : "alert"} className={`tv-dm-status ${msg.ok ? "is-ok" : "is-err"}`}>
              {msg.text}
            </p>
          )}
        </div>

        <div className="tv-dm-section">
          <h3>{tr("danmaku.styleAndFilters")}</h3>
          <div className="tv-options" data-tv-region="dm-general">
            <button
              type="button"
              data-tv-initial={!onGoSync ? "" : undefined}
              data-tv-focus="dm-toggle-enabled"
              aria-pressed={cfg.enabled}
              onClick={() => updateDanmakuConfig({ enabled: !cfg.enabled })}
            >
              {tr("danmaku.showDanmaku")}: {cfg.enabled ? tr("common.on") : tr("common.off")}
            </button>
            <button
              type="button"
              data-tv-focus="dm-toggle-automatch"
              aria-pressed={cfg.autoMatchMode === "all"}
              onClick={() => updateDanmakuConfig({ autoMatchMode: cfg.autoMatchMode === "all" ? "selected" : "all" })}
            >
              {tr("danmaku.autoMatchMode")}: {cfg.autoMatchMode === "all" ? tr("danmaku.autoMatchAll") : tr("danmaku.autoMatchSelected")}
            </button>
            <button
              type="button"
              data-tv-focus="dm-toggle-merge"
              aria-pressed={cfg.mergeDuplicates}
              onClick={() => updateDanmakuConfig({ mergeDuplicates: !cfg.mergeDuplicates })}
            >
              {tr("danmaku.mergeDuplicates")}: {cfg.mergeDuplicates ? tr("common.on") : tr("common.off")}
            </button>
          </div>

          <div className="tv-dm-row-group">
            <span className="tv-dm-label">{tr("danmaku.opacity")}</span>
            <div className="tv-options" data-tv-region="dm-opacity">
              {OPACITY_OPTIONS.map((op) => (
                <button
                  key={op}
                  type="button"
                  data-tv-focus={`dm-opacity-${Math.round(op * 100)}`}
                  aria-pressed={Math.abs(cfg.opacity - op) < 0.08}
                  onClick={() => updateDanmakuConfig({ opacity: op })}
                >
                  {Math.round(op * 100)}%
                </button>
              ))}
            </div>
          </div>

          <div className="tv-dm-row-group">
            <span className="tv-dm-label">{tr("danmaku.area")}</span>
            <div className="tv-options" data-tv-region="dm-area">
              {AREA_OPTIONS.map((a) => (
                <button
                  key={a}
                  type="button"
                  data-tv-focus={`dm-area-${Math.round(a * 100)}`}
                  aria-pressed={cfg.area === a}
                  onClick={() => updateDanmakuConfig({ area: a })}
                >
                  {a === 1 ? tr("danmaku.areaFull") : `${Math.round(a * 100)}%`}
                </button>
              ))}
            </div>
          </div>

          <div className="tv-dm-row-group">
            <span className="tv-dm-label">{tr("danmaku.speed")}</span>
            <div className="tv-options" data-tv-region="dm-speed">
              {SPEED_OPTIONS.map((sp) => (
                <button
                  key={sp}
                  type="button"
                  data-tv-focus={`dm-speed-${sp}`}
                  aria-pressed={cfg.speed === sp}
                  onClick={() => updateDanmakuConfig({ speed: sp })}
                >
                  {sp}×
                </button>
              ))}
            </div>
          </div>

          <div className="tv-dm-row-group">
            <span className="tv-dm-label">{tr("danmaku.fontSize")}</span>
            <div className="tv-options" data-tv-region="dm-font">
              {FONT_OPTIONS.map((fs) => (
                <button
                  key={fs}
                  type="button"
                  data-tv-focus={`dm-font-${fs}`}
                  aria-pressed={cfg.fontSize === fs}
                  onClick={() => updateDanmakuConfig({ fontSize: fs })}
                >
                  {fs}px
                </button>
              ))}
            </div>
          </div>

          <div className="tv-dm-row-group">
            <span className="tv-dm-label">{tr("danmaku.maxDensity")}</span>
            <div className="tv-options" data-tv-region="dm-density">
              {DENSITY_OPTIONS.map((d) => (
                <button
                  key={d}
                  type="button"
                  data-tv-focus={`dm-density-${d}`}
                  aria-pressed={cfg.maxOnScreen === d}
                  onClick={() => updateDanmakuConfig({ maxOnScreen: d })}
                >
                  {d === 0 ? tr("danmaku.unlimited") : String(d)}
                </button>
              ))}
            </div>
          </div>

          <div className="tv-dm-row-group">
            <span className="tv-dm-label">{tr("danmaku.blockTypes")}</span>
            <div className="tv-options" data-tv-region="dm-block-types">
              <button
                type="button"
                data-tv-focus="dm-block-top"
                aria-pressed={cfg.blockTop}
                onClick={() => updateDanmakuConfig({ blockTop: !cfg.blockTop })}
              >
                {tr("danmaku.blockTop")}
              </button>
              <button
                type="button"
                data-tv-focus="dm-block-bottom"
                aria-pressed={cfg.blockBottom}
                onClick={() => updateDanmakuConfig({ blockBottom: !cfg.blockBottom })}
              >
                {tr("danmaku.blockBottom")}
              </button>
              <button
                type="button"
                data-tv-focus="dm-block-scroll"
                aria-pressed={cfg.blockScroll}
                onClick={() => updateDanmakuConfig({ blockScroll: !cfg.blockScroll })}
              >
                {tr("danmaku.blockScroll")}
              </button>
              <button
                type="button"
                data-tv-focus="dm-block-color"
                aria-pressed={cfg.blockColor}
                onClick={() => updateDanmakuConfig({ blockColor: !cfg.blockColor })}
              >
                {tr("danmaku.blockColor")}
              </button>
            </div>
          </div>

          <div className="tv-dm-row-group">
            <span className="tv-dm-label">{tr("danmaku.blockedKeywords")}</span>
            <div className="tv-input-row" data-tv-region="dm-kw-form">
              <input
                type="text"
                className="tv-input"
                data-tv-focus="dm-kw-input"
                aria-label={tr("danmaku.blockedKeywords")}
                value={kwDraft}
                onChange={(e) => setKwDraft(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); handleAddKeyword(); } }}
                placeholder={tr("danmaku.blockedKeywordsPlaceholder")}
              />
              <button
                type="button"
                className="tv-primary"
                data-tv-focus="dm-kw-add"
                disabled={!kwDraft.trim()}
                onClick={handleAddKeyword}
              >
                {tr("common.add")}
              </button>
            </div>
            {cfg.blockedKeywords.length > 0 && (
              <div className="tv-options tv-dm-chips" data-tv-region="dm-kw-list">
                {cfg.blockedKeywords.map((kw, idx) => (
                  <button
                    key={kw}
                    type="button"
                    data-tv-focus={`dm-kw-${idx}`}
                    onClick={() => updateDanmakuConfig({ blockedKeywords: cfg.blockedKeywords.filter((k) => k !== kw) })}
                  >
                    {kw} ×
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </TvModal>
  );
}

export function TvDanmakuModal({
  controller,
  onClose,
}: {
  controller: DanmakuController;
  onClose: () => void;
}) {
  const servers = getEnabledDanmakuServers(controller.config);
  const [selectedServerId, setSelectedServerId] = useState<string>(() => servers[0]?.id ?? "");
  const [keyword, setKeyword] = useState(controller.videoTitle);
  const [results, setResults] = useState<DanmakuAnimeOption[]>([]);
  const [selected, setSelected] = useState<DanmakuAnimeOption | null>(null);
  const [episodes, setEpisodes] = useState<DanmakuEpisodeOption[]>([]);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [showSettings, setShowSettings] = useState(false);

  const activeServer = servers.find((s) => s.id === selectedServerId) ?? servers[0] ?? null;

  useEffect(() => {
    if (activeServer && activeServer.id !== selectedServerId) {
      setSelectedServerId(activeServer.id);
    }
  }, [activeServer, selectedServerId]);

  if (showSettings) {
    return <TvDanmakuSettingsModal onClose={() => setShowSettings(false)} />;
  }

  const runSearch = async () => {
    if (!activeServer || !keyword.trim()) return;
    setBusy(true);
    setErr("");
    setSelected(null);
    setEpisodes([]);
    try {
      const list = await api.danmakuSearch({
        serverUrl: activeServer.url,
        token: activeServer.token || null,
        allowLocalHttp: activeServer.allowLocalHttp,
        keyword: keyword.trim(),
      });
      setResults(list);
      if (!list.length) setErr(tr("danmaku.searchEmpty"));
    } catch (e) {
      setErr(formatUserError(e));
    } finally {
      setBusy(false);
    }
  };

  const openAnime = async (anime: DanmakuAnimeOption) => {
    if (!activeServer) return;
    setSelected(anime);
    setBusy(true);
    setErr("");
    try {
      setEpisodes(await api.danmakuBangumi({
        serverUrl: activeServer.url,
        token: activeServer.token || null,
        allowLocalHttp: activeServer.allowLocalHttp,
        animeId: anime.animeId,
      }));
    } catch (e) {
      setErr(formatUserError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <TvModal id="tv-danmaku-player" title={tr("danmaku.title")} onClose={onClose}>
      <div className="tv-dm-stack">
        <div className="tv-options" data-tv-region="dm-player-controls">
          <button
            type="button"
            data-tv-initial=""
            data-tv-focus="dm-player-enabled"
            aria-pressed={controller.enabled}
            onClick={() => controller.setVisible(!controller.enabled)}
          >
            {tr("danmaku.showDanmaku")}: {controller.enabled ? tr("common.on") : tr("common.off")}
          </button>
          <button
            type="button"
            data-tv-focus="dm-player-autoload"
            aria-pressed={controller.autoLoadThisSource}
            onClick={() => controller.toggleAutoLoadThisSource(!controller.autoLoadThisSource)}
          >
            {tr("danmaku.autoLoadThisSource")}: {controller.autoLoadThisSource ? tr("common.on") : tr("common.off")}
          </button>
          <button type="button" data-tv-focus="dm-player-reload" onClick={() => controller.reload(true)}>
            {tr("danmaku.reload")}
          </button>
          <button type="button" data-tv-focus="dm-player-settings" onClick={() => setShowSettings(true)}>
            {tr("danmaku.manageServers")}
          </button>
        </div>

        <div className="tv-dm-row-group">
          <span className="tv-dm-label">
            {tr("danmaku.timeOffset")}: {controller.offsetSec > 0 ? `+${controller.offsetSec}s` : `${controller.offsetSec}s`}
          </span>
          <div className="tv-options" data-tv-region="dm-player-offset">
            {[-5, -0.5, 0, 0.5, 5].map((step) => (
              <button
                key={step}
                type="button"
                data-tv-focus={`dm-player-offset-${step}`}
                onClick={() => controller.setOffsetSec(step === 0 ? 0 : controller.offsetSec + step)}
              >
                {step === 0 ? tr("danmaku.offsetReset") : step > 0 ? `+${step}s` : `${step}s`}
              </button>
            ))}
          </div>
        </div>

        {controller.matchedTitle && (
          <p className="tv-dm-muted">
            {controller.matchedTitle}
            {controller.matchedEpisode ? ` · ${controller.matchedEpisode}` : ""}
            {` (${controller.filteredCount}/${controller.rawCount})`}
          </p>
        )}

        {servers.length > 1 && (
          <div className="tv-dm-row-group">
            <span className="tv-dm-label">{tr("danmaku.serversTitle")}</span>
            <div className="tv-options" data-tv-region="dm-player-servers">
              {servers.map((srv) => (
                <button
                  key={srv.id}
                  type="button"
                  data-tv-focus={`dm-player-srv-${srv.id}`}
                  aria-pressed={activeServer?.id === srv.id}
                  onClick={() => {
                    setSelectedServerId(srv.id);
                    setResults([]);
                    setSelected(null);
                    setEpisodes([]);
                    setErr("");
                  }}
                >
                  {srv.name}
                </button>
              ))}
            </div>
          </div>
        )}

        {activeServer ? (
          <div className="tv-dm-section">
            <div className="tv-input-row" data-tv-region="dm-player-search">
              <input
                type="search"
                className="tv-input"
                data-tv-focus="dm-player-kw"
                aria-label={tr("danmaku.searchPlaceholder")}
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void runSearch(); } }}
                placeholder={tr("danmaku.searchPlaceholder")}
              />
              <button
                type="button"
                className="tv-primary"
                data-tv-focus="dm-player-search-btn"
                disabled={busy || !keyword.trim()}
                onClick={() => void runSearch()}
              >
                {tr("common.search")}
              </button>
            </div>
            {err && <p role="alert" className="tv-dm-status is-err">{err}</p>}
            {!selected && results.length > 0 && (
              <div className="tv-options" data-tv-region="dm-player-animes">
                {results.slice(0, 12).map((item) => (
                  <button
                    key={item.animeId}
                    type="button"
                    data-tv-focus={`dm-player-anime-${item.animeId}`}
                    onClick={() => void openAnime(item)}
                  >
                    {item.animeTitle}
                  </button>
                ))}
              </div>
            )}
            {selected && (
              <div className="tv-options" data-tv-region="dm-player-episodes">
                <button
                  type="button"
                  data-tv-focus="dm-player-ep-back"
                  onClick={() => { setSelected(null); setEpisodes([]); }}
                >
                  ← {selected.animeTitle}
                </button>
                {episodes.slice(0, 48).map((ep) => (
                  <button
                    key={ep.episodeId}
                    type="button"
                    data-tv-focus={`dm-player-ep-${ep.episodeId}`}
                    onClick={() => {
                      controller.bindEpisode(activeServer, selected.animeId, selected.animeTitle, episodes, ep);
                      onClose();
                    }}
                  >
                    {ep.episodeTitle || `#${ep.episodeNumber ?? ep.episodeId}`}
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <p className="tv-dm-muted">{tr("danmaku.noServersHint")}</p>
        )}
      </div>
    </TvModal>
  );
}
