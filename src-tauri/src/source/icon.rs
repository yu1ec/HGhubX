//! Disk-cached website favicon discovery for installed video sources.
//!
//! Fetches only from each installed source's declared `origins` using the same
//! DNS-pinned, proxy-aware, strict-security HTTP transport as media requests,
//! without sending site cookies or credentials. Validated images are persisted
//! as data URIs under `<app_data_dir>/sources/icons/` so source pickers render
//! icons offline without repeating upstream requests.

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use once_cell::sync::Lazy;
use ring::digest::{digest, SHA256};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{OnceCell, Semaphore};
use url::Url;

const MAX_ICON_BYTES: usize = 128 * 1024;
const MIN_ICON_BYTES: usize = 24;
const MAX_HEAD_BYTES: usize = 48 * 1024;
const MAX_BATCH_IDS: usize = 256;
const ICON_TTL_SECS: u64 = 14 * 24 * 60 * 60;
const MISS_TTL_SECS: u64 = 24 * 60 * 60;
const FETCH_TIMEOUT: Duration = Duration::from_secs(4);
const ICON_ACCEPT: &str = "image/avif,image/webp,image/png,image/svg+xml,image/x-icon,image/*;q=0.8";
const HTML_ACCEPT: &str = "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiskIconEntry {
    status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    data_uri: Option<String>,
    fetched_at_unix: u64,
}

#[derive(Clone, Debug)]
struct MemIconEntry {
    data_uri: Option<String>,
    fetched_at_unix: u64,
}

impl MemIconEntry {
    fn is_fresh(&self, now: u64) -> bool {
        let ttl = if self.data_uri.is_some() { ICON_TTL_SECS } else { MISS_TTL_SECS };
        now.saturating_sub(self.fetched_at_unix) < ttl
    }
}

static ICON_DIR: Lazy<RwLock<Option<PathBuf>>> = Lazy::new(|| RwLock::new(None));
static MEM_CACHE: Lazy<RwLock<HashMap<String, MemIconEntry>>> = Lazy::new(|| RwLock::new(HashMap::new()));
static IN_FLIGHT: Lazy<Mutex<HashMap<String, Weak<OnceCell<Option<String>>>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static FETCH_GATE: Lazy<Semaphore> = Lazy::new(|| Semaphore::new(4));

fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn origin_hash_hex(origin: &str) -> String {
    let d = digest(&SHA256, origin.as_bytes());
    let mut out = String::with_capacity(64);
    use std::fmt::Write as _;
    for b in d.as_ref() {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub(crate) fn bind(app_data_dir: &Path) {
    let dir = app_data_dir.join("sources").join("icons");
    if let Ok(mut guard) = ICON_DIR.write() {
        *guard = Some(dir);
    }
    if let Ok(mut cache) = MEM_CACHE.write() {
        cache.clear();
    }
}

pub(crate) fn clear_all() {
    if let Ok(mut cache) = MEM_CACHE.write() {
        cache.clear();
    }
    let dir = ICON_DIR.read().ok().and_then(|g| g.clone());
    if let Some(dir) = dir {
        if let Ok(entries) = fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_file() {
                    let _ = fs::remove_file(path);
                }
            }
        }
    }
}

fn disk_path_for(origin: &str) -> Option<PathBuf> {
    let dir = ICON_DIR.read().ok()?.clone()?;
    Some(dir.join(format!("{}.json", origin_hash_hex(origin))))
}

fn read_disk_entry(dir: &Path, origin: &str, now: u64) -> Option<MemIconEntry> {
    let path = dir.join(format!("{}.json", origin_hash_hex(origin)));
    let bytes = fs::read(path).ok()?;
    let disk: DiskIconEntry = serde_json::from_slice(&bytes).ok()?;
    let data_uri = if disk.status == "ok" {
        disk.data_uri.filter(|u| u.starts_with("data:image/"))
    } else {
        None
    };
    let entry = MemIconEntry {
        data_uri,
        fetched_at_unix: disk.fetched_at_unix,
    };
    entry.is_fresh(now).then_some(entry)
}

