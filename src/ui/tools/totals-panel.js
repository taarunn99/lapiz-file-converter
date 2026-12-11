// Quantities (the second view of the Layers panel): for one layer or a set of ticked layers, on this sheet or in the
// whole drawing, how many objects there are and their real lengths and areas, the way AutoCAD users get them with
// Quick Select and the Properties palette (several filled areas selected show "Cumulative Area"):
// - Lines and curves: lines, arcs, polylines, circles, ellipses and splines, open ones by length, closed ones by
//   perimeter;
// - Closed outlines: their area; Filled areas (hatches): their area with islands taken away;
// - an outline that crosses itself has no area (as in AutoCAD): it is left out and counted as "no area";
// - symbols are taken apart (their lines count on the layers they are drawn with); hidden layers are left out
//   unless "Count hidden layers too" is ticked.
// Big numbers are metres and m2 to 2 decimals (as the Measure tool shows them), the exact value in the drawing's
// units underneath. Any quantity can go into the Measure takeoff list as an item, for example "Waterproofing
// membrane: 412.36 m2" from the filled areas on the layer A-WATERPROOF. The numbers come from engine.layerTotals.
import { esc, fmtNum, cssColor, saveBlob } from './util.js';
import { iconHTML } from './icons.js';
import { layerLabel } from '../../core/catalog/names.js';
import { lengthParts, areaParts, luprecOf, unitsFor } from './measure/calc.js';
import { addTakeoffItem, takeoffChoices } from './measure.js';
import './totals.css';

const KIND_ORDER = ['line', 'polyline', 'arc', 'circle', 'ellipse', 'spline', 'hatch', 'solid', 'region', 'symbol', 'text', 'dimension', 'leader', 'table', 'point', 'other'];
const KIND_WORDS = {
  line: ['line', 'lines'], polyline: ['polyline', 'polylines'], arc: ['arc', 'arcs'], circle: ['circle', 'circles'], ellipse: ['ellipse', 'ellipses'],
  spline: ['curve (spline)', 'curves (splines)'], hatch: ['filled area (hatch)', 'filled areas (hatches)'], solid: ['filled shape', 'filled shapes'],
  region: ['region or 3D object', 'regions and 3D objects'], symbol: ['symbol (block)', 'symbols (blocks)'], text: ['text', 'texts'],
  dimension: ['dimension', 'dimensions'], leader: ['leader', 'leaders'], table: ['table', 'tables'], point: ['point', 'points'], other: ['other object', 'other objects'],
};
const kw = (k, n) => (KIND_WORDS[k] || [k, k])[n === 1 ? 0 : 1];
const plural = (n, one, many) => `${fmtNum(n, 0)} ${n === 1 ? one : many}`;
const sheetName = (ctx, i) => { const s = ctx.doc.sheets[i]; return s ? (s.name || (s.kind === 'model' ? 'Model' : 'Sheet ' + (i + 1))) : 'Sheet ' + (i + 1); };
const isModelSheet = (ctx) => { const s = ctx.doc.sheets[ctx.sheetIdx]; return !s || s.kind === 'model'; };

// per drawing state of this view
const T = new WeakMap();
const tst = (ctx) => { let t = T.get(ctx); if (!t) { t = { scope: 'sheet', hidden: false, sel: new Set(), open: null, form: null, res: null, resKey: '', busy: null }; T.set(ctx, t); } return t; };
const canTotals = (ctx) => typeof ctx.engine.layerTotals === 'function' && typeof ctx.engine.sumTotals === 'function';

function optionsOf(ctx) {
  const t = tst(ctx);
  return t.scope === 'all' ? { scope: 'all', sheetIdx: null, includeHidden: t.hidden } : { scope: 'sheet', sheetIdx: ctx.sheetIdx, includeHidden: t.hidden };
}
async function results(ctx, version, onProgress) {
  const t = tst(ctx);
  const o = optionsOf(ctx);
  const key = [o.scope, o.sheetIdx, o.includeHidden, version].join('|');
  if (t.res && t.resKey === key) return t.res;
  const r = await ctx.engine.layerTotals(ctx.doc, { ...o, onProgress });
  t.res = r; t.resKey = key;
  return r;
}

