//! 渲染线程只调用 render API，从不等待控制线程或持有全局会话锁。
//! 单槽保留最新画面；无人取帧时仍消费 VO 更新，但不做像素转换。

use super::ffi::{Api, Param, Ptr};
use std::ptr;
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle, Thread};
use std::time::{Duration, Instant};

const INTERVAL: Duration = Duration::from_nanos(16_666_667);
const IDLE: Duration = Duration::from_millis(300);
const END: Param = Param {
    kind: 0,
    data: ptr::null_mut(),
};

#[derive(Default)]
struct Slot {
    size: [u32; 2],
    requested: Option<Instant>,
    bytes: Vec<u8>,
    redraw: bool,
    stop: bool,
}

pub(super) struct Renderer {
    slot: Arc<Mutex<Slot>>,
    worker: Option<JoinHandle<Result<(), ()>>>,
}

impl Renderer {
    // SAFETY: core 已初始化。调用方必须先销毁 Renderer，再释放 core。
    pub(super) unsafe fn start(api: &'static Api, core: Ptr) -> Result<Self, ()> {
        let mut params = [
            Param {
                kind: 1,
                data: c"sw".as_ptr().cast_mut().cast(),
            },
            END,
        ];
        let mut ptr = ptr::null_mut();
        if unsafe { (api.render_create)(&mut ptr, core, params.as_mut_ptr()) } < 0 || ptr.is_null()
        {
            return Err(());
        }
        let ctx = Context {
            api,
            ptr,
            wake: None,
        };
        let slot = Arc::new(Mutex::new(Slot::default()));
        let output = Arc::clone(&slot);
        let worker = thread::Builder::new()
            .name("mpv-sw".into())
            .spawn(move || ctx.run(output))
            .map_err(|_| ())?;
        Ok(Self {
            slot,
            worker: Some(worker),
        })
    }

    pub(super) fn failed(&self) -> bool {
        self.worker.as_ref().is_none_or(JoinHandle::is_finished)
    }

    pub(super) fn take(&self, width: u32, height: u32) -> Result<Vec<u8>, ()> {
        if !super::super::valid_frame_size(width, height) || self.failed() {
            return Err(());
        }
        let mut slot = self.slot.lock().map_err(|_| ())?;
        let resized = slot.size != [width, height];
        let resume = slot.requested.is_none_or(|t| t.elapsed() > IDLE);
        if resized || resume {
            slot.redraw = true;
            slot.size = [width, height];
            slot.bytes = Vec::new();
        }
        slot.requested = Some(Instant::now());
        if slot.redraw || !slot.bytes.is_empty() {
            self.worker.as_ref().ok_or(())?.thread().unpark();
        }
        Ok(std::mem::take(&mut slot.bytes))
    }
}

impl Drop for Renderer {
    fn drop(&mut self) {
        if let Some(worker) = self.worker.take() {
            self.slot.lock().unwrap_or_else(|e| e.into_inner()).stop = true;
            worker.thread().unpark();
            let _ = worker.join();
        }
    }
}

struct Context {
    api: &'static Api,
    ptr: Ptr,
    wake: Option<Box<Thread>>,
}

// SAFETY: 只转移一次独占的软件上下文，未启用 OpenGL 或高级控制；不并发调用。
unsafe impl Send for Context {}

unsafe extern "C" fn wake(data: Ptr) {
    // SAFETY: Box 地址稳定，回调注销并释放上下文后才释放 Box。只唤醒，不调用 mpv。
    unsafe { &*data.cast::<Thread>() }.unpark();
}

impl Drop for Context {
    fn drop(&mut self) {
        // SAFETY: 本线程独占上下文，core 仍由等待 join 的会话持有。
        unsafe {
            (self.api.on_update)(self.ptr, None, ptr::null_mut());
            (self.api.render_free)(self.ptr);
        }
    }
}

