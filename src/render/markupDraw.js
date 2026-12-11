// Markups: review marks drawn on top of a sheet (revision clouds, arrows, callouts, notes, boxes, highlighter, pen,
// lines and rubber stamps). Every markup is described in sheet millimetres (x right, y up, origin at the lower left
// corner of the sheet, the same space the drawing device uses) and drawn through the device contract
// (path(ops, style), text(str, fontKey, m, rgb, alpha)), so the viewer canvas, the PNG and the PDF show exactly the
// same marks. Nothing here imports pdf-lib: the PDF comment (annotation) writer gets the pdf-lib classes passed in.
//
// A markup document: { v: 1, frame: { w, h, s } | null, items: [markup, ...] }
//   frame: size of the sheet (mm) and model scale (paper mm per drawing unit) when the markups were made. The Model
//   sheet is fitted to the chosen paper size, so its marks are moved and scaled with the drawing when the paper
//   changes (see mapDoc). Layout sheets never change size.
// A markup: { id, kind, color: [r,g,b], lw (mm), author, date (ISO text), text, ... } with, per kind:
//   rect, ellipse: a, b (opposite corners)        cloud: pts (closed outline, 3 or more points), arc (mm),
//                                                        tag (number in a triangle, optional), tagSize (mm)
//   polyline: pts (2 or more points, open)
//   arrow, line: a (start), b (end, arrow head)    callout: a (arrow tip), b (top left corner of the note), size
//   text: b (top left corner), size (letter size)  highlight, pen: pts (the stroke)
//   stamp: c (centre), stamp (key of STAMPS), size (letter size of the title), rot (degrees), code and label (own
//          wording, optional), company (a line above the title, optional)

export const MM_PT = 72 / 25.4;

// Action codes as on Dubai project submittal forms (A to D), plus For information and Checked. The wording can be
// changed per stamp (item.code, item.label), and "custom" starts from the reviewer's own wording.
export const STAMPS = {
  approved: { code: 'A', label: 'APPROVED', color: [22, 128, 61], pdfName: 'Approved' },
  asNoted: { code: 'B', label: 'APPROVED AS NOTED', color: [22, 128, 61], pdfName: 'ApprovedAsNoted' },
  revise: { code: 'C', label: 'REVISE AND RESUBMIT', color: [200, 30, 40], pdfName: 'ReviseAndResubmit' },
  rejected: { code: 'D', label: 'REJECTED', color: [200, 30, 40], pdfName: 'NotApproved' },
  info: { code: '', label: 'FOR INFORMATION', color: [27, 75, 190], pdfName: 'ForInformation' },
  checked: { code: '', label: 'CHECKED', color: [27, 75, 190], pdfName: 'Checked' },
  custom: { code: '', label: 'REVIEWED', color: [27, 75, 190], pdfName: 'Reviewed' },
};
export const COMPANY = 'Sixty Newton Technical Services';

export const KIND_NAMES = {
  cloud: 'Cloud', arrow: 'Arrow', callout: 'Callout', text: 'Note', rect: 'Box', ellipse: 'Circle',
  highlight: 'Highlight', pen: 'Pen', line: 'Line', polyline: 'Lines', stamp: 'Stamp',
};

// Base size of marks on a sheet: one thousandth of the sheet diagonal (A3: 0.51 mm, A1: 1.03 mm). Marks keep the
// same look on every paper size.
export function unitOf(w, h) { return Math.max(0.2, Math.hypot(w || 420, h || 297) / 1000); }
export const HIGHLIGHT_ALPHA = 0.38;
export const STAMP_ALPHA = 0.92;
const NOTE_FILL = [255, 255, 255];
const NOTE_FILL_ALPHA = 0.9;
const ASC = 0.905, DESC = 0.212, CAP = 0.716; // Arimo (Arial metrics), em fractions

