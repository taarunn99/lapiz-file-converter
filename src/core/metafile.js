// Windows metafile (EMF and WMF) interpreter for OLE presentation pictures, such as the picture of an embedded
// Excel table that AutoCAD keeps inside an OLE2FRAME entity. It does not draw anything itself: it turns the
// records into a display list in "device" units of the picture, which src/core/ole.js maps onto the OLE frame.
//
// readPicture(bytes, hint) -> picture or null
//   picture = { kind: 'emf'|'wmf'|'dib', frame: [x0, y0, x1, y1] (device units), mmW, mmH (frame size in mm),
//               items: [...], clips: [...], strings: [...], unsupported: { recordName: count } }
//   items:  { k: 'fill', d, rgb, evenodd, clip }            d = path ops [0 x y | 1 x y | 2 x1 y1 x2 y2 x y | 3]
//           { k: 'stroke', d, rgb, lw, dash, cap, join, clip } lw in device units
//           { k: 'text', s, x, y, halign, dxW, dir, up, em, asc, desc, face, weight, italic, underline, strike, rgb, clip }
//                    (x, y) is the start of the baseline before horizontal alignment; dir/up are unit vectors
//                    (device units, y down); dxW is the advance width written in the metafile (null if unknown)
//           { k: 'image', img: { rgba, w, h }, x0, y0, x1, y1, clip }   image top-left at (x0, y0)
//   clips[i] = { rects: [[x0, y0, x1, y1], ...] | null, paths: [{ d, evenodd }] }  (all of them intersect)

// Windows font metrics (fraction of the em) used to place text exactly where the original font put it.
// asc/desc: usWinAscent/usWinDescent, cap: cap height. Values read from the fonts or their metric clones.
export const FACE_METRICS = {
  calibri: { asc: 0.952, desc: 0.269, cap: 0.642 },
  'calibri light': { asc: 0.952, desc: 0.269, cap: 0.642 },
  carlito: { asc: 0.952, desc: 0.269, cap: 0.642 },
  arial: { asc: 0.905, desc: 0.212, cap: 0.716 },
  'arial narrow': { asc: 0.905, desc: 0.212, cap: 0.716 },
  helvetica: { asc: 0.905, desc: 0.212, cap: 0.716 },
  cambria: { asc: 0.950, desc: 0.222, cap: 0.667 },
  'times new roman': { asc: 0.891, desc: 0.216, cap: 0.662 },
  'courier new': { asc: 0.833, desc: 0.300, cap: 0.571 },
  tahoma: { asc: 1.000, desc: 0.207, cap: 0.727 },
  verdana: { asc: 1.005, desc: 0.210, cap: 0.727 },
  'segoe ui': { asc: 1.079, desc: 0.251, cap: 0.700 },
};
const DEFAULT_METRICS = { asc: 0.905, desc: 0.212, cap: 0 };
export function faceMetrics(face) { return FACE_METRICS[String(face || '').trim().toLowerCase()] || DEFAULT_METRICS; }

const rgbOf = (c) => [c & 255, (c >>> 8) & 255, (c >>> 16) & 255];

// ---------------------------------------------------------------- picture entry points
export function sniffPicture(b) {
  if (!b || b.length < 16) return null;
  const u32 = (o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
  if (u32(0) === 1 && b.length > 44 && b[40] === 0x20 && b[41] === 0x45 && b[42] === 0x4D && b[43] === 0x46) return 'emf';
  if (u32(0) === 0x9AC6CDD7) return 'wmf';
  const t = b[0] | (b[1] << 8);
  if ((t === 1 || t === 2) && (b[2] | (b[3] << 8)) === 9) return 'wmf';
  if (b[0] === 0x42 && b[1] === 0x4D) return 'bmp';
  const hs = u32(0);
  if (hs === 12 || hs === 40 || hs === 52 || hs === 56 || hs === 108 || hs === 124) return 'dib';
  return null;
}

// hint: { cx, cy } frame size in 0.01 mm (from the OLE presentation header), used for WMF pictures
export function readPicture(bytes, hint = {}) {
  const kind = sniffPicture(bytes);
  if (kind === 'emf') return runEmf(bytes);
  if (kind === 'wmf') {
    const emf = emfInsideWmf(bytes);
    if (emf) { try { const p = runEmf(emf); if (p && p.items.length) return p; } catch (e) { /* use the WMF records */ } }
    return runWmf(bytes, hint);
  }
  if (kind === 'bmp' || kind === 'dib') {
    const img = decodeDib(bytes, kind === 'bmp' ? 14 : 0);
    if (!img) return null;
    const cx = hint.cx > 0 ? hint.cx : img.w * 26.46, cy = hint.cy > 0 ? hint.cy : img.h * 26.46;
    return { kind: 'dib', frame: [0, 0, cx, cy], mmW: cx / 100, mmH: cy / 100, items: [{ k: 'image', img, x0: 0, y0: 0, x1: cx, y1: cy, clip: -1 }], clips: [], strings: [], unsupported: {} };
  }
  return null;
}

// OLE presentation stream ([MS-OLEDS] 2.3.4): clipboard format, target device, aspect, size, picture data
export function readOlePresentation(b) {
  if (!b || b.length < 40) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const u32 = (o) => dv.getUint32(o, true);
  let o = 0, format = null;
  const m = u32(0);
  if (m === 0xFFFFFFFF || m === 0xFFFFFFFE) { format = u32(4); o = 8; }
  else if (m === 0) o = 4;
  else if (m < 256) { format = String.fromCharCode(...b.subarray(4, 4 + m)).replace(/\0.*$/, ''); o = 4 + m; }
  else return null;
  const tds = u32(o); o += 4 + (tds > 4 && tds < b.length ? tds - 4 : 0);
  if (o + 28 > b.length) return null;
  const aspect = u32(o), width = u32(o + 16), height = u32(o + 20), size = u32(o + 24);
  const data = b.subarray(o + 28, Math.min(b.length, o + 28 + size));
  return { format, aspect, width, height, data };
}

// GetWinMetaFileBits keeps the original EMF inside META_ESCAPE / MFCOMMENT "WMFC" records: join the pieces.
export function emfInsideWmf(b) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let q = dv.getUint32(0, true) === 0x9AC6CDD7 ? 22 : 0;
  q += dv.getUint16(q + 2, true) * 2;
  const parts = []; let total = 0, want = 0;
  while (q + 6 <= b.length) {
    const rs = dv.getUint32(q, true), fn = dv.getUint16(q + 4, true);
    if (fn === 0x0626 && q + 10 <= b.length) {
      const esc = dv.getUint16(q + 6, true), cnt = dv.getUint16(q + 8, true);
      const s = q + 10;
      if (esc === 0x000F && cnt >= 34 && s + 34 <= b.length && b[s] === 0x57 && b[s + 1] === 0x4D && b[s + 2] === 0x46 && b[s + 3] === 0x43) {
        const cur = dv.getUint32(s + 22, true); want = dv.getUint32(s + 30, true);
        const piece = b.subarray(s + 34, Math.min(b.length, s + 34 + cur));
        parts.push(piece); total += piece.length;
      }
    }
    if (rs < 3 || fn === 0) break;
    q += rs * 2;
  }
  if (!parts.length || (want && total < want)) return null;
  const out = new Uint8Array(total); let p = 0;
  for (const x of parts) { out.set(x, p); p += x.length; }
  return sniffPicture(out) === 'emf' ? out : null;
}

