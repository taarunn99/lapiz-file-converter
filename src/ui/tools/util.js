// Small helpers shared by the drawing tools: escaping, numbers and units in plain words.
export const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// 12345.678 -> "12,345.68" (digits after the point, trailing zeros removed unless keep)
export function fmtNum(v, digits = 2, keep = false) {
  if (v == null || !isFinite(v)) return '';
  const s = Number(v).toLocaleString('en-US', { minimumFractionDigits: keep ? digits : 0, maximumFractionDigits: digits });
  return s === '-0' ? '0' : s;
}

// Digits that keep about 6 significant figures for a value (lengths in mm need 1 or 2, in m 3 or 4).
export function smartDigits(v) {
  const a = Math.abs(v);
  if (!a) return 0;
  if (a >= 10000) return 1;
  if (a >= 100) return 2;
  if (a >= 1) return 3;
  return 4;
}

const NAMES = {
  mm: ['millimetres', 'mm'], cm: ['centimetres', 'cm'], m: ['metres', 'm'], km: ['kilometres', 'km'],
  in: ['inches', 'in'], ft: ['feet', 'ft'], yd: ['yards', 'yd'], mi: ['miles', 'mi'], um: ['micrometres', 'µm'],
  dm: ['decimetres', 'dm'], unitless: ['drawing units', 'units'],
};
const TO_M = { mm: 0.001, cm: 0.01, dm: 0.1, m: 1, km: 1000, in: 0.0254, ft: 0.3048, yd: 0.9144, mi: 1609.344, um: 1e-6 };

// Drawing units in plain words. units: doc.units ({ code, name, toMeters }) or null.
export function unitsInfo(units) {
  const name = units && units.name ? String(units.name) : 'unitless';
  const [long, short] = NAMES[name] || [name, name];
  const toMeters = units && units.toMeters != null ? units.toMeters : (TO_M[name] != null ? TO_M[name] : null);
  return { name, long, short, toMeters };
}

// A length in the drawing's units, and in metres when the units are known.
// space 'paper' lengths are paper millimetres.
export function fmtLength(v, units, space) {
  if (v == null || !isFinite(v)) return { main: '', metric: '' };
  if (space === 'paper') return { main: fmtNum(v, 2) + ' mm on paper', metric: '' };
  const u = unitsInfo(units);
  const main = fmtNum(v, smartDigits(v)) + ' ' + u.short;
  let metric = '';
  if (u.toMeters != null && u.name !== 'm') metric = fmtNum(v * u.toMeters, smartDigits(v * u.toMeters)) + ' m';
  return { main, metric };
}

export function fmtArea(v, units, space) {
  if (v == null || !isFinite(v)) return { main: '', metric: '' };
  if (space === 'paper') return { main: fmtNum(v, 2) + ' mm² on paper', metric: '' };
  const u = unitsInfo(units);
  const main = fmtNum(v, smartDigits(v)) + ' ' + u.short + '²';
  let metric = '';
  if (u.toMeters != null && u.name !== 'm') { const m2 = v * u.toMeters * u.toMeters; metric = fmtNum(m2, smartDigits(m2)) + ' m²'; }
  return { main, metric };
}

// Debounce to one call per animation frame.
export function perFrame(fn) {
  let raf = 0, args = null;
  return (...a) => { args = a; if (!raf) raf = requestAnimationFrame(() => { raf = 0; fn(...args); }); };
}

// Colour helpers: rgb array or 0xRRGGBB number -> css
export function cssColor(rgb) {
  if (rgb == null) return 'transparent';
  if (Array.isArray(rgb)) return `rgb(${rgb[0] | 0},${rgb[1] | 0},${rgb[2] | 0})`;
  if (typeof rgb === 'number') return '#' + (rgb & 0xffffff).toString(16).padStart(6, '0');
  return String(rgb);
}

// Download a file made in the browser.
export function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5 * 60 * 1000);
}

// Draw a highlight of polylines (sheet mm) on the overlay: a soft wide halo under a crisp line.
// polys: [[ [xmm,ymm], ... ], ...]; style: { color, halo, width }
export function strokeOutline(g, ctx, polys, style = {}) {
  if (!polys || !polys.length) return;
  const V = ctx.viewer;
  g.beginPath();
  for (const pl of polys) {
    if (!pl || !pl.length) continue;
    pl.forEach((p, i) => { const s = V.sheetToScreen(p[0], p[1]); if (i) g.lineTo(s.x, s.y); else g.moveTo(s.x, s.y); });
    if (pl.length === 1) { const s = V.sheetToScreen(pl[0][0], pl[0][1]); g.moveTo(s.x + 3, s.y); g.arc(s.x, s.y, 3, 0, Math.PI * 2); }
  }
  g.lineJoin = 'round'; g.lineCap = 'round';
  g.strokeStyle = style.halo || 'rgba(19, 67, 192, .22)';
  g.lineWidth = style.haloWidth || 8;
  g.stroke();
  g.strokeStyle = style.color || '#1343c0';
  g.lineWidth = style.width || 2;
  g.stroke();
}