// ---------- path helpers (ops: 0 move x y, 1 line x y, 2 cubic x1 y1 x2 y2 x y, 3 close) ----------
export function polyOps(pts, closed) {
  const o = [];
  pts.forEach((p, i) => o.push(i ? 1 : 0, p[0], p[1]));
  if (closed && pts.length > 2) o.push(3);
  return o;
}
export function rectOps(x0, y0, x1, y1) { return [0, x0, y0, 1, x1, y0, 1, x1, y1, 1, x0, y1, 3]; }
const KAPPA = 0.5522847498;
export function ellipseOps(cx, cy, rx, ry) {
  const kx = rx * KAPPA, ky = ry * KAPPA;
  return [0, cx + rx, cy,
    2, cx + rx, cy + ky, cx + kx, cy + ry, cx, cy + ry,
    2, cx - kx, cy + ry, cx - rx, cy + ky, cx - rx, cy,
    2, cx - rx, cy - ky, cx - kx, cy - ry, cx, cy - ry,
    2, cx + kx, cy - ry, cx + rx, cy - ky, cx + rx, cy, 3];
}
// rounded rectangle, corner radius r
export function roundRectOps(x0, y0, x1, y1, r) {
  r = Math.max(0, Math.min(r, (x1 - x0) / 2, (y1 - y0) / 2));
  const k = r * (1 - KAPPA);
  return [0, x0 + r, y0, 1, x1 - r, y0, 2, x1 - k, y0, x1, y0 + k, x1, y0 + r,
    1, x1, y1 - r, 2, x1, y1 - k, x1 - k, y1, x1 - r, y1,
    1, x0 + r, y1, 2, x0 + k, y1, x0, y1 - k, x0, y1 - r,
    1, x0, y0 + r, 2, x0, y0 + k, x0 + k, y0, x0 + r, y0, 3];
}
// apply the affine matrix m = [a, b, c, d, e, f] to ops
export function mapOps(ops, m) {
  const o = ops.slice();
  for (let i = 0; i < o.length;) {
    const op = o[i];
    const k = op === 0 || op === 1 ? 1 : op === 2 ? 3 : 0;
    for (let j = 0; j < k; j++) {
      const x = o[i + 1 + 2 * j], y = o[i + 2 + 2 * j];
      o[i + 1 + 2 * j] = m[0] * x + m[2] * y + m[4];
      o[i + 2 + 2 * j] = m[1] * x + m[3] * y + m[5];
    }
    i += 1 + 2 * k;
  }
  return o;
}
export function opsBox(ops) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < ops.length;) {
    const op = ops[i];
    const k = op === 0 || op === 1 ? 1 : op === 2 ? 3 : 0;
    for (let j = 0; j < k; j++) {
      const x = ops[i + 1 + 2 * j], y = ops[i + 2 + 2 * j];
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    i += 1 + 2 * k;
  }
  return x0 <= x1 ? [x0, y0, x1, y1] : null;
}

// Signed area of a closed outline (positive: counterclockwise with y up).
export function polygonArea(pts) {
  let a = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) a += (pts[j][0] - pts[i][0]) * (pts[j][1] + pts[i][1]);
  return a / 2;
}

// Revision cloud: the outline split into chords of about `arc` mm, each drawn as a circular arc of ARC_DEG degrees
// bulging outwards (arcs meet in points, like AutoCAD's REVCLOUD). Each arc is written as two cubic curves.
export const CLOUD_ARC_DEG = 140;
export function cloudOps(pts, arc) {
  if (!pts || pts.length < 2) return [];
  let P = pts.map(p => [p[0], p[1]]);
  // drop repeated points
  P = P.filter((p, i) => { const q = P[(i + P.length - 1) % P.length]; return i === 0 || Math.hypot(p[0] - q[0], p[1] - q[1]) > 1e-9; });
  if (P.length > 2 && Math.hypot(P[0][0] - P[P.length - 1][0], P[0][1] - P[P.length - 1][1]) < 1e-9) P.pop();
  if (P.length < 2) return [];
  if (P.length > 2 && polygonArea(P) < 0) P.reverse(); // counterclockwise: outside is on the right of each edge
  const th = CLOUD_ARC_DEG * Math.PI / 180, half = th / 2, phi = th / 2;
  const kk = 4 / 3 * Math.tan(phi / 4);
  const o = [0, P[0][0], P[0][1]];
  const n = P.length;
  const edges = n === 2 ? [[P[0], P[1]], [P[1], P[0]]] : P.map((p, i) => [p, P[(i + 1) % n]]);
  for (const [p, q] of edges) {
    const L = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (!(L > 0)) continue;
    const m = Math.max(1, Math.round(L / Math.max(arc, 1e-6)));
    const ux = (q[0] - p[0]) / L, uy = (q[1] - p[1]) / L;
    const nx = uy, ny = -ux; // outward normal (right side)
    const c = L / m, r = c / (2 * Math.sin(half)), dc = r * Math.cos(half);
    for (let k = 0; k < m; k++) {
      const ax = p[0] + ux * c * k, ay = p[1] + uy * c * k;
      const bx = p[0] + ux * c * (k + 1), by = p[1] + uy * c * (k + 1);
      const cx = (ax + bx) / 2 - nx * dc, cy = (ay + by) / 2 - ny * dc;
      let a0 = Math.atan2(ay - cy, ax - cx);
      for (let s = 0; s < 2; s++) {
        const a1 = a0 + phi;
        const x0 = cx + r * Math.cos(a0), y0 = cy + r * Math.sin(a0);
        const x3 = cx + r * Math.cos(a1), y3 = cy + r * Math.sin(a1);
        o.push(2, x0 - kk * r * Math.sin(a0), y0 + kk * r * Math.cos(a0), x3 + kk * r * Math.sin(a1), y3 - kk * r * Math.cos(a1),
          s === 1 ? bx : x3, s === 1 ? by : y3);
        a0 = a1;
      }
    }
  }
  o.push(3);
  return o;
}

