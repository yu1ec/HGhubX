import { invoke } from "@tauri-apps/api/core";
import { isAndroid, isHarmony, isIos } from "../../../shared/api/api";
import type { DecoderMode, PlaybackStats } from "./engine";

export type Clock = {
  time: number; duration: number; paused: boolean; ended: boolean;
  ready: boolean; error: boolean; width: number; height: number; live?: boolean;
};
type Action = "open" | "play" | "pause" | "close" | "status" | "volume" | "rate" | "fit" | "rotation" | "pip" | "seek" | "layout";

// A command chain per lease preserves ordering (especially pause during startup).
// Creating a new surface must not resurrect a disposed pending open.
export function connect(route: string, initialMode: DecoderMode, failed: () => void) {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const session = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  let disposed = false, opened = false;
  let queue = Promise.resolve();
  function send(action: Action, value?: number, rect?: number[], mode?: DecoderMode): Promise<Clock | undefined> {
    const result = queue.then(async () => {
      if (disposed && (action !== "close" || !opened)) return;
      if (action === "open") opened = true;
      return invoke<Clock>("native_player_command", {
        session,
        action,
        value,
        rect,
        route: action === "open" ? route : undefined,
        mode: action === "open" ? (mode ?? initialMode) : mode,
      });
    }).catch(() => { if (!disposed) failed(); return undefined; });
    queue = result.then(() => {});
    return result;
  }
  void send("open", undefined, undefined, initialMode);
  return {
    send,
    // Unsupported track operations are nonfatal. Serialize them with seek/close
    // without allowing a rejected menu request to break the playback queue.
    trackCommand<T>(action: "tracks" | "audio" | "subtitle", value?: number): Promise<T> {
      const result = queue.then(async () => {
        if (disposed || !opened) throw new Error();
        const data = await invoke<T>("native_player_command", { session, action, value });
        if (disposed) throw new Error();
        return data;
      });
      queue = result.then(() => {}, () => {});
      return result;
    },
    setDecoderMode(mode: DecoderMode): Promise<void> {
      const result = queue.then(async () => {
        if (disposed || !opened) return;
        await invoke("native_player_command", { session, action: "hwdec", mode });
      });
      queue = result.then(() => {}, () => {});
      return result;
    },
    stats(): Promise<PlaybackStats | null> {
      const result = queue.then(async () => {
        if (disposed || !opened) return null;
        const data = await invoke<PlaybackStats>("native_player_command", { session, action: "stats" });
        if (disposed || !data || typeof data !== "object") return null;
        return data;
      });
      queue = result.then(() => {}, () => {});
      return result.catch(() => null);
    },
    pip(wantStart: boolean): Promise<boolean> {
      const result = queue.then(async () => {
        if (disposed || !opened) return false;
        const data = await invoke<{ ok?: boolean }>("native_player_command", {
          session,
          action: "pip",
          value: wantStart ? 1 : 0,
        });
        if (disposed) return false;
        return data?.ok !== false;
      });
      queue = result.then(() => {}, () => {});
      return result.catch(() => false);
    },
    frame: (width: number, height: number) =>
      invoke<ArrayBuffer>("native_player_frame", { session, width, height }),
    close() {
      if (!disposed) {
        disposed = true;
        void send("close");
      }
      return queue;
    },
  };
}

export type Transport = ReturnType<typeof connect>;

type FrameBlitter = {
  draw: (data: ArrayBuffer, width: number, height: number) => void;
  dispose: () => void;
};

function createWebGlBlitter(canvas: HTMLCanvasElement): FrameBlitter | null {
  const gl = canvas.getContext("webgl2", {
    alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false,
  }) ?? canvas.getContext("webgl", {
    alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false,
  });
  if (!gl) return null;

  const compile = (type: number, source: string) => {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  };
  const vs = compile(gl.VERTEX_SHADER, `
    attribute vec2 a_pos;
    varying vec2 v_uv;
    void main() {
      v_uv = vec2(a_pos.x * 0.5 + 0.5, 0.5 - a_pos.y * 0.5);
      gl_Position = vec4(a_pos, 0.0, 1.0);
    }
  `);
  const fs = compile(gl.FRAGMENT_SHADER, `
    precision mediump float;
    uniform sampler2D u_tex;
    varying vec2 v_uv;
    void main() {
      gl_FragColor = vec4(texture2D(u_tex, v_uv).rgb, 1.0);
    }
  `);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  const buffer = gl.createBuffer();
  const texture = gl.createTexture();
  if (!buffer || !texture) {
    if (buffer) gl.deleteBuffer(buffer);
    if (texture) gl.deleteTexture(texture);
    gl.deleteProgram(program);
    return null;
  }

  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const posLoc = gl.getAttribLocation(program, "a_pos");
  gl.enableVertexAttribArray(posLoc);
  gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
  gl.uniform1i(gl.getUniformLocation(program, "u_tex"), 0);

  let texW = 0, texH = 0;
  return {
    draw(data, width, height) {
      if (gl.isContextLost()) return;
      const bytes = new Uint8Array(data);
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      gl.viewport(0, 0, width, height);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      if (texW !== width || texH !== height) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
        texW = width;
        texH = height;
      } else {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
      }
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    },
    dispose() {
      gl.deleteTexture(texture);
      gl.deleteBuffer(buffer);
      gl.deleteProgram(program);
    },
  };
}

