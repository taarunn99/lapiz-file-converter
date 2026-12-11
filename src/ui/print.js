// Print to scale: a card in the Download column that makes a PDF (or a PNG picture) of one sheet at an exact scale
// (1:50, 1:100 ...) on A4 to A0 paper: the whole sheet, everything drawn, or a window picked on the drawing.
// The engine prints (exportPDF / exportPNG options area, window, scale, paper, orientation) and says where things land
// on the paper (printInfo); this file collects the choices, shows what fits before printing, and lets the person pick
// a window on the drawing (drag a box with the mouse, or tap two corners on a phone).
// Hidden layers and markups go into the file exactly as in the normal downloads (main.js runExport adds them).
// "As drawn (1:1 sheet)" of the whole layout on its own paper is the normal "PDF, this sheet" (no print options).
import './print.css';

export const PAPER_SIZES = { A4: [297, 210], A3: [420, 297], A2: [594, 420], A1: [841, 594], A0: [1189, 841] };
export const SCALES = [1, 5, 10, 20, 25, 50, 75, 100, 200, 250, 500, 1000];
export const MARGIN_MM = 8; // room a printer needs at the paper edge (the engine's fit margin)
const STANDARD = new Set([1, 2, 5, 10, 20, 25, 50, 75, 100, 125, 150, 200, 250, 300, 400, 500, 750, 1000, 1250, 1500, 2000, 2500, 5000]);
// Drawing units the person can choose when the drawing does not say (the Measure tool asks the same question and
// keeps the answer per file under 'measure.v1'; the answer given here is kept there too, and under 'print.units').
export const UNIT_CHOICES = [
  { name: 'mm', label: 'Millimetres', toMeters: 0.001 },
  { name: 'cm', label: 'Centimetres', toMeters: 0.01 },
  { name: 'm', label: 'Metres', toMeters: 1 },
  { name: 'in', label: 'Inches', toMeters: 0.0254 },
  { name: 'ft', label: 'Feet', toMeters: 0.3048 },
];

const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// numbers in plain form: up to d decimals, trailing zeros dropped
export function fmt(v, d = 2) {
  if (!Number.isFinite(v)) return '';
  const s = (Math.round(v * 10 ** d) / 10 ** d).toFixed(d);
  return d ? s.replace(/\.?0+$/, '') : s;
}
const ratioText = (n) => (n >= 1 ? '1:' + fmt(n, 2) : fmt(1 / n, 2) + ':1');
const isStandard = (n) => n >= 1 && [...STANDARD].some(s => Math.abs(n - s) <= s * 1e-6);
// a real length in mm in plain words: 1 m, 2.5 m, 50 cm, 5 mm
export function realLen(mm) {
  if (mm >= 1000) return fmt(mm / 1000, 3) + ' m';
  if (mm >= 10) return fmt(mm / 10, 2) + ' cm';
  return fmt(mm, 2) + ' mm';
}
const paperName = (pw, ph) => {
  for (const [k, [a, b]] of Object.entries(PAPER_SIZES)) if ((Math.abs(pw - a) < 0.5 && Math.abs(ph - b) < 0.5) || (Math.abs(pw - b) < 0.5 && Math.abs(ph - a) < 0.5)) return k;
  return '';
};
const orientOf = (w, h) => (w >= h ? 'landscape' : 'portrait');

// Units of the drawing: { toMeters, name, known, source }.
export function unitsOfDoc(doc, chosen) {
  const u = (doc && doc.units) || {};
  if (u.toMeters && u.code !== 0) return { toMeters: u.toMeters, name: u.name || 'units', known: true, source: 'drawing' };
  if (chosen && chosen.toMeters) return { toMeters: chosen.toMeters, name: chosen.name, known: true, source: 'you' };
  return { toMeters: null, name: 'unitless', known: false, source: 'none' };
}

