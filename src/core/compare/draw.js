// Drawing a comparison (index.js) on a device: the screen (canvas) or a PDF page. Every object is drawn by the normal
// renderer (src/render/render.js) from its compiled primitives, through the same views, in one colour per group:
// grey (the same in both), green (only in Rev A, the older drawing), red (only in Rev B, the newer drawing).
// Change areas get a revision cloud and their number. The PDF has the legend in a band under the sheet and a list of
// the changes on the pages after it.
import { renderSheetSliced } from '../../render/render.js';
import { CanvasDevice } from '../../render/canvasDevice.js';
import { cloudRect, cloudOps } from './areas.js';
import { COLORS, slicer, runSliced } from './index.js';

// A device that draws everything in one colour (st.rgb): fills light (st.fillAlpha), lines at least st.minLw mm wide,
// pictures as their frame. It leaves page start and end to the caller.
function tinted(dev, st) {
  const w = {
    begin() {}, end() {},
    save: () => dev.save(), restore: () => dev.restore(), clip: (ops, eo) => dev.clip(ops, eo),
    path(ops, s) {
      const q = { ...s };
      // hatch pattern lines: thin, in a lighter shade of the colour (solid ink, quicker to draw than see-through ink)
      if (s.hatch) { q.stroke = st.light; }
      else if (s.stroke) { q.stroke = st.rgb; q.lw = Math.max(s.lw || 0, st.minLw); }
      if (s.fill) { q.fill = st.rgb; q.alpha = Math.min(s.alpha == null ? 1 : s.alpha, st.fillAlpha); }
      dev.path(ops, q);
    },
    text(str, key, m, rgb, alpha, actual) { dev.text(str, key, m, st.rgb, alpha, actual); },
    image(img, m) {
      dev.path([0, m[4], m[5], 1, m[4] + m[0], m[5] + m[1], 1, m[4] + m[0] + m[2], m[5] + m[1] + m[3], 1, m[4] + m[2], m[5] + m[3], 3],
        { stroke: st.rgb, lw: st.minLw, fill: null, dash: null, cap: 'butt', join: 'miter', alpha: 1 });
    },
    gradientFill(ops, evenodd, g, alpha) { dev.path(ops, { stroke: null, fill: st.rgb, lw: 0, dash: null, evenodd, alpha: Math.min(alpha == null ? 1 : alpha, st.fillAlpha) }); },
  };
  if (dev.isOutside) w.isOutside = (ops, m) => dev.isOutside(ops, m);
  if (dev.isClipEmpty) w.isClipEmpty = () => dev.isClipEmpty();
  return w;
}
const rectOps = (r) => [0, r[0], r[1], 1, r[2], r[1], 1, r[2], r[3], 1, r[0], r[3], 3];
function shiftOps(ops, dy) {
  if (!dy) return ops;
  const o = ops.slice();
  for (let i = 0; i < o.length;) { const n = o[i] === 0 || o[i] === 1 ? 1 : o[i] === 2 ? 3 : 0; for (let j = 0; j < n; j++) o[i + 2 + 2 * j] += dy; i += 1 + 2 * n; }
  return o;
}

// One line of text in the interface font (other scripts in their fallback fonts). Returns its width (mm).
function textLine(dev, fonts, str, x, y, cap, rgb, bold = false) {
  const base = bold ? 'sansBold' : 'sans';
  const sc = cap / ((fonts.metrics(base) || {}).cap || 0.7);
  let cx = x;
  for (const r of fonts.runs(str, base)) {
    if (dev) dev.text(r.s, r.key, [sc, 0, 0, sc, cx, y], rgb, 1);
    cx += fonts.width(r.s, r.key) * sc;
  }
  return cx - x;
}
// text cut to fit a width, with "..." at the end
function fitText(fonts, str, cap, maxW, bold) {
  if (textLine(null, fonts, str, 0, 0, cap, null, bold) <= maxW) return str;
  let lo = 0, hi = str.length;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (textLine(null, fonts, str.slice(0, m) + '...', 0, 0, cap, null, bold) <= maxW) lo = m; else hi = m - 1; }
  return str.slice(0, lo) + '...';
}

