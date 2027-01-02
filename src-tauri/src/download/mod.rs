//! 视频下载与合并：把 `api_play` 的 HLS/MP4 地址落盘为单集 MP4，
//! 再用内置 ffmpeg concat demuxer 合并为整部文件；支持新集补充合并。
//! 各集帧率、时间基或音轨规格不一致时，先统一时间基并把音轨转成 AAC-LC，再拼接。
//! 落盘前按播放同一套 `PlayInfo.decrypt` 解开 CENC / 字节变换，避免系统播放器拿到密文。
//! fMP4 先拼接再对完整文件做一次 CENC，然后才封装；单集失败在任务内自动重试。
//! 索引 `downloads/index.json` 为事实来源，原子写（tmp + rename），先写新再清旧。
//! 索引或任务文件读取失败视为未知，不得写成空库。覆盖安装保留应用数据目录中的下载文件。
//! 打开下载库时，把磁盘上未入索引的完整单集补回索引；未完成文件恢复为已暂停任务。
//! 未完成任务记在 `downloads/tasks.json`；退出应用后仍保留，须用户手动继续或移除。
//! 继续时只跳过结构上已是明文的完整单集；HLS 跳过已落盘分片，直链 MP4 按已写字节 Range 续传；续传失败则该集重下。
//! 标记语义：`downloaded` 只是手动标记（文件删了标记仍在）；`merged_into`
//! 在对应合并文件仍存在时该集不能再参与合并（首次合并与补充合并都校验）。
//! 合并文件已删除时，`merged_into` 失效，补充合并改为普通合并。

use aes::cipher::generic_array::GenericArray;
use aes::cipher::{BlockDecrypt, KeyInit};
use aes::Aes128;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};

use crate::api::Api;
use crate::i18n_err;
use crate::media_decrypt::StreamDecryptPlan;

mod local_media;
mod throttle;
pub(crate) use local_media::{is_local_download_url, serve_local_download};
pub(crate) use throttle::{begin_player_fetch, PlayerHostGuard};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EpisodeDownload {
    pub ep: u32,
    /// 单集文件绝对路径（未下载完成时为空串）
    pub path: String,
    pub size: u64,
    /// 手动「已下载」标记：只做标记，文件可删、可重下
    pub downloaded: bool,
    /// 已合并进的合并文件 id；非空即不可再合并
    pub merged_into: Option<String>,
    pub downloaded_at: Option<i64>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergedFile {
    pub id: String,
    pub path: String,
    pub eps: Vec<u32>,
    pub size: u64,
    pub created_at: i64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoDownloads {
    pub video_id: i64,
    pub title: String,
    pub source_id: String,
    pub episodes: BTreeMap<u32, EpisodeDownload>,
    /// 全部历史合并文件（补充合并成功后旧文件删除，仅剩最新一个）
    pub merged: Vec<MergedFile>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadEpisodeProgress {
    pub ep: u32,
    /// waiting | downloading | done
    pub status: &'static str,
    pub percent: Option<f64>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    pub phase: &'static str, // "episode" | "merge" | "done" | "error"
    pub ep: Option<u32>,
    pub done: u32,
    pub total: u32,
    pub percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub episodes: Option<Vec<DownloadEpisodeProgress>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wait_reason: Option<&'static str>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadTaskRecord {
    pub id: String,
    pub video_id: i64,
    pub title: String,
    pub kind: String,
    pub eps: Vec<u32>,
    pub quality_id: Option<String>,
    pub error: String,
    pub ep: Option<u32>,
    pub percent: Option<f64>,
    /// 该任务同时下载的剧集数，缺省或非法值按 1。
    #[serde(default = "default_episode_concurrency")]
    pub episode_concurrency: u32,
    /// 下载库一键任务的后续步骤：下载完成后合并，可选清理单集
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub follow_up: Option<DownloadFollowUp>,
}

fn default_episode_concurrency() -> u32 { 1 }

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadFollowUp {
    pub cleanup: bool,
    pub require_merged: bool,
    pub source_id: Option<String>,
}

pub(super) type Index = BTreeMap<i64, VideoDownloads>;

fn index_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn pause_flags() -> &'static Mutex<HashMap<i64, Arc<AtomicBool>>> {
    static FLAGS: OnceLock<Mutex<HashMap<i64, Arc<AtomicBool>>>> = OnceLock::new();
    FLAGS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn episode_limits() -> &'static Mutex<HashMap<i64, Arc<AtomicU32>>> {
    static LIMITS: OnceLock<Mutex<HashMap<i64, Arc<AtomicU32>>>> = OnceLock::new();
    LIMITS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn clamp_episode_concurrency(value: u32) -> u32 {
    value.clamp(1, 5)
}

fn pause_flag(video_id: i64) -> Arc<AtomicBool> {
    let mut flags = pause_flags().lock().unwrap_or_else(|err| err.into_inner());
    flags.entry(video_id).or_insert_with(|| Arc::new(AtomicBool::new(false))).clone()
}

fn episode_limit(video_id: i64, initial: u32) -> Arc<AtomicU32> {
    let mut limits = episode_limits().lock().unwrap_or_else(|err| err.into_inner());
    limits.entry(video_id).or_insert_with(|| Arc::new(AtomicU32::new(clamp_episode_concurrency(initial)))).clone()
}

fn paused_error() -> String {
    i18n_err::key("error.downloadPaused")
}

pub(super) fn check_paused(video_id: i64) -> Result<(), String> {
    if pause_flag(video_id).load(Ordering::SeqCst) { Err(paused_error()) } else { Ok(()) }
}

fn is_paused_error(err: &str) -> bool {
    err.contains("error.downloadPaused")
}

fn progress_episode(phase: &'static str, ep: Option<u32>, done: u32, total: u32, percent: Option<f64>) -> DownloadProgress {
    DownloadProgress { phase, ep, done, total, percent, episodes: None, wait_reason: None }
}

pub(super) fn root(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("downloads");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

#[derive(Clone, Serialize, Deserialize, Default)]
struct MergeDirConfig {
    dir: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadMergeDir {
    pub dir: String,
    pub custom: bool,
}

fn merge_config_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(root(app)?.join("merge.json"))
}

fn load_merge_dir_config(app: &AppHandle) -> MergeDirConfig {
    let Ok(path) = merge_config_path(app) else { return MergeDirConfig::default() };
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_merge_dir_config(app: &AppHandle, cfg: &MergeDirConfig) -> Result<(), String> {
    let dir = root(app)?;
    let tmp = dir.join("merge.json.tmp");
    let body = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, body).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, dir.join("merge.json")).map_err(|e| e.to_string())
}

fn probe_writable(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|_| i18n_err::key("error.downloadMergeDirUnwritable"))?;
    let probe = dir.join(".pghugx-merge-write");
    std::fs::write(&probe, b"ok").map_err(|_| i18n_err::key("error.downloadMergeDirUnwritable"))?;
    let _ = std::fs::remove_file(&probe);
    Ok(())
}

fn normalize_merge_dir(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(i18n_err::key("error.downloadMergeDirInvalid"));
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err(i18n_err::key("error.downloadMergeDirInvalid"));
    }
    Ok(path)
}

pub(super) fn custom_merge_dir(app: &AppHandle) -> Option<PathBuf> {
    load_merge_dir_config(app).dir.and_then(|d| {
        let path = PathBuf::from(d);
        path.is_absolute().then_some(path)
    })
}

fn merged_output_dir(app: &AppHandle, video_id: i64) -> Result<PathBuf, String> {
    if let Some(dir) = custom_merge_dir(app) {
        probe_writable(&dir)?;
        return Ok(dir);
    }
    let dir = root(app)?.join(video_id.to_string());
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn same_dir(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(left), Ok(right)) => left == right,
        _ => a == b,
    }
}

fn move_merged_file(src: &Path, dest: &Path) -> Result<(), String> {
    if src == dest {
        return Ok(());
    }
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|_| i18n_err::key("error.downloadMergeDirUnwritable"))?;
    }
    if std::fs::rename(src, dest).is_ok() {
        return Ok(());
    }
    std::fs::copy(src, dest).map_err(|_| i18n_err::key("error.downloadMergeDirMigrateFailed"))?;
    std::fs::remove_file(src).map_err(|_| i18n_err::key("error.downloadMergeDirMigrateFailed"))?;
    Ok(())
}

fn unique_merged_dest(dest_dir: &Path, file_name: &std::ffi::OsStr, video_id: i64) -> PathBuf {
    let dest = dest_dir.join(file_name);
    if !dest.exists() {
        return dest;
    }
    let stem = Path::new(file_name).file_stem().and_then(|s| s.to_str()).unwrap_or("merged");
    let with_id = dest_dir.join(format!("{stem}-{video_id}.mp4"));
    if !with_id.exists() {
        return with_id;
    }
    dest_dir.join(format!("{stem}-{video_id}-{}.mp4", now()))
}

fn relocate_merged_files(app: &AppHandle, custom: Option<&Path>) -> Result<(), String> {
    with_index_lock(|| relocate_merged_files_locked(app, custom))
}

fn relocate_merged_files_locked(app: &AppHandle, custom: Option<&Path>) -> Result<(), String> {
    let mut index = load_index(app)?;
    let mut moved: Vec<(PathBuf, PathBuf)> = Vec::new();
    let outcome = (|| {
        for (video_id, video) in index.iter_mut() {
            let dest_dir = match custom {
                Some(dir) => dir.to_path_buf(),
                None => {
                    let dir = root(app)?.join(video_id.to_string());
                    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
                    dir
                }
            };
            for merged in &mut video.merged {
                let src = PathBuf::from(&merged.path);
                if !src.is_file() {
                    continue;
                }
                if src.parent().map(|parent| same_dir(parent, &dest_dir)).unwrap_or(false) {
                    continue;
                }
                let name = src.file_name().ok_or_else(|| i18n_err::key("error.downloadMergeDirMigrateFailed"))?;
                let dest = unique_merged_dest(&dest_dir, name, *video_id);
                move_merged_file(&src, &dest)?;
                moved.push((src, dest.clone()));
                merged.path = dest.to_string_lossy().into_owned();
                merged.size = std::fs::metadata(&dest).map(|m| m.len()).unwrap_or(merged.size);
            }
        }
        save_index(app, &index)
    })();
    if outcome.is_err() {
        for (src, dest) in moved.into_iter().rev() {
            let _ = move_merged_file(&dest, &src);
        }
    }
    outcome
}

fn merged_output_path(dir: &Path, title: &str, eps: &[u32], video_id: i64, custom: bool) -> PathBuf {
    let first = eps.first().copied().unwrap_or(0);
    let last = eps.last().copied().unwrap_or(0);
    let path = dir.join(format!("{} ({})-{}.mp4", slug(title), first, last));
    if custom && path.exists() {
        dir.join(format!("{} ({})-{}-{}.mp4", slug(title), first, last, video_id))
    } else {
        path
    }
}