// ---------- planning (no page needed, node tests use it) ----------
// st: { area: 'sheet' | 'extents' | 'window', window: { x0, y0, x1, y1 } (sheet mm) | null,
//       paper: 'sheet' (a layout's own paper) | 'A4'..'A0', orient: 'landscape' | 'portrait',
//       scale: 'asdrawn' | 'half' | 'fit' | 'n', n (1:n, the real scale of the drawing) }
// env: { modelPaper, layerOverrides, units: unitsOfDoc result, cache: {} (per drawing) }
// Returns { opts: export options or null (the normal export), info (printInfo), win, printed rect, cut, ... }.
export function planPrint(engine, doc, idx, st, env = {}) {
  const sheet = doc.sheets[idx];
  const isModel = sheet.kind === 'model';
  const W = sheet.widthMM, H = sheet.heightMM;
  const cache = env.cache || {};
  const mp = env.modelPaper || doc.modelPaper || 'auto';
  const lkey = JSON.stringify(env.layerOverrides || null);
  const base = { modelPaper: mp, layerOverrides: env.layerOverrides || null };
  const units = env.units || unitsOfDoc(doc);
  const toMM = units.toMeters ? units.toMeters * 1000 : null; // mm per drawing unit
  // k1: printed mm per sheet mm when one drawing unit (model) or paper unit (layout) is printed per mm
  const k1Key = 'k1|' + idx + '|' + mp;
  let k1 = cache[k1Key];
  if (!(k1 > 0)) { k1 = engine.printInfo(doc, idx, { ...base, layerOverrides: null, area: 'sheet', scale: { unitsPerMM: 1 }, paper: 'A4' }).k; cache[k1Key] = k1; }
  // the views of a layout, numbered as the Scale panel numbers them
  let views = [];
  try {
    const info = engine.getSheetInfo(doc, idx);
    if (!isModel) views = (info.viewports || []).filter(v => v.on !== false).map((v, i) => ({ ...v, name: 'View ' + (i + 1) }));
  } catch (e) { views = []; }
  const drawnViews = views.filter(v => !v.perspective && v.unitsPerMM > 0);
  // the area, sheet mm [x0, y0, x1, y1]
  let win = null;
  if (st.area === 'window') {
    const w = st.window;
    if (w) win = [Math.min(w.x0, w.x1), Math.min(w.y0, w.y1), Math.max(w.x0, w.x1), Math.max(w.y0, w.y1)];
  } else if (st.area === 'extents') {
    const ek = 'ext|' + idx + '|' + mp + '|' + lkey;
    if (!cache[ek]) cache[ek] = engine.printInfo(doc, idx, { ...base, area: 'extents', scale: { unitsPerMM: 1 }, paper: 'A4' }).window.slice();
    win = cache[ek];
  } else win = [0, 0, W, H];
  const out = { isModel, W, H, k1, views, units, win, needWindow: !win, needUnits: false, opts: null, normal: false };
  if (!win) return out;
  const ww = win[2] - win[0], wh = win[3] - win[1];
  if (!(ww > 0 && wh > 0)) { out.needWindow = true; return out; }
  // the view whose scale "1:n" means on a layout: the one the middle of the area is seen through, else the biggest
  let ref = null;
  if (!isModel && drawnViews.length) {
    const cx = (win[0] + win[2]) / 2, cy = (win[1] + win[3]) / 2;
    try {
      const hit = engine.sheetToWorld(doc, idx, cx, cy);
      if (hit && hit.viewportId != null) ref = drawnViews.find(v => v.id === hit.viewportId) || null;
    } catch (e) { ref = null; }
    if (!ref) {
      const area = (v) => { const r = v.rect; const x0 = Math.max(r.x0, win[0]), x1 = Math.min(r.x1, win[2]), y0 = Math.max(r.y0, win[1]), y1 = Math.min(r.y1, win[3]); return Math.max(0, x1 - x0) * Math.max(0, y1 - y0); };
      ref = drawnViews.slice().sort((a, b) => area(b) - area(a))[0];
      if (!(area(ref) > 0)) ref = null;
    }
  }
  out.ref = ref;
  // real mm per sheet mm: Model (k1 = model units per sheet mm there), or the reference view of a layout
  const realPerSheet = isModel ? (toMM ? toMM * k1 : null) : ref && toMM ? ref.unitsPerMM * toMM : null;
  out.realPerSheet = realPerSheet;
  // scale: k = printed mm per sheet mm (null: fit); upm = the engine's drawing units per printed mm
  let k = null, upm = null;
  if (st.scale === 'asdrawn') { k = 1; upm = k1; }
  else if (st.scale === 'half') { k = 0.5; upm = 2 * k1; }
  else if (st.scale === 'n') {
    const n = +st.n;
    if (!(n > 0)) { out.badScale = true; return out; }
    if (!realPerSheet) { out.needUnits = !units.known; out.noViews = !isModel && !ref; return out; }
    k = realPerSheet / n;
    // Model: 1:n is n real mm per printed mm, so n / (mm per drawing unit) units (1:100 in a mm drawing: 100)
    upm = isModel ? n / toMM : k1 * n / realPerSheet;
  }
  // paper
  let paper, orientation;
  if (st.paper === 'sheet' && !isModel) { paper = { w: W, h: H }; orientation = orientOf(W, H); }
  else { paper = PAPER_SIZES[st.paper] ? st.paper : 'A3'; orientation = st.orient === 'portrait' ? 'portrait' : 'landscape'; }
  // the normal export: the whole layout as drawn on its own paper
  if (!isModel && st.area === 'sheet' && st.scale === 'asdrawn' && st.paper === 'sheet') {
    out.normal = true;
    out.info = { paper: [W, H], k: 1, offset: [0, 0], window: [0, 0, W, H], scaleExact: true };
  }
  const opts = { area: st.area, scale: k ? { unitsPerMM: upm } : 'fit', paper, orientation };
  if (st.area === 'window') opts.window = { x0: win[0], y0: win[1], x1: win[2], y1: win[3] };
  if (!out.normal) {
    out.opts = opts;
    // extents: plan with the same rectangle as a window (the engine finds the same extents when printing)
    const planOpts = st.area === 'extents' ? { ...opts, area: 'window', window: { x0: win[0], y0: win[1], x1: win[2], y1: win[3] } } : opts;
    out.info = engine.printInfo(doc, idx, { ...base, ...planOpts });
  }
  const pi = out.info;
  const [pw, ph] = pi.paper, kk = pi.k, [ox, oy] = pi.offset;
  out.paperWH = [pw, ph];
  out.paperLabel = (paperName(pw, ph) || fmt(pw, 1) + ' x ' + fmt(ph, 1) + ' mm') + ' ' + orientOf(pw, ph);
  out.k = kk;
  out.exact = pi.scaleExact !== false;
  const R = [kk * win[0] + ox, kk * win[1] + oy, kk * win[2] + ox, kk * win[3] + oy];
  out.printed = R;
  out.size = [R[2] - R[0], R[3] - R[1]];
  const over = { left: Math.max(0, -R[0]), bottom: Math.max(0, -R[1]), right: Math.max(0, R[2] - pw), top: Math.max(0, R[3] - ph) };
  out.over = over;
  out.cut = Math.max(over.left, over.bottom, over.right, over.top) > 0.05;
  out.tight = !out.cut && Math.min(R[0], R[1], pw - R[2], ph - R[3]) < 5; // closer than 5 mm to the paper edge
  // the paper in sheet mm (what fits), for the outline on the drawing
  out.paperOnSheet = [(0 - ox) / kk, (0 - oy) / kk, (pw - ox) / kk, (ph - oy) / kk];
  // the scale that results: real mm per printed mm
  out.nEff = realPerSheet ? realPerSheet / kk : null;
  out.viewScales = views.map(v => ({ name: v.name, id: v.id, perspective: !!v.perspective, n: !v.perspective && v.unitsPerMM > 0 && toMM ? v.unitsPerMM * toMM / kk : null }));
  // what would fit: the largest standard scale on this paper (within the printer margin), and the smallest paper
  const room = [pw - 2 * MARGIN_MM, ph - 2 * MARGIN_MM];
  const kFit = Math.min(room[0] / ww, room[1] / wh);
  if (realPerSheet && kFit > 0) {
    const need = realPerSheet / kFit;
    out.fitN = SCALES.find(n => n >= need * (1 - 1e-9)) || null;
    out.fitNeed = need;
  }
  if (out.cut || out.tight) {
    const sw = out.size[0], sh = out.size[1];
    for (const name of ['A4', 'A3', 'A2', 'A1', 'A0']) {
      const [a, b] = PAPER_SIZES[name];
      if (sw + 2 * MARGIN_MM <= a && sh + 2 * MARGIN_MM <= b) { out.fitPaper = name + ' landscape'; break; }
      if (sw + 2 * MARGIN_MM <= b && sh + 2 * MARGIN_MM <= a) { out.fitPaper = name + ' portrait'; break; }
    }
  }
  return out;
}

// A round length for a scale bar about 50 mm long on the paper at 1:n. Returns { real (mm), printed (mm), labels }.
export function scaleBar(n) {
  if (!(n > 0)) return null;
  let best = null;
  for (let e = -1; e <= 7; e++) for (const m of [1, 2, 5]) {
    const real = m * 10 ** e, printed = real / n;
    if (printed < 20 || printed > 100) continue;
    const d = Math.abs(Math.log(printed / 50));
    if (!best || d < best.d) best = { real, printed, d };
  }
  if (!best) return null;
  const lab = (v) => (best.real >= 1000 ? fmt(v / 1000, 3) + (v ? ' m' : '') : fmt(v, 2) + (v ? ' mm' : ''));
  return { real: best.real, printed: best.printed, labels: [lab(0), lab(best.real / 2), lab(best.real)] };
}

// ---------- the card ----------
const ICON = `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 17.5 17.5 3l3.5 3.5L6.5 21H3z"/><path d="m7 13.5 2 2M10 10.5l1.5 1.5M13 7.5l2 2M16 4.5l1.5 1.5"/></svg>`;
const CHEV = `<svg class="ico pr-chev" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`;
const PICK = `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4"/><rect x="8" y="8" width="8" height="8" rx="1" stroke-dasharray="2 2"/></svg>`;

/**
 * mountPrint(rec, { engine, run, toast }) puts the card into the Download column of an open drawing.
 *   rec: main.js record ({ doc, el, viewer, tools, sheetIdx, modelPaper, colorMode, show3d, empty })
 *   run(kind 'pdfOne' | 'png', print | null): main.js runExport; print = { opts, tag } (null: the normal export)
 * Returns { refresh(), destroy() }.
 */