// Arrow head (filled triangle) at `tip`, pointing away from `from`; returns { ops, base: point where the shaft ends }.
export function arrowHead(from, tip, lw, u) {
  const L0 = 4.5 * u + 3.5 * lw;
  const dx = tip[0] - from[0], dy = tip[1] - from[1], d = Math.hypot(dx, dy);
  if (!(d > 0)) return null;
  const L = Math.min(L0, d * 0.6);
  const ux = dx / d, uy = dy / d, w = L * 0.36;
  const bx = tip[0] - ux * L, by = tip[1] - uy * L;
  return { ops: [0, tip[0], tip[1], 1, bx - uy * w, by + ux * w, 1, bx + uy * w, by - ux * w, 3], base: [tip[0] - ux * L * 0.7, tip[1] - uy * L * 0.7] };
}

// Smooth pen stroke through the points (quadratic curves through the mid points, written as cubics).
export function smoothOps(pts) {
  if (!pts || !pts.length) return [];
  if (pts.length < 3) return polyOps(pts.length === 1 ? [pts[0], pts[0]] : pts, false);
  const o = [0, pts[0][0], pts[0][1]];
  let cur = pts[0];
  for (let i = 1; i < pts.length - 1; i++) {
    const q = pts[i], e = [(pts[i][0] + pts[i + 1][0]) / 2, (pts[i][1] + pts[i + 1][1]) / 2];
    o.push(2, cur[0] + 2 / 3 * (q[0] - cur[0]), cur[1] + 2 / 3 * (q[1] - cur[1]), e[0] + 2 / 3 * (q[0] - e[0]), e[1] + 2 / 3 * (q[1] - e[1]), e[0], e[1]);
    cur = e;
  }
  const last = pts[pts.length - 1];
  o.push(1, last[0], last[1]);
  return o;
}

// Ramer-Douglas-Peucker simplification of a stroke (tolerance in mm).
export function simplify(pts, tol) {
  if (pts.length < 3) return pts.slice();
  const keep = new Uint8Array(pts.length); keep[0] = 1; keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [s, e] = stack.pop();
    let best = -1, bi = -1;
    for (let i = s + 1; i < e; i++) { const d = segDist(pts[i], pts[s], pts[e]); if (d > best) { best = d; bi = i; } }
    if (best > tol && bi > 0) { keep[bi] = 1; stack.push([s, bi], [bi, e]); }
  }
  return pts.filter((_, i) => keep[i]);
}
export function segDist(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy;
  let t = L2 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}