fn pick_merge_dir() -> Result<Option<String>, String> {
    #[cfg(target_os = "macos")]
    {
        let out = Command::new("osascript")
            .args(["-e", "try", "-e", "POSIX path of (choose folder)", "-e", "end try"])
            .output()
            .map_err(|_| i18n_err::key("error.downloadMergeDirPickFailed"))?;
        let path = String::from_utf8_lossy(&out.stdout).trim().trim_end_matches('/').to_string();
        return Ok((!path.is_empty()).then_some(path));
    }
    #[cfg(target_os = "windows")]
    {
        let out = Command::new("powershell")
            .args([
                "-NoProfile",
                "-Command",
                "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; if ($d.ShowDialog() -eq 'OK') { $d.SelectedPath }",
            ])
            .output()
            .map_err(|_| i18n_err::key("error.downloadMergeDirPickFailed"))?;
        let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
        return Ok((!path.is_empty()).then_some(path));
    }
    #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
    {
        for (bin, args) in [
            ("zenity", vec!["--file-selection", "--directory"]),
            ("kdialog", vec!["--getexistingdirectory", "."]),
        ] {
            if let Ok(out) = Command::new(bin).args(args).output() {
                let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if out.status.success() {
                    return Ok((!path.is_empty()).then_some(path));
                }
                if out.status.code() == Some(1) {
                    return Ok(None);
                }
            }
        }
        return Err(i18n_err::key("error.downloadMergeDirPickFailed"));
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", all(target_os = "linux", not(target_env = "ohos")))))]
    {
        Err(i18n_err::key("error.downloadMergeDirPickFailed"))
    }
}

fn library_unreadable() -> String {
    i18n_err::key("error.downloadLibraryUnreadable")
}

fn load_json_file<T: serde::de::DeserializeOwned + Default>(path: &Path) -> Result<T, String> {
    match std::fs::read_to_string(path) {
        Ok(body) => serde_json::from_str(&body).map_err(|_| library_unreadable()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(T::default()),
        Err(_) => Err(library_unreadable()),
    }
}

pub(super) fn load_index(app: &AppHandle) -> Result<Index, String> {
    load_json_file(&root(app)?.join("index.json"))
}

fn save_index(app: &AppHandle, index: &Index) -> Result<(), String> {
    let dir = root(app)?;
    let tmp = dir.join("index.json.tmp");
    let body = serde_json::to_string_pretty(index).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, body).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, dir.join("index.json")).map_err(|e| e.to_string())
}

fn with_index_lock<T>(run: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    let _guard = index_lock().lock().unwrap_or_else(|err| err.into_inner());
    run()
}

fn load_tasks(app: &AppHandle) -> Result<Vec<DownloadTaskRecord>, String> {
    load_json_file(&root(app)?.join("tasks.json"))
}

fn save_tasks(app: &AppHandle, tasks: &[DownloadTaskRecord]) -> Result<(), String> {
    let dir = root(app)?;
    let tmp = dir.join("tasks.json.tmp");
    let body = serde_json::to_string_pretty(tasks).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, body).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, dir.join("tasks.json")).map_err(|e| e.to_string())
}

fn episode_complete(app: &AppHandle, video_id: i64, ep: u32) -> bool {
    let Ok(index) = load_index(app) else { return true };
    index.get(&video_id)
        .and_then(|video| video.episodes.get(&ep))
        .is_some_and(|rec| !rec.path.is_empty() && Path::new(&rec.path).is_file())
}

fn parse_ep_mp4(name: &str) -> Option<u32> {
    name.strip_prefix("ep_")?.strip_suffix(".mp4")?.parse().ok()
}

fn parse_parts_dir(name: &str) -> Option<u32> {
    name.strip_prefix("parts_")?.parse().ok()
}

fn read_box_header(file: &mut std::fs::File) -> Option<(u64, [u8; 4], u64)> {
    let mut header = [0u8; 8];
    file.read_exact(&mut header).ok()?;
    let mut size = u32::from_be_bytes(header[0..4].try_into().ok()?) as u64;
    let kind: [u8; 4] = header[4..8].try_into().ok()?;
    let mut header_len = 8u64;
    if size == 1 {
        let mut ext = [0u8; 8];
        file.read_exact(&mut ext).ok()?;
        size = u64::from_be_bytes(ext);
        header_len = 16;
    }
    Some((size, kind, header_len))
}

fn mp4_moov_payload(path: &Path) -> Option<Vec<u8>> {
    let mut file = std::fs::File::open(path).ok()?;
    let file_len = file.metadata().ok()?.len();
    let mut offset = 0u64;
    while offset + 8 <= file_len {
        file.seek(SeekFrom::Start(offset)).ok()?;
        let (size, kind, header_len) = read_box_header(&mut file)?;
        let box_len = if size == 0 { file_len - offset } else { size };
        if box_len < header_len { return None; }
        if &kind == b"moov" {
            let payload_len = usize::try_from(box_len - header_len).ok()?;
            let mut payload = vec![0u8; payload_len];
            file.read_exact(&mut payload).ok()?;
            return Some(payload);
        }
        offset = offset.checked_add(box_len)?;
    }
    None
}

fn mp4_complete_plain(path: &Path) -> bool {
    mp4_moov_payload(path).is_some_and(|moov| !mp4_has_cenc_boxes(&moov))
}

fn indexed_episode_file(index: &Index, video_id: i64, ep: u32) -> bool {
    index.get(&video_id)
        .and_then(|video| video.episodes.get(&ep))
        .is_some_and(|rec| !rec.path.is_empty() && Path::new(&rec.path).is_file())
}

fn ensure_paused_download_task(tasks: &mut Vec<DownloadTaskRecord>, video_id: i64, title: &str, eps: &[u32]) {
    if eps.is_empty() { return; }
    if let Some(task) = tasks.iter_mut().find(|task| task.video_id == video_id) {
        if task.kind == "download" {
            for ep in eps {
                if !task.eps.contains(ep) { task.eps.push(*ep); }
            }
        }
        return;
    }
    tasks.push(DownloadTaskRecord {
        id: format!("recover-{video_id}"),
        video_id,
        title: title.to_string(),
        kind: "download".into(),
        eps: eps.to_vec(),
        quality_id: None,
        error: String::new(),
        ep: eps.first().copied(),
        percent: None,
        episode_concurrency: 1,
        follow_up: None,
    });
}

fn recover_orphan_downloads(app: &AppHandle) -> Result<(), String> {
    with_index_lock(|| recover_orphan_downloads_locked(app))
}

fn recover_orphan_downloads_locked(app: &AppHandle) -> Result<(), String> {
    let dir = root(app)?;
    let mut index = load_index(app)?;
    let mut tasks = load_tasks(app)?;
    let mut index_changed = false;
    let mut tasks_changed = false;
    let entries = std::fs::read_dir(&dir).map_err(|_| library_unreadable())?;
    for dir_entry in entries.flatten() {
        let path = dir_entry.path();
        if !path.is_dir() { continue; }
        let Some(video_id) = path.file_name().and_then(|name| name.to_str()).and_then(|name| name.parse::<i64>().ok()) else { continue };
        let mut incomplete = Vec::new();
        let files = match std::fs::read_dir(&path) {
            Ok(files) => files,
            Err(_) => continue,
        };
        for file in files.flatten() {
            let name = file.file_name();
            let Some(name) = name.to_str() else { continue };
            if let Some(ep) = parse_ep_mp4(name) {
                if indexed_episode_file(&index, video_id, ep) { continue; }
                let episode_path = file.path();
                if mp4_complete_plain(&episode_path) {
                    let size = std::fs::metadata(&episode_path).map(|meta| meta.len()).unwrap_or(0);
                    let title = index.get(&video_id).map(|video| video.title.clone()).unwrap_or_default();
                    let video = entry(&mut index, video_id, &title);
                    let rec = video.episodes.entry(ep).or_insert_with(|| EpisodeDownload {
                        ep, path: String::new(), size: 0, downloaded: false, merged_into: None, downloaded_at: None,
                    });
                    rec.path = episode_path.to_string_lossy().into_owned();
                    rec.size = size;
                    rec.downloaded_at = Some(now());
                    index_changed = true;
                } else if episode_path.is_file() {
                    incomplete.push(ep);
                }
            } else if let Some(ep) = parse_parts_dir(name) {
                if file.path().is_dir() && !indexed_episode_file(&index, video_id, ep) && !incomplete.contains(&ep) {
                    incomplete.push(ep);
                }
            }
        }
        if !incomplete.is_empty() {
            incomplete.sort_unstable();
            let title = index.get(&video_id).map(|video| video.title.clone()).unwrap_or_default();
            let before: Vec<u32> = tasks.iter().find(|task| task.video_id == video_id).map(|task| task.eps.clone()).unwrap_or_default();
            ensure_paused_download_task(&mut tasks, video_id, &title, &incomplete);
            let after: Vec<u32> = tasks.iter().find(|task| task.video_id == video_id).map(|task| task.eps.clone()).unwrap_or_default();
            if before != after { tasks_changed = true; }
        }
    }
    if index_changed { save_index(app, &index)?; }
    if tasks_changed { save_tasks(app, &tasks)?; }
    Ok(())
}

fn clear_episode_partials(dir: &Path, ep: u32) {
    let _ = std::fs::remove_file(dir.join(format!("ep_{ep}.mp4")));
    let _ = std::fs::remove_dir_all(dir.join(format!("parts_{ep}")));
}

fn drop_task_partials(app: &AppHandle, task: &DownloadTaskRecord) {
    if task.kind != "download" { return; }
    let Ok(dir) = root(app).map(|root| root.join(task.video_id.to_string())) else { return };
    for ep in &task.eps {
        if !episode_complete(app, task.video_id, *ep) {
            clear_episode_partials(&dir, *ep);
        }
    }
}

fn entry<'a>(index: &'a mut Index, video_id: i64, title: &str) -> &'a mut VideoDownloads {
    index.entry(video_id).or_insert_with(|| VideoDownloads {
        video_id,
        title: title.to_string(),
        source_id: crate::source::active_source_id(),
        episodes: BTreeMap::new(),
        merged: Vec::new(),
    })
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn slug(title: &str) -> String {
    let s: String = title.chars().filter(|c| !matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')).take(40).collect();
    let s = s.trim().to_string();
    if s.is_empty() { "video".into() } else { s }
}

// ---------- ffmpeg ----------

fn existing_file(path: PathBuf) -> Option<PathBuf> {
    path.is_file().then_some(path)
}

fn maps_pathname(line: &str) -> Option<&str> {
    let mut fields = line.splitn(6, char::is_whitespace);
    for _ in 0..5 { fields.next()?; }
    let path = fields.next()?.trim();
    if path.is_empty() || path.starts_with('[') { None } else { Some(path) }
}

fn push_ffmpeg_candidates(dir: &Path, out: &mut Vec<PathBuf>) {
    out.push(dir.join("libffmpeg.so"));
    out.push(dir.join("ffmpeg"));
    out.push(dir.join("ffmpeg.exe"));
    out.push(dir.join("bin/ffmpeg"));
    out.push(dir.join("bin/ffmpeg.exe"));
}

fn android_abi_dirs() -> &'static [&'static str] {
    // 安装后的 nativeLibraryDir 使用 arm64/arm，APK 内目录名才是 arm64-v8a。
    &["arm64", "arm", "arm64-v8a", "armeabi-v7a", "x86_64", "x86"]
}

