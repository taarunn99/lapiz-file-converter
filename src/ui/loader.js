// Loading screen shown while a drawing opens (and a smaller one while a file is made):
// a progress bar that keeps moving even when the page is busy, plain words for each stage,
// and "Seal the leaks", a one thumb game drawn like a building section on a blueprint.

const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const coarse = () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// ---------- learned timing (kept in this browser only) ----------
// How long opening takes on this device, in ms per MB of file, so the bar's pace fits the device.
const SPEED_KEY = 'lfc-open-ms-per-mb';
function store(k, v) { try { localStorage.setItem(k, String(v)); } catch (e) { /* private mode */ } }
function stored(k) { try { const v = parseFloat(localStorage.getItem(k)); return isFinite(v) && v > 0 ? v : 0; } catch (e) { return 0; } }
export function estimateOpenMs(bytes) {
  const mb = Math.max(0.05, bytes / 1048576);
  const perMB = stored(SPEED_KEY) || (coarse() ? 4500 : 1600);
  return clamp(700 + perMB * mb, 1200, 90000);
}
export function learnOpenMs(bytes, ms) {
  const mb = bytes / 1048576;
  if (!(mb > 0.2) || !(ms > 0)) return;
  const perMB = clamp((ms - 500) / mb, 200, 60000);
  const old = stored(SPEED_KEY);
  store(SPEED_KEY, Math.round(old ? old * 0.5 + perMB * 0.5 : perMB));
}
// Making a file takes about this share of the time the drawing took to open.
const RATIO_DEFAULT = { pdfAll: 0.7, pdfOne: 0.45, png150: 0.3, png300: 0.6, png600: 1.6, glb: 0.5, pdf3d: 0.9, view3d: 0.5 };
export function estimateTaskMs(kind, openMs) {
  const r = stored('lfc-ratio-' + kind) || RATIO_DEFAULT[kind] || 0.6;
  return clamp((openMs || 2500) * r, 700, 90000);
}
export function learnTaskMs(kind, openMs, ms) {
  if (!(openMs > 200) || !(ms > 0)) return;
  const r = clamp(ms / openMs, 0.02, 20), old = stored('lfc-ratio-' + kind);
  store('lfc-ratio-' + kind, (old ? old * 0.5 + r * 0.5 : r).toFixed(3));
}

// ---------- progress bar ----------
// The fill is scaled with the Web Animations API (transform only), so the browser keeps moving it on its own
// even while the page is busy opening the drawing. It never moves backwards: every new animation starts from
// where the bar is now. Without real progress it eases towards 92% at a pace set by the estimate; real progress
// (a fraction from the engine) moves it straight there. It only reaches 100% when the work is really done.
export class Progress {
  constructor(fill) { this.fill = fill; this.anim = null; this.fill.style.transform = 'scaleX(0)'; }
  value() {
    const m = getComputedStyle(this.fill).transform;
    if (!m || m === 'none') return 0;
    const a = parseFloat(m.slice(m.indexOf('(') + 1));
    return isFinite(a) ? clamp(a, 0, 1) : 0;
  }
  _play(frames, duration) {
    const v0 = this.value();
    if (this.anim) { this.anim.cancel(); this.anim = null; }
    this.fill.style.transform = `scaleX(${v0})`;
    if (!this.fill.animate) { this.fill.style.transform = frames[frames.length - 1].transform; return; }
    this.anim = this.fill.animate(frames, { duration: Math.max(1, duration), fill: 'forwards' });
  }
  // Move quickly to `to` (if ahead of the bar), then ease towards `ceiling` with time constant tau (ms).
  drive(to, ceiling, tau) {
    const v0 = this.value();
    const a = Math.max(v0, Math.min(to, 0.98));
    const c = Math.max(a, Math.min(ceiling, 0.98));
    const jump = a > v0 + 0.002 ? 320 : 0;
    const N = 14, T = 6 * Math.max(200, tau);
    const total = jump + T;
    const frames = [{ transform: `scaleX(${v0})`, offset: 0, easing: 'ease-out' }];
    if (jump) frames.push({ transform: `scaleX(${a})`, offset: Math.min(1, jump / total) });
    for (let i = 1; i <= N; i++) {
      const t = T * i / N;
      frames.push({ transform: `scaleX(${(c - (c - a) * Math.exp(-t / tau)).toFixed(4)})`, offset: i === N ? 1 : Math.min(1, (jump + t) / total) });
    }
    this._play(frames, total);
  }
  finish(ms = 200) {
    const v0 = this.value();
    this._play([{ transform: `scaleX(${v0})`, easing: 'cubic-bezier(.2,.7,.3,1)' }, { transform: 'scaleX(1)' }], v0 >= 0.999 ? 1 : ms);
  }
  stop() { if (this.anim) { const v = this.value(); this.anim.cancel(); this.anim = null; this.fill.style.transform = `scaleX(${v})`; } }
}

