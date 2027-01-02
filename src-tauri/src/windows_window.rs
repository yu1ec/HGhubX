//! Windows 主窗口 `WM_NCCALCSIZE` 裁切保护与 WebView2 边界同步守卫。
//!
//! 桌面端启用 `tauri` `unstable` 多 WebView 特性后，`"main"` WebView2 会以
//! `WebviewKind::WindowChild`（`is_child = true`）创建，`wry` 因此跳过父窗口
//! `attach_parent_subclass()`，不再在父 `HWND` 的 `WM_SIZE` / `WM_MOVE` 同步
//! `GetClientRect` 与 `NotifyParentWindowPositionChanged`，转而仅依赖
//! `tauri-runtime-wry` 的 `TaoWindowEvent::Resized` 经逻辑像素往返再先调
//! `controller.SetBounds()`、后以 `SWP_ASYNCWINDOWPOS` 缩放 `WRY_WEBVIEW` 容器。
//! 配合 AOC Screen+ / FancyZones / DisplayFusion 等分屏工具拖入分屏后最大化时：
//! 1. 若分屏软件将最大化窗口约束在分区内，`tao` 的无边框 `WM_NCCALCSIZE` 仍按
//!    整屏 `rcWork` 覆盖 `rgrc[0]`，导致客户区超出窗口矩形而显示不全；
//! 2. 若外层 `HWND` 切至全屏/最大化尺寸，`WRY_WEBVIEW` 容器或 WebView2 控制器
//!    边界可能因异步竞态、缺失 `WM_WINDOWPOSCHANGED`/`WM_EXITSIZEMOVE`/`WM_DPICHANGED`
//!    同步或残留裁剪区域而停留在旧分屏尺寸。

use std::{
    cell::Cell,
    sync::{
        atomic::{AtomicBool, AtomicU32, Ordering},
        Arc,
    },
};

use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2Controller, ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
};
use windows::Win32::{
    Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
    Graphics::Gdi::{
        CreateSolidBrush, DeleteObject, FillRect, GetWindowRgnBox, RedrawWindow, ScreenToClient,
        SetWindowRgn, HDC, RDW_ALLCHILDREN, RDW_INVALIDATE, RDW_UPDATENOW, RGN_ERROR,
    },
    UI::{
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{
            GetClientRect, GetParent, GetWindowRect, IsIconic, IsZoomed, KillTimer, SetTimer,
            SetWindowPos, NCCALCSIZE_PARAMS, SC_MAXIMIZE, SC_RESTORE, SIZE_MAXIMIZED,
            SIZE_MINIMIZED, SIZE_RESTORED, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE,
            SWP_NOOWNERZORDER, SWP_NOSIZE, SWP_NOZORDER, WA_INACTIVE, WINDOWPOS, WM_ACTIVATE,
            WM_DPICHANGED, WM_ERASEBKGND, WM_EXITSIZEMOVE, WM_MOVE, WM_MOVING, WM_NCCALCSIZE,
            WM_NCDESTROY, WM_SIZE, WM_SYSCOMMAND, WM_TIMER, WM_WINDOWPOSCHANGED,
        },
    },
};
use windows_core::Interface;

/// 专用子类 ID（避开 `wry` 的 `8080/8081` 与 `tauri-runtime-wry` 的 `WM_USER + 1`）。
const MAIN_BOUNDS_SUBCLASS_ID: usize = 0x4847_5742;
/// `WRY_WEBVIEW` 子容器背景擦除子类 ID（补齐 `wry` 空 `hbrBackground`，防浅色重绘露黑）。
const WV_BG_SUBCLASS_ID: usize = 0x4847_5745;
/// 仅在最大化/还原/拖拽松手/DPI 变更后触发的短时两拍收敛定时器（闲置零轮询）。
const SETTLE_TIMER_ID: usize = 0x4847_5743;
const SETTLE_FIRST_MS: u32 = 60;
const SETTLE_SECOND_MS: u32 = 180;
/// 判定最大化窗口是否被外部残留 `HRGN` 裁切的容差像素（避开正常 8–16px 不可见边框）。
const MAXIMIZED_RGN_CLIP_THRESHOLD_PX: i32 = 24;

