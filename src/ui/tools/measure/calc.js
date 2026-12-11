// Pure helpers for the measure tool: units, number display, curved sides, totals.
// No DOM here, so node tests can import this file. Every measured value comes from the engine
// (measureDistance, measurePolygon, areaAt, info); this file only converts, formats and adds up.

// Drawing units the user can choose when the drawing does not say (INSUNITS 0).
export const UNIT_CHOICES = [
  { name: 'mm', label: 'Millimetres', toMeters: 0.001 },
  { name: 'cm', label: 'Centimetres', toMeters: 0.01 },
  { name: 'm', label: 'Metres', toMeters: 1 },
  { name: 'in', label: 'Inches', toMeters: 0.0254 },
  { name: 'ft', label: 'Feet', toMeters: 0.3048 },
];
const UNIT_WORDS = { mm: 'millimetres', cm: 'centimetres', m: 'metres', km: 'kilometres', in: 'inches', ft: 'feet', yd: 'yards', mi: 'miles', dm: 'decimetres', um: 'microns', unitless: 'no units' };
export const unitWord = (name) => UNIT_WORDS[name] || name || 'drawing units';

// The units a measurement is in.
// space 'paper' is always paper millimetres. Model space uses the drawing's units, or the user's answer
// (stored per file) when the drawing does not say. Returns { name, toMeters|null, known, source }.
export function unitsFor(space, docUnits, chosen) {
  if (space === 'paper' || space === 'sheet') return { name: 'mm', toMeters: 0.001, known: true, source: 'paper' };
  const u = docUnits || {};
  if (u.toMeters && u.code !== 0) return { name: u.name || 'units', toMeters: u.toMeters, known: true, source: 'drawing' };
  if (chosen && chosen.toMeters) return { name: chosen.name, toMeters: chosen.toMeters, known: true, source: 'you' };
  return { name: u.name || 'unitless', toMeters: null, known: false, source: 'none' };
}

// True when the drawing does not say its units and the user has not answered yet.
export function needsUnitQuestion(docUnits, chosen) {
  const u = docUnits || {};
  if (u.toMeters && u.code !== 0) return false;
  return !(chosen && chosen.toMeters);
}

// AutoCAD shows lengths with LUPREC decimals (0 to 8, default 4).
export function luprecOf(doc) {
  const H = (doc && doc.drawing && doc.drawing.header) || (doc && doc.header) || {};
  const u = doc && doc.units;
  let p = u && Number.isFinite(u.luprec) ? u.luprec : H.LUPREC;
  p = Number(p);
  if (!Number.isFinite(p)) return 4;
  return Math.max(0, Math.min(8, Math.round(p)));
}

// Decimals for converted values: as fine as the drawing's own precision, within reason.
// mm: LUPREC shifted by the size of one drawing unit in mm, 0 to 3. m: mm decimals + 3, 2 to 4. m2: 2.
export function convertedDecimals(luprec, toMeters) {
  const mmPerUnit = (toMeters || 0.001) * 1000;
  const shift = Math.round(Math.log10(mmPerUnit));
  const mm = Math.max(0, Math.min(3, luprec - shift));
  const m = Math.max(2, Math.min(4, mm + 3));
  return { mm, m, m2: 2 };
}

// Plain number with a thousands separator, no locale surprises (always 1,234.56).
export function fmt(v, dec) {
  if (v == null || !Number.isFinite(v)) return '';
  const neg = v < 0 || Object.is(v, -0);
  let s = Math.abs(v).toFixed(dec);
  if (Number(s) === 0) return s; // never "-0.00"
  let [i, f] = s.split('.');
  i = i.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (neg ? '-' : '') + i + (f ? '.' + f : '');
}

// Angles as AutoCAD shows them by default (decimal degrees), AUPREC decimals.
export function auprecOf(doc) {
  const H = (doc && doc.drawing && doc.drawing.header) || {};
  const p = Number(H.AUPREC);
  return Number.isFinite(p) ? Math.max(0, Math.min(8, Math.round(p))) : 0;
}
export function fmtAngle(deg, dec = 2) {
  if (!Number.isFinite(deg)) return '';
  let a = deg % 360; if (a < 0) a += 360;
  // round first, then wrap: 359.999 shown at 2 decimals is 0.00, not 360.00
  const k = Math.pow(10, dec); a = Math.round(a * k) / k; if (a >= 360) a -= 360;
  return fmt(a, dec) + '°';
}