// ---------------------------------------------------------------- shared graphics state
const STOCK = {
  0: { t: 'brush', style: 0, rgb: [255, 255, 255] }, 1: { t: 'brush', style: 0, rgb: [192, 192, 192] },
  2: { t: 'brush', style: 0, rgb: [128, 128, 128] }, 3: { t: 'brush', style: 0, rgb: [64, 64, 64] },
  4: { t: 'brush', style: 0, rgb: [0, 0, 0] }, 5: { t: 'brush', style: 1, rgb: [0, 0, 0] },
  6: { t: 'pen', style: 0, w: 0, rgb: [255, 255, 255] }, 7: { t: 'pen', style: 0, w: 0, rgb: [0, 0, 0] }, 8: { t: 'pen', style: 5, w: 0, rgb: [0, 0, 0] },
  10: { t: 'font', h: -13, face: 'Courier New', weight: 400 }, 11: { t: 'font', h: -13, face: 'Courier New', weight: 400 },
  12: { t: 'font', h: -13, face: 'Arial', weight: 400 }, 13: { t: 'font', h: -16, face: 'Arial', weight: 700 },
  14: { t: 'font', h: -16, face: 'Arial', weight: 400 }, 15: { t: 'palette' }, 16: { t: 'font', h: -16, face: 'Courier New', weight: 400 },
  17: { t: 'font', h: -11, face: 'Tahoma', weight: 400 }, 18: { t: 'brush', style: 0, rgb: [255, 255, 255] }, 19: { t: 'pen', style: 0, w: 0, rgb: [0, 0, 0] },
};

function newState() {
  return {
    mapMode: 1, winOrg: [0, 0], winExt: [1, 1], vpOrg: [0, 0], vpExt: [1, 1], world: [1, 0, 0, 1, 0, 0],
    pen: STOCK[7], brush: STOCK[0], font: STOCK[13], textColor: [0, 0, 0], bkColor: [255, 255, 255], bkMode: 2,
    textAlign: 0, polyFill: 1, cur: [0, 0], clip: null,
  };
}
const cloneState = (s) => ({ ...s, winOrg: s.winOrg.slice(), winExt: s.winExt.slice(), vpOrg: s.vpOrg.slice(), vpExt: s.vpExt.slice(), world: s.world.slice(), cur: s.cur.slice() });