static SUBCLASS_INSTALLED: AtomicBool = AtomicBool::new(false);
/// 当前主窗口背景 `COLORREF`（BGR 字节序），初始对齐 `tauri.conf.json` 的 `#071218`。
static MAIN_BG_COLORREF: AtomicU32 = AtomicU32::new(rgb_colorref(7, 18, 24));

#[inline]
const fn rgb_colorref(r: u8, g: u8, b: u8) -> u32 {
    (r as u32) | ((g as u32) << 8) | ((b as u32) << 16)
}

/// 同步更新 Windows `WRY_WEBVIEW` 子容器 `WM_ERASEBKGND` 使用的主题背景色；颜色发生变化时返回 `true`。
pub(crate) fn set_main_background_color(r: u8, g: u8, b: u8) -> bool {
    let next = rgb_colorref(r, g, b);
    MAIN_BG_COLORREF.swap(next, Ordering::AcqRel) != next
}

struct MainWindowSyncState {
    wv_hwnd: HWND,
    controller: ICoreWebView2Controller,
    was_maximized: Cell<bool>,
    was_minimized: Cell<bool>,
    low_memory: Cell<bool>,
    settle_stage: Cell<u8>,
    syncing: Cell<bool>,
}

unsafe fn set_memory_usage_target(controller: &ICoreWebView2Controller, low: bool) -> bool {
    let Ok(core) = controller.CoreWebView2() else {
        return false;
    };
    let Ok(core19) = core.cast::<ICoreWebView2_19>() else {
        return false;
    };
    let level = if low {
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
    } else {
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
    };
    core19.SetMemoryUsageTargetLevel(level).is_ok()
}

unsafe fn restore_normal_memory_target(state: &MainWindowSyncState) {
    if state.low_memory.get() && set_memory_usage_target(&state.controller, false) {
        state.low_memory.set(false);
    }
}

unsafe extern "system" fn webview_container_subclass_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _uidsubclass: usize,
    _dwrefdata: usize,
) -> LRESULT {
    match msg {
        WM_ERASEBKGND => {
            let mut rc = RECT::default();
            if wparam.0 != 0 && GetClientRect(hwnd, &mut rc).is_ok() {
                let color = COLORREF(MAIN_BG_COLORREF.load(Ordering::Acquire));
                let brush = CreateSolidBrush(color);
                let _ = FillRect(HDC(wparam.0 as *mut _), &rc, brush);
                let _ = DeleteObject(brush.into());
                return LRESULT(1);
            }
            DefSubclassProc(hwnd, msg, wparam, lparam)
        }
        WM_NCDESTROY => {
            let _ = RemoveWindowSubclass(
                hwnd,
                Some(webview_container_subclass_proc),
                WV_BG_SUBCLASS_ID,
            );
            DefSubclassProc(hwnd, msg, wparam, lparam)
        }
        _ => DefSubclassProc(hwnd, msg, wparam, lparam),
    }
}

/// 将 `tao` 在无边框 `WM_NCCALCSIZE` 中算出的客户区夹回本次建议窗口矩形 `proposed` 内。
///
/// 正常整屏最大化时 `proposed` 略大于 `rcWork`（包含不可见 `WS_THICKFRAME` 边框），
/// `after_tao` 本就位于 `proposed` 内，夹取完全等价于无操作；当分屏工具将最大化窗口
/// 约束在屏幕局部区域时，可阻止 `client_rect` 越界扩张至整屏导致画面裁切。
#[inline]
fn clamp_nccalcsize_rect(proposed: RECT, after_tao: RECT) -> RECT {
    if proposed.right <= proposed.left || proposed.bottom <= proposed.top {
        return after_tao;
    }
    let clamped = RECT {
        left: after_tao.left.max(proposed.left),
        top: after_tao.top.max(proposed.top),
        right: after_tao.right.min(proposed.right),
        bottom: after_tao.bottom.min(proposed.bottom),
    };
    if clamped.right > clamped.left && clamped.bottom > clamped.top {
        clamped
    } else {
        proposed
    }
}