// ---------- plain words for each stage ----------
const PHASE_WORDS = {
  start: 'Getting ready',
  read: 'Reading the file',
  convert: 'Converting an older AutoCAD file',
  build: 'Sorting the layers and blocks',
  compile: 'Preparing the sheets',
  draw: 'Drawing the first sheet',
  done: 'Ready',
};

// ---------- the game ----------
const C = {
  paper: '#f7f9ff', grid: 'rgba(19,67,192,.06)', grid2: 'rgba(19,67,192,.11)',
  line: 'rgba(19,67,192,.82)', soft: 'rgba(19,67,192,.42)', faint: 'rgba(19,67,192,.22)',
  water: '#2f9be3', waterEdge: '#1b6fb3', waterHi: 'rgba(255,255,255,.75)',
  gold: '#c09a45', goldDark: '#7c6020', ok: '#19633f',
};

// "Seal the leaks": water drips form along a building section. Tap one to seal it, and the right membrane goes on
// the outside face where the water comes in (roof, wet room floor, basement wall, parapet). Missed drips just fall
// and leave a puddle; there is no way to lose. One small canvas, one animation frame loop, and it stops when the
// tab is hidden or the loader is not on screen. A long pause of the page simply pauses the game.
export class LeakGame {
  constructor(canvas, { mini = false, onScore = null, onAllSealed = null } = {}) {
    this.c = canvas; this.mini = mini; this.onScore = onScore; this.onAllSealed = onAllSealed;
    this.reduced = reducedMotion();
    this.score = 0;
    this.drops = []; this.fx = []; this.puddles = []; this.sealed = new Map(); // spot index -> time sealed
    this.spots = []; this.t = 0; this.nextSpawn = 350; this.running = false; this.raf = 0; this.last = 0;
    this.fadeAt = 0; this.dpr = 1; this.W = 0; this.H = 0;
    this.bg = document.createElement('canvas');
    this._frame = (now) => this.frame(now);
    this._vis = () => { if (document.hidden) this._halt(); else this._kick(); };
    this._down = (e) => this.tap(e);
    this._hover = (e) => { if (e.pointerType === 'mouse') this.c.style.cursor = this.hit(e) ? 'pointer' : ''; };
    this._key = (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      const d = this.drops.filter(x => x.state !== 'gone').sort((a, b) => b.age - a.age)[0];
      if (d) this.seal(d);
    };
    canvas.addEventListener('pointerdown', this._down);
    canvas.addEventListener('pointermove', this._hover);
    canvas.addEventListener('keydown', this._key);
    document.addEventListener('visibilitychange', this._vis);
    this.ro = new ResizeObserver(() => { this.layout(); this._kick(); });
    this.ro.observe(canvas);
  }
  start() { this.running = true; this.layout(); this._kick(); }
  stop() { this.running = false; this._halt(); }
  destroy() {
    this.stop(); this.ro.disconnect();
    document.removeEventListener('visibilitychange', this._vis);
    this.c.removeEventListener('pointerdown', this._down);
    this.c.removeEventListener('pointermove', this._hover);
    this.c.removeEventListener('keydown', this._key);
    this.c.width = this.c.height = 0; this.bg.width = this.bg.height = 0;
  }
  _halt() { if (this.raf) cancelAnimationFrame(this.raf); this.raf = 0; }
  _kick() {
    if (!this.running || this.raf || document.hidden || !this.c.isConnected || !this.W) return;
    this.last = 0;
    this.raf = requestAnimationFrame(this._frame);
  }
  frame(now) {
    this.raf = 0;
    if (!this.running || !this.c.isConnected) return; // off screen: resumes when shown again (ResizeObserver)
    // after a long pause of the page, carry on from where it was (no jump)
    const dt = this.last ? Math.min(50, now - this.last) : 16;
    this.last = now;
    this.step(dt);
    this.draw();
    this.raf = requestAnimationFrame(this._frame);
  }