// ---------- text ----------
// measure(str, key) -> width in em. Uses the drawing's font set (same widths as the canvas and the PDF).
export function measurer(fonts) {
  return (s, key) => {
    if (fonts && typeof fonts.width === 'function') {
      try {
        let w = 0;
        for (const r of runsOf(fonts, s, key)) w += fonts.width(r.s, r.key);
        return w;
      } catch (e) { /* estimate below */ }
    }
    return String(s).length * (key === 'sansBold' ? 0.6 : 0.55);
  };
}
function runsOf(fonts, s, key) {
  if (fonts && typeof fonts.runs === 'function') { try { return fonts.runs(s, key).map(r => ({ s: r.s, key: r.key || key })); } catch (e) { /* one run */ } }
  return [{ s, key }];
}
// Words wrapped to lines no wider than maxEm (em units); explicit line breaks are kept.
export function wrapText(text, maxEm, measure, key = 'sans') {
  const out = [];
  for (const para of String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n')) {
    const words = para.split(/ +/);
    let line = '';
    for (const w of words) {
      const t = line ? line + ' ' + w : w;
      if (line && measure(t, key) > maxEm) { out.push(line); line = w; } else line = t;
      // a single word longer than the line: break it
      while (measure(line, key) > maxEm && line.length > 1) {
        let k = line.length - 1;
        while (k > 1 && measure(line.slice(0, k), key) > maxEm) k--;
        out.push(line.slice(0, k)); line = line.slice(k);
      }
    }
    out.push(line);
  }
  while (out.length > 1 && out[out.length - 1] === '') out.pop();
  return out;
}
export const NOTE_WRAP_EM = 24;
// Note box (text note and callout): top left corner b, letter size H. Returns { box, lines, baselines }.
export function noteLayout(item, measure) {
  const H = item.size || 4;
  const pad = 0.45 * H, lineH = 1.3 * H;
  const lines = wrapText(item.text || '', NOTE_WRAP_EM, measure, 'sans');
  let wEm = 0;
  for (const l of lines) wEm = Math.max(wEm, measure(l, 'sans'));
  const w = Math.max(wEm * H, 2 * H) + 2 * pad;
  const h = 2 * pad + (lines.length - 1) * lineH + (ASC + DESC) * H;
  const [bx, by] = item.b;
  const baselines = lines.map((_, i) => by - pad - ASC * H - i * lineH);
  return { box: [bx, by - h, bx + w, by], lines, baselines, H, pad };
}

// Stamp layout in its own frame (centre at 0,0, not rotated): sizes and positions, plus the matrix to the sheet.
// [ code | company      ]
// [  A   | TITLE        ]
// [      | ------------ ]
// [      | name   date  ]
export function stampLayout(item, measure) {
  const st = STAMPS[item.stamp] || STAMPS.approved;
  const H = item.size || 6;
  const label = item.label != null && String(item.label).trim() ? String(item.label) : st.label;
  const code = String(item.code != null ? item.code : st.code || '').trim();
  const company = String(item.company || '').trim();
  const info = stampInfo(item);
  const hi = 0.4 * H, hc = 0.36 * H;
  const wl = measure(label, 'sansBold') * H, wi = info ? measure(info, 'sans') * hi : 0, wc = company ? measure(company, 'sans') * hc : 0;
  const padX = 0.95 * H, padTop = 0.62 * H, gapC = 0.4 * H, gap1 = 0.42 * H, gap2 = 0.34 * H, padBot = 0.5 * H;
  const cw = Math.max(wl, wi, wc, 3 * H) + 2 * padX;
  const h = padTop + (company ? CAP * hc + gapC : 0) + CAP * H + (info ? gap1 + gap2 + CAP * hi + padBot : padTop);
  // code letter: as tall as about half the stamp, in its own cell on the left
  const hk = code ? 0.5 * h / CAP : 0, wk = code ? measure(code, 'sansBold') * hk : 0;
  const cellW = code ? wk + 1.5 * H : 0;
  const w = cw + cellW;
  const x0 = -w / 2, y1 = h / 2;
  const inset = 0.2 * H;
  const cx = code ? (x0 + cellW + w / 2 - inset) / 2 : 0; // middle of the text column (between the code rule and the inner border)
  const yCompany = y1 - padTop - CAP * hc;
  const yLabel = (company ? yCompany - gapC : y1 - padTop) - CAP * H;
  const yRule = yLabel - gap1;
  const yInfo = yRule - gap2 - CAP * hi;
  const rot = (item.rot || 0) * Math.PI / 180, c = Math.cos(rot), s = Math.sin(rot);
  const M = [c, s, -s, c, item.c[0], item.c[1]];
  return { w, h, H, hi, hc, hk, label, code, company, info, wl, wi, wc, wk, x0, y1, cx, cellW, yCompany, yLabel, yRule, yInfo, yCode: -CAP * hk / 2, M, inset };
}
export function stampInfo(item) {
  const d = fmtDate(item.date);
  return [item.author || '', d].filter(Boolean).join('   ');
}
// "11 Dec 2026": the same in every country (no day and month mix ups).
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d)) return '';
  return d.getDate() + ' ' + MONTHS[d.getMonth()] + ' ' + d.getFullYear();
}

