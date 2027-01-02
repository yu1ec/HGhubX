//! 下载限流：识别 429/503 与 Retry-After，按媒体主机闸门，播放取流时让路，AIMD 调节并发。
//! 不改代理路由；下载 GET 仍由调用方走现有 `client_for_dns`。

use once_cell::sync::Lazy;
use std::collections::HashMap;
use std::convert::TryFrom;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::ipc::Channel;

use super::DownloadProgress;

const HOST_LIMIT_MAX: u32 = 4;
const HOST_LIMIT_MIN: u32 = 1;
const PLAYER_GRACE: Duration = Duration::from_secs(2);
const SUCCESS_STEP: u32 = 4;
const MEDIA_ATTEMPTS: u32 = 4;
const PLUGIN_ATTEMPTS: u32 = 4;
const WAIT_SLICE: Duration = Duration::from_millis(200);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum WaitReason {
    RateLimit,
    Playback,
}

impl WaitReason {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::RateLimit => "rateLimit",
            Self::Playback => "playback",
        }
    }
}

#[derive(Clone, Copy)]
pub(crate) struct DownloadHttpCtx<'a> {
    pub video_id: i64,
    pub ep: u32,
    pub done: u32,
    pub total: u32,
    pub percent: Option<f64>,
    pub progress: &'a Channel<DownloadProgress>,
}

struct HostState {
    limit: u32,
    in_flight: u32,
    player_in_flight: u32,
    last_player: Option<Instant>,
    cooldown_until: Option<Instant>,
    success_streak: u32,
}

impl Default for HostState {
    fn default() -> Self {
        Self {
            limit: HOST_LIMIT_MAX,
            in_flight: 0,
            player_in_flight: 0,
            last_player: None,
            cooldown_until: None,
            success_streak: 0,
        }
    }
}

static HOSTS: Lazy<Mutex<HashMap<String, HostState>>> = Lazy::new(|| Mutex::new(HashMap::new()));
static WAITS: Lazy<Mutex<HashMap<i64, WaitReason>>> = Lazy::new(|| Mutex::new(HashMap::new()));
static RESOLVE_GATE: Lazy<tokio::sync::Mutex<()>> = Lazy::new(|| tokio::sync::Mutex::new(()));

fn lock_hosts() -> std::sync::MutexGuard<'static, HashMap<String, HostState>> {
    HOSTS.lock().unwrap_or_else(|e| e.into_inner())
}

fn lock_waits() -> std::sync::MutexGuard<'static, HashMap<i64, WaitReason>> {
    WAITS.lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn host_key(url: &str) -> Option<String> {
    if url.starts_with("hg-inline:") || url.starts_with("hg-local:") {
        return None;
    }
    let parsed = url::Url::parse(url).ok()?;
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let host = parsed.host_str()?;
    let port = parsed.port_or_known_default().unwrap_or(0);
    Some(format!("{scheme}://{host}:{port}"))
}

pub(crate) fn current_wait_reason(video_id: i64) -> Option<&'static str> {
    lock_waits().get(&video_id).copied().map(WaitReason::as_str)
}

fn set_wait(video_id: i64, reason: WaitReason) {
    lock_waits().insert(video_id, reason);
}

fn clear_wait(video_id: i64) {
    lock_waits().remove(&video_id);
}

fn emit_wait(ctx: &DownloadHttpCtx<'_>, reason: WaitReason) {
    set_wait(ctx.video_id, reason);
    let _ = ctx.progress.send(DownloadProgress {
        phase: "episode",
        ep: Some(ctx.ep),
        done: ctx.done,
        total: ctx.total,
        percent: ctx.percent,
        episodes: None,
        wait_reason: Some(reason.as_str()),
    });
}

fn emit_resume(ctx: &DownloadHttpCtx<'_>) {
    clear_wait(ctx.video_id);
    let _ = ctx.progress.send(DownloadProgress {
        phase: "episode",
        ep: Some(ctx.ep),
        done: ctx.done,
        total: ctx.total,
        percent: ctx.percent,
        episodes: None,
        wait_reason: None,
    });
}

pub(crate) async fn sleep_interruptible(video_id: i64, dur: Duration) -> Result<(), String> {
    let deadline = Instant::now() + dur;
    while Instant::now() < deadline {
        super::check_paused(video_id)?;
        let remain = deadline.saturating_duration_since(Instant::now());
        tokio::time::sleep(remain.min(WAIT_SLICE)).await;
    }
    super::check_paused(video_id)
}

fn jitter() -> Duration {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    Duration::from_millis(u64::from(nanos % 250))
}

fn clamp_wait(secs: u64) -> Duration {
    Duration::from_secs(secs.clamp(1, 120))
}