// Common machinery for EMF and WMF: coordinate mapping, clip regions, pens/brushes, item output.
class Player {
  constructor(kind) {
    this.kind = kind; this.st = newState(); this.stack = []; this.objs = [];
    this.items = []; this.clips = []; this.clipKeys = new Map(); this.strings = []; this.unsupported = {};
    this.path = null; // open path bracket (EMF BEGINPATH)
    this.fixedScale = null; // device units per mm for fixed map modes
    this.pixelSnap = 0; // EMF on a pixel device: cosmetic lines through pixel centres
  }
  skip(name) { this.unsupported[name] = (this.unsupported[name] || 0) + 1; }
  // logical -> device
  scale() {
    const s = this.st;
    if (s.mapMode === 1) return [1, 1];
    if (s.mapMode >= 2 && s.mapMode <= 6 && this.fixedScale) {
      const mm = { 2: 0.1, 3: 0.01, 4: 0.254, 5: 0.0254, 6: 25.4 / 1440 }[s.mapMode];
      return [mm * this.fixedScale[0], -mm * this.fixedScale[1]];
    }
    let sx = s.vpExt[0] / (s.winExt[0] || 1), sy = s.vpExt[1] / (s.winExt[1] || 1);
    if (s.mapMode === 7) { const a = Math.min(Math.abs(sx), Math.abs(sy)); sx = Math.sign(sx) * a; sy = Math.sign(sy) * a; }
    return [sx, sy];
  }
  tp(x, y) {
    const s = this.st, w = s.world;
    const wx = w[0] * x + w[2] * y + w[4], wy = w[1] * x + w[3] * y + w[5];
    const [sx, sy] = this.scale();
    return [(wx - s.winOrg[0]) * sx + s.vpOrg[0], (wy - s.winOrg[1]) * sy + s.vpOrg[1]];
  }
  tl(dx, dy) { // logical vector -> device vector
    const w = this.st.world; const [sx, sy] = this.scale();
    return [(w[0] * dx + w[2] * dy) * sx, (w[1] * dx + w[3] * dy) * sy];
  }
  lenX(v) { const d = this.tl(v, 0); return Math.hypot(d[0], d[1]); }
  lenY(v) { const d = this.tl(0, v); return Math.hypot(d[0], d[1]); }
  // ---- clip
  rectDev(l, t, r, b) {
    const a = this.tp(l, t), c = this.tp(r, b);
    return [Math.min(a[0], c[0]), Math.min(a[1], c[1]), Math.max(a[0], c[0]), Math.max(a[1], c[1])];
  }
  clipIntersect(R) {
    const c = this.st.clip;
    if (!c || !c.rects) { this.st.clip = { rects: [R], paths: c ? c.paths : [] }; return; }
    const out = [];
    for (const r of c.rects) { const x0 = Math.max(r[0], R[0]), y0 = Math.max(r[1], R[1]), x1 = Math.min(r[2], R[2]), y1 = Math.min(r[3], R[3]); if (x1 > x0 && y1 > y0) out.push([x0, y0, x1, y1]); }
    this.st.clip = { rects: out, paths: c.paths };
  }
  clipExclude(R) {
    const c = this.st.clip;
    const base = c && c.rects ? c.rects : [[-1e9, -1e9, 1e9, 1e9]];
    const out = [];
    for (const r of base) out.push(...rectMinus(r, R));
    this.st.clip = { rects: out, paths: c ? c.paths : [] };
  }
  clipRegion(rects, mode) { // rects in device units; mode 1 AND, 2 OR, 3 XOR, 4 DIFF, 5 COPY
    const c = this.st.clip;
    if (mode === 5 || !c) { this.st.clip = rects ? { rects, paths: [] } : null; if (mode !== 5 && !rects) this.st.clip = c; return; }
    if (!rects) return;
    if (mode === 1) { const prev = c.rects || [[-1e9, -1e9, 1e9, 1e9]]; const out = []; for (const a of prev) for (const b of rects) { const x0 = Math.max(a[0], b[0]), y0 = Math.max(a[1], b[1]), x1 = Math.min(a[2], b[2]), y1 = Math.min(a[3], b[3]); if (x1 > x0 && y1 > y0) out.push([x0, y0, x1, y1]); } this.st.clip = { rects: out, paths: c.paths }; }
    else if (mode === 2 || mode === 3) { if (c.rects) this.st.clip = { rects: c.rects.concat(rects), paths: c.paths }; }
    else if (mode === 4) { let cur = c.rects || [[-1e9, -1e9, 1e9, 1e9]]; for (const b of rects) { const n = []; for (const a of cur) n.push(...rectMinus(a, b)); cur = n; } this.st.clip = { rects: cur, paths: c.paths }; }
  }
  clipId() {
    const c = this.st.clip;
    if (!c || (!c.rects && !c.paths.length)) return -1;
    const key = JSON.stringify(c);
    let id = this.clipKeys.get(key);
    if (id === undefined) { id = this.clips.length; this.clips.push(c); this.clipKeys.set(key, id); }
    return id;
  }
  // ---- output
  penStyle() {
    const p = this.st.pen;
    if (!p || p.style === 5) return null;
    const cosmetic = !(p.w > 0) || !p.geometric && p.w <= 1;
    let lw = cosmetic ? 1 : this.lenX(p.w);
    if (cosmetic && this.kind === 'wmf') lw = Math.max(this.lenX(1), 0);
    const unit = Math.max(lw, 1);
    const DASH = { 1: [18, 6], 2: [3, 3], 3: [9, 6, 3, 6], 4: [9, 3, 3, 3, 3, 3] };
    const dash = DASH[p.style] ? DASH[p.style].map(v => v * (cosmetic ? 1 : unit / 1)) : null;
    const cap = p.cap === 0x100 ? 'square' : p.cap === 0x200 ? 'butt' : 'round';
    const join = p.join === 0x1000 ? 'bevel' : p.join === 0x2000 ? 'miter' : 'round';
    return { rgb: p.rgb, lw, dash, cap: cosmetic ? 'butt' : cap, join, cosmetic };
  }
  brushRgb() { const b = this.st.brush; if (!b || b.style === 1) return null; return b.rgb; }
  stroke(d) {
    const ps = this.penStyle(); if (!ps || d.length < 6) return;
    let dd = d;
    if (this.pixelSnap && ps.cosmetic) { dd = d.slice(); for (let i = 0; i < dd.length;) { const op = dd[i]; const n = op === 0 || op === 1 ? 1 : op === 2 ? 3 : 0; for (let k = 0; k < n; k++) { dd[i + 1 + 2 * k] += 0.5; dd[i + 2 + 2 * k] += 0.5; } i += 1 + 2 * n; } }
    this.items.push({ k: 'stroke', d: dd, rgb: ps.rgb, lw: ps.lw, dash: ps.dash, cap: ps.cap, join: ps.join, clip: this.clipId() });
  }
  fill(d, rgb, evenodd) { if (!rgb || d.length < 6) return; this.items.push({ k: 'fill', d, rgb, evenodd: evenodd !== false, clip: this.clipId() }); }
  fillRectDev(r, rgb) { if (!rgb) return; this.fill([0, r[0], r[1], 1, r[2], r[1], 1, r[2], r[3], 1, r[0], r[3], 3], rgb, false); }
  // drawing operations shared by EMF and WMF (logical coordinates)
  polyOps(pts, close) {
    const d = [];
    pts.forEach((p, i) => { const q = this.tp(p[0], p[1]); d.push(i ? 1 : 0, q[0], q[1]); });
    if (close) d.push(3);
    return d;
  }
  drawPoly(pts, closed) {
    if (pts.length < 2) return;
    const d = this.polyOps(pts, closed);
    if (this.path) { this.path.push(...d); return; }
    if (closed) this.fill(d, this.brushRgb(), this.st.polyFill === 1);
    this.stroke(d);
  }
  drawPolyPoly(polys, closed) {
    const d = [];
    for (const pts of polys) if (pts.length > 1) d.push(...this.polyOps(pts, closed));
    if (!d.length) return;
    if (this.path) { this.path.push(...d); return; }
    if (closed) this.fill(d, this.brushRgb(), this.st.polyFill === 1);
    this.stroke(d);
  }
  bezier(pts, fromCur) { // pts: logical; fromCur: starts at current position
    const P = pts.map(p => this.tp(p[0], p[1]));
    const d = [];
    let i = 0;
    if (fromCur) { const c = this.tp(this.st.cur[0], this.st.cur[1]); d.push(0, c[0], c[1]); }
    else { if (!P.length) return; d.push(0, P[0][0], P[0][1]); i = 1; }
    for (; i + 2 < P.length; i += 3) d.push(2, P[i][0], P[i][1], P[i + 1][0], P[i + 1][1], P[i + 2][0], P[i + 2][1]);
    if (pts.length) this.st.cur = pts[pts.length - 1].slice();
    if (this.path) { this.path.push(...(fromCur && this.path.length ? d.slice(3) : d)); return; }
    this.stroke(d);
  }
  lineTo(x, y) {
    const a = this.tp(this.st.cur[0], this.st.cur[1]), b = this.tp(x, y);
    this.st.cur = [x, y];
    if (this.path) { if (!this.path.length) this.path.push(0, a[0], a[1]); this.path.push(1, b[0], b[1]); return; }
    this.stroke([0, a[0], a[1], 1, b[0], b[1]]);
  }
  moveTo(x, y) { this.st.cur = [x, y]; if (this.path) { const a = this.tp(x, y); this.path.push(0, a[0], a[1]); } }
  rectangle(l, t, r, b) { this.drawPoly([[l, t], [r, t], [r, b], [l, b]], true); }
  ellipse(l, t, r, b) {
    const a = this.tp(l, t), c = this.tp(r, b);
    const cx = (a[0] + c[0]) / 2, cy = (a[1] + c[1]) / 2, rx = Math.abs(c[0] - a[0]) / 2, ry = Math.abs(c[1] - a[1]) / 2;
    const k = 0.5522847498;
    const d = [0, cx + rx, cy, 2, cx + rx, cy + k * ry, cx + k * rx, cy + ry, cx, cy + ry, 2, cx - k * rx, cy + ry, cx - rx, cy + k * ry, cx - rx, cy,
      2, cx - rx, cy - k * ry, cx - k * rx, cy - ry, cx, cy - ry, 2, cx + k * rx, cy - ry, cx + rx, cy - k * ry, cx + rx, cy, 3];
    if (this.path) { this.path.push(...d); return; }
    this.fill(d, this.brushRgb(), true); this.stroke(d);
  }
  // arc family (logical box, start/end radial points); kind: 'arc' | 'chord' | 'pie'
  arc(l, t, r, b, xs, ys, xe, ye, kind) {
    const cx = (l + r) / 2, cy = (t + b) / 2, rx = Math.abs(r - l) / 2, ry = Math.abs(b - t) / 2;
    if (!(rx > 0 && ry > 0)) return;
    let a0 = Math.atan2(-(ys - cy) / ry, (xs - cx) / rx), a1 = Math.atan2(-(ye - cy) / ry, (xe - cx) / rx);
    if (a1 <= a0) a1 += 2 * Math.PI; // counter-clockwise (default arc direction, y down)
    const n = Math.max(4, Math.ceil((a1 - a0) / (Math.PI / 32)));
    const pts = [];
    for (let i = 0; i <= n; i++) { const a = a0 + (a1 - a0) * i / n; pts.push([cx + rx * Math.cos(a), cy - ry * Math.sin(a)]); }
    if (kind === 'pie') pts.push([cx, cy]);
    if (kind === 'arc') this.drawPoly(pts, false); else this.drawPoly(pts, true);
  }
  // text output in logical units; dx: advances (logical) or null
  text(s, x, y, dx, opts, rect) {
    if (!s) return;
    const st = this.st, f = st.font || STOCK[13];
    if (opts & 0x0002 && rect) this.fillRectDev(this.rectDev(...rect), st.bkColor); // ETO_OPAQUE
    let usedCp = false;
    if (st.textAlign & 1) { x = st.cur[0]; y = st.cur[1]; usedCp = true; }
    const p = this.tp(x, y);
    let em;
    const fm = faceMetrics(f.face);
    const hDev = this.lenY(Math.abs(f.h || 0));
    if (f.h < 0) em = hDev; else if (f.h > 0) em = hDev / (fm.asc + fm.desc); else em = this.lenY(16);
    if (!(em > 0)) return;
    const ang = (f.esc || 0) / 10 * Math.PI / 180;
    const dir = [Math.cos(ang), -Math.sin(ang)], up = [-Math.sin(ang), -Math.cos(ang)];
    let dxW = null;
    if (dx && dx.length) { let t = 0; for (const v of dx) t += v; dxW = this.lenX(t); }
    const va = st.textAlign & 24, ha = st.textAlign & 6;
    let bx = p[0], by = p[1];
    const asc = fm.asc * em, desc = fm.desc * em;
    if (va === 0) { bx -= up[0] * asc; by -= up[1] * asc; } // TA_TOP
    else if (va === 8) { bx += up[0] * desc; by += up[1] * desc; } // TA_BOTTOM
    const halign = ha === 6 ? 1 : ha === 2 ? 2 : 0;
    if (st.bkMode === 2 && !(opts & 0x0002) && dxW) { // opaque text background
      const W = dxW, x0 = halign === 1 ? -W / 2 : halign === 2 ? -W : 0;
      const c = (u, v) => [bx + dir[0] * u + up[0] * v, by + dir[1] * u + up[1] * v];
      const q = [c(x0, -desc), c(x0 + W, -desc), c(x0 + W, asc), c(x0, asc)];
      this.fill([0, ...q[0], 1, ...q[1], 1, ...q[2], 1, ...q[3], 3], st.bkColor, false);
    }
    let clipSaved;
    if (opts & 0x0004 && rect) { clipSaved = this.st.clip; this.clipIntersect(this.rectDev(...rect)); } // ETO_CLIPPED
    this.items.push({
      k: 'text', s, x: bx, y: by, halign, dxW, dir, up, em, asc, desc, face: f.face || '', weight: f.weight || 400,
      italic: !!f.italic, underline: !!f.underline, strike: !!f.strike, rgb: st.textColor, clip: this.clipId(),
    });
    if (clipSaved !== undefined) this.st.clip = clipSaved;
    this.strings.push(s);
    if (usedCp) { const w = dxW != null ? dxW : em * 0.5 * s.length; const adv = this.tl(1, 0); const k = Math.hypot(adv[0], adv[1]) || 1; st.cur = [st.cur[0] + w / k, st.cur[1]]; }
  }
  image(img, l, t, w, h) { // logical destination rectangle
    if (!img) return;
    const a = this.tp(l, t), c = this.tp(l + w, t + h);
    this.items.push({ k: 'image', img, x0: a[0], y0: a[1], x1: c[0], y1: c[1], clip: this.clipId() });
  }
  blt(rop, l, t, w, h, img) {
    // PATCOPY / BLACKNESS / WHITENESS fill the rectangle, SRCCOPY-like ops draw the bitmap
    if (img && [0x00CC0020, 0x00EE0086, 0x008800C6, 0x00C000CA, 0x00330008].includes(rop >>> 0)) {
      if ((rop >>> 0) === 0x00330008) { const inv = new Uint8Array(img.rgba); for (let i = 0; i < inv.length; i += 4) { inv[i] = 255 - inv[i]; inv[i + 1] = 255 - inv[i + 1]; inv[i + 2] = 255 - inv[i + 2]; } img = { ...img, rgba: inv }; }
      this.image(img, l, t, w, h); return;
    }
    let rgb = null;
    if ((rop >>> 0) === 0x00F00021) rgb = this.brushRgb();
    else if ((rop >>> 0) === 0x00000042) rgb = [0, 0, 0];
    else if ((rop >>> 0) === 0x00FF0062) rgb = [255, 255, 255];
    else if (img) { this.image(img, l, t, w, h); return; }
    else { this.skip('raster op ' + (rop >>> 0).toString(16)); return; }
    if (!rgb) return;
    const r = this.rectDev(l, t, l + w, t + h);
    this.fillRectDev(r, rgb);
  }
  saveDC() { this.stack.push(cloneState(this.st)); }
  restoreDC(n) {
    if (n < 0) { for (let i = 0; i < -n - 1 && this.stack.length > 1; i++) this.stack.pop(); }
    else if (n > 0) { while (this.stack.length > n) this.stack.pop(); }
    const s = this.stack.pop();
    if (s) this.st = s;
  }
  result(frame, mmW, mmH) {
    return { kind: this.kind, frame, mmW, mmH, items: this.items, clips: this.clips, strings: this.strings, unsupported: this.unsupported };
  }
}