fn ffmpeg_command(path: &Path) -> Command {
    let mut cmd = Command::new(path);
    // Android 预编译 ffmpeg 动态依赖 libc++_shared.so，且没有 $ORIGIN RUNPATH。
    if let Some(dir) = path.parent() {
        let mut paths = vec![dir.to_path_buf()];
        if let Some(existing) = std::env::var_os("LD_LIBRARY_PATH") {
            paths.extend(std::env::split_paths(&existing));
        }
        if let Ok(joined) = std::env::join_paths(paths) {
            cmd.env("LD_LIBRARY_PATH", joined);
        }
    }
    cmd
}

fn locate_ffmpeg(app: &AppHandle) -> Option<PathBuf> {
    if let Ok(p) = std::env::var("HG_FFMPEG") {
        if let Some(found) = existing_file(PathBuf::from(p)) { return Some(found); }
    }
    let mut cands = Vec::new();
    if let Ok(dir) = app.path().resource_dir() {
        push_ffmpeg_candidates(&dir, &mut cands);
        if let Some(parent) = dir.parent() {
            push_ffmpeg_candidates(parent, &mut cands);
            push_ffmpeg_candidates(&parent.join("MacOS"), &mut cands);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() { push_ffmpeg_candidates(dir, &mut cands); }
    }
    // Android / HarmonyOS：useLegacyPackaging / compressNativeLibs 解压后，
    // ffmpeg 与本进程已加载的 libpghugx_lib.so 同目录。必须解析 /proc/self/maps：
    // /proc/self/exe 是 app_process，不是本库。
    if let Ok(maps) = std::fs::read_to_string("/proc/self/maps") {
        for line in maps.lines() {
            let Some(path) = maps_pathname(line) else { continue };
            let path = Path::new(path);
            if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                if name == "libpghugx_lib.so" || name == "libhghubx_lib.so" || name == "libffmpeg.so" {
                    if let Some(dir) = path.parent() { push_ffmpeg_candidates(dir, &mut cands); }
                }
            }
            if path.file_name().and_then(|n| n.to_str()) == Some("base.apk") {
                if let Some(install) = path.parent() {
                    for abi in android_abi_dirs() {
                        cands.push(install.join("lib").join(abi).join("libffmpeg.so"));
                    }
                }
            }
        }
    }
    if let Ok(dir) = app.path().app_data_dir() {
        push_ffmpeg_candidates(&dir, &mut cands);
    }
    if let Some(found) = cands.into_iter().find(|c| c.is_file()) { return Some(found); }
    std::env::var_os("PATH").and_then(|p| {
        std::env::split_paths(&p).flat_map(|d| [d.join("ffmpeg"), d.join("ffmpeg.exe")]).find(|c| c.is_file())
    })
}

#[tauri::command]
pub fn download_ffmpeg(app: AppHandle) -> Result<Option<String>, String> {
    let Some(path) = locate_ffmpeg(&app) else { return Ok(None) };
    let out = ffmpeg_command(&path).arg("-version").output().map_err(|e| e.to_string())?;
    if !out.status.success() { return Ok(None); }
    let version = String::from_utf8_lossy(&out.stdout).lines().next().unwrap_or("").to_string();
    if version.is_empty() { return Ok(None); }
    Ok(Some(version))
}

fn looks_like_direct_media_url(url: &str) -> bool {
    let path = url.split(['?', '#']).next().unwrap_or(url).to_ascii_lowercase();
    path.ends_with(".mp4") || path.ends_with(".m4v") || path.ends_with(".webm")
        || path.ends_with(".mov") || path.ends_with(".ogv")
}

fn looks_like_hls_url(url: &str) -> bool {
    crate::media_referer::is_inline_playlist_url(url)
        || url.contains(".m3u8")
        || url.contains(".m3u")
}

fn file_prefix(path: &Path, n: usize) -> Vec<u8> {
    let mut buf = vec![0u8; n];
    let Ok(mut file) = std::fs::File::open(path) else { return Vec::new(); };
    let Ok(read) = file.read(&mut buf) else { return Vec::new(); };
    buf.truncate(read);
    buf
}

fn looks_like_mp4_bytes(bytes: &[u8]) -> bool {
    bytes.len() >= 8 && matches!(&bytes[4..8], b"ftyp" | b"styp" | b"moof" | b"moov" | b"sidx" | b"free" | b"mdat")
}

fn looks_like_mpeg_ts(bytes: &[u8]) -> bool {
    if bytes.len() < 376 || bytes[0] != 0x47 {
        return false;
    }
    let packets = (bytes.len() / 188).min(5);
    (1..packets).all(|index| bytes[index * 188] == 0x47)
}

fn looks_like_plain_hls_part(bytes: &[u8]) -> bool {
    looks_like_mpeg_ts(bytes) || looks_like_mp4_bytes(bytes)
}

fn parts_look_like_fmp4(parts: &[PathBuf]) -> bool {
    parts.iter().any(|path| {
        path.file_name().and_then(|name| name.to_str()).is_some_and(|name| name.starts_with("init_"))
            || looks_like_mp4_bytes(&file_prefix(path, 12))
    })
}

fn concat_part_files(parts: &[PathBuf], output: &Path) -> Result<(), String> {
    let mut out = std::fs::File::create(output).map_err(|e| e.to_string())?;
    for part in parts {
        let mut input = std::fs::File::open(part).map_err(|e| e.to_string())?;
        std::io::copy(&mut input, &mut out).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn remux_copy(ffmpeg: &Path, input: &Path, output: &Path) -> Result<(), String> {
    let status = ffmpeg_command(ffmpeg)
        .args(["-y", "-i"])
        .arg(input)
        .args(["-c", "copy", "-movflags", "+faststart"])
        .arg(output)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|e| e.to_string())?;
    if !status.success() || !output.is_file() {
        return Err(i18n_err::key("error.downloadMergeFailed"));
    }
    Ok(())
}

fn assemble_hls_episode(ffmpeg: &Path, parts: &[PathBuf], dest: &Path, progress: &Channel<DownloadProgress>) -> Result<(), String> {
    let parent = dest.parent().unwrap_or_else(|| Path::new("."));
    let fmp4 = parts_look_like_fmp4(parts);
    let joined = parent.join(if fmp4 { "joined.mp4" } else { "joined.ts" });
    let result = if fmp4 {
        concat_part_files(parts, &joined).and_then(|_| remux_copy(ffmpeg, &joined, dest))
    } else {
        match run_ffmpeg_concat(ffmpeg, parts, dest, progress) {
            Ok(()) => Ok(()),
            Err(_) => concat_part_files(parts, &joined).and_then(|_| remux_copy(ffmpeg, &joined, dest)),
        }
    };
    let _ = std::fs::remove_file(&joined);
    result
}

fn run_ffmpeg_concat(ffmpeg: &Path, inputs: &[PathBuf], output: &Path, progress: &Channel<DownloadProgress>) -> Result<(), String> {
    let list_dir = inputs.first().and_then(|path| path.parent()).map(Path::to_path_buf).unwrap_or_else(std::env::temp_dir);
    let list = list_dir.join(format!("pghugx-concat-{}-{}.txt", std::process::id(), now()));
    let mut body = String::new();
    for p in inputs {
        body.push_str(&format!("file '{}'\n", p.to_string_lossy().replace('\'', "'\\''")));
    }
    std::fs::write(&list, body).map_err(|e| e.to_string())?;
    let mut child = ffmpeg_command(ffmpeg)
        .args(["-y", "-f", "concat", "-safe", "0", "-i"])
        .arg(&list)
        .args(["-c", "copy", "-progress", "pipe:1", "-nostats"])
        .arg(output)
        .stdout(Stdio::piped()).stderr(Stdio::null())
        .spawn().map_err(|e| e.to_string())?;
    if let Some(mut so) = child.stdout.take() {
        use std::io::{BufRead, BufReader};
        for line in BufReader::new(&mut so).lines() {
            let Ok(line) = line else { break };
            if let Some(v) = line.strip_prefix("out_time_ms=") {
                if let Ok(ms) = v.parse::<u64>() {
                    let _ = progress.send(progress_episode("merge", None, 0, 0, Some(ms as f64 / 1000.0)));
                }
            }
        }
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    let _ = std::fs::remove_file(&list);
    if !status.success() { return Err(i18n_err::key("error.downloadMergeFailed")); }
    Ok(())
}

fn ffmpeg_input_stderr(ffmpeg: &Path, input: &Path) -> Result<String, String> {
    let out = ffmpeg_command(ffmpeg)
        .args(["-hide_banner", "-i"])
        .arg(input)
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| e.to_string())?;
    Ok(String::from_utf8_lossy(&out.stderr).into_owned())
}

fn stream_sig_token(line: &str, marker: &str) -> Option<String> {
    let rest = line.split(marker).nth(1)?.trim();
    let codec = rest.split(',').next()?.trim();
    let mut parts = vec![codec.to_string()];
    for piece in rest.split(',') {
        let piece = piece.trim();
        if piece.contains('x') && piece.chars().any(|c| c.is_ascii_digit()) && !piece.contains("kb/s") {
            parts.push(piece.to_string());
        } else if piece.ends_with(" fps") || piece.ends_with(" tbn") || piece.ends_with(" Hz")
            || piece == "mono" || piece == "stereo" || piece.ends_with(" channels")
        {
            parts.push(piece.to_string());
        }
    }
    Some(parts.join("|"))
}

fn probe_concat_signature(ffmpeg: &Path, input: &Path) -> Result<String, String> {
    let text = ffmpeg_input_stderr(ffmpeg, input)?;
    let mut video = None;
    let mut audio = None;
    for line in text.lines() {
        if video.is_none() {
            video = stream_sig_token(line, "Video:");
        }
        if audio.is_none() {
            audio = stream_sig_token(line, "Audio:");
        }
    }
    let Some(video) = video else {
        return Err(i18n_err::key("error.downloadMergeFailed"));
    };
    Ok(format!("{video}||{}", audio.unwrap_or_default()))
}

fn merge_inputs_copy_compatible(ffmpeg: &Path, inputs: &[PathBuf]) -> bool {
    let mut first: Option<String> = None;
    for input in inputs {
        let Ok(sig) = probe_concat_signature(ffmpeg, input) else { return false };
        match &first {
            None => first = Some(sig),
            Some(prev) if prev != &sig => return false,
            Some(_) => {}
        }
    }
    true
}

fn normalize_merge_input(ffmpeg: &Path, input: &Path, output: &Path) -> Result<(), String> {
    let status = ffmpeg_command(ffmpeg)
        .args(["-y", "-i"])
        .arg(input)
        .args([
            "-map", "0:v:0", "-map", "0:a:0?",
            "-c:v", "copy", "-c:a", "aac", "-b:a", "128k", "-ar", "44100", "-ac", "2",
            "-video_track_timescale", "90000",
        ])
        .arg(output)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|e| e.to_string())?;
    if !status.success() || !output.is_file() {
        return Err(i18n_err::key("error.downloadMergeFailed"));
    }
    Ok(())
}

