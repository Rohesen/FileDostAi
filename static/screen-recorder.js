// Screen Recorder: record your screen, a window or a tab with your camera in a bubble you can drag
// anywhere, or just the camera (phones). Live face filters (face-fx.js) work on the camera:
// smooth skin, brighten, slim face, background blur or a new background, hair and glasses.
// Everything happens in this browser: the screen and camera are drawn onto a canvas, and
// MediaRecorder turns that into an MP4 or WebM file. Nothing is uploaded.

document.head.append(Object.assign(document.createElement("link"), { rel: "stylesheet", href: "/static/screen-recorder.css?v=40" }));

/** Writes the duration into a MediaRecorder WebM (browsers leave it out, so players can't seek). */
const WebmDuration = (() => {
  function vint(b, p) {
    const first = b[p];
    let len = 1, mask = 0x80;
    while (len <= 8 && !(first & mask)) { len++; mask >>= 1; }
    if (len > 8) return null;
    let value = first & (mask - 1), allOnes = value === mask - 1;
    for (let i = 1; i < len; i++) { value = value * 256 + b[p + i]; if (b[p + i] !== 0xff) allOnes = false; }
    return { len, value, unknown: allOnes };
  }
  function idAt(b, p) {
    const first = b[p];
    let len = 1, mask = 0x80;
    while (len <= 4 && !(first & mask)) { len++; mask >>= 1; }
    if (len > 4) return null;
    let id = 0;
    for (let i = 0; i < len; i++) id = id * 256 + b[p + i];
    return { len, id };
  }
  function sizeBytes(value, len) {
    if (value >= Math.pow(2, 7 * len) - 1) return null;
    const out = new Uint8Array(len);
    let v = value;
    for (let i = len - 1; i >= 0; i--) { out[i] = v % 256; v = Math.floor(v / 256); }
    out[0] |= 0x80 >> (len - 1);
    return out;
  }
  async function fix(blob, ms) {
    try {
      const n = Math.min(blob.size, 1 << 20);
      const b = new Uint8Array(await blob.slice(0, n).arrayBuffer());
      let p = 0;
      const ebml = idAt(b, p); if (!ebml || ebml.id !== 0x1a45dfa3) return blob;
      const es = vint(b, p + ebml.len); p += ebml.len + es.len + es.value;
      const seg = idAt(b, p); if (!seg || seg.id !== 0x18538067) return blob;
      const segSize = vint(b, p + seg.len);
      const segSizeAt = p + seg.len;
      p += seg.len + segSize.len;
      while (p < n - 12) {
        const el = idAt(b, p); if (!el) return blob;
        const sz = vint(b, p + el.len); if (!sz) return blob;
        const body = p + el.len + sz.len;
        if (el.id === 0x1549a966) {                              // Info
          let scale = 1e6, durAt = -1, durLen = 0, q = body;
          while (q < body + sz.value) {
            const c = idAt(b, q), cs = vint(b, q + c.len), cb = q + c.len + cs.len;
            if (c.id === 0x2ad7b1) { let v = 0; for (let i = 0; i < cs.value; i++) v = v * 256 + b[cb + i]; scale = v || 1e6; }
            if (c.id === 0x4489) { durAt = cb; durLen = cs.value; }
            q = cb + cs.value;
          }
          const units = (ms * 1e6) / scale;
          if (durAt >= 0) {                                      // already there: overwrite
            const out = b.slice();
            const dv = new DataView(out.buffer);
            if (durLen === 8) dv.setFloat64(durAt, units); else if (durLen === 4) dv.setFloat32(durAt, units); else return blob;
            return new Blob([out, blob.slice(n)], { type: blob.type });
          }
          const add = new Uint8Array(11);
          add.set([0x44, 0x89, 0x88]);
          new DataView(add.buffer).setFloat64(3, units);
          const newSize = sizeBytes(sz.value + 11, sz.len);
          if (!newSize) return blob;
          const end = body + sz.value;
          const head = b.slice(0, end);
          head.set(newSize, p + el.len);
          if (!segSize.unknown) {
            const s2 = sizeBytes(segSize.value + 11, segSize.len);
            if (!s2) return blob;
            head.set(s2, segSizeAt);
          }
          return new Blob([head, add, b.slice(end), blob.slice(n)], { type: blob.type });
        }
        if (sz.unknown) return blob;
        p = body + sz.value;
      }
    } catch (e) { console.warn("WebM duration fix skipped", e); }
    return blob;
  }
  return { fix };
})();