// ---------- building one markup: a display list ----------
// Returns { parts: [{ path: ops, style } | { text, key, m, rgb, alpha }], box: [x0, y0, x1, y1] } in sheet mm.
export function buildMarkup(item, env) {
  const measure = env.measure || measurer(null);
  const u = env.u || 1;
  const rgb = item.color || [220, 38, 38];
  const lw = item.lw > 0 ? item.lw : u;
  const parts = [];
  const stroke = (ops, extra) => parts.push({ path: ops, style: { stroke: rgb, lw, cap: 'round', join: 'round', fill: null, dash: null, alpha: 1, ...extra } });
  const k = item.kind;
  if (k === 'rect') stroke(rectOps(Math.min(item.a[0], item.b[0]), Math.min(item.a[1], item.b[1]), Math.max(item.a[0], item.b[0]), Math.max(item.a[1], item.b[1])), { join: 'miter' });
  else if (k === 'ellipse') {
    const cx = (item.a[0] + item.b[0]) / 2, cy = (item.a[1] + item.b[1]) / 2;
    stroke(ellipseOps(cx, cy, Math.abs(item.b[0] - item.a[0]) / 2, Math.abs(item.b[1] - item.a[1]) / 2));
  } else if (k === 'cloud') {
    stroke(cloudOps(item.pts, item.arc || 10 * u));
    if (item.tag) cloudTag(parts, env, item, rgb, lw, u);
  } else if (k === 'line') stroke(polyOps([item.a, item.b], false));
  else if (k === 'polyline') stroke(polyOps(item.pts, false));
  else if (k === 'arrow') {
    const h = arrowHead(item.a, item.b, lw, u);
    stroke(polyOps([item.a, h ? h.base : item.b], false), { cap: 'butt' });
    if (h) parts.push({ path: h.ops, style: { fill: rgb, stroke: rgb, lw: lw * 0.5, join: 'miter', cap: 'butt', alpha: 1 } });
  } else if (k === 'pen') stroke(smoothOps(item.pts));
  else if (k === 'highlight') stroke(smoothOps(item.pts), { cap: 'butt', alpha: HIGHLIGHT_ALPHA });
  else if (k === 'text' || k === 'callout') {
    const L = noteLayout(item, measure);
    const [x0, y0, x1, y1] = L.box;
    if (k === 'callout') {
      const t = item.a, q = nearestOnBox(t, L.box);
      if (Math.hypot(t[0] - q[0], t[1] - q[1]) > 1e-6) {
        const h = arrowHead(q, t, lw, u);
        stroke(polyOps([q, h ? h.base : t], false), { cap: 'butt' });
        if (h) parts.push({ path: h.ops, style: { fill: rgb, stroke: rgb, lw: lw * 0.5, join: 'miter', cap: 'butt', alpha: 1 } });
      }
    }
    parts.push({ path: rectOps(x0, y0, x1, y1), style: { fill: NOTE_FILL, stroke: null, alpha: NOTE_FILL_ALPHA } });
    stroke(rectOps(x0, y0, x1, y1), { lw: Math.max(lw * 0.6, 0.12), join: 'miter' });
    L.lines.forEach((line, i) => { if (line) textParts(parts, env, line, 'sans', [L.H, 0, 0, L.H, x0 + L.pad, L.baselines[i]], rgb, 1); });
  } else if (k === 'stamp') {
    const S = stampLayout(item, measure);
    const col = rgb, a = STAMP_ALPHA;
    const H = S.H, x0 = S.x0, x1 = -x0, y1 = S.y1, y0 = -y1, i = S.inset;
    const outer = roundRectOps(x0, y0, x1, y1, 0.3 * H);
    const inner = roundRectOps(x0 + i, y0 + i, x1 - i, y1 - i, 0.18 * H);
    const thin = { stroke: col, lw: 0.05 * H, cap: 'butt', join: 'round', alpha: a };
    parts.push({ path: mapOps(outer, S.M), style: { fill: [255, 255, 255], stroke: null, alpha: 0.55 } });
    parts.push({ path: mapOps(outer, S.M), style: { stroke: col, lw: 0.13 * H, join: 'round', cap: 'round', alpha: a } });
    parts.push({ path: mapOps(inner, S.M), style: thin });
    const tm = (sz, x, y) => mul(S.M, [sz, 0, 0, sz, x, y]);
    if (S.code) {
      const xr = x0 + S.cellW;
      parts.push({ path: mapOps([0, xr, y0 + i, 1, xr, y1 - i], S.M), style: thin });
      textParts(parts, env, S.code, 'sansBold', tm(S.hk, x0 + S.cellW / 2 - S.wk / 2, S.yCode), col, a);
    }
    if (S.company) textParts(parts, env, S.company, 'sans', tm(S.hc, S.cx - S.wc / 2, S.yCompany), col, a);
    textParts(parts, env, S.label, 'sansBold', tm(H, S.cx - S.wl / 2, S.yLabel), col, a);
    if (S.info) {
      const xa = x0 + (S.code ? S.cellW : i) + 0.3 * H, xb = x1 - i - 0.3 * H;
      parts.push({ path: mapOps([0, xa, S.yRule, 1, xb, S.yRule], S.M), style: thin });
      textParts(parts, env, S.info, 'sans', tm(S.hi, S.cx - S.wi / 2, S.yInfo), col, a);
    }
  }
  return { parts, box: partsBox(parts, env) };
}
// Revision number tag of a cloud: the number in a triangle just outside the cloud's top left corner.
export function cloudTagLayout(item, env) {
  const u = env.u || 1;
  const T = item.tagSize || 6 * u; // letter size of the number
  const arc = item.arc || 10 * u;
  let x0 = Infinity, y1 = -Infinity;
  for (const p of item.pts) { x0 = Math.min(x0, p[0]); y1 = Math.max(y1, p[1]); }
  const str = String(item.tag);
  const w = env.measure(str, 'sansBold') * T;
  // equilateral triangle (corner up) whose inner circle holds the number
  const R = Math.max(1.6 * T, 2.15 * Math.hypot(w / 2, CAP * T / 2));
  const sag = arc * 0.36; // the cloud's arcs reach about this far outside the outline
  const c = [x0 - sag - R * 0.5, y1 + sag + R * 0.45];
  const tri = [0, c[0], c[1] + R, 1, c[0] - R * 0.866, c[1] - R / 2, 1, c[0] + R * 0.866, c[1] - R / 2, 3];
  return { c, R, T, str, w, tri };
}
function cloudTag(parts, env, item, rgb, lw) {
  const L = cloudTagLayout(item, env);
  parts.push({ path: L.tri, style: { fill: [255, 255, 255], stroke: rgb, lw: Math.max(lw, 0.12), join: 'round', cap: 'round', alpha: 1 } });
  parts.push({ text: L.str, key: 'sansBold', m: [L.T, 0, 0, L.T, L.c[0] - L.w / 2, L.c[1] - CAP * L.T / 2], rgb, alpha: 1 });
}
function textParts(parts, env, str, key, m, rgb, alpha) {
  const runs = runsOf(env.fonts, str, key);
  if (runs.length <= 1) { parts.push({ text: str, key, m, rgb, alpha }); return; }
  let x = 0;
  for (const r of runs) {
    parts.push({ text: r.s, key: r.key, m: [m[0], m[1], m[2], m[3], m[4] + x * m[0], m[5] + x * m[1]], rgb, alpha });
    x += env.measure(r.s, r.key);
  }
}
function mul(A, B) { // A * B, both [a b c d e f]
  return [A[0] * B[0] + A[2] * B[1], A[1] * B[0] + A[3] * B[1], A[0] * B[2] + A[2] * B[3], A[1] * B[2] + A[3] * B[3],
    A[0] * B[4] + A[2] * B[5] + A[4], A[1] * B[4] + A[3] * B[5] + A[5]];
}
export function nearestOnBox(p, b) {
  const x = Math.max(b[0], Math.min(b[2], p[0])), y = Math.max(b[1], Math.min(b[3], p[1]));
  if (x !== p[0] || y !== p[1]) return [x, y];
  return [p[0], p[1]]; // inside the box
}
function partsBox(parts, env) {
  let b = null;
  const add = (q) => { if (!q) return; b = b ? [Math.min(b[0], q[0]), Math.min(b[1], q[1]), Math.max(b[2], q[2]), Math.max(b[3], q[3])] : q.slice(); };
  for (const p of parts) {
    if (p.path) { const q = opsBox(p.path); const h = p.style.stroke ? (p.style.lw || 0) / 2 : 0; if (q) add([q[0] - h, q[1] - h, q[2] + h, q[3] + h]); }
    else {
      const w = env.measure(p.text, p.key), m = p.m;
      const xs = [0, w], ys = [-DESC, ASC];
      for (const a of xs) for (const c of ys) { const x = m[4] + a * m[0] + c * m[2], y = m[5] + a * m[1] + c * m[3]; add([x, y, x, y]); }
    }
  }
  return b;
}