/// 读取含视频流的文件时长（秒）。
fn probe_duration(ffmpeg: &Path, input: &Path) -> Option<f64> {
    let text = ffmpeg_input_stderr(ffmpeg, input).ok()?;
    if !text.contains("Video:") { return None; }
    let raw = text.split("Duration: ").nth(1)?.split(',').next()?.trim();
    let mut parts = raw.split(':').map(|part| part.parse::<f64>().ok());
    let secs = parts.next()?? * 3600.0 + parts.next()?? * 60.0 + parts.next()??;
    (secs > 0.0).then_some(secs)
}

/// concat 中途读坏后续输入时仍可能返回成功，删除单集前必须核对成片时长。
fn verify_merged_duration(ffmpeg: &Path, inputs: &[PathBuf], output: &Path) -> Result<(), String> {
    let failed = || i18n_err::key("error.downloadMergeVerifyFailed");
    if !mp4_complete_plain(output) { return Err(failed()); }
    let actual = probe_duration(ffmpeg, output).ok_or_else(failed)?;
    let durations = inputs.iter().map(|input| probe_duration(ffmpeg, input)).collect::<Option<Vec<f64>>>().ok_or_else(failed)?;
    let expected: f64 = durations.iter().sum();
    let shortest = durations.iter().copied().fold(f64::INFINITY, f64::min);
    // 容差小于最短一段，丢掉任何一集都能发现。
    let tolerance = (1.0 + 0.1 * inputs.len() as f64).min(shortest * 0.5).max(0.5);
    if actual + tolerance < expected { return Err(failed()); }
    Ok(())
}

fn run_ffmpeg_merge_concat(ffmpeg: &Path, inputs: &[PathBuf], output: &Path, work_dir: &Path, progress: &Channel<DownloadProgress>) -> Result<(), String> {
    if inputs.len() < 2 || merge_inputs_copy_compatible(ffmpeg, inputs) {
        return run_ffmpeg_concat(ffmpeg, inputs, output, progress);
    }
    // Android 应用进程的系统临时目录不可写，临时文件放在应用下载目录。
    let tmp = work_dir.join(format!("pghugx-merge-norm-{}-{}", std::process::id(), now()));
    std::fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
    let mut normalized = Vec::with_capacity(inputs.len());
    let result = (|| {
        for (idx, input) in inputs.iter().enumerate() {
            let dest = tmp.join(format!("n{idx}.mp4"));
            normalize_merge_input(ffmpeg, input, &dest)?;
            normalized.push(dest);
            let _ = progress.send(progress_episode("merge", None, (idx as u32) + 1, inputs.len() as u32, None));
        }
        run_ffmpeg_concat(ffmpeg, &normalized, output, progress)
    })();
    let _ = std::fs::remove_dir_all(&tmp);
    result
}

// ---------- HTTP（走共享 DNS 固定 + 代理路由） ----------

fn apply_download_headers(mut req: reqwest::RequestBuilder, headers: &serde_json::Map<String, Value>) -> reqwest::RequestBuilder {
    for (k, v) in headers {
        if let Some(s) = v.as_str() { req = req.header(k.as_str(), s); }
    }
    req
}

async fn classify_download_response(
    url: &str,
    resp: reqwest::Response,
) -> Result<reqwest::Response, (bool, Option<std::time::Duration>, String)> {
    let status = resp.status();
    let code = status.as_u16();
    throttle::log_status(url, code);
    if status.is_success() || code == 416 {
        return Ok(resp);
    }
    let headers = resp.headers().clone();
    let retry_after = throttle::parse_retry_after(&headers);
    if throttle::is_cf_challenge(code, &headers, None) {
        return Err((false, None, i18n_err::fmt1("error.downloadHttpStatus", &status.to_string())));
    }
    if code == 403 && retry_after.is_none() {
        let body = resp.bytes().await.unwrap_or_default();
        if throttle::is_cf_challenge(code, &headers, Some(&body)) {
            return Err((false, None, i18n_err::fmt1("error.downloadHttpStatus", &status.to_string())));
        }
        return Err((false, None, i18n_err::fmt1("error.downloadHttpStatus", &status.to_string())));
    }
    if throttle::is_rate_limited_status(code, &headers, None) {
        return Err((true, retry_after, throttle::rate_limited_error()));
    }
    Err((false, None, i18n_err::fmt1("error.downloadHttpStatus", &status.to_string())))
}

async fn get_download_bytes(url: &str, headers: &serde_json::Map<String, Value>, ctx: &throttle::DownloadHttpCtx<'_>) -> Result<Vec<u8>, String> {
    if let Some(bytes) = crate::media_referer::resolve_inline_key(url) {
        return Ok(bytes.as_ref().clone());
    }
    if crate::media_referer::is_inline_playlist_url(url) {
        let (text, _) = crate::media_referer::resolve_inline_playlist(url)
            .ok_or_else(|| i18n_err::key("error.downloadNoPlayUrl"))?;
        return Ok(text.as_bytes().to_vec());
    }
    get_bytes(url, headers, ctx).await
}

async fn get_bytes(url: &str, headers: &serde_json::Map<String, Value>, ctx: &throttle::DownloadHttpCtx<'_>) -> Result<Vec<u8>, String> {
    let mut last_err = throttle::rate_limited_error();
    for attempt in 0..throttle::media_attempts() {
        check_paused(ctx.video_id)?;
        let _permit = throttle::acquire_download(url, ctx).await?;
        let (_, client) = crate::net::client_for_dns(url, false).await?;
        let req = apply_download_headers(client.get(url), headers);
        let resp = req.send().await.map_err(|e| e.to_string())?;
        match classify_download_response(url, resp).await {
            Ok(resp) => {
                let bytes = resp.bytes().await.map(|b| b.to_vec()).map_err(|e| e.to_string())?;
                throttle::note_success(url);
                return Ok(bytes);
            }
            Err((true, retry_after, err)) => {
                last_err = err;
                let wait = throttle::media_backoff(attempt, retry_after);
                throttle::note_rate_limit(url, wait);
                if attempt + 1 < throttle::media_attempts() {
                    throttle::wait_rate_limit(ctx, wait).await?;
                }
            }
            Err((false, _, err)) => return Err(err),
        }
    }
    Err(last_err)
}

async fn stream_to_file(url: &str, headers: &serde_json::Map<String, Value>, dest: &Path, video_id: i64, ep: u32, progress: &Channel<DownloadProgress>, resume: bool) -> Result<u64, String> {
    check_paused(video_id)?;
    let mut last_err = throttle::rate_limited_error();
    let mut resume_now = resume;
    for attempt in 0..throttle::media_attempts() {
        check_paused(video_id)?;
        let existing = if resume_now {
            std::fs::metadata(dest).ok().map(|m| m.len()).unwrap_or(0)
        } else { 0 };
        let percent = None;
        let ctx = throttle::DownloadHttpCtx { video_id, ep, done: 0, total: 0, percent, progress };
        let _permit = throttle::acquire_download(url, &ctx).await?;
        let (_, client) = crate::net::client_for_dns(url, false).await?;
        let mut req = apply_download_headers(client.get(url), headers);
        if existing > 0 {
            req = req.header("Range", format!("bytes={existing}-"));
        }
        let mut resp = req.send().await.map_err(|e| e.to_string())?;
        let status = resp.status();
        if status.as_u16() == 416 && existing > 0 {
            throttle::note_success(url);
            return Ok(existing);
        }
        if !status.is_success() {
            match classify_download_response(url, resp).await {
                Err((true, retry_after, err)) => {
                    last_err = err;
                    let wait = throttle::media_backoff(attempt, retry_after);
                    throttle::note_rate_limit(url, wait);
                    resume_now = true;
                    if attempt + 1 < throttle::media_attempts() {
                        throttle::wait_rate_limit(&ctx, wait).await?;
                    }
                    continue;
                }
                Err((false, _, err)) => return Err(err),
                Ok(_) => return Err(i18n_err::fmt1("error.downloadHttpStatus", &status.to_string())),
            }
        }
        throttle::log_status(url, status.as_u16());
        let partial = status.as_u16() == 206 && existing > 0;
        let remain = resp.content_length().unwrap_or(0);
        let total = if partial { existing + remain } else { remain };
        let mut file = if partial {
            std::fs::OpenOptions::new().append(true).open(dest).map_err(|e| e.to_string())?
        } else {
            std::fs::File::create(dest).map_err(|e| e.to_string())?
        };
        let mut done: u64 = if partial { existing } else { 0 };
        if total > 0 {
            let _ = progress.send(progress_episode("episode", Some(ep), 0, 0, Some((done as f64 / total as f64 * 100.0).min(100.0))));
        }
        let mut stream_rate_limited = false;
        loop {
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    check_paused(video_id)?;
                    use std::io::Write;
                    file.write_all(&chunk).map_err(|e| e.to_string())?;
                    done += chunk.len() as u64;
                    let _ = progress.send(progress_episode(
                        "episode", Some(ep), 0, 0,
                        if total > 0 { Some((done as f64 / total as f64 * 100.0).min(100.0)) } else { None },
                    ));
                }
                Ok(None) => break,
                Err(err) => {
                    let text = err.to_string();
                    if throttle::is_plugin_rate_limit(&text) {
                        stream_rate_limited = true;
                        last_err = throttle::rate_limited_error();
                        break;
                    }
                    return Err(text);
                }
            }
        }
        if stream_rate_limited {
            let wait = throttle::media_backoff(attempt, None);
            throttle::note_rate_limit(url, wait);
            resume_now = true;
            if attempt + 1 < throttle::media_attempts() {
                throttle::wait_rate_limit(&ctx, wait).await?;
            }
            continue;
        }
        throttle::note_success(url);
        return Ok(done);
    }
    Err(last_err)
}

// ---------- HLS ----------

fn resolve_uri(base: &str, uri: &str) -> String {
    if uri.starts_with("http://") || uri.starts_with("https://") { return uri.to_string(); }
    if let Ok(b) = url::Url::parse(base) {
        if let Ok(u) = b.join(uri) { return u.to_string(); }
    }
    uri.to_string()
}

