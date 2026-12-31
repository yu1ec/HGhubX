//! A single native decoder owns a scoped local loopback lease (`/seg`, `/hls`,
//! or `/flv`). Upstream URLs, headers, cookies, and credentials never cross
//! the player ABI.
#[cfg(target_os = "android")]
mod android;
#[cfg(target_os = "ios")]
pub(crate) mod ios;
#[cfg(target_env = "ohos")]
pub(crate) mod ohos;
#[cfg(any(
    target_os = "windows",
    target_os = "macos",
    all(target_os = "linux", not(target_env = "ohos"))
))]
mod mpv;

use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;

const MAX_LEASE_RESOURCES: usize = 16_384;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum LeaseKind {
    Direct,
    Hls,
    Flv,
}

impl LeaseKind {
    pub(crate) fn path(self) -> &'static str {
        match self {
            Self::Direct => "/seg",
            Self::Hls => "/hls",
            Self::Flv => "/flv",
        }
    }

    #[cfg(any(
        target_os = "windows",
        target_os = "macos",
        all(target_os = "linux", not(target_env = "ohos"))
    ))]
    pub(crate) fn protocol_name(self) -> &'static str {
        match self {
            Self::Direct => "direct",
            Self::Hls => "hls",
            Self::Flv => "flv",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DecoderMode {
    Auto,
    HwCopy,
    Sw,
}

impl DecoderMode {
    pub(crate) fn parse(raw: Option<&str>, fallback_num: f64) -> Option<Self> {
        if let Some(text) = raw {
            return match text {
                "auto" => Some(Self::Auto),
                "hw-copy" => Some(Self::HwCopy),
                "sw" => Some(Self::Sw),
                _ => None,
            };
        }
        if fallback_num == 0.0 {
            Some(Self::Auto)
        } else if fallback_num == 1.0 {
            Some(Self::HwCopy)
        } else if fallback_num == 2.0 {
            Some(Self::Sw)
        } else {
            None
        }
    }

    pub(crate) fn as_f64(self) -> f64 {
        match self {
            Self::Auto => 0.0,
            Self::HwCopy => 1.0,
            Self::Sw => 2.0,
        }
    }

    #[cfg(any(
        target_os = "windows",
        target_os = "macos",
        all(target_os = "linux", not(target_env = "ohos"))
    ))]
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::HwCopy => "hw-copy",
            Self::Sw => "sw",
        }
    }
}

#[derive(Default)]
struct LeaseResources {
    next_id: u64,
    by_id: HashMap<u64, (LeaseKind, String)>,
    by_key: HashMap<(LeaseKind, String), u64>,
    order: VecDeque<u64>,
}

impl LeaseResources {
    fn register(&mut self, kind: LeaseKind, query: String) -> u64 {
        let key = (kind, query);
        if let Some(&existing) = self.by_key.get(&key) {
            return existing;
        }
        if self.order.len() >= MAX_LEASE_RESOURCES {
            if let Some(oldest) = self.order.pop_front() {
                if let Some(old_key) = self.by_id.remove(&oldest) {
                    self.by_key.remove(&old_key);
                }
            }
        }
        self.next_id = self.next_id.saturating_add(1);
        let id = self.next_id;
        self.by_id.insert(id, key.clone());
        self.by_key.insert(key, id);
        self.order.push_back(id);
        id
    }
}

struct Lease {
    owner: String,
    kind: LeaseKind,
    query: String,
    resources: LeaseResources,
}

static ACTIVE: Mutex<Option<Lease>> = Mutex::new(None);
// Never hold ACTIVE while waiting on a decoder: opening/closing it may
// synchronously read the loopback transport on a different thread.
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn unavailable() -> String {
    crate::i18n_err::key("error.nativePlayerUnavailable")
}

