//! capability 由父模块签发并核对归属。libmpv 对直放与 FLV 只收到固定私有流名，
//! 对 HLS 只收到本地 127.0.0.1 临时 capability URL，永远看不到上游地址、查询串和凭据。
//! 回调不触碰播放器锁，不调用 mpv API。

use super::super::LeaseKind;
use super::ffi::{Api, Ptr};
use reqwest::{header, Client, Response, StatusCode, Url};
use std::ffi::{c_char, c_int, CStr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::runtime::Handle;
use tokio::sync::Notify;

pub(super) const NAME: &CStr = c"hgmpv://media";
// 2 MiB Range 窗口与 media_range::MAX_RANGE_CHUNK_BYTES 对齐，显著减少对 Emby/NAS/302 直链的请求频次。
const WINDOW: u64 = 2 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const CHUNK_TIMEOUT: Duration = Duration::from_secs(30);
const BODY_TIMEOUT: Duration = Duration::from_secs(6 * 3600);

#[repr(C)]
pub(super) struct StreamInfo {
    cookie: Ptr,
    read: unsafe extern "C" fn(Ptr, *mut c_char, u64) -> i64,
    seek: Option<unsafe extern "C" fn(Ptr, i64) -> i64>,
    size: unsafe extern "C" fn(Ptr) -> i64,
    close: unsafe extern "C" fn(Ptr),
    cancel: unsafe extern "C" fn(Ptr),
}

fn lower_hex(s: &str, len: usize) -> bool {
    s.len() == len
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// 逐字节核对本地 capability URL 与当前进程监听端点，返回对应的协议类型与规范化 URL。
pub(super) fn validate_loopback_url(
    session: &str,
    raw: &str,
    runtime: &Handle,
) -> Result<(LeaseKind, Url), ()> {
    if !lower_hex(session, 32) || raw.len() > 160 {
        return Err(());
    }
    let url = Url::parse(raw).map_err(|_| ())?;
    let port = url.port().filter(|p| *p != 0).ok_or(())?;
    let path = url.path();
    let (cap, kind) = if let Some(c) = path.strip_prefix('/').and_then(|s| s.strip_suffix("/seg")) {
        (c, LeaseKind::Direct)
    } else if let Some(c) = path.strip_prefix('/').and_then(|s| s.strip_suffix("/hls")) {
        (c, LeaseKind::Hls)
    } else if let Some(c) = path.strip_prefix('/').and_then(|s| s.strip_suffix("/flv")) {
        (c, LeaseKind::Flv)
    } else {
        return Err(());
    };
    let origin = format!("http://127.0.0.1:{port}/{cap}");
    if !lower_hex(cap, 64)
        || raw != format!("{origin}{}?native={session}", kind.path())
        || runtime
            .block_on(crate::ios_media_http::origin())
            .map_err(|_| ())?
            != origin
    {
        return Err(());
    }
    Ok((kind, url))
}

/// 放行常见封装魔数（MP4/MOV/MKV/WebM/FLV/TS/OGG/RIFF/ASF/ADTS/MP3）或显式音视频 MIME，
/// 仍严格拒绝 HTML/XML/JSON/SVG/M3U8 等非媒体错误页进入解码器。
fn safe_media_header(data: &[u8], content_type: Option<&str>) -> bool {
    if data.is_empty() {
        return false;
    }
    let trimmed = data
        .iter()
        .position(|b| !b.is_ascii_whitespace())
        .map_or(data, |idx| &data[idx..]);
    let head_lower: Vec<u8> = trimmed
        .iter()
        .take(16)
        .map(|b| b.to_ascii_lowercase())
        .collect();
    if head_lower.starts_with(b"<html")
        || head_lower.starts_with(b"<!doctype")
        || head_lower.starts_with(b"<?xml")
        || head_lower.starts_with(b"<svg")
        || head_lower.starts_with(b"#extm3u")
        || head_lower.starts_with(b"\xef\xbb\xbf#extm3u")
        || head_lower.starts_with(b"{\"")
    {
        return false;
    }
    // MP4 / MOV / M4V / 3GP
    if matches!(
        data.get(4..8),
        Some(b"ftyp" | b"moov" | b"mdat" | b"wide" | b"free" | b"skip")
    ) {
        return true;
    }
    // Matroska (MKV) / WebM (EBML header)
    if data.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        return true;
    }
    // FLV
    if data.starts_with(b"FLV") {
        return true;
    }
    // MPEG-TS (188-byte or 192-byte BDAV packet sync 0x47)
    if data.first() == Some(&0x47)
        && (data.len() < 189
            || data.get(188) == Some(&0x47)
            || data.get(192) == Some(&0x47))
    {
        return true;
    }
    // Ogg / RIFF (AVI/WAV) / ASF / ID3
    if data.starts_with(b"OggS")
        || data.starts_with(b"RIFF")
        || data.starts_with(&[0x30, 0x26, 0xB2, 0x75])
        || data.starts_with(b"ID3")
    {
        return true;
    }
    // Fall back to trusted local loopback Content-Type when non-text media MIME is declared.
    if let Some(ct) = content_type {
        let mime = ct.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
        if (mime.starts_with("video/") || mime.starts_with("audio/"))
            && !mime.contains("mpegurl")
        {
            return true;
        }
    }
    false
}

enum Mode {
    Unopened,
    Seekable {
        pos: u64,
        total: u64,
        start: u64,
        bytes: Vec<u8>,
    },
    Streaming {
        total: Option<u64>,
        buf: Vec<u8>,
        offset: usize,
        resp: Option<Response>,
    },
}

pub(super) struct Source {
    client: Client,
    url: Url,
    kind: LeaseKind,
    runtime: Handle,
    mode: Mutex<Mode>,
    opened: AtomicBool,
    stopped: AtomicBool,
    wake: Notify,
    failed: AtomicBool,
}

impl Source {
    pub(super) fn new(kind: LeaseKind, url: Url, runtime: Handle) -> Result<Arc<Self>, ()> {
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .no_gzip()
            .no_brotli()
            .no_deflate()
            .no_zstd()
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(BODY_TIMEOUT)
            .build()
            .map_err(|_| ())?;
        Ok(Arc::new(Self {
            client,
            url,
            kind,
            runtime,
            mode: Mutex::new(Mode::Unopened),
            opened: AtomicBool::new(false),
            stopped: AtomicBool::new(false),
            wake: Notify::new(),
            failed: AtomicBool::new(false),
        }))
    }

    // SAFETY: 调用方持有该 Arc 到 mpv_terminate_destroy 返回。每个 core 仅注册一次。
    pub(super) unsafe fn register(self: &Arc<Self>, api: &Api, core: Ptr) -> Result<(), ()> {
        let data = Arc::as_ptr(self).cast_mut().cast();
        let result = unsafe { (api.register)(core, c"hgmpv".as_ptr(), data, open) };
        (result >= 0).then_some(()).ok_or(())
    }

    pub(super) fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
        self.wake.notify_one();
    }

    pub(super) fn failed(&self) -> bool {
        self.failed.load(Ordering::Acquire)
    }

    async fn open_initial(&self) -> Result<Mode, ()> {
        let mut req = self
            .client
            .get(self.url.clone())
            .header(header::ACCEPT_ENCODING, "identity");
        if self.kind == LeaseKind::Direct {
            req = req.header(header::RANGE, format!("bytes=0-{}", WINDOW - 1));
        }
        let mut res = tokio::time::timeout(CHUNK_TIMEOUT, req.send())
            .await
            .map_err(|_| ())?
            .map_err(|_| ())?;
        let ctype = res
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);

        match res.status() {
            StatusCode::PARTIAL_CONTENT if self.kind == LeaseKind::Direct => {
                let (total, data) = Self::read_range_body(&mut res, 0, WINDOW - 1, 0).await?;
                if !safe_media_header(&data, ctype.as_deref()) {
                    return Err(());
                }
                Ok(Mode::Seekable {
                    pos: 0,
                    total,
                    start: 0,
                    bytes: data,
                })
            }
            StatusCode::OK => {
                let total = res
                    .headers()
                    .get(header::CONTENT_LENGTH)
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.parse::<u64>().ok())
                    .filter(|&len| len <= i64::MAX as u64);
                let first = tokio::time::timeout(CHUNK_TIMEOUT, res.chunk())
                    .await
                    .map_err(|_| ())?
                    .map_err(|_| ())?
                    .ok_or(())?;
                if !safe_media_header(&first, ctype.as_deref()) {
                    return Err(());
                }
                Ok(Mode::Streaming {
                    total,
                    buf: first.to_vec(),
                    offset: 0,
                    resp: Some(res),
                })
            }
            _ => Err(()),
        }
    }

    async fn read_range_body(
        res: &mut Response,
        start: u64,
        last: u64,
        known: u64,
    ) -> Result<(u64, Vec<u8>), ()> {
        let range = res
            .headers()
            .get(header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("bytes "))
            .ok_or(())?;
        let (bounds, total) = range.split_once('/').ok_or(())?;
        let (first, end) = bounds.split_once('-').ok_or(())?;
        let total = total.parse::<u64>().map_err(|_| ())?;
        let end = end.parse::<u64>().map_err(|_| ())?;
        if first.parse::<u64>() != Ok(start)
            || !(start..=last).contains(&end)
            || end >= total
            || total > i64::MAX as u64
            || (known != 0 && total != known)
        {
            return Err(());
        }
        let len = (end - start + 1) as usize;
        let mut data = Vec::with_capacity(len);
        while let Some(chunk) = tokio::time::timeout(CHUNK_TIMEOUT, res.chunk())
            .await
            .map_err(|_| ())?
            .map_err(|_| ())?
        {
            if chunk.len() > len - data.len() {
                return Err(());
            }
            data.extend_from_slice(&chunk);
        }
        if data.len() != len {
            return Err(());
        }
        Ok((total, data))
    }

    async fn fetch_window(&self, start: u64, known: u64) -> Result<(u64, Vec<u8>), ()> {
        let last = start.saturating_add(WINDOW - 1);
        let mut res = tokio::time::timeout(
            CHUNK_TIMEOUT,
            self.client
                .get(self.url.clone())
                .header(header::RANGE, format!("bytes={start}-{last}"))
                .header(header::ACCEPT_ENCODING, "identity")
                .send(),
        )
        .await
        .map_err(|_| ())?
        .map_err(|_| ())?;
        if res.status() != StatusCode::PARTIAL_CONTENT {
            return Err(());
        }
        Self::read_range_body(&mut res, start, last, known).await
    }

    fn run_cancellable<T, F: std::future::Future<Output = Result<T, ()>>>(&self, fut: F) -> Result<T, ()> {
        let res = self.runtime.block_on(async {
            if self.stopped.load(Ordering::Acquire) {
                return Err(());
            }
            tokio::select! {
                _ = self.wake.notified() => Err(()),
                result = fut => result,
            }
        });
        if res.is_err() && !self.stopped.load(Ordering::Acquire) {
            self.failed.store(true, Ordering::Release);
        }
        res
    }
}