// Draws the comparison. o: { screen (on screen: line widths in pixels), pxPerMM (screen), screenLw (Model sheet on
// screen, see engine.js screenLwOf), current (number of the area to show strongest, 1 based), dy (mm the sheet is
// moved up on the page, for the legend band), fonts, legend: { lines } (PDF) }. Generator for time slices; returns
// what dev.end() returns.
export function* drawCompareG(res, dev, o = {}, slice = null) {
  const W = res.frame.w, H = res.frame.h, dy = o.dy || 0;
  const k = o.pxPerMM || 1, screen = !!o.screen;
  dev.begin(W, H + dy);
  const st = { rgb: null, light: null, minLw: 0, fillAlpha: 1 };
  const td = tinted(dev, st);
  const shift = (vt) => (dy ? { ...vt, t: [vt.t[0], vt.t[1] + dy] } : vt);
  const sr = (r) => (dy ? [r[0], r[1] + dy, r[2], r[3] + dy] : r);
  const groups = [['same', COLORS.same], ['a', COLORS.a], ['b', COLORS.b]];
  for (const [cat, rgb] of groups) {
    st.rgb = rgb;
    st.minLw = cat === 'same' ? 0 : (screen ? 2 / k : 0.3);
    st.fillAlpha = cat === 'same' ? 0.16 : 0.32;
    const k2 = cat === 'same' ? 0.45 : 0.25; // share of white in the hatch shade
    st.light = rgb.map(v => Math.round(v + (255 - v) * k2));
    for (const it of res.draw[cat]) {
      dev.save();
      if (it.clipOps) dev.clip(shiftOps(it.clipOps, dy), false);
      else if (it.isVp) dev.clip(rectOps(sr(it.clipRect)), false);
      const geo = { widthMM: W, heightMM: H + dy, items: [{ prims: it.prims, vt: shift(it.vt), clipRect: sr(it.clipRect), dashScale: it.dashScale, visualStyle: it.visualStyle, frozen: it.frozen }] };
      const opts = { geometry: geo, colorMode: 'color', plotColor: () => rgb, plotLineweights: true, screenLw: o.screenLw || null, warn: null };
      yield* renderSheetSliced(it.drawing, {}, td, opts, slice);
      dev.restore();
    }
    // viewport frames of this colour
    for (const f of res.draw.frames) {
      if (f.cat !== cat) continue;
      dev.path(f.clipOps ? shiftOps(f.clipOps, dy) : rectOps(sr(f.rect)), { stroke: rgb, lw: cat === 'same' ? (screen ? 1 / k : 0.25) : Math.max(st.minLw, 0.35), fill: null, dash: null, cap: 'butt', join: 'miter', alpha: 1 });
    }
  }
  // clouds and their numbers
  for (const ar of res.areas) {
    const cur = o.current === ar.id;
    const r = sr(cloudRect(ar.box));
    dev.path(cloudOps(r), { stroke: COLORS.cloud, lw: screen ? (cur ? 3.5 : 1.75) / k : 0.45, fill: null, dash: null, cap: 'round', join: 'round', alpha: 1 });
    if (o.fonts) {
      const rad = screen ? (cur ? 13 : 11) / k : 3.2;
      const cx = r[0], cy = r[3];
      const kq = 0.5522847498 * rad;
      dev.path([0, cx + rad, cy, 2, cx + rad, cy + kq, cx + kq, cy + rad, cx, cy + rad, 2, cx - kq, cy + rad, cx - rad, cy + kq, cx - rad, cy, 2, cx - rad, cy - kq, cx - kq, cy - rad, cx, cy - rad, 2, cx + kq, cy - rad, cx + rad, cy - kq, cx + rad, cy, 3],
        { stroke: null, fill: cur ? [17, 24, 39] : COLORS.cloud, lw: 0, dash: null, evenodd: false, alpha: 1 });
      const label = String(ar.id), cap = rad * (label.length > 2 ? 0.62 : 0.8);
      const w = textLine(null, o.fonts, label, 0, 0, cap, null, true);
      textLine(dev, o.fonts, label, cx - w / 2, cy - cap / 2, cap, [255, 255, 255], true);
    }
  }
  if (o.legend && o.fonts) drawLegend(dev, o.fonts, res, W, dy, o.legend);
  return dev.end();
}

