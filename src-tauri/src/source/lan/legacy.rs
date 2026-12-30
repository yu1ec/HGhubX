//! Legacy v1 TV ↔ phone LAN push & sync compatibility layer.
//!
//! Preserves all 12 legacy Tauri commands (`source_lan_push_*`, `tv_peer_*`) and wire routes
//! (`/`, `/push`, `/sync`, `/pair`, `/peer/sync`, `HGHUBX_DISCOVER_V1`) verbatim for backwards
//! compatibility with `tv-v3.4.0` and `3.4.1` mobile clients (AGENTS.md Invariant 8).

use super::crypto::{constant_time_str_eq, random_b64url};
use super::discovery::{
    bind_udp_discovery_socket, detect_lan_ipv4, enumerate_lan_interfaces, is_allowed_lan_ipv4,
    DISCOVERY_UDP_PORT, DISCOVERY_V1_MAGIC,
};
use super::http::{post_lan_http_text, query_param, write_json, write_response, MAX_SYNC_BODY_BYTES};
use super::sync::{
    sanitize_danmaku_server, sanitize_legacy_sync_data, LanDanmakuServer, TvSyncData,
};
use super::{global_runtime, LanRuntime};
use crate::source::commands::import_source_raw;
use crate::source::manifest::{decode_package_input, semver_gt};
use crate::source::peer_store::{clean_device_name, now_secs, PairedPeer, PairedPeerSummary};
use crate::source::store::InstalledSourceSummary;
use crate::source::{peer_store_arc, store_arc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::AppHandle;
use tokio::net::TcpStream;

static NEXT_SYNC_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanPushSession {
    pub url: String,
    pub ip: String,
    pub port: u16,
    pub token: String,
    pub code: String,
    pub device_id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TvSyncEnvelope {
    pub sync_id: u64,
    pub source: Option<InstalledSourceSummary>,
    pub sync: TvSyncData,
    pub peer_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TvSyncRequest {
    source_raw: Option<String>,
    sync: Option<TvSyncData>,
    peer_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TvPairRequest {
    peer_device_id: String,
    peer_name: String,
    source_raw: Option<String>,
    sync: Option<TvSyncData>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TvPeerSyncRequest {
    source_raw: Option<String>,
    source_id: Option<String>,
    source_version: Option<String>,
    sync: Option<TvSyncData>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredTv {
    pub device_id: String,
    pub name: String,
    pub ip: String,
    pub port: u16,
    pub pairing: bool,
    pub pair_id: Option<String>,
    pub last_synced_at: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TvBidirectionalSyncResult {
    pub ok: bool,
    pub pair_id: Option<String>,
    pub tv_name: String,
    pub tv_ip: String,
    pub source_name: Option<String>,
    pub source_version: Option<String>,
    pub pushed_favs: usize,
    pub pushed_post_favs: usize,
    pub pushed_history: usize,
    pub tv_sync: TvSyncData,
    pub imported_source_from_tv: Option<InstalledSourceSummary>,
    pub legacy_source_only: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanPushClientResult {
    pub ok: bool,
    pub source_name: Option<String>,
    pub source_version: Option<String>,
    pub synced_favs: usize,
    pub synced_post_favs: usize,
    pub synced_history: usize,
    pub legacy_source_only: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanPushStatus {
    pub active: bool,
    pub pairing: bool,
    pub url: Option<String>,
    pub code: Option<String>,
    pub last_imported: Option<InstalledSourceSummary>,
    pub last_sync: Option<TvSyncEnvelope>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrowserDanmakuPushRequest {
    #[serde(default)]
    name: String,
    url: String,
    #[serde(default)]
    token: Option<String>,
    #[serde(default)]
    allow_local_http: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrowserProxyPushRequest {
    mode: String,
    #[serde(default)]
    url: String,
}

fn push_page_html(token: &str) -> String {
    format!(
        r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<title>HGhubX</title>
<style>
*{{box-sizing:border-box}}
body{{margin:0;min-height:100vh;background:#071218;color:#f3f6f8;font-family:system-ui,-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;padding:20px}}
.card{{width:100%;max-width:460px;background:#102029;border:1px solid rgba(255,255,255,.08);border-radius:16px;padding:18px}}
.top{{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:12px}}
h1{{margin:0;font-size:17px;font-weight:700}}
.tabs{{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin-bottom:12px;background:#0a1820;padding:4px;border-radius:10px}}
.tab{{height:34px;border:0;border-radius:8px;background:transparent;color:#9cb3bf;font-size:13px;font-weight:600;cursor:pointer}}
.tab.on{{background:#1c313d;color:#f3f6f8}}
.pane[hidden]{{display:none}}
.btn-s{{height:30px;padding:0 12px;border-radius:8px;border:0;background:#1c313d;color:#f3f6f8;font-size:12px;cursor:pointer}}
textarea,input[type=text],input[type=url],input[type=password],select{{width:100%;padding:10px 12px;border-radius:10px;border:1px solid rgba(255,255,255,.1);background:#0a1820;color:#f3f6f8;font:13px/1.5 ui-monospace,monospace;outline:none}}
textarea{{height:120px;resize:none}}
textarea:focus,input:focus,select:focus{{border-color:#26c6da}}
.fld{{margin-bottom:10px}}
.fld label{{display:block;font-size:12px;color:#9cb3bf;margin:0 0 5px}}
.chk{{display:flex;align-items:center;gap:8px;font-size:13px;color:#c7d8e0;margin:8px 0 4px;cursor:pointer}}
.chk input{{width:16px;height:16px;accent-color:#26c6da}}
.hint{{font-size:12px;color:#8aa2ae;margin:6px 0 0;line-height:1.45}}
.go{{margin-top:12px;width:100%;height:42px;border-radius:10px;border:0;background:linear-gradient(135deg,#26c6da,#00acc1);color:#041218;font-size:15px;font-weight:700;cursor:pointer}}
.go:disabled{{opacity:.5}}
#msg{{margin:10px 0 0;font-size:13px;min-height:18px;word-break:break-word}}
.ok{{color:#4ade80}}.err{{color:#f87171}}
</style>
</head>
<body>
<div class="card">
  <div class="top">
    <h1>HGhubX</h1>
    <button id="fb" class="btn-s" type="button" onclick="document.getElementById('f').click()">File</button>
    <input id="f" type="file" accept=".json,.hgsrc,.txt" hidden>
  </div>
  <div class="tabs" role="tablist">
    <button id="tab-src" class="tab on" type="button" role="tab" aria-selected="true">Source</button>
    <button id="tab-dm" class="tab" type="button" role="tab" aria-selected="false">Danmaku</button>
    <button id="tab-px" class="tab" type="button" role="tab" aria-selected="false">Proxy</button>
  </div>
  <div id="pane-src" class="pane">
    <textarea id="t" placeholder="URL / hghubx-src:// code / JSON" autofocus></textarea>
    <button id="go-src" class="go" type="button">Push</button>
  </div>
  <div id="pane-dm" class="pane" hidden>
    <div class="fld"><label id="l-dm-name" for="dm-name">Name</label><input id="dm-name" type="text" autocomplete="off"></div>
    <div class="fld"><label id="l-dm-url" for="dm-url">Server URL</label><input id="dm-url" type="url" placeholder="https://danmu.example.com/token" autocomplete="off"></div>
    <div class="fld"><label id="l-dm-tok" for="dm-tok">Token (optional)</label><input id="dm-tok" type="text" autocomplete="off"></div>
    <label class="chk"><input id="dm-http" type="checkbox"><span id="l-dm-http">Allow LAN / plain HTTP</span></label>
    <button id="go-dm" class="go" type="button">Push</button>
  </div>
  <div id="pane-px" class="pane" hidden>
    <div class="fld"><label id="l-px-mode" for="px-mode">Mode</label><select id="px-mode"><option value="custom" id="o-px-custom">Custom</option><option value="system" id="o-px-sys">System</option><option value="off" id="o-px-off">Direct</option></select></div>
    <div class="fld" id="px-url-wrap"><label id="l-px-url" for="px-url">Proxy URL</label><input id="px-url" type="url" placeholder="http://192.168.1.2:7890" autocomplete="off"><p class="hint" id="px-hint">Supports http / https / socks5. Avoid 127.0.0.1 for TV.</p></div>
    <button id="go-px" class="go" type="button">Push</button>
  </div>
  <p id="msg"></p>
</div>
<script>
const I={{
  'zh-CN':{{file:'文件',tabSrc:'视频源',tabDm:'弹幕',tabPx:'代理',ph:'链接 / hghubx-src:// 口令 / JSON',go:'推送',ing:'推送中…',ok:'已导入 ',dmOk:'已推送弹幕服务器：',pxOk:'已更新代理配置',fail:'失败',
    dmName:'名称（可选）',dmUrl:'服务器地址',dmTok:'访问密钥（可选）',dmHttp:'允许局域网 / 明文 HTTP',
    pxMode:'代理模式',pxCustom:'自定义代理',pxSys:'跟随系统代理',pxOff:'直连（不使用代理）',pxUrl:'代理地址',pxHint:'支持 http / https / socks5，推送给电视时请填局域网 IP 而非 127.0.0.1',
    e:{{'error.lanEmptyContent':'内容为空','error.lanBodyTooLarge':'内容超过限制','error.sourceSizeLimitExceeded':'视频源体积超出限制（最大 2 MB）','error.sourceInputEmpty':'请输入视频源口令、JSON 内容或 HTTPS 链接','error.sourceUnrecognizedFormat':'无法识别的视频源格式','error.sourceShareCodeInvalidBase64':'分享口令编码无效','error.sourceShareCodeDecompressFailed':'分享口令解压失败，请确认复制完整','error.sourceSubscriptionNotSupportedDirect':'这是订阅清单，请在手机/电脑端导入后再同步到电视','SOURCE_IMPORT_HTML_PAGE':'该链接返回的是网页而非视频源文件','error.danmakuInvalidServerUrl':'弹幕服务器地址无效','error.danmakuInvalidToken':'弹幕访问密钥包含非法字符','SEC_POLICY_HTTPS_ONLY':'HTTP 地址需先勾选「允许局域网 / 明文 HTTP」','error.proxyAddressRequired':'请输入代理地址','error.proxyAddressFormatInvalid':'代理地址格式无效','error.proxySchemeUnsupported':'不支持的代理协议','error.proxyModeInvalid':'无效的代理模式'}}}},
  'zh-TW':{{file:'檔案',tabSrc:'影片來源',tabDm:'彈幕',tabPx:'代理',ph:'連結 / hghubx-src:// 口令 / JSON',go:'推送',ing:'推送中…',ok:'已匯入 ',dmOk:'已推送彈幕伺服器：',pxOk:'已更新代理設定',fail:'失敗',
    dmName:'名稱（選填）',dmUrl:'伺服器網址',dmTok:'存取金鑰（選填）',dmHttp:'允許區域網路 / 明文 HTTP',
    pxMode:'代理模式',pxCustom:'自訂代理',pxSys:'跟隨系統代理',pxOff:'直連（不使用代理）',pxUrl:'代理網址',pxHint:'支援 http / https / socks5，推送給電視時請填區網 IP 而非 127.0.0.1',
    e:{{'error.lanEmptyContent':'內容為空','error.lanBodyTooLarge':'內容超過限制','error.sourceSizeLimitExceeded':'影片來源大小超出限制（最大 2 MB）','error.sourceInputEmpty':'請輸入影片來源口令、JSON 內容或 HTTPS 連結','error.sourceUnrecognizedFormat':'無法識別的影片來源格式','error.sourceShareCodeInvalidBase64':'分享口令編碼無效','error.sourceShareCodeDecompressFailed':'分享口令解壓失敗，請確認複製完整','error.sourceSubscriptionNotSupportedDirect':'這是訂閱清單，請在手機/電腦端匯入後再同步到電視','SOURCE_IMPORT_HTML_PAGE':'該連結回傳的是網頁而非影片來源檔案','error.danmakuInvalidServerUrl':'彈幕伺服器網址無效','error.danmakuInvalidToken':'彈幕存取金鑰包含非法字元','SEC_POLICY_HTTPS_ONLY':'HTTP 網址需先勾選「允許區域網路 / 明文 HTTP」','error.proxyAddressRequired':'請輸入代理網址','error.proxyAddressFormatInvalid':'代理網址格式無效','error.proxySchemeUnsupported':'不支援的代理協定','error.proxyModeInvalid':'無效的代理模式'}}}},
  en:{{file:'File',tabSrc:'Source',tabDm:'Danmaku',tabPx:'Proxy',ph:'URL / hghubx-src:// code / JSON',go:'Push',ing:'Pushing…',ok:'Imported ',dmOk:'Danmaku server pushed: ',pxOk:'Proxy settings updated',fail:'Failed',
    dmName:'Name (optional)',dmUrl:'Server URL',dmTok:'Token (optional)',dmHttp:'Allow LAN / plain HTTP',
    pxMode:'Proxy mode',pxCustom:'Custom proxy',pxSys:'System proxy',pxOff:'Direct',pxUrl:'Proxy URL',pxHint:'Supports http / https / socks5. Use a LAN IP instead of 127.0.0.1 for TV.',
    e:{{'error.lanEmptyContent':'Content is empty','error.lanBodyTooLarge':'Payload exceeds limit','error.sourceSizeLimitExceeded':'Source size exceeds limit (max 2 MB)','error.sourceInputEmpty':'Enter a source code, JSON, or HTTPS URL','error.sourceUnrecognizedFormat':'Unrecognized source format','error.sourceShareCodeInvalidBase64':'Invalid share code encoding','error.sourceShareCodeDecompressFailed':'Failed to decompress share code','error.sourceSubscriptionNotSupportedDirect':'Subscription lists cannot be imported directly here; import on mobile/desktop first','SOURCE_IMPORT_HTML_PAGE':'URL returned a web page instead of a source file','error.danmakuInvalidServerUrl':'Invalid danmaku server URL','error.danmakuInvalidToken':'Invalid danmaku token','SEC_POLICY_HTTPS_ONLY':'Enable "Allow LAN / plain HTTP" for http:// URLs','error.proxyAddressRequired':'Proxy URL is required','error.proxyAddressFormatInvalid':'Invalid proxy URL format','error.proxySchemeUnsupported':'Unsupported proxy scheme','error.proxyModeInvalid':'Invalid proxy mode'}}}}
}};
const rl=(navigator.language||'en').toLowerCase(),lg=/^zh-(?:tw|hk|mo|hant)/.test(rl)?'zh-TW':rl.startsWith('zh')?'zh-CN':'en',L=I[lg];
document.documentElement.lang=lg;
const tok={token_json},$=id=>document.getElementById(id),fb=$('fb'),t=$('t'),msg=$('msg');
fb.textContent=L.file;t.placeholder=L.ph;
$('tab-src').textContent=L.tabSrc;$('tab-dm').textContent=L.tabDm;$('tab-px').textContent=L.tabPx;
$('go-src').textContent=L.go;$('go-dm').textContent=L.go;$('go-px').textContent=L.go;
$('l-dm-name').textContent=L.dmName;$('l-dm-url').textContent=L.dmUrl;$('l-dm-tok').textContent=L.dmTok;$('l-dm-http').textContent=L.dmHttp;
$('l-px-mode').textContent=L.pxMode;$('o-px-custom').textContent=L.pxCustom;$('o-px-sys').textContent=L.pxSys;$('o-px-off').textContent=L.pxOff;$('l-px-url').textContent=L.pxUrl;$('px-hint').textContent=L.pxHint;
const tabs=[['src','tab-src','pane-src'],['dm','tab-dm','pane-dm'],['px','tab-px','pane-px']];
function setTab(k){{msg.className='';msg.textContent='';fb.hidden=k!=='src';tabs.forEach(([id,tb,pn])=>{{const on=id===k;$(tb).classList.toggle('on',on);$(tb).setAttribute('aria-selected',on?'true':'false');$(pn).hidden=!on;}});}}
tabs.forEach(([id,tb])=>{{$(tb).onclick=()=>setTab(id);}});
$('px-mode').onchange=()=>{{$('px-url-wrap').hidden=$('px-mode').value!=='custom';}};
const hasOwn=Object.prototype.hasOwnProperty;
function fe(s){{
  if(!s)return L.fail;
  if(hasOwn.call(L.e,s))return L.e[s];
  if(s.startsWith('SOURCE_IMPORT_HTTP:'))return L.fail+' (HTTP '+s.slice(19)+')';
  if(s.startsWith('@@i18n:')){{try{{const a=JSON.parse(s.slice(7));if(Array.isArray(a)&&typeof a[0]==='string'&&hasOwn.call(L.e,a[0]))return L.e[a[0]];return L.fail+(a&&a[0]?' ('+a[0]+')':'');}}catch(_){{return L.fail;}}}}
  if(/^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/.test(s))return L.fail+' ('+s+')';
  return s;
}}
$('f').onchange=async e=>{{const f=e.target.files[0];if(f)t.value=(await f.text()).trim();e.target.value='';}};
$('go-src').onclick=async()=>{{
  const v=t.value.trim();if(!v)return;
  $('go-src').disabled=true;msg.className='';msg.textContent=L.ing;
  try{{
    const r=await fetch('/push?t='+encodeURIComponent(tok),{{method:'POST',headers:{{'Content-Type':'text/plain;charset=utf-8'}},body:v}});
    const d=await r.json();
    if(d.ok){{msg.className='ok';msg.textContent=L.ok+d.name+' v'+d.version;t.value='';}}
    else{{msg.className='err';msg.textContent=fe(d.error);}}
  }}catch(e){{msg.className='err';msg.textContent=String(e);}}
  finally{{$('go-src').disabled=false;}}
}};
$('go-dm').onclick=async()=>{{
  const url=$('dm-url').value.trim();if(!url)return;
  $('go-dm').disabled=true;msg.className='';msg.textContent=L.ing;
  try{{
    const r=await fetch('/push/danmaku?t='+encodeURIComponent(tok),{{method:'POST',headers:{{'Content-Type':'application/json;charset=utf-8'}},body:JSON.stringify({{name:$('dm-name').value.trim(),url,token:$('dm-tok').value.trim()||null,allowLocalHttp:$('dm-http').checked}})}});
    const d=await r.json();
    if(d.ok){{msg.className='ok';msg.textContent=L.dmOk+(d.name||url);$('dm-name').value='';$('dm-url').value='';$('dm-tok').value='';}}
    else{{msg.className='err';msg.textContent=fe(d.error);}}
  }}catch(e){{msg.className='err';msg.textContent=String(e);}}
  finally{{$('go-dm').disabled=false;}}
}};
$('go-px').onclick=async()=>{{
  const mode=$('px-mode').value,url=mode==='custom'?$('px-url').value.trim():'';
  $('go-px').disabled=true;msg.className='';msg.textContent=L.ing;
  try{{
    const r=await fetch('/push/proxy?t='+encodeURIComponent(tok),{{method:'POST',headers:{{'Content-Type':'application/json;charset=utf-8'}},body:JSON.stringify({{mode,url}})}});
    const d=await r.json();
    if(d.ok){{msg.className='ok';msg.textContent=L.pxOk;}}
    else{{msg.className='err';msg.textContent=fe(d.error);}}
  }}catch(e){{msg.className='err';msg.textContent=String(e);}}
  finally{{$('go-px').disabled=false;}}
}};
</script>
</body>
</html>"#,
        token_json = serde_json::to_string(token).unwrap_or_else(|_| "\"\"".into())
    )
}

struct AppliedSync {
    imported_source: Option<InstalledSourceSummary>,
    favs: usize,
    post_favs: usize,
    history: usize,
    prefs: bool,
    line: bool,
}

async fn apply_incoming_legacy_sync(
    runtime: &Arc<LanRuntime>,
    source_raw: Option<String>,
    sync: Option<TvSyncData>,
    peer_name: Option<String>,
    skip_same_or_older_source: bool,
) -> Result<AppliedSync, String> {
    let mut imported_summary: Option<InstalledSourceSummary> = None;
    if let Some(raw) = source_raw {
        let should_import = if skip_same_or_older_source {
            match (decode_package_input(&raw), runtime.source_store.active_package()) {
                (Ok(cand), Some(active)) if cand.manifest.id == active.manifest.id => {
                    semver_gt(&cand.manifest.version, &active.manifest.version)
                }
                _ => true,
            }
        } else {
            true
        };
        if should_import {
            let summary = import_source_raw(&raw, true).await?;
            runtime.set_legacy_last_imported(summary.clone());
            imported_summary = Some(summary);
        }
    }

    let clean_sync = sync
        .map(|s| sanitize_legacy_sync_data(s, &runtime.source_store))
        .unwrap_or_default();
    let mut line_applied = false;
    if let Some(ref url) = clean_sync.line_base {
        if crate::net::set_base(url).is_ok() {
            crate::net::refresh_client();
            line_applied = true;
        }
    }

    let favs = clean_sync.favs.len();
    let post_favs = clean_sync.post_favs.len();
    let history = clean_sync.history.len();
    let prefs = clean_sync.content_preferences.is_some()
        || clean_sync.prefer_hevc.is_some()
        || clean_sync.auto_line.is_some();

    let envelope = TvSyncEnvelope {
        sync_id: NEXT_SYNC_ID.fetch_add(1, Ordering::Relaxed),
        source: imported_summary.clone(),
        sync: clean_sync,
        peer_name,
    };
    runtime.set_legacy_last_sync(envelope.clone());
    runtime.emit_json("hg:tv-sync-pushed", &envelope);
    if let Some(ref summary) = imported_summary {
        runtime.emit_json("hg:source-pushed", summary);
    }

    Ok(AppliedSync {
        imported_source: imported_summary,
        favs,
        post_favs,
        history,
        prefs,
        line: line_applied,
    })
}

fn active_package_raw_and_version() -> (Option<String>, Option<String>, Option<String>) {
    let Some(pkg) = store_arc().active_package() else {
        return (None, None, None);
    };
    let id = pkg.manifest.id.clone();
    let ver = pkg.manifest.version.clone();
    let raw = serde_json::to_string(pkg.as_ref()).ok();
    (raw, Some(id), Some(ver))
}

fn verify_legacy_token(runtime: &Arc<LanRuntime>, target: &str) -> bool {
    let Some(tok) = query_param(target, "t") else {
        return false;
    };
    runtime
        .active_pairing_secret("token")
        .is_some_and(|active_tok| constant_time_str_eq(&tok, &active_tok))
}

fn verify_legacy_token_or_code(
    runtime: &Arc<LanRuntime>,
    peer_v4: Ipv4Addr,
    target: &str,
) -> Result<(), (&'static str, &'static str)> {
    if runtime.is_ip_rate_limited(peer_v4) {
        return Err(("429 Too Many Requests", "error.lanCodeTooManyAttempts"));
    }
    if let Some(tok) = query_param(target, "t") {
        let Some(active_tok) = runtime.active_pairing_secret("token") else {
            return Err(("403 Forbidden", "error.lanPairingExpiredOpenQr"));
        };
        if constant_time_str_eq(&tok, &active_tok) {
            return Ok(());
        }
        let _ = runtime.record_ip_attempt(peer_v4);
        return Err(("403 Forbidden", "error.lanQrInvalidRefresh"));
    }
    if let Some(code) = query_param(target, "code") {
        let Some(active_code) = runtime.active_pairing_secret("code") else {
            return Err(("403 Forbidden", "error.lanPairingExpiredOpenQr"));
        };
        if constant_time_str_eq(&code, &active_code) {
            return Ok(());
        }
        if !runtime.record_ip_attempt(peer_v4) {
            return Err(("429 Too Many Requests", "error.lanCodeTooManyAttempts"));
        }
        return Err(("403 Forbidden", "error.lanCodeInvalid"));
    }
    Err(("403 Forbidden", "error.lanPairingCredMissing"))
}

pub(crate) async fn handle_legacy_route(
    stream: &mut TcpStream,
    peer_v4: Ipv4Addr,
    runtime: &Arc<LanRuntime>,
    method: &str,
    target: &str,
    headers: &HashMap<String, String>,
    body: &[u8],
) {
    let path = target.split('?').next().unwrap_or("");
    let peer_ip = peer_v4.to_string();

    match (method, path) {
        ("GET", "/") => {
            if !verify_legacy_token(runtime, target) {
                write_response(stream, "403 Forbidden", "text/plain; charset=utf-8", b"Forbidden").await;
                return;
            }
            let token = query_param(target, "t").unwrap_or_default();
            let html = push_page_html(&token);
            write_response(stream, "200 OK", "text/html; charset=utf-8", html.as_bytes()).await;
        }
        ("POST", "/push") => {
            if !verify_legacy_token(runtime, target) {
                write_response(stream, "403 Forbidden", "text/plain; charset=utf-8", b"Forbidden").await;
                return;
            }
            let raw = String::from_utf8_lossy(body).trim().to_string();
            if raw.is_empty() {
                write_json(
                    stream,
                    "400 Bad Request",
                    &json!({ "ok": false, "error": crate::i18n_err::key("error.lanEmptyContent") }),
                )
                .await;
                return;
            }
            match import_source_raw(&raw, true).await {
                Ok(summary) => {
                    runtime.set_legacy_last_imported(summary.clone());
                    runtime.emit_json("hg:source-pushed", &summary);
                    write_json(
                        stream,
                        "200 OK",
                        &json!({
                            "ok": true,
                            "id": summary.id,
                            "name": summary.name,
                            "version": summary.version,
                        }),
                    )
                    .await;
                }
                Err(err) => {
                    write_json(stream, "400 Bad Request", &json!({ "ok": false, "error": err })).await;
                }
            }
        }
        ("POST", "/push/danmaku") => {
            if !verify_legacy_token(runtime, target) {
                write_response(stream, "403 Forbidden", "text/plain; charset=utf-8", b"Forbidden").await;
                return;
            }
            if body.len() > 8 * 1024 {
                write_json(
                    stream,
                    "400 Bad Request",
                    &json!({ "ok": false, "error": crate::i18n_err::key("error.lanBodyTooLarge") }),
                )
                .await;
                return;
            }
            let req: BrowserDanmakuPushRequest = match serde_json::from_slice(body) {
                Ok(v) => v,
                Err(_) => {
                    write_json(
                        stream,
                        "400 Bad Request",
                        &json!({ "ok": false, "error": crate::i18n_err::key("error.lanRequestFormatInvalid") }),
                    )
                    .await;
                    return;
                }
            };
            let candidate = LanDanmakuServer {
                id: String::new(),
                name: req.name,
                url: req.url,
                token: req.token,
                allow_local_http: req.allow_local_http,
                enabled: true,
            };
            match sanitize_danmaku_server(&candidate, 1) {
                Ok(clean) => {
                    let name = clean.name.clone();
                    runtime.emit_json("hg:lan-danmaku-pushed", &clean);
                    write_json(stream, "200 OK", &json!({ "ok": true, "name": name })).await;
                }
                Err(err) => {
                    write_json(stream, "400 Bad Request", &json!({ "ok": false, "error": err })).await;
                }
            }
        }
        ("POST", "/push/proxy") => {
            if !verify_legacy_token(runtime, target) {
                write_response(stream, "403 Forbidden", "text/plain; charset=utf-8", b"Forbidden").await;
                return;
            }
            if body.len() > 4 * 1024 {
                write_json(
                    stream,
                    "400 Bad Request",
                    &json!({ "ok": false, "error": crate::i18n_err::key("error.lanBodyTooLarge") }),
                )
                .await;
                return;
            }
            let req: BrowserProxyPushRequest = match serde_json::from_slice(body) {
                Ok(v) => v,
                Err(_) => {
                    write_json(
                        stream,
                        "400 Bad Request",
                        &json!({ "ok": false, "error": crate::i18n_err::key("error.lanRequestFormatInvalid") }),
                    )
                    .await;
                    return;
                }
            };
            let mode = req.mode.trim().to_string();
            let url = req.url.trim().to_string();
            let apply_res = tokio::task::spawn_blocking(move || crate::proxy::set(&mode, &url))
                .await
                .map_err(|_| crate::i18n_err::key("error.proxySaveFailedKeptPrevious"))
                .and_then(|r| r);
            match apply_res {
                Ok(_) => {
                    if runtime.apply_global_side_effects {
                        crate::net::refresh_client();
                        crate::source::browser_fetch::clear_all(None);
                        let _ = tokio::task::spawn_blocking(
                            crate::source::clearance::clear_cf_clearance_all,
                        )
                        .await;
                    }
                    let state = tokio::task::spawn_blocking(crate::net::proxy_state)
                        .await
                        .unwrap_or_else(|_| json!({ "mode": crate::proxy::mode().as_str() }));
                    let evt = json!({
                        "mode": state.get("mode").and_then(Value::as_str).unwrap_or("system"),
                        "effective": state.get("effective").and_then(Value::as_str).unwrap_or(""),
                    });
                    runtime.emit_json("hg:lan-proxy-pushed", &evt);
                    write_json(stream, "200 OK", &json!({ "ok": true, "mode": evt["mode"] })).await;
                }
                Err(err) => {
                    write_json(stream, "400 Bad Request", &json!({ "ok": false, "error": err })).await;
                }
            }
        }
        ("POST", "/sync") => {
            if !verify_legacy_token(runtime, target) {
                write_json(
                    stream,
                    "403 Forbidden",
                    &json!({ "ok": false, "error": crate::i18n_err::key("error.lanPairingExpiredRescan") }),
                )
                .await;
                return;
            }
            let req: TvSyncRequest = match serde_json::from_slice(body) {
                Ok(v) => v,
                Err(_) => {
                    write_json(
                        stream,
                        "400 Bad Request",
                        &json!({ "ok": false, "error": crate::i18n_err::key("error.lanSyncRequestInvalid") }),
                    )
                    .await;
                    return;
                }
            };
            let source_raw = req
                .source_raw
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            if source_raw.is_none() && req.sync.is_none() {
                write_json(
                    stream,
                    "400 Bad Request",
                    &json!({ "ok": false, "error": crate::i18n_err::key("error.lanNoSyncData") }),
                )
                .await;
                return;
            }
            match apply_incoming_legacy_sync(
                runtime,
                source_raw,
                req.sync,
                req.peer_name.map(|s| clean_device_name(&s, "tv.phone")),
                false,
            )
            .await
            {
                Ok(applied) => {
                    write_json(
                        stream,
                        "200 OK",
                        &json!({
                            "ok": true,
                            "source": applied.imported_source,
                            "synced": {
                                "favs": applied.favs,
                                "postFavs": applied.post_favs,
                                "history": applied.history,
                                "prefs": applied.prefs,
                                "line": applied.line,
                            },
                        }),
                    )
                    .await;
                }
                Err(err) => {
                    write_json(stream, "400 Bad Request", &json!({ "ok": false, "error": err })).await;
                }
            }
        }
        ("POST", "/pair") => {
            if let Err((status, msg)) = verify_legacy_token_or_code(runtime, peer_v4, target) {
                write_json(stream, status, &json!({ "ok": false, "error": msg })).await;
                return;
            }
            let req: TvPairRequest = match serde_json::from_slice(body) {
                Ok(v) => v,
                Err(_) => {
                    write_json(
                        stream,
                        "400 Bad Request",
                        &json!({ "ok": false, "error": crate::i18n_err::key("error.lanPairRequestInvalid") }),
                    )
                    .await;
                    return;
                }
            };
            let peer_device_id = req.peer_device_id.trim().to_string();
            if peer_device_id.is_empty() || peer_device_id.len() > 64 {
                write_json(
                    stream,
                    "400 Bad Request",
                    &json!({ "ok": false, "error": crate::i18n_err::key("error.lanDeviceIdInvalid") }),
                )
                .await;
                return;
            }
            let peer_name = clean_device_name(&req.peer_name, "tv.phone");
            let source_raw = req
                .source_raw
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);

            let (tv_raw_before, _, _) = active_package_raw_and_version();
            let tv_sync_before = runtime.legacy_tv_snapshot();

            let applied = match apply_incoming_legacy_sync(
                runtime,
                source_raw.clone(),
                req.sync,
                Some(peer_name.clone()),
                false,
            )
            .await
            {
                Ok(v) => v,
                Err(err) => {
                    write_json(stream, "400 Bad Request", &json!({ "ok": false, "error": err })).await;
                    return;
                }
            };

            let (pair_id, pair_key) = match (random_b64url(12), random_b64url(32)) {
                (Ok(id), Ok(key)) => (id, key),
                _ => {
                    write_json(
                        stream,
                        "500 Internal Server Error",
                        &json!({ "ok": false, "error": crate::i18n_err::key("error.lanRandomKeyFailed") }),
                    )
                    .await;
                    return;
                }
            };

            let now = now_secs();
            if let Err(err) = runtime.peer_store.upsert(PairedPeer {
                pair_id: pair_id.clone(),
                pair_key: pair_key.clone(),
                peer_device_id,
                name: peer_name,
                last_ip: peer_ip,
                last_port: 0,
                paired_at: now,
                last_synced_at: now,
                protocol_version: 1,
                peer_kind: "phone".into(),
                peer_edition: "standard".into(),
            }) {
                write_json(stream, "500 Internal Server Error", &json!({ "ok": false, "error": err })).await;
                return;
            }
            runtime.emit_json("hg:tv-peers-changed", &());
            runtime.emit_peers_changed();

            let tv_source_raw = if source_raw.is_none() { tv_raw_before } else { None };
            let self_ident = runtime.self_wire_identity();
            write_json(
                stream,
                "200 OK",
                &json!({
                    "ok": true,
                    "pairId": pair_id,
                    "pairKey": pair_key,
                    "tvDeviceId": self_ident.device_id,
                    "tvName": self_ident.name,
                    "source": applied.imported_source,
                    "tvSourceRaw": tv_source_raw,
                    "tvSync": tv_sync_before,
                    "synced": {
                        "favs": applied.favs,
                        "postFavs": applied.post_favs,
                        "history": applied.history,
                        "prefs": applied.prefs,
                        "line": applied.line,
                    },
                }),
            )
            .await;
        }
        ("POST", "/peer/sync") => {
            let pid = headers.get("x-hg-pair-id").map(String::as_str).unwrap_or("");
            let pkey = headers.get("x-hg-pair-key").map(String::as_str).unwrap_or("");
            let Some(peer) = runtime.peer_store.verify_pair(pid, pkey) else {
                write_json(
                    stream,
                    "401 Unauthorized",
                    &json!({ "ok": false, "error": crate::i18n_err::key("error.lanTvUnpaired") }),
                )
                .await;
                return;
            };
            let req: TvPeerSyncRequest = match serde_json::from_slice(body) {
                Ok(v) => v,
                Err(_) => {
                    write_json(
                        stream,
                        "400 Bad Request",
                        &json!({ "ok": false, "error": crate::i18n_err::key("error.lanSyncRequestInvalid") }),
                    )
                    .await;
                    return;
                }
            };

            let (tv_raw_before, tv_src_id, tv_src_ver) = active_package_raw_and_version();
            let tv_sync_before = runtime.legacy_tv_snapshot();
            let phone_source_raw = req
                .source_raw
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);

            let applied = match apply_incoming_legacy_sync(
                runtime,
                phone_source_raw.clone(),
                req.sync,
                Some(peer.name.clone()),
                true,
            )
            .await
            {
                Ok(v) => v,
                Err(err) => {
                    write_json(stream, "400 Bad Request", &json!({ "ok": false, "error": err })).await;
                    return;
                }
            };

            let _ = runtime.peer_store.touch_sync(&peer.pair_id, &peer_ip, 0);
            runtime.emit_json("hg:tv-peers-changed", &());

            let tv_source_raw = match (tv_raw_before, tv_src_id, tv_src_ver) {
                (Some(raw), Some(tid), Some(tver)) => {
                    let phone_missing = phone_source_raw.is_none()
                        && req.source_id.as_deref().map(str::trim).unwrap_or("").is_empty();
                    let phone_older = req.source_id.as_deref() == Some(tid.as_str())
                        && req
                            .source_version
                            .as_deref()
                            .is_some_and(|pv| semver_gt(&tver, pv));
                    if phone_missing || phone_older {
                        Some(raw)
                    } else {
                        None
                    }
                }
                _ => None,
            };

            let source_out = applied.imported_source.or_else(|| {
                runtime
                    .source_store
                    .snapshot()
                    .sources
                    .into_iter()
                    .find(|s| s.active)
            });

            write_json(
                stream,
                "200 OK",
                &json!({
                    "ok": true,
                    "source": source_out,
                    "tvSourceRaw": tv_source_raw,
                    "tvSync": tv_sync_before,
                    "synced": {
                        "favs": applied.favs,
                        "postFavs": applied.post_favs,
                        "history": applied.history,
                        "prefs": applied.prefs,
                        "line": applied.line,
                    },
                }),
            )
            .await;
        }
        _ => {
            write_response(stream, "404 Not Found", "text/plain; charset=utf-8", b"Not Found").await;
        }
    }
}

/* ───────────────────── All 12 Legacy Tauri Commands (Contract Locked) ───────────────────── */

#[tauri::command]
pub async fn tv_peer_start(
    app: AppHandle,
    device_name: Option<String>,
) -> Result<LanPushSession, String> {
    global_runtime()
        .legacy_tv_peer_start(app, device_name, false)
        .await
}

#[tauri::command]
pub async fn tv_peer_update_snapshot(snapshot: TvSyncData) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let rt = global_runtime();
        let clean = sanitize_legacy_sync_data(snapshot, &rt.source_store);
        rt.set_legacy_tv_snapshot(clean);
    })
    .await
    .map_err(|e| crate::i18n_err::fmt1("error.lanPeerSaveFailed", e.to_string()))?;
    Ok(())
}

#[tauri::command]
pub async fn source_lan_push_start(app: AppHandle) -> Result<LanPushSession, String> {
    global_runtime()
        .legacy_tv_peer_start(app, None, true)
        .await
}

#[tauri::command]
pub fn source_lan_push_stop() -> Result<(), String> {
    // Only stop temporary QR/PIN pairing mode; keep TCP+UDP peer service alive for paired devices.
    global_runtime().clear_pairing_window();
    Ok(())
}

#[tauri::command]
pub fn source_lan_push_status() -> Result<LanPushStatus, String> {
    Ok(global_runtime().legacy_push_status())
}

#[tauri::command]
pub async fn tv_peer_discover() -> Result<Vec<DiscoveredTv>, String> {
    let sock = bind_udp_discovery_socket(0)?;

    let mut targets: Vec<SocketAddr> = vec![SocketAddr::from((Ipv4Addr::BROADCAST, DISCOVERY_UDP_PORT))];
    for nic in enumerate_lan_interfaces() {
        let addr = SocketAddr::from((nic.broadcast, DISCOVERY_UDP_PORT));
        if !targets.contains(&addr) {
            targets.push(addr);
        }
    }
    if targets.len() == 1 {
        if let Ok(lan_ip) = detect_lan_ipv4().parse::<Ipv4Addr>() {
            if is_allowed_lan_ipv4(lan_ip) {
                let [a, b, c, _] = lan_ip.octets();
                targets.push(SocketAddr::from((Ipv4Addr::new(a, b, c, 255), DISCOVERY_UDP_PORT)));
            }
        }
    }
    let local_peers = peer_store_arc().list_summaries();
    for p in &local_peers {
        if let Ok(ip) = p.last_ip.parse::<Ipv4Addr>() {
            if is_allowed_lan_ipv4(ip) {
                let addr = SocketAddr::from((ip, DISCOVERY_UDP_PORT));
                if !targets.contains(&addr) {
                    targets.push(addr);
                }
            }
        }
    }

    for target in &targets {
        let _ = sock.send_to(DISCOVERY_V1_MAGIC, target).await;
    }

    let local_device_id = peer_store_arc().device_id();
    let mut found: HashMap<String, DiscoveredTv> = HashMap::new();
    let mut buf = [0u8; 1024];
    let second_pulse = tokio::time::sleep(Duration::from_millis(240));
    tokio::pin!(second_pulse);
    let mut pulsed = false;
    let deadline = tokio::time::sleep(Duration::from_millis(820));
    tokio::pin!(deadline);

    loop {
        tokio::select! {
            _ = &mut deadline => break,
            _ = &mut second_pulse, if !pulsed => {
                pulsed = true;
                for target in &targets {
                    let _ = sock.send_to(DISCOVERY_V1_MAGIC, target).await;
                }
            }
            res = sock.recv_from(&mut buf) => {
                let Ok((len, src)) = res else { break; };
                let SocketAddr::V4(v4) = src else { continue; };
                if !is_allowed_lan_ipv4(*v4.ip()) {
                    continue;
                }
                let Ok(v) = serde_json::from_slice::<Value>(&buf[..len]) else { continue; };
                if v.get("app").and_then(Value::as_str) != Some("hghubx-tv") {
                    continue;
                }
                let device_id = v.get("deviceId").and_then(Value::as_str).unwrap_or("").trim().to_string();
                if device_id.is_empty() || device_id.len() > 64 || device_id == local_device_id {
                    continue;
                }
                let Some(port) = v.get("port").and_then(Value::as_u64).and_then(|p| u16::try_from(p).ok()).filter(|p| *p >= 1024) else {
                    continue;
                };
                let name = clean_device_name(v.get("name").and_then(Value::as_str).unwrap_or("HGhubX TV"), "HGhubX TV");
                let pairing = v.get("pairing").and_then(Value::as_bool).unwrap_or(false);
                let tv_paired_ids: HashSet<String> = v
                    .get("pairedIds")
                    .and_then(Value::as_array)
                    .map(|arr| arr.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
                    .unwrap_or_default();
                let matched = local_peers
                    .iter()
                    .find(|p| p.peer_device_id == device_id || tv_paired_ids.contains(&p.pair_id));
                found.insert(device_id.clone(), DiscoveredTv {
                    device_id,
                    name,
                    ip: v4.ip().to_string(),
                    port,
                    pairing,
                    pair_id: matched.map(|m| m.pair_id.clone()),
                    last_synced_at: matched.map(|m| m.last_synced_at),
                });
            }
        }
    }

    let mut list: Vec<DiscoveredTv> = found.into_values().collect();
    list.sort_by(|a, b| {
        b.pair_id
            .is_some()
            .cmp(&a.pair_id.is_some())
            .then(b.last_synced_at.unwrap_or(0).cmp(&a.last_synced_at.unwrap_or(0)))
            .then(a.name.cmp(&b.name))
    });
    Ok(list)
}

#[tauri::command]
pub fn tv_peer_list() -> Vec<PairedPeerSummary> {
    peer_store_arc().list_summaries()
}

#[tauri::command]
pub async fn tv_peer_remove(pair_id: String) -> Result<Vec<PairedPeerSummary>, String> {
    tauri::async_runtime::spawn_blocking(move || peer_store_arc().remove(&pair_id))
        .await
        .map_err(|e| crate::i18n_err::fmt1("error.lanPeerSaveFailed", e.to_string()))?
}

fn validate_lan_push_target(raw: &str) -> Result<(Ipv4Addr, u16, String), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return Err(crate::i18n_err::key("error.lanTvAddressInvalid"));
    }
    let parsed = url::Url::parse(trimmed)
        .map_err(|_| crate::i18n_err::key("error.lanTvAddressInvalid"))?;
    if parsed.scheme() != "http" || !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(crate::i18n_err::key("error.lanTvHttpOnly"));
    }
    let ip = match parsed.host() {
        Some(url::Host::Ipv4(addr)) if is_allowed_lan_ipv4(addr) => addr,
        _ => return Err(crate::i18n_err::key("error.lanPrivateIpv4Only")),
    };
    let port = parsed
        .port()
        .filter(|p| *p >= 1024)
        .ok_or_else(|| crate::i18n_err::key("error.lanTvPortInvalid"))?;
    let token = parsed
        .query_pairs()
        .find(|(k, _)| k == "t")
        .map(|(_, v)| v.into_owned())
        .unwrap_or_default();
    if !(4..=64).contains(&token.len())
        || !token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(crate::i18n_err::key("error.lanPairingTokenInvalid"));
    }
    Ok((ip, port, token))
}

fn parse_bidirectional_sync_fields(
    parsed: &Value,
) -> (Option<String>, Option<String>, usize, usize, usize, TvSyncData) {
    let source_name = parsed
        .get("source")
        .and_then(|s| s.get("name"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let source_version = parsed
        .get("source")
        .and_then(|s| s.get("version"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let synced = parsed.get("synced");
    let pushed_favs = synced
        .and_then(|v| v.get("favs"))
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let pushed_post_favs = synced
        .and_then(|v| v.get("postFavs"))
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let pushed_history = synced
        .and_then(|v| v.get("history"))
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let tv_sync = parsed
        .get("tvSync")
        .cloned()
        .and_then(|v| serde_json::from_value::<TvSyncData>(v).ok())
        .map(|s| sanitize_legacy_sync_data(s, &store_arc()))
        .unwrap_or_default();
    (
        source_name,
        source_version,
        pushed_favs,
        pushed_post_favs,
        pushed_history,
        tv_sync,
    )
}

async fn perform_pair(
    ip: Ipv4Addr,
    port: u16,
    pair_path: &str,
    legacy_token: Option<&str>,
    phone_name: String,
    include_source: bool,
    sync: Option<TvSyncData>,
) -> Result<TvBidirectionalSyncResult, String> {
    let source_raw = if include_source {
        store_arc()
            .active_package()
            .and_then(|pkg| serde_json::to_string(pkg.as_ref()).ok())
    } else {
        None
    };

    let clean_name = clean_device_name(&phone_name, "tv.phone");
    let store = peer_store_arc();
    let req = TvPairRequest {
        peer_device_id: store.device_id(),
        peer_name: clean_name,
        source_raw: source_raw.clone(),
        sync: sync.clone(),
    };
    let payload = serde_json::to_vec(&req)
        .map_err(|e| crate::i18n_err::fmt1("error.lanSerializeFailed", e))?;
    if payload.len() > MAX_SYNC_BODY_BYTES {
        return Err(crate::i18n_err::key("error.lanSyncDataTooLarge"));
    }

    let (status, body) = post_lan_http_text(
        ip,
        port,
        pair_path,
        "application/json; charset=utf-8",
        &[],
        &payload,
    )
    .await?;

    if status == 404 {
        if let Some(tok) = legacy_token {
            let sync_req = TvSyncRequest {
                source_raw: source_raw.clone(),
                sync,
                peer_name: None,
            };
            let sync_payload = serde_json::to_vec(&sync_req)
                .map_err(|e| crate::i18n_err::fmt1("error.lanSerializeFailed", e))?;
            let (st2, body2) = post_lan_http_text(
                ip,
                port,
                &format!("/sync?t={tok}"),
                "application/json; charset=utf-8",
                &[],
                &sync_payload,
            )
            .await?;
            if st2 == 404 {
                if let Some(raw) = source_raw {
                    let (st3, body3) = post_lan_http_text(
                        ip,
                        port,
                        &format!("/push?t={tok}"),
                        "text/plain;charset=utf-8",
                        &[],
                        raw.as_bytes(),
                    )
                    .await?;
                    let parsed3: Value = serde_json::from_str(&body3).unwrap_or(Value::Null);
                    if st3 < 400 && parsed3.get("ok").and_then(Value::as_bool) == Some(true) {
                        return Ok(TvBidirectionalSyncResult {
                            ok: true,
                            pair_id: None,
                            tv_name: "HGhubX TV".into(),
                            tv_ip: ip.to_string(),
                            source_name: parsed3
                                .get("name")
                                .and_then(Value::as_str)
                                .map(str::to_string),
                            source_version: parsed3
                                .get("version")
                                .and_then(Value::as_str)
                                .map(str::to_string),
                            pushed_favs: 0,
                            pushed_post_favs: 0,
                            pushed_history: 0,
                            tv_sync: TvSyncData::default(),
                            imported_source_from_tv: None,
                            legacy_source_only: true,
                        });
                    }
                    let err_msg = parsed3
                        .get("error")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .unwrap_or_else(|| crate::i18n_err::fmt1("error.lanTvImportHttpFailed", st3));
                    return Err(err_msg);
                }
                return Err(crate::i18n_err::key("error.lanTvVersionTooOld"));
            }
            let parsed2: Value = serde_json::from_str(&body2).unwrap_or(Value::Null);
            if st2 < 400 && parsed2.get("ok").and_then(Value::as_bool) == Some(true) {
                let (sn, sv, pf, ppf, ph, tvs) = parse_bidirectional_sync_fields(&parsed2);
                return Ok(TvBidirectionalSyncResult {
                    ok: true,
                    pair_id: None,
                    tv_name: "HGhubX TV".into(),
                    tv_ip: ip.to_string(),
                    source_name: sn,
                    source_version: sv,
                    pushed_favs: pf,
                    pushed_post_favs: ppf,
                    pushed_history: ph,
                    tv_sync: tvs,
                    imported_source_from_tv: None,
                    legacy_source_only: false,
                });
            }
            let err_msg = parsed2
                .get("error")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| crate::i18n_err::fmt1("error.lanTvRejectedHttp", st2));
            return Err(err_msg);
        }
        return Err(crate::i18n_err::key("error.lanTvVersionTooOldCode"));
    }

    let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
    if status >= 400 || parsed.get("ok").and_then(Value::as_bool) != Some(true) {
        let err_msg = parsed
            .get("error")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| crate::i18n_err::fmt1("error.lanTvPairRejectedHttp", status));
        return Err(err_msg);
    }

    let pair_id = parsed
        .get("pairId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let pair_key = parsed
        .get("pairKey")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let tv_device_id = parsed
        .get("tvDeviceId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let tv_name = clean_device_name(
        parsed
            .get("tvName")
            .and_then(Value::as_str)
            .unwrap_or("HGhubX TV"),
        "HGhubX TV",
    );

    if !pair_id.is_empty() && !pair_key.is_empty() && !tv_device_id.is_empty() {
        let now = now_secs();
        let _ = store.upsert(PairedPeer {
            pair_id: pair_id.clone(),
            pair_key,
            peer_device_id: tv_device_id,
            name: tv_name.clone(),
            last_ip: ip.to_string(),
            last_port: port,
            paired_at: now,
            last_synced_at: now,
            protocol_version: 1,
            peer_kind: "tv".into(),
            peer_edition: "tv".into(),
        });
    }

    let imported_source_from_tv = match parsed.get("tvSourceRaw").and_then(Value::as_str) {
        Some(raw) if !raw.trim().is_empty() => import_source_raw(raw, true).await.ok(),
        _ => None,
    };

    let (sn, sv, pf, ppf, ph, tvs) = parse_bidirectional_sync_fields(&parsed);
    Ok(TvBidirectionalSyncResult {
        ok: true,
        pair_id: (!pair_id.is_empty()).then_some(pair_id),
        tv_name,
        tv_ip: ip.to_string(),
        source_name: sn,
        source_version: sv,
        pushed_favs: pf,
        pushed_post_favs: ppf,
        pushed_history: ph,
        tv_sync: tvs,
        imported_source_from_tv,
        legacy_source_only: false,
    })
}

#[tauri::command]
pub async fn tv_peer_pair_qr(
    target_url: String,
    phone_name: String,
    include_source: bool,
    sync: Option<TvSyncData>,
) -> Result<TvBidirectionalSyncResult, String> {
    let (ip, port, token) = validate_lan_push_target(&target_url)?;
    perform_pair(
        ip,
        port,
        &format!("/pair?t={token}"),
        Some(&token),
        phone_name,
        include_source,
        sync,
    )
    .await
}

#[tauri::command]
pub async fn tv_peer_pair_code(
    ip: String,
    port: u16,
    code: String,
    phone_name: String,
    include_source: bool,
    sync: Option<TvSyncData>,
) -> Result<TvBidirectionalSyncResult, String> {
    let ipv4: Ipv4Addr = ip
        .trim()
        .parse()
        .map_err(|_| crate::i18n_err::key("error.lanTvIpInvalid"))?;
    if !is_allowed_lan_ipv4(ipv4) {
        return Err(crate::i18n_err::key("error.lanPrivateIpv4Only"));
    }
    if port < 1024 {
        return Err(crate::i18n_err::key("error.lanTvPortInvalid"));
    }
    let clean_code = code.trim();
    if clean_code.len() != 4 || !clean_code.bytes().all(|b| b.is_ascii_digit()) {
        return Err(crate::i18n_err::key("error.lanCodeFormatInvalid"));
    }
    perform_pair(
        ipv4,
        port,
        &format!("/pair?code={clean_code}"),
        None,
        phone_name,
        include_source,
        sync,
    )
    .await
}

#[tauri::command]
pub async fn tv_peer_sync(
    pair_id: String,
    ip_override: Option<String>,
    port_override: Option<u16>,
    include_source: bool,
    sync: Option<TvSyncData>,
) -> Result<TvBidirectionalSyncResult, String> {
    let store = peer_store_arc();
    let peer = store
        .get_by_pair_id(&pair_id)
        .ok_or_else(|| crate::i18n_err::key("error.lanPairedTvNotFound"))?;

    let target_ip_str = ip_override
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&peer.last_ip);
    let ipv4: Ipv4Addr = target_ip_str
        .parse()
        .map_err(|_| crate::i18n_err::key("error.lanTvIpUnavailable"))?;
    if !is_allowed_lan_ipv4(ipv4) {
        return Err(crate::i18n_err::key("error.lanPrivateIpv4Only"));
    }
    let port = port_override.filter(|p| *p >= 1024).unwrap_or(peer.last_port);
    if port < 1024 {
        return Err(crate::i18n_err::key("error.lanTvPortRediscover"));
    }

    let (source_raw, source_id, source_version) = if include_source {
        active_package_raw_and_version()
    } else {
        (None, None, None)
    };

    let req = TvPeerSyncRequest {
        source_raw,
        source_id,
        source_version,
        sync,
    };
    let payload = serde_json::to_vec(&req)
        .map_err(|e| crate::i18n_err::fmt1("error.lanSerializeFailed", e))?;
    if payload.len() > MAX_SYNC_BODY_BYTES {
        return Err(crate::i18n_err::key("error.lanSyncDataTooLarge"));
    }

    let (status, body) = post_lan_http_text(
        ipv4,
        port,
        "/peer/sync",
        "application/json; charset=utf-8",
        &[("X-HG-Pair-Id", &peer.pair_id), ("X-HG-Pair-Key", &peer.pair_key)],
        &payload,
    )
    .await?;

    let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
    if status == 401 {
        let _ = store.remove(&peer.pair_id);
        return Err(parsed
            .get("error")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| crate::i18n_err::key("error.lanTvUnpaired")));
    }
    if status >= 400 || parsed.get("ok").and_then(Value::as_bool) != Some(true) {
        let err_msg = parsed
            .get("error")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| crate::i18n_err::fmt1("error.lanSyncHttpFailed", status));
        return Err(err_msg);
    }

    let _ = store.touch_sync(&peer.pair_id, &ipv4.to_string(), port);
    let imported_source_from_tv = match parsed.get("tvSourceRaw").and_then(Value::as_str) {
        Some(raw) if !raw.trim().is_empty() => import_source_raw(raw, true).await.ok(),
        _ => None,
    };

    let (sn, sv, pf, ppf, ph, tvs) = parse_bidirectional_sync_fields(&parsed);
    Ok(TvBidirectionalSyncResult {
        ok: true,
        pair_id: Some(peer.pair_id),
        tv_name: peer.name,
        tv_ip: ipv4.to_string(),
        source_name: sn,
        source_version: sv,
        pushed_favs: pf,
        pushed_post_favs: ppf,
        pushed_history: ph,
        tv_sync: tvs,
        imported_source_from_tv,
        legacy_source_only: false,
    })
}

#[tauri::command]
pub async fn source_lan_push_to_tv(
    target_url: String,
    include_source: bool,
    sync: Option<TvSyncData>,
) -> Result<LanPushClientResult, String> {
    let res = tv_peer_pair_qr(target_url, "HGhubX".into(), include_source, sync).await?;
    Ok(LanPushClientResult {
        ok: res.ok,
        source_name: res.source_name,
        source_version: res.source_version,
        synced_favs: res.pushed_favs,
        synced_post_favs: res.pushed_post_favs,
        synced_history: res.pushed_history,
        legacy_source_only: res.legacy_source_only,
    })
}
