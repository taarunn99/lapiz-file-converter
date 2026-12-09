// 2D sheet viewer: wheel zoom, drag pan, pinch zoom. Rendering is delegated to the engine.
export class SheetViewer {
  constructor(canvas, { render, getSheetSize, onZoom }) {
    this.canvas = canvas;
    this.render = render;           // async (canvas, {pxPerMM, offsetX, offsetY}) => void
    this.getSheetSize = getSheetSize; // () => {w, h} in mm
    this.onZoom = onZoom || (() => {});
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
    clearTimeout(this.idleT);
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
    const on = () => {
      mq.removeEventListener('change', on);
      const nd = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
      if (nd !== this.dpr) {
        const f = nd / this.dpr;
        this.dpr = nd;
        if (this.state) this.state = { s: this.state.s * f, x: this.state.x * f, y: this.state.y * f };
        this.snap = null;
        this.resize();
      }
      this._watchDpr();
    };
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
    const r = this.canvas.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const W = Math.round(r.width * this.dpr), H = Math.round(r.height * this.dpr);
    if (this.canvas.width === W && this.canvas.height === H && this.state) return;
    const first = !this.state;
    this.canvas.width = W; this.canvas.height = H;
    if (first) this.fit(); else this.schedule(true);
  }
  fit() {
    const { w, h } = this.getSheetSize();
    const W = this.canvas.width, H = this.canvas.height;
    if (!W || !H || !w || !h) return;
    const m = 24 * this.dpr;
    const s = Math.max(1e-4, Math.min((W - 2 * m) / w, (H - 2 * m) / h));
    this.state = { s, x: (W - w * s) / 2, y: (H - h * s) / 2 };
    this.snap = null;
    this.schedule(true);
  }
  zoomBy(f, cx, cy) {
    if (!this.state) return;
    const W = this.canvas.width, H = this.canvas.height;
    if (cx == null) { cx = W / 2; cy = H / 2; }
    const st = this.state;
    const ns = Math.min(Math.max(st.s * f, 0.02), 4000);
    const k = ns / st.s;
    this.state = { s: ns, x: cx - (cx - st.x) * k, y: cy - (cy - st.y) * k };
    this.schedule();
  }
  panBy(dx, dy) { if (!this.state) return; this.state = { ...this.state, x: this.state.x + dx, y: this.state.y + dy }; this.schedule(); }
  zoomPercent() {
    if (!this.state) return 100;
    // 100% = paper at real size on a 96 dpi screen
    return Math.round((this.state.s / this.dpr) / (96 / 25.4) * 100);
  }
  // quick preview from the last full render, then a full render when idle
  schedule(immediate = false) {
    this.onZoom(this.zoomPercent());
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = requestAnimationFrame(() => {
      this.rafId = 0;
      const fast = this.lastRenderMs && this.lastRenderMs < 35;
      if (immediate || fast || !this.snap) { this.full(); return; }
      this.preview();
      clearTimeout(this.idleT);
      this.idleT = setTimeout(() => this.full(), 140);
    });
  }
  paintBackground(ctx) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#eaeff8';
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
  }
  paintPaper(ctx, st) {
    const { w, h } = this.getSheetSize();
    ctx.save();
    ctx.shadowColor = 'rgba(19,40,100,0.16)'; ctx.shadowBlur = 12 * this.dpr; ctx.shadowOffsetY = 2 * this.dpr;
    ctx.fillStyle = '#fff';
    ctx.fillRect(st.x, st.y, w * st.s, h * st.s);
    ctx.restore();
  }
  preview() {
    const ctx = this.canvas.getContext('2d');
    this.paintBackground(ctx);
    const st = this.state, sn = this.snap;
    this.paintPaper(ctx, st);
    const k = st.s / sn.state.s;
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(sn.canvas, st.x - sn.state.x * k, st.y - sn.state.y * k, sn.canvas.width * k, sn.canvas.height * k);
  }
  async full() {
    if (!this.state) return;
    const tok = ++this.token;
    const st = { ...this.state };
    const off = this.off;
    off.width = this.canvas.width; off.height = this.canvas.height;
    const octx = off.getContext('2d');
    octx.setTransform(1, 0, 0, 1, 0, 0);
    octx.clearRect(0, 0, off.width, off.height);
    this.paintBackground(octx);
    this.paintPaper(octx, st);
    const t0 = performance.now();
    let failed = false;
    try {
      await this.render(off, { pxPerMM: st.s, offsetX: st.x, offsetY: st.y });
    } catch (e) { console.error(e); failed = true; }
    if (tok !== this.token) return;
    this._showError(failed);
    this.lastRenderMs = performance.now() - t0;
    const ctx = this.canvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(off, 0, 0);
    // keep a copy for previews (one canvas, reused)
    const keep = this.keep;
    if (keep.width !== off.width || keep.height !== off.height) { keep.width = off.width; keep.height = off.height; }
    const kctx = keep.getContext('2d');
    kctx.setTransform(1, 0, 0, 1, 0, 0); kctx.clearRect(0, 0, keep.width, keep.height);
    kctx.drawImage(off, 0, 0);
    this.snap = { canvas: keep, state: st };
    // if the view moved while rendering, render again
    if (this.state.s !== st.s || this.state.x !== st.x || this.state.y !== st.y) this.schedule();
  }
  _bind() {
    const c = this.canvas;
    this._wheel = (e) => {
      e.preventDefault();
      const r = c.getBoundingClientRect();
      const f = Math.exp(-(e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY) * 0.0015);
      this.zoomBy(f, (e.clientX - r.left) * this.dpr, (e.clientY - r.top) * this.dpr);
    };
    this._down = (e) => {
      c.setPointerCapture(e.pointerId);
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      c.classList.add('dragging');
      if (this.pointers.size === 2) this.pinch = this._pinchInfo();
    };
    this._move = (e) => {
      const p = this.pointers.get(e.pointerId);
      if (!p) return;
      const prev = { ...p };
      p.x = e.clientX; p.y = e.clientY;
      if (this.pointers.size === 1) this.panBy((p.x - prev.x) * this.dpr, (p.y - prev.y) * this.dpr);
      else if (this.pointers.size === 2 && this.pinch) {
        const now = this._pinchInfo();
        const r = c.getBoundingClientRect();
        this.panBy((now.cx - this.pinch.cx) * this.dpr, (now.cy - this.pinch.cy) * this.dpr);
        if (this.pinch.d > 0) this.zoomBy(now.d / this.pinch.d, (now.cx - r.left) * this.dpr, (now.cy - r.top) * this.dpr);
        this.pinch = now;
      }
    };
    this._up = (e) => {
      this.pointers.delete(e.pointerId);
      if (this.pointers.size < 2) this.pinch = null;
      if (!this.pointers.size) c.classList.remove('dragging');
    };
    this._dbl = () => this.fit();
    c.addEventListener('wheel', this._wheel, { passive: false });
    c.addEventListener('pointerdown', this._down);
    c.addEventListener('pointermove', this._move);
    c.addEventListener('pointerup', this._up);
    c.addEventListener('pointercancel', this._up);
    c.addEventListener('dblclick', this._dbl);
  }
  _unbind() {
    const c = this.canvas;
    c.removeEventListener('wheel', this._wheel);
    c.removeEventListener('pointerdown', this._down);
    c.removeEventListener('pointermove', this._move);
    c.removeEventListener('pointerup', this._up);
    c.removeEventListener('pointercancel', this._up);
    c.removeEventListener('dblclick', this._dbl);
  }
  _pinchInfo() {
    const [a, b] = [...this.pointers.values()];
    return { cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y) };
  }
}