// Legend band under the sheet (PDF): the three colours, the clouds, the counts and how objects were compared.
function drawLegend(dev, fonts, res, W, band, L) {
  const ink = [23, 32, 54], ink2 = [79, 91, 118];
  dev.path(rectOps([0, 0, W, band]), { stroke: null, fill: [244, 247, 252], lw: 0, dash: null, evenodd: false, alpha: 1 });
  dev.path([0, 0, band, 1, W, band], { stroke: [207, 216, 234], lw: 0.3, fill: null, dash: null, cap: 'butt', join: 'miter', alpha: 1 });
  const m = 8, cap = 2.6;
  let y = band - 6.5;
  textLine(dev, fonts, fitText(fonts, L.title, 3.2, W - 2 * m, true), m, y, 3.2, ink, true);
  y -= 6.5;
  let x = m;
  const sw = (rgb, label) => {
    dev.path([0, x, y + cap / 2, 1, x + 7, y + cap / 2], { stroke: rgb, lw: 1.2, fill: null, dash: null, cap: 'butt', join: 'miter', alpha: 1 });
    x += 9;
    const t = fitText(fonts, label, cap, Math.max(20, (W - 2 * m) / 4 - 14), false);
    x += textLine(dev, fonts, t, x, y, cap, ink, false) + 7;
  };
  sw(COLORS.same, 'Same in both');
  sw(COLORS.a, 'Only in Rev A (older): ' + L.a);
  sw(COLORS.b, 'Only in Rev B (newer): ' + L.b);
  dev.path(cloudOps([x, y - 0.4, x + 7, y + cap + 0.4]), { stroke: COLORS.cloud, lw: 0.35, fill: null, dash: null, cap: 'round', join: 'round', alpha: 1 });
  x += 10;
  textLine(dev, fonts, 'Cloud: an area with changes', x, y, cap, ink, false);
  y -= 6;
  textLine(dev, fonts, fitText(fonts, L.note, 2.3, W - 2 * m, false), m, y, 2.3, ink2, false);
}

// ---------- screen ----------
const jobs = new WeakMap(); // canvas -> unfinished drawing
// Draws the comparison on a canvas (viewer contract: pxPerMM, offsetX/offsetY = device pixel position of the sheet's top
// left corner), in time slices. A new drawing on the same canvas stops the unfinished one. Returns false when stopped.
export async function renderCompareToCanvas(res, canvas, o = {}) {
  const ctx = canvas.getContext('2d');
  const prev = jobs.get(canvas);
  if (prev && !prev.done) { prev.cancelled = true; for (let i = 0; i <= prev.depth; i++) ctx.restore(); }
  const job = { cancelled: false, done: false, depth: 0 };
  jobs.set(canvas, job);
  ctx.save();
  const dev = new CanvasDevice(ctx, { pxPerMM: o.pxPerMM || 2, topLeftPx: [o.offsetX || 0, o.offsetY || 0], background: null });
  const save = dev.save, restore = dev.restore;
  dev.save = function () { job.depth++; return save.call(this); };
  dev.restore = function () { job.depth--; return restore.call(this); };
  const s = slicer();
  const gen = drawCompareG(res, dev, { screen: true, pxPerMM: o.pxPerMM || 2, screenLw: o.screenLw || null, current: o.current, fonts: o.fonts }, s);
  for (;;) {
    let r;
    try { r = gen.next(); } catch (e) { if (!job.cancelled) { job.done = true; ctx.restore(); } throw e; }
    if (r.done) break;
    await s.pause();
    if (job.cancelled || canvas.width === 0) return false;
  }
  job.done = true;
  ctx.restore();
  return true;
}