fn valid_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub(crate) fn resolve_lease(path: &str, query: &str) -> Option<(String, LeaseKind, String)> {
    let rest = query.strip_prefix("native=")?;
    let (id, token) = match rest.split_once('&') {
        None => (rest, None),
        Some((left, right)) => {
            let digits = right.strip_prefix("r=")?;
            if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            (left, Some(digits.parse::<u64>().ok()?))
        }
    };
    if !valid_id(id) {
        return None;
    }
    let guard = ACTIVE.lock().ok()?;
    let lease = guard.as_ref().filter(|l| l.owner == id)?;
    match token {
        None => {
            if lease.kind.path() != path {
                return None;
            }
            Some((lease.owner.clone(), lease.kind, lease.query.clone()))
        }
        Some(tok) => {
            if lease.kind != LeaseKind::Hls || !matches!(path, "/hls" | "/seg") {
                return None;
            }
            let (child_kind, child_query) = lease.resources.by_id.get(&tok)?;
            if child_kind.path() != path {
                return None;
            }
            Some((lease.owner.clone(), *child_kind, child_query.clone()))
        }
    }
}

fn register_leased_uri(
    resources: &mut LeaseResources,
    owner: &str,
    origin: &str,
    uri: &str,
) -> Option<String> {
    let rest = uri.strip_prefix(origin)?;
    let (child_kind, child_query) = if let Some(q) = rest.strip_prefix("/hls?") {
        (LeaseKind::Hls, q)
    } else if let Some(q) = rest.strip_prefix("/seg?") {
        (LeaseKind::Direct, q)
    } else {
        return None;
    };
    if child_query.is_empty() || child_query.bytes().any(|b| b.is_ascii_control()) {
        return None;
    }
    let token = resources.register(child_kind, child_query.to_owned());
    Some(format!(
        "{origin}{}?native={owner}&r={token}",
        child_kind.path()
    ))
}

fn rewrite_tag_uris(
    line: &str,
    resources: &mut LeaseResources,
    owner: &str,
    origin: &str,
) -> Option<String> {
    let bytes = line.as_bytes();
    let mut out = String::with_capacity(line.len());
    let mut cursor = 0usize;
    while cursor < bytes.len() {
        let Some(rel_eq) = line[cursor..].find("=\"") else {
            out.push_str(&line[cursor..]);
            break;
        };
        let eq_pos = cursor + rel_eq;
        let key_start = line[..eq_pos]
            .rfind([',', ':'])
            .map_or(0, |idx| idx + 1);
        let key = line[key_start..eq_pos].trim();
        let val_start = eq_pos + 2;
        let Some(rel_end) = line[val_start..].find('"') else {
            out.push_str(&line[cursor..]);
            break;
        };
        let val_end = val_start + rel_end;
        let is_uri_attr = key.eq_ignore_ascii_case("URI")
            || key
                .as_bytes()
                .len()
                > 4
                && key[key.len() - 4..].eq_ignore_ascii_case("-URI");
        if is_uri_attr {
            let val = &line[val_start..val_end];
            out.push_str(&line[cursor..val_start]);
            if val.starts_with("data:") {
                out.push_str(val);
            } else {
                let leased = register_leased_uri(resources, owner, origin, val)?;
                out.push_str(&leased);
            }
            out.push('"');
        } else {
            out.push_str(&line[cursor..=val_end]);
        }
        cursor = val_end + 1;
    }
    Some(out)
}

/// Rewrite every `{origin}/(hls|seg)?...` URI in a leased HLS playlist into an
/// opaque session-scoped token URL so upstream URLs never enter the decoder.
pub(crate) fn rewrite_leased_playlist(owner: &str, origin: &str, text: &str) -> Option<String> {
    let mut guard = ACTIVE.lock().ok()?;
    let lease = guard
        .as_mut()
        .filter(|l| l.owner == owner && l.kind == LeaseKind::Hls)?;
    let mut out = String::with_capacity(text.len());
    for (idx, raw_line) in text.split('\n').enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.starts_with('#') {
            if trimmed.contains("=\"") {
                out.push_str(&rewrite_tag_uris(line, &mut lease.resources, owner, origin)?);
            } else {
                out.push_str(line);
            }
        } else {
            let leased = register_leased_uri(&mut lease.resources, owner, origin, trimmed)?;
            out.push_str(&leased);
        }
    }
    Some(out)
}