fn parse_attr(line: &str, key: &str) -> Option<String> {
    let rest = line.split_once(':').map(|(_, rest)| rest).unwrap_or(line);
    let mut quoted = false;
    let mut start = 0usize;
    let mut attrs = Vec::new();
    for (i, ch) in rest.char_indices() {
        if ch == '"' { quoted = !quoted; }
        if ch == ',' && !quoted {
            attrs.push(&rest[start..i]);
            start = i + 1;
        }
    }
    attrs.push(&rest[start..]);
    for attr in attrs {
        let Some((name, value)) = attr.split_once('=') else { continue; };
        if name.trim().eq_ignore_ascii_case(key) {
            return Some(value.trim().trim_matches('"').to_string());
        }
    }
    None
}

fn decrypt_aes128_cbc(data: &mut Vec<u8>, key: &[u8], iv: &[u8; 16]) {
    if key.len() != 16 || data.len() % 16 != 0 { return; }
    let cipher = Aes128::new(GenericArray::from_slice(key));
    let mut prev = *iv;
    for block in data.chunks_mut(16) {
        let mut cur = [0u8; 16];
        cur.copy_from_slice(block);
        cipher.decrypt_block(GenericArray::from_mut_slice(block));
        for i in 0..16 { block[i] ^= prev[i]; }
        prev.copy_from_slice(&cur);
    }
    // 去 PKCS#7 填充（仅当合法时）
    if let Some(&pad) = data.last() {
        let pad = pad as usize;
        if pad > 0 && pad <= 16 && data.len() >= pad && data[data.len() - pad..].iter().all(|&b| b as usize == pad) {
            data.truncate(data.len() - pad);
        }
    }
}

fn decrypt_failed() -> String {
    i18n_err::key("error.downloadDecryptFailed")
}

fn mp4_box_header(bytes: &[u8], off: usize, end: usize) -> Option<(usize, [u8; 4], usize)> {
    if off + 8 > end || end > bytes.len() {
        return None;
    }
    let size32 = u32::from_be_bytes(bytes[off..off + 4].try_into().ok()?);
    let kind = [bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]];
    let (hdr, size) = if size32 == 1 {
        if off + 16 > end {
            return None;
        }
        (16usize, u64::from_be_bytes(bytes[off + 8..off + 16].try_into().ok()?) as usize)
    } else if size32 == 0 {
        (8usize, end.saturating_sub(off))
    } else {
        (8usize, size32 as usize)
    };
    if size < hdr || off.checked_add(size)? > end {
        return None;
    }
    Some((hdr, kind, size))
}

fn mp4_range_has_cenc(bytes: &[u8], start: usize, end: usize, depth: u32) -> bool {
    if depth > 16 {
        return false;
    }
    let mut off = start;
    while let Some((hdr, kind, size)) = mp4_box_header(bytes, off, end) {
        if matches!(&kind, b"encv" | b"enca" | b"sinf" | b"senc") {
            return true;
        }
        let child_start = if &kind == b"stsd" {
            off + hdr + 8
        } else if matches!(
            &kind,
            b"moov" | b"trak" | b"mdia" | b"minf" | b"stbl" | b"moof" | b"traf" | b"edts" | b"mvex" | b"stsd"
        ) {
            off + hdr
        } else {
            off + size
        };
        if child_start < off + size && mp4_range_has_cenc(bytes, child_start, off + size, depth + 1) {
            return true;
        }
        off += size;
    }
    false
}

fn mp4_has_cenc_boxes(bytes: &[u8]) -> bool {
    mp4_range_has_cenc(bytes, 0, bytes.len(), 0)
}

async fn apply_playlist_decrypt(bytes: Vec<u8>, plan: Option<&Arc<StreamDecryptPlan>>) -> Result<Vec<u8>, String> {
    let Some(pipe) = plan.and_then(|p| p.playlist_bytes.clone()) else { return Ok(bytes) };
    if bytes.len() <= 64 * 1024 {
        let (out, _) = pipe.transform_full(bytes, crate::media_unwrap::MAX_PLAYLIST_UNWRAP_BYTES, true).map_err(|_| decrypt_failed())?;
        return Ok(out);
    }
    tokio::task::spawn_blocking(move || {
        pipe.transform_full(bytes, crate::media_unwrap::MAX_PLAYLIST_UNWRAP_BYTES, true).map(|(out, _)| out)
    })
    .await
    .map_err(|_| decrypt_failed())?
    .map_err(|_| decrypt_failed())
}

async fn unwrap_download_bytes(url: &str, bytes: Vec<u8>) -> Result<Vec<u8>, String> {
    crate::media_unwrap::decode_segment_response(
        url,
        None,
        bytes,
        crate::source::commands::active_hls_unwrap(),
    )
    .await
    .map(|(out, _)| out)
    .map_err(|_| decrypt_failed())
}

async fn apply_segment_bytes(bytes: Vec<u8>, plan: Option<&Arc<StreamDecryptPlan>>) -> Result<Vec<u8>, String> {
    let Some(plan) = plan.filter(|p| p.segment_bytes.is_some()) else { return Ok(bytes) };
    crate::media_decrypt::decrypt_segment_bytes_async(bytes, Arc::clone(plan))
        .await
        .map_err(|_| decrypt_failed())
}

async fn apply_mp4_cenc(bytes: Vec<u8>, plan: Option<&Arc<StreamDecryptPlan>>) -> Result<Vec<u8>, String> {
    let Some(plan) = plan.filter(|p| p.mp4_cenc.is_some()) else { return Ok(bytes) };
    crate::media_decrypt::decrypt_mp4_cenc_async(bytes, Arc::clone(plan))
        .await
        .map_err(|_| decrypt_failed())
}

async fn write_plain_mp4(path: &Path, bytes: Vec<u8>) -> Result<(), String> {
    let tmp = path.with_extension("mp4.decrypting");
    std::fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

async fn write_decrypted_mp4(path: &Path, plan: Option<&Arc<StreamDecryptPlan>>, bytes_already_applied: bool) -> Result<(), String> {
    let mut bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    if !bytes_already_applied {
        bytes = apply_segment_bytes(bytes, plan).await?;
    }
    if mp4_has_cenc_boxes(&bytes) {
        if plan.is_none_or(|p| p.mp4_cenc.is_none()) {
            return Err(decrypt_failed());
        }
        bytes = apply_mp4_cenc(bytes, plan).await?;
        if mp4_has_cenc_boxes(&bytes) {
            return Err(decrypt_failed());
        }
        return write_plain_mp4(path, bytes).await;
    }
    if !bytes_already_applied {
        write_plain_mp4(path, bytes).await?;
    }
    Ok(())
}

async fn decrypt_joined_fmp4(path: &Path, plan: Option<&Arc<StreamDecryptPlan>>) -> Result<(), String> {
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    if !mp4_has_cenc_boxes(&bytes) {
        return Ok(());
    }
    if plan.is_none_or(|p| p.mp4_cenc.is_none()) {
        return Err(decrypt_failed());
    }
    let out = apply_mp4_cenc(bytes, plan).await?;
    if mp4_has_cenc_boxes(&out) {
        return Err(decrypt_failed());
    }
    write_plain_mp4(path, out).await
}

async fn clear_local_episode(state: &Api, video_id: i64, ep: u32, path: &Path) -> Result<(), String> {
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    if !mp4_has_cenc_boxes(&bytes) {
        return Ok(());
    }
    let (_, _, plan) = resolve_play(state, video_id, ep, None, None).await?;
    write_decrypted_mp4(path, plan.as_ref(), true).await
}

async fn fetch_playlist(url: &str, headers: &serde_json::Map<String, Value>, plan: Option<&Arc<StreamDecryptPlan>>, ctx: &throttle::DownloadHttpCtx<'_>) -> Result<(String, String), String> {
    if crate::media_referer::is_inline_playlist_url(url) {
        let (text, base) = crate::media_referer::resolve_inline_playlist(url)
            .ok_or_else(|| i18n_err::key("error.downloadNoPlayUrl"))?;
        let base = base.filter(|value| !value.is_empty()).unwrap_or_else(|| url.to_string());
        return Ok((text.as_str().to_string(), base));
    }
    let raw = get_download_bytes(url, headers, ctx).await?;
    let transformed = apply_playlist_decrypt(raw, plan).await?;
    let text = crate::media_unwrap::decode_playlist_response(
        url,
        None,
        transformed,
        crate::source::commands::active_hls_unwrap(),
    )
    .await
    .map_err(|_| decrypt_failed())?;
    Ok((text, url.to_string()))
}

async fn download_hls(url: &str, headers: &serde_json::Map<String, Value>, parts_dir: &Path, video_id: i64, ep: u32, progress: &Channel<DownloadProgress>, plan: Option<&Arc<StreamDecryptPlan>>, resume: bool) -> Result<Vec<PathBuf>, String> {
    check_paused(video_id)?;
    if !resume {
        let _ = std::fs::remove_dir_all(parts_dir);
    }
    std::fs::create_dir_all(parts_dir).map_err(|e| e.to_string())?;
    let ctx = throttle::DownloadHttpCtx { video_id, ep, done: 0, total: 0, percent: Some(0.0), progress };
    let (text, playlist_base) = fetch_playlist(url, headers, plan, &ctx).await?;
    // 主清单：选最高分辨率变体
    let mut variant: Option<(u32, String)> = None;
    let mut lines = text.lines().peekable();
    while let Some(line) = lines.next() {
        if line.starts_with("#EXT-X-STREAM-INF") {
            let area = parse_attr(line, "RESOLUTION").and_then(|r| {
                let (w, h) = r.split_once('x')?;
                Some(w.parse::<u32>().ok()? * h.parse::<u32>().ok()?)
            }).unwrap_or(0);
            if let Some(next) = lines.peek().cloned() {
                if !next.starts_with('#') {
                    if variant.as_ref().map(|(a, _)| area > *a).unwrap_or(true) {
                        variant = Some((area, resolve_uri(&playlist_base, next.trim())));
                    }
                    lines.next();
                }
            }
        }
    }
    let playlist_url = variant.map(|(_, u)| u).unwrap_or_else(|| url.to_string());
    let (text, media_base) = fetch_playlist(&playlist_url, headers, plan, &ctx).await?;

    let mut key: Option<Vec<u8>> = None;
    let mut iv: Option<[u8; 16]> = None;
    let mut seq: u64 = 0;
    let mut parts: Vec<(bool, String, Option<Vec<u8>>, Option<[u8; 16]>, u64)> = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with("#EXT-X-MEDIA-SEQUENCE:") {
            seq = line.trim_start_matches("#EXT-X-MEDIA-SEQUENCE:").parse().unwrap_or(0);
        } else if line.starts_with("#EXT-X-KEY:") {
            let method = parse_attr(line, "METHOD").unwrap_or_default();
            if method.eq_ignore_ascii_case("NONE") {
                key = None;
                iv = None;
            } else if method.eq_ignore_ascii_case("AES-128") {
                if let Some(uri) = parse_attr(line, "URI") {
                    key = Some(get_download_bytes(&resolve_uri(&media_base, &uri), headers, &ctx).await?);
                }
                iv = parse_attr(line, "IV").and_then(|v| {
                    let hex = v.trim_start_matches("0x");
                    let mut b = [0u8; 16];
                    if hex.len() == 32 {
                        for i in 0..16 { b[i] = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).ok()?; }
                        Some(b)
                    } else { None }
                });
            }
        } else if line.starts_with("#EXT-X-MAP:") {
            if let Some(uri) = parse_attr(line, "URI") {
                parts.push((true, resolve_uri(&media_base, &uri), key.clone(), iv, seq));
            }
        } else if !line.is_empty() && !line.starts_with('#') {
            parts.push((false, resolve_uri(&media_base, line), key.clone(), iv, seq));
            seq += 1;
        }
    }
    if parts.is_empty() { return Err(i18n_err::key("error.downloadNoSegments")); }
    let mut resume_parts = resume;
    if resume_parts && plan.is_some_and(|item| item.mp4_cenc.is_some()) {
        // 旧分片可能已按分片做了半截 CENC，不能和整段一次解密混用。
        let _ = std::fs::remove_dir_all(parts_dir);
        std::fs::create_dir_all(parts_dir).map_err(|e| e.to_string())?;
        resume_parts = false;
    }
    if resume_parts && parts.iter().any(|(is_map, _, _, _, _)| *is_map) {
        let has_init = std::fs::read_dir(parts_dir).ok().is_some_and(|entries| {
            entries.filter_map(|entry| entry.ok()).any(|entry| {
                entry.file_name().to_str().is_some_and(|name| name.starts_with("init_"))
            })
        });
        if !has_init {
            let _ = std::fs::remove_dir_all(parts_dir);
            std::fs::create_dir_all(parts_dir).map_err(|e| e.to_string())?;
            resume_parts = false;
        }
    }
    let total = parts.len() as u32;
    let _ = progress.send(progress_episode("episode", Some(ep), 0, total, Some(0.0)));
    let mut out: Vec<PathBuf> = Vec::new();
    for (idx, (is_map, uri, part_key, part_iv, part_seq)) in parts.into_iter().enumerate() {
        check_paused(video_id)?;
        let p = if is_map {
            parts_dir.join(format!("init_{idx}.bin"))
        } else {
            parts_dir.join(format!("seg_{idx:04}.ts"))
        };
        if resume_parts && p.is_file() && std::fs::metadata(&p).map(|m| m.len() > 0).unwrap_or(false) {
            if looks_like_plain_hls_part(&file_prefix(&p, 188 * 5)) {
                out.push(p);
                let done = (idx as u32) + 1;
                let _ = progress.send(progress_episode("episode", Some(ep), done, total, Some(done as f64 / total as f64 * 100.0)));
                continue;
            }
        }
        let mut bytes = unwrap_download_bytes(&uri, get_download_bytes(&uri, headers, &ctx).await?).await?;
        if !looks_like_plain_hls_part(&bytes) {
            if let Some(k) = &part_key {
                let ivv = part_iv.unwrap_or_else(|| {
                    let mut b = [0u8; 16];
                    b[8..].copy_from_slice(&part_seq.to_be_bytes());
                    b
                });
                decrypt_aes128_cbc(&mut bytes, k, &ivv);
            }
        }
        bytes = apply_segment_bytes(bytes, plan).await?;
        std::fs::write(&p, bytes).map_err(|e| e.to_string())?;
        out.push(p);
        let done = (idx as u32) + 1;
        let _ = progress.send(progress_episode("episode", Some(ep), done, total, Some(done as f64 / total as f64 * 100.0)));
    }
    Ok(out)
}