// What a sum shows: [{ id, label, value, unit, parts, count, note, add }]
function quantities(ctx, sum, space) {
  const units = space === 'paper' ? null : unitsFor('model', ctx.doc.units, null);
  const lp = luprecOf(ctx.doc);
  const out = [];
  const lenKinds = ['line', 'polyline', 'arc', 'circle', 'ellipse', 'spline'].filter(k => sum.kinds[k] && sum.kinds[k].lengthN);
  const show = (v, area) => {
    if (space === 'paper') { const s = fmtNum(v, 2) + (area ? ' mm² on paper' : ' mm on paper'); return { big: s, exact: '' }; }
    const p = area ? areaParts(v, units, lp) : lengthParts(v, units, lp);
    return { big: (area ? p.m2 : p.m) || p.drawing, exact: (area ? p.m2 : p.m) ? p.drawing : '' };
  };
  if (sum.lengthN) {
    const sh = show(sum.length, false);
    out.push({ id: 'length', label: 'Lines and curves', what: 'length', ...sh, count: lenKinds.map(k => plural(sum.kinds[k].lengthN, kw(k, 1), kw(k, 2))).join(', '), unit: 'm', value: sum.length,
      approx: lenKinds.some(k => sum.kinds[k].approx), word: 'Lines' });
  }
  if (sum.outlineN) {
    const sh = show(sum.outlineArea, true);
    const ok = ['polyline', 'circle', 'ellipse', 'spline'].filter(k => sum.kinds[k] && sum.kinds[k].areaN);
    out.push({ id: 'outline', label: 'Closed outlines', what: 'area', ...sh, count: ok.map(k => plural(sum.kinds[k].areaN, 'closed ' + kw(k, 1), 'closed ' + kw(k, 2))).join(', '), unit: 'm2', value: sum.outlineArea,
      approx: ok.some(k => sum.kinds[k].approx), word: 'Closed outlines' });
  }
  if (sum.hatchN) {
    const sh = show(sum.hatchArea, true);
    out.push({ id: 'hatch', label: 'Filled areas (hatches)', what: 'area', ...sh, count: plural(sum.hatchN, 'filled area', 'filled areas') + ', islands taken away', unit: 'm2', value: sum.hatchArea,
      approx: !!(sum.kinds.hatch && sum.kinds.hatch.approx), word: 'Filled areas' });
  }
  return out;
}

function sumHTML(ctx, sum, space, title, canAdd) {
  const q = quantities(ctx, sum, space);
  let h = `<div class="tq-sum">${title ? `<p class="tq-sum-h">${title}</p>` : ''}<p class="tq-objs">${plural(sum.objects, 'object', 'objects')}${space === 'paper' ? ' on the sheet itself (paper)' : ''}</p>`;
  if (!q.length) h += `<p class="tp-note">No lines, curves, closed outlines or filled areas${space === 'paper' ? '' : ' here'}.</p>`;
  for (const x of q) {
    h += `<div class="tq-q" data-q="${x.id}"><div class="tq-q-t"><span class="tq-q-l">${esc(x.label)}</span><span class="tq-q-c">${esc(x.count)}</span></div>
      <div class="tq-q-v"><b>${esc(x.big)}</b>${x.exact ? `<span class="tq-q-x" title="Exact value in the drawing's units">${esc(x.exact)}</span>` : ''}${x.approx ? '<span class="tq-q-a">Curves worked out numerically</span>' : ''}</div>
      ${canAdd && space !== 'paper' ? `<button type="button" class="btn small ghost tq-add" data-q="${x.id}" title="Add this ${x.what} to the takeoff list in Measure">${iconHTML('table')}<span>Add to takeoff</span></button>` : ''}</div>`;
  }
  const notes = [];
  if (sum.outlineNoArea) notes.push(`${plural(sum.outlineNoArea, 'closed outline crosses', 'closed outlines cross')} or touches itself: no area (as in AutoCAD), left out of the area.`);
  if (sum.hatchNoArea) notes.push(`${plural(sum.hatchNoArea, 'filled area has', 'filled areas have')} a boundary that crosses or touches itself: no area (as in AutoCAD), left out.`);
  if (sum.partial) notes.push(`${plural(sum.partial, 'object is', 'objects are')} only partly inside the views of this sheet; ${sum.partial === 1 ? 'it is' : 'they are'} counted whole.`);
  for (const n of notes) h += `<p class="tp-note warn">${iconHTML('info')} ${esc(n)}</p>`;
  h += '</div>';
  return h;
}
function kindsHTML(ctx, sum, space) {
  const units = space === 'paper' ? null : unitsFor('model', ctx.doc.units, null);
  const lp = luprecOf(ctx.doc);
  const rows = KIND_ORDER.filter(k => sum.kinds[k] && sum.kinds[k].n);
  if (!rows.length) return '';
  const fmtL = (v) => (space === 'paper' ? fmtNum(v, 2) + ' mm' : (lengthParts(v, units, lp).m || lengthParts(v, units, lp).drawing));
  const fmtA = (v) => (space === 'paper' ? fmtNum(v, 2) + ' mm²' : (areaParts(v, units, lp).m2 || areaParts(v, units, lp).drawing));
  return `<table class="tq-kinds"><thead><tr><th>Kind</th><th>Count</th><th>Length</th><th>Area</th></tr></thead><tbody>${rows.map(k => {
    const K = sum.kinds[k];
    const len = K.lengthN ? fmtL(K.length) : '';
    const area = K.areaN ? fmtA(K.area) + (K.areaN < K.n ? ` (${fmtNum(K.areaN, 0)} closed)` : '') : '';
    const extra = K.noArea ? `<span class="tq-k-n">${fmtNum(K.noArea, 0)} with no area</span>` : '';
    return `<tr><td>${esc(kw(k, 2).replace(/^./, c => c.toUpperCase()))}</td><td>${fmtNum(K.n, 0)}</td><td>${esc(len)}</td><td>${esc(area)}${extra}</td></tr>`;
  }).join('')}</tbody></table>`;
}