fn parse_http_date_wait(value: &str) -> Option<Duration> {
    let parts: Vec<&str> = value.split_whitespace().collect();
    if parts.len() != 6 || !parts[5].eq_ignore_ascii_case("GMT") {
        return None;
    }
    let day: u8 = parts[1].parse().ok()?;
    let month = match parts[2] {
        "Jan" => 1,
        "Feb" => 2,
        "Mar" => 3,
        "Apr" => 4,
        "May" => 5,
        "Jun" => 6,
        "Jul" => 7,
        "Aug" => 8,
        "Sep" => 9,
        "Oct" => 10,
        "Nov" => 11,
        "Dec" => 12,
        _ => return None,
    };
    let year: i32 = parts[3].parse().ok()?;
    let mut hms = parts[4].split(':');
    let hour: u8 = hms.next()?.parse().ok()?;
    let minute: u8 = hms.next()?.parse().ok()?;
    let second: u8 = hms.next()?.parse().ok()?;
    let date = time::Date::from_calendar_date(year, time::Month::try_from(month).ok()?, day).ok()?;
    let clock = time::Time::from_hms(hour, minute, second).ok()?;
    let when = time::PrimitiveDateTime::new(date, clock).assume_utc();
    let now = time::OffsetDateTime::now_utc();
    let secs = (when - now).whole_seconds();
    Some(clamp_wait(if secs <= 0 { 1 } else { secs as u64 }))
}

pub(crate) fn parse_retry_after(headers: &reqwest::header::HeaderMap) -> Option<Duration> {
    let raw = headers.get(reqwest::header::RETRY_AFTER)?.to_str().ok()?.trim();
    if raw.is_empty() {
        return None;
    }
    if let Ok(secs) = raw.parse::<u64>() {
        return Some(clamp_wait(secs));
    }
    parse_http_date_wait(raw)
}

fn header_has_cf_challenge(headers: &reqwest::header::HeaderMap) -> bool {
    headers
        .get("cf-mitigated")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.to_ascii_lowercase().contains("challenge"))
}

pub(crate) fn looks_like_cf_challenge_body(bytes: &[u8]) -> bool {
    let sample = String::from_utf8_lossy(&bytes[..bytes.len().min(4096)]).to_ascii_lowercase();
    sample.contains("cf-mitigated")
        || sample.contains("challenge-platform")
        || sample.contains("cf-browser-verification")
        || sample.contains("just a moment")
        || sample.contains("attention required")
}

pub(crate) fn is_cf_challenge(status: u16, headers: &reqwest::header::HeaderMap, body: Option<&[u8]>) -> bool {
    if status != 403 {
        return false;
    }
    header_has_cf_challenge(headers) || body.is_some_and(looks_like_cf_challenge_body)
}

pub(crate) fn is_rate_limited_status(status: u16, headers: &reqwest::header::HeaderMap, body: Option<&[u8]>) -> bool {
    if is_cf_challenge(status, headers, body) {
        return false;
    }
    if status == 429 || status == 503 {
        return true;
    }
    parse_retry_after(headers).is_some()
}

pub(crate) fn is_plugin_rate_limit(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    err.contains("过于频繁")
        || lower.contains("e_rate_limit")
        || lower.contains("rate limit")
        || err.contains("error.downloadRateLimited")
        || (lower.contains("429") && !is_site_verify(err))
}

pub(crate) fn is_session_conflict(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    err.contains("error.downloadSessionConflict")
        || lower.contains("session conflict")
        || err.contains("会话冲突")
        || (lower.contains("409") && (lower.contains("session") || err.contains("会话")))
}

pub(crate) fn is_site_verify(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    err.contains("SRC_SITE_VERIFY")
        || lower.contains("cf-mitigated")
        || lower.contains("cloudflare")
        || err.contains("人机验证")
        || err.contains("站点验证")
}

pub(crate) fn is_throttle_failure(err: &str) -> bool {
    if is_site_verify(err) {
        return false;
    }
    is_plugin_rate_limit(err) || is_session_conflict(err)
}

pub(crate) fn media_backoff(attempt: u32, retry_after: Option<Duration>) -> Duration {
    if let Some(wait) = retry_after {
        return wait + jitter();
    }
    let secs = 1u64 << attempt.min(3);
    clamp_wait(secs.min(30)) + jitter()
}

pub(crate) fn plugin_backoff(attempt: u32, retry_after: Option<Duration>) -> Duration {
    if let Some(wait) = retry_after {
        return wait.max(Duration::from_secs(15)) + jitter();
    }
    let secs = 15u64.saturating_mul(1u64 << attempt.min(3));
    clamp_wait(secs) + jitter()
}

pub(crate) fn rate_limited_error() -> String {
    crate::i18n_err::key("error.downloadRateLimited")
}