/// 判断最大化顶层窗口是否残留明显小于窗口外框的 Win32 裁剪区域（`GetWindowRgnBox` 为窗口相对坐标）。
#[inline]
fn region_clips_maximized_window(win_rect: RECT, rgn_box: RECT) -> bool {
    let win_w = win_rect.right - win_rect.left;
    let win_h = win_rect.bottom - win_rect.top;
    if win_w <= 0 || win_h <= 0 {
        return false;
    }
    let rgn_w = rgn_box.right - rgn_box.left;
    let rgn_h = rgn_box.bottom - rgn_box.top;
    rgn_box.left > MAXIMIZED_RGN_CLIP_THRESHOLD_PX
        || rgn_box.top > MAXIMIZED_RGN_CLIP_THRESHOLD_PX
        || win_w - rgn_w > MAXIMIZED_RGN_CLIP_THRESHOLD_PX
        || win_h - rgn_h > MAXIMIZED_RGN_CLIP_THRESHOLD_PX
}

unsafe fn arm_settle_timer(hwnd: HWND, state: &MainWindowSyncState) {
    state.settle_stage.set(1);
    let _ = SetTimer(Some(hwnd), SETTLE_TIMER_ID, SETTLE_FIRST_MS, None);
}

/// 确保 `WRY_WEBVIEW` 子容器在物理像素上精确铺满父窗口客户区（清除残留裁剪区，不使用 `SWP_ASYNCWINDOWPOS`，
/// 且保持原 Z 序不遮挡内嵌验证子 WebView）。返回 `(width, height, container_updated)`。
unsafe fn ensure_webview_container_bounds(
    parent_hwnd: HWND,
    wv_hwnd: HWND,
    force: bool,
) -> Option<(i32, i32, bool)> {
    if parent_hwnd.is_invalid() || wv_hwnd.is_invalid() || IsIconic(parent_hwnd).as_bool() {
        return None;
    }

    // 最大化态若残留外部工具写入的局部裁剪区域，先清除再读取最终客户区。
    if IsZoomed(parent_hwnd).as_bool() {
        let mut win_rect = RECT::default();
        let mut rgn_box = RECT::default();
        if GetWindowRect(parent_hwnd, &mut win_rect).is_ok()
            && GetWindowRgnBox(parent_hwnd, &mut rgn_box) != RGN_ERROR
            && region_clips_maximized_window(win_rect, rgn_box)
        {
            let _ = SetWindowRgn(parent_hwnd, None, true);
        }
    }

    let mut client = RECT::default();
    if GetClientRect(parent_hwnd, &mut client).is_err() {
        return None;
    }
    let width = client.right - client.left;
    let height = client.bottom - client.top;
    if width <= 0 || height <= 0 {
        return None;
    }

    let mut wv_needs_pos = force;
    if !wv_needs_pos {
        let mut wv_rect = RECT::default();
        if GetWindowRect(wv_hwnd, &mut wv_rect).is_ok() {
            let mut top_left = POINT {
                x: wv_rect.left,
                y: wv_rect.top,
            };
            let mapped = ScreenToClient(parent_hwnd, &mut top_left).as_bool();
            let cur_w = wv_rect.right - wv_rect.left;
            let cur_h = wv_rect.bottom - wv_rect.top;
            if !mapped || top_left.x != 0 || top_left.y != 0 || cur_w != width || cur_h != height {
                wv_needs_pos = true;
            }
        } else {
            wv_needs_pos = true;
        }
    }

    if wv_needs_pos {
        let mut child_rgn = RECT::default();
        if GetWindowRgnBox(wv_hwnd, &mut child_rgn) != RGN_ERROR {
            let _ = SetWindowRgn(wv_hwnd, None, true);
        }
        let _ = SetWindowPos(
            wv_hwnd,
            None,
            0,
            0,
            width,
            height,
            SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOOWNERZORDER,
        );
    }

    Some((width, height, wv_needs_pos))
}