// ---------- 播放地址解析 ----------

async fn resolve_play(
    state: &Api, video_id: i64, ep: u32, quality_id: Option<&str>,
    progress: Option<&Channel<DownloadProgress>>,
) -> Result<(String, serde_json::Map<String, Value>, Option<Arc<StreamDecryptPlan>>), String> {
    let _resolve_gate = throttle::acquire_resolve().await;
    let mut last_err = throttle::rate_limited_error();
    let mut info = None;
    for attempt in 0..throttle::plugin_attempts() {
        check_paused(video_id)?;
        match crate::source::commands::invoke_active_with_interaction(
            "playback", json!({ "id": video_id, "ep": ep }), state.optional_token(), None, false,
        ).await {
            Ok(value) => {
                info = Some(value);
                break;
            }
            Err(err) => {
                if throttle::is_site_verify(&err) || !throttle::is_throttle_failure(&err) {
                    return Err(err);
                }
                last_err = if throttle::is_session_conflict(&err) {
                    throttle::session_conflict_error()
                } else {
                    throttle::rate_limited_error()
                };
                if attempt + 1 < throttle::plugin_attempts() {
                    let wait = throttle::plugin_backoff(attempt, None);
                    if let Some(progress) = progress {
                        let ctx = throttle::DownloadHttpCtx {
                            video_id, ep, done: 0, total: 0, percent: None, progress,
                        };
                        throttle::wait_rate_limit(&ctx, wait).await?;
                    } else {
                        throttle::sleep_interruptible(video_id, wait).await?;
                    }
                }
            }
        }
    }
    let mut info = info.ok_or(last_err)?;
    crate::source::commands::normalize_play_info(&mut info);
    crate::media_referer::register_play_info_media(&mut info);
    let headers = info.get("headers").and_then(|h| h.as_object()).cloned().unwrap_or_default();
    if let Some(qs) = info.get("qualities").and_then(|q| q.as_array()) {
        if let Some(q) = qs.iter().find(|q| quality_id.is_some_and(|id| q.get("id").and_then(|v| v.as_str()) == Some(id))) {
            if let Some(u) = q.get("url").and_then(|v| v.as_str()) {
                let plan = crate::media_referer::lookup_stream_decrypt_plan(u);
                return Ok((u.to_string(), headers, plan));
            }
        }
        // 默认：最高画质（height 优先，bandwidth 次之），跳过自动档
        let mut best: Option<&Value> = None;
        for q in qs {
            if q.get("isAuto").and_then(|v| v.as_bool()).unwrap_or(false) { continue; }
            let better = best.map(|b| {
                let (h, bh) = (q.get("height").and_then(|v| v.as_u64()).unwrap_or(0), b.get("height").and_then(|v| v.as_u64()).unwrap_or(0));
                if h != bh { h > bh } else {
                    q.get("bandwidth").and_then(|v| v.as_u64()).unwrap_or(0) > b.get("bandwidth").and_then(|v| v.as_u64()).unwrap_or(0)
                }
            }).unwrap_or(true);
            if better { best = Some(q); }
        }
        if let Some(q) = best {
            if let Some(u) = q.get("url").and_then(|v| v.as_str()) {
                let plan = crate::media_referer::lookup_stream_decrypt_plan(u);
                return Ok((u.to_string(), headers, plan));
            }
        }
    }
    let url = info.get("streams").and_then(|s| s.get("main")).and_then(|v| v.as_str())
        .or_else(|| info.get("video_url").and_then(|v| v.as_str()))
        .or_else(|| info.get("streams").and_then(|s| s.get("hevc")).and_then(|v| v.as_str()))
        .or_else(|| info.get("video_url_hevc").and_then(|v| v.as_str()))
        .ok_or_else(|| i18n_err::key("error.downloadNoPlayUrl"))?
        .to_string();
    let plan = crate::media_referer::lookup_stream_decrypt_plan(&url);
    Ok((url, headers, plan))
}

// ---------- 命令 ----------

#[tauri::command]
pub fn download_list(app: AppHandle) -> Result<Vec<VideoDownloads>, String> {
    recover_orphan_downloads(&app)?;
    let mut videos: Vec<_> = with_index_lock(|| load_index(&app))?.into_values().collect();
    for video in &mut videos {
        prune_missing_merged(video);
    }
    Ok(videos)
}

async fn download_one_episode(
    state: &Api, ffmpeg: &Path, dir: &Path, video_id: i64, title: &str, ep: u32,
    quality_id: Option<&str>, done: u32, total: u32, resume: bool, app: &AppHandle,
    on_progress: &Channel<DownloadProgress>,
) -> Result<EpisodeDownload, String> {
    let (url, headers, plan) = resolve_play(state, video_id, ep, quality_id, Some(on_progress)).await?;
    let dest = dir.join(format!("ep_{ep}.mp4"));
    let _ = on_progress.send(progress_episode("episode", Some(ep), done, total, Some(0.0)));
    let hls = looks_like_hls_url(&url) || !looks_like_direct_media_url(&url);
    if hls {
        let parts = download_hls(&url, &headers, &dir.join(format!("parts_{ep}")), video_id, ep, on_progress, plan.as_ref(), resume).await?;
        if parts_look_like_fmp4(&parts) {
            let joined = dir.join(format!("joined_{ep}.mp4"));
            concat_part_files(&parts, &joined)?;
            decrypt_joined_fmp4(&joined, plan.as_ref()).await?;
            remux_copy(ffmpeg, &joined, &dest)?;
            let _ = std::fs::remove_file(&joined);
        } else {
            assemble_hls_episode(ffmpeg, &parts, &dest, on_progress)?;
        }
        write_decrypted_mp4(&dest, plan.as_ref(), true).await?;
        let _ = std::fs::remove_dir_all(dir.join(format!("parts_{ep}")));
    } else {
        stream_to_file(&url, &headers, &dest, video_id, ep, on_progress, resume).await?;
        write_decrypted_mp4(&dest, plan.as_ref(), false).await?;
    }
    let size = std::fs::metadata(&dest).map(|m| m.len()).map_err(|e| e.to_string())?;
    let _ = on_progress.send(progress_episode("episode", Some(ep), done + 1, total, Some(100.0)));
    with_index_lock(|| {
        let mut index = load_index(app)?;
        let e = entry(&mut index, video_id, title);
        let rec = e.episodes.entry(ep).or_insert_with(|| EpisodeDownload {
            ep, path: String::new(), size: 0, downloaded: false, merged_into: None, downloaded_at: None,
        });
        rec.path = dest.to_string_lossy().to_string();
        rec.size = size;
        rec.downloaded_at = Some(now());
        let rec = rec.clone();
        save_index(app, &index)?;
        Ok(rec)
    })
}

const DOWNLOAD_EPISODE_ATTEMPTS: u32 = 4;