pub(crate) fn session_conflict_error() -> String {
    crate::i18n_err::key("error.downloadSessionConflict")
}

fn player_blocking(state: &HostState) -> bool {
    if state.player_in_flight > 0 {
        return true;
    }
    state
        .last_player
        .is_some_and(|at| at.elapsed() < PLAYER_GRACE)
}

fn maybe_recover(state: &mut HostState) {
    if state.limit >= HOST_LIMIT_MAX {
        return;
    }
    if state.cooldown_until.is_some_and(|until| Instant::now() < until) {
        return;
    }
    state.cooldown_until = None;
    state.success_streak = state.success_streak.saturating_add(1);
    if state.success_streak >= SUCCESS_STEP {
        state.limit = (state.limit + 1).min(HOST_LIMIT_MAX);
        state.success_streak = 0;
    }
}

pub(crate) struct HostPermit {
    host: String,
}

impl Drop for HostPermit {
    fn drop(&mut self) {
        let mut hosts = lock_hosts();
        if let Some(state) = hosts.get_mut(&self.host) {
            state.in_flight = state.in_flight.saturating_sub(1);
        }
    }
}

pub(crate) struct PlayerHostGuard {
    host: String,
}

impl Drop for PlayerHostGuard {
    fn drop(&mut self) {
        let mut hosts = lock_hosts();
        if let Some(state) = hosts.get_mut(&self.host) {
            state.player_in_flight = state.player_in_flight.saturating_sub(1);
            state.last_player = Some(Instant::now());
        }
    }
}

pub(crate) fn begin_player_fetch(url: &str) -> Option<PlayerHostGuard> {
    let host = host_key(url)?;
    let mut hosts = lock_hosts();
    let state = hosts.entry(host.clone()).or_default();
    state.player_in_flight = state.player_in_flight.saturating_add(1);
    state.last_player = Some(Instant::now());
    Some(PlayerHostGuard { host })
}

pub(crate) fn note_rate_limit(url: &str, cooldown: Duration) {
    let Some(host) = host_key(url) else { return };
    let mut hosts = lock_hosts();
    let state = hosts.entry(host).or_default();
    state.limit = (state.limit / 2).max(HOST_LIMIT_MIN);
    state.cooldown_until = Some(Instant::now() + cooldown);
    state.success_streak = 0;
}

pub(crate) fn note_success(url: &str) {
    let Some(host) = host_key(url) else { return };
    let mut hosts = lock_hosts();
    if let Some(state) = hosts.get_mut(&host) {
        maybe_recover(state);
    }
}

pub(crate) async fn acquire_download(url: &str, ctx: &DownloadHttpCtx<'_>) -> Result<Option<HostPermit>, String> {
    let Some(host) = host_key(url) else {
        return Ok(None);
    };
    let mut announced_playback = false;
    loop {
        super::check_paused(ctx.video_id)?;
        let blocked = {
            let hosts = lock_hosts();
            hosts.get(&host).is_some_and(player_blocking)
        };
        if blocked {
            if !announced_playback {
                emit_wait(ctx, WaitReason::Playback);
                announced_playback = true;
            }
            sleep_interruptible(ctx.video_id, WAIT_SLICE).await?;
            continue;
        }
        if announced_playback {
            emit_resume(ctx);
            announced_playback = false;
        }
        let acquired = {
            let mut hosts = lock_hosts();
            let state = hosts.entry(host.clone()).or_default();
            if player_blocking(state) {
                false
            } else if state.in_flight < state.limit {
                state.in_flight += 1;
                true
            } else {
                false
            }
        };
        if acquired {
            return Ok(Some(HostPermit { host }));
        }
        sleep_interruptible(ctx.video_id, Duration::from_millis(50)).await?;
    }
}

pub(crate) async fn wait_rate_limit(ctx: &DownloadHttpCtx<'_>, wait: Duration) -> Result<(), String> {
    emit_wait(ctx, WaitReason::RateLimit);
    let result = sleep_interruptible(ctx.video_id, wait).await;
    if result.is_ok() {
        emit_resume(ctx);
    }
    result
}

pub(crate) async fn acquire_resolve() -> tokio::sync::MutexGuard<'static, ()> {
    RESOLVE_GATE.lock().await
}

pub(crate) fn media_attempts() -> u32 {
    MEDIA_ATTEMPTS
}

pub(crate) fn plugin_attempts() -> u32 {
    PLUGIN_ATTEMPTS
}

pub(crate) fn log_status(url: &str, status: u16) {
    let Some(host) = host_key(url) else { return };
    if crate::playback_log::enabled() {
        crate::playback_log::record(
            "download.http",
            serde_json::json!({ "host": host, "status": status }),
        );
    }
}