// ---------- PDF ----------
// The comparison as a PDF: page 1 the sheet with the overlay and the legend band; then the list of changes (A4).
export async function exportComparePDF(res, fonts, o = {}) {
  const pdfLib = await import('pdf-lib');
  const fontkit = (await import('@pdf-lib/fontkit')).default;
  const { PdfDevice } = await import('../../render/pdfDevice.js');
  const pdf = await pdfLib.PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const title = 'Compare: ' + res.names.a + ' (Rev A) and ' + res.names.b + ' (Rev B)';
  pdf.setTitle(title); pdf.setCreator('Lapiz File Converter'); pdf.setProducer('Lapiz File Converter');
  const dev = new PdfDevice(pdf, fonts);
  const c = res.counts;
  const sheetName = res.names.sheetA === res.names.sheetB ? res.names.sheetB : res.names.sheetA + ' and ' + res.names.sheetB;
  const legend = {
    title: 'Compare revisions, sheet ' + sheetName + ': ' + summaryText(res),
    a: res.names.a, b: res.names.b,
    note: 'Objects count as the same when they match within ' + res.tolerance.text + ' (one ten-millionth of the drawing size).' +
      (res.shift ? ' ' + shiftText(res) : '') +
      (res.hiddenLayers.length ? ' Hidden layers left out: ' + res.hiddenLayers.join(', ') + '.' : '') +
      (o.date ? ' Made ' + o.date + ' with Lapiz File Converter.' : ' Made with Lapiz File Converter.'),
  };
  const lines = listLines(res);
  const strings = [legend.title, legend.a, legend.b, legend.note, ...lines.map(l => l.text)];
  await fonts.ensureKeys(['sans', 'sansBold']);
  await fonts.ensureFor(strings);
  const keys = new Set(['sans', 'sansBold']);
  for (const cat of ['same', 'a', 'b']) for (const it of res.draw[cat]) for (const p of it.prims) if (p.t === 'text' && p.s) keys.add(p.font);
  for (const s of strings) for (const r of fonts.runs(s, 'sans')) keys.add(r.key);
  await dev.prepareFonts([...keys]);
  const s = slicer();
  const band = 24;
  const r = await runSliced(drawCompareG(res, dev, { dy: band, fonts, legend }, s), s, o.isCancelled);
  await r;
  // the list of changes, A4 pages
  const PW = 210, PH = 297, m = 16, cap = 2.5, lh = 5.4;
  const perPage = Math.floor((PH - 2 * m - 14) / lh);
  const maxPages = 12;
  for (let pg = 0, i = 0; i < lines.length && pg < maxPages; pg++) {
    dev.begin(PW, PH);
    let y = PH - m - 4;
    textLine(dev, fonts, fitText(fonts, pg ? 'List of changes (continued)' : 'List of changes: ' + summaryText(res), 4, PW - 2 * m, true), m, y, 4, [23, 32, 54], true);
    y -= 10;
    for (let n = 0; n < perPage && i < lines.length; n++, i++) {
      const l = lines[i];
      if (l.rgb) dev.path([0, m, y + cap / 2, 1, m + 5, y + cap / 2], { stroke: l.rgb, lw: 1, fill: null, dash: null, cap: 'butt', join: 'miter', alpha: 1 });
      textLine(dev, fonts, fitText(fonts, l.text, cap, PW - 2 * m - 8, !!l.bold), m + (l.rgb ? 8 : 0), y, cap, l.bold ? [23, 32, 54] : [52, 62, 84], !!l.bold);
      y -= lh;
    }
    if (pg === maxPages - 1 && i < lines.length) textLine(dev, fonts, 'And ' + (lines.length - i) + ' more lines.', m, y, cap, [79, 91, 118], false);
    await dev.end();
  }
  if (dev.finalize) await dev.finalize();
  return pdf.save({ useObjectStreams: true });
}

// "Rev A's sheet was moved 1.9 mm to the right to line up with Rev B ..." or ''
export function shiftText(res) {
  const sh = res.shift;
  if (!sh) return '';
  const mm = (v) => String(+Math.abs(v).toFixed(Math.abs(v) < 10 ? 2 : 1)) + ' mm';
  const parts = [];
  if (Math.abs(sh.dx) > 1e-6) parts.push(mm(sh.dx) + (sh.dx > 0 ? ' to the right' : ' to the left'));
  if (Math.abs(sh.dy) > 1e-6) parts.push(mm(sh.dy) + (sh.dy > 0 ? ' up' : ' down'));
  return 'The two sheets are placed differently on the page, so Rev A was moved ' + parts.join(' and ') + ' to line up with Rev B before comparing.';
}
// "12 changes in 5 areas, 1 layer changed"
export function summaryText(res) {
  const c = res.counts;
  if (!c.changes && !c.layers) return 'no changes found';
  let t = !c.changes ? '' : (c.changes === 1 ? '1 change' : c.changes + ' changes') + (c.areas === 1 ? ' in 1 area' : ' in ' + c.areas + ' areas');
  if (c.layers) t += (t ? ', ' : '') + (c.layers === 1 ? '1 layer change' : c.layers + ' layer changes');
  return t;
}
// Lines of the change list: per area its changes, then the layer changes.
export function listLines(res) {
  const out = [];
  const rgbOf = (k) => (k === 'removed' ? COLORS.a : k === 'added' ? COLORS.b : COLORS.cloud);
  for (const ar of res.areas) {
    out.push({ text: 'Area ' + ar.id + ': ' + (ar.changes.length === 1 ? '1 change' : ar.changes.length + ' changes'), bold: true });
    for (const id of ar.changes) { const ch = res.changes[id]; out.push({ text: ch.what + '. Layer ' + ch.layer, rgb: rgbOf(ch.kind) }); }
  }
  if (res.layerChanges.length) {
    out.push({ text: 'Layer changes', bold: true });
    for (const l of res.layerChanges) out.push({ text: 'Layer ' + l.layer + ': ' + l.what + ' ' + l.from + ' is now ' + l.to + ' (' + l.objects + (l.objects === 1 ? ' object' : ' objects') + ' on it)' });
  }
  return out;
}