function create2dBlitter(canvas: HTMLCanvasElement): FrameBlitter | null {
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) return null;
  return {
    draw(data, width, height) {
      const image = new ImageData(new Uint8ClampedArray(data), width, height);
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      context.putImageData(image, 0, 0);
    },
    dispose() {},
  };
}

export function renderFrames(player: Transport, canvas: HTMLCanvasElement, clock: Clock, failed: () => void) {
  const created = createWebGlBlitter(canvas) ?? create2dBlitter(canvas);
  if (!created) { failed(); return () => {}; }
  const blitter: FrameBlitter = created;
  let stopped = false, busy = false, painted = false;
  let timer = 0, firstRequest = 0;
  function schedule(delay: number) {
    window.clearTimeout(timer);
    if (!stopped && !document.hidden) timer = window.setTimeout(paint, delay);
  }
  function visibility() {
    firstRequest = 0;
    if (!busy) schedule(0);
  }
  async function paint() {
    if (stopped || busy || document.hidden) return;
    const { width, height } = clock;
    const box = canvas.getBoundingClientRect();
    if (!width || !height || !box.width || !box.height) {
      firstRequest = 0;
      schedule(160);
      return;
    }
    const start = performance.now();
    firstRequest ||= start;
    if (!painted && start - firstRequest > 8000) { failed(); return; }
    // 裁切或拉伸时按需求较高的一轴取样，保持源比例，由 CSS 完成最终适配。
    const fit = canvas.style.objectFit;
    const scale = fit === "cover" || fit === "fill" ? Math.max : Math.min;
    const demand = scale(box.width / width, box.height / height) * (window.devicePixelRatio || 1);
    const ratio = Math.min(1, demand, 1920 / Math.max(width, height), 1080 / Math.min(width, height));
    const w = Math.max(1, Math.round(width * ratio));
    const h = Math.max(1, Math.round(height * ratio));
    busy = true;
    try {
      const data = await player.frame(w, h);
      if (stopped) return;
      if (data.byteLength) {
        if (data.byteLength !== w * h * 4) throw new Error();
        blitter.draw(data, w, h);
        painted = true;
      }
    } catch { if (!stopped) failed(); return; }
    finally { busy = false; }
    // 活跃播放按最高 60fps 节拍拉取最新渲染帧；暂停时降频以仍支持拖动/字幕更新。
    const interval = (clock.paused || clock.ended) && painted ? 150 : 1000 / 60;
    schedule(Math.max(0, Math.ceil(interval - (performance.now() - start))));
  }
  document.addEventListener("visibilitychange", visibility);
  void paint();
  return () => {
    stopped = true;
    window.clearTimeout(timer);
    document.removeEventListener("visibilitychange", visibility);
    blitter.dispose();
  };
}

// Android Media3 TextureView, iOS AVPlayerLayer/MetalLayer, and HarmonyOS XComponent
// render beneath the WebView. Clear only the active player's ancestors.
export function exposeTexture(player: Transport, host: HTMLDivElement) {
  if (!isAndroid && !isIos && !isHarmony) return () => {};
  let parents: HTMLElement[] = [];
  let lastDirectParent: HTMLElement | null = null;
  let lastGrandParent: HTMLElement | null = null;
  const syncAncestors = () => {
    const directParent = host.parentElement;
    const grandParent = directParent?.parentElement ?? null;
    if (parents.length > 0 && directParent === lastDirectParent && grandParent === lastGrandParent) {
      return;
    }
    lastDirectParent = directParent;
    lastGrandParent = grandParent;
    const nextParents: HTMLElement[] = [];
    for (let p: HTMLElement | null = host; p; p = p.parentElement) {
      nextParents.push(p);
    }
    const nextSet = new Set(nextParents);
    for (const oldParent of parents) {
      if (!nextSet.has(oldParent)) oldParent.classList.remove("hg-native-underlay");
    }
    for (const nextParent of nextParents) {
      nextParent.classList.add("hg-native-underlay");
    }
    parents = nextParents;
  };
  syncAncestors();
  let prev = "", prevRot = -1, raf = 0, dirty = false;
  const unit = (n: number) => Math.min(1, Math.max(0, n));
  const position = () => {
    raf = requestAnimationFrame(position);
    syncAncestors();
    if (dirty || !innerWidth || !innerHeight) return;
    if (isIos || isHarmony) {
      const rot = host.closest(".fs-landscape") ? 90 : 0;
      if (rot !== prevRot) {
        prevRot = rot;
        void player.send("rotation", rot);
      }
    }
    const { left, top, width, height } = host.getBoundingClientRect();
    const rect = [unit(left / innerWidth), unit(top / innerHeight), unit(width / innerWidth), unit(height / innerHeight)];
    const next = rect.map(n => n.toFixed(4)).join(",");
    if (prev === next) return;
    prev = next; dirty = true;
    void player.send("layout", undefined, rect).then(() => { dirty = false; });
  };
  position();
  return () => {
    cancelAnimationFrame(raf);
    parents.forEach(p => p.classList.remove("hg-native-underlay"));
    parents = [];
  };
}