unsafe fn sync_webview_to_parent(
    parent_hwnd: HWND,
    wv_hwnd: HWND,
    controller: &ICoreWebView2Controller,
    force: bool,
) {
    // 必须先同步放大 `WRY_WEBVIEW` 容器 `HWND`，再调用 `ICoreWebView2Controller::SetBounds`，
    // 防止 WebView2 合成表面在旧分屏尺寸下被 `WS_CLIPCHILDREN` 截断。
    let Some((width, height, wv_updated)) =
        ensure_webview_container_bounds(parent_hwnd, wv_hwnd, force)
    else {
        return;
    };

    let mut ctrl_needs_bounds = force || wv_updated;
    if !ctrl_needs_bounds {
        let mut cur_bounds = RECT::default();
        if controller.Bounds(&mut cur_bounds).is_ok() {
            if cur_bounds.left != 0
                || cur_bounds.top != 0
                || cur_bounds.right != width
                || cur_bounds.bottom != height
            {
                ctrl_needs_bounds = true;
            }
        } else {
            ctrl_needs_bounds = true;
        }
    }

    if ctrl_needs_bounds {
        let _ = controller.SetBounds(RECT {
            left: 0,
            top: 0,
            right: width,
            bottom: height,
        });
        let _ = controller.NotifyParentWindowPositionChanged();
        let _ = RedrawWindow(
            Some(wv_hwnd),
            None,
            None,
            RDW_INVALIDATE | RDW_ALLCHILDREN | RDW_UPDATENOW,
        );
    }
}

unsafe fn resize_container_with_guard(hwnd: HWND, state: &MainWindowSyncState) {
    if state.syncing.replace(true) {
        return;
    }
    let _ = ensure_webview_container_bounds(hwnd, state.wv_hwnd, false);
    state.syncing.set(false);
}

unsafe fn sync_with_guard(hwnd: HWND, state: &MainWindowSyncState, force: bool) {
    if state.syncing.replace(true) {
        return;
    }
    sync_webview_to_parent(hwnd, state.wv_hwnd, &state.controller, force);
    state.syncing.set(false);
}