impl Context {
    fn run(mut self, output: Arc<Mutex<Slot>>) -> Result<(), ()> {
        let target = self.wake.insert(Box::new(thread::current()));
        let data = ptr::from_ref(target.as_ref()).cast_mut().cast();
        unsafe { (self.api.on_update)(self.ptr, Some(wake), data) };

        let mut previous = None::<Instant>;
        let mut dirty = false;
        let mut seen = false;
        loop {
            let (size, active, redraw) = {
                let mut slot = output.lock().map_err(|_| ())?;
                if slot.stop {
                    return Ok(());
                }
                (
                    slot.size,
                    // 单槽未被取走时只消费 VO 更新，不重复分配高清帧。
                    slot.bytes.is_empty() && slot.requested.is_some_and(|t| t.elapsed() <= IDLE),
                    std::mem::take(&mut slot.redraw),
                )
            };
            // MPV_RENDER_UPDATE_FRAME。即使暂停，也允许按新尺寸重绘上一帧一次。
            let fresh = unsafe { (self.api.update)(self.ptr) } & 1 != 0;
            seen |= fresh;
            dirty |= fresh || (seen && redraw);
            let delay = previous.map_or(Duration::ZERO, |t| INTERVAL.saturating_sub(t.elapsed()));
            if active && dirty && delay.is_zero() {
                previous = Some(Instant::now());
                let bytes = self.rgba(size)?;
                let mut slot = output.lock().map_err(|_| ())?;
                if slot.size == size && !slot.redraw && !slot.stop {
                    slot.bytes = bytes;
                    dirty = false;
                }
            } else if fresh {
                self.skip()?;
            }
            if active && dirty && !delay.is_zero() {
                thread::park_timeout(delay);
            } else {
                thread::park();
            }
        }
    }

    fn skip(&self) -> Result<(), ()> {
        let mut skip = 1_i32;
        let mut block = 0_i32;
        let mut params = [
            Param {
                kind: 13,
                data: ptr::from_mut(&mut skip).cast(),
            },
            Param {
                kind: 12,
                data: ptr::from_mut(&mut block).cast(),
            },
            END,
        ];
        // SAFETY: SKIP_RENDERING 不读取像素参数；两个 int 在调用期间存活。
        let code = unsafe { (self.api.render)(self.ptr, params.as_mut_ptr()) };
        (code >= 0).then_some(()).ok_or(())
    }

    fn rgba(&self, [w, h]: [u32; 2]) -> Result<Vec<u8>, ()> {
        // 尺寸只来自 take。软渲染要求指针和步长至少按像素对齐；
        // 额外预留至 64 字节对齐，包含最后一行的整段填充。
        let row = w as usize * 4;
        let mut stride = row.next_multiple_of(64);
        let mut bytes = vec![0_u8; stride * h as usize + 63];
        let offset = bytes.as_ptr().align_offset(64);
        if offset > 63 {
            return Err(());
        }
        let mut size = [w as i32, h as i32];
        let mut block = 0_i32;
        let mut params = [
            Param {
                kind: 17,
                data: size.as_mut_ptr().cast(),
            },
            Param {
                kind: 18,
                data: c"rgb0".as_ptr().cast_mut().cast(),
            },
            Param {
                kind: 19,
                data: ptr::from_mut(&mut stride).cast(),
            },
            Param {
                kind: 20,
                data: bytes[offset..].as_mut_ptr().cast(),
            },
            Param {
                kind: 12,
                data: ptr::from_mut(&mut block).cast(),
            },
            END,
        ];
        // SAFETY: render.h 要求 int[2]、char*、size_t*、void*、int*；同步写入。
        if unsafe { (self.api.render)(self.ptr, params.as_mut_ptr()) } < 0 {
            return Err(());
        }
        // rgb0 的第四字节未定义，强制不透明并去掉行尾填充，输出紧排 RGBA。
        for y in 0..h as usize {
            let start = offset + y * stride;
            for alpha in bytes[start + 3..start + row].iter_mut().step_by(4) {
                *alpha = 255;
            }
            if start != y * row {
                bytes.copy_within(start..start + row, y * row);
            }
        }
        bytes.truncate(row * h as usize);
        Ok(bytes)
    }
}