  // ---- building section, laid out for the canvas size (CSS pixels) ----
  layout() {
    const r = this.c.getBoundingClientRect();
    const W = Math.round(r.width), H = Math.round(r.height);
    if (!W || !H) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (W === this.W && H === this.H && dpr === this.dpr) return;
    this.W = W; this.H = H; this.dpr = dpr;
    this.c.width = Math.round(W * dpr); this.c.height = Math.round(H * dpr);
    this.bg.width = this.c.width; this.bg.height = this.c.height;
    const mini = this.mini;
    const m = mini ? 14 : 22;
    const top = mini ? 30 : 62;                       // room for the hint and the dimension line
    const ground = mini ? H - 22 : Math.round(H * 0.64);
    const bottom = mini ? ground : H - 16;            // basement floor
    const bw = Math.min(W - 2 * m - (mini ? 0 : 36), (ground - top) * (mini ? 3.6 : 3.1) + 80);
    const x0 = Math.round((W - bw) / 2), x1 = x0 + Math.round(bw);
    const t = clamp(Math.round(bw * 0.022), 5, 9);   // wall thickness
    const ts = Math.max(5, Math.round(t * 0.9));     // slab thickness
    const roof = top + (mini ? 10 : 14);              // top of the roof slab
    const floor1 = mini ? 0 : Math.round(roof + (ground - roof) / 2);
    this.g = { W, H, m, x0, x1, t, ts, roof, ground, bottom, floor1, top };
    // leak spots: where the drip forms, where it lands, and the membrane on the outside face
    const S = [];
    const bwIn = x1 - x0;
    const at = (f) => Math.round(x0 + bwIn * f);
    const ceilingLand = mini ? ground : floor1;
    for (const f of (mini ? [0.3, 0.52, 0.74] : [0.24, 0.5, 0.76])) {
      S.push({ x: at(f), y: roof + ts, land: ceilingLand, kind: 'drip', mem: [at(f) - 22, roof - 2, at(f) + 22, roof - 2] });
    }
    // parapet corners: water gets in where the roof meets the parapet
    S.push({ x: x0 + t + 5, y: roof + ts, land: ceilingLand, kind: 'drip', mem: [x0 + t + 1, roof - 2, x0 + t + 26, roof - 2], up: [x0 + t + 1, roof - 2, x0 + t + 1, roof - 15] });
    S.push({ x: x1 - t - 5, y: roof + ts, land: ceilingLand, kind: 'drip', mem: [x1 - t - 26, roof - 2, x1 - t - 1, roof - 2], up: [x1 - t - 1, roof - 2, x1 - t - 1, roof - 15] });
    if (!mini) {
      // wet room floors on the first floor leak into the ground floor
      for (const f of [0.36, 0.64]) S.push({ x: at(f), y: floor1 + ts, land: ground, kind: 'drip', mem: [at(f) - 20, floor1 - 2, at(f) + 20, floor1 - 2] });
      // basement walls: ground water seeps through the wall and runs down the inside face
      const bh = bottom - ts - (ground + ts);
      for (const f of [0.3, 0.66]) {
        const y = Math.round(ground + ts + bh * f);
        S.push({ x: x0 + t + 4, y, land: bottom - ts, kind: 'seep', mem: [x0 - 2, y - 16, x0 - 2, y + 16] });
        S.push({ x: x1 - t - 4, y, land: bottom - ts, kind: 'seep', mem: [x1 + 2, y - 16, x1 + 2, y + 16] });
      }
    }
    this.spots = S;
    // forget drops and patches that no longer fit
    this.drops = []; this.puddles = []; this.fx = [];
    for (const k of [...this.sealed.keys()]) if (k >= S.length) this.sealed.delete(k);
    this.paintBackground();
    this.draw();
  }
  paintBackground() {
    const { W, H, x0, x1, t, ts, roof, ground, bottom, floor1, top } = this.g;
    const ctx = this.bg.getContext('2d'), mini = this.mini;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = C.paper; ctx.fillRect(0, 0, W, H);
    // drafting grid, the same as the drop zone
    ctx.lineWidth = 1;
    for (const [step, col] of [[12, C.grid], [60, C.grid2]]) {
      ctx.strokeStyle = col; ctx.beginPath();
      for (let x = 0.5; x < W; x += step) { ctx.moveTo(x, 0); ctx.lineTo(x, H); }
      for (let y = 0.5; y < H; y += step) { ctx.moveTo(0, y); ctx.lineTo(W, y); }
      ctx.stroke();
    }
    ctx.lineJoin = 'miter'; ctx.lineCap = 'butt';
    const rect = (a, b, w, h) => ctx.strokeRect(Math.round(a) + 0.5, Math.round(b) + 0.5, Math.round(w), Math.round(h));
    // ground, with soil hatching outside the building
    ctx.strokeStyle = C.line; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(6, ground + 0.5); ctx.lineTo(x0, ground + 0.5); ctx.moveTo(x1, ground + 0.5); ctx.lineTo(W - 6, ground + 0.5); ctx.stroke();
    ctx.strokeStyle = C.faint; ctx.lineWidth = 1; ctx.beginPath();
    const soilBottom = mini ? H : bottom + 8;
    // soil symbol: small groups of three slashes, staggered, fading away from the building
    for (const [a, b, side] of [[6, x0 - 4, -1], [x1 + 4, W - 6, 1]]) {
      let row = 0;
      for (let y = ground + 6; y < soilBottom - 4; y += mini ? 99 : 24, row++) {
        for (let x = side < 0 ? b - 22 - (row % 2) * 17 : a + 4 + (row % 2) * 17; side < 0 ? x > a : x + 20 < b; x += side * 46) {
          if (Math.abs(x - (side < 0 ? b : a)) > 150) break;
          for (let k = 0; k < 3; k++) { ctx.moveTo(x + k * 5, y + 7); ctx.lineTo(x + k * 5 + 6, y); }
        }
      }
    }
    ctx.stroke();
    // walls (double lines), slabs and parapets
    ctx.strokeStyle = C.line; ctx.lineWidth = 1.5;
    const wallTop = roof - 14;
    rect(x0, wallTop, t, bottom - wallTop);           // left wall and parapet
    rect(x1 - t, wallTop, t, bottom - wallTop);       // right wall and parapet
    rect(x0 + t, roof, x1 - x0 - 2 * t, ts);          // roof slab
    if (!mini) {
      rect(x0 + t, floor1, x1 - x0 - 2 * t, ts);      // first floor slab
      rect(x0 + t, ground, x1 - x0 - 2 * t, ts);      // ground floor slab
      rect(x0 - 8, bottom - ts, x1 - x0 + 16, ts);    // basement slab with toes
    }
    // slab hatching (concrete): short diagonal ticks inside each slab
    ctx.strokeStyle = C.faint; ctx.lineWidth = 1; ctx.beginPath();
    const slabs = [[x0 + t, roof]].concat(mini ? [] : [[x0 + t, floor1], [x0 + t, ground]]);
    for (const [sx, sy] of slabs) for (let x = sx + 4; x < x1 - t - 4; x += 7) { ctx.moveTo(x, sy + ts - 1); ctx.lineTo(x + ts - 2, sy + 1); }
    ctx.stroke();
    // windows in each storey (wall gap with glazing lines)
    ctx.lineWidth = 1;
    const storeys = mini ? [[roof + ts, ground]] : [[roof + ts, floor1], [floor1 + ts, ground]];
    for (const [a, b] of storeys) {
      const h = Math.min(34, (b - a) * 0.45), y = a + (b - a) * 0.3;
      for (const wx of [x0, x1 - t]) {
        ctx.fillStyle = C.paper; ctx.fillRect(wx + 0.5, y, t, h);
        ctx.strokeStyle = C.line; ctx.beginPath();
        ctx.moveTo(wx, y + 0.5); ctx.lineTo(wx + t + 1, y + 0.5); ctx.moveTo(wx, y + h + 0.5); ctx.lineTo(wx + t + 1, y + h + 0.5);
        ctx.moveTo(wx + t / 2 + 0.5, y); ctx.lineTo(wx + t / 2 + 0.5, y + h);
        ctx.stroke();
      }
    }
    // a small rooftop unit and a door in the ground floor
    ctx.strokeStyle = C.soft; ctx.lineWidth = 1.25;
    const uw = mini ? 26 : 34, ux = Math.round(x0 + (x1 - x0) * 0.62);
    rect(ux, roof - 16, uw, 16);
    ctx.beginPath(); ctx.moveTo(ux + 4, roof - 8.5); ctx.lineTo(ux + uw - 4, roof - 8.5); ctx.stroke();
    if (!mini) {
      const dx = Math.round(x0 + (x1 - x0) * 0.5) - 12, dh = Math.min(44, (ground - floor1 - ts) * 0.7);
      rect(dx, ground - dh, 24, dh);
      // stair between basement and ground floor
      ctx.beginPath();
      const sx = x0 + t + 14, steps = 6, sh = (bottom - ts - ground - ts) / steps;
      for (let i = 0; i < steps; i++) {
        const y = ground + ts + i * sh, x = sx + i * 12;
        ctx.moveTo(x, y); ctx.lineTo(x + 12, y); ctx.lineTo(x + 12, y + sh);
      }
      ctx.stroke();
    }
    // dimension line above the building, with ticks, as on a section drawing
    ctx.strokeStyle = C.soft; ctx.lineWidth = 1;
    const dy = top - (mini ? 12 : 16) + 0.5;
    ctx.beginPath();
    ctx.moveTo(x0 - 6, dy); ctx.lineTo(x1 + 6, dy);
    for (const x of [x0, x1]) { ctx.moveTo(x + 0.5, dy - 6); ctx.lineTo(x + 0.5, wallTop - 4); ctx.moveTo(x - 4, dy + 4); ctx.lineTo(x + 4, dy - 4); }
    ctx.stroke();
  }