function rectMinus(a, b) {
  const x0 = Math.max(a[0], b[0]), y0 = Math.max(a[1], b[1]), x1 = Math.min(a[2], b[2]), y1 = Math.min(a[3], b[3]);
  if (x1 <= x0 || y1 <= y0) return [a];
  const out = [];
  if (a[1] < y0) out.push([a[0], a[1], a[2], y0]);
  if (y1 < a[3]) out.push([a[0], y1, a[2], a[3]]);
  if (a[0] < x0) out.push([a[0], y0, x0, y1]);
  if (x1 < a[2]) out.push([x1, y0, a[2], y1]);
  return out;
}

// ---------------------------------------------------------------- EMF
function runEmf(b) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const i32 = (o) => dv.getInt32(o, true), u32 = (o) => dv.getUint32(o, true), u16 = (o) => dv.getUint16(o, true), i16 = (o) => dv.getInt16(o, true), f32 = (o) => dv.getFloat32(o, true);
  const hsize = u32(4);
  const frame = [i32(24), i32(28), i32(32), i32(36)]; // 0.01 mm
  const bounds = [i32(8), i32(12), i32(16), i32(20)];
  let devX = i32(72), devY = i32(76), mmX = i32(80), mmY = i32(84);
  let umX = 0, umY = 0;
  if (hsize >= 108) { umX = i32(100); umY = i32(104); }
  const pxPerMM = [umX > 0 ? devX / (umX / 1000) : devX / (mmX || 1), umY > 0 ? devY / (umY / 1000) : devY / (mmY || 1)];
  const P = new Player('emf');
  P.fixedScale = pxPerMM;
  P.pixelSnap = 1;
  const rd = (o) => [i32(o), i32(o + 4)];
  let q = 0, guard = 0;
  let ended = false;
  while (q + 8 <= b.length && guard++ < 2000000) {
    const t = u32(q), sz = u32(q + 4);
    if (sz < 8 || q + sz > b.length) break;
    const r = q;
    try {
      switch (t) {
        case 1: break; // header
        case 14: ended = true; break;
        case 2: case 3: case 4: case 5: case 6: case 85: case 86: case 87: case 88: case 89: {
          const small = t >= 85; const n = u32(r + 24); const pts = [];
          for (let i = 0; i < n; i++) pts.push(small ? [i16(r + 28 + 4 * i), i16(r + 30 + 4 * i)] : [i32(r + 28 + 8 * i), i32(r + 32 + 8 * i)]);
          const base = small ? t - 83 : t;
          if (base === 2) P.bezier(pts, false);
          else if (base === 5) P.bezier(pts, true);
          else if (base === 6) { for (const p of pts) P.lineTo(p[0], p[1]); }
          else P.drawPoly(pts, base === 3);
          break;
        }
        case 7: case 8: case 90: case 91: {
          const small = t >= 90; const np = u32(r + 24); const counts = []; for (let i = 0; i < np; i++) counts.push(u32(r + 32 + 4 * i));
          let o = r + 32 + 4 * np; const polys = [];
          for (const c of counts) { const pts = []; for (let i = 0; i < c; i++) { pts.push(small ? [i16(o), i16(o + 2)] : [i32(o), i32(o + 4)]); o += small ? 4 : 8; } polys.push(pts); }
          P.drawPolyPoly(polys, t === 8 || t === 91);
          break;
        }
        case 9: P.st.winExt = rd(r + 8); break;
        case 10: P.st.winOrg = rd(r + 8); break;
        case 11: P.st.vpExt = rd(r + 8); break;
        case 12: P.st.vpOrg = rd(r + 8); break;
        case 17: P.st.mapMode = u32(r + 8); break;
        case 18: P.st.bkMode = u32(r + 8); break;
        case 19: P.st.polyFill = u32(r + 8); break;
        case 22: P.st.textAlign = u32(r + 8); break;
        case 24: P.st.textColor = rgbOf(u32(r + 8)); break;
        case 25: P.st.bkColor = rgbOf(u32(r + 8)); break;
        case 26: { const c = P.st.clip; if (c && c.rects) { const d = P.tl(i32(r + 8), i32(r + 12)); P.st.clip = { rects: c.rects.map(x => [x[0] + d[0], x[1] + d[1], x[2] + d[0], x[3] + d[1]]), paths: c.paths }; } break; }
        case 27: P.moveTo(i32(r + 8), i32(r + 12)); break;
        case 29: P.clipExclude(P.rectDev(i32(r + 8), i32(r + 12), i32(r + 16), i32(r + 20))); break;
        case 30: P.clipIntersect(P.rectDev(i32(r + 8), i32(r + 12), i32(r + 16), i32(r + 20))); break;
        case 31: { const s = P.st; s.vpExt = [s.vpExt[0] * i32(r + 8) / (i32(r + 12) || 1), s.vpExt[1] * i32(r + 16) / (i32(r + 20) || 1)]; break; }
        case 32: { const s = P.st; s.winExt = [s.winExt[0] * i32(r + 8) / (i32(r + 12) || 1), s.winExt[1] * i32(r + 16) / (i32(r + 20) || 1)]; break; }
        case 33: P.saveDC(); break;
        case 34: P.restoreDC(i32(r + 8)); break;
        case 35: P.st.world = [f32(r + 8), f32(r + 12), f32(r + 16), f32(r + 20), f32(r + 24), f32(r + 28)]; break;
        case 36: {
          const x = [f32(r + 8), f32(r + 12), f32(r + 16), f32(r + 20), f32(r + 24), f32(r + 28)], mode = u32(r + 32), w = P.st.world;
          const mul = (a, c) => [a[0] * c[0] + a[1] * c[2], a[0] * c[1] + a[1] * c[3], a[2] * c[0] + a[3] * c[2], a[2] * c[1] + a[3] * c[3], a[4] * c[0] + a[5] * c[2] + c[4], a[4] * c[1] + a[5] * c[3] + c[5]];
          if (mode === 1) P.st.world = [1, 0, 0, 1, 0, 0]; else if (mode === 2) P.st.world = mul(x, w); else if (mode === 3) P.st.world = mul(w, x); else if (mode === 4) P.st.world = x;
          break;
        }
        case 37: { const ih = u32(r + 8); const o = ih & 0x80000000 ? STOCK[ih & 0x7fffffff] : P.objs[ih]; if (o) { if (o.t === 'pen') P.st.pen = o; else if (o.t === 'brush') P.st.brush = o; else if (o.t === 'font') P.st.font = o; } break; }
        case 38: P.objs[u32(r + 8)] = { t: 'pen', style: u32(r + 12) & 15, w: i32(r + 16), rgb: rgbOf(u32(r + 24)) }; break;
        case 39: { const style = u32(r + 12); P.objs[u32(r + 8)] = { t: 'brush', style: style === 1 ? 1 : 0, rgb: rgbOf(u32(r + 16)), hatch: style === 2 }; break; }
        case 40: delete P.objs[u32(r + 8)]; break;
        case 42: P.ellipse(i32(r + 8), i32(r + 12), i32(r + 16), i32(r + 20)); break;
        case 43: P.rectangle(i32(r + 8), i32(r + 12), i32(r + 16), i32(r + 20)); break;
        case 44: P.rectangle(i32(r + 8), i32(r + 12), i32(r + 16), i32(r + 20)); break; // round corners drawn square
        case 45: case 46: case 47: P.arc(i32(r + 8), i32(r + 12), i32(r + 16), i32(r + 20), i32(r + 24), i32(r + 28), i32(r + 32), i32(r + 36), t === 45 ? 'arc' : t === 46 ? 'chord' : 'pie'); break;
        case 49: P.objs[u32(r + 8)] = { t: 'palette' }; break;
        case 54: P.lineTo(i32(r + 8), i32(r + 12)); break;
        case 59: P.path = []; break;
        case 60: P.endedPath = P.path; P.path = null; break;
        case 61: if (P.path) P.path.push(3); break;
        case 62: case 63: case 64: {
          const d = P.endedPath || []; P.endedPath = null;
          if (t !== 64) P.fill(d, P.brushRgb(), P.st.polyFill === 1);
          if (t !== 62) P.stroke(d);
          break;
        }
        case 67: { const d = P.endedPath || []; P.endedPath = null; const mode = u32(r + 8); const c = P.st.clip; if (mode === 5 || !c) P.st.clip = { rects: null, paths: d.length ? [{ d, evenodd: P.st.polyFill === 1 }] : [] }; else if (mode === 1 && d.length) P.st.clip = { rects: c.rects, paths: c.paths.concat([{ d, evenodd: P.st.polyFill === 1 }]) }; break; }
        case 68: P.path = null; P.endedPath = null; break;
        case 70: break; // comments (EMF+ dual records are drawn from the EMF records)
        case 71: { const ih = u32(r + 28); const o = ih & 0x80000000 ? STOCK[ih & 0x7fffffff] : P.objs[ih]; const rects = regionRects(dv, r + 32, u32(r + 24)); if (o && o.t === 'brush' && o.style !== 1) for (const x of rects) P.fillRectDev(P.rectDev(...x), o.rgb); break; }
        case 74: { const rects = regionRects(dv, r + 28, u32(r + 24)); const c = P.brushRgb(); for (const x of rects) P.fillRectDev(P.rectDev(...x), c); break; }
        case 75: { const cb = u32(r + 8), mode = u32(r + 12); P.clipRegion(cb >= 32 ? regionRects(dv, r + 16, cb) : null, mode); break; }
        case 76: case 77: case 114: case 116: {
          const xd = i32(r + 24), yd = i32(r + 28), cx = i32(r + 32), cy = i32(r + 36), rop = t === 76 || t === 77 ? u32(r + 40) : 0x00CC0020;
          const xs = i32(r + 44), ys = i32(r + 48);
          const offBmi = u32(r + 84), cbBmi = u32(r + 88), offBits = u32(r + 92), cbBits = u32(r + 96);
          let img = null;
          if (cbBmi && cbBits) {
            const cxs = t === 76 ? cx : i32(r + 100), cys = t === 76 ? cy : i32(r + 104);
            img = decodeDibParts(b, r + offBmi, r + offBits, cbBits, u32(r + 80));
            if (img) img = cropImage(img, xs, ys, cxs, cys);
          }
          P.blt(rop, xd, yd, cx, cy, img);
          break;
        }
        case 80: { // SETDIBITSTODEVICE
          const xd = i32(r + 24), yd = i32(r + 28), xs = i32(r + 32), ys = i32(r + 36), cx = i32(r + 40), cy = i32(r + 44);
          let img = decodeDibParts(b, r + u32(r + 48), r + u32(r + 56), u32(r + 60), u32(r + 64));
          if (img) img = cropImage(img, xs, ys, cx, cy);
          P.image(img, xd, yd, cx, cy);
          break;
        }
        case 81: { // STRETCHDIBITS
          const xd = i32(r + 24), yd = i32(r + 28), xs = i32(r + 32), ys = i32(r + 36), cxs = i32(r + 40), cys = i32(r + 44);
          const rop = u32(r + 68), cx = i32(r + 72), cy = i32(r + 76);
          let img = u32(r + 52) ? decodeDibParts(b, r + u32(r + 48), r + u32(r + 56), u32(r + 60), u32(r + 64)) : null;
          if (img) img = cropImage(img, xs, ys, cxs, cys);
          P.blt(img ? 0x00CC0020 : rop, xd, yd, cx, cy, img);
          break;
        }
        case 82: {
          const ih = u32(r + 8);
          let face = '';
          for (let i = 0; i < 32; i++) { const c = u16(r + 40 + 2 * i); if (!c) break; face += String.fromCharCode(c); }
          P.objs[ih] = { t: 'font', h: i32(r + 12), w: i32(r + 16), esc: i32(r + 20), weight: i32(r + 28), italic: b[r + 32], underline: b[r + 33], strike: b[r + 34], charset: b[r + 35], face };
          break;
        }
        case 83: case 84: {
          const x = i32(r + 36), y = i32(r + 40), n = u32(r + 44), off = u32(r + 48), opts = u32(r + 52);
          const rect = [i32(r + 56), i32(r + 60), i32(r + 64), i32(r + 68)], offDx = u32(r + 72);
          if (!n || off + (t === 84 ? 2 : 1) * n > sz) break;
          if (opts & 0x0010) { P.skip('glyph index text'); break; } // ETO_GLYPH_INDEX: no characters to show
          let s = '';
          if (t === 84) { for (let i = 0; i < n; i++) s += String.fromCharCode(u16(r + off + 2 * i)); }
          else s = decodeAnsi(b.subarray(r + off, r + off + n), (P.st.font || {}).charset);
          let dx = null;
          if (offDx && offDx + 4 * n <= sz) {
            const pdy = opts & 0x2000; dx = [];
            for (let i = 0; i < n; i++) dx.push(i32(r + offDx + (pdy ? 8 : 4) * i));
          }
          P.text(s, x, y, dx, opts, (opts & 6) ? rect : null);
          break;
        }
        case 93: case 94: { // pattern brushes: use the average colour of the pattern
          const ih = u32(r + 8);
          const img = decodeDibParts(b, r + u32(r + 16), r + u32(r + 24), u32(r + 28), u32(r + 12));
          P.objs[ih] = { t: 'brush', style: 0, rgb: img ? averageRgb(img) : [128, 128, 128] };
          break;
        }
        case 95: {
          const ih = u32(r + 8), style = u32(r + 28), w = u32(r + 32), bs = u32(r + 36), col = u32(r + 40);
          P.objs[ih] = { t: 'pen', style: bs === 1 ? 5 : style & 15, w, rgb: rgbOf(col), geometric: !!(style & 0x10000), cap: style & 0x0F00, join: style & 0xF000 };
          break;
        }
        case 13: case 16: case 20: case 21: case 23: case 28: case 48: case 50: case 51: case 52: case 57: case 58: case 65: case 98: case 99: case 100: case 101: case 115: case 120:
          break; // state that does not change the picture here
        default: P.skip('EMF record ' + t);
      }
    } catch (e) { P.skip('bad EMF record ' + t); }
    if (ended) break;
    q += sz;
  }
  let fr = frame;
  if (!(fr[2] > fr[0] && fr[3] > fr[1])) fr = [bounds[0] / pxPerMM[0] * 100, bounds[1] / pxPerMM[1] * 100, (bounds[2] + 1) / pxPerMM[0] * 100, (bounds[3] + 1) / pxPerMM[1] * 100];
  // frame (0.01 mm) -> device units
  const dfr = [fr[0] / 100 * pxPerMM[0], fr[1] / 100 * pxPerMM[1], fr[2] / 100 * pxPerMM[0], fr[3] / 100 * pxPerMM[1]];
  return P.result(dfr, (fr[2] - fr[0]) / 100, (fr[3] - fr[1]) / 100);
}