// ---------- drawing ----------
// Draws the markups of `mdoc` on a device that has begun its page. env: { fonts, frame: { w, h, s } (the sheet as
// drawn now), only: [ids] (optional) }.
export function drawMarkupDoc(dev, mdoc, env = {}) {
  const items = docItems(mdoc, env.frame);
  if (!items.length) return 0;
  const e = envFor(env, env.frame || mdoc.frame);
  if (dev.save) dev.save();
  for (const it of items) drawParts(dev, buildMarkup(it, e).parts);
  if (dev.restore) dev.restore();
  return items.length;
}
export function drawParts(dev, parts) {
  for (const p of parts) {
    if (p.path) dev.path(p.path, p.style);
    else if (p.text) dev.text(p.text, p.key, p.m, p.rgb, p.alpha);
  }
}
export function envFor(env, frame) {
  const fonts = env.fonts || null;
  return { fonts, measure: env.measure || measurer(fonts), u: frame ? unitOf(frame.w, frame.h) : 1 };
}
// The items of a markup document placed on the sheet as it is drawn now (Model sheet: moved and scaled with the
// drawing when the paper size differs from the one the markups were made on).
export function docItems(mdoc, frame) {
  if (!mdoc || !Array.isArray(mdoc.items)) return [];
  const items = mdoc.items.filter(it => it && it.kind && !it.hidden);
  return mapItems(items, mdoc.frame, frame);
}
export function mapItems(items, from, to) {
  if (!from || !to || !(from.s > 0) || !(to.s > 0)) return items;
  if (from.w === to.w && from.h === to.h && from.s === to.s) return items;
  const k = to.s / from.s;
  const f = (p) => [to.w / 2 + (p[0] - from.w / 2) * k, to.h / 2 + (p[1] - from.h / 2) * k];
  return items.map(it => scaleItem(it, f, k));
}
// item moved by the point map f and scaled by k (sizes and line widths)
export function scaleItem(it, f, k) {
  const o = { ...it };
  for (const key of ['a', 'b', 'c']) if (it[key]) o[key] = f(it[key]);
  if (it.pts) o.pts = it.pts.map(f);
  for (const key of ['lw', 'size', 'arc']) if (it[key] > 0) o[key] = it[key] * k;
  return o;
}