fn read_mem_entry(origin: &str, now: u64) -> Option<MemIconEntry> {
    let guard = MEM_CACHE.read().ok()?;
    let entry = guard.get(origin)?;
    entry.is_fresh(now).then(|| entry.clone())
}

fn write_disk_entry(path: &Path, data_uri: Option<String>, now: u64) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let disk = DiskIconEntry {
        status: if data_uri.is_some() { "ok" } else { "miss" }.to_string(),
        data_uri,
        fetched_at_unix: now,
    };
    let Ok(bytes) = serde_json::to_vec(&disk) else {
        return;
    };
    let tmp = path.with_extension("json.tmp");
    if fs::write(&tmp, &bytes).is_ok() {
        if fs::rename(&tmp, path).is_err() {
            let _ = fs::remove_file(&tmp);
        }
    }
}

fn store_mem_and_schedule_disk(origin: &str, data_uri: Option<String>, now: u64) {
    let entry = MemIconEntry {
        data_uri: data_uri.clone(),
        fetched_at_unix: now,
    };
    if let Ok(mut guard) = MEM_CACHE.write() {
        guard.insert(origin.to_string(), entry);
    }
    if let Some(path) = disk_path_for(origin) {
        let _ = tokio::task::spawn_blocking(move || write_disk_entry(&path, data_uri, now));
    }
}

fn primary_origin(origins: &[String]) -> Option<String> {
    let strict = crate::network_policy::strict_security();
    let mut http_fallback: Option<String> = None;
    for raw in origins {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.contains('*') {
            continue;
        }
        let Ok(url) = Url::parse(trimmed) else {
            continue;
        };
        let Some(host) = url.host_str() else {
            continue;
        };
        let lower_host = host.to_ascii_lowercase();
        if lower_host.ends_with(".invalid") || lower_host == "localhost" {
            continue;
        }
        let normalized = match url.port() {
            Some(port) => format!("{}://{}:{}", url.scheme().to_ascii_lowercase(), lower_host, port),
            None => format!("{}://{}", url.scheme().to_ascii_lowercase(), lower_host),
        };
        if url.scheme().eq_ignore_ascii_case("https") {
            if crate::network_policy::parse_target(&normalized).is_ok() {
                return Some(normalized);
            }
        } else if !strict && url.scheme().eq_ignore_ascii_case("http") && http_fallback.is_none() {
            if crate::network_policy::parse_target(&normalized).is_ok() {
                http_fallback = Some(normalized);
            }
        }
    }
    http_fallback
}

fn contains_ascii_icase(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() || haystack.len() < needle.len() {
        return false;
    }
    haystack
        .windows(needle.len())
        .any(|w| w.eq_ignore_ascii_case(needle))
}

fn detect_icon_mime(buf: &[u8]) -> Option<&'static str> {
    if buf.len() < MIN_ICON_BYTES || buf.len() > MAX_ICON_BYTES {
        return None;
    }
    if let Some(mime) = crate::media_unwrap::image_kind(buf) {
        return Some(mime);
    }
    // ICO (00 00 01 00) or CUR (00 00 02 00) with at least 1 directory entry.
    if buf.len() >= 22
        && buf[0] == 0
        && buf[1] == 0
        && (buf[2] == 1 || buf[2] == 2)
        && buf[3] == 0
        && (buf[4] != 0 || buf[5] != 0)
    {
        return Some("image/x-icon");
    }
    // BMP
    if buf.len() >= 26 && buf.starts_with(b"BM") {
        return Some("image/bmp");
    }
    // Safe static SVG (rendered strictly inside <img src="data:...">).
    let trimmed = buf
        .iter()
        .position(|b| !b.is_ascii_whitespace())
        .map(|i| &buf[i..])
        .unwrap_or(&[]);
    let head = &trimmed[..trimmed.len().min(512)];
    if (head.starts_with(b"<svg") || (head.starts_with(b"<?xml") && contains_ascii_icase(head, b"<svg")))
        && std::str::from_utf8(buf).is_ok()
        && !contains_ascii_icase(buf, b"<script")
        && !contains_ascii_icase(buf, b"<foreignobject")
        && !contains_ascii_icase(buf, b"javascript:")
        && !contains_ascii_icase(buf, b"onload=")
        && !contains_ascii_icase(buf, b"onerror=")
        && !contains_ascii_icase(buf, b"onclick=")
    {
        return Some("image/svg+xml");
    }
    None
}

