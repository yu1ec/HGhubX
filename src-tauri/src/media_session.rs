//! Ephemeral HTTP response cookies for a single active playback call.
//! Only an opaque fragment travels through the local media routes. The fragment
//! separates cache and single-flight keys even for identical upstream URLs.
use crate::{media_referer, net, session::SessionStore, source};
use reqwest::header::{HeaderMap, HeaderValue, SET_COOKIE};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex, Weak};
use std::time::{Duration, Instant};
use url::Url;

const MARKER: &str = "#hg-media-";
const IDLE: Duration = Duration::from_secs(300);
const MAX_SESSIONS: usize = 32;
const MAX_COOKIES: usize = 32;
const MAX_BYTES: usize = 8192;

#[derive(Default)]
pub(crate) struct Issued(Vec<Entry>);
struct Entry {
    origin: url::Origin,
    path: String,
    name: String,
    value: String,
    expires: Option<Instant>,
}

impl Issued {
    pub(crate) fn capture(&mut self, url: &Url, headers: &HeaderMap) {
        if !headers.contains_key(SET_COOKIE) || !media_referer::strict_https_target_ok(url) {
            return;
        }
        for raw in headers.get_all(SET_COOKIE).iter().take(MAX_COOKIES) {
            let Ok(text) = raw.to_str() else { continue };
            if text.len() > MAX_BYTES {
                continue;
            }
            let Ok(c) = cookie::Cookie::parse(text) else {
                continue;
            };
            if !source::runtime::is_valid_cookie_name(c.name())
                || !source::runtime::is_valid_cookie_value(c.value())
            {
                continue;
            }
            // A Domain attribute never widens this grant beyond its actual issuer.
            if let Some(domain) = c.domain() {
                let host = url.host_str().unwrap_or_default();
                if !host.eq_ignore_ascii_case(domain)
                    && !(url.domain().is_some()
                        && host.ends_with(&format!(".{}", domain.to_ascii_lowercase())))
                {
                    continue;
                }
            }
            let path = c.path().filter(|p| p.starts_with('/')).unwrap_or_else(|| {
                url.path()
                    .rsplit_once('/')
                    .map(|(p, _)| p)
                    .filter(|p| !p.is_empty())
                    .unwrap_or("/")
            });
            if c.name().starts_with("__Host-")
                && (c.path() != Some("/") || c.domain().is_some() || c.secure() != Some(true))
                || c.name().starts_with("__Secure-") && c.secure() != Some(true)
            {
                continue;
            }
            let lifetime = c.max_age().or_else(|| {
                c.expires_datetime()
                    .map(|dt| dt - time::OffsetDateTime::now_utc())
            });
            let expires = lifetime.map(|duration| {
                Instant::now()
                    + Duration::from_secs(duration.whole_seconds().clamp(0, 86400) as u64)
            });
            self.replace(Entry {
                origin: url.origin(),
                path: path.to_owned(),
                name: c.name().to_owned(),
                value: c.value().to_owned(),
                expires,
            });
        }
    }

    fn replace(&mut self, entry: Entry) {
        self.0
            .retain(|e| e.name != entry.name || e.origin != entry.origin || e.path != entry.path);
        let cost = |e: &Entry| e.path.len() + e.name.len() + e.value.len() + 3;
        if self.0.len() < MAX_COOKIES
            && self.0.iter().map(cost).sum::<usize>() + cost(&entry) <= MAX_BYTES
        {
            self.0.push(entry);
        }
    }
}

#[derive(Clone, Default)]
pub(crate) struct Capture(Arc<Mutex<Issued>>);
tokio::task_local! { static PLAYBACK: Capture; }

impl Capture {
    pub(crate) fn current() -> Option<Self> {
        PLAYBACK.try_with(Clone::clone).ok()
    }
    pub(crate) fn accept(&self, issued: Issued) {
        if issued.0.is_empty() {
            return;
        }
        if let Ok(mut jar) = self.0.lock() {
            for entry in issued.0 {
                jar.replace(entry);
            }
        }
    }
}

struct Session {
    source: String,
    owner: Weak<SessionStore>,
    revision: u64,
    request: net::RequestScope,
    touched: Instant,
    cookies: Vec<Entry>,
}

#[derive(Default)]
struct Registry {
    sweeping: bool,
    epoch: u64,
    sessions: HashMap<String, Session>,
}
static REGISTRY: LazyLock<Mutex<Registry>> = LazyLock::new(Default::default);

pub(crate) fn clear() {
    if let Ok(mut registry) = REGISTRY.lock() {
        registry.epoch = registry.epoch.wrapping_add(1);
        registry.sessions.clear();
    }
}

fn live(e: &Entry) -> bool {
    !e.value.is_empty() && e.expires.is_none_or(|end| Instant::now() < end)
}