fn parse_native_route(route: &str) -> Option<(LeaseKind, &str)> {
    let (kind, query) = if let Some(q) = route.strip_prefix("/seg?") {
        (LeaseKind::Direct, q)
    } else if let Some(q) = route.strip_prefix("/hls?") {
        (LeaseKind::Hls, q)
    } else if let Some(q) = route.strip_prefix("/flv?") {
        (LeaseKind::Flv, q)
    } else {
        return None;
    };
    if query.len() > 16384
        || query.contains(['#', '&'])
        || query.bytes().any(|b| b.is_ascii_control())
    {
        return None;
    }
    let target = percent_encoding::percent_decode_str(query.strip_prefix("u=")?)
        .decode_utf8()
        .ok()?;
    if kind == LeaseKind::Hls && crate::media_referer::is_inline_media_url(&target) {
        return Some((kind, query));
    }
    if kind == LeaseKind::Direct && crate::download::is_local_download_url(&target) {
        return Some((kind, query));
    }
    let url = url::Url::parse(&target).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    // The regular media handler still checks the source allowlist, DNS,
    // redirects and all session-scoped media policy on each actual fetch.
    Some((kind, query))
}

fn dispatch(owner: &str, action: &str, url: Option<&str>, value: f64) -> Result<Value, ()> {
    #[cfg(target_os = "android")]
    {
        android::dispatch(owner, action, url, value)
    }
    #[cfg(target_os = "ios")]
    {
        ios::dispatch(owner, action, url, value)
    }
    #[cfg(target_env = "ohos")]
    {
        ohos::dispatch(owner, action, url, value)
    }
    #[cfg(any(
        target_os = "windows",
        target_os = "macos",
        all(target_os = "linux", not(target_env = "ohos"))
    ))]
    {
        mpv::dispatch(owner, action, url, value)
    }
    #[cfg(not(any(
        target_os = "android",
        target_os = "ios",
        target_env = "ohos",
        target_os = "windows",
        target_os = "macos",
        all(target_os = "linux", not(target_env = "ohos"))
    )))]
    {
        let _ = (owner, action, url, value);
        Err(())
    }
}

#[tauri::command]
pub async fn native_player_capabilities() -> Value {
    #[cfg(target_os = "android")]
    {
        let ok = android::available();
        return json!({
            "available": ok,
            "backend": if ok { "media3" } else { "none" },
            "protocols": if ok { json!(["direct", "hls", "flv"]) } else { json!([]) },
            "hevc": ok,
            "decoderModes": if ok { json!(["auto", "hw-copy", "sw"]) } else { json!([]) },
        });
    }
    #[cfg(target_os = "ios")]
    {
        return ios::capabilities();
    }
    #[cfg(target_env = "ohos")]
    {
        return ohos::capabilities();
    }
    #[cfg(any(
        target_os = "windows",
        target_os = "macos",
        all(target_os = "linux", not(target_env = "ohos"))
    ))]
    {
        let ok = tauri::async_runtime::spawn_blocking(mpv::available)
            .await
            .unwrap_or(false);
        return json!({
            "available": ok,
            "backend": if ok { "mpv" } else { "none" },
            "protocols": if ok { json!(["direct", "hls", "flv"]) } else { json!([]) },
            "hevc": ok,
            "decoderModes": if ok { json!(["auto", "hw-copy", "sw"]) } else { json!([]) },
        });
    }
    #[cfg(not(any(
        target_os = "android",
        target_os = "ios",
        target_env = "ohos",
        target_os = "windows",
        target_os = "macos",
        all(target_os = "linux", not(target_env = "ohos"))
    )))]
    {
        json!({
            "available": false,
            "backend": "none",
            "protocols": [],
            "hevc": false,
            "decoderModes": [],
        })
    }
}