unsafe extern "system" fn main_window_subclass_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _uidsubclass: usize,
    dwrefdata: usize,
) -> LRESULT {
    if dwrefdata == 0 {
        return DefSubclassProc(hwnd, msg, wparam, lparam);
    }

    match msg {
        WM_NCDESTROY => {
            let _ = KillTimer(Some(hwnd), SETTLE_TIMER_ID);
            let _ = RemoveWindowSubclass(
                hwnd,
                Some(main_window_subclass_proc),
                MAIN_BOUNDS_SUBCLASS_ID,
            );
            SUBCLASS_INSTALLED.store(false, Ordering::Release);
            drop(Box::from_raw(dwrefdata as *mut MainWindowSyncState));
            DefSubclassProc(hwnd, msg, wparam, lparam)
        }

        WM_NCCALCSIZE => {
            let proposed = if lparam.0 != 0 {
                let rect = if wparam.0 == 0 {
                    *(lparam.0 as *const RECT)
                } else {
                    (*(lparam.0 as *const NCCALCSIZE_PARAMS)).rgrc[0]
                };
                Some(rect)
            } else {
                None
            };
            let res = DefSubclassProc(hwnd, msg, wparam, lparam);
            if res.0 == 0 {
                if let Some(proposed) = proposed {
                    let client_rect = if wparam.0 == 0 {
                        &mut *(lparam.0 as *mut RECT)
                    } else {
                        &mut (*(lparam.0 as *mut NCCALCSIZE_PARAMS)).rgrc[0]
                    };
                    *client_rect = clamp_nccalcsize_rect(proposed, *client_rect);
                }
            }
            res
        }

        WM_SIZE => {
            if wparam.0 == SIZE_MINIMIZED as usize {
                let state = &*(dwrefdata as *const MainWindowSyncState);
                state.was_minimized.set(true);
                if state.settle_stage.replace(0) != 0 {
                    let _ = KillTimer(Some(hwnd), SETTLE_TIMER_ID);
                }
                if !state.low_memory.get() && set_memory_usage_target(&state.controller, true) {
                    state.low_memory.set(true);
                }
                return DefSubclassProc(hwnd, msg, wparam, lparam);
            }
            let state = &*(dwrefdata as *const MainWindowSyncState);
            restore_normal_memory_target(state);
            // 先于 `tao` 同步 `WRY_WEBVIEW` 容器，避免 `DefSubclassProc` 内 `wry::set_bounds_inner`
            // 在容器仍停留在旧分屏尺寸时提前调用 `controller.SetBounds()`。
            resize_container_with_guard(hwnd, state);
            let res = DefSubclassProc(hwnd, msg, wparam, lparam);
            let from_minimized = state.was_minimized.replace(false);
            let is_max = wparam.0 == SIZE_MAXIMIZED as usize;
            let was_max = state.was_maximized.replace(is_max);
            // 从最小化还原时客户区尺寸通常未变，跳过强制 SetWindowPos/SetBounds/RedrawWindow 避免闪屏；
            // 真正的普通↔最大化切换仍保持强制同步，防止分屏残留裁剪区截断画面（#678）。
            let state_transition = !from_minimized
                && (is_max || (was_max && wparam.0 == SIZE_RESTORED as usize));
            sync_with_guard(hwnd, state, state_transition);
            if is_max || wparam.0 == SIZE_RESTORED as usize {
                arm_settle_timer(hwnd, state);
            }
            res
        }

        WM_WINDOWPOSCHANGED => {
            let flags = if lparam.0 != 0 {
                Some((*(lparam.0 as *const WINDOWPOS)).flags)
            } else {
                None
            };
            let res = DefSubclassProc(hwnd, msg, wparam, lparam);
            let state = &*(dwrefdata as *const MainWindowSyncState);
            if flags.is_none_or(|f| (f & SWP_NOSIZE).0 == 0 || (f & SWP_FRAMECHANGED).0 != 0) {
                sync_with_guard(hwnd, state, false);
                arm_settle_timer(hwnd, state);
            } else if flags.is_some_and(|f| (f & SWP_NOMOVE).0 == 0) {
                let _ = state.controller.NotifyParentWindowPositionChanged();
            }
            res
        }

        WM_EXITSIZEMOVE => {
            let res = DefSubclassProc(hwnd, msg, wparam, lparam);
            let state = &*(dwrefdata as *const MainWindowSyncState);
            sync_with_guard(hwnd, state, true);
            arm_settle_timer(hwnd, state);
            res
        }

        WM_DPICHANGED => {
            let res = DefSubclassProc(hwnd, msg, wparam, lparam);
            let state = &*(dwrefdata as *const MainWindowSyncState);
            sync_with_guard(hwnd, state, true);
            arm_settle_timer(hwnd, state);
            res
        }

        WM_SYSCOMMAND => {
            let cmd = (wparam.0 & 0xFFF0) as u32;
            let from_minimized = cmd == SC_RESTORE && IsIconic(hwnd).as_bool();
            if from_minimized {
                let state = &*(dwrefdata as *const MainWindowSyncState);
                restore_normal_memory_target(state);
            }
            let res = DefSubclassProc(hwnd, msg, wparam, lparam);
            if cmd == SC_MAXIMIZE || cmd == SC_RESTORE {
                let state = &*(dwrefdata as *const MainWindowSyncState);
                sync_with_guard(hwnd, state, !from_minimized);
                arm_settle_timer(hwnd, state);
            }
            res
        }

        WM_ACTIVATE => {
            if (wparam.0 & 0xFFFF) != WA_INACTIVE as usize && !IsIconic(hwnd).as_bool() {
                let state = &*(dwrefdata as *const MainWindowSyncState);
                restore_normal_memory_target(state);
            }
            DefSubclassProc(hwnd, msg, wparam, lparam)
        }

        WM_MOVE | WM_MOVING => {
            let res = DefSubclassProc(hwnd, msg, wparam, lparam);
            let state = &*(dwrefdata as *const MainWindowSyncState);
            let _ = state.controller.NotifyParentWindowPositionChanged();
            res
        }

        WM_TIMER if wparam.0 == SETTLE_TIMER_ID => {
            let state = &*(dwrefdata as *const MainWindowSyncState);
            sync_with_guard(hwnd, state, false);
            if state.settle_stage.get() == 1 {
                state.settle_stage.set(2);
                let _ = SetTimer(Some(hwnd), SETTLE_TIMER_ID, SETTLE_SECOND_MS, None);
            } else {
                state.settle_stage.set(0);
                let _ = KillTimer(Some(hwnd), SETTLE_TIMER_ID);
            }
            LRESULT(0)
        }

        _ => DefSubclassProc(hwnd, msg, wparam, lparam),
    }
}