// A length in drawing units, shown three ways. Returns { drawing, mm, m, valueM } (valueM null when units unknown).
// Gulf BOQs follow POMI (nearest 10 mm): metres and m2 to 2 decimals for the big number; the drawing's own value
// (LUPREC decimals, as AutoCAD shows it) underneath; exports keep full precision.
export function lengthParts(value, units, luprec) {
  const out = { drawing: fmt(value, luprec) + ' ' + (units.name === 'unitless' ? 'units' : units.name), mm: null, m: null, valueM: null };
  if (units.toMeters) {
    const d = convertedDecimals(luprec, units.toMeters);
    const m = value * units.toMeters;
    out.valueM = m;
    out.mm = fmt(m * 1000, d.mm) + ' mm';
    out.m = fmt(m, 2) + ' m';
  }
  return out;
}
export function areaParts(value, units, luprec) {
  const out = { drawing: fmt(value, luprec) + ' ' + (units.name === 'unitless' ? 'sq units' : units.name + '²'), m2: null, valueM2: null };
  if (units.toMeters) {
    const a = value * units.toMeters * units.toMeters;
    out.valueM2 = a;
    out.m2 = fmt(a, 2) + ' m²';
  }
  return out;
}

// ---------- curved sides ----------
// Bulge of the arc that starts at a, passes through b and ends at c (AutoCAD polyline bulge: tan(sweep/4),
// positive when the arc turns anticlockwise). Points are {x, y}. Returns 0 when the three points are in a line.
export function bulgeFrom3(a, b, c) {
  const cen = circleCenter(a, b, c);
  if (!cen) return 0;
  const tau = Math.PI * 2;
  const ang = (p) => Math.atan2(p.y - cen.y, p.x - cen.x);
  const a1 = ang(a), a2 = ang(b), a3 = ang(c);
  const ccw = (from, to) => { let d = (to - from) % tau; if (d < 0) d += tau; return d; };
  // anticlockwise from a to c passes b?
  const sweepCCW = ccw(a1, a3);
  const sweep = ccw(a1, a2) <= sweepCCW ? sweepCCW : -(tau - sweepCCW);
  return Math.tan(sweep / 4);
}
export function circleCenter(a, b, c) {
  const d = 2 * (a.x * (b.y - c.y) + b.x * (c.y - a.y) + c.x * (a.y - b.y));
  const scale = Math.max(Math.hypot(b.x - a.x, b.y - a.y), Math.hypot(c.x - b.x, c.y - b.y), 1e-12);
  if (Math.abs(d) < 1e-12 * scale * scale) return null;
  const a2 = a.x * a.x + a.y * a.y, b2 = b.x * b.x + b.y * b.y, c2 = c.x * c.x + c.y * c.y;
  return {
    x: (a2 * (b.y - c.y) + b2 * (c.y - a.y) + c2 * (a.y - b.y)) / d,
    y: (a2 * (c.x - b.x) + b2 * (a.x - c.x) + c2 * (b.x - a.x)) / d,
  };
}
// Signed area between the chord p->q and its arc (bulge b), and the arc length. Exact formulas.
export function bulgeSegment(p, q, b) {
  const c = Math.hypot(q.x - p.x, q.y - p.y);
  if (!b || !c) return { area: 0, length: c };
  const th = 4 * Math.atan(b);                 // signed sweep
  const r = c / (2 * Math.sin(Math.abs(th) / 2));
  const seg = 0.5 * r * r * (Math.abs(th) - Math.sin(Math.abs(th)));
  return { area: Math.sign(b) * seg, length: r * Math.abs(th) };
}
// Area (absolute) and perimeter of a closed outline with optional bulges, plain shoelace plus arc terms.
// Used only to check the engine (tests) and when the engine ignores bulges; the UI says which one it used.
export function polygonWithBulges(pts) {
  const n = pts.length;
  let a = 0, per = 0;
  for (let i = 0; i < n; i++) {
    const p = pts[i], q = pts[(i + 1) % n];
    a += p.x * q.y - q.x * p.y;
    const s = bulgeSegment(p, q, p.bulge || 0);
    a += 2 * s.area;
    per += s.length;
  }
  return { area: Math.abs(a) / 2, perimeter: per, signedArea: a / 2 };
}
// Points along an arc through three sheet points (for drawing only, never for values).
export function arcPolyline(a, b, c, steps = 48) {
  const cen = circleCenter(a, b, c);
  if (!cen) return [a, c];
  const bul = bulgeFrom3(a, b, c), sweep = 4 * Math.atan(bul);
  const r = Math.hypot(a.x - cen.x, a.y - cen.y), a1 = Math.atan2(a.y - cen.y, a.x - cen.x);
  const out = [];
  for (let i = 0; i <= steps; i++) { const t = a1 + sweep * i / steps; out.push({ x: cen.x + r * Math.cos(t), y: cen.y + r * Math.sin(t) }); }
  return out;
}
// Sheet-space arc from a bulge between two sheet points. The sheet y axis may be flipped relative to world,
// so the caller passes the sheet-space bulge (sign already matched).
export function arcFromBulge(p, q, b, steps = 48) {
  if (!b) return [p, q];
  const th = 4 * Math.atan(b);
  const c = Math.hypot(q.x - p.x, q.y - p.y);
  const r = c / (2 * Math.sin(Math.abs(th) / 2));
  const mx = (p.x + q.x) / 2, my = (p.y + q.y) / 2;
  const h = r * Math.cos(Math.abs(th) / 2); // centre distance from chord middle
  const ux = (q.x - p.x) / c, uy = (q.y - p.y) / c;
  // centre lies to the left of p->q for an anticlockwise (positive) arc smaller than a half circle
  const side = (b > 0 ? 1 : -1) * (Math.abs(th) < Math.PI ? 1 : -1);
  const cx = mx - uy * h * side, cy = my + ux * h * side;
  const a1 = Math.atan2(p.y - cy, p.x - cx);
  const out = [];
  for (let i = 0; i <= steps; i++) { const t = a1 + th * i / steps; out.push({ x: cx + r * Math.cos(t), y: cy + r * Math.sin(t) }); }
  return out;
}

