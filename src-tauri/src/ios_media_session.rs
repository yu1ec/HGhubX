//! iOS `AVAudioSession`, interruption/route-change observer, and background audio FFI bridge.
use std::ffi::{c_char, c_int, CStr, CString};
use std::sync::OnceLock;
use tauri::Emitter;

extern "C" {
    fn hghubx_ios_media_install_callback(cb: extern "C" fn(*const c_char));
    fn hghubx_ios_media_sync(
        playing: c_int,
        background_play: c_int,
        muted: c_int,
        buffering: c_int,
        pip_active: c_int,
    );
    fn hghubx_ios_media_update_now_playing(
        title: *const c_char,
        artist: *const c_char,
        album: *const c_char,
        pos_sec: f64,
        dur_sec: f64,
        rate: f64,
        playing: c_int,
        can_prev: c_int,
        can_next: c_int,
    );
    fn hghubx_ios_media_clear();
}

static MEDIA_APP: OnceLock<tauri::AppHandle> = OnceLock::new();

extern "C" fn on_ios_media_action(raw: *const c_char) {
    if raw.is_null() {
        return;
    }
    let Ok(action) = (unsafe { CStr::from_ptr(raw) }).to_str() else {
        return;
    };
    if action == "foreground_resume" {
        let _ = crate::net_pool::evict_pools_on_resume();
        return;
    }
    if let Some(ms_str) = action.strip_prefix("seekTo:") {
        if let Ok(position_ms) = ms_str.parse::<u64>() {
            if let Some(app) = MEDIA_APP.get() {
                let _ = app.emit(
                    "hg:media-action",
                    serde_json::json!({ "action": "seekTo", "positionMs": position_ms }),
                );
            }
        }
        return;
    }
    if !matches!(action, "play" | "pause" | "toggle" | "next" | "prev" | "bg_resume") {
        return;
    }
    if let Some(app) = MEDIA_APP.get() {
        let _ = app.emit("hg:media-action", serde_json::json!({ "action": action }));
    }
}

/// Binds the `AppHandle` during `setup` and installs the iOS `AVAudioSession` observers.
pub(crate) fn bind_app(app: tauri::AppHandle) {
    let _ = MEDIA_APP.set(app);
    unsafe {
        hghubx_ios_media_install_callback(on_ios_media_action);
    }
}

/// Synchronizes iOS `AVAudioSession` active/playback/muted/buffering/PiP/background-audio state
/// and updates `MPNowPlayingInfoCenter` when the in-process native player owns playback.
#[allow(clippy::too_many_arguments)]
pub(crate) fn sync(
    playing: bool,
    background_play: bool,
    muted: bool,
    buffering: bool,
    pip_active: bool,
    title: &str,
    artist: &str,
    album: &str,
    position_ms: u64,
    duration_ms: u64,
    playback_rate: f64,
    can_prev: bool,
    can_next: bool,
) {
    unsafe {
        hghubx_ios_media_sync(
            c_int::from(playing),
            c_int::from(background_play),
            c_int::from(muted),
            c_int::from(buffering),
            c_int::from(pip_active),
        );
    }
    let c_title = CString::new(title.replace('\0', "")).ok();
    let c_artist = CString::new(artist.replace('\0', "")).ok();
    let c_album = CString::new(album.replace('\0', "")).ok();
    unsafe {
        hghubx_ios_media_update_now_playing(
            c_title.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
            c_artist.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
            c_album.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
            (position_ms as f64) / 1000.0,
            (duration_ms as f64) / 1000.0,
            playback_rate,
            c_int::from(playing),
            c_int::from(can_prev),
            c_int::from(can_next),
        );
    }
}

/// Deactivates the iOS `AVAudioSession` and notifies other audio apps they may resume.
pub(crate) fn clear() {
    unsafe {
        hghubx_ios_media_clear();
    }
}