function regionRects(dv, o, cb) {
  if (cb < 32 || o + 32 > dv.byteLength) return [];
  const n = dv.getUint32(o + 8, true), out = [];
  for (let i = 0; i < n && o + 32 + 16 * i + 16 <= dv.byteLength && 32 + 16 * i + 16 <= cb; i++) {
    const p = o + 32 + 16 * i;
    out.push([dv.getInt32(p, true), dv.getInt32(p + 4, true), dv.getInt32(p + 8, true), dv.getInt32(p + 12, true)]);
  }
  return out;
}

let decoders = null;
function decodeAnsi(bytes, charset) {
  if (!decoders) decoders = {};
  const enc = { 161: 'windows-1253', 162: 'windows-1254', 177: 'windows-1255', 178: 'windows-1256', 186: 'windows-1257', 204: 'windows-1251', 238: 'windows-1250', 222: 'windows-874', 128: 'shift_jis', 134: 'gbk', 136: 'big5', 129: 'euc-kr' }[charset] || 'windows-1252';
  try {
    if (!decoders[enc]) decoders[enc] = new TextDecoder(enc);
    return decoders[enc].decode(bytes);
  } catch (e) { return String.fromCharCode(...bytes); }
}

// ---------------------------------------------------------------- WMF
function runWmf(b, hint) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const i16 = (o) => dv.getInt16(o, true), u16 = (o) => dv.getUint16(o, true), u32 = (o) => dv.getUint32(o, true);
  let q = 0, placeable = null;
  if (u32(0) === 0x9AC6CDD7) { placeable = { l: i16(6), t: i16(8), r: i16(10), b: i16(12), inch: u16(14) || 1440 }; q = 22; }
  const nObj = u16(q + 10);
  q += u16(q + 2) * 2;
  const P = new Player('wmf');
  const objs = new Array(Math.max(nObj, 1)).fill(null);
  const add = (o) => { let i = objs.indexOf(null); if (i < 0) { i = objs.length; objs.push(null); } objs[i] = o; };
  // device units: 0.01 mm. The window (logical) maps onto the frame given by the OLE header or the placeable header.
  let cx = hint.cx > 0 ? hint.cx : 0, cy = hint.cy > 0 ? hint.cy : 0;
  if (placeable && !(cx > 0 && cy > 0)) { cx = Math.abs(placeable.r - placeable.l) / placeable.inch * 2540; cy = Math.abs(placeable.b - placeable.t) / placeable.inch * 2540; }
  const setMap = () => {
    const s = P.st;
    if (s.mapMode === 8 || s.mapMode === 7 || placeable) {
      const we = s.winExt, wo = s.winOrg;
      const ext = placeable && !(s.mapMode === 8 || s.mapMode === 7) ? [placeable.r - placeable.l, placeable.b - placeable.t] : we;
      const org = placeable && !(s.mapMode === 8 || s.mapMode === 7) ? [placeable.l, placeable.t] : wo;
      s.vpExt = [cx || Math.abs(ext[0]) || 1, cy || Math.abs(ext[1]) || 1];
      s.winExt = [ext[0] || 1, ext[1] || 1]; s.winOrg = [org[0], org[1]]; s.vpOrg = [0, 0];
      if (s.mapMode !== 7) s.mapMode = 8;
    }
  };
  P.fixedScale = [100, 100]; // fixed map modes: device unit = 0.01 mm
  let mapped = false;
  const ensureMap = () => { if (!mapped) { setMap(); mapped = true; } };
  let guard = 0;
  while (q + 6 <= b.length && guard++ < 2000000) {
    const rs = u32(q) * 2, fn = u16(q + 4);
    if (rs < 6 || q + rs > b.length) break;
    const r = q + 6; // parameters
    try {
      switch (fn) {
        case 0x0000: q = b.length; continue;
        case 0x0103: P.st.mapMode = u16(r); mapped = false; break;
        case 0x020B: P.st.winOrg = [i16(r + 2), i16(r)]; mapped = false; break;
        case 0x020C: P.st.winExt = [i16(r + 2), i16(r)]; mapped = false; break;
        case 0x020D: case 0x020E: break; // the container sets the viewport
        case 0x020F: P.st.winOrg = [P.st.winOrg[0] + i16(r + 2), P.st.winOrg[1] + i16(r)]; break;
        case 0x001E: ensureMap(); P.saveDC(); break;
        case 0x0127: P.restoreDC(i16(r)); break;
        case 0x0102: P.st.bkMode = u16(r); break;
        case 0x0106: P.st.polyFill = u16(r); break;
        case 0x012E: P.st.textAlign = u16(r); break;
        case 0x0209: P.st.textColor = rgbOf(u32(r)); break;
        case 0x0201: P.st.bkColor = rgbOf(u32(r)); break;
        case 0x02FA: add({ t: 'pen', style: u16(r) & 15, w: i16(r + 2), rgb: rgbOf(u32(r + 6)) }); break;
        case 0x02FC: { const style = u16(r); add({ t: 'brush', style: style === 1 ? 1 : 0, rgb: rgbOf(u32(r + 2)) }); break; }
        case 0x02FB: {
          let face = ''; for (let i = 0; i < 32 && r + 18 + i < q + rs; i++) { const c = b[r + 18 + i]; if (!c) break; face += String.fromCharCode(c); }
          add({ t: 'font', h: i16(r), w: i16(r + 2), esc: i16(r + 4), weight: i16(r + 8), italic: b[r + 10], underline: b[r + 11], strike: b[r + 12], charset: b[r + 13], face });
          break;
        }
        case 0x00F7: case 0x01F9: case 0x06FF: add({ t: 'other' }); break;
        case 0x0142: { const img = decodeDib(b.subarray(r + 4, q + rs), 0); add({ t: 'brush', style: 0, rgb: img ? averageRgb(img) : [128, 128, 128] }); break; }
        case 0x012D: { const o = objs[u16(r)]; if (o) { if (o.t === 'pen') P.st.pen = o; else if (o.t === 'brush') P.st.brush = o; else if (o.t === 'font') P.st.font = o; } break; }
        case 0x01F0: objs[u16(r)] = null; break;
        case 0x012C: P.st.clip = null; break; // region clips are not kept; reset
        case 0x0416: ensureMap(); P.clipIntersect(P.rectDev(i16(r + 6), i16(r + 4), i16(r + 2), i16(r))); break;
        case 0x0415: ensureMap(); P.clipExclude(P.rectDev(i16(r + 6), i16(r + 4), i16(r + 2), i16(r))); break;
        case 0x0214: ensureMap(); P.moveTo(i16(r + 2), i16(r)); break;
        case 0x0213: ensureMap(); P.lineTo(i16(r + 2), i16(r)); break;
        case 0x0324: case 0x0325: { ensureMap(); const n = i16(r); const pts = []; for (let i = 0; i < n; i++) pts.push([i16(r + 2 + 4 * i), i16(r + 4 + 4 * i)]); P.drawPoly(pts, fn === 0x0324); break; }
        case 0x0538: {
          ensureMap(); const np = u16(r); const counts = []; for (let i = 0; i < np; i++) counts.push(u16(r + 2 + 2 * i));
          let o = r + 2 + 2 * np; const polys = [];
          for (const c of counts) { const pts = []; for (let i = 0; i < c; i++) { pts.push([i16(o), i16(o + 2)]); o += 4; } polys.push(pts); }
          P.drawPolyPoly(polys, true); break;
        }
        case 0x041B: case 0x061C: ensureMap(); { const o = fn === 0x061C ? r + 4 : r; P.rectangle(i16(o + 6), i16(o + 4), i16(o + 2), i16(o)); } break;
        case 0x0418: ensureMap(); P.ellipse(i16(r + 6), i16(r + 4), i16(r + 2), i16(r)); break;
        case 0x0817: case 0x081A: case 0x0830: ensureMap(); P.arc(i16(r + 14), i16(r + 12), i16(r + 10), i16(r + 8), i16(r + 6), i16(r + 4), i16(r + 2), i16(r), fn === 0x0817 ? 'arc' : fn === 0x081A ? 'pie' : 'chord'); break;
        case 0x061D: ensureMap(); P.blt(u32(r), i16(r + 10), i16(r + 8), i16(r + 6), i16(r + 4), null); break;
        case 0x0940: { // DIBBITBLT
          ensureMap(); const rop = u32(r);
          if (rs / 2 === (fn >> 8) + 3) P.blt(rop, i16(r + 16), i16(r + 14), i16(r + 12), i16(r + 10), null);
          else { let img = decodeDib(b.subarray(r + 16, q + rs), 0); if (img) img = cropImage(img, i16(r + 6), i16(r + 4), i16(r + 10), i16(r + 8)); P.blt(rop, i16(r + 14), i16(r + 12), i16(r + 10), i16(r + 8), img); }
          break;
        }
        case 0x0B41: { // DIBSTRETCHBLT
          ensureMap(); const rop = u32(r);
          if (rs / 2 === (fn >> 8) + 3) P.blt(rop, i16(r + 20), i16(r + 18), i16(r + 16), i16(r + 14), null);
          else { let img = decodeDib(b.subarray(r + 20, q + rs), 0); if (img) img = cropImage(img, i16(r + 10), i16(r + 8), i16(r + 6), i16(r + 4)); P.blt(rop, i16(r + 18), i16(r + 16), i16(r + 14), i16(r + 12), img); }
          break;
        }
        case 0x0F43: { // STRETCHDIB
          ensureMap(); const rop = u32(r);
          let img = decodeDib(b.subarray(r + 22, q + rs), 0, u16(r + 4));
          if (img) img = cropImage(img, i16(r + 12), i16(r + 10), i16(r + 8), i16(r + 6));
          P.blt(img ? 0x00CC0020 : rop, i16(r + 20), i16(r + 18), i16(r + 16), i16(r + 14), img);
          break;
        }
        case 0x0A32: { // EXTTEXTOUT
          ensureMap(); const y = i16(r), x = i16(r + 2), n = i16(r + 4), opts = u16(r + 6);
          let o = r + 8, rect = null;
          if (opts & 6) { rect = [i16(o), i16(o + 2), i16(o + 4), i16(o + 6)]; o += 8; }
          if (n <= 0 || o + n > q + rs) break;
          const s = decodeAnsi(b.subarray(o, o + n), (P.st.font || {}).charset);
          o += n + (n & 1);
          let dx = null;
          if (o + 2 * n <= q + rs) { dx = []; for (let i = 0; i < n; i++) dx.push(i16(o + 2 * i)); }
          P.text(s, x, y, dx, opts, rect);
          break;
        }
        case 0x0521: { // TEXTOUT
          ensureMap(); const n = i16(r); const s = decodeAnsi(b.subarray(r + 2, r + 2 + n), (P.st.font || {}).charset);
          const o = r + 2 + n + (n & 1);
          P.text(s, i16(o + 2), i16(o), null, 0, null);
          break;
        }
        case 0x0626: break; // escapes (the EMF copy is read separately)
        case 0x0104: case 0x0105: case 0x0107: case 0x0108: case 0x0231: case 0x0234: case 0x0035: case 0x0037: case 0x0139: case 0x014C: case 0x020A:
          break;
        default: P.skip('WMF record 0x' + fn.toString(16));
      }
    } catch (e) { P.skip('bad WMF record 0x' + fn.toString(16)); }
    q += rs;
  }
  ensureMap();
  let fr;
  if (cx > 0 && cy > 0 && (P.st.mapMode === 8 || P.st.mapMode === 7 || placeable)) fr = [0, 0, cx, cy];
  else fr = itemsBox(P.items) || [0, 0, 1, 1];
  return P.result(fr, (fr[2] - fr[0]) / 100, (fr[3] - fr[1]) / 100);
}

