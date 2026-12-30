//! The activity registers the same kept Kotlin singleton in both APKs. Never
//! retain an Activity or look up app classes from a Rust worker's class loader.
use jni::{
    objects::{GlobalRef, JObject, JString, JValue},
    JNIEnv, JavaVM,
};
use serde_json::Value;
use std::sync::OnceLock;

static BRIDGE: OnceLock<(JavaVM, GlobalRef)> = OnceLock::new();

#[no_mangle]
pub extern "system" fn Java_com_hghubx_media_NativePlayerBridge_register(
    env: JNIEnv<'_>,
    bridge: JObject<'_>,
) {
    if BRIDGE.get().is_some() {
        return;
    }
    if let (Ok(vm), Ok(reference)) = (env.get_java_vm(), env.new_global_ref(bridge)) {
        let _ = BRIDGE.set((vm, reference));
    } else {
        let _ = env.exception_clear();
    }
}

pub(super) fn available() -> bool {
    BRIDGE.get().is_some()
}

pub(super) fn dispatch(
    session: &str,
    action: &str,
    url: Option<&str>,
    value: f64,
) -> Result<Value, ()> {
    let source = match action {
        // The parent constructs this using the current process capability, never IPC input.
        "open" => url.ok_or(())?,
        "tracks" | "audio" | "subtitle" | "play" | "pause" | "seek" | "volume" | "fit" | "rate"
        | "status" | "stats" | "hwdec" | "close" => "",
        _ => return Err(()),
    };
    request(session, action, source, [value, 0.0, 0.0, 0.0])
}

pub(super) fn layout(session: &str, rect: [f64; 4]) -> Result<(), ()> {
    if !rect.iter().all(|v| (0.0..=1.0).contains(v)) {
        return Err(());
    }
    request(session, "layout", "", rect).map(|_| ())
}

fn request(session: &str, action: &str, url: &str, args: [f64; 4]) -> Result<Value, ()> {
    if session.is_empty() || !args[0].is_finite() {
        return Err(());
    }
    let (vm, bridge) = BRIDGE.get().ok_or(())?;
    let mut env = vm.attach_current_thread().map_err(|_| ())?;
    let result = env.with_local_frame(8, |env| -> jni::errors::Result<Option<String>> {
        let id = env.new_string(session)?;
        let op = env.new_string(action)?;
        let src = env.new_string(url)?;
        let response = env
            .call_method(
                bridge.as_obj(),
                "request",
                "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;DDDD)Ljava/lang/String;",
                &[
                    JValue::Object(&id),
                    JValue::Object(&op),
                    JValue::Object(&src),
                    JValue::Double(args[0]),
                    JValue::Double(args[1]),
                    JValue::Double(args[2]),
                    JValue::Double(args[3]),
                ],
            )?
            .l()?;
        if response.is_null() {
            return Ok(None);
        }
        let response = JString::from(response);
        let json: String = env.get_string(&response)?.into();
        Ok(Some(json))
    });
    match result {
        Ok(Some(json)) => serde_json::from_str(&json).map_err(|_| ()),
        Ok(None) => Err(()),
        Err(_) => {
            // JNI exceptions may contain the source. Never describe them or
            // leave a pending exception on a shared executor thread.
            let _ = env.exception_clear();
            Err(())
        }
    }
}