/// 为 Windows `"main"` WebView2 安装父窗口与子容器子类，关闭 `tauri-runtime-wry`
/// 对 `"main"` 的 `auto_resize`（避免最小化 `Resized(0,0)` 把 WebView2 压扁为 `0×0`），
/// 保障分屏拖入与最大化后边界即时同步并在最小化驻留期间回收 WebView2 内存。
pub(crate) fn install_main_webview_bounds_sync(webview: &tauri::Webview) {
    if SUBCLASS_INSTALLED
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }
    let installed = Arc::new(AtomicBool::new(false));
    let installed_in_cb = installed.clone();
    if webview
        .with_webview(move |platform| unsafe {
            let controller = platform.controller();
            let mut wv_hwnd = HWND::default();
            if controller.ParentWindow(&mut wv_hwnd).is_err() || wv_hwnd.is_invalid() {
                SUBCLASS_INSTALLED.store(false, Ordering::Release);
                return;
            }
            let Ok(parent_hwnd) = GetParent(wv_hwnd) else {
                SUBCLASS_INSTALLED.store(false, Ordering::Release);
                return;
            };
            if parent_hwnd.is_invalid() {
                SUBCLASS_INSTALLED.store(false, Ordering::Release);
                return;
            }
            let state_ptr = Box::into_raw(Box::new(MainWindowSyncState {
                wv_hwnd,
                controller: controller.clone(),
                was_maximized: Cell::new(IsZoomed(parent_hwnd).as_bool()),
                was_minimized: Cell::new(IsIconic(parent_hwnd).as_bool()),
                low_memory: Cell::new(false),
                settle_stage: Cell::new(0),
                syncing: Cell::new(false),
            }));
            if !SetWindowSubclass(
                parent_hwnd,
                Some(main_window_subclass_proc),
                MAIN_BOUNDS_SUBCLASS_ID,
                state_ptr as usize,
            )
            .as_bool()
            {
                drop(Box::from_raw(state_ptr));
                SUBCLASS_INSTALLED.store(false, Ordering::Release);
                return;
            }
            let _ = SetWindowSubclass(
                wv_hwnd,
                Some(webview_container_subclass_proc),
                WV_BG_SUBCLASS_ID,
                0,
            );
            installed_in_cb.store(true, Ordering::Release);
            sync_webview_to_parent(parent_hwnd, wv_hwnd, &controller, false);
        })
        .is_err()
    {
        SUBCLASS_INSTALLED.store(false, Ordering::Release);
        return;
    }
    // 必须在 `with_webview` 返回、释放 `tauri-runtime-wry` 传参期持有的 `window_id` 临时
    // `MutexGuard` 后再调用 `set_auto_resize(false)`，避免主线程同步重入 `send_user_message` 自死锁。
    // 父窗口子类已全程按物理像素同步 `WRY_WEBVIEW` 与 `controller.SetBounds`，关闭 `auto_resize`
    // 可阻止最小化 `Resized(0, 0)` 把 WebView2 压成 `0×0`（销毁合成帧导致还原闪黑）并与同步缩放竞态。
    if installed.load(Ordering::Acquire) {
        let _ = webview.set_auto_resize(false);
    }
}