async fn read_bounded(mut resp: reqwest::Response, max_bytes: usize, reject_overflow: bool) -> Option<Vec<u8>> {
    if reject_overflow {
        if let Some(len) = resp.content_length() {
            if len as usize > max_bytes {
                return None;
            }
        }
    }
    let mut out = Vec::with_capacity(max_bytes.min(16 * 1024));
    while let Ok(Some(chunk)) = resp.chunk().await {
        if out.len().saturating_add(chunk.len()) > max_bytes {
            if reject_overflow {
                return None;
            }
            let take = max_bytes.saturating_sub(out.len());
            out.extend_from_slice(&chunk[..take]);
            break;
        }
        out.extend_from_slice(&chunk);
    }
    Some(out)
}

async fn fetch_image_data_uri(url: &str, referer: &str) -> Option<String> {
    let headers = crate::media_referer::ResolvedMediaHeaders::from_referer(Some(referer));
    let resp = crate::media_fetch::get_with_dns_headers(
        url,
        FETCH_TIMEOUT,
        Some(ICON_ACCEPT),
        &headers,
        false,
        None,
        None,
    )
    .await
    .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let bytes = read_bounded(resp, MAX_ICON_BYTES, true).await?;
    let mime = detect_icon_mime(&bytes)?;
    Some(format!("data:{mime};base64,{}", B64.encode(&bytes)))
}

fn extract_attr(tag: &str, attr_name: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let needle = attr_name.as_bytes();
    let mut i = 0;
    while i + needle.len() < bytes.len() {
        if bytes[i..].starts_with(needle) {
            let boundary_before = i == 0 || bytes[i - 1].is_ascii_whitespace() || bytes[i - 1] == b'<';
            let mut j = i + needle.len();
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if boundary_before && j < bytes.len() && bytes[j] == b'=' {
                j += 1;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j >= bytes.len() {
                    return None;
                }
                let raw = tag.as_bytes();
                if raw[j] == b'"' || raw[j] == b'\'' {
                    let quote = raw[j];
                    let start = j + 1;
                    let end = raw[start..].iter().position(|&b| b == quote)? + start;
                    return Some(tag[start..end].trim().to_string());
                }
                let start = j;
                let end = raw[start..]
                    .iter()
                    .position(|&b| b.is_ascii_whitespace() || b == b'>' || b == b'/')
                    .map(|p| start + p)
                    .unwrap_or(raw.len());
                return Some(tag[start..end].trim().to_string());
            }
        }
        i += 1;
    }
    None
}

fn extract_html_icon_candidates(html: &str, base_url: &Url) -> Vec<String> {
    let lower = html.to_ascii_lowercase();
    let head_slice = match lower.find("</head>") {
        Some(end) => &html[..end],
        None => html,
    };
    let head_lower = head_slice.to_ascii_lowercase();
    let mut scored: Vec<(u8, String)> = Vec::new();
    let mut cursor = 0;
    while let Some(rel_pos) = head_lower[cursor..].find("<link") {
        let start = cursor + rel_pos;
        let Some(end_rel) = head_slice[start..].find('>') else {
            break;
        };
        let end = start + end_rel + 1;
        cursor = end;
        let tag = &head_slice[start..end];
        let Some(rel_val) = extract_attr(tag, "rel") else {
            continue;
        };
        let rel_lower = rel_val.to_ascii_lowercase();
        let is_apple = rel_lower.contains("apple-touch-icon");
        let is_icon = is_apple
            || rel_lower
                .split_whitespace()
                .any(|tok| tok == "icon");
        if !is_icon {
            continue;
        }
        let Some(href) = extract_attr(tag, "href") else {
            continue;
        };
        let href = href.replace("&amp;", "&");
        if href.is_empty() || href.starts_with("data:") || href.starts_with("javascript:") {
            continue;
        }
        let Ok(resolved) = base_url.join(&href) else {
            continue;
        };
        if crate::network_policy::parse_target(resolved.as_str()).is_err() {
            continue;
        }
        let href_lower = resolved.path().to_ascii_lowercase();
        let score = if is_apple {
            0
        } else if href_lower.ends_with(".png") || href_lower.ends_with(".webp") {
            1
        } else if href_lower.ends_with(".svg") {
            2
        } else {
            3
        };
        let url_str = resolved.to_string();
        if !scored.iter().any(|(_, existing)| existing == &url_str) {
            scored.push((score, url_str));
        }
    }
    scored.sort_by_key(|(s, _)| *s);
    scored.into_iter().map(|(_, u)| u).take(3).collect()
}