pub(crate) async fn playback(
    owner: &Arc<SessionStore>,
    call: impl std::future::Future<Output = Result<Value, String>>,
) -> Result<Value, String> {
    let source = source::active_source_id();
    let revision = owner.revision(&source);
    let request = net::request_scope();
    let epoch = REGISTRY.lock().ok().map(|r| r.epoch);
    let capture = Capture::default();
    let mut info = PLAYBACK.scope(capture.clone(), call).await?;
    let mut cookies = capture
        .0
        .lock()
        .map(|mut jar| std::mem::take(&mut jar.0))
        .unwrap_or_default();
    cookies.retain(live);
    if cookies.is_empty() {
        return Ok(info);
    }
    if owner.revision(&source) != revision
        || source != source::active_source_id()
        || net::request_scope() != request
    {
        return Err("SRC_CANCELLED".into());
    }
    let Some(obj) = info.as_object_mut() else {
        return Ok(info);
    };
    // A multi-origin result must not share a capability between issuers.
    let mut ids = HashMap::new();
    let mut bind = |v: &mut Value| {
        let Value::String(s) = v else { return };
        let Ok(url) = Url::parse(s.trim()) else {
            return;
        };
        let origin = url.origin();
        if !media_referer::strict_https_target_ok(&url)
            || !cookies.iter().any(|e| e.origin == origin)
        {
            return;
        }
        let id = ids
            .entry(origin)
            .or_insert_with(media_referer::generate_inline_token);
        if let Some(id) = id {
            *s = format!("{}{MARKER}{id}", s.trim());
        }
    };
    for k in ["video_url", "video_url_hevc"] {
        if let Some(v) = obj.get_mut(k) {
            bind(v);
        }
    }
    if let Some(streams) = obj.get_mut("streams") {
        for k in ["main", "hevc", "preview"] {
            if let Some(v) = streams.get_mut(k) {
                bind(v);
            }
        }
    }
    if let Some(qualities) = obj.get_mut("qualities").and_then(Value::as_array_mut) {
        for q in qualities {
            if let Some(v) = q.get_mut("url") {
                bind(v);
            }
        }
    }
    let Ok(mut registry) = REGISTRY.lock() else {
        return Ok(info);
    };
    if Some(registry.epoch) != epoch {
        return Err("SRC_CANCELLED".into());
    }
    cookies.sort_by_key(|e| std::cmp::Reverse(e.path.len()));
    for (origin, id) in ids {
        let Some(id) = id else { continue };
        let (granted, rest) = cookies.into_iter().partition(|e| e.origin == origin);
        cookies = rest;
        if registry.sessions.len() >= MAX_SESSIONS {
            if let Some(old) = registry
                .sessions
                .iter()
                .min_by_key(|(_, s)| s.touched)
                .map(|(k, _)| k.clone())
            {
                registry.sessions.remove(&old);
            }
        }
        registry.sessions.insert(
            id,
            Session {
                source: source.clone(),
                owner: Arc::downgrade(owner),
                revision,
                request,
                touched: Instant::now(),
                cookies: granted,
            },
        );
    }
    if !registry.sessions.is_empty() && !registry.sweeping {
        registry.sweeping = true;
        tokio::spawn(sweep());
    }
    Ok(info)
}

// One timer for the entire bounded registry, including abandoned/preloaded plays.
async fn sweep() {
    loop {
        tokio::time::sleep(Duration::from_secs(30)).await;
        let Ok(mut registry) = REGISTRY.lock() else {
            return;
        };
        registry.sessions.retain(|_, s| {
            s.cookies.retain(live);
            s.touched.elapsed() < IDLE && !s.cookies.is_empty()
        });
        if registry.sessions.is_empty() {
            registry.sweeping = false;
            return;
        }
    }
}

pub(crate) fn tag(url: &str) -> Option<&str> {
    let (_, id) = url.rsplit_once(MARKER)?;
    (id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())).then_some(id)
}

fn strip_tag(url: &mut String) {
    while tag(url).is_some() {
        url.truncate(url.len() - MARKER.len() - 32);
    }
}

// Only the local fetcher knows whether any intermediate redirect left the origin.
#[derive(Clone)]
pub(crate) struct CrossedOrigin;

pub(crate) fn response_url(raw: &str, resp: &reqwest::Response) -> String {
    let mut base = resp.url().to_string();
    strip_tag(&mut base);
    if let Some(id) = tag(raw) {
        if resp.extensions().get::<CrossedOrigin>().is_none() {
            base.push_str(MARKER);
            base.push_str(id);
        }
    }
    base
}

pub(crate) struct Playlist<'a> {
    origin: url::Origin,
    id: &'a str,
}
impl<'a> Playlist<'a> {
    pub(crate) fn new(raw: &'a str, base: Option<&Url>) -> Option<Self> {
        let id = tag(raw)?;
        let origin = Url::parse(raw).ok()?.origin();
        let base = base?;
        (base.origin() == origin && tag(base.as_str()) == Some(id)).then_some(Self { origin, id })
    }
    pub(crate) fn inherit(session: Option<&Self>, child: &mut String) {
        // Untrusted playlists cannot nominate another playback session.
        strip_tag(child);
        let Some(parent) = session else { return };
        if Url::parse(child).is_ok_and(|url| {
            url.origin() == parent.origin && media_referer::strict_https_target_ok(&url)
        }) {
            child.push_str(MARKER);
            child.push_str(parent.id);
        }
    }
}

pub(crate) fn header(id: &str, target: &Url) -> Option<HeaderValue> {
    if !media_referer::strict_https_target_ok(target) {
        return None;
    }
    let source = source::active_source_id();
    let request = net::request_scope();
    let mut registry = REGISTRY.lock().ok()?;
    let s = registry.sessions.get_mut(id)?;
    if s.source != source
        || s.request != request
        || s.touched.elapsed() >= IDLE
        || s.owner.upgrade()?.revision(&source) != s.revision
    {
        registry.sessions.remove(id);
        return None;
    }
    let origin = target.origin();
    let mut text = String::new();
    for e in &s.cookies {
        if e.origin != origin || !live(e) {
            continue;
        }
        let Some(rest) = target.path().strip_prefix(&e.path) else {
            continue;
        };
        if !rest.is_empty() && !rest.starts_with('/') && !e.path.ends_with('/') {
            continue;
        }
        if !text.is_empty() {
            text.push_str("; ");
        }
        text.push_str(&e.name);
        text.push('=');
        text.push_str(&e.value);
    }
    if text.is_empty() {
        return None;
    }
    let mut header = HeaderValue::from_str(&text).ok()?;
    header.set_sensitive(true);
    s.touched = Instant::now();
    Some(header)
}