// ---------- PDF comments (annotations) ----------
// Adds each markup as a PDF annotation (Square, Circle, Polygon with a cloudy border, Line, FreeText, Ink, Stamp) with
// the author (/T), date (/M), kind (/Subj) and text (/Contents), so PDF apps list them as comments. The marks are
// already drawn on the page as plain vector content (always visible, text searchable); the annotations get an empty
// appearance so nothing is drawn twice. lib: { PDFName, PDFString, PDFHexString, PDFNumber } from pdf-lib.
export function addPdfAnnotations(page, mdoc, env, lib) {
  const items = docItems(mdoc, env.frame);
  if (!items.length) return 0;
  const doc = page.doc, ctx = doc.context;
  const e = envFor(env, env.frame || mdoc.frame);
  const { PDFName, PDFString, PDFHexString } = lib;
  const P = (v) => Math.round(v * MM_PT * 1000) / 1000;
  const pt = (p) => [P(p[0]), P(p[1])];
  let empty = emptyAp.get(doc);
  if (!empty) { empty = ctx.register(ctx.stream('', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 1, 1] })); emptyAp.set(doc, empty); }
  let n = 0;
  for (const it of items) {
    const built = buildMarkup(it, e);
    const b = built.box;
    if (!b) continue;
    const rect = [P(b[0]), P(b[1]), P(b[2]), P(b[3])];
    const rgb = (it.color || [220, 38, 38]).map(v => Math.round(v / 255 * 1000) / 1000);
    const when = pdfDate(it.date);
    const contents = commentText(it);
    const d = {
      Type: 'Annot', Rect: rect, F: 4, C: rgb, NM: PDFString.of(String(it.id || 'm' + n)),
      T: PDFHexString.fromText(it.author || 'Reviewer'), Contents: PDFHexString.fromText(contents),
      Subj: PDFHexString.fromText(KIND_NAMES[it.kind] || 'Markup'),
      AP: { N: empty },
    };
    if (when) { d.M = PDFString.of(when); d.CreationDate = PDFString.of(when); }
    const lw = P(it.lw > 0 ? it.lw : e.u);
    const k = it.kind;
    if (k === 'rect' || k === 'ellipse') { d.Subtype = k === 'rect' ? 'Square' : 'Circle'; d.BS = { W: lw, S: 'S' }; }
    else if (k === 'cloud') { d.Subtype = 'Polygon'; d.Vertices = it.pts.flatMap(pt); d.BS = { W: lw, S: 'S' }; d.BE = { S: 'C', I: 1 }; }
    else if (k === 'polyline') { d.Subtype = 'PolyLine'; d.Vertices = it.pts.flatMap(pt); d.BS = { W: lw, S: 'S' }; }
    else if (k === 'line' || k === 'arrow') {
      d.Subtype = 'Line'; d.L = [...pt(it.a), ...pt(it.b)]; d.BS = { W: lw, S: 'S' };
      if (k === 'arrow') { d.LE = [PDFName.of('None'), PDFName.of('ClosedArrow')]; d.IC = rgb; }
    } else if (k === 'pen' || k === 'highlight') {
      d.Subtype = 'Ink'; d.InkList = [it.pts.flatMap(pt)]; d.BS = { W: lw, S: 'S' };
      if (k === 'highlight') d.CA = HIGHLIGHT_ALPHA;
    } else if (k === 'text' || k === 'callout') {
      const L = noteLayout(it, e.measure);
      d.Subtype = 'FreeText';
      d.DA = PDFString.of(`/Helv ${Math.round(L.H * MM_PT * 100) / 100} Tf ${rgb.join(' ')} rg`);
      if (k === 'callout') { d.IT = PDFName.of('FreeTextCallout'); const q = nearestOnBox(it.a, L.box); d.CL = [...pt(it.a), ...pt(q)]; d.LE = PDFName.of('ClosedArrow'); }
      // RD: the note box inside Rect
      d.RD = [P(L.box[0] - b[0]), P(L.box[1] - b[1]), P(b[2] - L.box[2]), P(b[3] - L.box[3])].map(v => Math.max(0, v));
    } else if (k === 'stamp') {
      d.Subtype = 'Stamp'; d.Name = PDFName.of((STAMPS[it.stamp] || STAMPS.approved).pdfName);
    } else continue;
    // pdf-lib turns plain JS values into PDF objects (numbers, arrays, names for strings in dictionaries)
    const dict = ctx.obj(d);
    const ref = ctx.register(dict);
    page.node.addAnnot(ref);
    n++;
  }
  return n;
}
const emptyAp = new WeakMap();
// Text of a markup for lists and PDF comments.
export function commentText(it) {
  if (it.kind === 'stamp') return stampTitle(it) + (it.author ? ' by ' + it.author : '') + (it.date ? ' on ' + fmtDate(it.date) : '') + (it.text ? '. ' + it.text : '');
  if (it.kind === 'cloud' && it.tag) return 'Cloud ' + it.tag + (it.text ? ': ' + it.text : '');
  return it.text || KIND_NAMES[it.kind] || 'Markup';
}
// "B APPROVED AS NOTED": the stamp's code and title as printed.
export function stampTitle(it) {
  const st = STAMPS[it.stamp] || STAMPS.approved;
  const label = it.label != null && String(it.label).trim() ? String(it.label) : st.label;
  const code = String(it.code != null ? it.code : st.code || '').trim();
  return (code ? code + ' ' : '') + label;
}
// PDF date (D:YYYYMMDDHHmmSS+HH'mm') of an ISO date, in local time like PDF apps write it.
export function pdfDate(iso) {
  const d = new Date(iso);
  if (!iso || isNaN(d)) return null;
  const p = (v, n = 2) => String(Math.abs(v)).padStart(n, '0');
  const off = -d.getTimezoneOffset();
  return 'D:' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) +
    (off === 0 ? 'Z' : (off > 0 ? '+' : '-') + p(Math.floor(Math.abs(off) / 60)) + "'" + p(Math.abs(off) % 60) + "'");
}

// True when a markup document has something to draw.
export function hasMarkups(mdoc) { return !!(mdoc && Array.isArray(mdoc.items) && mdoc.items.some(it => it && it.kind && !it.hidden)); }