async fn fetch_origin_icon(origin: &str) -> Option<String> {
    let referer = format!("{origin}/");
    let apple_url = format!("{origin}/apple-touch-icon.png");
    let ico_url = format!("{origin}/favicon.ico");
    let (apple_res, ico_res) = tokio::join!(
        fetch_image_data_uri(&apple_url, &referer),
        fetch_image_data_uri(&ico_url, &referer),
    );
    if apple_res.is_some() {
        return apple_res;
    }
    if ico_res.is_some() {
        return ico_res;
    }

    // Fallback: inspect bounded <head> for <link rel="icon" ...>
    let headers = crate::media_referer::ResolvedMediaHeaders::from_referer(Some(&referer));
    if let Ok(resp) = crate::media_fetch::get_with_dns_headers(
        &referer,
        FETCH_TIMEOUT,
        Some(HTML_ACCEPT),
        &headers,
        false,
        None,
        None,
    )
    .await
    {
        if resp.status().is_success() {
            let final_url = resp.url().clone();
            if let Some(bytes) = read_bounded(resp, MAX_HEAD_BYTES, false).await {
                let html = String::from_utf8_lossy(&bytes);
                let candidates = extract_html_icon_candidates(&html, &final_url);
                for candidate in candidates.into_iter().take(2) {
                    if candidate == apple_url || candidate == ico_url {
                        continue;
                    }
                    if let Some(uri) = fetch_image_data_uri(&candidate, final_url.as_str()).await {
                        return Some(uri);
                    }
                }
            }
        }
    }

    let png_url = format!("{origin}/favicon.png");
    fetch_image_data_uri(&png_url, &referer).await
}

async fn resolve_origin_icon(origin: String, force: bool) -> Option<String> {
    let now = now_unix();
    if !force {
        if let Some(hit) = read_mem_entry(&origin, now) {
            return hit.data_uri;
        }
        if let Some(dir) = ICON_DIR.read().ok().and_then(|g| g.clone()) {
            let origin_disk = origin.clone();
            let disk_hit = tokio::task::spawn_blocking(move || read_disk_entry(&dir, &origin_disk, now))
                .await
                .ok()
                .flatten();
            if let Some(entry) = disk_hit {
                let uri = entry.data_uri.clone();
                if let Ok(mut guard) = MEM_CACHE.write() {
                    guard.insert(origin, entry);
                }
                return uri;
            }
        }
    }
    let cell = {
        let mut flights = IN_FLIGHT.lock().unwrap_or_else(|e| e.into_inner());
        flights.retain(|_, w| w.strong_count() > 0);
        if let Some(existing) = flights.get(&origin).and_then(Weak::upgrade) {
            existing
        } else {
            let created = Arc::new(OnceCell::new());
            flights.insert(origin.clone(), Arc::downgrade(&created));
            created
        }
    };
    let origin_for_task = origin.clone();
    let result = cell
        .get_or_init(|| async move {
            let _permit = FETCH_GATE.acquire().await.ok()?;
            let fetched = fetch_origin_icon(&origin_for_task).await;
            store_mem_and_schedule_disk(&origin_for_task, fetched.clone(), now_unix());
            fetched
        })
        .await
        .clone();
    if let Ok(mut flights) = IN_FLIGHT.lock() {
        if flights
            .get(&origin)
            .and_then(Weak::upgrade)
            .is_some_and(|c| Arc::ptr_eq(&c, &cell))
        {
            flights.remove(&origin);
        }
    }
    result
}

