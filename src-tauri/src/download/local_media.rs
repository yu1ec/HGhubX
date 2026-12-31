//! 下载库本地点播：只打开索引登记的单集或成片，按上限分片读取，不把整文件读进内存。

use super::{custom_merge_dir, load_index, root};
use crate::media_range::{respond_body, MediaBody};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use tauri::http::{header, HeaderValue, Response};
use tauri::AppHandle;

const LOCAL_MEDIA_PREFIX: &str = "hg-local://download/";
/// 与直链 `/seg` 相同的单次读取上限，避免合并成片整文件进内存。
const LOCAL_RANGE_CHUNK_BYTES: u64 = 2 * 1024 * 1024;

enum LocalTarget {
    Episode { video_id: i64, ep: u32 },
    Merged { video_id: i64 },
}

pub(crate) fn is_local_download_url(url: &str) -> bool {
    parse_local_download_url(url).is_some()
}

fn parse_local_download_url(url: &str) -> Option<LocalTarget> {
    if url.contains(['?', '#', '\\']) || url.contains("..") {
        return None;
    }
    let rest = url.strip_prefix(LOCAL_MEDIA_PREFIX)?;
    let mut parts = rest.split('/');
    let kind = parts.next()?;
    let video_id = parts.next()?.parse::<i64>().ok()?;
    match kind {
        "ep" => {
            let ep = parts.next()?.parse::<u32>().ok()?;
            if parts.next().is_some() || ep == 0 {
                return None;
            }
            Some(LocalTarget::Episode { video_id, ep })
        }
        "merged" => {
            if parts.next().is_some() {
                return None;
            }
            Some(LocalTarget::Merged { video_id })
        }
        _ => None,
    }
}

fn path_is_within(path: &Path, root: &Path) -> bool {
    let Ok(path) = path.canonicalize() else { return false };
    let Ok(root) = root.canonicalize() else { return false };
    path.starts_with(root)
}

fn allowed_download_file(app: &AppHandle, path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    if path_is_within(path, &root(app).unwrap_or_default()) {
        return true;
    }
    custom_merge_dir(app).is_some_and(|dir| path_is_within(path, &dir))
}

/// 只解析下载索引里登记的本地成片或单集，拒绝任意路径。
pub(crate) fn resolve_local_download_file(app: &AppHandle, url: &str) -> Option<PathBuf> {
    let target = parse_local_download_url(url)?;
    let index = load_index(app).ok()?;
    let path = match target {
        LocalTarget::Episode { video_id, ep } => {
            let video = index.get(&video_id)?;
            PathBuf::from(&video.episodes.get(&ep)?.path)
        }
        LocalTarget::Merged { video_id } => {
            let video = index.get(&video_id)?;
            PathBuf::from(&video.merged.last()?.path)
        }
    };
    allowed_download_file(app, &path).then_some(path)
}

pub(crate) fn local_download_app() -> Option<AppHandle> {
    crate::source::browser_fetch::app_handle()
}

fn not_found() -> Response<MediaBody> {
    respond_body(404, "text/plain", MediaBody::Static(b"not found"), "no-store")
}

fn content_range_header(start: u64, end: u64, total: u64) -> Option<HeaderValue> {
    HeaderValue::from_str(&format!("bytes {start}-{end}/{total}")).ok()
}

fn unsatisfiable_range_header(total: u64) -> Option<HeaderValue> {
    HeaderValue::from_str(&format!("bytes */{total}")).ok()
}

fn parse_u64(raw: &str) -> Option<u64> {
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        None
    } else {
        raw.parse().ok()
    }
}

/// 解析 Range。`None` 表示未带 Range；`Err(())` 表示无法满足。
fn parse_local_range(range: Option<&str>, len: u64) -> Result<Option<(u64, u64)>, ()> {
    let Some(raw) = range.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    let Some(spec) = raw.strip_prefix("bytes=") else {
        return Ok(None);
    };
    if spec.contains(',') {
        return Ok(None);
    }
    let Some((first, last)) = spec.split_once('-') else {
        return Ok(None);
    };
    if first.is_empty() {
        let Some(suffix) = parse_u64(last) else {
            return Ok(None);
        };
        if suffix == 0 || len == 0 {
            return Err(());
        }
        let start = len.saturating_sub(suffix);
        return Ok(Some((start, len - 1)));
    }
    let Some(start) = parse_u64(first) else {
        return Ok(None);
    };
    if start >= len {
        return Err(());
    }
    let end = if last.is_empty() {
        len - 1
    } else {
        let Some(end) = parse_u64(last) else {
            return Ok(None);
        };
        if end < start {
            return Ok(None);
        }
        end.min(len - 1)
    };
    Ok(Some((start, end)))
}

fn read_window(path: &Path, start: u64, end: u64) -> Option<Vec<u8>> {
    let mut file = File::open(path).ok()?;
    file.seek(SeekFrom::Start(start)).ok()?;
    let len = (end - start + 1) as usize;
    let mut bytes = vec![0u8; len];
    file.read_exact(&mut bytes).ok()?;
    Some(bytes)
}

fn with_range_headers(mut resp: Response<MediaBody>, start: u64, end: u64, total: u64, partial: bool) -> Response<MediaBody> {
    resp.headers_mut().insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    if partial {
        if let Some(value) = content_range_header(start, end, total) {
            resp.headers_mut().insert(header::CONTENT_RANGE, value);
        }
    }
    resp
}

/// 按 Range 读取本地文件窗口；无 Range 或开放区间也只返回首段，不整文件进内存。
pub(crate) fn serve_local_download(url: &str, range: Option<&str>) -> Response<MediaBody> {
    let Some(app) = local_download_app() else {
        return not_found();
    };
    let Some(path) = resolve_local_download_file(&app, url) else {
        return not_found();
    };
    let Ok(meta) = std::fs::metadata(&path) else {
        return not_found();
    };
    let len = meta.len();
    if len == 0 {
        let mut resp = respond_body(200, "video/mp4", MediaBody::Owned(Vec::new()), "no-store");
        resp.headers_mut().insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
        return resp;
    }
    match parse_local_range(range, len) {
        Err(()) => {
            let mut resp = respond_body(416, "video/mp4", MediaBody::Static(b""), "no-store");
            resp.headers_mut().insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
            if let Some(value) = unsatisfiable_range_header(len) {
                resp.headers_mut().insert(header::CONTENT_RANGE, value);
            }
            resp
        }
        Ok(parsed) => {
            let had_range = parsed.is_some();
            let (start, mut end) = parsed.unwrap_or((0, len - 1));
            if end - start + 1 > LOCAL_RANGE_CHUNK_BYTES {
                end = start + LOCAL_RANGE_CHUNK_BYTES - 1;
            }
            let Some(bytes) = read_window(&path, start, end) else {
                return not_found();
            };
            let partial = had_range || start > 0 || end + 1 < len;
            let status = if partial { 206 } else { 200 };
            let resp = respond_body(status, "video/mp4", MediaBody::Owned(bytes), "no-store");
            with_range_headers(resp, start, end, len, partial)
        }
    }
}