export function mountPrint(rec, { engine, run, toast }) {
  const el = rec.el;
  const group = el.querySelector('.dl2d');
  const stage = el.querySelector('.stage');
  const canvas = el.querySelector('.view2d');
  const S = { open: false, bySheet: new Map(), cache: {}, units: null, picking: null, raf: 0, last: '', plan: null, prevTok: 0, prevT: 0, sheetKey: '' };
  const card = document.createElement('div');
  card.className = 'pr-card';
  card.innerHTML = `<button class="btn dl pr-head" type="button" aria-expanded="false">
      <span class="dl-ico">${ICON}</span>
      <span class="dl-text"><span class="dl-title">Print to scale</span><span class="dl-help">The Model or part of a sheet at 1:50, 1:100 or any scale, on A4 to A0 paper.</span></span>
      ${CHEV}</button>
    <div class="pr-body" hidden>
      <p class="pr-sheet"></p>
      <div class="pr-units" hidden></div>
      <fieldset class="pr-field"><legend>What to print</legend><div class="pr-seg pr-area" role="radiogroup"></div>
        <div class="pr-pickrow"><button class="btn small pr-pick" type="button">${PICK}<span>Pick a window on the drawing</span></button><span class="pr-winfo" aria-live="polite"></span></div>
      </fieldset>
      <label class="pr-field"><span class="pr-lbl">Paper</span><select class="pr-paper"></select></label>
      <fieldset class="pr-field pr-orient-f"><legend>Turn the paper</legend><div class="pr-seg pr-orient" role="radiogroup">
        <button type="button" role="radio" data-v="landscape">Landscape</button><button type="button" role="radio" data-v="portrait">Portrait</button></div></fieldset>
      <div class="pr-row">
        <label class="pr-field pr-scale-f"><span class="pr-lbl">Scale</span><select class="pr-scale"></select></label>
        <label class="pr-field pr-custom" hidden><span class="pr-lbl">1 :</span><input class="pr-n" type="number" inputmode="decimal" min="0.01" step="any" aria-label="Your own scale, the number after 1:"></label>
      </div>
      <div class="pr-preview"><canvas class="pr-canvas" aria-hidden="true"></canvas><p class="pr-legend"><span class="pr-key paper"></span>Paper <span class="pr-key area"></span>What you print <span class="pr-key cut"></span>Cut off</p></div>
      <div class="pr-summary" role="status" aria-live="polite"></div>
      <div class="pr-actions">
        <button class="btn primary pr-pdf" type="button"><span>Download PDF to scale</span></button>
        <button class="btn pr-png" type="button"><span>PNG picture</span></button>
      </div>
      <p class="pr-foot">The PNG uses the sharpness chosen above. Hidden layers and your markups are printed as you see them.</p>
    </div>`;
  const pngGroup = group.querySelector('.png-group');
  if (pngGroup && pngGroup.nextSibling) group.insertBefore(card, pngGroup.nextSibling); else group.appendChild(card);
  const $ = (s) => card.querySelector(s);
  const head = $('.pr-head'), body = $('.pr-body');
  const ov = document.createElement('canvas');
  ov.className = 'print-overlay'; ov.setAttribute('aria-hidden', 'true');
  canvas.insertAdjacentElement('afterend', ov);
  const bar = document.createElement('div');
  bar.className = 'pr-pickbar'; bar.hidden = true; bar.setAttribute('role', 'status');
  bar.innerHTML = '<span class="pr-pickmsg"></span><button class="btn small pr-picknext" type="button" hidden>Paper and scale</button><button class="btn small pr-pickx" type="button">Cancel</button>';
  stage.appendChild(bar);

  // ---------- state per sheet ----------
  const sheetOf = () => (rec.doc && rec.doc.sheets ? rec.doc.sheets[rec.sheetIdx] : null);
  function stOf(idx = rec.sheetIdx) {
    let st = S.bySheet.get(idx);
    if (!st) {
      const sh = rec.doc.sheets[idx];
      st = sh.kind === 'model'
        ? { area: 'extents', window: null, paper: 'A3', orient: 'landscape', scale: 'auto', n: 100, mp: rec.modelPaper }
        : { area: 'sheet', window: null, paper: 'sheet', orient: orientOf(sh.widthMM, sh.heightMM), scale: 'asdrawn', n: 100, mp: rec.modelPaper };
      S.bySheet.set(idx, st);
    }
    // the Model sheet changed size (Paper size of the Model): a picked window is no longer where it was
    if (st.mp !== rec.modelPaper) { st.mp = rec.modelPaper; if (st.window) { st.window = null; if (st.area === 'window') st.area = 'extents'; st.lost = true; } }
    return st;
  }
  // the person's answer about units: the Measure tool's (per file), else the one given here
  function chosenUnits() {
    const store = rec.tools && rec.tools.ctx && rec.tools.ctx.store;
    let u = null;
    try { const m = store && store.get('measure.v1'); if (m && m.units && m.units.toMeters) u = m.units; } catch (e) { u = null; }
    if (!u) { try { const p = store && store.get('print.units'); if (p && p.toMeters) u = p; } catch (e) { u = null; } }
    return u || S.units;
  }
  function setUnits(u) {
    S.units = { name: u.name, toMeters: u.toMeters };
    const store = rec.tools && rec.tools.ctx && rec.tools.ctx.store;
    if (store) {
      try {
        store.set('print.units', { ...S.units });
        const m = store.get('measure.v1');
        if (!m || !m.units || !m.units.toMeters) store.set('measure.v1', { ...(m || {}), units: { ...S.units } });
      } catch (e) { console.warn(e); }
    }
  }
  const extra = () => { try { return rec.tools ? rec.tools.exportOptions() : {}; } catch (e) { return {}; } };
  function env() { return { modelPaper: rec.modelPaper, layerOverrides: extra().layerOverrides || null, units: unitsOfDoc(rec.doc, chosenUnits()), cache: S.cache }; }

  // ---------- render the form ----------
  function fillControls() {
    const sh = sheetOf(); if (!sh) return;
    const st = stOf(), isModel = sh.kind === 'model';
    $('.pr-sheet').textContent = (isModel ? 'Sheet: Model (the whole drawing)' : 'Sheet: ' + (sh.name || 'Layout') + ' (' + fmt(sh.widthMM, 1) + ' x ' + fmt(sh.heightMM, 1) + ' mm)');
    const areas = isModel ? [['extents', 'Whole drawing'], ['window', 'A window I pick']] : [['sheet', 'Whole sheet'], ['extents', 'Only the drawn part'], ['window', 'A window I pick']];
    if (isModel && st.area === 'sheet') st.area = 'extents';
    $('.pr-area').innerHTML = areas.map(([v, t]) => `<button type="button" role="radio" data-v="${v}" aria-checked="${st.area === v}">${esc(t)}</button>`).join('');
    const own = !isModel ? `<option value="sheet">Same as the sheet (${paperName(sh.widthMM, sh.heightMM) || fmt(sh.widthMM, 1) + ' x ' + fmt(sh.heightMM, 1) + ' mm'})</option>` : '';
    $('.pr-paper').innerHTML = own + Object.entries(PAPER_SIZES).map(([k, [a, b]]) => `<option value="${k}">${k}, ${a} x ${b} mm</option>`).join('');
    $('.pr-paper').value = st.paper;
    fillScales();
  }
  function fillScales() {
    const sh = sheetOf(), st = stOf(), isModel = sh.kind === 'model';
    const units = unitsOfDoc(rec.doc, chosenUnits());
    const p = S.plan;
    const ref = p && p.ref;
    let html = '';
    if (!isModel) html += `<optgroup label="The sheet"><option value="asdrawn">As drawn (1:1 sheet)</option><option value="half">Half size (sheet at 1:2)</option><option value="fit">Fit to paper</option></optgroup>`;
    else html += `<option value="fit">Fit to paper (not to scale)</option>`;
    const canScale = units.known && (isModel || hasDrawnViews());
    const label = isModel ? 'Drawing scale' : 'Drawing scale of ' + (ref ? ref.name : 'the view');
    html += `<optgroup label="${esc(label)}">` + SCALES.map(n => `<option value="${n}"${canScale ? '' : ' disabled'}>1:${n}</option>`).join('') +
      `<option value="custom"${canScale ? '' : ' disabled'}>Other scale (1:n)</option></optgroup>`;
    const sel = $('.pr-scale');
    sel.innerHTML = html;
    sel.value = st.scale === 'n' ? (SCALES.includes(+st.n) && !st.custom ? String(st.n) : 'custom') : st.scale === 'auto' ? 'fit' : st.scale;
    $('.pr-custom').hidden = !(st.scale === 'n' && st.custom);
    if (st.scale === 'n' && st.custom) $('.pr-n').value = st.n;
  }
  function hasDrawnViews() {
    try { const info = engine.getSheetInfo(rec.doc, rec.sheetIdx); return (info.viewports || []).some(v => v.on !== false && !v.perspective && v.unitsPerMM > 0); } catch (e) { return false; }
  }

  // the units question (drawings that do not say their units)
  function renderUnits() {
    const box = $('.pr-units');
    const u = unitsOfDoc(rec.doc, chosenUnits());
    const sh = sheetOf();
    if (u.known || !(sh.kind === 'model' || hasDrawnViews())) { box.hidden = true; box.innerHTML = ''; return; }
    if (!box.hidden && box.innerHTML) return;
    box.hidden = false;
    box.innerHTML = `<p><strong>What size is one drawing unit?</strong> This drawing does not say which unit it is drawn in, so a scale like 1:100 cannot be worked out yet. Check a door or a dimension: a door 900 wide means millimetres.</p>
      <div class="pr-unit-btns">${UNIT_CHOICES.map(c => `<button class="btn small" type="button" data-u="${c.name}">${c.label}</button>`).join('')}</div>`;
    box.querySelectorAll('[data-u]').forEach(b => b.addEventListener('click', () => {
      const c = UNIT_CHOICES.find(x => x.name === b.dataset.u);
      setUnits(c);
      const st = stOf(); if (st.scale === 'fit' && st.wasAuto) st.scale = 'auto';
      update(true);
    }));
  }

  // ---------- update everything ----------
  function update(full = false) {
    if (!rec.doc || !rec.doc.sheets) return;
    const st = stOf();
    if (full) fillControls();
    renderUnits();
    // default scale of the Model: the largest standard scale that fits the paper, else fit
    if (st.scale === 'auto') {
      const p0 = safePlan({ ...st, scale: 'fit' });
      if (p0 && p0.fitN && unitsOfDoc(rec.doc, chosenUnits()).known) { st.scale = 'n'; st.n = p0.fitN; st.custom = false; }
      else { st.scale = 'fit'; st.wasAuto = true; }
      fillScales();
    }
    S.plan = safePlan(st);
    fillScales();
    // controls
    card.querySelectorAll('.pr-area button').forEach(b => b.setAttribute('aria-checked', String(b.dataset.v === st.area)));
    const own = st.paper === 'sheet';
    $('.pr-orient-f').classList.toggle('off', own);
    card.querySelectorAll('.pr-orient button').forEach(b => { b.setAttribute('aria-checked', String(!own && b.dataset.v === st.orient)); b.disabled = own; });
    const pick = $('.pr-pick');
    pick.classList.toggle('on', !!S.picking);
    $('.pr-pick span').textContent = S.picking ? 'Picking: click or tap two corners' : st.window ? 'Pick the window again' : 'Pick a window on the drawing';
    const wi = $('.pr-winfo');
    if (st.window && st.area === 'window') {
      const p = S.plan, u = p && p.realPerSheet;
      const w = Math.abs(st.window.x1 - st.window.x0), h = Math.abs(st.window.y1 - st.window.y0);
      wi.textContent = 'Window: ' + (u ? realLen(w * u) + ' x ' + realLen(h * u) + ' of the drawing' : fmt(w, 1) + ' x ' + fmt(h, 1) + ' mm of the sheet');
    } else wi.textContent = st.lost ? 'The Model paper size changed: pick the window again.' : st.area === 'window' ? 'Not picked yet.' : '';
    renderSummary();
    drawPreview();
    S.last = ''; // redraw the drawing overlay
    if (S.open) tick();
  }
  function safePlan(st) {
    try { return planPrint(engine, rec.doc, rec.sheetIdx, st, env()); } catch (e) { console.warn('print plan', e); return { error: e }; }
  }

  function renderSummary() {
    const p = S.plan, st = stOf(), box = $('.pr-summary');
    const pdf = $('.pr-pdf'), png = $('.pr-png');
    const ok = p && !p.error && !p.needWindow && !p.needUnits && !p.badScale && !p.noViews && p.info;
    pdf.dataset.ok = png.dataset.ok = ok ? '1' : '';
    pdf.classList.toggle('dim', !ok); png.classList.toggle('dim', !ok);
    if (!p || p.error) { box.innerHTML = `<p class="pr-warn">This sheet cannot be printed to scale here. ${p && p.error ? esc(p.error.message || '') : ''}</p>`; return; }
    if (p.needWindow) { box.innerHTML = '<p class="pr-note">Pick the window first: press <strong>Pick a window on the drawing</strong>, then drag a box over the part you want (on a phone, tap two opposite corners).</p>'; return; }
    if (p.badScale) { box.innerHTML = '<p class="pr-warn">Type the scale number, for example 150 for 1:150.</p>'; return; }
    if (p.needUnits) { box.innerHTML = '<p class="pr-note">Answer the question about units above to print to a drawing scale, or choose Fit to paper.</p>'; return; }
    if (p.noViews) { box.innerHTML = '<p class="pr-note">This part of the sheet shows no view of the drawing, so a drawing scale does not apply. Choose As drawn, Half size or Fit to paper.</p>'; return; }
    const lines = [];
    const sh = sheetOf();
    const [pw, ph] = p.paperWH;
    const paperTxt = `${p.paperLabel}, ${fmt(pw, 1)} x ${fmt(ph, 1)} mm`;
    let head;
    if (p.normal) head = `The sheet at full size on its own paper (${paperTxt}). This is the same file as PDF, this sheet.`;
    else if (st.scale === 'n') head = `<strong>${p.isModel ? '' : esc(p.ref ? p.ref.name : 'The view') + ' at '}1:${fmt(+st.n, 2)}</strong> on ${esc(paperTxt)}.`;
    else if (st.scale === 'asdrawn') head = `<strong>The sheet at full size (1:1)</strong> on ${esc(paperTxt)}.`;
    else if (st.scale === 'half') head = `<strong>The sheet at half size (1:2)</strong> on ${esc(paperTxt)}.`;
    else head = `<strong>Fitted to ${esc(paperTxt)}</strong>${p.nEff ? ', about ' + ratioText(p.nEff) : ''}. Not an exact scale: do not measure this print with a ruler.`;
    lines.push(`<p class="pr-head-line">${head}</p>`);
    // what 1 cm on the paper is, and a scale bar
    const n = st.scale === 'n' ? +st.n : p.nEff;
    if (n > 0 && (st.scale !== 'fit')) {
      const exactN = st.scale === 'n' || isStandard(n);
      lines.push(`<p>1 cm on the paper is ${exactN ? '' : 'about '}${esc(realLen(10 * n))} in reality${p.isModel || !p.ref ? '' : ' (' + esc(p.ref.name) + ')'}.</p>`);
      const sb = scaleBar(n);
      if (sb && (st.scale === 'n' || p.isModel || p.ref)) {
        lines.push(`<div class="pr-bar" aria-label="Scale bar: ${esc(sb.labels[2])} is ${fmt(sb.printed, 1)} mm on the paper"><div class="pr-bar-g"><span></span><span></span><span></span><span></span></div>
          <div class="pr-bar-l"><span>${esc(sb.labels[0])}</span><span>${esc(sb.labels[1])}</span><span>${esc(sb.labels[2])}</span></div>
          <p class="pr-bar-c">Scale bar: ${esc(sb.labels[2])} in reality is ${fmt(sb.printed, 1)} mm on the paper${exactN ? '' : ' (about)'}.</p></div>`);
      }
    }
    // the views of a layout and the scale each prints at
    if (!p.isModel && p.viewScales.length && !p.normal) {
      const vs = p.viewScales.filter(v => v.n || v.perspective).slice(0, 4);
      if (vs.length) lines.push('<ul class="pr-views">' + vs.map(v => `<li>${esc(v.name)} prints at ${v.perspective ? 'no scale (a 3D view)' : esc(ratioText(v.n)) + (isStandard(v.n) ? '' : ' (not a standard scale)')}</li>`).join('') + '</ul>');
    } else if (!p.isModel && p.normal && p.viewScales.length) {
      const vs = p.viewScales.filter(v => v.n).slice(0, 4);
      if (vs.length) lines.push('<ul class="pr-views">' + vs.map(v => `<li>${esc(v.name)} is drawn at ${esc(ratioText(v.n))}${isStandard(v.n) ? '' : ' (not a standard scale)'}</li>`).join('') + '</ul>');
    }
    // fits or not
    const sz = `${fmt(p.size[0], 1)} x ${fmt(p.size[1], 1)} mm`;
    if (p.cut) {
      const o = p.over, parts = [];
      if (o.left > 0.05 || o.right > 0.05) parts.push(fmt(Math.max(o.left, o.right), 1) + ' mm at the ' + (o.left > 0.05 && o.right > 0.05 ? 'left and right' : o.left > 0.05 ? 'left' : 'right'));
      if (o.top > 0.05 || o.bottom > 0.05) parts.push(fmt(Math.max(o.top, o.bottom), 1) + ' mm at the ' + (o.top > 0.05 && o.bottom > 0.05 ? 'top and bottom' : o.top > 0.05 ? 'top' : 'bottom'));
      const tips = [];
      if (st.scale === 'n' && p.fitN && p.fitN !== +st.n) tips.push(`choose 1:${p.fitN}, the largest standard scale that fits`);
      else if (st.scale === 'n' && !p.fitN && p.fitNeed) tips.push(`no standard scale up to 1:1000 fits; type your own scale, for example 1:${Math.ceil(p.fitNeed / 50) * 50}`);
      if (p.fitPaper) tips.push(`use ${p.fitPaper} paper`);
      if (st.area !== 'window') tips.push('pick a smaller window');
      if (st.scale !== 'fit') tips.push('or choose Fit to paper');
      lines.push(`<p class="pr-warn"><strong>It does not fit: parts will be cut off.</strong> At this scale the area is ${esc(sz)}, bigger than the paper. About ${esc(parts.join(' and '))} will be cut. To fit it, ${esc(tips.join(', '))}.</p>`);
    } else {
      let msg = `<strong>It fits.</strong> On the paper it is ${esc(sz)}, ${p.normal || stOf().paper === 'sheet' && st.scale === 'asdrawn' ? 'as the sheet is drawn' : 'centred'}.`;
      if (p.tight && !p.normal) msg += ' It comes close to the paper edge; some printers cannot print the outer 5 mm.' + (p.fitN && st.scale === 'n' && p.fitN !== +st.n ? ` 1:${p.fitN} leaves a safe margin.` : '');
      if (st.scale === 'n' && p.fitN && p.fitN < +st.n) msg += ` A bigger scale also fits: 1:${p.fitN}.`;
      lines.push(`<p class="pr-ok">${msg}</p>`);
    }
    if (!p.normal && sh && rec.colorMode && rec.colorMode !== 'auto') lines.push(`<p class="pr-small">Colours: as chosen above (${esc(rec.colorMode === 'mono' ? 'Black and white' : rec.colorMode === 'gray' ? 'Grayscale' : 'Full colour')}).</p>`);
    box.innerHTML = lines.join('');
  }

  // ---------- small preview: the paper, the area where it lands, and what is cut off ----------
  function drawPreview() {
    const cv = $('.pr-canvas');
    if (!S.open || !cv.isConnected) return;
    const p = S.plan;
    const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    const cw = cv.clientWidth || 280, ch = cv.clientHeight || 190;
    const Wd = Math.round(cw * dpr), Hd = Math.round(ch * dpr);
    cv.width = Wd; cv.height = Hd; // also stops an unfinished drawing render
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = '#eef2f9'; g.fillRect(0, 0, cw, ch);
    if (!p || !p.info || p.needWindow || p.needUnits || p.badScale || p.noViews || p.error) {
      g.fillStyle = '#4f5b76'; g.font = '13px system-ui, sans-serif'; g.textAlign = 'center';
      g.fillText(p && p.needWindow ? 'Pick a window to see the preview' : 'No preview yet', cw / 2, ch / 2);
      return;
    }
    const [pw, ph] = p.paperWH, R = p.printed;
    const vb = [Math.min(0, R[0]), Math.min(0, R[1]), Math.max(pw, R[2]), Math.max(ph, R[3])];
    const pad = 10;
    const s = Math.min((cw - 2 * pad) / (vb[2] - vb[0]), (ch - 2 * pad) / (vb[3] - vb[1]));
    const X = (x) => pad + (x - vb[0]) * s + ((cw - 2 * pad) - (vb[2] - vb[0]) * s) / 2;
    const Y = (y) => pad + (vb[3] - y) * s + ((ch - 2 * pad) - (vb[3] - vb[1]) * s) / 2;
    // paper
    g.save(); g.shadowColor = 'rgba(19,40,100,.22)'; g.shadowBlur = 6; g.shadowOffsetY = 1;
    g.fillStyle = '#fff'; g.fillRect(X(0), Y(ph), pw * s, ph * s); g.restore();
    const ax = X(R[0]), ay = Y(R[3]), aw = (R[2] - R[0]) * s, ah = (R[3] - R[1]) * s;
    // the drawing, in the area (rendered by the engine at preview size)
    const tok = ++S.prevTok;
    const now = performance.now();
    const go = () => {
      if (tok !== S.prevTok || !rec.doc) return;
      const off = document.createElement('canvas');
      off.width = Wd; off.height = Hd;
      const k = p.k, ox = p.info.offset[0], oy = p.info.offset[1];
      const H = p.H;
      // sheet (x, y) -> page (k x + ox, k y + oy) -> preview px; the sheet's top left corner (0, H):
      const opts = { pxPerMM: s * k * dpr, offsetX: X(ox) * dpr, offsetY: Y(k * H + oy) * dpr, colorMode: rec.colorMode, modelPaper: rec.modelPaper };
      Promise.resolve(engine.renderSheetToCanvas(rec.doc, rec.sheetIdx, off, opts)).then((done) => {
        if (tok !== S.prevTok || done === false) return;
        const g2 = cv.getContext('2d');
        g2.save(); g2.setTransform(1, 0, 0, 1, 0, 0);
        g2.beginPath(); g2.rect(ax * dpr, ay * dpr, aw * dpr, ah * dpr); g2.clip();
        g2.drawImage(off, 0, 0);
        g2.restore();
        off.width = 0; off.height = 0;
        marks(g2);
      }).catch((e) => console.warn('print preview', e));
    };
    const marks = (gg) => {
      gg.save(); gg.setTransform(dpr, 0, 0, dpr, 0, 0);
      // cut off parts: red wash outside the paper
      if (p.cut) {
        gg.save(); gg.beginPath(); gg.rect(ax, ay, aw, ah); gg.rect(X(0), Y(ph), pw * s, ph * s); gg.clip('evenodd');
        gg.fillStyle = 'rgba(200,30,40,.18)'; gg.fillRect(ax, ay, aw, ah);
        gg.strokeStyle = 'rgba(200,30,40,.45)'; gg.lineWidth = 1;
        for (let t = -ah; t < aw; t += 7) { gg.beginPath(); gg.moveTo(ax + t, ay + ah); gg.lineTo(ax + t + ah, ay); gg.stroke(); }
        gg.restore();
      }
      gg.strokeStyle = '#1343c0'; gg.lineWidth = 1.5; gg.setLineDash([]);
      gg.strokeRect(ax, ay, aw, ah);
      gg.strokeStyle = '#4f5b76'; gg.lineWidth = 1;
      gg.strokeRect(X(0), Y(ph), pw * s, ph * s);
      gg.restore();
    };
    marks(g);
    clearTimeout(S.prevT);
    // a short wait while the person is still changing options
    S.prevT = setTimeout(go, now - (S.prevAt || 0) < 400 ? 250 : 30);
    S.prevAt = now;
  }

  // ---------- outline on the drawing: the area and the paper (what fits) ----------
  function sheetToScreen(xmm, ymm) {
    const v = rec.viewer, st = v && v.state;
    const sh = sheetOf();
    if (!st || !sh) return null;
    return { x: (st.x + xmm * st.s) / v.dpr, y: (st.y + (sh.heightMM - ymm) * st.s) / v.dpr };
  }
  function screenToSheet(cx, cy) {
    const v = rec.viewer, st = v && v.state, sh = sheetOf();
    if (!st || !sh) return null;
    const r = canvas.getBoundingClientRect();
    const sx = (cx - r.left) * v.dpr, sy = (cy - r.top) * v.dpr;
    return { xmm: (sx - st.x) / st.s, ymm: sh.heightMM - (sy - st.y) / st.s };
  }
  function tick() {
    if (S.raf) return;
    S.raf = requestAnimationFrame(() => { S.raf = 0; drawStage(); if ((S.open || S.picking) && el.isConnected) tick(); });
  }
  function drawStage() {
    const v = rec.viewer, vs = v && v.state;
    const show = (S.open || S.picking) && vs && !rec.show3d && el.isConnected;
    const W = canvas.width, H = canvas.height;
    const key = show ? [vs.s, vs.x, vs.y, W, H, rec.sheetIdx, S.picking ? JSON.stringify([S.picking.a, S.picking.view]) : '', S.plan ? S.plan.printed && S.plan.printed.join() : ''].join('|') : 'off';
    // a sheet change (tab, Model paper size) updates the card
    const sk = rec.sheetIdx + '|' + rec.modelPaper + '|' + (rec.show3d ? 3 : 2);
    if (sk !== S.sheetKey) { S.sheetKey = sk; if (S.picking) stopPick(); hidePicked(); if (S.open) { update(true); return; } }
    if (key === S.last) return;
    S.last = key;
    if (ov.width !== W || ov.height !== H) { ov.width = W; ov.height = H; }
    const g = ov.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, ov.width, ov.height);
    if (!show) return;
    g.setTransform(v.dpr, 0, 0, v.dpr, 0, 0);
    const rect = (r) => { const a = sheetToScreen(r[0], r[3]), b = sheetToScreen(r[2], r[1]); return a && b ? [a.x, a.y, b.x - a.x, b.y - a.y] : null; };
    const p = S.plan;
    const label = (txt, x, y, color) => {
      g.font = '600 12px system-ui, sans-serif';
      const w = g.measureText(txt).width + 12;
      g.fillStyle = color; g.beginPath(); g.roundRect ? g.roundRect(x, y - 20, w, 20, 5) : g.rect(x, y - 20, w, 20); g.fill();
      g.fillStyle = '#fff'; g.fillText(txt, x + 6, y - 6);
    };
    // the window as picked (sheet mm), with its size in words; kept on the drawing while the card is open
    const st0 = stOf();
    const winTxt = (w) => {
      const u = S.plan && S.plan.realPerSheet, ww = Math.abs(w.x1 - w.x0), wh = Math.abs(w.y1 - w.y0);
      return u ? realLen(ww * u) + ' x ' + realLen(wh * u) : fmt(ww, 1) + ' x ' + fmt(wh, 1) + ' mm of the sheet';
    };
    let vr = null;
    try { vr = rec.tools && rec.tools.ctx && rec.tools.ctx.viewer.visibleRect ? rec.tools.ctx.viewer.visibleRect() : null; } catch (e) { vr = null; }
    vr = vr || { x0: 0, y0: 0, x1: canvas.width / v.dpr, y1: canvas.height / v.dpr };
    // a label under the window's bottom left corner (above it when there is no room below), inside the free part
    const winLabel = (r, txt, color) => {
      g.font = '600 12px system-ui, sans-serif';
      const w = g.measureText(txt).width + 12;
      const below = r[1] + r[3] + 24 <= vr.y1 - 4;
      const lx = Math.min(Math.max(r[0], vr.x0 + 6), vr.x1 - w - 6);
      const ly = below ? Math.max(r[1] + r[3] + 24, vr.y0 + 26) : Math.min(Math.max(r[1] - 4, vr.y0 + 26), vr.y1 - 6);
      label(txt, lx, ly, color);
    };
    if (S.picking) {
      const pk = S.picking, vw = pk.view;
      // the window picked before stays outlined (dashed) until a new one is picked
      if (st0.window && st0.area === 'window' && !vw) {
        const w = st0.window, r = rect([w.x0, w.y0, w.x1, w.y1]);
        if (r) { g.strokeStyle = 'rgba(19,67,192,.75)'; g.lineWidth = 2; g.setLineDash([4, 4]); g.strokeRect(...r); g.setLineDash([]); winLabel(r, 'Window now: ' + winTxt(w), 'rgba(19,67,192,.85)'); }
      }
      if (vw) {
        const r = rect([Math.min(vw.a.xmm, vw.b.xmm), Math.min(vw.a.ymm, vw.b.ymm), Math.max(vw.a.xmm, vw.b.xmm), Math.max(vw.a.ymm, vw.b.ymm)]);
        if (r) { g.fillStyle = 'rgba(19,67,192,.10)'; g.fillRect(...r); g.strokeStyle = '#1343c0'; g.lineWidth = 2; g.setLineDash([6, 4]); g.strokeRect(...r); g.setLineDash([]); }
      }
      if (pk.a) { const q = sheetToScreen(pk.a.xmm, pk.a.ymm); if (q) { g.fillStyle = '#1343c0'; g.beginPath(); g.arc(q.x, q.y, 5, 0, Math.PI * 2); g.fill(); g.strokeStyle = '#fff'; g.lineWidth = 2; g.stroke(); } }
      return;
    }
    if (!p || !p.info || !p.win) return;
    const sh = sheetOf();
    // the area
    const ra = rect(p.win);
    const whole = p.win[0] <= 0 && p.win[1] <= 0 && p.win[2] >= sh.widthMM && p.win[3] >= sh.heightMM;
    if (ra && !whole) {
      g.strokeStyle = '#1343c0'; g.lineWidth = 2; g.setLineDash([]); g.strokeRect(...ra);
    }
    // the paper: what fits
    const rp = rect(p.paperOnSheet);
    if (rp) {
      if (p.cut && ra) {
        g.save(); g.beginPath(); g.rect(...ra); g.rect(...rp); g.clip('evenodd');
        g.fillStyle = 'rgba(200,30,40,.16)'; g.fillRect(...ra); g.restore();
      }
      g.strokeStyle = p.cut ? '#a3222b' : '#19633f'; g.lineWidth = 2; g.setLineDash([8, 5]); g.strokeRect(...rp); g.setLineDash([]);
      const st = stOf();
      const txt = (p.paperLabel.split(' ')[0] || 'Paper') + (st.scale === 'n' ? ' at 1:' + fmt(+st.n, 2) : st.scale === 'fit' ? ', fitted' : st.scale === 'half' ? ' at half size' : ' at 1:1') + (p.cut ? ', parts cut off' : '');
      // the label at the frame's top left corner, kept inside the part of the drawing the tool bar and panel leave free
      const lx = Math.min(Math.max(rp[0], vr.x0 + 6), vr.x1 - 160), ly = Math.min(Math.max(rp[1], vr.y0 + 26), vr.y1 - 6);
      label(txt, lx, ly, p.cut ? '#a3222b' : '#19633f');
    }
    // the picked window, named on the drawing (the paper frame above says where it lands)
    if (ra && !whole && st0.area === 'window' && st0.window) winLabel(ra, 'Window to print: ' + winTxt(st0.window), '#1343c0');
  }

  // ---------- picking a window on the drawing ----------
  function startPick() {
    if (!rec.viewer || rec.show3d) { toast('Choose a sheet tab first, then pick the window.'); return; }
    if (rec.tools && rec.tools.active && rec.tools.active !== 'view') { try { rec.tools.activate('view'); } catch (e) { /* ignore */ } }
    S.picking = { a: null, view: null, drag: null, touches: new Map(), multi: false };
    stage.classList.add('print-picking');
    const coarse = matchMedia('(pointer: coarse)').matches;
    pickedBar(false);
    bar.querySelector('.pr-pickmsg').textContent = coarse ? 'Tap one corner of the area to print, then the opposite corner. Drag to move, pinch to zoom.' : 'Drag a box over the area to print, or click two opposite corners. Scroll to zoom.';
    bar.hidden = false;
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
    window.addEventListener('dblclick', onDbl, true);
    window.addEventListener('keydown', onKey, true);
    const r = stage.getBoundingClientRect();
    if (r.top < 0 || r.bottom > window.innerHeight) stage.scrollIntoView({ block: 'center', behavior: 'smooth' });
    update();
    tick();
  }
  function stopPick() {
    S.picking = null;
    stage.classList.remove('print-picking');
    bar.hidden = true;
    window.removeEventListener('pointerdown', onDown, true);
    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('pointerup', onUp, true);
    window.removeEventListener('pointercancel', onCancel, true);
    window.removeEventListener('dblclick', onDbl, true);
    window.removeEventListener('keydown', onKey, true);
    S.last = '';
    tick();
  }
  function finishPick(a, b) {
    const st = stOf();
    const w = { x0: Math.min(a.xmm, b.xmm), y0: Math.min(a.ymm, b.ymm), x1: Math.max(a.xmm, b.xmm), y1: Math.max(a.ymm, b.ymm) };
    const px = rec.viewer && rec.viewer.state ? rec.viewer.state.s / rec.viewer.dpr : 1;
    if ((w.x1 - w.x0) * px < 6 || (w.y1 - w.y0) * px < 6) { toast('That window is too small. Drag a bigger box, or tap two corners further apart.'); S.picking.a = null; S.picking.view = null; S.last = ''; tick(); return; }
    st.window = w; st.area = 'window'; st.lost = false;
    stopPick();
    update();
    const r = card.getBoundingClientRect(), sr = stage.getBoundingClientRect();
    // computers: the card is beside the drawing, both stay in view
    if (r.left >= sr.right - 1) { if (r.bottom < 0 || r.top > window.innerHeight - 80) card.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); return; }
    // phones and tablets: the card is below the drawing. The drawing stays on screen with the window outlined on it,
    // and a bar takes the person on to paper and scale when they are ready.
    pickedBar(true);
  }
  // the bar on the drawing after a window is picked (on): its words and buttons; off: back to the picking words
  function pickedBar(on) {
    bar.classList.toggle('picked', on);
    bar.querySelector('.pr-picknext').hidden = !on;
    bar.querySelector('.pr-pickx').textContent = on ? 'Close' : 'Cancel';
    if (on) { bar.querySelector('.pr-pickmsg').textContent = 'Window picked. It stays outlined in blue on the drawing while Print to scale is open.'; bar.hidden = false; }
  }
  function hidePicked() { if (bar.classList.contains('picked')) { pickedBar(false); bar.hidden = true; } }
  const onCanvas = (e) => e.target === canvas || e.target === ov;
  function onDown(e) {
    const pk = S.picking; if (!pk) return;
    if (e.target && e.target.closest && e.target.closest('.pr-pickbar')) return;
    if (!onCanvas(e)) return;
    if (e.pointerType === 'mouse' || !e.pointerType) {
      if (e.button !== 0) return; // middle and right buttons still move the sheet
      e.stopPropagation(); e.preventDefault();
      pk.drag = { id: e.pointerId, x0: e.clientX, y0: e.clientY, p: screenToSheet(e.clientX, e.clientY), moved: false };
      return;
    }
    // fingers and pens: the sheet moves and pinches as usual; a short tap that did not move places a corner
    pk.touches.set(e.pointerId, { x0: e.clientX, y0: e.clientY, t0: performance.now(), moved: false });
    if (pk.touches.size > 1) pk.multi = true;
  }
  function onMove(e) {
    const pk = S.picking; if (!pk) return;
    if (pk.drag && e.pointerId === pk.drag.id) {
      e.stopPropagation();
      if (Math.hypot(e.clientX - pk.drag.x0, e.clientY - pk.drag.y0) > 4) pk.drag.moved = true;
      if (pk.drag.moved) setView(pk.a || pk.drag.p, screenToSheet(e.clientX, e.clientY));
      return;
    }
    const t = pk.touches.get(e.pointerId);
    if (t) { if (Math.hypot(e.clientX - t.x0, e.clientY - t.y0) > 10) t.moved = true; return; }
    // the mouse moves after the first corner: the box follows it
    if (pk.a && (e.pointerType === 'mouse' || !e.pointerType) && onCanvas(e)) setView(pk.a, screenToSheet(e.clientX, e.clientY));
  }
  function setView(a, b) {
    const pk = S.picking; if (!pk) return;
    pk.view = a && b ? { a, b } : null;
    tick();
  }
  function onUp(e) {
    const pk = S.picking; if (!pk) return;
    if (pk.drag && e.pointerId === pk.drag.id) {
      e.stopPropagation();
      const d = pk.drag; pk.drag = null;
      const q = screenToSheet(e.clientX, e.clientY);
      if (d.moved) { finishPick(pk.a || d.p, q); return; }
      corner(q);
      return;
    }
    const t = pk.touches.get(e.pointerId);
    if (!t) return;
    pk.touches.delete(e.pointerId);
    const tap = !t.moved && !pk.multi && performance.now() - t.t0 < 600;
    if (!pk.touches.size) pk.multi = false;
    if (tap && onCanvas(e)) corner(screenToSheet(e.clientX, e.clientY));
  }
  function corner(q) {
    const pk = S.picking; if (!pk || !q) return;
    if (!pk.a) {
      pk.a = q; pk.view = null;
      bar.querySelector('.pr-pickmsg').textContent = matchMedia('(pointer: coarse)').matches ? 'Now tap the opposite corner.' : 'Now click the opposite corner.';
      S.last = ''; tick();
      return;
    }
    finishPick(pk.a, q);
  }
  function onCancel(e) {
    const pk = S.picking; if (!pk) return;
    if (pk.drag && e.pointerId === pk.drag.id) pk.drag = null;
    pk.touches.delete(e.pointerId);
    if (!pk.touches.size) pk.multi = false;
  }
  function onDbl(e) { if (S.picking && onCanvas(e)) { e.stopPropagation(); e.preventDefault(); } }
  function onKey(e) { if (S.picking && e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); stopPick(); update(); } }
  bar.querySelector('.pr-pickx').addEventListener('click', () => { if (S.picking) { stopPick(); update(); } else hidePicked(); });
  bar.querySelector('.pr-picknext').addEventListener('click', () => {
    hidePicked();
    card.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    const pdf = $('.pr-pdf'); if (pdf) pdf.focus({ preventScroll: true });
  });

  // ---------- events ----------
  head.addEventListener('click', () => setOpen(!S.open));
  function setOpen(on) {
    S.open = on;
    head.setAttribute('aria-expanded', String(on));
    body.hidden = !on;
    card.classList.toggle('open', on);
    if (!on && S.picking) stopPick();
    if (!on) hidePicked();
    if (on) { update(true); tick(); } else { S.last = ''; tick(); }
  }
  $('.pr-area').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-v]'); if (!b) return;
    const st = stOf(); st.area = b.dataset.v;
    if (st.area === 'window' && !st.window) { update(); startPick(); return; }
    update();
  });
  $('.pr-pick').addEventListener('click', () => { if (S.picking) { stopPick(); update(); } else startPick(); });
  $('.pr-paper').addEventListener('change', (e) => {
    const st = stOf(); st.paper = e.target.value;
    if (st.paper === 'sheet') { const sh = sheetOf(); st.orient = orientOf(sh.widthMM, sh.heightMM); }
    update();
  });
  $('.pr-orient').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-v]'); if (!b || b.disabled) return;
    stOf().orient = b.dataset.v; update();
  });
  $('.pr-scale').addEventListener('change', (e) => {
    const st = stOf(), v = e.target.value;
    st.wasAuto = false;
    if (v === 'custom') { st.scale = 'n'; st.custom = true; if (!(+st.n > 0)) st.n = 100; update(); const i = $('.pr-n'); i.focus(); i.select(); return; }
    if (/^\d+$/.test(v)) { st.scale = 'n'; st.n = +v; st.custom = false; } else st.scale = v;
    update();
  });
  $('.pr-n').addEventListener('input', (e) => {
    const st = stOf(); const n = parseFloat(String(e.target.value).replace(',', '.'));
    st.n = n > 0 ? n : NaN; st.scale = 'n'; st.custom = true;
    S.plan = safePlan(st); renderSummary(); drawPreview(); S.last = ''; tick();
  });
  const go = (kind) => {
    const p = S.plan;
    if (!p || p.error) { toast('This sheet cannot be printed to scale here.', true); return; }
    if (p.needWindow) { toast('Pick the window first: press Pick a window on the drawing.'); return; }
    if (p.needUnits) { toast('Answer the question about the drawing units first, or choose Fit to paper.'); return; }
    if (p.badScale) { toast('Type the scale number, for example 150 for 1:150.'); return; }
    if (p.noViews || !p.info) { toast('Choose As drawn, Half size or Fit to paper for this part of the sheet.'); return; }
    if (S.picking) stopPick();
    run(kind, p.opts ? { opts: p.opts, tag: tagOf(p) } : null);
  };
  function tagOf(p) {
    const st = stOf();
    const sc = st.scale === 'n' ? '1-' + fmt(+st.n, 2).replace('.', '_') : st.scale === 'fit' ? 'fit' : st.scale === 'half' ? 'half-size' : 'full-size';
    return sc + '_' + (paperName(p.paperWH[0], p.paperWH[1]) || 'paper') + (st.area === 'window' ? '_window' : '');
  }
  $('.pr-pdf').addEventListener('click', () => go('pdfOne'));
  $('.pr-png').addEventListener('click', () => go('png'));
  const onResize = () => { if (rec.closed) { api.destroy(); return; } if (S.open) drawPreview(); };
  window.addEventListener('resize', onResize);
  // the drawing came back on screen (another open drawing was shown meanwhile) or changed size: draw the outline again
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => { if (rec.closed) { api.destroy(); return; } S.last = ''; if (S.open || S.picking) tick(); }) : null;
  if (ro) ro.observe(canvas);
  if (rec.empty) card.querySelectorAll('button, select, input').forEach(b => { b.disabled = true; });

  const api = {
    refresh() { if (S.open) update(true); },
    destroy() {
      if (S.picking) stopPick();
      cancelAnimationFrame(S.raf); S.raf = 0;
      window.removeEventListener('resize', onResize);
      if (ro) ro.disconnect();
      card.remove(); ov.remove(); bar.remove();
    },
    get state() { return S; },
    open: (on = true) => setOpen(on),
  };
  return api;
}
