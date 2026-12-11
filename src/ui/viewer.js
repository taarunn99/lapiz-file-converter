// 2D sheet viewer: wheel zoom, drag pan, pinch zoom, double tap zoom. Rendering is delegated to the engine.
// While a finger or the mouse is moving the sheet, redraws are made at a lower pixel density (at most
// INTERACTIVE_DPR) so they stay smooth on phones with dense screens; a sharp redraw follows when the gesture ends.
const INTERACTIVE_DPR = 1.5;
const reduceMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
export class SheetViewer {
  constructor(canvas, { render, getSheetSize, onZoom, onFrame }) {
    this.canvas = canvas;
    this.render = render;           // async (canvas, {pxPerMM, offsetX, offsetY}) => void
    this.getSheetSize = getSheetSize; // () => {w, h} in mm
    this.onZoom = onZoom || (() => {});
    this.onFrame = onFrame || null;   // ({ sharp, ms }) after each finished redraw
    this.gesture = false;             // a finger, the mouse or the wheel is moving the sheet
    this.lastLowMs = 0;
    this.dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    this.state = null;                // {s (device px per mm), x, y (device px of sheet top-left)}
    this.snap = null;                 // last full render {canvas, state}
    this.token = 0;
    this.lastRenderMs = 0;
    this.pending = null;
    this.pointers = new Map();
    this.off = document.createElement('canvas');
    this.keep = document.createElement('canvas'); // copy of the last full render, for quick previews
    this._bind();
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(canvas);
    this._watchDpr();
  }
  destroy() {
    this.ro.disconnect(); this._unbind(); this.token++;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this._stopMotion();
    clearTimeout(this.idleT); clearTimeout(this.wheelT); clearTimeout(this.sharpT);
    if (this._dpr) this._dpr.mq.removeEventListener('change', this._dpr.on);
    if (this.errEl) this.errEl.remove();
    // give the canvas memory back now (Safari counts canvas memory per page)
    for (const c of [this.off, this.keep, this.canvas]) { c.width = 0; c.height = 0; }
    this.snap = null;
  }
  // Browser zoom or moving the window to another screen changes devicePixelRatio: keep the view and stay sharp.
  _watchDpr() {
    if (typeof matchMedia !== 'function') return;
    const mq = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    const on = () => { mq.removeEventListener('change', on); this.resize(); this._watchDpr(); };
    mq.addEventListener('change', on);
    this._dpr = { mq, on };
  }
  // A plain note on the sheet when it could not be drawn (instead of a blank sheet).
  _showError(on) {
    if (!on) { if (this.errEl) this.errEl.classList.add('hidden'); return; }
    if (!this.errEl) {
      const el = document.createElement('p');
      el.className = 'sheet-error'; el.setAttribute('role', 'alert');
      el.textContent = 'Part of this sheet could not be drawn, so it may look incomplete here and in downloads. Try another sheet, or open the file again.';
      this.canvas.insertAdjacentElement('afterend', el);
      this.errEl = el;
    }
    this.errEl.classList.remove('hidden');
  }
  resize() {
    const nd = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    if (nd !== this.dpr) { // same view, new pixel density
      const f = nd / this.dpr;
      this.dpr = nd;
      if (this.state) this.state = { s: this.state.s * f, x: this.state.x * f, y: this.state.y * f };
      this.snap = null;
    }
    const r = this.canvas.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const W = Math.round(r.width * this.dpr), H = Math.round(r.height * this.dpr);
    if (this.canvas.width === W && this.canvas.height === H && this.state) return;
    const first = !this.state;
    const oldW = this.canvas.width, oldH = this.canvas.height;
    this.canvas.width = W; this.canvas.height = H;
    // a new size (full screen, turning the phone, a tool panel docked beside the drawing): a fitted sheet fits
    // again, otherwise the middle stays put. The last picture is shown at once, so the drawing never blinks out.
    const sn = this.snap;
    if (first || this.atFit) { this.fit(); if (sn && this.state) { this.snap = sn; this.preview(); } return; }
    if (oldW && oldH) this.state = { ...this.state, x: this.state.x + (W - oldW) / 2, y: this.state.y + (H - oldH) / 2 };
    if (sn) this.preview();
    this.schedule(true);
  }
  fitState() {
    const { w, h } = this.getSheetSize();
    const W = this.canvas.width, H = this.canvas.height;
    if (!W || !H || !w || !h) return null;
    const m = 24 * this.dpr;
    // parts of the canvas covered by tool bars and panels (CSS px), set by the tool host
    const ins = this.fitInsets ? this.fitInsets() : null;
    const L = ins ? ins.left * this.dpr : 0, T = ins ? ins.top * this.dpr : 0, R = ins ? ins.right * this.dpr : 0, B = ins ? ins.bottom * this.dpr : 0;
    const s = Math.max(1e-4, Math.min((W - L - R - 2 * m) / w, (H - T - B - 2 * m) / h));
    return { s, x: L + (W - L - R - w * s) / 2, y: T + (H - T - B - h * s) / 2 };
  }
  fit() {
    const st = this.fitState();
    if (!st) return;
    this._stopMotion();
    this.state = st;
    this.snap = null;
    this.atFit = true;
    this.schedule(true);
  }
  // Glide to a view (double tap). Frames in between are quick previews; one redraw at the end.
  animateTo(target, ms = 240) {
    if (!this.state || !target) return;
    this._stopMotion();
    if (reduceMotion() || !this.snap) { this.state = { s: target.s, x: target.x, y: target.y }; this.atFit = !!target.fit; this.schedule(true); return; }
    const from = { ...this.state }, t0 = performance.now();
    this.gesture = true;
    const tick = (now) => {
      const k = Math.min(1, (now - t0) / ms), e = 1 - Math.pow(1 - k, 3);
      const s = from.s * Math.pow(target.s / from.s, e);
      // keep the point under the finger in place: interpolate the sheet origin in screen space
      this.state = { s, x: from.x + (target.x - from.x) * e, y: from.y + (target.y - from.y) * e };
      if (k >= 1) this.atFit = !!target.fit;
      else this.atFit = false;
      this.schedule();
      if (k < 1) this.motion = requestAnimationFrame(tick);
      else { this.motion = 0; this._gestureEnd(); }
    };
    this.motion = requestAnimationFrame(tick);
  }
  _stopMotion() { if (this.motion) { cancelAnimationFrame(this.motion); this.motion = 0; } }
  // Double tap: zoom in 2.5 times around the finger; when already far in, fit the sheet again.
  doubleTap(cx, cy) {
    if (!this.state) return;
    const fit = this.fitState();
    if (fit && this.state.s > fit.s * 12) { this.animateTo({ ...fit, fit: true }); return; }
    const k = 2.5, st = this.state;
    const ns = Math.min(st.s * k, 4000), f = ns / st.s;
    this.animateTo({ s: ns, x: cx - (cx - st.x) * f, y: cy - (cy - st.y) * f });
  }
  zoomBy(f, cx, cy) {
    if (!this.state) return;
    const W = this.canvas.width, H = this.canvas.height;
    if (cx == null) { cx = W / 2; cy = H / 2; }
    const st = this.state;
    const ns = Math.min(Math.max(st.s * f, 0.02), 4000);
    const k = ns / st.s;
    this.state = { s: ns, x: cx - (cx - st.x) * k, y: cy - (cy - st.y) * k };
    this.atFit = false;
    this.schedule();
  }
  panBy(dx, dy) { if (!this.state) return; if (!dx && !dy) return; this.state = { ...this.state, x: this.state.x + dx, y: this.state.y + dy }; this.atFit = false; this.schedule(); }
  zoomPercent() {
    if (!this.state) return 100;
    // 100% = paper at real size on a 96 dpi screen
    return Math.round((this.state.s / this.dpr) / (96 / 25.4) * 100);
  }
  // Lower pixel density for redraws during a gesture (1 = full sharpness).
  lowQ() { return Math.min(1, INTERACTIVE_DPR / this.dpr); }
  // quick preview from the last full render, then a full render when idle.
  // During a gesture: previews, or low density redraws when those are fast; the sharp redraw comes at the end.
  schedule(immediate = false) {
    this.onZoom(this.zoomPercent());
    if (this.onView) this.onView(); // tools redraw their overlay on every view change (never the drawing)
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = requestAnimationFrame(() => {
      this.rafId = 0;
      clearTimeout(this.idleT);
      if (this.gesture && this.snap) {
        // low density redraws only when they are quick (a small drawing), otherwise move the last picture
        if (this.lastLowMs ? this.lastLowMs < 30 : this.lastRenderMs < 30) this.full(this.lowQ()); else this.preview();
        return; // _gestureEnd() asks for the sharp redraw
      }
      const fast = this.lastRenderMs && this.lastRenderMs < 35;
      if (immediate || fast || !this.snap) { this.full(); return; }
      this.preview();
      this.idleT = setTimeout(() => this.full(), 140);
    });
  }
  _gestureStart() { this.gesture = true; clearTimeout(this.idleT); clearTimeout(this.sharpT); }
  _gestureEnd() {
    this.gesture = false;
    clearTimeout(this.idleT);
    const sn = this.snap, st = this.state;
    // a tap that moved nothing needs no redraw
    if (sn && st && (sn.q || 1) >= 1 && sn.state.s === st.s && sn.state.x === st.x && sn.state.y === st.y) return;
    this.idleT = setTimeout(() => { if (!this.gesture) this.full(); }, 90);
  }
  paintBackground(ctx, cv = this.canvas) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#eaeff8';
    ctx.fillRect(0, 0, cv.width, cv.height);
  }
  paintPaper(ctx, st, q = 1) {
    const { w, h } = this.getSheetSize();
    ctx.save();
    ctx.shadowColor = 'rgba(19,40,100,0.16)'; ctx.shadowBlur = 12 * this.dpr * q; ctx.shadowOffsetY = 2 * this.dpr * q;
    ctx.fillStyle = '#fff';
    ctx.fillRect(st.x, st.y, w * st.s, h * st.s);
    ctx.restore();
  }
  preview() {
    const ctx = this.canvas.getContext('2d');
    this.paintBackground(ctx);
    const st = this.state, sn = this.snap;
    this.paintPaper(ctx, st);
    const k = st.s / sn.state.s, q = sn.q || 1;
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(sn.canvas, st.x - sn.state.x * k, st.y - sn.state.y * k, sn.canvas.width / q * k, sn.canvas.height / q * k);
  }
  // Full redraw by the engine. q < 1 draws at a lower pixel density (during gestures) and scales it up.
  async full(q = 1) {
    if (!this.state) return;
    if (q >= 1) clearTimeout(this.sharpT);
    const tok = ++this.token;
    const st = { ...this.state };
    const off = this.off;
    const W = this.canvas.width, H = this.canvas.height;
    off.width = Math.max(1, Math.round(W * q)); off.height = Math.max(1, Math.round(H * q));
    const octx = off.getContext('2d');
    octx.setTransform(1, 0, 0, 1, 0, 0);
    octx.clearRect(0, 0, off.width, off.height);
    const qs = { s: st.s * q, x: st.x * q, y: st.y * q };
    this.paintBackground(octx, off);
    this.paintPaper(octx, qs, q);
    const t0 = performance.now();
    let failed = false;
    try {
      // screenLw: line widths on the Model sheet stay as at the fit zoom (engine.js screenLwOf); exports never pass it
      const fit = this.fitState();
      await this.render(off, { pxPerMM: qs.s, offsetX: qs.x, offsetY: qs.y, screenLw: fit ? { fitPxPerMM: fit.s * q } : null });
    } catch (e) { console.error(e); failed = true; }
    if (tok !== this.token) return;
    this._showError(failed);
    const ms = performance.now() - t0;
    if (q < 1) this.lastLowMs = ms; else this.lastRenderMs = ms;
    const ctx = this.canvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (q < 1) { ctx.imageSmoothingEnabled = true; ctx.drawImage(off, 0, 0, off.width, off.height, 0, 0, W, H); }
    else ctx.drawImage(off, 0, 0);
    // keep a copy for previews (one canvas, reused)
    const keep = this.keep;
    if (keep.width !== off.width || keep.height !== off.height) { keep.width = off.width; keep.height = off.height; }
    const kctx = keep.getContext('2d');
    kctx.setTransform(1, 0, 0, 1, 0, 0); kctx.clearRect(0, 0, keep.width, keep.height);
    kctx.drawImage(off, 0, 0);
    this.snap = { canvas: keep, state: st, q };
    if (this.onFrame) { try { this.onFrame({ sharp: q >= 1, ms }); } catch (e) { console.error(e); } }
    // if the view moved while rendering, render again
    if (this.state.s !== st.s || this.state.x !== st.x || this.state.y !== st.y) this.schedule();
  }
  _bind() {
    const c = this.canvas;
    this._wheel = (e) => {
      e.preventDefault();
      this._stopMotion();
      this._gestureStart();
      clearTimeout(this.wheelT);
      this.wheelT = setTimeout(() => this._gestureEnd(), 160);
      const r = c.getBoundingClientRect();
      const f = Math.exp(-(e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY) * 0.0015);
      this.zoomBy(f, (e.clientX - r.left) * this.dpr, (e.clientY - r.top) * this.dpr);
    };
    this._down = (e) => {
      try { c.setPointerCapture(e.pointerId); } catch (err) { /* the press already ended */ }
      this._stopMotion();
      this.pointerType = e.pointerType;
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, t0: performance.now() });
      c.classList.add('dragging');
      this._gestureStart();
      this.vel = { x: 0, y: 0, t: performance.now() };
      if (this.pointers.size === 2) this.pinch = this._pinchInfo();
      if (this.pointers.size > 1) this.multi = true;
    };
    this._move = (e) => {
      const p = this.pointers.get(e.pointerId);
      if (!p) return;
      const prev = { x: p.x, y: p.y };
      p.x = e.clientX; p.y = e.clientY;
      if (this.pointers.size === 1) {
        const dx = p.x - prev.x, dy = p.y - prev.y, now = performance.now(), dt = Math.max(1, now - this.vel.t);
        // finger speed (px per ms), smoothed, for the glide after a flick
        this.vel = { x: this.vel.x * 0.6 + (dx / dt) * 0.4, y: this.vel.y * 0.6 + (dy / dt) * 0.4, t: now };
        this.panBy(dx * this.dpr, dy * this.dpr);
      } else if (this.pointers.size === 2 && this.pinch) {
        const now = this._pinchInfo();
        const r = c.getBoundingClientRect();
        this.panBy((now.cx - this.pinch.cx) * this.dpr, (now.cy - this.pinch.cy) * this.dpr);
        if (this.pinch.d > 0) this.zoomBy(now.d / this.pinch.d, (now.cx - r.left) * this.dpr, (now.cy - r.top) * this.dpr);
        this.pinch = now;
      }
    };
    this._up = (e) => {
      const p = this.pointers.get(e.pointerId);
      this.pointers.delete(e.pointerId);
      if (this.pointers.size < 2) this.pinch = null;
      if (this.pointers.size) return;
      c.classList.remove('dragging');
      const now = performance.now();
      // a short tap with a finger: two of them close together zoom in
      if (p && e.type === 'pointerup' && e.pointerType !== 'mouse' && !this.multi && now - p.t0 < 300 && Math.hypot(p.x - p.x0, p.y - p.y0) < 12) {
        const last = this.lastTap;
        if (last && now - last.t < 320 && Math.hypot(p.x - last.x, p.y - last.y) < 36) {
          this.lastTap = null;
          const r = c.getBoundingClientRect();
          this.doubleTap((p.x - r.left) * this.dpr, (p.y - r.top) * this.dpr);
          return;
        }
        this.lastTap = { t: now, x: p.x, y: p.y };
      }
      const flick = !this.multi && e.type === 'pointerup' && now - this.vel.t < 60 && Math.hypot(this.vel.x, this.vel.y) > 0.35;
      this.multi = false;
      if (flick && !reduceMotion()) this._glide(); else this._gestureEnd();
    };
    // a mouse double click fits the sheet (taps are handled above)
    this._dbl = () => { if (this.pointerType === 'mouse' || !this.pointerType) this.fit(); };
    // Safari on iPhone and iPad: never zoom the page itself while pinching the sheet
    this._gest = (e) => e.preventDefault();
    c.addEventListener('wheel', this._wheel, { passive: false });
    c.addEventListener('pointerdown', this._down);
    c.addEventListener('pointermove', this._move);
    c.addEventListener('pointerup', this._up);
    c.addEventListener('pointercancel', this._up);
    c.addEventListener('dblclick', this._dbl);
    c.addEventListener('gesturestart', this._gest);
    c.addEventListener('gesturechange', this._gest);
  }
  // Keep moving after a flick, slowing down like a sheet of paper sliding on a desk.
  _glide() {
    let vx = this.vel.x, vy = this.vel.y, last = performance.now();
    const tick = (now) => {
      const dt = Math.min(40, now - last); last = now;
      const decay = Math.exp(-dt / 280);
      vx *= decay; vy *= decay;
      this.panBy(vx * dt * this.dpr, vy * dt * this.dpr);
      if (Math.hypot(vx, vy) > 0.03) this.motion = requestAnimationFrame(tick);
      else { this.motion = 0; this._gestureEnd(); }
    };
    this.motion = requestAnimationFrame(tick);
  }
  _unbind() {
    const c = this.canvas;
    c.removeEventListener('wheel', this._wheel);
    c.removeEventListener('pointerdown', this._down);
    c.removeEventListener('pointermove', this._move);
    c.removeEventListener('pointerup', this._up);
    c.removeEventListener('pointercancel', this._up);
    c.removeEventListener('dblclick', this._dbl);
    c.removeEventListener('gesturestart', this._gest);
    c.removeEventListener('gesturechange', this._gest);
  }
  // A press that a tool owned becomes the sheet's (a second finger landed: pinch with both).
  adoptPointer(pointerId, clientX, clientY, pointerType) {
    if (this.pointers.has(pointerId)) return;
    this._down({ pointerId, clientX, clientY, pointerType });
  }
  _pinchInfo() {
    const [a, b] = [...this.pointers.values()];
    return { cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y) };
  }
}