// SAFETY: user_data 和 cookie 都借用同一个 Arc 分配，不移交所有权。只有一个
// 流可打开；取消回调可能并发执行，因此只通过原子量和 Notify 操作，不借用游标。
unsafe extern "C" fn open(data: Ptr, name: *mut c_char, info: *mut StreamInfo) -> c_int {
    const LOADING_FAILED: c_int = -13;
    let src = unsafe { &*data.cast::<Source>() };
    if unsafe { CStr::from_ptr(name) } != NAME || src.opened.swap(true, Ordering::AcqRel) {
        return LOADING_FAILED;
    }
    let Ok(mut guard) = src.mode.lock() else {
        return LOADING_FAILED;
    };
    let Ok(initial) = src.run_cancellable(src.open_initial()) else {
        return LOADING_FAILED;
    };
    let is_seekable = matches!(&initial, Mode::Seekable { .. });
    *guard = initial;
    unsafe {
        info.write(StreamInfo {
            cookie: data,
            read,
            seek: is_seekable.then_some(seek),
            size,
            close,
            cancel,
        })
    };
    0
}

unsafe extern "C" fn read(data: Ptr, out: *mut c_char, count: u64) -> i64 {
    let src = unsafe { &*data.cast::<Source>() };
    let Ok(mut guard) = src.mode.lock() else {
        return -1;
    };
    if src.stopped.load(Ordering::Acquire) || src.failed() {
        return -1;
    }
    if count == 0 {
        return 0;
    }
    match &mut *guard {
        Mode::Unopened => -1,
        Mode::Seekable {
            pos,
            total,
            start,
            bytes,
        } => {
            if *pos >= *total {
                return 0;
            }
            if *pos < *start || *pos - *start >= bytes.len() as u64 {
                let Ok((next_total, next_bytes)) =
                    src.run_cancellable(src.fetch_window(*pos, *total))
                else {
                    return -1;
                };
                *start = *pos;
                *total = next_total;
                *bytes = next_bytes;
            }
            let index = (*pos - *start) as usize;
            let n = count.min((bytes.len() - index) as u64) as usize;
            // SAFETY: libmpv 提供可写 count 字节；源窗口独占且 n 不超过剩余长度。
            unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr().add(index), out.cast(), n) };
            *pos += n as u64;
            n as i64
        }
        Mode::Streaming {
            buf,
            offset,
            resp,
            ..
        } => {
            while *offset >= buf.len() {
                let Some(upstream) = resp.as_mut() else {
                    return 0;
                };
                let next = src.run_cancellable(async {
                    tokio::time::timeout(CHUNK_TIMEOUT, upstream.chunk())
                        .await
                        .map_err(|_| ())?
                        .map_err(|_| ())
                });
                match next {
                    Ok(Some(chunk)) => {
                        if !chunk.is_empty() {
                            buf.clear();
                            buf.extend_from_slice(&chunk);
                            *offset = 0;
                        }
                    }
                    Ok(None) => {
                        *resp = None;
                        return 0;
                    }
                    Err(()) => {
                        *resp = None;
                        return -1;
                    }
                }
            }
            let n = count.min((buf.len() - *offset) as u64) as usize;
            // SAFETY: libmpv 提供可写 count 字节；缓冲独占且 n 不超过剩余长度。
            unsafe { std::ptr::copy_nonoverlapping(buf.as_ptr().add(*offset), out.cast(), n) };
            *offset += n;
            n as i64
        }
    }
}

unsafe extern "C" fn seek(data: Ptr, offset: i64) -> i64 {
    let src = unsafe { &*data.cast::<Source>() };
    let Ok(mut guard) = src.mode.lock() else {
        return -20;
    };
    match &mut *guard {
        Mode::Seekable { pos, total, .. } => {
            if offset < 0 || offset as u64 > *total {
                return -20;
            }
            *pos = offset as u64;
            offset
        }
        _ => -18, // MPV_ERROR_UNSUPPORTED: live / unseekable stream
    }
}

unsafe extern "C" fn size(data: Ptr) -> i64 {
    let src = unsafe { &*data.cast::<Source>() };
    let Ok(guard) = src.mode.lock() else {
        return -18;
    };
    match &*guard {
        Mode::Seekable { total, .. } => *total as i64,
        Mode::Streaming { total: Some(t), .. } => *t as i64,
        _ => -18, // MPV_ERROR_UNSUPPORTED: unknown live stream size
    }
}

unsafe extern "C" fn close(_: Ptr) {
    // cookie 的所有者是会话，销毁顺序见 Player::drop。
}

unsafe extern "C" fn cancel(data: Ptr) {
    unsafe { &*data.cast::<Source>() }.stop();
}