// ---------- takeoff ----------
export const DEFAULT_CATEGORIES = [
  { name: 'Roof membrane', color: '#1d4ed8' },
  { name: 'Wet areas', color: '#0e8a8a' },
  { name: 'Basement walls', color: '#8a5a2b' },
  { name: 'Upstands', color: '#d9480f' },
  { name: 'Joints', color: '#b0287a' },
  { name: 'Drains', color: '#2f8a3a' },
  { name: 'Other', color: '#5b5f97' },
];
export const EXTRA_COLORS = ['#c2410c', '#0369a1', '#7c3aed', '#a16207', '#be123c', '#15803d', '#475569'];

export const withWaste = (qty, wastePct) => qty * (1 + (Number(wastePct) || 0) / 100);

// Totals per category and unit, in the order the categories are listed. Deductions are already negative rows.
export function totals(rows, categories) {
  const order = (categories || []).map(c => c.name);
  const map = new Map();
  for (const r of rows) {
    if (!Number.isFinite(r.qty)) continue;
    const key = r.category + '\u0000' + r.unit;
    let t = map.get(key);
    if (!t) { t = { category: r.category, unit: r.unit, qty: 0, withWaste: 0, rows: 0, approx: 0 }; map.set(key, t); }
    t.qty += r.qty;
    t.withWaste += withWaste(r.qty, r.wastePct);
    t.rows++;
    if (!r.exact) t.approx++;
  }
  const unitOrder = { m2: 0, m: 1, nos: 2 };
  return [...map.values()].sort((a, b) => {
    const ia = order.indexOf(a.category), ib = order.indexOf(b.category);
    if (ia !== ib) return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
    return (unitOrder[a.unit] ?? 9) - (unitOrder[b.unit] ?? 9);
  });
}

export const UNIT_LABEL = { m: 'm', m2: 'm²', nos: 'nos', deg: '°' };
export function qtyDecimals(unit) { return unit === 'nos' ? 0 : unit === 'm' || unit === 'm2' ? 2 : 2; }

// Names for snap kinds, in plain words.
export const SNAP_NAMES = {
  endpoint: 'End of a line', midpoint: 'Middle of a line', center: 'Centre', quadrant: 'Quarter point of a circle', node: 'Point',
  insertion: 'Symbol insert point', intersection: 'Where lines cross', perpendicular: 'Square to the line', nearest: 'On the line',
};
export const HEIGHT_PRESETS_MM = [150, 200, 300, 600, 1800];

// True when a closed outline crosses itself (AutoCAD gives no area for such outlines). pts: [[x, y], ...]
export function selfIntersects(pts) {
  const n = pts.length;
  if (n < 4) return false;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const scale = pts.reduce((m, p) => Math.max(m, Math.abs(p[0]), Math.abs(p[1])), 1);
  const eps = 1e-12 * scale * scale;
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    for (let j = i + 2; j < n; j++) {
      if ((j + 1) % n === i) continue; // neighbours share a corner
      const c = pts[j], d = pts[(j + 1) % n];
      const d1 = cross(c, d, a), d2 = cross(c, d, b), d3 = cross(a, b, c), d4 = cross(a, b, d);
      if (((d1 > eps && d2 < -eps) || (d1 < -eps && d2 > eps)) && ((d3 > eps && d4 < -eps) || (d3 < -eps && d4 > eps))) return true;
    }
  }
  return false;
}