/// Fast local-only lookup of cached source icons (zero network I/O).
#[tauri::command]
pub async fn source_icons_cached(source_ids: Vec<String>) -> HashMap<String, String> {
    let store = super::store_arc();
    let capped: Vec<String> = source_ids.into_iter().take(MAX_BATCH_IDS).collect();
    if capped.is_empty() {
        return HashMap::new();
    }
    let pairs: Vec<(String, String)> = store
        .origins_for_batch(&capped)
        .into_iter()
        .filter_map(|(id, origins)| Some((id, primary_origin(&origins)?)))
        .collect();
    if pairs.is_empty() {
        return HashMap::new();
    }

    let now = now_unix();
    let mut out = HashMap::new();
    let mut miss_by_origin: HashMap<String, Vec<String>> = HashMap::new();
    if let Ok(guard) = MEM_CACHE.read() {
        for (id, origin) in pairs {
            if let Some(entry) = guard.get(&origin) {
                if entry.is_fresh(now) {
                    if let Some(uri) = &entry.data_uri {
                        out.insert(id, uri.clone());
                    }
                    continue;
                }
            }
            miss_by_origin.entry(origin).or_default().push(id);
        }
    } else {
        for (id, origin) in pairs {
            miss_by_origin.entry(origin).or_default().push(id);
        }
    }
    if miss_by_origin.is_empty() {
        return out;
    }
    let Some(dir) = ICON_DIR.read().ok().and_then(|g| g.clone()) else {
        return out;
    };

    let disk_hits = tokio::task::spawn_blocking(move || {
        let origins: Vec<String> = miss_by_origin.keys().cloned().collect();
        let loaded: Vec<(String, Option<MemIconEntry>)> = if origins.len() < 8 {
            origins
                .into_iter()
                .map(|origin| {
                    let entry = read_disk_entry(&dir, &origin, now);
                    (origin, entry)
                })
                .collect()
        } else {
            let workers = std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(4)
                .clamp(2, 4)
                .min(origins.len());
            let chunk_size = origins.len().div_ceil(workers);
            std::thread::scope(|scope| {
                let mut handles = Vec::with_capacity(workers);
                for chunk in origins.chunks(chunk_size) {
                    let dir_ref = &dir;
                    handles.push(scope.spawn(move || {
                        chunk
                            .iter()
                            .map(|origin| (origin.clone(), read_disk_entry(dir_ref, origin, now)))
                            .collect::<Vec<_>>()
                    }));
                }
                let mut merged = Vec::with_capacity(origins.len());
                for handle in handles {
                    if let Ok(part) = handle.join() {
                        merged.extend(part);
                    }
                }
                merged
            })
        };

        let mut fresh_entries = Vec::new();
        let mut resolved = Vec::new();
        for (origin, entry_opt) in loaded {
            if let Some(entry) = entry_opt {
                if let Some(uri) = &entry.data_uri {
                    if let Some(ids) = miss_by_origin.get(&origin) {
                        for id in ids {
                            resolved.push((id.clone(), uri.clone()));
                        }
                    }
                }
                fresh_entries.push((origin, entry));
            }
        }
        if !fresh_entries.is_empty() {
            if let Ok(mut guard) = MEM_CACHE.write() {
                for (origin, entry) in fresh_entries {
                    guard.insert(origin, entry);
                }
            }
        }
        resolved
    })
    .await
    .unwrap_or_default();

    for (id, uri) in disk_hits {
        out.insert(id, uri);
    }
    out
}

/// Fetch or return disk-cached website favicon for an installed video source.
#[tauri::command]
pub async fn source_icon_get(source_id: String, force: Option<bool>) -> Option<String> {
    let origins = super::store_arc().origins_for(&source_id)?;
    let origin = primary_origin(&origins)?;
    resolve_origin_icon(origin, force.unwrap_or(false)).await
}
