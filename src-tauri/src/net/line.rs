use super::client::refresh_media_scope;
use super::{LineConfig, LineFileState, BASE, BASE_FILE, DEFAULT_BASE};
use crate::network_policy;
use serde_json::{json, Value};

/// 当前上游基址（若本地尚未指定线路，则使用当前激活视频源的首个 origin）。
pub fn base() -> String {
    let cur = BASE.read().map(|b| b.base.clone()).unwrap_or_default();
    if !cur.is_empty() { cur } else { crate::source::active_default_origin() }
}

/// 切换/启动激活视频源时同步当前线路基址：
/// - 优先从内存缓存的 `line.json` 的 `sources[active_source_id]` 恢复当前源保存的线路，兼容旧版单槽字段；
/// - 切源与冷启动均校验线路归属与当前源切线能力，不匹配时回退为当前激活源默认 origin 且不覆写其他源记录。
pub fn sync_base_for_source(origin: &str, boot: bool) {
    let active_sid = crate::source::active_source_id_opt();
    let restored = BASE_FILE
        .read()
        .ok()
        .and_then(|f| f.doc.as_ref().and_then(|v| persisted_line_for_source_value(v, active_sid.as_deref())))
        .filter(|cfg| crate::source::accepts_persisted_line(&cfg.base, cfg.custom, cfg.source_id.as_deref(), boot));
    let next = restored.unwrap_or_else(|| LineConfig {
        base: normalize_base(origin).unwrap_or_default(),
        custom: false,
        source_id: active_sid,
    });
    if let Ok(mut current) = BASE.write() {
        if *current != next {
            *current = next;
            drop(current);
            refresh_media_scope();
        }
    }
}

pub fn is_custom_line() -> bool {
    BASE.read().is_ok_and(|line| line.custom)
}

/// 线路必须是纯 HTTPS origin，不允许路径、认证、查询串或片段。
pub fn normalize_base(raw: &str) -> Option<String> {
    let parsed = network_policy::parse_target_with_mode(raw.trim(), true).ok()?;
    if parsed.scheme() != "https" || parsed.path() != "/" || parsed.query().is_some() || parsed.fragment().is_some() {
        return None;
    }
    Some(parsed.origin().ascii_serialization())
}

/// 哪些 origin 允许携带凭据：当前激活视频源 manifest 声明的固定线路、
/// 本进程从激活源发现的可信镜像，或用户显式保存的自定义线路。
pub fn trusted_auth_origin(origin: &str) -> bool {
    !origin.is_empty()
        && (crate::lines::is_fixed(origin)
            || crate::lines::is_trusted_mirror(origin)
            || BASE.read().is_ok_and(|line| line.custom && line.base == origin))
}

#[cfg(test)]
pub(super) fn persisted_base(text: &str) -> Option<String> {
    let value: Value = serde_json::from_str(text).ok()?;
    normalize_base(value.get("base")?.as_str()?)
}

fn persisted_entry(value: &Value, v: u64, source_id: Option<String>) -> Option<LineConfig> {
    let base = normalize_base(value.get("base")?.as_str()?)?;
    // Only explicit v2+ custom selections carry custom-origin consent across restarts.
    let custom = v >= 2 && value.get("custom").and_then(Value::as_bool).unwrap_or(false) && base != DEFAULT_BASE;
    Some(LineConfig { base, custom, source_id })
}

fn persisted_line_value(value: &Value) -> Option<LineConfig> {
    let v = value.get("v").and_then(Value::as_u64).unwrap_or(0);
    let sid = value.get("source_id").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
    persisted_entry(value, v, sid)
}

fn persisted_line_for_source_value(value: &Value, source_id: Option<&str>) -> Option<LineConfig> {
    let v = value.get("v").and_then(Value::as_u64).unwrap_or(0);
    if let Some(sid) = source_id.filter(|s| !s.is_empty()) {
        if let Some(entry) = value.get("sources").and_then(Value::as_object).and_then(|m| m.get(sid)) {
            return persisted_entry(entry, v, Some(sid.to_owned()));
        }
    }
    persisted_line_value(value)
}

#[cfg(test)]
pub(super) fn persisted_line(text: &str) -> Option<LineConfig> {
    serde_json::from_str::<Value>(text).ok().as_ref().and_then(persisted_line_value)
}

#[cfg(test)]
pub(super) fn persisted_line_for_source(text: &str, source_id: Option<&str>) -> Option<LineConfig> {
    serde_json::from_str::<Value>(text).ok().as_ref().and_then(|v| persisted_line_for_source_value(v, source_id))
}

/// 读取已落盘 `line.json` 中的 `(base, source_id)` 绑定，供旧版单槽 `session.json` 升级迁移判定归属。
pub fn persisted_line_binding() -> Option<(String, Option<String>)> {
    let cfg = BASE_FILE.read().ok().and_then(|f| f.doc.as_ref().and_then(persisted_line_value))?;
    (!cfg.base.is_empty()).then_some((cfg.base, cfg.source_id))
}

