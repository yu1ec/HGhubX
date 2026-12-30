//! HarmonyOS 原生播放器桥接：经 `@ohos-rs/ability` 的 `NativePlayerBridgePlugin`
//! （`hghubx.player`）驱动 `@kit.MediaKit` `AVPlayer` 与下层 `XComponent` 透明打洞渲染。
//! 仅向 ArkTS 传递作用域化本地回环租约地址（`127.0.0.1` `/seg`、`/hls`），绝不透传上游地址或凭据。

use napi_derive_ohos::napi;
use openharmony_ability::{
    impl_bridge_napi_type, AsyncBridge, BridgeCallOptions, BridgeContextRequirement, BridgePlugin,
    OpenHarmonyApp,
};
use serde_json::{json, Value};

pub struct NativePlayerBridgePlugin;

impl BridgePlugin for NativePlayerBridgePlugin {
    type Mode = AsyncBridge;

    const ID: &'static str = "hghubx.player";
    const REQUIRED_CONTEXTS: &'static [BridgeContextRequirement] = &[
        BridgeContextRequirement::Ability,
        BridgeContextRequirement::UiContext,
    ];
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct PlayerCommandRequest {
    pub session: String,
    pub action: String,
    pub url: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl_bridge_napi_type!(PlayerCommandRequest, "hghubx.player.CommandRequest");

#[napi(object)]
#[derive(Clone, Debug)]
pub struct PlayerJsonResponse {
    pub ok: bool,
    pub result_json: String,
}

impl_bridge_napi_type!(PlayerJsonResponse, "hghubx.player.JsonResponse");

/// 在 OpenHarmony Ability `module.init()` 返回前登记插件声明，
/// 供 ArkTS `BridgeHost` 激活 `NativePlayerBridgePlugin`。
pub(crate) fn register(ohos_app: &OpenHarmonyApp) {
    if matches!(
        ohos_app.registered_plugin::<NativePlayerBridgePlugin>(),
        Ok(None)
    ) {
        if let Err(e) = ohos_app.register_plugin(NativePlayerBridgePlugin) {
            eprintln!("[ohos] failed to register hghubx.player: {e}");
        }
    }
}

pub(super) fn capabilities() -> Value {
    json!({
        "available": true,
        "backend": "avplayer",
        "protocols": ["direct", "hls"],
        "hevc": true,
        "decoderModes": ["auto"],
    })
}

fn call_native(session: &str, action: &str, url: Option<&str>, args: [f64; 4]) -> Result<Value, ()> {
    if session.is_empty() || !args.iter().all(|v| v.is_finite()) {
        return Err(());
    }
    let ohos_app = tauri::ohos::APP
        .lock()
        .map_err(|_| ())?
        .clone()
        .ok_or(())?;
    let bridge = ohos_app.bridge().map_err(|_| ())?;
    let req = PlayerCommandRequest {
        session: session.to_owned(),
        action: action.to_owned(),
        url: url.unwrap_or_default().to_owned(),
        x: args[0],
        y: args[1],
        w: args[2],
        h: args[3],
    };
    let timeout_ms = if action == "open" { 10_000 } else { 5_000 };
    let handle = tokio::runtime::Handle::try_current().map_err(|_| ())?;
    let resp = handle
        .block_on(async {
            bridge
                .call_async::<NativePlayerBridgePlugin, PlayerCommandRequest, PlayerJsonResponse>(
                    "command",
                    req,
                    BridgeCallOptions::default().with_timeout_ms(timeout_ms),
                )
                .await
        })
        .map_err(|_| ())?;
    if !resp.ok {
        return Err(());
    }
    if resp.result_json.is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_str::<Value>(&resp.result_json).map_err(|_| ())
}

pub(super) fn dispatch(
    session: &str,
    action: &str,
    url: Option<&str>,
    value: f64,
) -> Result<Value, ()> {
    let source = match action {
        "open" => Some(url.ok_or(())?),
        "tracks" | "audio" | "subtitle" | "play" | "pause" | "seek" | "volume" | "fit"
        | "rotation" | "rate" | "status" | "stats" | "hwdec" | "close" => None,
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