// The small form to name the item and pick its category before it goes into the takeoff list.
async function formHTML(ctx, f) {
  let ch = { categories: [{ name: 'Other' }], last: 'Other' };
  try { ch = await takeoffChoices(ctx); } catch (e) { console.error(e); }
  if (!f.category) f.category = ch.last;
  return `<div class="tq-form" role="group" aria-label="Add to the takeoff list">
    <p class="tq-form-h">Add to the takeoff list: <b>${esc(f.big)}</b></p>
    <label class="tq-f"><span>Name</span><input type="text" class="tq-name" value="${esc(f.name)}" maxlength="80" autocomplete="off"></label>
    <label class="tq-f"><span>Category</span><select class="tq-cat">${ch.categories.map(c => `<option${c.name === f.category ? ' selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>
    <div class="tp-row-actions"><button type="button" class="btn small primary tq-ok">${iconHTML('table')}<span>Add</span></button><button type="button" class="btn small ghost tq-cancel"><span>Cancel</span></button></div></div>`;
}

export function totalsView(box, ctx, deps) {
  const t = tst(ctx);
  if (!canTotals(ctx)) { box.innerHTML = '<div class="tp-empty"><strong>Quantities are not ready in this version</strong><span>Please check again after the next update.</span></div>'; return () => {}; }
  const model = isModelSheet(ctx);
  box.innerHTML = `
    <div class="tp-seg tq-scope" role="group" aria-label="Where to count"><button type="button" data-s="sheet">${model ? 'Model' : 'This sheet'}</button><button type="button" data-s="all">Whole drawing</button></div>
    <p class="tp-note tq-scope-note"></p>
    <label class="ly-dl tq-hid"><input type="checkbox"><span>Count hidden layers too</span></label>
    <label class="tp-search">${iconHTML('search')}<input type="search" placeholder="Search layers, for example wall or water" aria-label="Search layers" autocomplete="off" spellcheck="false"></label>
    <div class="tq-selbox" aria-live="polite"></div>
    <div class="bk-bar"><p class="tp-count-line tq-count" role="status" aria-live="polite"></p>
      <div class="bk-exp"><button class="btn small tq-xlsx" type="button">${iconHTML('table')}<span>Excel</span></button><button class="btn small ghost tq-csv" type="button"><span>CSV</span></button></div></div>
    <ul class="tp-list tq-list" aria-label="Quantities by layer"></ul>`;
  const list = box.querySelector('.tq-list'), count = box.querySelector('.tq-count'), selBox = box.querySelector('.tq-selbox');
  const input = box.querySelector('input[type="search"]'), hid = box.querySelector('.tq-hid input');
  input.value = deps.query();
  hid.checked = t.hidden;
  let res = null, shown = [], alive = true;
  const scopeText = () => (t.scope === 'all' ? 'The Model and the paper of every sheet. Objects on the paper (title block, notes) are listed apart: their sizes are paper millimetres.'
    : model ? 'Everything in the Model.' : `What the sheet ${sheetName(ctx, ctx.sheetIdx)} shows: the Model through its views (each object once, also when two views show it) and the sheet's own paper, listed apart.`);
  const layerName = (n) => layerLabel(n).own;
  const setName = (names) => (names.length === 1 ? 'layer ' + layerName(names[0]) : names.length + ' layers');

  const draw = async () => {
    box.querySelectorAll('.tq-scope button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.s === t.scope)));
    box.querySelector('.tq-scope-note').textContent = scopeText();
    if (!res) {
      count.textContent = 'Adding up, one moment';
      list.innerHTML = '<li class="tp-empty"><strong>Adding up the drawing</strong><span class="tq-prog">Measuring every line and area on the layers, one moment.</span></li>';
      selBox.innerHTML = '';
      box.querySelector('.bk-exp').hidden = true;
      try { res = await results(ctx, deps.version(), () => { const e = list.querySelector('.tq-prog'); if (e) e.textContent = 'Measuring every line and area on the layers, one moment...'; }); }
      catch (e) { console.error(e); if (alive) list.innerHTML = '<li class="tp-empty"><strong>The quantities could not be worked out</strong><span>Please try again.</span></li>'; return; }
      if (!alive) return;
    }
    const all = deps.layers();
    const q = deps.query().trim().toLowerCase();
    const rowsOf = (L) => res.layers[L.name] || null;
    shown = all.filter(L => (!q || layerName(L.name).toLowerCase().includes(q)) && rowsOf(L));
    const hiddenNoCount = all.filter(L => !rowsOf(L) && !deps.isVisible(L)).length;
    const counted = all.filter(L => rowsOf(L)).length;
    count.textContent = `${plural(counted, 'layer has', 'layers have')} objects here${q ? `, ${fmtNum(shown.length, 0)} match` : ''}${!t.hidden && hiddenNoCount ? `. ${plural(hiddenNoCount, 'hidden layer is', 'hidden layers are')} not counted` : ''}`;
    box.querySelector('.bk-exp').hidden = !counted;
    // the ticked layers, added up
    const sel = [...t.sel].filter(n => res.layers[n]);
    if (sel.length) {
      const sm = ctx.engine.sumTotals(res, sel, 'model'), sp = ctx.engine.sumTotals(res, sel, 'paper');
      selBox.innerHTML = `<div class="tq-sel"><div class="tq-sel-h"><strong>${esc(sel.length === 1 ? 'Ticked: ' + layerName(sel[0]) : `Ticked: ${sel.length} layers added up`)}</strong>
        <button type="button" class="btn small ghost tq-clear">${iconHTML('reset')}<span>Clear ticks</span></button></div>
        ${sm.objects ? sumHTML(ctx, sm, 'model', '', true) : ''}${sp.objects ? sumHTML(ctx, sp, 'paper', 'On the sheet itself (paper)', false) : ''}
        ${t.form && t.form.set === 'sel' ? '<div class="tq-form-slot"></div>' : ''}</div>`;
    } else selBox.innerHTML = shown.length ? `<p class="tp-note">Tick layers to add them up${q && shown.length > 1 ? ', or <button type="button" class="ms-link tq-tickall">tick all ' + fmtNum(shown.length, 0) + ' that match</button>' : ''}. Tap a layer's name to see its numbers by kind.</p>` : '';
    if (!shown.length) {
      list.innerHTML = `<li class="tp-empty"><strong>${q ? `No layer named like “${esc(deps.query())}” has objects here` : 'Nothing to count here'}</strong>${!t.hidden && hiddenNoCount ? '<span>Hidden layers are not counted. Tick “Count hidden layers too”.</span>' : ''}</li>`;
      return finishForm();
    }
    let html = '';
    for (const L of shown) {
      const m = ctx.engine.sumTotals(res, [L.name], 'model'), p = ctx.engine.sumTotals(res, [L.name], 'paper');
      const ticked = t.sel.has(L.name), open = t.open === L.name;
      const bits = [];
      const units = unitsFor('model', ctx.doc.units, null), lp = luprecOf(ctx.doc);
      if (m.lengthN) { const x = lengthParts(m.length, units, lp); bits.push(x.m || x.drawing); }
      if (m.hatchN) { const x = areaParts(m.hatchArea, units, lp); bits.push('filled ' + (x.m2 || x.drawing)); }
      if (m.outlineN) { const x = areaParts(m.outlineArea, units, lp); bits.push('outlines ' + (x.m2 || x.drawing)); }
      const objs = m.objects + p.objects;
      const sub = [plural(objs, 'object', 'objects'), ...bits].join(' · ');
      const vis = deps.isVisible(L);
      html += `<li class="tq-row${open ? ' open' : ''}${ticked ? ' on' : ''}" data-name="${esc(L.name)}">
        <div class="tq-main"><label class="tq-tick" title="Tick to add this layer to the sum"><input type="checkbox"${ticked ? ' checked' : ''} aria-label="Tick layer ${esc(layerName(L.name))}"></label>
        <span class="tp-swatch" data-css="background:${cssColor(L.rgb)}"></span>
        <button type="button" class="tq-name" aria-expanded="${open}" title="${esc(L.name)}"><span class="tq-n">${esc(layerName(L.name))}</span><span class="tq-sub">${esc(sub)}</span>${!vis ? '<span class="ly-note">Hidden layer, counted because you asked</span>' : ''}</button></div>`;
      if (open) {
        html += '<div class="tq-det">';
        if (m.objects) html += sumHTML(ctx, m, 'model', '', true) + kindsHTML(ctx, m, 'model');
        if (p.objects) html += sumHTML(ctx, p, 'paper', 'On the sheet itself (paper)', false) + kindsHTML(ctx, p, 'paper');
        if (t.form && t.form.set === L.name) html += '<div class="tq-form-slot"></div>';
        html += '</div>';
      }
      html += '</li>';
    }
    list.innerHTML = html;
    finishForm();
  };
  async function finishForm() {
    const slot = box.querySelector('.tq-form-slot');
    if (!slot || !t.form) return;
    slot.innerHTML = await formHTML(ctx, t.form);
    const nm = slot.querySelector('.tq-name');
    if (nm && !ctx.isPhone) nm.focus({ preventScroll: true });
    if (nm) nm.select();
    slot.scrollIntoView({ block: 'nearest' });
  }
  const openForm = (set, qid) => {
    const names = set === 'sel' ? [...t.sel].filter(n => res.layers[n]) : [set];
    const sum = ctx.engine.sumTotals(res, names, 'model');
    const x = quantities(ctx, sum, 'model').find(y => y.id === qid);
    if (!x) return;
    t.form = { set, qid, names, value: x.value, unit: x.unit, big: x.big, exact: !x.approx, name: `${x.word} on ${setName(names)}`, category: null,
      note: `From Layers, Quantities: ${x.count} on ${names.length === 1 ? 'layer ' + names[0] : names.length + ' layers (' + names.join(', ') + ')'}, ${t.scope === 'all' ? 'whole drawing' : model ? 'Model' : 'sheet ' + sheetName(ctx, ctx.sheetIdx)}${t.hidden ? ', hidden layers counted' : ''}` };
    draw();
  };
  box.addEventListener('click', async (e) => {
    const sc = e.target.closest('.tq-scope button');
    if (sc) { if (t.scope !== sc.dataset.s) { t.scope = sc.dataset.s; t.form = null; res = null; draw(); } return; }
    if (e.target.closest('.tq-clear')) { t.sel.clear(); t.form = null; draw(); return; }
    if (e.target.closest('.tq-tickall')) { for (const L of shown) t.sel.add(L.name); draw(); return; }
    const add = e.target.closest('.tq-add');
    if (add) { const row = add.closest('.tq-row'); openForm(row ? row.dataset.name : 'sel', add.dataset.q); return; }
    if (e.target.closest('.tq-cancel')) { t.form = null; draw(); return; }
    if (e.target.closest('.tq-ok')) {
      const f = t.form; if (!f) return;
      const slot = box.querySelector('.tq-form');
      const name = slot.querySelector('.tq-name').value.trim() || f.name, cat = slot.querySelector('.tq-cat').value;
      const r = await addTakeoffItem(ctx, { name, category: cat, unit: f.unit, value: f.value, space: 'model', sheetIdx: ctx.sheetIdx, scaleText: t.scope === 'all' ? 'Whole drawing' : '', note: f.note, exact: f.exact });
      if (!r.ok) { ctx.ui.toast(r.message, true); return; }
      t.form = null;
      ctx.ui.toast(`Added to the takeoff list in Measure: ${name}, ${f.big}.`, false, 'ok');
      draw();
      return;
    }
    const nm = e.target.closest('.tq-name');
    if (nm && !e.target.closest('.tq-form')) { const row = nm.closest('.tq-row'); t.open = t.open === row.dataset.name ? null : row.dataset.name; if (t.form && t.form.set !== 'sel') t.form = null; draw(); }
  });
  box.addEventListener('change', (e) => {
    if (e.target === hid) { t.hidden = hid.checked; t.form = null; res = null; draw(); return; }
    const tick = e.target.closest('.tq-tick input');
    if (tick) { const n = tick.closest('.tq-row').dataset.name; if (tick.checked) t.sel.add(n); else t.sel.delete(n); if (t.form && t.form.set === 'sel') t.form = null; draw(); }
  });
  box.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.classList.contains('tq-name') && e.target.tagName === 'INPUT') { e.preventDefault(); const ok = box.querySelector('.tq-ok'); if (ok) ok.click(); } });
  input.addEventListener('input', () => { deps.setQuery(input.value); draw(); });
  const exportIt = async (kind) => {
    if (!res) return;
    const units = unitsFor('model', ctx.doc.units, null);
    const u = units.toMeters ? units.name : 'units';
    const k = units.toMeters || null;
    const head = ['Layer', 'Space', 'Objects', 'Length (m)', `Length (${u})`, 'Closed outlines', 'Outline area (m2)', `Outline area (${u}2)`, 'Filled areas', 'Filled area (m2)', `Filled area (${u}2)`, 'No area (crosses itself)', 'Partly outside the views'];
    const rows = [head];
    const kinds = [['Layer', 'Space', 'Kind', 'Count', `Length (${u})`, `Area (${u}2)`, 'Closed', 'No area']];
    for (const L of deps.layers()) {
      for (const sp of ['model', 'paper']) {
        const a = res.layers[L.name] && res.layers[L.name][sp];
        if (!a) continue;
        const s = ctx.engine.sumTotals(res, [L.name], sp);
        const paper = sp === 'paper';
        rows.push([L.name, paper ? 'Paper (mm)' : 'Model', s.objects, paper || !k ? '' : s.length * k, s.length, s.outlineN, paper || !k ? '' : s.outlineArea * k * k, s.outlineArea, s.hatchN, paper || !k ? '' : s.hatchArea * k * k, s.hatchArea, s.noArea, s.partial]);
        for (const kd of KIND_ORDER) { const K = s.kinds[kd]; if (K && K.n) kinds.push([L.name, paper ? 'Paper (mm)' : 'Model', kw(kd, 2), K.n, K.lengthN ? K.length : '', K.areaN ? K.area : '', K.closed, K.noArea]); }
      }
    }
    const base = String(ctx.doc.name || 'drawing').replace(/\.(dwg|dxf)$/i, '').replace(/[^\p{L}\p{N} ._-]+/gu, '_').slice(0, 80) + '_quantities_' + (t.scope === 'all' ? 'whole-drawing' : model ? 'model' : sheetName(ctx, ctx.sheetIdx).replace(/[^\p{L}\p{N}._-]+/gu, '_'));
    try {
      const X = await import('./xlsx.js');
      if (kind === 'csv') { saveBlob(new Blob([X.makeCsv([...rows, [], ...kinds])], { type: 'text/csv;charset=utf-8' }), base + '.csv'); ctx.ui.toast('Downloaded ' + base + '.csv. Look in your Downloads folder.', false, 'ok'); }
      else { saveBlob(new Blob([X.makeXlsx([{ name: 'By layer', rows }, { name: 'By kind', rows: kinds }])], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), base + '.xlsx'); ctx.ui.toast('Downloaded ' + base + '.xlsx. Look in your Downloads folder.', false, 'ok'); }
    } catch (err) { console.error(err); ctx.ui.toast('The table could not be saved. ' + (err && err.message ? err.message : ''), true); }
  };
  box.querySelector('.tq-xlsx').onclick = () => exportIt('xlsx');
  box.querySelector('.tq-csv').onclick = () => exportIt('csv');
  // the layers shown changed (hidden layers are not counted): add up again
  const refresh = () => { res = null; t.form = null; draw(); };
  draw();
  return { refresh, cleanup: () => { alive = false; } };
}