/// 启动时恢复旧线路，但本地文件本身不会授予镜像凭据权限。
pub fn bind_base(dir: &std::path::Path) {
    network_policy::bind_security(dir);
    crate::proxy::bind(dir);
    let path = dir.join("line.json");
    let doc = std::fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok());
    let restored = doc.as_ref().and_then(persisted_line_value).unwrap_or_default();
    if let Ok(mut current) = BASE.write() { *current = restored; }
    if let Ok(mut f) = BASE_FILE.write() { *f = LineFileState { path: Some(path), doc }; }
    refresh_media_scope();
}

/// 切换线路并落盘，返回规整后的地址。
pub fn set_base(url: &str) -> Result<String, String> { apply_base(url, false, None) }

/// 绑定预期视频源与代次的切线写入：在持 `BASE.write()` 期间复核活动源未切换，防止跨源覆写。
pub fn set_base_for_source(url: &str, expected_source_id: &str, expected_epoch: u64) -> Result<String, String> {
    apply_base(url, false, Some((expected_source_id, expected_epoch)))
}

pub fn set_custom_base_for_source(url: &str, expected_source_id: &str, expected_epoch: u64) -> Result<String, String> {
    apply_base(url, true, Some((expected_source_id, expected_epoch)))
}

fn save_line_doc(current: &mut LineConfig, next: LineConfig, path: Option<&std::path::Path>, cached: Option<&Value>) -> Result<Option<Value>, String> {
    let written = if let Some(path) = path {
        let mut sources = serde_json::Map::new();
        let disk_doc = if cached.is_none() { std::fs::read_to_string(path).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) } else { None };
        if let Some(existing) = cached.or(disk_doc.as_ref()) {
            let ev = existing.get("v").and_then(Value::as_u64).unwrap_or(0);
            if let Some(map) = existing.get("sources").and_then(Value::as_object) {
                for (k, val) in map {
                    if sources.len() < 64 && !k.is_empty() && persisted_entry(val, ev, None).is_some() { sources.insert(k.clone(), val.clone()); }
                }
            } else if let Some(prev) = persisted_line_value(existing) {
                if let Some(prev_sid) = prev.source_id { sources.insert(prev_sid, json!({ "base": prev.base, "custom": prev.custom })); }
            }
        }
        if let Some(sid) = next.source_id.as_deref().filter(|s| !s.is_empty()) {
            sources.insert(sid.to_owned(), json!({ "base": next.base, "custom": next.custom }));
        }
        let temp = path.with_extension("json.tmp");
        let mut doc = json!({ "v": 3, "base": next.base, "custom": next.custom });
        if let Some(sid) = next.source_id.as_deref().filter(|s| !s.is_empty()) { doc["source_id"] = json!(sid); }
        if !sources.is_empty() { doc["sources"] = Value::Object(sources); }
        std::fs::write(&temp, doc.to_string()).and_then(|_| std::fs::rename(&temp, path)).map_err(|_| "error.lineSaveFailed")?;
        Some(doc)
    } else {
        None
    };
    *current = next;
    Ok(written)
}

#[cfg(test)]
pub(super) fn save_line(current: &mut LineConfig, next: LineConfig, path: Option<&std::path::Path>) -> Result<(), String> {
    save_line_doc(current, next, path, None).map(|_| ())
}

fn apply_base(url: &str, custom: bool, expected: Option<(&str, u64)>) -> Result<String, String> {
    let next = normalize_base(url).ok_or_else(|| "error.lineUrlInvalid".to_string())?;
    let mut current = BASE.write().map_err(|_| "error.lineSettingsLockFailed")?;
    if let Some((expected_sid, expected_epoch)) = expected {
        if crate::source::runtime::active_source_epoch() != expected_epoch
            || crate::source::active_source_id() != expected_sid
        {
            return Err("error.accountOrLineChanged".into());
        }
    }
    if !custom && !crate::lines::is_fixed(&next) && !crate::lines::is_trusted_mirror(&next) {
        return Err("error.lineNotInTrustedList".into());
    }
    let previous = current.base.clone();
    let sid = expected.map(|(s, _)| s.to_owned()).filter(|s| !s.is_empty()).or_else(crate::source::active_source_id_opt);
    let mut file = BASE_FILE.write().map_err(|_| "error.lineConfigLockFailed")?;
    let doc = save_line_doc(&mut current, LineConfig { base: next.clone(), custom: custom && next != DEFAULT_BASE, source_id: sid }, file.path.as_deref(), file.doc.as_ref())?;
    if doc.is_some() { file.doc = doc; }
    drop(file);
    drop(current);
    if previous != next {
        crate::playback_log::record("line.changed", json!({
            "previous_host": url::Url::parse(&previous).ok().and_then(|u| u.host_str().map(str::to_owned)),
            "line_host": url::Url::parse(&next).ok().and_then(|u| u.host_str().map(str::to_owned)),
        }));
    }
    Ok(next)
}