  // ---- play ----
  step(dt) {
    this.t += dt;
    const reduced = this.reduced;
    // new drips: start gently, then a little busier
    const active = this.drops.filter(d => d.state !== 'gone').length;
    const cap = this.mini ? 2 : (this.t < 8000 ? 2 : 3);
    if (this.t >= this.nextSpawn) {
      if (active < cap && !this.fadeAt) this.spawn();
      const busy = Math.min(1, this.t / 20000);
      this.nextSpawn = this.t + (reduced ? 1900 : 1300 - 450 * busy) + Math.random() * 600;
    }
    for (const d of this.drops) {
      d.age += dt;
      if (d.state === 'grow') { d.k = Math.min(1, d.age / 600); if (d.k >= 1) { d.state = 'hang'; d.age = 0; } }
      else if (d.state === 'hang') {
        if (d.spot.kind === 'seep' && !reduced) d.slide = Math.min(d.slide + dt * 0.012, (d.spot.land - d.spot.y) * 0.35);
        if (d.age > d.hang) {
          if (reduced) { d.state = 'gone'; this.puddles.push({ x: d.spot.x, y: d.spot.land, w: 10, age: 0 }); }
          else { d.state = 'fall'; d.vy = 0; d.y = d.spot.y + (d.slide || 0) + d.r * 2; }
        }
      } else if (d.state === 'fall') {
        d.vy += 0.0016 * dt; d.y += d.vy * dt;
        if (d.y + d.r >= d.spot.land) {
          d.state = 'gone';
          this.puddles.push({ x: d.spot.x, y: d.spot.land, w: d.r * 3.2, age: 0 });
          this.fx.push({ type: 'splash', x: d.spot.x, y: d.spot.land, age: 0 });
        }
      }
    }
    this.drops = this.drops.filter(d => d.state !== 'gone');
    for (const p of this.puddles) p.age += dt;
    this.puddles = this.puddles.filter(p => p.age < 2600);
    for (const f of this.fx) f.age += dt;
    this.fx = this.fx.filter(f => f.age < 800);
    // the whole building sealed: a short "well done", then the membranes weather away and it starts again
    if (this.fadeAt && this.t > this.fadeAt + 1000) { this.sealed.clear(); this.fadeAt = 0; this.nextSpawn = this.t + 600; }
  }
  spawn() {
    const busySpots = new Set(this.drops.map(d => d.spotIndex));
    const free = this.spots.map((s, i) => i).filter(i => !this.sealed.has(i) && !busySpots.has(i));
    if (!free.length) return;
    const i = free[Math.floor(Math.random() * free.length)];
    const s = this.spots[i];
    this.drops.push({
      spot: s, spotIndex: i, state: 'grow', age: 0, k: 0, slide: 0,
      r: this.mini ? 4.6 : (this.W > 640 ? 6.6 : 5.8), hang: (this.reduced ? 5200 : 2600) + Math.random() * 1400, wob: Math.random() * 6,
    });
  }
  dropPos(d) {
    const s = d.spot;
    if (d.state === 'fall') return { x: s.x, y: d.y };
    const r = d.r * (0.35 + 0.65 * d.k);
    return { x: s.x, y: s.y + (d.slide || 0) + r * 1.6 };
  }
  hit(e) {
    const r = this.c.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    const reach = e.pointerType === 'mouse' ? 16 : 28;
    let best = null, bd = Infinity;
    for (const d of this.drops) {
      if (d.state === 'gone') continue;
      const p = this.dropPos(d), dist = Math.hypot(p.x - x, p.y - y);
      if (dist < reach && dist < bd) { best = d; bd = dist; }
    }
    return best;
  }
  tap(e) {
    const d = this.hit(e);
    if (d) { e.preventDefault(); this.seal(d); }
  }
  seal(d) {
    const p = this.dropPos(d);
    d.state = 'gone';
    this.drops = this.drops.filter(x => x !== d);
    this.sealed.set(d.spotIndex, this.t);
    this.fx.push({ type: 'ring', x: p.x, y: p.y, age: 0 });
    if (!this.reduced) this.fx.push({ type: 'plus', x: p.x, y: p.y, age: 0 });
    this.score++;
    if (this.onScore) this.onScore(this.score);
    if (this.sealed.size >= this.spots.length && !this.fadeAt) {
      this.fadeAt = this.t + 1800;
      if (this.onAllSealed) this.onAllSealed();
    }
    if (!this.raf) this.draw();
  }
  draw() {
    if (!this.W) return;
    const ctx = this.c.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(this.bg, 0, 0);
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    // membranes laid where leaks were sealed (gold, like the Sixty Newton mark), rolled out from the middle
    const fade = this.fadeAt && this.t > this.fadeAt ? 1 - Math.min(1, (this.t - this.fadeAt) / 1000) : 1;
    ctx.lineCap = 'round';
    for (const [i, t0] of this.sealed) {
      const s = this.spots[i]; if (!s) continue;
      const k = this.reduced ? 1 : Math.min(1, (this.t - t0) / 260);
      const e = 1 - Math.pow(1 - k, 3);
      ctx.globalAlpha = fade;
      for (const seg of [s.mem, s.up]) {
        if (!seg) continue;
        const [ax, ay, bx, by] = seg, mx = (ax + bx) / 2, my = (ay + by) / 2;
        const p0 = [mx + (ax - mx) * e, my + (ay - my) * e], p1 = [mx + (bx - mx) * e, my + (by - my) * e];
        ctx.strokeStyle = C.gold; ctx.lineWidth = 4.5; ctx.setLineDash([]);
        ctx.beginPath(); ctx.moveTo(p0[0], p0[1]); ctx.lineTo(p1[0], p1[1]); ctx.stroke();
        ctx.strokeStyle = C.goldDark; ctx.lineWidth = 1; ctx.setLineDash([2.5, 3]);
        ctx.beginPath(); ctx.moveTo(p0[0], p0[1]); ctx.lineTo(p1[0], p1[1]); ctx.stroke();
      }
      // a small tick where the drip was
      ctx.setLineDash([]); ctx.strokeStyle = C.ok; ctx.lineWidth = 1.75;
      const cy = s.y + (s.kind === 'seep' ? 0 : 9), cx = s.kind === 'seep' ? s.x + (s.x < this.g.W / 2 ? 9 : -9) : s.x;
      ctx.globalAlpha = fade * (this.reduced ? 0.8 : Math.min(0.8, (this.t - t0) / 300));
      ctx.beginPath(); ctx.moveTo(cx - 3.5, cy); ctx.lineTo(cx - 1, cy + 2.6); ctx.lineTo(cx + 3.8, cy - 2.6); ctx.stroke();
    }
    ctx.globalAlpha = 1; ctx.setLineDash([]);
    // puddles from drips that got away
    for (const p of this.puddles) {
      const a = 1 - p.age / 2600, w = p.w * (this.reduced ? 1 : Math.min(1, 0.4 + p.age / 300));
      ctx.fillStyle = `rgba(47,155,227,${0.32 * a})`;
      ctx.beginPath(); ctx.ellipse(p.x, p.y - 1.5, w, 2.2, 0, 0, Math.PI * 2); ctx.fill();
    }
    // drips
    for (const d of this.drops) {
      const s = d.spot;
      if (d.state === 'fall') { this.drawDrop(ctx, s.x, d.y, d.r, 1, 1); continue; }
      const k = d.k, r = d.r * (0.35 + 0.65 * k);
      const wob = this.reduced ? 1 : 1 + Math.sin((d.age + d.wob * 100) / 110) * 0.05 * (d.state === 'hang' ? Math.min(1, d.age / 400) : 0);
      // stretched towards the end of its hang, just before it lets go
      const stretch = d.state === 'hang' && !this.reduced ? 1 + Math.max(0, (d.age - d.hang + 500) / 500) * 0.25 : 1;
      const tipY = s.y + (d.slide || 0);
      if (s.kind === 'seep') {
        // a wet trail down the wall face
        ctx.strokeStyle = 'rgba(47,155,227,.35)'; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.moveTo(s.x, s.y - 4); ctx.lineTo(s.x, tipY + 2); ctx.stroke();
      }
      this.drawDrop(ctx, s.x, tipY + r * 2 * stretch, r, wob, stretch, this.reduced ? k : 1);
    }
    // effects
    for (const f of this.fx) {
      if (f.type === 'ring') {
        const k = f.age / (this.reduced ? 300 : 420);
        if (k >= 1) continue;
        ctx.strokeStyle = `rgba(192,154,69,${1 - k})`; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(f.x, f.y, this.reduced ? 12 : 6 + 18 * k, 0, Math.PI * 2); ctx.stroke();
      } else if (f.type === 'plus') {
        const k = f.age / 750;
        if (k >= 1) continue;
        ctx.globalAlpha = 1 - k * k;
        ctx.fillStyle = C.goldDark; ctx.font = '700 13px "Montserrat UI", system-ui, sans-serif'; ctx.textAlign = 'center';
        ctx.fillText('+1', f.x + 12, f.y - 8 - 18 * k);
        ctx.globalAlpha = 1;
      } else if (f.type === 'splash') {
        const k = f.age / 420;
        if (k >= 1) continue;
        ctx.strokeStyle = `rgba(47,155,227,${0.8 * (1 - k)})`; ctx.lineWidth = 1.5;
        ctx.beginPath();
        for (const sgn of [-1, 1]) { ctx.moveTo(f.x + sgn * 3, f.y - 2); ctx.quadraticCurveTo(f.x + sgn * (5 + 8 * k), f.y - 9 - 4 * k, f.x + sgn * (7 + 10 * k), f.y - 2 - 6 * k * k); }
        ctx.stroke();
      }
    }
  }
  // A drip hanging from its tip; (x, cy) is the centre of its round part.
  drawDrop(ctx, x, cy, r, sx = 1, sy = 1, alpha = 1) {
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(x, cy); ctx.scale(sx, sy);
    ctx.beginPath();
    ctx.moveTo(0, -2.1 * r);
    ctx.bezierCurveTo(r * 0.3, -1.4 * r, r, -0.85 * r, r, 0);
    ctx.arc(0, 0, r, 0, Math.PI);
    ctx.bezierCurveTo(-r, -0.85 * r, -r * 0.3, -1.4 * r, 0, -2.1 * r);
    ctx.closePath();
    ctx.fillStyle = C.water; ctx.fill();
    ctx.lineWidth = 1 / Math.max(sx, sy); ctx.strokeStyle = C.waterEdge; ctx.stroke();
    ctx.fillStyle = C.waterHi;
    ctx.beginPath(); ctx.ellipse(-r * 0.38, -r * 0.2, r * 0.22, r * 0.34, -0.5, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
  }
}

// ---------- the loader as a whole ----------
// box: the .status element (opening) or the .busy element (making a file). Both hold the same parts:
// .ld-game canvas, .ld-fill bar, .ld-now (stage words), .ld-count (score).
export function createLoader(box, { mini = false, estimate = 4000 } = {}) {
  const q = (s) => box.querySelector(s);
  const fill = q('.ld-fill'), now = q('.ld-now'), count = q('.ld-count'), cheer = q('.ld-cheer'), canvas = q('.ld-game');
  const bar = new Progress(fill);
  let real = false, finished = false, phase = '', est = estimate;
  box.classList.remove('done', 'sealed-all');
  if (count) count.textContent = '0';
  const game = canvas ? new LeakGame(canvas, {
    mini,
    onScore: (n) => {
      if (count) {
        count.textContent = String(n);
        count.classList.remove('bump'); void count.offsetWidth; count.classList.add('bump');
      }
      box.classList.add('played');
    },
    onAllSealed: () => {
      if (!cheer) return;
      box.classList.add('sealed-all');
      setTimeout(() => box.classList.remove('sealed-all'), 2600);
    },
  }) : null;
  if (game) game.start();
  const say = (text) => { if (now && text && now.textContent !== text) now.textContent = text; };
  const api = {
    game,
    get score() { return game ? game.score : 0; },
    // Starting the converter (download and start of the drawing engine): a small part of the bar.
    starting(text) { say(text); bar.drive(0, 0.08, 1500); },
    // Work begins: ease towards 92% at the pace of the estimate.
    begin(text, estimateMs) {
      est = estimateMs || est;
      say(text);
      bar.drive(0.04, 0.92, est / 2.2);
    },
    // Progress from the engine: a plain message (string) or { phase, fraction, message }.
    progress(p) {
      if (finished || p == null) return;
      if (typeof p === 'string') { say(p); return; }
      if (p.phase && p.phase !== phase) phase = p.phase;
      say(p.message || PHASE_WORDS[p.phase] || '');
      if (typeof p.fraction === 'number' && isFinite(p.fraction)) {
        real = true;
        const at = 0.04 + clamp(p.fraction, 0, 1) * 0.9;
        bar.drive(at, at + (0.95 - at) * 0.45, est / 5);
      } else if (p.phase === 'draw' || p.phase === 'done') bar.drive(0.94, 0.97, 900);
    },
    // The drawing is open and its first sheet is being drawn.
    drawing() { if (finished) return; say(PHASE_WORDS.draw); bar.drive(real ? 0.9 : 0.86, 0.97, 900); },
    // Done: fill the bar and let the loader fade (the caller removes it when the fade ends).
    finish(text = PHASE_WORDS.done) {
      if (finished) return;
      finished = true;
      say(text);
      bar.finish(reducedMotion() ? 1 : 200);
      if (game) game.stop();
      box.classList.add('done');
    },
    destroy() { finished = true; bar.stop(); if (game) game.destroy(); },
  };
  return api;
}