async fn download_episode_with_retry(
    state: &Api, ffmpeg: &Path, dir: &Path, video_id: i64, title: &str, ep: u32,
    quality_id: Option<&str>, done: u32, total: u32, resume: bool, app: &AppHandle,
    on_progress: &Channel<DownloadProgress>,
) -> Result<EpisodeDownload, String> {
    let mut last_err = decrypt_failed();
    let mut use_resume = resume;
    for attempt in 0..DOWNLOAD_EPISODE_ATTEMPTS {
        match download_one_episode(state, ffmpeg, dir, video_id, title, ep, quality_id, done, total, use_resume, app, on_progress).await {
            Ok(rec) => return Ok(rec),
            Err(err) => {
                if is_paused_error(&err) { return Err(err); }
                last_err = err.clone();
                if throttle::is_throttle_failure(&err) {
                    use_resume = true;
                    if attempt + 1 < DOWNLOAD_EPISODE_ATTEMPTS {
                        let wait = throttle::plugin_backoff(attempt, None);
                        let ctx = throttle::DownloadHttpCtx {
                            video_id, ep, done, total, percent: None, progress: on_progress,
                        };
                        throttle::wait_rate_limit(&ctx, wait).await?;
                    }
                } else {
                    clear_episode_partials(dir, ep);
                    use_resume = false;
                    if attempt + 1 < DOWNLOAD_EPISODE_ATTEMPTS {
                        throttle::sleep_interruptible(video_id, std::time::Duration::from_millis(400 * u64::from(attempt + 1))).await?;
                    }
                }
            }
        }
    }
    Err(last_err)
}

#[tauri::command]
pub async fn download_episodes(
    state: State<'_, Api>, app: AppHandle, video_id: i64, title: String,
    eps: Vec<u32>, quality_id: Option<String>, resume: Option<bool>, source_id: Option<String>,
    episode_concurrency: Option<u32>, on_progress: Channel<DownloadProgress>,
) -> Result<Vec<EpisodeDownload>, String> {
    let source_id = source_id.filter(|id| !id.is_empty());
    let check_source = || match &source_id {
        Some(id) if *id != crate::source::active_source_id() => Err(i18n_err::key("error.downloadSourceMismatch")),
        _ => Ok(()),
    };
    check_source()?;
    pause_flag(video_id).store(false, Ordering::SeqCst);
    let limit = episode_limit(video_id, episode_concurrency.unwrap_or(1));
    limit.store(clamp_episode_concurrency(episode_concurrency.unwrap_or(1)), Ordering::SeqCst);
    let ffmpeg = locate_ffmpeg(&app).ok_or_else(|| i18n_err::key("error.downloadFfmpegMissing"))?;
    let dir = root(&app)?.join(video_id.to_string());
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let total = eps.len() as u32;
    let resume = resume.unwrap_or(false);
    let mut done = 0u32;
    let mut results = Vec::new();
    let mut pending = Vec::new();
    let index = with_index_lock(|| load_index(&app))?;
    for ep in eps {
        if resume {
            if let Some(rec) = index.get(&video_id).and_then(|video| video.episodes.get(&ep)).cloned() {
                if !rec.path.is_empty() && mp4_complete_plain(Path::new(&rec.path)) {
                    done += 1;
                    results.push(rec);
                    continue;
                }
            }
        }
        pending.push(ep);
    }
    let mut waiting: std::collections::VecDeque<u32> = pending.into();
    let mut join = tokio::task::JoinSet::new();
    let session = state.session.clone();
    let quality = quality_id.clone();
    let emit_waiting = |waiting: &std::collections::VecDeque<u32>, active: &[u32], finished: &[EpisodeDownload], done: u32| {
        let mut episodes = Vec::new();
        for rec in finished { episodes.push(DownloadEpisodeProgress { ep: rec.ep, status: "done", percent: Some(100.0) }); }
        for ep in active { episodes.push(DownloadEpisodeProgress { ep: *ep, status: "downloading", percent: None }); }
        for ep in waiting { episodes.push(DownloadEpisodeProgress { ep: *ep, status: "waiting", percent: None }); }
        let _ = on_progress.send(DownloadProgress {
            phase: "episode", ep: active.first().copied(), done, total, percent: None, episodes: Some(episodes),
            wait_reason: throttle::current_wait_reason(video_id),
        });
    };
    let mut active_eps: Vec<u32> = Vec::new();
    let mut paused = false;
    loop {
        if check_paused(video_id).is_err() { paused = true; }
        if !paused {
            check_source()?;
            let cap = clamp_episode_concurrency(limit.load(Ordering::SeqCst)) as usize;
            while join.len() < cap {
                let Some(ep) = waiting.pop_front() else { break };
                active_eps.push(ep);
                let app = app.clone();
                let api = Api::with_session(session.clone());
                let ffmpeg = ffmpeg.clone();
                let dir = dir.clone();
                let title = title.clone();
                let quality = quality.clone();
                let on_progress = on_progress.clone();
                let done_now = done;
                join.spawn(async move {
                    download_episode_with_retry(
                        &api, &ffmpeg, &dir, video_id, &title, ep, quality.as_deref(), done_now, total, resume, &app, &on_progress,
                    ).await.map(|rec| (ep, rec)).map_err(|err| (ep, err))
                });
            }
        }
        emit_waiting(&waiting, &active_eps, &results, done);
        if join.is_empty() { break; }
        match join.join_next().await {
            Some(Ok(Ok((ep, rec)))) => {
                active_eps.retain(|item| *item != ep);
                if let Err(err) = check_source() {
                    join.abort_all();
                    clear_episode_partials(&dir, ep);
                    with_index_lock(|| {
                        let mut index = load_index(&app)?;
                        if let Some(item) = index.get_mut(&video_id).and_then(|video| video.episodes.get_mut(&ep)) {
                            item.path.clear();
                            item.size = 0;
                        }
                        save_index(&app, &index)
                    })?;
                    return Err(err);
                }
                done += 1;
                results.push(rec);
            }
            Some(Ok(Err((ep, err)))) => {
                active_eps.retain(|item| *item != ep);
                if is_paused_error(&err) {
                    paused = true;
                    if !waiting.contains(&ep) { waiting.push_front(ep); }
                    continue;
                }
                join.abort_all();
                return Err(err);
            }
            Some(Err(_)) => {
                if paused || check_paused(video_id).is_err() {
                    paused = true;
                    continue;
                }
                join.abort_all();
                return Err(paused_error());
            }
            None => break,
        }
    }
    if paused || check_paused(video_id).is_err() {
        return Err(paused_error());
    }
    results.sort_by_key(|rec| rec.ep);
    let _ = on_progress.send(progress_episode("done", None, done, total, Some(100.0)));
    Ok(results)
}

#[tauri::command]
pub fn download_pause(video_id: i64) -> Result<(), String> {
    pause_flag(video_id).store(true, Ordering::SeqCst);
    Ok(())
}

#[tauri::command]
pub fn download_set_episode_concurrency(video_id: i64, value: u32) -> Result<u32, String> {
    let next = clamp_episode_concurrency(value);
    episode_limit(video_id, next).store(next, Ordering::SeqCst);
    Ok(next)
}

#[tauri::command]
pub fn download_tasks(app: AppHandle) -> Result<Vec<DownloadTaskRecord>, String> {
    recover_orphan_downloads(&app)?;
    load_tasks(&app)
}

#[tauri::command]
pub fn download_save_task(app: AppHandle, task: DownloadTaskRecord) -> Result<(), String> {
    let mut tasks = load_tasks(&app)?;
    if let Some(existing) = tasks.iter_mut().find(|item| item.id == task.id) {
        *existing = task;
    } else {
        tasks.retain(|item| item.video_id != task.video_id);
        tasks.push(task);
    }
    save_tasks(&app, &tasks)
}

#[tauri::command]
pub fn download_remove_task(app: AppHandle, id: String, drop_partials: bool) -> Result<(), String> {
    let mut tasks = load_tasks(&app)?;
    if drop_partials {
        if let Some(task) = tasks.iter().find(|item| item.id == id).cloned() {
            drop_task_partials(&app, &task);
        }
    }
    tasks.retain(|item| item.id != id);
    save_tasks(&app, &tasks)
}

fn prune_missing_merged(video: &mut VideoDownloads) {
    video.merged.retain(|m| Path::new(&m.path).is_file());
    for rec in video.episodes.values_mut() {
        if rec.merged_into.as_ref().is_some_and(|id| !video.merged.iter().any(|m| m.id == *id)) {
            rec.merged_into = None;
        }
    }
}

fn check_unmerged(e: &VideoDownloads, eps: &[u32]) -> Result<(), String> {
    for ep in eps {
        if let Some(rec) = e.episodes.get(ep) {
            if rec.merged_into.is_some() { return Err(i18n_err::fmt1("error.downloadAlreadyMerged", &ep.to_string())); }
            if rec.path.is_empty() || !Path::new(&rec.path).is_file() { return Err(i18n_err::fmt1("error.downloadEpNotDownloaded", &ep.to_string())); }
        } else {
            return Err(i18n_err::fmt1("error.downloadEpNotDownloaded", &ep.to_string()));
        }
    }
    Ok(())
}

fn do_merge(app: &AppHandle, video_id: i64, title: &str, inputs: Vec<PathBuf>, eps: Vec<u32>, verify: bool, on_progress: &Channel<DownloadProgress>) -> Result<MergedFile, String> {
    let ffmpeg = locate_ffmpeg(app).ok_or_else(|| i18n_err::key("error.downloadFfmpegMissing"))?;
    let custom = custom_merge_dir(app).is_some();
    let dir = merged_output_dir(app, video_id)?;
    let work_dir = root(app)?.join(video_id.to_string());
    std::fs::create_dir_all(&work_dir).map_err(|e| e.to_string())?;
    let id = format!("m{}", now());
    let mut output = merged_output_path(&dir, title, &eps, video_id, custom);
    if verify {
        if output.exists() {
            let name = output.file_name().map(|name| name.to_os_string()).unwrap_or_default();
            output = unique_merged_dest(&dir, &name, video_id);
        }
        let tmp = dir.join(format!(".pghugx-merge-{video_id}.mp4"));
        let result = run_ffmpeg_merge_concat(&ffmpeg, &inputs, &tmp, &work_dir, on_progress)
            .and_then(|_| verify_merged_duration(&ffmpeg, &inputs, &tmp))
            .and_then(|_| std::fs::rename(&tmp, &output).map_err(|e| e.to_string()));
        if let Err(err) = result {
            let _ = std::fs::remove_file(&tmp);
            return Err(err);
        }
    } else {
        run_ffmpeg_merge_concat(&ffmpeg, &inputs, &output, &work_dir, on_progress)?;
    }
    let size = std::fs::metadata(&output).map(|m| m.len()).map_err(|e| e.to_string())?;
    let merged = MergedFile { id: id.clone(), path: output.to_string_lossy().to_string(), eps: eps.clone(), size, created_at: now() };
    with_index_lock(|| {
        let mut index = load_index(app)?;
        let e = entry(&mut index, video_id, title);
        prune_missing_merged(e);
        for ep in &eps {
            if let Some(rec) = e.episodes.get_mut(ep) { rec.merged_into = Some(id.clone()); }
        }
        e.merged.push(merged.clone());
        save_index(app, &index)?;
        Ok(merged)
    })
}