const ScreenRecorder = (() => {
  const canScreen = !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);
  const canCamera = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  const canRecord = typeof MediaRecorder !== "undefined";
  const canFloat = typeof window !== "undefined" && "documentPictureInPicture" in window;
  const SIZES = { s: 0.24, m: 0.32, l: 0.42 };
  const KEY = "filedost-recorder";
  const svg = (d, cls = "") => `<svg class="sr-ico ${cls}" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
  const ICON = {
    rec: `<svg class="sr-ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="7" fill="currentColor"/></svg>`,
    pause: svg('<path d="M9 5v14 M15 5v14"/>'),
    play: svg('<path d="M7 5l12 7-12 7z"/>'),
    stop: `<svg class="sr-ico" viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor"/></svg>`,
    screen: svg('<path d="M2.5 4.5h19v12h-19z M9 20.5h6 M12 16.5v4"/>'),
    camera: svg('<path d="M3 7h12v10H3z M15 10.5l6-3.5v10l-6-3.5"/>'),
    mic: svg('<path d="M9 5a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0z M5.5 11a6.5 6.5 0 0 0 13 0 M12 17.5V21"/>'),
    flip: svg('<path d="M4 9a8 8 0 0 1 14-3 M20 15a8 8 0 0 1-14 3 M18.5 2.5V6H15 M5.5 21.5V18H9"/>'),
    download: svg('<path d="M12 3v12 M7 10l5 5 5-5 M4 20h16"/>'),
    trim: svg('<path d="M6 8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z M6 21a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z M8 7l12 10 M8 17L20 7"/>'),
    again: svg('<path d="M4 12a8 8 0 1 0 2.5-5.8 M4 3v4.5h4.5"/>'),
    upload: svg('<path d="M12 16V4 M7 9l5-5 5 5 M4 20h16"/>'),
  };

  function load() { try { return JSON.parse(localStorage.getItem(KEY) || "{}"); } catch (e) { return {}; } }
  function save(s) { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch (e) { /* private mode */ } }
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  function fmt(ms) {
    const s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = String(s % 60).padStart(2, "0");
    return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
  }
  const mb = (b) => `${(b / 1048576).toFixed(b < 10485760 ? 1 : 0)} MB`;

  function pickMime(format) {
    // Only H.264 + AAC MP4 (level 5.1 first, so full-size 3K/4K screens encode): some browsers also put VP9 or Opus in MP4, which phones and WhatsApp often can't play.
    const mp4 = ["video/mp4;codecs=avc1.640033,mp4a.40.2", "video/mp4;codecs=avc1.640028,mp4a.40.2", "video/mp4;codecs=avc1.4d002a,mp4a.40.2", "video/mp4;codecs=avc1,mp4a.40.2"];
    const webm = ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"];
    const list = format === "mp4" ? [...mp4, ...webm] : [...webm, ...mp4];
    return list.find((t) => MediaRecorder.isTypeSupported(t)) || "";
  }
  const nativeMp4 = () => canRecord && ["video/mp4;codecs=avc1,mp4a.40.2"].some((t) => MediaRecorder.isTypeSupported(t));

  /**
   * The newest frame of a video track. Chrome hands frames over directly
   * (MediaStreamTrackProcessor), which keeps working while this tab is in the background;
   * other browsers use a hidden <video>.
   */
  function Source(track, holder, onFrame) {
    let frame = null, video = null, reader = null, closed = false;
    const s = { w: 0, h: 0, frames: 0, img: null };
    if (typeof MediaStreamTrackProcessor !== "undefined") {
      try {
        reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
        (async () => {
          try {
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              if (closed) { value.close(); break; }
              if (frame) frame.close();
              frame = value; s.img = value; s.w = value.displayWidth; s.h = value.displayHeight; s.frames++;
              if (onFrame) onFrame();
            }
          } catch (e) { /* track ended */ }
        })();
      } catch (e) { reader = null; }
    }
    if (!reader) {
      video = document.createElement("video");
      video.muted = true; video.playsInline = true; video.autoplay = true;
      video.srcObject = new MediaStream([track]);
      holder.append(video);
      video.play().catch(() => {});
      const upd = () => { if (video.readyState >= 2 && video.videoWidth) { s.img = video; s.w = video.videoWidth; s.h = video.videoHeight; s.frames++; } };
      video.addEventListener("loadeddata", upd);
      video.addEventListener("resize", upd);
      s.poll = upd;
    }
    s.close = () => {
      closed = true;
      if (reader) reader.cancel().catch(() => {});
      if (frame) { try { frame.close(); } catch (e) { /* closed */ } }
      frame = null; s.img = null;
      if (video) { video.srcObject = null; video.remove(); }
    };
    return s;
  }

  /** Calls fn about fps times a second: animation frames while visible, a worker timer when hidden. */
  function Clock(fn) {
    let fps = 30, running = false, raf = 0, last = 0, worker = null;
    const tick = () => {
      const now = performance.now();
      if (now - last < 1000 / fps - 4) return;
      last = now;
      try { fn(now); } catch (e) { console.error(e); }
    };
    const loop = () => { if (!running) return; if (!document.hidden) tick(); raf = requestAnimationFrame(loop); };
    function start(f) {
      fps = f || fps;
      if (!worker) {
        try {
          const url = URL.createObjectURL(new Blob([`let t=0;onmessage=(e)=>{clearInterval(t);if(e.data>0)t=setInterval(()=>postMessage(0),e.data)}`], { type: "text/javascript" }));
          worker = new Worker(url);
          URL.revokeObjectURL(url);
          worker.onmessage = () => { if (running && document.hidden) tick(); };
        } catch (e) { worker = null; }
      }
      if (worker) worker.postMessage(Math.round(1000 / fps));
      if (!running) { running = true; raf = requestAnimationFrame(loop); }
    }
    function stop() {
      running = false; cancelAnimationFrame(raf);
      if (worker) { worker.terminate(); worker = null; }
    }
    // A new camera or screen frame arrived. While the tab is hidden this keeps drawing steady:
    // frame callbacks are not throttled like background timers are.
    const kick = () => { if (running && document.hidden) tick(); };
    return { start, stop, kick, setFps: (f) => { fps = f; if (worker) worker.postMessage(Math.round(1000 / fps)); } };
  }

  /**
   * Screen + camera recording on Chrome and Edge runs in a worker: it reads the screen frames itself,
   * draws them with the latest camera bubble on an OffscreenCanvas and writes 30 (or 60) frames a
   * second to the recorder. A worker keeps full speed while this tab is in the background; the page
   * itself drops to ~15 fps there, which made recordings choppy.
   */
  const COMP_SRC = `
let g = null, oc = null, writer = null, scr = null, cam = null, timer = 0, stopped = false;
const st = { ticks: 0, written: 0, busy: 0, ms: 0, scr: 0, reused: 0 };
let dirty = true, last = null, pending = 0;
// The recorder side of the generator lives on the page, which Chrome slows down in the background,
// so it takes frames in bursts. Let a few wait instead of dropping them (but never pile up: memory).
const MAXQ = 8;
function send(vf) { pending++; writer.write(vf).catch(() => {}).finally(() => { pending--; }); st.written++; }
async function readScreen(readable) {
  const r = readable.getReader();
  try {
    for (;;) {
      const { value, done } = await r.read();
      if (done || stopped) { if (value) value.close(); break; }
      if (scr) scr.close();
      scr = value; st.scr++; dirty = true;
    }
  } catch (e) {}
}
function path(x, y, w, h, r) { g.beginPath(); if (g.roundRect) g.roundRect(x, y, w, h, r); else g.rect(x, y, w, h); }
// ---- WebGL drawing (fast: the screen frame stays on the graphics card) ----
let gl = null, prog = null, U = {}, texScr = null, texCam = null, ocg = null;
// Use whichever of WebGL and 2D draws faster on this computer (tried 20 frames each).
let useGL = false, trial = { gl: [], d2: [] };
function initGL() {
  try {
    gl = ocg.getContext("webgl2", { alpha: false, antialias: false, preserveDrawingBuffer: true, premultipliedAlpha: true });
    if (!gl) return false;
    const vs = "#version 300 es\\nin vec2 a;uniform vec4 uQuad;uniform vec4 uRect;uniform vec2 uCv;out vec2 vPix;out vec2 vUV;void main(){vec2 p=uQuad.xy+a*uQuad.zw;vPix=p;vUV=(p-uRect.xy)/uRect.zw;gl_Position=vec4(p.x/uCv.x*2.0-1.0,1.0-p.y/uCv.y*2.0,0.0,1.0);}";
    const fs = "#version 300 es\\nprecision highp float;in vec2 vPix;in vec2 vUV;uniform sampler2D t;uniform int uMode;uniform vec4 uRect;uniform float uR;uniform float uBW;uniform float uPad;out vec4 o;void main(){if(uMode==0){o=vec4(texture(t,vUV).rgb,1.0);return;}vec2 c=uRect.xy+uRect.zw*0.5;vec2 q=abs(vPix-c)-(uRect.zw*0.5-uR);float d=length(max(q,0.0))+min(max(q.x,q.y),0.0)-uR;float inside=1.0-smoothstep(-0.75,0.75,d);vec3 cam=texture(t,clamp(vUV,0.0,1.0)).rgb;float ring=smoothstep(-uBW-0.75,-uBW+0.75,d);vec3 col=mix(cam,vec3(0.92),ring);float sh=(1.0-smoothstep(0.0,uPad,d))*0.45*(1.0-inside);o=vec4(col*inside,inside+sh);}";
    const sh = (type, src) => { const x = gl.createShader(type); gl.shaderSource(x, src); gl.compileShader(x); if (!gl.getShaderParameter(x, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(x)); return x; };
    prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, fs));
    gl.bindAttribLocation(prog, 0, "a"); gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    gl.useProgram(prog);
    for (const n of ["uQuad", "uRect", "uCv", "t", "uMode", "uR", "uBW", "uPad"]) U[n] = gl.getUniformLocation(prog, n);
    const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const mk = () => { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE); return t; };
    texScr = mk(); texCam = mk();
    gl.uniform1i(U.t, 0); gl.uniform2f(U.uCv, ocg.width, ocg.height);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.viewport(0, 0, ocg.width, ocg.height);
    return true;
  } catch (e) { gl = null; return false; }
}
let camNew = false;
function drawGL() {
  const W = ocg.width, H = ocg.height;
  gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
  gl.activeTexture(gl.TEXTURE0);
  if (scr) {
    const sw = scr.displayWidth, sh = scr.displayHeight, s = Math.min(W / sw, H / sh), dw = sw * s, dh = sh * s;
    gl.bindTexture(gl.TEXTURE_2D, texScr);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, scr);
    const r = [(W - dw) / 2, (H - dh) / 2, dw, dh];
    gl.uniform1i(U.uMode, 0); gl.uniform4f(U.uRect, ...r); gl.uniform4f(U.uQuad, ...r);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
  if (cam && cam.bm) {
    const b = cam.b, pad = b.h * 0.08;
    gl.bindTexture(gl.TEXTURE_2D, texCam);
    if (camNew) { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, cam.bm); camNew = false; }
    gl.uniform1i(U.uMode, 1); gl.uniform4f(U.uRect, b.x, b.y, b.w, b.h);
    gl.uniform4f(U.uQuad, b.x - pad, b.y - pad, b.w + pad * 2, b.h + pad * 2);
    gl.uniform1f(U.uR, Math.min(cam.r, b.h / 2, b.w / 2)); gl.uniform1f(U.uBW, Math.max(2, b.h * 0.018)); gl.uniform1f(U.uPad, pad);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
  gl.flush();
}
function tick() {
  if (stopped || !g) return;
  const t0 = performance.now(); st.ticks++;
  if (pending >= MAXQ) { st.busy++; return; }   // recorder far behind: skip this frame
  const ts = Math.round(performance.now() * 1000);
  if (!dirty && last) {
    // Nothing new on the screen or camera: send the last picture again (cheap, no redraw).
    try { send(new VideoFrame(last, { timestamp: ts })); st.reused++; } catch (e) {}
    return;
  }
  dirty = false;
  const td = performance.now();
  if (useGL) drawGL(); else draw2d();
  const cv = useGL ? ocg : oc;
  try {
    const vf = new VideoFrame(cv, { timestamp: ts });
    pick(performance.now() - td);
    if (last) last.close();
    last = vf.clone();
    send(vf);
  } catch (e) {}
  st.ms += performance.now() - t0;
}
function pick(ms) {
  if (!gl || trial.done) return;
  const a = useGL ? trial.gl : trial.d2;
  a.push(ms);
  if (a.length < 20) return;
  if (!trial.gl.length || !trial.d2.length) { useGL = !useGL; return; }
  const avg = (x) => x.slice(5).reduce((p, q) => p + q, 0) / (x.length - 5);
  useGL = avg(trial.gl) < avg(trial.d2);
  trial.done = true; st.gl = useGL; st.glMs = +avg(trial.gl).toFixed(1); st.d2Ms = +avg(trial.d2).toFixed(1);
}
function draw2d() {
  const W = oc.width, H = oc.height;
  if (scr) {
    const sw = scr.displayWidth, sh = scr.displayHeight, s = Math.min(W / sw, H / sh), dw = sw * s, dh = sh * s;
    if (dw < W - 1 || dh < H - 1) { g.fillStyle = "#000"; g.fillRect(0, 0, W, H); }
    g.drawImage(scr, (W - dw) / 2, (H - dh) / 2, dw, dh);
  } else { g.fillStyle = "#111827"; g.fillRect(0, 0, W, H); }
  if (cam && cam.bm) {
    const b = cam.b, r = cam.r;
    g.save(); g.shadowColor = "rgba(0,0,0,0.45)"; g.shadowBlur = b.h * 0.08; g.shadowOffsetY = b.h * 0.02;
    g.fillStyle = "#111"; path(b.x, b.y, b.w, b.h, r); g.fill(); g.restore();
    g.save(); path(b.x, b.y, b.w, b.h, r); g.clip(); g.drawImage(cam.bm, b.x, b.y, b.w, b.h); g.restore();
    g.save(); g.lineWidth = Math.max(2, b.h * 0.018); g.strokeStyle = "rgba(255,255,255,0.9)"; path(b.x, b.y, b.w, b.h, r); g.stroke(); g.restore();
  }
}
onmessage = (e) => {
  const m = e.data;
  if (m.type === "start") {
    oc = new OffscreenCanvas(m.w, m.h); g = oc.getContext("2d", { alpha: false });
    ocg = new OffscreenCanvas(m.w, m.h);
    useGL = initGL();
    writer = m.writable.getWriter();
    readScreen(m.screen);
    timer = setInterval(tick, 1000 / m.fps);
  } else if (m.type === "cam") {
    if (cam && cam.bm) cam.bm.close();
    cam = m.bm ? { bm: m.bm, b: m.b, r: m.r } : null;
    dirty = true; camNew = true;
  } else if (m.type === "stop") {
    stopped = true; clearInterval(timer);
    if (scr) scr.close(); if (cam && cam.bm) cam.bm.close(); if (last) last.close();
    postMessage({ stats: st });
    writer.close().catch(() => {}).finally(() => postMessage("stopped"));
  }
};`;
  const canComp = typeof MediaStreamTrackProcessor !== "undefined" && typeof MediaStreamTrackGenerator !== "undefined"
    && typeof OffscreenCanvas !== "undefined" && typeof VideoFrame !== "undefined" && typeof Worker !== "undefined";

  /** Largest picture for each quality setting: "max" keeps the screen's own size (up to 4K), like the Snipping Tool. */
  const QSIZE = { "720": [1280, 720], "1080": [1920, 1080], max: [3840, 2160] };
  const qsize = (q) => {
    if (q !== "max") return QSIZE[q] || QSIZE["1080"];
    // The display's real pixels (a 3200x2000 laptop at 200% reports 1600x1000 x 2). Nothing we
    // capture is bigger, and tabs would otherwise be blown up to 4K.
    const d = window.devicePixelRatio || 1, w = Math.round(window.screen.width * d), h = Math.round(window.screen.height * d);
    const L = Math.max(w, h), Sh = Math.min(w, h);
    return L >= 1920 ? [Math.min(3840, L), Math.min(2160, Sh)] : QSIZE["1080"];
  };

  const configHtml = `<div id="srRoot"></div>`;

  function create(root) {
    const st = Object.assign({
      mode: canScreen ? "both" : "camera", shape: "circle", size: "m", bx: 0.14, by: 0.78, mirror: true,
      quality: document.documentElement.classList.contains("fx-lite") ? "720" : "max", fps: 30,
      format: nativeMp4() ? "mp4" : "webm", countdown: true, mic: true, sys: true, camOn: true, facing: "user", voice: "clear",
      fx: {},
    }, load());
    if (!canScreen) st.mode = "camera";
    const fx = FaceFx.Pipeline();
    fx.set(Object.assign({}, FaceFx.DEFAULTS, st.fx, { bgImage: null, bg: st.fx && st.fx.bg === "image" ? "none" : (st.fx.bg || "none") }));

    const shared = { drop: document.getElementById("dropZone"), exec: document.getElementById("btnExecute"), name: document.getElementById("saveNameRow") };
    for (const el of Object.values(shared)) if (el) el.style.display = "none";

    const opt = (v, label, cur) => `<option value="${v}"${String(cur) === String(v) ? " selected" : ""}>${label}</option>`;
    const seg = (name, items, cur) => `<div class="sr-seg" data-seg="${name}">${items.map(([v, l]) => `<button type="button" data-v="${v}" class="${String(cur) === String(v) ? "active" : ""}">${l}</button>`).join("")}</div>`;
    const slider = (id, label, v) => `<label class="sr-slider"><span>${label}</span><input type="range" id="${id}" min="0" max="100" value="${Math.round((v || 0) * 100)}"></label>`;
    const o = fx.options;

    root.innerHTML = `
      <div class="sr">
        ${!canRecord ? `<p class="sr-warn">${Icons.ui("warn")} This browser can't record video. Please use a recent Chrome, Edge, Firefox or Safari.</p>` : ""}
        <div class="sr-modes" role="tablist">
          ${canScreen ? `<button type="button" class="sr-mode" data-mode="both" role="tab">${ICON.screen}${ICON.camera}<span>Screen + camera</span></button>
          <button type="button" class="sr-mode" data-mode="screen" role="tab">${ICON.screen}<span>Screen only</span></button>` : ""}
          <button type="button" class="sr-mode" data-mode="camera" role="tab">${ICON.camera}<span>Camera only</span></button>
        </div>
        <div class="sr-main">
          <div class="sr-stagewrap">
            <div class="sr-stage" id="srStage">
              <canvas id="srCanvas" width="1280" height="720" aria-label="Recording preview. Drag the camera bubble to move it."></canvas>
              <video id="srPlayback" class="sr-playback" controls playsinline hidden></video>
              <div class="sr-empty" id="srEmpty" hidden>
                <button type="button" class="btn btn-primary" id="srPick">${ICON.screen} Choose screen, window or tab</button>
                <p>Pick what to record. You can drag your camera bubble anywhere first.</p>
              </div>
              <div class="sr-count" id="srCount" hidden></div>
              <div class="sr-status" id="srStatus" hidden></div>
              <div class="sr-live" id="srLive" hidden><span class="sr-dot"></span><span id="srLiveTime">0:00</span></div>
            </div>
            <div class="sr-bar" id="srBar">
              <button type="button" class="btn btn-primary sr-rec" id="srRec">${ICON.rec}<span>Start recording</span></button>
              <button type="button" class="btn sr-btn" id="srPause" hidden>${ICON.pause}<span>Pause</span></button>
              <button type="button" class="btn sr-btn sr-stop" id="srStop" hidden>${ICON.stop}<span>Stop</span></button>
              <button type="button" class="btn sr-btn" id="srFloat" hidden title="Show your camera in a small window that stays on top of every app. Drag it anywhere.">${ICON.camera}<span>Floating camera</span></button>
              <span class="sr-time" id="srTime"></span>
              <button type="button" class="btn sr-btn" id="srFlip" hidden title="Switch camera">${ICON.flip}<span>Flip</span></button>
            </div>
            <div class="sr-result" id="srResult" hidden>
              <p class="sr-result-info" id="srInfo"></p>
              <div class="sr-result-row">
                <button type="button" class="btn btn-primary" id="srSave">${ICON.download}<span>Download</span></button>
                <button type="button" class="btn sr-btn" id="srMp4" hidden>${ICON.download}<span>Download as MP4</span></button>
                <button type="button" class="btn sr-btn" id="srTrim">${ICON.trim}<span>Trim it</span></button>
                <button type="button" class="btn sr-btn" id="srAgain">${ICON.again}<span>Record again</span></button>
              </div>
              <div class="sr-progress" id="srProg" hidden><div class="sr-progress-bar"><span id="srProgBar"></span></div><span id="srProgText"></span></div>
            </div>
            <p class="drop-hint sr-hint" id="srHint"></p>
          </div>

          <div class="sr-side">
            <details class="sr-panel" open>
              <summary>Camera and sound</summary>
              <div class="sr-row">
                <label class="checkbox-group"><input type="checkbox" id="srCamOn"${st.camOn ? " checked" : ""}> ${ICON.camera} Camera</label>
                <select id="srCam" class="select-sm" aria-label="Camera"><option value="">Default camera</option></select>
              </div>
              <div class="sr-row">
                <label class="checkbox-group"><input type="checkbox" id="srMicOn"${st.mic ? " checked" : ""}> ${ICON.mic} Microphone</label>
                <select id="srMic" class="select-sm" aria-label="Microphone"><option value="">Default microphone</option></select>
              </div>
              <div class="sr-meter" aria-hidden="true"><span id="srMeter"></span></div>
              <label class="sr-field"><span>Voice</span>
                <select id="srVoice" class="select-sm">
                  ${opt("clear", "Clear voice (recommended)", st.voice)}
                  ${opt("clean", "Also remove echo (sound from speakers)", st.voice)}
                </select>
              </label>
              ${canScreen ? `<label class="checkbox-group sr-sys"><input type="checkbox" id="srSys"${st.sys ? " checked" : ""}> Record sound from the tab or computer too</label>` : ""}
              <div class="sr-bubble-opts" id="srBubbleOpts">
                <div class="sr-label">Camera bubble</div>
                ${seg("shape", [["circle", "Circle"], ["square", "Square"], ["wide", "Wide"]], st.shape)}
                ${seg("size", [["s", "Small"], ["m", "Medium"], ["l", "Large"]], st.size)}
              </div>
              <label class="checkbox-group"><input type="checkbox" id="srMirror"${st.mirror ? " checked" : ""}> Mirror my camera</label>
            </details>

            <details class="sr-panel" open>
              <summary>Face filters</summary>
              ${seg("preset", [["off", "Off"], ["natural", "Natural"], ["fresh", "Fresh"], ["studio", "Studio"]], "")}
              ${slider("srSmooth", "Smooth skin", o.smooth)}
              ${slider("srLight", "Brighten", o.light)}
              ${slider("srWarm", "Warmth", o.warm)}
              ${slider("srSlim", "Slim face", o.slim)}
              ${slider("srEyes", "Bigger eyes", o.eyes)}
              <label class="sr-field"><span>Background</span>
                <select id="srBg" class="select-sm">
                  ${[["none", "Keep my background"], ["blur", "Blur"], ["blur-strong", "Strong blur"], ["studio", "Studio"], ["office", "Office"], ["night", "City lights"], ["color", "Plain colour"], ["image", "My own picture…"]].map(([v, l]) => opt(v, l, o.bg)).join("")}
                </select>
              </label>
              <div class="sr-row sr-bgextra">
                <input type="color" id="srBgColor" value="${o.bgColor}" aria-label="Background colour" hidden>
                <button type="button" class="btn btn-xs" id="srBgPick" hidden>${ICON.upload} Choose picture</button>
                <input type="file" id="srBgFile" accept="image/*" hidden>
              </div>
              <label class="sr-field"><span>Hair</span>
                <select id="srHair" class="select-sm">
                  ${[["none", "None"], ["crop", "Short crop"], ["sidepart", "Side part"], ["quiff", "Quiff"], ["curly", "Curly"]].map(([v, l]) => opt(v, l, o.hair)).join("")}
                </select>
              </label>
              <div class="sr-swatches" id="srHairColor" ${o.hair === "none" ? "hidden" : ""}>
                ${[["black", "#1a1512"], ["darkbrown", "#4a2e1e"], ["brown", "#7a4f30"], ["grey", "#9a9692"]].map(([v, c]) => `<button type="button" data-v="${v}" style="background:${c}" class="${o.hairColor === v ? "active" : ""}" aria-label="${v}"></button>`).join("")}
              </div>
              <label class="sr-field"><span>Glasses</span>
                <select id="srGlasses" class="select-sm">
                  ${[["none", "None"], ["round", "Round"], ["square", "Square"], ["shades", "Sunglasses"]].map(([v, l]) => opt(v, l, o.glasses)).join("")}
                </select>
              </label>
              <p class="sr-note">Filters only change the camera. Face tracking runs on your device.</p>
            </details>

            <details class="sr-panel">
              <summary>Quality</summary>
              <div class="sr-label">Size</div>
              ${seg("quality", [["720", "720p"], ["1080", "1080p"], ["max", "Full sharp"]], st.quality)}
              <div class="sr-label">Smoothness</div>
              ${seg("fps", [["30", "30 fps"], ["60", "60 fps"]], st.fps)}
              <div class="sr-label">File type</div>
              ${seg("format", [["mp4", "MP4"], ["webm", "WebM"]], st.format)}
              <label class="checkbox-group"><input type="checkbox" id="srCountdown"${st.countdown ? " checked" : ""}> 3-second countdown</label>
            </details>
          </div>
        </div>
      </div>`;

    const $ = (id) => root.querySelector("#" + id);
    const canvas = $("srCanvas");
    const g = canvas.getContext("2d");
    const holder = document.createElement("div");
    holder.className = "sr-holder";
    document.body.append(holder);

    let screen = null, cam = null, mic = null;
    let scrSrc = null, camSrc = null;
    let ac = null, analyser = null, micNode = null, mixDest = null, voice = null, levelAt = 0;
    let rec = null, chunks = [], bytes = 0, mime = "", startedAt = 0, pausedFor = 0, pauseAt = 0;
    let result = null, playUrl = "", capture = null, countdownTimer = 0, timeTimer = 0, destroyed = false;
    let faceCx = 0.5, faceCy = 0.45, dragging = null, abort = null;
    let bgImage = null, bgImageId = 0;
    let pip = null, pipCanvas = null, pipG = null, pipBar = null, genWriter = null;
    let comp = null, compTrack = null, compBusy = false, camTmp = null, lastStats = null;
    const clock = Clock(draw);

    const persist = () => save({ ...st, fx: { ...fx.options, bgImage: undefined } });
    const hint = (t) => { $("srHint").textContent = t || ""; };
    const toast = (m, type = "error") => (typeof showToast === "function" ? showToast(m, type) : console.warn(m));

    // ---------- Canvas size ----------

    function targetSize() {
      let [long, short] = qsize(st.quality);
      // Drawing the camera into full-size frames is too slow on laptops (7 fps at 2880 px), so
      // with the bubble drawn in we stay at 1080p. Full size is for Screen only.
      if (st.mode === "both") { long = Math.min(long, 1920); short = Math.min(short, 1080); }
      let w = 16, h = 9;
      if (st.mode === "camera" && camSrc && camSrc.w) { w = camSrc.w; h = camSrc.h; } else if (st.mode !== "camera" && scrSrc && scrSrc.w) { w = scrSrc.w; h = scrSrc.h; }
      const s = Math.min(1, w >= h ? Math.min(long / w, short / h) : Math.min(short / w, long / h));
      if (w <= 16) return [long, short];
      return [even(w * s), even(h * s)];
    }
    function fitCanvas() {
      if (rec) return;                                   // never change size mid-recording
      const [w, h] = targetSize();
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
      $("srStage").style.aspectRatio = `${w} / ${h}`;
      $("srStage").classList.toggle("sr-portrait", h > w);
    }

    // ---------- Drawing ----------

    function bubbleRect() {
      const W = canvas.width, H = canvas.height;
      const d = Math.round(Math.min(W, H) * SIZES[st.size]);
      const bw = st.shape === "wide" ? Math.round(d * 16 / 9) : d;
      const m = Math.round(Math.min(W, H) * 0.03);
      let x = st.bx * W - bw / 2, y = st.by * H - d / 2;
      x = Math.max(m, Math.min(W - bw - m, x)); y = Math.max(m, Math.min(H - d - m, y));
      return { x, y, w: bw, h: d };
    }

    let camCache = null, camCacheAt = -1;
    function camImage() {
      if (!camSrc || !camSrc.img || !camSrc.w) return null;
      if (camSrc.poll) return camImageNow();                            // <video> fallback: no frame counter
      if (camCacheAt === camSrc.frames && camCache) return camCache;   // same camera frame: reuse
      camCacheAt = camSrc.frames;
      camCache = camImageNow();
      return camCache;
    }
    function camImageNow() {
      if (camSrc.poll) camSrc.poll();
      const r = fx.process(camSrc.img, camSrc.w, camSrc.h);
      if (r.face) {
        faceCx += (r.face.x + r.face.w / 2 - faceCx) * 0.12;
        faceCy += (r.face.y + r.face.h * 0.45 - faceCy) * 0.12;
      } else { faceCx += (0.5 - faceCx) * 0.05; faceCy += (0.45 - faceCy) * 0.05; }
      return { img: r.canvas || camSrc.img, w: camSrc.w, h: camSrc.h, face: r.face };
    }

    /** Draws the camera picture to fill (x, y, w, h), cropped around the face when we know where it is. */
    function drawCam(c, x, y, w, h, follow, gx = g) {
      const scale = Math.max(w / c.w, h / c.h);
      const sw = w / scale, sh = h / scale;
      const cx = follow ? faceCx * c.w : c.w / 2, cy = follow ? faceCy * c.h : c.h / 2;
      const sx = Math.max(0, Math.min(c.w - sw, cx - sw / 2)), sy = Math.max(0, Math.min(c.h - sh, cy - sh / 2));
      gx.save();
      if (st.mirror) { gx.translate(x + w, y); gx.scale(-1, 1); gx.drawImage(c.img, c.w - sx - sw, sy, sw, sh, 0, 0, w, h); } else gx.drawImage(c.img, sx, sy, sw, sh, x, y, w, h);
      gx.restore();
    }

    function roundRect(x, y, w, h, r) {
      g.beginPath();
      if (g.roundRect) g.roundRect(x, y, w, h, r); else g.rect(x, y, w, h);
    }

    function drawBubble(c) {
      const b = bubbleRect();
      const r = st.shape === "circle" ? b.h / 2 : b.h * 0.14;
      g.save();
      g.shadowColor = "rgba(0,0,0,0.45)"; g.shadowBlur = b.h * 0.08; g.shadowOffsetY = b.h * 0.02;
      g.fillStyle = "#111"; roundRect(b.x, b.y, b.w, b.h, r); g.fill();
      g.restore();
      g.save();
      roundRect(b.x, b.y, b.w, b.h, r); g.clip();
      if (c) drawCam(c, b.x, b.y, b.w, b.h, st.shape !== "wide");
      else { g.fillStyle = "#1f2937"; g.fillRect(b.x, b.y, b.w, b.h); }
      g.restore();
      g.save();
      g.lineWidth = Math.max(2, b.h * 0.018); g.strokeStyle = "rgba(255,255,255,0.9)";
      roundRect(b.x, b.y, b.w, b.h, r); g.stroke();
      g.restore();
    }

    function compCam() {
      const show = st.camOn;
      if (!show) { comp.postMessage({ type: "cam", bm: null }); return; }
      const c = camImage();
      if (!c) return;
      const b = bubbleRect();
      const r = st.shape === "circle" ? b.h / 2 : b.h * 0.14;
      if (!camTmp) camTmp = document.createElement("canvas");
      const w = Math.round(b.w), h = Math.round(b.h);
      if (camTmp.width !== w || camTmp.height !== h) { camTmp.width = w; camTmp.height = h; }
      drawCam(c, 0, 0, w, h, st.shape !== "wide", camTmp.getContext("2d"));
      // A VideoFrame is made right away (createImageBitmap could wait while the tab is hidden,
      // which froze the bubble).
      let vf;
      try { vf = new VideoFrame(camTmp, { timestamp: 0 }); } catch (e) { return; }
      comp.postMessage({ type: "cam", bm: vf, b, r }, [vf]);
    }
    function startComp(fps) {
      if (!canComp || !scrSrc) return null;
      try {
        const gen = new MediaStreamTrackGenerator({ kind: "video" });
        compTrack = screen.getVideoTracks()[0].clone();
        const readable = new MediaStreamTrackProcessor({ track: compTrack }).readable;
        const url = URL.createObjectURL(new Blob([COMP_SRC], { type: "text/javascript" }));
        comp = new Worker(url);
        URL.revokeObjectURL(url);
        comp.onmessage = (e) => {
          const t = e.data && e.data.stats;
          if (!t) return;
          lastStats = { ...t, avgMs: t.ticks ? +(t.ms / t.ticks).toFixed(1) : 0 };
          console.info("FileDost recorder stats", lastStats);
          // Short speed note under the result (helps us tune slow laptops).
          const secs = Math.max(1, elapsed() / 1000);
          setTimeout(() => { $("srInfo").textContent += `  ·  Speed: ${(lastStats.written / secs).toFixed(0)} fps (screen ${(lastStats.scr / secs).toFixed(0)}, ${lastStats.avgMs} ms, ${lastStats.reused} same, ${lastStats.busy} busy, ${lastStats.gl ? "gpu" : "2d"} ${lastStats.glMs || "-"}/${lastStats.d2Ms || "-"} ms)`; }, 300);
        };
        comp.postMessage({ type: "start", w: canvas.width, h: canvas.height, fps, screen: readable, writable: gen.writable }, [readable, gen.writable]);
        return gen;
      } catch (e) {
        console.warn("Recorder worker unavailable, drawing on the page instead", e);
        stopComp();
        return null;
      }
    }
    function stopComp() {
      if (comp) {
        const w = comp;
        w.postMessage({ type: "stop" });
        setTimeout(() => w.terminate(), 1500);
      }
      if (compTrack) compTrack.stop();
      comp = null; compTrack = null; compBusy = false;
    }

    function drawPlaceholder() {
      const W = canvas.width, H = canvas.height;
      const gr = g.createLinearGradient(0, 0, W, H);
      gr.addColorStop(0, "#111827"); gr.addColorStop(1, "#1f2024");
      g.fillStyle = gr; g.fillRect(0, 0, W, H);
      g.strokeStyle = "rgba(255,255,255,0.05)"; g.lineWidth = 1;
      const step = Math.round(H / 12);
      g.beginPath();
      for (let x = step; x < W; x += step) { g.moveTo(x, 0); g.lineTo(x, H); }
      for (let y = step; y < H; y += step) { g.moveTo(0, y); g.lineTo(W, y); }
      g.stroke();
    }

    function draw(now) {
      if (destroyed) return;
      if (voice && now - levelAt > 100) { levelAt = now; voice.level(); }
      // Screen only while hidden: the recorder takes the screen directly, the preview can rest.
      if (rec && st.mode === "screen" && document.hidden) return;
      const W = canvas.width, H = canvas.height;
      if (st.mode === "camera") {
        const c = camImage();
        if (c) drawCam(c, 0, 0, W, H, false); else drawPlaceholder();
      } else {
        if (comp) {
          // The worker draws the recording; here we only send it the camera bubble. While the tab
          // is hidden nobody sees this preview, so skip it.
          compCam();
          if (document.hidden) { if (pip && st.camOn) drawFloat(camImage()); return; }
        }
        if (scrSrc && scrSrc.poll) scrSrc.poll();
        if (scrSrc && scrSrc.img && scrSrc.w) {
          const s = Math.min(W / scrSrc.w, H / scrSrc.h);
          const dw = scrSrc.w * s, dh = scrSrc.h * s;
          if (dw < W - 1 || dh < H - 1) { g.fillStyle = "#000"; g.fillRect(0, 0, W, H); }
          g.drawImage(scrSrc.img, (W - dw) / 2, (H - dh) / 2, dw, dh);
          if (Math.abs(canvas.width / canvas.height - scrSrc.w / scrSrc.h) > 0.01 && !rec) fitCanvas();
        } else drawPlaceholder();
        if (st.mode === "both" && st.camOn) {
          const c = camImage();
          if (pip) drawFloat(c);
          // Always draw the bubble into the video: Chrome leaves its own floating (picture-in-picture)
          // windows out of screen recordings, so the floating camera is only a preview for you.
          drawBubble(c);
        }
      }
      if (analyser && !document.hidden) meter();
      if (genWriter && rec && rec.state === "recording") pushFrame(now);
    }
    function pushFrame(now) {
      // Skip a frame rather than queue them up when the encoder is busy (queued frames eat memory).
      if (genWriter.desiredSize !== null && genWriter.desiredSize <= 0) return;
      let vf;
      try { vf = new VideoFrame(canvas, { timestamp: Math.round(now * 1000) }); } catch (e) { return; }
      genWriter.write(vf).catch(() => {});
    }

    // ---------- Floating camera (Document Picture-in-Picture, Chrome and Edge) ----------

    function surface() {
      const t = screen && screen.getVideoTracks()[0];
      try { return (t && t.getSettings().displaySurface) || ""; } catch (e) { return ""; }
    }
    function updateFloatBar() {
      if (!pipBar) return;
      const on = !!rec && rec.state !== "inactive", paused = on && rec.state === "paused";
      pipBar.hidden = !on;
      if (!on) return;
      pipBar.classList.toggle("paused", paused);
      pipBar.querySelector(".t").textContent = fmt(elapsed());
      pipBar.querySelector(".p").textContent = paused ? "Resume" : "Pause";
    }
    function drawFloat(c) {
      if (!pipCanvas) return;
      const W = pipCanvas.width, H = pipCanvas.height;
      if (c) drawCam(c, 0, 0, W, H, true, pipG);
      else { pipG.fillStyle = "#1f2937"; pipG.fillRect(0, 0, W, H); }
    }
    async function openFloat() {
      if (!canFloat) return;
      if (pip) { pip.close(); return; }
      let win;
      try {
        win = await documentPictureInPicture.requestWindow({ width: 260, height: 260 });
      } catch (e) {
        console.warn(e);
        hint("This browser couldn't open the floating camera window.");
        return;
      }
      if (destroyed) { win.close(); return; }
      const d = win.document;
      d.title = "Your camera";
      const style = d.createElement("style");
      style.textContent = "html,body{margin:0;height:100%;background:#000;overflow:hidden;font-family:system-ui,sans-serif}canvas{display:block;width:100vw;height:100vh}"
        + ".bar{position:fixed;left:50%;bottom:8px;transform:translateX(-50%);display:flex;align-items:center;gap:6px;padding:4px 6px 4px 10px;border-radius:999px;background:rgba(17,24,39,.82);color:#fff;font-size:13px;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap}"
        + ".bar[hidden]{display:none}.dot{width:9px;height:9px;border-radius:50%;background:#ef4444;animation:b 1.2s infinite}.paused .dot{background:#f59e0b;animation:none}@keyframes b{50%{opacity:.3}}"
        + ".bar button{border:0;border-radius:999px;padding:4px 9px;font:inherit;font-size:12px;cursor:pointer;background:rgba(255,255,255,.16);color:#fff}.bar button.stop{background:#ef4444}";
      d.head.append(style);
      pipCanvas = d.createElement("canvas");
      pipG = pipCanvas.getContext("2d", { alpha: false });
      const bar = d.createElement("div");
      bar.className = "bar";
      bar.hidden = true;
      bar.innerHTML = '<span class="dot"></span><span class="t">0:00</span><button class="p" type="button">Pause</button><button class="stop" type="button">Stop</button>';
      bar.querySelector(".p").addEventListener("click", togglePause);
      bar.querySelector(".stop").addEventListener("click", stopRecording);
      d.body.append(pipCanvas, bar);
      pipBar = bar;
      // The floating window stays visible while the page tab is hidden, so its own timer is not throttled.
      win.setInterval(updateFloatBar, 250);
      const size = () => {
        const r = win.devicePixelRatio || 1;
        pipCanvas.width = Math.max(2, Math.round(win.innerWidth * r));
        pipCanvas.height = Math.max(2, Math.round(win.innerHeight * r));
      };
      size();
      win.addEventListener("resize", size);
      win.addEventListener("pagehide", () => { pip = null; pipCanvas = null; pipG = null; pipBar = null; fitCanvas(); updateUi(); });
      pip = win;
      fitCanvas();
      updateUi();
      hint("Your camera is floating on top of every app so you can see yourself while you record. Drag it where you like. The video gets your camera in the bubble you placed here.");
    }

    // ---------- Devices ----------

    async function listDevices() {
      try {
        const list = await navigator.mediaDevices.enumerateDevices();
        const fill = (sel, kind, label) => {
          const cur = sel.value;
          const items = list.filter((d) => d.kind === kind);
          sel.innerHTML = `<option value="">${label}</option>` + items.map((d, i) => `<option value="${d.deviceId}">${escapeHtml(d.label || `${kind === "videoinput" ? "Camera" : "Microphone"} ${i + 1}`)}</option>`).join("");
          if ([...sel.options].some((op) => op.value === cur)) sel.value = cur;
        };
        fill($("srCam"), "videoinput", "Default camera");
        fill($("srMic"), "audioinput", "Default microphone");
        $("srFlip").hidden = !(st.mode === "camera" && list.filter((d) => d.kind === "videoinput").length > 1 && matchMedia("(pointer: coarse)").matches);
      } catch (e) { /* no device list */ }
    }

    async function startCam() {
      stopCam();
      if (!canCamera || !st.camOn || st.mode === "screen") return;
      const big = st.quality !== "720";
      const portrait = st.mode === "camera" && matchMedia("(orientation: portrait)").matches && matchMedia("(pointer: coarse)").matches;
      const id = $("srCam").value;
      const video = {
        width: { ideal: portrait ? (big ? 1080 : 720) : (big ? 1920 : 1280) },
        height: { ideal: portrait ? (big ? 1920 : 1280) : (big ? 1080 : 720) },
        frameRate: { ideal: Number(st.fps) },
      };
      if (id) video.deviceId = { exact: id }; else video.facingMode = st.facing;
      try {
        cam = await navigator.mediaDevices.getUserMedia({ video, audio: false });
      } catch (e) {
        console.warn(e);
        hint("Camera is off: the browser didn't allow it, or another app is using it. You can still record the screen.");
        return;
      }
      if (destroyed) { cam.getTracks().forEach((t) => t.stop()); return; }
      camSrc = Source(cam.getVideoTracks()[0], holder, () => clock.kick());
      listDevices();
      waitSize(camSrc);
    }
    function stopCam() {
      if (camSrc) camSrc.close();
      if (cam) cam.getTracks().forEach((t) => t.stop());
      cam = null; camSrc = null;
    }
    function waitSize(src) {
      let n = 0;
      const t = setInterval(() => { if (src.poll) src.poll(); if (src.w || ++n > 50) { clearInterval(t); fitCanvas(); } }, 100);
    }

    function audioCtx() {
      if (!ac) {
        try { ac = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 48000 }); }
        catch (e) { ac = new (window.AudioContext || window.webkitAudioContext)(); }
      }
      if (ac.state === "suspended") ac.resume().catch(() => {});
      return ac;
    }

    /**
     * The microphone path: the browser's own noise removal and volume control (what Meet and
     * Loom-style recorders use), plus a low-rumble cut. No extra compressor or limiter: squeezing
     * loud syllables made a crackly "khich" sound.
     */
    function VoiceChain(ctx, stream) {
      const src = ctx.createMediaStreamSource(stream);
      const hp = ctx.createBiquadFilter(); hp.type = "highpass"; hp.frequency.value = 80; hp.Q.value = 0.7;
      const out = ctx.createMediaStreamDestination();
      out.channelCount = 1;
      src.connect(hp); hp.connect(out);
      return {
        out: hp,
        track: out.stream.getAudioTracks()[0],
        level() {},
        close() {
          try { src.disconnect(); } catch (e) { /* gone */ }
          out.stream.getTracks().forEach((t) => t.stop());
        },
      };
    }

    async function startMic() {
      stopMic();
      if (!canCamera || !st.mic) return;
      const id = $("srMic").value;
      const clean = st.voice === "clean";
      try {
        mic = await navigator.mediaDevices.getUserMedia({
          audio: {
            deviceId: id ? { exact: id } : undefined,
            // Browser noise removal and volume control on (clean, steady voice, like the reference video).
            // Echo cancelling cuts words, so only when asked.
            echoCancellation: clean, noiseSuppression: true, autoGainControl: true,
            channelCount: { ideal: 1 }, sampleRate: { ideal: 48000 }, sampleSize: { ideal: 16 },
          },
          video: false,
        });
      } catch (e) {
        console.warn(e);
        hint("Microphone is off: the browser didn't allow it.");
        return;
      }
      if (destroyed) { mic.getTracks().forEach((t) => t.stop()); return; }
      try {
        const ctx = audioCtx();
        voice = VoiceChain(ctx, mic);
        analyser = ctx.createAnalyser(); analyser.fftSize = 512;
        voice.out.connect(analyser);
      } catch (e) { console.warn(e); voice = null; analyser = null; }
      listDevices();
      const label = (mic.getAudioTracks()[0] || {}).label || "";
      if (/hands-?free|headset|bluetooth|airpods|buds|\bbt\b/i.test(label)) {
        hint("Tip: Bluetooth earphone mics sound like a phone call. For a clearer voice, pick your laptop or a wired mic in the Microphone list.");
      }
    }
    function stopMic() {
      if (voice) { voice.close(); voice = null; }
      if (mic) mic.getTracks().forEach((t) => t.stop());
      mic = null; micNode = null; analyser = null;
      $("srMeter").style.width = "0";
    }
    const meterBuf = new Uint8Array(512);
    function meter() {
      analyser.getByteTimeDomainData(meterBuf);
      let s = 0;
      for (let i = 0; i < meterBuf.length; i++) { const v = (meterBuf[i] - 128) / 128; s += v * v; }
      $("srMeter").style.width = `${Math.min(100, Math.sqrt(s / meterBuf.length) * 380)}%`;
    }

    async function pickScreen() {
      if (!canScreen) return false;
      const [qw, qh] = qsize(st.quality);
      let s;
      try {
        s = await navigator.mediaDevices.getDisplayMedia({
          video: { width: { ideal: qw, max: qw }, height: { ideal: qh, max: qh }, frameRate: { ideal: Number(st.fps), max: Number(st.fps) }, cursor: "always" },
          audio: st.sys ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false,
          selfBrowserSurface: "exclude", surfaceSwitching: "include", systemAudio: "include",
        });
      } catch (e) {
        if (e && e.name !== "NotAllowedError") console.warn(e);
        hint(e && e.name === "NotAllowedError" ? "Screen sharing was cancelled. Click “Choose screen” to try again." : "This browser couldn't share the screen.");
        return false;
      }
      if (destroyed) { s.getTracks().forEach((t) => t.stop()); return false; }
      stopScreen();
      screen = s;
      const vt = s.getVideoTracks()[0];
      if ("contentHint" in vt) vt.contentHint = "detail";
      vt.addEventListener("ended", () => {
        if (screen !== s) return;
        if (rec) stopRecording(); else { stopScreen(); updateUi(); }
      });
      scrSrc = Source(vt, holder, () => clock.kick());
      waitSize(scrSrc);
      updateUi();
      return true;
    }
    function stopScreen() {
      if (scrSrc) scrSrc.close();
      if (screen) screen.getTracks().forEach((t) => t.stop());
      screen = null; scrSrc = null;
    }

    // ---------- Recording ----------

    function audioTrack() {
      const sys = screen && st.sys && st.mode !== "camera" && screen.getAudioTracks().length ? new MediaStream(screen.getAudioTracks()) : null;
      const useMic = mic && st.mic;
      if (!useMic && !sys) return null;
      if (useMic && !voice) return mic.getAudioTracks()[0];          // no Web Audio: raw mic
      if (!sys) return voice.track;
      const ctx = audioCtx();
      mixDest = ctx.createMediaStreamDestination();
      if (useMic) voice.out.connect(mixDest);
      ctx.createMediaStreamSource(sys).connect(mixDest);
      return mixDest.stream.getAudioTracks()[0];
    }

    async function begin() {
      if (!canRecord) return;
      if (ac && ac.state === "suspended") await ac.resume().catch(() => {});
      if (st.mode !== "camera" && !screen) { if (!(await pickScreen())) return; }
      if (st.mode !== "screen" && st.camOn && !cam) await startCam();
      if (st.mode === "camera" && !cam) { hint("Turn on the camera to record it."); return; }
      if (st.mic && !mic) await startMic();
      if (ac && ac.state === "suspended") await ac.resume().catch(() => {});
      fitCanvas();
      if (st.countdown) {
        $("srRec").disabled = true;
        let n = 3;
        const box = $("srCount");
        box.hidden = false; box.textContent = n;
        await new Promise((resolve) => {
          countdownTimer = setInterval(() => {
            n--;
            if (n <= 0 || destroyed) { clearInterval(countdownTimer); box.hidden = true; resolve(); } else box.textContent = n;
          }, 1000);
        });
        $("srRec").disabled = false;
        if (destroyed) return;
      }
      startRecording();
    }

    function startRecording() {
      mime = pickMime(st.format);
      const fps = Number(st.fps);
      let video;
      if (st.mode === "screen") video = screen.getVideoTracks()[0];
      else {
        // Chrome and Edge: we hand each drawn picture to the recorder ourselves (a track generator).
        // canvas.captureStream slows to ~10 fps, or stops, once this tab is in the background,
        // which is exactly when people record another window.
        const wgen = st.mode === "both" ? startComp(fps) : null;
        if (wgen) { capture = new MediaStream([wgen]); video = wgen; }
        else if (typeof MediaStreamTrackGenerator !== "undefined" && typeof VideoFrame !== "undefined") {
          try {
            const gen = new MediaStreamTrackGenerator({ kind: "video" });
            genWriter = gen.writable.getWriter();
            capture = new MediaStream([gen]); video = gen;
          } catch (e) { genWriter = null; capture = null; }
        }
        if (!capture) { capture = canvas.captureStream(fps); video = capture.getVideoTracks()[0]; }
        if ("contentHint" in video) video.contentHint = "detail";   // keep text sharp, even when scrolling
      }
      const a = audioTrack();
      const stream = new MediaStream(a ? [video, a] : [video]);
      // About what the Snipping Tool uses: ~0.13 bits per pixel per frame (3200x2000 at 30 fps = 25 Mbps).
      const bits = Math.round(Math.max(4e6, Math.min(40e6, canvas.width * canvas.height * fps * 0.13 * (fps === 60 ? 0.75 : 1))));
      try {
        rec = new MediaRecorder(stream, { mimeType: mime || undefined, videoBitsPerSecond: bits, audioBitsPerSecond: 192000 });
      } catch (e) {
        console.warn(e);
        rec = new MediaRecorder(stream);
      }
      mime = rec.mimeType || mime || "video/webm";
      chunks = []; bytes = 0; pausedFor = 0; pauseAt = 0;
      rec.ondataavailable = (e) => { if (e.data && e.data.size) { chunks.push(e.data); bytes += e.data.size; } };
      rec.onstop = finish;
      rec.onerror = (e) => { console.warn(e); toast("Recording stopped because of an error in the browser."); };
      rec.start(1000);
      startedAt = performance.now();
      timeTimer = setInterval(tickTime, 250);
      updateUi();
      hint(st.mode === "camera" ? "" : "Recording. Go to the window or tab you want to show; come back here or use the browser's Stop sharing button to finish.");
    }

    function elapsed() { return (pauseAt || performance.now()) - startedAt - pausedFor; }
    function tickTime() {
      const t = fmt(elapsed());
      $("srTime").textContent = `${t}  ·  ${mb(bytes)}`;
      $("srLiveTime").textContent = t;
    }

    function togglePause() {
      if (!rec) return;
      if (rec.state === "recording") { rec.pause(); pauseAt = performance.now(); } else if (rec.state === "paused") { pausedFor += performance.now() - pauseAt; pauseAt = 0; rec.resume(); }
      updateUi();
    }

    function stopRecording() {
      if (!rec || rec.state === "inactive") return;
      if (pauseAt) { pausedFor += performance.now() - pauseAt; pauseAt = 0; }
      rec.stop();
    }

    async function finish() {
      const ms = elapsed();
      clearInterval(timeTimer);
      stopComp();
      if (genWriter) { genWriter.close().catch(() => {}); genWriter = null; }
      if (capture) { capture.getTracks().forEach((t) => t.stop()); capture = null; }
      if (mixDest) { if (voice) { try { voice.out.disconnect(mixDest); } catch (e) { /* gone */ } } mixDest.stream.getTracks().forEach((t) => t.stop()); mixDest = null; }
      rec = null;
      if (destroyed) return;
      const type = mime.split(";")[0] || "video/webm";
      let blob = new Blob(chunks, { type });
      chunks = [];
      if (type === "video/webm") blob = await WebmDuration.fix(blob, ms);
      const d = new Date(), p2 = (n) => String(n).padStart(2, "0");
      const ext = type === "video/mp4" ? "mp4" : "webm";
      const name = `Recording_${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}_${p2(d.getHours())}${p2(d.getMinutes())}.${ext}`;
      result = { blob, name, ms, ext };
      if (playUrl) URL.revokeObjectURL(playUrl);
      playUrl = URL.createObjectURL(blob);
      const pb = $("srPlayback");
      pb.src = playUrl;
      $("srInfo").textContent = `${name}  ·  ${fmt(ms)} long  ·  ${mb(blob.size)}. Saved on this device only, nothing was uploaded.`;
      $("srMp4").hidden = ext === "mp4" || typeof MediaTool === "undefined";
      if (ext !== "mp4" && st.format === "mp4") $("srInfo").textContent += " This browser records WebM; use Download as MP4 to convert it here.";
      hint("");
      updateUi();
    }

    async function toMp4() {
      if (!result || typeof MediaTool === "undefined") return;
      const btn = $("srMp4");
      btn.disabled = true;
      $("srProg").hidden = false;
      abort = new AbortController();
      const cctx = {
        signal: abort.signal,
        progress: (f, label) => { $("srProgBar").style.width = `${Math.round(Math.max(0, Math.min(1, f)) * 100)}%`; $("srProgText").textContent = label || ""; },
      };
      try {
        const file = new File([result.blob], result.name, { type: "video/webm" });
        const secs = result.ms / 1000;
        const data = await MediaTool.withInput(cctx, file, 0.25, async (f, path) => {
          await MediaTool.exec(cctx, f, ["-i", path, "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", "out.mp4"], { duration: secs, label: "Making the MP4", from: 0.25, to: 1 });
          return MediaTool.readOut(f, "out.mp4");
        });
        downloadBlob(new Blob([data], { type: "video/mp4" }), result.name.replace(/\.webm$/, ".mp4"));
        cctx.progress(1, "Done. The MP4 is in your downloads.");
      } catch (e) {
        if (!(e && e.cancelled)) { console.warn(e); toast(e && e.message ? e.message : "Couldn't make the MP4."); }
        $("srProg").hidden = true;
      } finally {
        btn.disabled = false; abort = null;
      }
    }

    function again() {
      result = null;
      if (playUrl) { $("srPlayback").removeAttribute("src"); $("srPlayback").load(); URL.revokeObjectURL(playUrl); playUrl = ""; }
      $("srProg").hidden = true;
      updateUi();
    }

    // ---------- UI ----------

    function updateUi() {
      root.querySelectorAll(".sr-mode").forEach((b) => b.classList.toggle("active", b.dataset.mode === st.mode));
      const recording = !!rec, paused = rec && rec.state === "paused";
      const showResult = !!result && !recording;
      canvas.hidden = showResult;
      $("srPlayback").hidden = !showResult;
      $("srResult").hidden = !showResult;
      $("srBar").hidden = showResult;
      $("srEmpty").hidden = !(st.mode !== "camera" && !screen && !showResult && !recording);
      $("srRec").hidden = recording;
      $("srPause").hidden = !recording;
      $("srStop").hidden = !recording;
      $("srLive").hidden = !recording;
      $("srLive").classList.toggle("paused", !!paused);
      $("srPause").innerHTML = paused ? `${ICON.play}<span>Resume</span>` : `${ICON.pause}<span>Pause</span>`;
      if (!recording) $("srTime").textContent = "";
      $("srBubbleOpts").hidden = st.mode !== "both";
      $("srFloat").hidden = !canFloat || st.mode !== "both" || !st.camOn;
      updateFloatBar();
      $("srFloat").classList.toggle("active", !!pip);
      $("srFloat").querySelector("span").textContent = pip ? "Hide floating camera" : "Floating camera";
      root.querySelectorAll(".sr-side input, .sr-side select, .sr-seg[data-seg=quality] button, .sr-seg[data-seg=fps] button, .sr-seg[data-seg=format] button, .sr-mode")
        .forEach((el) => {
          const live = el.closest(".sr-seg[data-seg=shape], .sr-seg[data-seg=size], .sr-seg[data-seg=preset]") || /^sr(Smooth|Light|Warm|Slim|Eyes|Bg|BgColor|Hair|Glasses|Mirror)$/.test(el.id);
          el.disabled = recording && !live;
        });
      const sysBox = $("srSys");
      if (sysBox) sysBox.closest("label").hidden = st.mode === "camera";
      canvas.classList.toggle("sr-draggable", st.mode === "both" && !recording);
      $("srCanvas").style.cursor = "";
    }

    function setMode(m) {
      if (rec || m === st.mode) return;
      st.mode = m; persist();
      if (m === "screen") stopCam(); else if (st.camOn && !cam) startCam();
      if (m === "camera") stopScreen();
      if (m !== "both" && pip) pip.close();
      fitCanvas(); updateUi(); listDevices();
      hint(m === "camera" ? "Records just your camera, with filters. Great on phones." : "");
    }

    function applyFx(o) {
      fx.set(o);
      const v = fx.options;
      $("srSmooth").value = Math.round(v.smooth * 100); $("srLight").value = Math.round(v.light * 100);
      $("srWarm").value = Math.round(v.warm * 100); $("srSlim").value = Math.round(v.slim * 100); $("srEyes").value = Math.round(v.eyes * 100);
      $("srBg").value = v.bg; $("srHair").value = v.hair; $("srGlasses").value = v.glasses;
      $("srBgColor").hidden = v.bg !== "color";
      $("srBgPick").hidden = v.bg !== "image";
      $("srBgPick").parentElement.hidden = v.bg !== "color" && v.bg !== "image";
      $("srHairColor").hidden = v.hair === "none";
      root.querySelectorAll("#srHairColor button").forEach((b) => b.classList.toggle("active", b.dataset.v === v.hairColor));
      persist();
    }

    // Segmented buttons.
    root.addEventListener("click", (e) => {
      const m = e.target.closest(".sr-mode");
      if (m) return setMode(m.dataset.mode);
      const b = e.target.closest(".sr-seg button");
      if (b && !b.disabled) {
        const name = b.closest(".sr-seg").dataset.seg, v = b.dataset.v;
        if (name === "preset") {
          applyFx({ ...FaceFx.DEFAULTS, bgImage: bgImage, bgImageId, ...FaceFx.PRESETS[v] });
          b.parentElement.querySelectorAll("button").forEach((x) => x.classList.toggle("active", x === b));
          return;
        }
        b.parentElement.querySelectorAll("button").forEach((x) => x.classList.toggle("active", x === b));
        st[name] = name === "fps" ? Number(v) : v;
        persist();
        if (name === "quality" || name === "fps") {
          clock.setFps(Number(st.fps));
          if (cam) startCam();
          if (screen) { const t = screen.getVideoTracks()[0]; const [qw, qh] = qsize(st.quality); t.applyConstraints({ width: { max: qw }, height: { max: qh }, frameRate: { max: Number(st.fps) } }).catch(() => {}); }
          setTimeout(fitCanvas, 300);
        }
        return;
      }
      const sw = e.target.closest("#srHairColor button");
      if (sw) return applyFx({ hairColor: sw.dataset.v });
    });

    const fxSliders = { srSmooth: "smooth", srLight: "light", srWarm: "warm", srSlim: "slim", srEyes: "eyes" };
    root.addEventListener("input", (e) => {
      const k = fxSliders[e.target.id];
      if (k) { fx.set({ [k]: e.target.value / 100 }); persist(); root.querySelectorAll('.sr-seg[data-seg=preset] button').forEach((x) => x.classList.remove("active")); }
      if (e.target.id === "srBgColor") applyFx({ bgColor: e.target.value });
    });

    $("srBg").addEventListener("change", (e) => {
      const v = e.target.value;
      if (v === "image" && !bgImage) { $("srBgFile").click(); applyFx({ bg: "none" }); $("srBg").value = "image"; $("srBgPick").hidden = false; return; }
      applyFx({ bg: v });
    });
    $("srBgPick").addEventListener("click", () => $("srBgFile").click());
    $("srBgFile").addEventListener("change", async (e) => {
      const f = e.target.files[0];
      e.target.value = "";
      if (!f) return;
      try {
        bgImage = await createImageBitmap(f);
        bgImageId++;
        applyFx({ bg: "image", bgImage, bgImageId });
      } catch (err) { toast("This picture couldn't be opened. Try a JPG or PNG."); }
    });
    $("srHair").addEventListener("change", (e) => applyFx({ hair: e.target.value }));
    $("srGlasses").addEventListener("change", (e) => applyFx({ glasses: e.target.value }));
    $("srMirror").addEventListener("change", (e) => { st.mirror = e.target.checked; persist(); });
    $("srCountdown").addEventListener("change", (e) => { st.countdown = e.target.checked; persist(); });
    if ($("srSys")) $("srSys").addEventListener("change", (e) => { st.sys = e.target.checked; persist(); if (screen) hint("Sound from the screen is chosen when you pick it. Choose the screen again to change this."); });
    $("srCamOn").addEventListener("change", (e) => { st.camOn = e.target.checked; persist(); if (st.camOn) startCam(); else stopCam(); });
    $("srMicOn").addEventListener("change", (e) => { st.mic = e.target.checked; persist(); if (st.mic) startMic(); else stopMic(); });
    $("srCam").addEventListener("change", () => { if (st.camOn) startCam(); });
    $("srMic").addEventListener("change", () => { if (st.mic) startMic(); });
    $("srVoice").addEventListener("change", (e) => { st.voice = e.target.value; persist(); if (st.mic) startMic(); });
    $("srFlip").addEventListener("click", () => { st.facing = st.facing === "user" ? "environment" : "user"; $("srCam").value = ""; st.mirror = st.facing === "user"; $("srMirror").checked = st.mirror; startCam(); });
    $("srPick").addEventListener("click", () => pickScreen());
    $("srFloat").addEventListener("click", openFloat);
    $("srRec").addEventListener("click", () => begin());
    $("srPause").addEventListener("click", togglePause);
    $("srStop").addEventListener("click", stopRecording);
    $("srSave").addEventListener("click", () => result && downloadBlob(result.blob, result.name));
    $("srMp4").addEventListener("click", toMp4);
    $("srAgain").addEventListener("click", again);
    $("srTrim").addEventListener("click", () => {
      if (!result) return;
      const file = new File([result.blob], result.name, { type: result.blob.type });
      openToolModal("trim-media");
      setTimeout(() => addFilesToTool([file]), 0);
    });
    fx.onStatus((s) => { $("srStatus").hidden = !s; $("srStatus").textContent = s; });

    // Dragging the bubble.
    const toCanvas = (e) => {
      const r = canvas.getBoundingClientRect();
      return [(e.clientX - r.left) * canvas.width / r.width, (e.clientY - r.top) * canvas.height / r.height];
    };
    const inBubble = (x, y) => { const b = bubbleRect(); return x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h; };
    canvas.addEventListener("pointerdown", (e) => {
      if (st.mode !== "both" || rec) return;
      const [x, y] = toCanvas(e);
      if (!inBubble(x, y)) return;
      const b = bubbleRect();
      dragging = { dx: x - (b.x + b.w / 2), dy: y - (b.y + b.h / 2) };
      canvas.setPointerCapture(e.pointerId);
      canvas.classList.add("sr-dragging");
      e.preventDefault();
    });
    canvas.addEventListener("pointermove", (e) => {
      const [x, y] = toCanvas(e);
      if (!dragging) { canvas.classList.toggle("sr-over", st.mode === "both" && !rec && inBubble(x, y)); return; }
      st.bx = Math.max(0, Math.min(1, (x - dragging.dx) / canvas.width));
      st.by = Math.max(0, Math.min(1, (y - dragging.dy) / canvas.height));
    });
    const endDrag = () => {
      if (!dragging) return;
      dragging = null; canvas.classList.remove("sr-dragging");
      const b = bubbleRect();                   // store where it really sits (kept inside the frame)
      st.bx = (b.x + b.w / 2) / canvas.width; st.by = (b.y + b.h / 2) / canvas.height;
      persist();
    };
    canvas.addEventListener("pointerup", endDrag);
    canvas.addEventListener("pointercancel", endDrag);

    const onKey = (e) => {
      if (!rec || e.target.matches("input, select, textarea")) return;
      if (e.key === " " && e.target === document.body) { e.preventDefault(); togglePause(); }
    };
    document.addEventListener("keydown", onKey);

    // ---------- Start ----------

    fitCanvas();
    updateUi();
    clock.start(Number(st.fps));
    if (st.mode !== "screen" && st.camOn) startCam();
    if (st.mic) startMic();
    if (!canScreen) hint("Your browser can't record the screen (phones and tablets can't), so this records your camera. Face filters work here too.");
    else hint("Pick what to record, set up your camera bubble and filters, then press Start recording.");
    applyFx({});

    function destroy() {
      destroyed = true;
      clearInterval(countdownTimer); clearInterval(timeTimer);
      if (abort) abort.abort();
      if (rec && rec.state !== "inactive") { try { rec.stop(); } catch (e) { /* stopped */ } }
      clock.stop();
      if (pip) { try { pip.close(); } catch (e) { /* closed */ } }
      stopComp();
      stopScreen(); stopCam(); stopMic();
      if (capture) capture.getTracks().forEach((t) => t.stop());
      if (ac) ac.close().catch(() => {});
      fx.destroy();
      holder.remove();
      if (playUrl) URL.revokeObjectURL(playUrl);
      document.removeEventListener("keydown", onKey);
      for (const el of Object.values(shared)) if (el) el.style.display = "";
    }

    return {
      destroy,
      // For tests and debugging.
      debug: () => ({
        mode: st.mode, canvas: [canvas.width, canvas.height], recording: !!rec, state: rec && rec.state, bytes, mime,
        cam: camSrc ? [camSrc.w, camSrc.h, camSrc.frames] : null, screen: scrSrc ? [scrSrc.w, scrSrc.h, scrSrc.frames] : null,
        fx: fx.debug(), status: fx.status, result: result ? { size: result.blob.size, name: result.name, ms: result.ms, type: result.blob.type } : null,
        bubble: bubbleRect(), worker: !!comp, stats: lastStats,
      }),
      result: () => result,
      fx,
    };
  }

  return { configHtml, create, WebmDuration };
})();

TOOLS.push({
  id: "screen-recorder",
  slug: "screen-recorder",
  aliases: ["record-screen", "online-screen-recorder", "screen-recorder-with-webcam", "webcam-recorder", "record-video-online", "camera-recorder", "screen-recording"],
  name: "Screen Recorder",
  desc: "Record your screen with your camera in a bubble, or just the camera. Face filters, background blur and MP4 download. Nothing is uploaded.",
  keywords: "screen recorder record screen online screen recording webcam recorder record video with webcam camera bubble loom alternative record presentation tutorial record meeting face filter beauty filter smooth skin background blur virtual background change background hair filter bald glasses filter record camera video recorder mp4 webm",
  category: "edit",
  badge: "New",
  accept: "video/*",
  acceptLabel: "a video",
  wide: true,
  caption: "Screen + camera, with filters",
  configHtml: ScreenRecorder.configHtml,
  onOpen: (ctx) => { ctx.sr = ScreenRecorder.create(ctx.el("srRoot")); },
  onClose: (ctx) => ctx.sr && ctx.sr.destroy(),
  run: async () => { throw new ClientPDF.UserError("Use the Start recording button above."); },
});
