//! iOS dual-backend native player bridge:
//! - Default built-in backend: Apple `AVPlayer` (`ios_native_player.m`, zero extra binary weight,
//!   covers direct MP4/MOV/M4V/TS and HLS with VideoToolbox HEVC, in-process audio mute, tracks,
//!   stats overlay, background audio detachment, and native `AVPictureInPictureController`).
//! - Optional `ios-mpv` Cargo feature seam: reserves the LGPLv2.1+ `MPVKit` (`Libmpv.xcframework`)
//!   backend slot so MKV/HTTP-FLV/ASS/software-decode support can be enabled later without
//!   redesigning the iOS underlay view or IPC contract.
use serde_json::{json, Value};
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::sync::OnceLock;
use tauri::{Emitter, Manager};

extern "C" {
    fn hghubx_ios_native_player_bind_webview(webview_ptr: *mut c_void);
    fn hghubx_ios_native_player_install_pip_callback(cb: extern "C" fn(c_int, c_int));
    fn hghubx_ios_native_player_is_underlay_active() -> c_int;
    fn hghubx_ios_native_player_relayout();
    fn hghubx_ios_native_player_request(
        session: *const c_char,
        action: *const c_char,
        url: *const c_char,
        x: f64,
        y: f64,
        w: f64,
        h: f64,
    ) -> *mut c_char;
    fn hghubx_ios_native_player_free_string(ptr: *mut c_char);
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum IosBackend {
    AvPlayer,
    #[cfg(feature = "ios-mpv")]
    Mpv,
}

static APP_HANDLE: OnceLock<tauri::AppHandle> = OnceLock::new();

extern "C" fn on_ios_native_pip(active: c_int, dismissed: c_int) {
    if let Some(app) = APP_HANDLE.get() {
        let _ = app.emit(
            "hg:ios-native-pip",
            json!({ "active": active != 0, "dismissed": dismissed != 0 }),
        );
    }
}

pub(crate) fn bind_app(app: tauri::AppHandle) {
    let _ = APP_HANDLE.set(app);
    unsafe {
        hghubx_ios_native_player_install_pip_callback(on_ios_native_pip);
    }
}

pub(crate) fn bind_webview(webview_ptr: *mut c_void) {
    if webview_ptr.is_null() {
        return;
    }
    unsafe {
        hghubx_ios_native_player_bind_webview(webview_ptr);
    }
}

pub(crate) fn is_underlay_active() -> bool {
    unsafe { hghubx_ios_native_player_is_underlay_active() != 0 }
}

pub(crate) fn relayout() {
    unsafe {
        hghubx_ios_native_player_relayout();
    }
}

pub(super) fn active_backend() -> IosBackend {
    #[cfg(feature = "ios-mpv")]
    {
        return IosBackend::Mpv;
    }
    #[cfg(not(feature = "ios-mpv"))]
    {
        IosBackend::AvPlayer
    }
}

pub(super) fn capabilities() -> Value {
    match active_backend() {
        IosBackend::AvPlayer => json!({
            "available": true,
            "backend": "avplayer",
            "protocols": ["direct", "hls"],
            "hevc": true,
            "decoderModes": ["auto"],
        }),
        #[cfg(feature = "ios-mpv")]
        IosBackend::Mpv => json!({
            "available": true,
            "backend": "mpv",
            "protocols": ["direct", "hls", "flv"],
            "hevc": true,
            "decoderModes": ["auto", "hw-copy", "sw"],
        }),
    }
}

fn ensure_webview_bound() {
    if let Some(app) = APP_HANDLE.get() {
        if let Some(webview) = app.get_webview_window("main") {
            let _ = webview.with_webview(|platform| {
                bind_webview(platform.inner());
            });
        }
    }
}

fn call_native(session: &str, action: &str, url: Option<&str>, args: [f64; 4]) -> Result<Value, ()> {
    if session.is_empty() || !args.iter().all(|v| v.is_finite()) {
        return Err(());
    }
    let c_session = CString::new(session).map_err(|_| ())?;
    let c_action = CString::new(action).map_err(|_| ())?;
    let c_url = CString::new(url.unwrap_or("")).map_err(|_| ())?;
    let raw = unsafe {
        hghubx_ios_native_player_request(
            c_session.as_ptr(),
            c_action.as_ptr(),
            c_url.as_ptr(),
            args[0],
            args[1],
            args[2],
            args[3],
        )
    };
    if raw.is_null() {
        return Err(());
    }
    let parsed = unsafe { CStr::from_ptr(raw) }
        .to_str()
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(s).ok());
    unsafe {
        hghubx_ios_native_player_free_string(raw);
    }
    parsed.ok_or(())
}

pub(super) fn dispatch(
    session: &str,
    action: &str,
    url: Option<&str>,
    value: f64,
) -> Result<Value, ()> {
    if action == "open" {
        ensure_webview_bound();
    }
    let source = match action {
        "open" => Some(url.ok_or(())?),
        "tracks" | "audio" | "subtitle" | "play" | "pause" | "seek" | "volume" | "fit"
        | "rotation" | "pip" | "rate" | "status" | "stats" | "hwdec" | "close" => None,
        _ => return Err(()),
    };
    call_native(session, action, source, [value, 0.0, 0.0, 0.0])
}

pub(super) fn layout(session: &str, rect: [f64; 4]) -> Result<(), ()> {
    if !rect.iter().all(|v| (0.0..=1.0).contains(v)) {
        return Err(());
    }
    call_native(session, "layout", None, rect).map(|_| ())
}