function itemsBox(items) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const add = (x, y) => { if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; };
  for (const it of items) {
    if (it.d) for (let i = 0; i < it.d.length;) { const op = it.d[i]; const n = op === 0 || op === 1 ? 1 : op === 2 ? 3 : 0; for (let k = 0; k < n; k++) add(it.d[i + 1 + 2 * k], it.d[i + 2 + 2 * k]); i += 1 + 2 * n; }
    else if (it.k === 'image') { add(it.x0, it.y0); add(it.x1, it.y1); }
    else if (it.k === 'text') add(it.x, it.y);
  }
  return isFinite(x0) && x1 > x0 && y1 > y0 ? [x0, y0, x1, y1] : null;
}

// ---------------------------------------------------------------- bitmaps
function averageRgb(img) {
  let r = 0, g = 0, b = 0; const n = img.w * img.h || 1;
  for (let i = 0; i < img.rgba.length; i += 4) { r += img.rgba[i]; g += img.rgba[i + 1]; b += img.rgba[i + 2]; }
  return [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
}
function cropImage(img, x, y, w, h) {
  if (!img) return null;
  x = Math.max(0, x | 0); y = Math.max(0, y | 0);
  w = Math.min(img.w - x, Math.abs(w | 0) || img.w); h = Math.min(img.h - y, Math.abs(h | 0) || img.h);
  if (w <= 0 || h <= 0) return null;
  if (x === 0 && y === 0 && w === img.w && h === img.h) return img;
  const out = new Uint8Array(w * h * 4);
  for (let j = 0; j < h; j++) out.set(img.rgba.subarray(((y + j) * img.w + x) * 4, ((y + j) * img.w + x + w) * 4), j * w * 4);
  return { rgba: out, w, h };
}
// DIB split into header and bits (EMF records)
function decodeDibParts(b, offBmi, offBits, cbBits, usage) {
  const hs = new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(offBmi, true);
  return decodeDibAt(b, offBmi, offBits, cbBits, usage, hs);
}
// packed DIB (header, colour table, bits), or a BMP file when skip = 14
export function decodeDib(bytes, skip = 0, usage = 0) {
  if (!bytes || bytes.length < skip + 12) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const o = skip;
  const hs = dv.getUint32(o, true);
  let offBits;
  if (skip === 14) offBits = dv.getUint32(10, true);
  else {
    const core = hs === 12;
    const bc = core ? dv.getUint16(o + 10, true) : dv.getUint16(o + 14, true);
    const comp = core ? 0 : dv.getUint32(o + 16, true);
    let nCol = core ? 0 : dv.getUint32(o + 32, true);
    if (!nCol && bc <= 8) nCol = 1 << bc;
    const masks = !core && hs === 40 && comp === 3 ? 12 : 0;
    offBits = o + hs + masks + nCol * (core ? 3 : usage === 1 ? 2 : 4);
  }
  return decodeDibAt(bytes, o, offBits, bytes.length - offBits, usage, hs);
}
function decodeDibAt(b, o, offBits, cbBits, usage, hs) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (o + 12 > b.length) return null;
  const core = hs === 12;
  const w = core ? dv.getUint16(o + 4, true) : dv.getInt32(o + 4, true);
  let h = core ? dv.getUint16(o + 6, true) : dv.getInt32(o + 8, true);
  const bc = core ? dv.getUint16(o + 10, true) : dv.getUint16(o + 14, true);
  const comp = core ? 0 : dv.getUint32(o + 16, true);
  const topDown = h < 0; h = Math.abs(h);
  if (!(w > 0 && h > 0) || w * h > 25e6) return null;
  if (comp === 4 || comp === 5) return null; // embedded JPEG / PNG: not decoded here
  let nCol = core ? 0 : dv.getUint32(o + 32, true);
  if (!nCol && bc <= 8) nCol = 1 << bc;
  const pal = [];
  const pOff = o + hs + (!core && hs === 40 && comp === 3 ? 12 : 0);
  for (let i = 0; i < nCol; i++) {
    if (usage === 1) { const v = Math.round(255 * i / Math.max(1, nCol - 1)); pal.push([v, v, v]); continue; }
    const p = pOff + i * (core ? 3 : 4);
    if (p + 3 > b.length) { pal.push([0, 0, 0]); continue; }
    pal.push([b[p + 2], b[p + 1], b[p]]);
  }
  let masks = null;
  if (comp === 3 || comp === 6) {
    masks = [dv.getUint32(o + 40, true), dv.getUint32(o + 44, true), dv.getUint32(o + 48, true)]; // after a 40 byte header, or inside V4/V5 headers
  }
  const rgba = new Uint8Array(w * h * 4);
  const end = Math.min(b.length, offBits + cbBits);
  const put = (x, y, c) => { const yy = topDown ? y : h - 1 - y; const i = (yy * w + x) * 4; rgba[i] = c[0]; rgba[i + 1] = c[1]; rgba[i + 2] = c[2]; rgba[i + 3] = 255; };
  if (comp === 1 || comp === 2) { // RLE8 / RLE4 (rows from the bottom)
    let p = offBits, x = 0, y = 0;
    const set = (idx) => { if (x < w && y < h) put(x, y, pal[idx] || [0, 0, 0]); x++; };
    rgba.fill(255); // pixels the RLE data skips stay white
    while (p + 1 < end && y < h) {
      const n = b[p], v = b[p + 1]; p += 2;
      if (n) { for (let i = 0; i < n; i++) set(comp === 1 ? v : (i & 1 ? v & 15 : v >> 4)); continue; }
      if (v === 0) { x = 0; y++; } else if (v === 1) break;
      else if (v === 2) { x += b[p]; y += b[p + 1]; p += 2; }
      else {
        for (let i = 0; i < v; i++) set(comp === 1 ? b[p + i] : (i & 1 ? b[p + (i >> 1)] & 15 : b[p + (i >> 1)] >> 4));
        const used = comp === 1 ? v : (v + 1) >> 1; p += used + (used & 1);
      }
    }
    return { rgba, w, h };
  }
  const stride = Math.floor((w * bc + 31) / 32) * 4;
  const shift = (m) => { let s = 0; if (!m) return [0, 0]; while (!(m & 1)) { m >>>= 1; s++; } let bits = 0; while (m & 1) { m >>>= 1; bits++; } return [s, bits]; };
  const ms = masks ? masks.map(shift) : null;
  const scale = (v, bits) => bits >= 8 ? v >> (bits - 8) : Math.round(v * 255 / ((1 << bits) - 1));
  for (let y = 0; y < h; y++) {
    const row = offBits + y * stride;
    if (row >= end) break;
    for (let x = 0; x < w; x++) {
      let c;
      if (bc === 24) { const p = row + x * 3; c = [b[p + 2], b[p + 1], b[p]]; }
      else if (bc === 32) { const p = row + x * 4; if (ms) { const v = dv.getUint32(p, true); c = ms.map(([s, n], k) => scale((v & masks[k]) >>> s, n)); } else c = [b[p + 2], b[p + 1], b[p]]; }
      else if (bc === 16) { const v = dv.getUint16(row + x * 2, true); if (ms) c = ms.map(([s, n], k) => scale((v & masks[k]) >>> s, n)); else c = [scale((v >> 10) & 31, 5), scale((v >> 5) & 31, 5), scale(v & 31, 5)]; }
      else if (bc === 8) c = pal[b[row + x]] || [0, 0, 0];
      else if (bc === 4) { const v = b[row + (x >> 1)]; c = pal[x & 1 ? v & 15 : v >> 4] || [0, 0, 0]; }
      else if (bc === 1) { const v = b[row + (x >> 3)]; c = pal[(v >> (7 - (x & 7))) & 1] || [0, 0, 0]; }
      else return null;
      put(x, y, c);
    }
  }
  return { rgba, w, h };
}