async fn clear_episode_paths(state: &Api, app: &AppHandle, video_id: i64, title: &str, eps: &[u32], paths: &mut [PathBuf]) -> Result<(), String> {
    let ffmpeg = locate_ffmpeg(app).ok_or_else(|| i18n_err::key("error.downloadFfmpegMissing"))?;
    let dir = root(app)?.join(video_id.to_string());
    for (ep, path) in eps.iter().zip(paths.iter_mut()) {
        if clear_local_episode(state, video_id, *ep, path).await.is_ok() {
            continue;
        }
        clear_episode_partials(&dir, *ep);
        let rec = download_episode_with_retry(
            state, &ffmpeg, &dir, video_id, title, *ep, None, 0, 1, false, app, &Channel::new(|_| Ok(())),
        ).await?;
        *path = PathBuf::from(rec.path);
        clear_local_episode(state, video_id, *ep, path).await?;
    }
    Ok(())
}

#[tauri::command]
pub async fn download_merge(state: State<'_, Api>, app: AppHandle, video_id: i64, title: String, eps: Vec<u32>, verify: Option<bool>, on_progress: Channel<DownloadProgress>) -> Result<MergedFile, String> {
    if eps.is_empty() { return Err(i18n_err::key("error.downloadNoSelection")); }
    let mut index = with_index_lock(|| load_index(&app))?;
    let e = entry(&mut index, video_id, &title);
    prune_missing_merged(e);
    check_unmerged(e, &eps)?;
    let mut inputs: Vec<PathBuf> = eps.iter().map(|ep| PathBuf::from(&e.episodes[ep].path)).collect();
    drop(index);
    clear_episode_paths(&state, &app, video_id, &title, &eps, &mut inputs).await?;
    do_merge(&app, video_id, &title, inputs, eps, verify.unwrap_or(false), &on_progress)
}

#[tauri::command]
pub async fn download_append(state: State<'_, Api>, app: AppHandle, video_id: i64, title: String, new_eps: Vec<u32>, verify: Option<bool>, on_progress: Channel<DownloadProgress>) -> Result<MergedFile, String> {
    if new_eps.is_empty() { return Err(i18n_err::key("error.downloadNoSelection")); }
    let mut index = with_index_lock(|| load_index(&app))?;
    let e = entry(&mut index, video_id, &title);
    prune_missing_merged(e);
    let Some(old) = e.merged.last().cloned() else {
        drop(index);
        return download_merge(state, app, video_id, title, new_eps, verify, on_progress).await;
    };
    check_unmerged(e, &new_eps)?;
    let all_eps: Vec<u32> = old.eps.iter().chain(new_eps.iter()).copied().collect();
    let episode_inputs: Option<Vec<PathBuf>> = all_eps.iter().map(|ep| {
        e.episodes.get(ep).map(|rec| PathBuf::from(&rec.path)).filter(|path| path.is_file())
    }).collect();
    let fallback_inputs = {
        let mut inputs = vec![PathBuf::from(&old.path)];
        inputs.extend(new_eps.iter().map(|ep| PathBuf::from(&e.episodes[ep].path)));
        inputs
    };
    drop(index);
    let inputs = if let Some(mut paths) = episode_inputs {
        clear_episode_paths(&state, &app, video_id, &title, &all_eps, &mut paths).await?;
        paths
    } else {
        let mut new_paths: Vec<PathBuf> = fallback_inputs.iter().skip(1).cloned().collect();
        clear_episode_paths(&state, &app, video_id, &title, &new_eps, &mut new_paths).await?;
        if mp4_moov_payload(Path::new(&old.path)).is_some_and(|moov| mp4_has_cenc_boxes(&moov)) {
            return Err(decrypt_failed());
        }
        let mut inputs = vec![PathBuf::from(&old.path)];
        inputs.extend(new_paths);
        inputs
    };
    let merged = do_merge(&app, video_id, &title, inputs, all_eps, verify.unwrap_or(false), &on_progress)?;
    // 成功后删除旧合并文件并清理索引中的旧记录
    let _ = std::fs::remove_file(&old.path);
    with_index_lock(|| {
        let mut index = load_index(&app)?;
        if let Some(e) = index.get_mut(&video_id) {
            e.merged.retain(|m| m.id != old.id);
        }
        save_index(&app, &index)
    })?;
    Ok(merged)
}

/// 删除已并入成片的单集文件，保留索引记录、合并标记与手动标记。
#[tauri::command]
pub async fn download_clean_merged(app: AppHandle, video_id: i64) -> Result<(), String> {
    let ffmpeg = locate_ffmpeg(&app).ok_or_else(|| i18n_err::key("error.downloadFfmpegMissing"))?;
    with_index_lock(|| download_clean_merged_locked(&app, video_id, &ffmpeg))
}

fn download_clean_merged_locked(app: &AppHandle, video_id: i64, ffmpeg: &Path) -> Result<(), String> {
    let mut index = load_index(app)?;
    let video = index.get_mut(&video_id).ok_or_else(|| i18n_err::key("error.downloadNoMergedFile"))?;
    prune_missing_merged(video);
    if video.merged.is_empty() { return Err(i18n_err::key("error.downloadNoMergedFile")); }
    let mut targets = Vec::new();
    for merged in &video.merged {
        let owned: Vec<&EpisodeDownload> = merged.eps.iter()
            .filter_map(|ep| video.episodes.get(ep))
            .filter(|rec| !rec.path.is_empty() && rec.merged_into.as_deref() == Some(merged.id.as_str()))
            .collect();
        if owned.is_empty() { continue; }
        let output = Path::new(&merged.path);
        if !mp4_complete_plain(output) || probe_duration(ffmpeg, output).is_none() {
            return Err(i18n_err::key("error.downloadMergeVerifyFailed"));
        }
        let inputs: Vec<PathBuf> = owned.iter().map(|rec| PathBuf::from(&rec.path)).filter(|path| path.is_file()).collect();
        // 旧版留下的密文单集对应的成片可能无法播放，此时单集是唯一可恢复的副本。
        if inputs.iter().any(|path| mp4_moov_payload(path).is_some_and(|moov| mp4_has_cenc_boxes(&moov))) {
            return Err(decrypt_failed());
        }
        if inputs.len() == merged.eps.len() {
            verify_merged_duration(ffmpeg, &inputs, output)?;
        }
        targets.extend(owned.iter().map(|rec| (rec.ep, rec.path.clone())));
    }
    let dir = root(&app)?.join(video_id.to_string());
    let mut result = Ok(());
    for (ep, path) in targets {
        match std::fs::remove_file(&path) {
            Err(err) if err.kind() != std::io::ErrorKind::NotFound => {
                result = Err(i18n_err::key("error.downloadCleanFailed"));
                continue;
            }
            _ => {}
        }
        clear_episode_partials(&dir, ep);
        let _ = std::fs::remove_file(dir.join(format!("joined_{ep}.mp4")));
        if let Some(rec) = video.episodes.get_mut(&ep) {
            rec.path.clear();
            rec.size = 0;
        }
    }
    save_index(app, &index)?;
    result
}

#[tauri::command]
pub fn download_mark(app: AppHandle, video_id: i64, ep: u32, downloaded: bool) -> Result<(), String> {
    with_index_lock(|| {
        let mut index = load_index(&app)?;
        let e = entry(&mut index, video_id, "");
        let rec = e.episodes.entry(ep).or_insert_with(|| EpisodeDownload {
            ep, path: String::new(), size: 0, downloaded: false, merged_into: None, downloaded_at: None,
        });
        rec.downloaded = downloaded;
        save_index(&app, &index)
    })
}

#[tauri::command]
pub fn download_reveal(path: String) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let _ = path;
        return Err(i18n_err::key("error.downloadRevealFailed"));
    }
    #[cfg(not(target_os = "android"))]
    tauri_plugin_opener::reveal_item_in_dir(path).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn download_merge_dir(app: AppHandle) -> Result<DownloadMergeDir, String> {
    let default_dir = root(&app)?;
    if let Some(dir) = custom_merge_dir(&app) {
        Ok(DownloadMergeDir { dir: dir.to_string_lossy().into_owned(), custom: true })
    } else {
        Ok(DownloadMergeDir { dir: default_dir.to_string_lossy().into_owned(), custom: false })
    }
}

#[tauri::command]
pub fn download_set_merge_dir(app: AppHandle, dir: Option<String>) -> Result<DownloadMergeDir, String> {
    match dir.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        None => {
            relocate_merged_files(&app, None)?;
            save_merge_dir_config(&app, &MergeDirConfig { dir: None })?;
        }
        Some(raw) => {
            let path = normalize_merge_dir(raw)?;
            probe_writable(&path)?;
            relocate_merged_files(&app, Some(&path))?;
            save_merge_dir_config(&app, &MergeDirConfig { dir: Some(path.to_string_lossy().into_owned()) })?;
        }
    }
    download_merge_dir(app)
}

#[tauri::command]
pub fn download_pick_merge_dir() -> Result<Option<String>, String> {
    pick_merge_dir()
}

#[tauri::command]
pub fn download_delete(app: AppHandle, video_id: i64, ep: Option<u32>, scope: Option<String>) -> Result<(), String> {
    with_index_lock(|| {
        let mut index = load_index(&app)?;
        match (ep, scope.as_deref()) {
            (Some(ep), _) => {
                if let Some(e) = index.get_mut(&video_id) {
                    if let Some(rec) = e.episodes.remove(&ep) {
                        let _ = std::fs::remove_file(&rec.path);
                    }
                }
            }
            (None, Some("episodes")) => {
                if let Some(e) = index.get_mut(&video_id) {
                    for rec in e.episodes.values_mut() {
                        if !rec.path.is_empty() {
                            let _ = std::fs::remove_file(&rec.path);
                            rec.path.clear();
                            rec.size = 0;
                        }
                    }
                    if e.merged.is_empty() {
                        index.remove(&video_id);
                        let _ = std::fs::remove_dir_all(root(&app)?.join(video_id.to_string()));
                    }
                }
            }
            (None, Some("merged")) => {
                if let Some(e) = index.get_mut(&video_id) {
                    for merged in e.merged.drain(..) {
                        let _ = std::fs::remove_file(&merged.path);
                    }
                    for rec in e.episodes.values_mut() {
                        rec.merged_into = None;
                    }
                    let has_episode = e.episodes.values().any(|rec| !rec.path.is_empty());
                    if !has_episode {
                        index.remove(&video_id);
                    }
                }
            }
            _ => {
                if let Some(e) = index.remove(&video_id) {
                    for merged in e.merged {
                        let _ = std::fs::remove_file(&merged.path);
                    }
                }
                let _ = std::fs::remove_dir_all(root(&app)?.join(video_id.to_string()));
            }
        }
        let mut tasks = load_tasks(&app)?;
        tasks.retain(|task| task.video_id != video_id || ep.is_some_and(|ep| !task.eps.contains(&ep)));
        save_tasks(&app, &tasks)?;
        save_index(&app, &index)
    })
}