// Height typed by the user: "300 mm", "0.3", "0.3 m", "30cm" -> metres. A plain number is in defaultUnit.
// Returns null when it is not a positive number.
export function parseHeightM(text, defaultUnit = 'm') {
  const s = String(text || '').trim().toLowerCase().replace(/,/g, '.');
  const m = s.match(/^(-?\d*\.?\d+)\s*(mm|cm|m)?$/);
  if (!m) return null;
  const v = parseFloat(m[1]);
  if (!Number.isFinite(v) || v <= 0) return null;
  const u = m[2] || defaultUnit;
  return u === 'mm' ? v / 1000 : u === 'cm' ? v / 100 : v;
}

// Join outline pieces (one polyline per line or arc, in any order and direction) into chains, so a closed
// outline can be filled on the overlay. For drawing only.
export function chainPolys(polys) {
  const pieces = polys.filter(p => p && p.length >= 2).map(p => p.slice());
  if (pieces.length < 2) return pieces;
  let size = 0;
  for (const p of pieces) for (const q of p) size = Math.max(size, Math.abs(q[0]), Math.abs(q[1]));
  const tol = Math.max(1e-9, size * 1e-7);
  const same = (a, b) => Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol;
  const used = new Array(pieces.length).fill(false);
  const out = [];
  for (let i = 0; i < pieces.length; i++) {
    if (used[i]) continue;
    used[i] = true;
    let chain = pieces[i];
    let grew = true;
    while (grew) {
      grew = false;
      const end = chain[chain.length - 1], start = chain[0];
      if (chain.length > 2 && same(start, end)) break;
      for (let j = 0; j < pieces.length; j++) {
        if (used[j]) continue;
        const p = pieces[j];
        if (same(end, p[0])) chain = chain.concat(p.slice(1));
        else if (same(end, p[p.length - 1])) chain = chain.concat(p.slice(0, -1).reverse());
        else if (same(start, p[p.length - 1])) chain = p.slice(0, -1).concat(chain);
        else if (same(start, p[0])) chain = p.slice(1).reverse().concat(chain);
        else continue;
        used[j] = true; grew = true; break;
      }
    }
    out.push(chain);
  }
  return out;
}

// ---------- closed rings (sheet mm) ----------
// True when a polyline ends where it starts.
export function isRing(pl) {
  if (!pl || pl.length < 3) return false;
  const a = pl[0], b = pl[pl.length - 1];
  let size = 0;
  for (const q of pl) size = Math.max(size, Math.abs(q[0]), Math.abs(q[1]));
  const tol = Math.max(1e-9, size * 1e-7);
  return Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol;
}
function inRing(R, x, y) {
  let ins = false;
  for (let i = 0, j = R.length - 1; i < R.length; j = i++) {
    const a = R[i], b = R[j];
    if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) ins = !ins;
  }
  return ins;
}
function distToRing(R, x, y) {
  let d = Infinity;
  for (let i = 0, j = R.length - 1; i < R.length; j = i++) {
    const a = R[j], b = R[i], dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
    const t = l2 ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / l2)) : 0;
    d = Math.min(d, Math.hypot(a[0] + dx * t - x, a[1] + dy * t - y));
  }
  return d;
}
// Where an outline lies against an area made of closed rings (even-odd: a hole counts as outside), tested at its
// corners and the middles of its sides. 'inside': every tested point inside or within tol of an edge; 'outside': no
// tested point inside; 'partly': some in, some out.
export function ringsContain(rings, outline, tol = 0) {
  const pts = [];
  const n = outline.length;
  for (let i = 0; i < n; i++) {
    const a = outline[i], b = outline[(i + 1) % n];
    pts.push(a);
    if (n > 1) pts.push([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
  }
  let inn = 0, out = 0, edge = 0;
  for (const p of pts) {
    let ins = false, d = Infinity;
    for (const R of rings) { if (inRing(R, p[0], p[1])) ins = !ins; d = Math.min(d, distToRing(R, p[0], p[1])); }
    if (d <= tol) edge++; else if (ins) inn++; else out++;
  }
  if (!out) return 'inside';
  return inn ? 'partly' : 'outside';
}