#[tauri::command]
pub async fn native_player_command(
    session: String,
    action: String,
    route: Option<String>,
    value: Option<f64>,
    rect: Option<[f64; 4]>,
    mode: Option<String>,
) -> Result<Value, String> {
    let mut value = value.unwrap_or_default();
    if !valid_id(&session)
        || !value.is_finite()
        || !match action.as_str() {
            "open" => {
                if let Some(parsed) = DecoderMode::parse(mode.as_deref(), value) {
                    value = parsed.as_f64();
                    true
                } else {
                    false
                }
            }
            "hwdec" => {
                if let Some(parsed) = DecoderMode::parse(mode.as_deref(), value) {
                    value = parsed.as_f64();
                    true
                } else {
                    false
                }
            }
            "play" | "pause" | "status" | "stats" | "close" | "tracks" => true,
            "audio" => value.fract() == 0.0 && (0.0..=2_147_483_647.0).contains(&value),
            "subtitle" => value.fract() == 0.0 && (-1.0..=2_147_483_647.0).contains(&value),
            "seek" => (0.0..=31_536_000.0).contains(&value),
            "volume" => (0.0..=1.0).contains(&value),
            "rate" => (0.1..=8.0).contains(&value),
            "fit" => {
                cfg!(any(target_os = "android", target_os = "ios", target_env = "ohos"))
                    && [0.0, 1.0, 2.0].contains(&value)
            }
            "rotation" => cfg!(any(target_os = "ios", target_env = "ohos")) && [0.0, 90.0].contains(&value),
            "pip" => cfg!(target_os = "ios") && [0.0, 1.0].contains(&value),
            "layout" => rect.is_some_and(|r| r.iter().all(|v| (0.0..=1.0).contains(v))),
            _ => false,
        }
    {
        return Err(unavailable());
    }

    let guard = SERIAL.lock().await;
    let opening = if action == "open" {
        let (kind, query) =
            parse_native_route(route.as_deref().unwrap_or_default()).ok_or_else(unavailable)?;
        #[cfg(target_os = "ios")]
        if kind == LeaseKind::Flv && ios::active_backend() == ios::IosBackend::AvPlayer {
            return Err(unavailable());
        }
        #[cfg(target_env = "ohos")]
        if kind == LeaseKind::Flv {
            return Err(unavailable());
        }
        let origin = crate::ios_media_http::origin().await?;
        let leased_url = format!("{origin}{}?native={session}", kind.path());
        Some((kind, query.to_owned(), leased_url))
    } else {
        None
    };
    let result = tauri::async_runtime::spawn_blocking(move || {
        if let Some((kind, query, url)) = opening {
            let previous = ACTIVE.lock().map_err(|_| ())?.take();
            if let Some(old) = previous {
                let _ = dispatch(&old.owner, "close", None, 0.0);
            }
            *ACTIVE.lock().map_err(|_| ())? = Some(Lease {
                owner: session.clone(),
                kind,
                query,
                resources: LeaseResources::default(),
            });
            let result = dispatch(&session, "open", Some(&url), value);
            if result.is_err() {
                *ACTIVE.lock().map_err(|_| ())? = None;
                let _ = dispatch(&session, "close", None, 0.0);
            }
            return result;
        }
        {
            let mut active = ACTIVE.lock().map_err(|_| ())?;
            if !active.as_ref().is_some_and(|l| l.owner == session) {
                return if action == "close" {
                    Ok(Value::Null)
                } else {
                    Err(())
                };
            }
            if action == "close" {
                *active = None;
            }
        }
        #[cfg(target_os = "android")]
        if action == "layout" {
            android::layout(&session, rect.ok_or(())?)?;
            return Ok(Value::Null);
        }
        #[cfg(target_os = "ios")]
        if action == "layout" {
            ios::layout(&session, rect.ok_or(())?)?;
            return Ok(Value::Null);
        }
        #[cfg(target_env = "ohos")]
        if action == "layout" {
            ohos::layout(&session, rect.ok_or(())?)?;
            return Ok(Value::Null);
        }
        dispatch(&session, &action, None, value)
    })
    .await;
    drop(guard);
    result
        .map_err(|_| unavailable())?
        .map_err(|_| unavailable())
}

fn valid_frame_size(width: u32, height: u32) -> bool {
    width.min(height) > 0 && width.max(height) <= 2560 && width.min(height) <= 1440
}

#[tauri::command]
pub async fn native_player_frame(
    session: String,
    width: u32,
    height: u32,
) -> Result<tauri::ipc::Response, String> {
    if !valid_id(&session) || !valid_frame_size(width, height) {
        return Err(unavailable());
    }
    #[cfg(any(
        target_os = "windows",
        target_os = "macos",
        all(target_os = "linux", not(target_env = "ohos"))
    ))]
    {
        let frame =
            tauri::async_runtime::spawn_blocking(move || mpv::frame(&session, width, height))
                .await
                .map_err(|_| unavailable())?
                .map_err(|_| unavailable())?;
        Ok(tauri::ipc::Response::new(frame))
    }
    #[cfg(not(any(
        target_os = "windows",
        target_os = "macos",
        all(target_os = "linux", not(target_env = "ohos"))
    )))]
    {
        Err(unavailable())
    }
}
