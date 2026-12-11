// Compare revisions: "Compare with..." on a drawing's sheet opens a chooser (the other revision: an open drawing, a
// recent file or a file from this device; which one is newer; which sheet), then the comparison opens in its own tab:
// the sheet drawn grey where both drawings are the same, green where something is only in the older drawing (Rev A)
// and red where it is only in the newer drawing (Rev B), with a cloud and a number around each area with changes,
// Previous and Next to go from area to area, the list of changes, and a PDF of the comparison.
// The engine does the comparing and drawing (engine.compareSheets, renderCompareToCanvas, exportComparePDF); main.js
// gives this file its tabs and downloads (api). Nothing here changes the drawings or their normal downloads.
import './compare.css';
import { SheetViewer } from './viewer.js';
import { createLoader } from './loader.js';
import { listFiles, getFile } from './history.js';

const svg = (body, cls = 'ico') => `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${body}</svg>`;
const I = {
  cmp: svg('<rect x="3.5" y="3.5" width="10.5" height="13" rx="1.5"/><rect x="10" y="7.5" width="10.5" height="13" rx="1.5"/>'),
  prev: svg('<path d="m14.5 6-6 6 6 6"/>'),
  next: svg('<path d="m9.5 6 6 6-6 6"/>'),
  swap: svg('<path d="M7 7h11l-3.5-3.5M17 17H6l3.5 3.5"/>'),
  x: '<svg class="ico" aria-hidden="true" focusable="false"><use href="#i-x"/></svg>',
  fit: '<svg class="ico" aria-hidden="true" focusable="false"><use href="#i-fit"/></svg>',
  zin: '<svg class="ico" aria-hidden="true" focusable="false"><use href="#i-zoom-in"/></svg>',
  zout: '<svg class="ico" aria-hidden="true" focusable="false"><use href="#i-zoom-out"/></svg>',
  full: '<svg class="ico" aria-hidden="true" focusable="false"><use href="#i-expand"/></svg>',
  pdf: '<svg class="ico" aria-hidden="true" focusable="false"><use href="#i-pdf"/></svg>',
  dl: '<svg class="ico dl-go" aria-hidden="true" focusable="false"><use href="#i-download"/></svg>',
  open: '<svg class="ico" aria-hidden="true" focusable="false"><use href="#i-open"/></svg>',
};
const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sheetLabel = (s, i) => (s && s.name) || ('Sheet ' + (i + 1));
const sheetWords = (s, i) => (s && s.kind === 'model' ? 'Model' : 'layout ' + sheetLabel(s, i));
const safeName = (s) => String(s).replace(/\.(dwg|dxf)$/i, '').replace(/[^\p{L}\p{N} ._-]+/gu, '_').replace(/\s+/g, ' ').trim().slice(0, 60) || 'drawing';
const fmtDate = (t) => { try { return new Date(t).toLocaleDateString(undefined, { dateStyle: 'medium' }); } catch (e) { return ''; } };
const isIOS = typeof navigator !== 'undefined' && (/iPad|iPhone|iPod/.test(navigator.userAgent || '') || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));

// The sheet of the other drawing that goes with sheet `s`: the Model with the Model; a layout with the layout of the
// same name, else the first layout. -1 when there is none.
export function matchingSheet(doc, s) {
  const list = (doc && doc.sheets) || [];
  if (!s) return -1;
  if (s.kind === 'model') return list.findIndex(x => x.kind === 'model');
  const same = list.findIndex(x => x.kind === 'layout' && String(x.name).toLowerCase() === String(s.name).toLowerCase());
  return same >= 0 ? same : list.findIndex(x => x.kind === 'layout');
}
// Which name looks newer: a revision mark in the file name ("R1", "Rev B", "REV-2", "_C02"), compared when both
// names have one. 1: a is newer, -1: b is newer, 0: cannot tell.
export function newerByName(a, b) {
  const rev = (n) => {
    const m = String(n).replace(/\.(dwg|dxf)$/i, '').match(/(?:^|[^A-Za-z0-9])(?:REV(?:ISION)?|R)[\s._-]*([0-9]+|[A-Z])(?![A-Za-z0-9])/i);
    if (!m) return null;
    const v = m[1];
    return /^\d+$/.test(v) ? { n: +v, k: 1 } : { n: v.toUpperCase().charCodeAt(0) - 64, k: 0 };
  };
  const x = rev(a), y = rev(b);
  if (!x || !y || x.k !== y.k || x.n === y.n) return 0;
  return x.n > y.n ? 1 : -1;
}

// ---------- the button on a drawing ----------
export function mountCompare(rec, api) {
  const bar = rec.el.querySelector('.toolbar');
  if (!bar || rec.el.querySelector('.cmp-open')) return null;
  const g = document.createElement('div');
  g.className = 'tool-group cmp-group';
  g.innerHTML = `<button class="btn small cmp-open" type="button" title="See what changed between two revisions of this drawing">${I.cmp}<span>Compare with...</span></button>`;
  bar.appendChild(g);
  g.querySelector('.cmp-open').addEventListener('click', () => { openChooser(rec, api).catch((e) => { console.error(e); api.toast('The comparison could not start. ' + (e && e.message ? e.message : ''), true); }); });
  return { destroy() { g.remove(); } };
}

// ---------- chooser ----------
let chooserOpen = null;
async function openChooser(rec, api) {
  if (!rec.doc) return;
  if (chooserOpen) chooserOpen.close();
  const sheet = rec.doc.sheets[rec.sheetIdx];
  const open = api.docs.filter(d => d !== rec && d.doc && !d.compare && !d.closed);
  let recent = [];
  try { recent = await listFiles(); } catch (e) { recent = []; }
  const openKeys = new Set(api.docs.filter(d => d.bytes).map(d => d.name + '|' + (d.bytes.byteLength || 0)));
  recent = recent.filter(r => !openKeys.has(r.name + '|' + r.size)).slice(0, 8);
  const back = document.createElement('div');
  back.className = 'sheet-back';
  const dlg = document.createElement('div');
  dlg.className = 'cmp-dlg'; dlg.setAttribute('role', 'dialog'); dlg.setAttribute('aria-modal', 'true'); dlg.setAttribute('aria-labelledby', rec.id + '-cmp-t');
  dlg.innerHTML = `<div class="cmp-dlg-head"><span class="dl-ico">${I.cmp}</span><h3 id="${esc(rec.id)}-cmp-t">Compare revisions</h3>
      <button class="btn ghost icon cmp-dlg-x" type="button" aria-label="Close">${I.x}</button></div>
    <p class="cmp-dlg-help">See what changed between two revisions of a drawing. Anything only in the older drawing shows green, anything only in the newer drawing red, and what is the same in both grey.</p>
    <p class="cmp-dlg-this"><span>This drawing</span><strong></strong></p>
    <fieldset class="cmp-f"><legend>Compare it with</legend><div class="cmp-opts" role="radiogroup"></div>
      <button class="btn small cmp-file" type="button">${I.open}<span>Choose a file from this device</span></button>
      <input class="cmp-input" type="file" accept=".dwg,.dxf" hidden></fieldset>
    <fieldset class="cmp-f"><legend>Which one is newer?</legend><div class="cmp-seg" role="radiogroup">
      <button type="button" role="radio" data-v="this">This drawing</button><button type="button" role="radio" data-v="other">The other drawing</button></div></fieldset>
    <label class="cmp-f cmp-sheet-f"><span class="cmp-lbl">Sheet of the other drawing</span><select class="cmp-osheet"></select></label>
    <p class="cmp-dlg-note" role="status" aria-live="polite"></p>
    <div class="cmp-dlg-actions"><button class="btn primary cmp-go" type="button"><span>Compare</span></button><button class="btn cmp-cancel" type="button">Cancel</button></div>`;
  const $ = (s) => dlg.querySelector(s);
  $('.cmp-dlg-this strong').textContent = rec.name + ', ' + sheetWords(sheet, rec.sheetIdx);
  // the choices: open drawings, recent files, a file picked from this device
  const choices = [];
  for (const d of open) choices.push({ kind: 'open', rec: d, name: d.name, sub: 'Open now' });
  for (const r of recent) choices.push({ kind: 'recent', id: r.id, name: r.name, sub: 'Recent file, opened ' + fmtDate(r.date) });
  let pick = choices.length ? 0 : -1, newer = 'this';
  const opts = $('.cmp-opts');
  const drawOpts = () => {
    opts.innerHTML = choices.length ? '' : '<p class="cmp-none">No other drawing is open yet. Choose the other revision from this device.</p>';
    choices.forEach((c, i) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'cmp-opt'; b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(i === pick));
      b.innerHTML = '<span class="cmp-dot" aria-hidden="true"></span><span class="cmp-opt-t"><span class="cmp-opt-n"></span><span class="cmp-opt-s"></span></span>';
      b.querySelector('.cmp-opt-n').textContent = c.name; b.querySelector('.cmp-opt-s').textContent = c.sub;
      b.onclick = () => { pick = i; guessNewer(); drawOpts(); drawSheets(); };
      opts.appendChild(b);
    });
  };
  const seg = [...dlg.querySelectorAll('.cmp-seg button')];
  const drawSeg = () => seg.forEach(b => b.setAttribute('aria-checked', String(b.dataset.v === newer)));
  seg.forEach(b => { b.onclick = () => { newer = b.dataset.v; drawSeg(); }; });
  const guessNewer = () => { const c = choices[pick]; if (!c) return; const g = newerByName(rec.name, c.name); newer = g < 0 ? 'other' : 'this'; drawSeg(); };
  const sel = $('.cmp-osheet');
  const drawSheets = () => {
    const c = choices[pick];
    const f = $('.cmp-sheet-f');
    sel.innerHTML = '';
    if (!c || c.kind !== 'open') { f.hidden = true; return; }
    const doc = c.rec.doc;
    const ok = doc.sheets.map((s, i) => ({ s, i })).filter(x => x.s.kind === sheet.kind);
    f.hidden = sheet.kind === 'model' || ok.length < 2;
    for (const { s, i } of ok) { const o = document.createElement('option'); o.value = String(i); o.textContent = sheetLabel(s, i); sel.appendChild(o); }
    const m = matchingSheet(doc, sheet);
    if (m >= 0) sel.value = String(m);
  };
  const note = (t) => { $('.cmp-dlg-note').textContent = t || ''; };
  drawOpts(); guessNewer(); drawSheets();
  const input = $('.cmp-input');
  if (isIOS) input.removeAttribute('accept');
  $('.cmp-file').onclick = () => input.click();
  input.onchange = async () => {
    const f = input.files && input.files[0];
    input.value = '';
    if (!f) return;
    if (!/\.(dwg|dxf)$/i.test(f.name)) { note(f.name + ' is not an AutoCAD drawing. Choose a file that ends in .dwg or .dxf.'); return; }
    choices.push({ kind: 'file', name: f.name, sub: 'From this device', file: f });
    pick = choices.length - 1; guessNewer(); drawOpts(); drawSheets(); note('');
  };
  const prevFocus = document.activeElement;
  const close = () => { back.remove(); dlg.remove(); document.removeEventListener('keydown', onKey); chooserOpen = null; if (prevFocus && prevFocus.focus) prevFocus.focus({ preventScroll: true }); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  back.onclick = close; $('.cmp-dlg-x').onclick = close; $('.cmp-cancel').onclick = close;
  $('.cmp-go').onclick = async () => {
    const c = choices[pick];
    if (!c) { note('Choose the other revision first.'); return; }
    const go = $('.cmp-go');
    go.disabled = true;
    try {
      let other = c.rec;
      if (!other) {
        note('Opening ' + c.name + '...');
        let bytes, name = c.name;
        if (c.kind === 'recent') { const r = await getFile(c.id); if (!r) throw new Error('That file is no longer stored in this browser.'); bytes = r.bytes; name = r.name; }
        else bytes = await c.file.arrayBuffer();
        other = api.open(name, bytes);
        await waitOpen(other);
        c.kind = 'open'; c.rec = other;
      }
      if (!rec.doc || rec.closed) throw new Error(rec.name + ' was closed.');
      const oi = sheet.kind === 'layout' && !$('.cmp-sheet-f').hidden && sel.value !== '' ? +sel.value : matchingSheet(other.doc, sheet);
      if (oi < 0) throw new Error(other.name + ' has no ' + (sheet.kind === 'model' ? 'Model sheet' : 'layout') + ' to compare with ' + sheetWords(sheet, rec.sheetIdx) + '.');
      const job = newer === 'this' ? { recA: other, ia: oi, recB: rec, ib: rec.sheetIdx } : { recA: rec, ia: rec.sheetIdx, recB: other, ib: oi };
      close();
      startCompare(api, job);
    } catch (e) {
      console.error(e);
      note(e && e.message ? e.message : 'The other drawing could not be opened.');
      go.disabled = false;
    }
  };
  document.body.append(back, dlg);
  chooserOpen = { close };
  ($('.cmp-opt[aria-checked="true"]') || $('.cmp-file')).focus({ preventScroll: true });
}
// A drawing being opened by main.js: resolves when it is open, fails when it could not be opened.
function waitOpen(r) {
  return new Promise((res, rej) => {
    const t0 = Date.now();
    const tick = () => {
      if (r.doc) { res(r); return; }
      const err = r.el && r.el.querySelector('.error');
      if (r.closed || (err && !err.classList.contains('hidden'))) { rej(new Error(r.name + ' could not be opened.')); return; }
      if (Date.now() - t0 > 180000) { rej(new Error(r.name + ' is taking too long to open.')); return; }
      setTimeout(tick, 200);
    };
    tick();
  });
}

// ---------- the comparison tab ----------
const BUSY = `<div class="busy hidden"><div class="busy-card"><div class="busy-head"><p class="busy-text ld-now" role="status" aria-live="polite">Working</p>
  <p class="busy-sub">Big drawings can take a few seconds.</p></div><div class="ld-bar" aria-hidden="true"><span class="ld-fill"><span class="ld-shine"></span></span></div>
  <div class="busy-play"><canvas class="ld-game mini" tabindex="0" role="button" aria-label="Leak game: press Enter to seal a drip while the comparison is made"></canvas>
  <p class="busy-score"><span class="only-mouse">Click</span><span class="only-touch">Tap</span> the drips while you wait. Sealed: <span class="ld-count">0</span></p></div></div></div>`;

function startCompare(api, job) {
  const crec = { id: 'c' + Math.random().toString(36).slice(2, 9), compare: true, doc: null, viewer: null, closed: false, job, res: null, current: 0 };
  crec.name = 'Compare: ' + short(job.recA.name) + ' and ' + short(job.recB.name);
  const el = document.createElement('div');
  el.className = 'panel-inner cmp-panel';
  el.innerHTML = `<div class="viewer-wrap"><div class="work"><div class="view-col">
      <div class="step-head"><h2 class="step-h">Compare revisions</h2><p class="step-hint">Grey: the same in both. Green: only in Rev A, the older drawing. Red: only in Rev B, the newer drawing.</p></div>
      <div class="cmp-revs">
        <p class="cmp-rev"><span class="cmp-key a" aria-hidden="true"></span><span><strong>Rev A, older:</strong> <span class="cmp-na"></span></span></p>
        <p class="cmp-rev"><span class="cmp-key b" aria-hidden="true"></span><span><strong>Rev B, newer:</strong> <span class="cmp-nb"></span></span></p>
        <button class="btn small cmp-swap" type="button" title="Swap which drawing is older">${I.swap}<span>Swap older and newer</span></button>
      </div>
      <div class="toolbar">
        <div class="tool-group zoom-group">
          <button class="btn small fit" type="button" title="Fit the whole sheet in the window">${I.fit}<span>Fit</span></button>
          <button class="btn small icon zout" type="button" title="Zoom out" aria-label="Zoom out">${I.zout}</button>
          <span class="zoom" aria-live="polite">100%</span>
          <button class="btn small icon zin" type="button" title="Zoom in" aria-label="Zoom in">${I.zin}</button>
        </div>
        <div class="tool-group cmp-nav">
          <button class="btn small cmp-prev" type="button" title="Previous area with changes (P)">${I.prev}<span>Previous</span></button>
          <span class="cmp-pos" aria-live="polite"></span>
          <button class="btn small cmp-next" type="button" title="Next area with changes (N)"><span>Next</span>${I.next}</button>
        </div>
      </div>
      <div class="stage">
        <canvas class="view2d" tabindex="0" aria-label="The two drawings on top of each other. Drag to move, scroll to zoom. N goes to the next area with changes, P to the previous one."></canvas>
        <div class="cmp-float"><button class="btn ctl cmp-prev" type="button" aria-label="Previous area with changes">${I.prev}</button><span class="cmp-pos2"></span><button class="btn ctl cmp-next" type="button" aria-label="Next area with changes">${I.next}</button></div>
        <div class="stage-ctl"><button class="btn ctl fit2" type="button" title="Fit the whole sheet on the screen">${I.fit}<span>Fit</span></button>
          <button class="btn ctl full" type="button" title="Full screen" aria-label="Full screen" aria-pressed="false">${I.full}</button></div>
        ${BUSY}
      </div>
      <div class="error hidden" role="alert"></div>
    </div>
    <aside class="dl-col cmp-side" aria-label="What changed">
      <div class="cmp-card cmp-sum" role="status" aria-live="polite"><p class="cmp-big">Comparing</p><p class="cmp-sub"></p></div>
      <ul class="cmp-legend">
        <li><span class="cmp-key same" aria-hidden="true"></span>Same in both</li>
        <li><span class="cmp-key a" aria-hidden="true"></span>Only in Rev A (older)</li>
        <li><span class="cmp-key b" aria-hidden="true"></span>Only in Rev B (newer)</li>
        <li><span class="cmp-key cloud" aria-hidden="true"></span>Cloud and number: an area with changes</li>
      </ul>
      <div class="cmp-card cmp-area" hidden><h3 class="cmp-h"></h3><ul class="cmp-list"></ul></div>
      <div class="cmp-card cmp-layers" hidden><h3 class="cmp-h">Layer changes</h3><p class="cmp-small">Settings of a whole layer that changed. Objects that take them from the layer are not counted as changes.</p><ul class="cmp-list"></ul></div>
      <label class="cmp-f cmp-sheet2"><span class="cmp-lbl">Sheet</span><select class="cmp-sheet"></select></label>
      <button class="btn dl primary cmp-pdf" type="button"><span class="dl-ico">${I.pdf}</span><span class="dl-text"><span class="dl-title">PDF of this comparison</span><span class="dl-help">The sheet in these colours with the clouds and a legend, then the list of changes.</span></span>${I.dl}</button>
      <p class="cmp-how"></p>
      <button class="btn ghost cmp-close" type="button">${I.x}<span>Close the comparison</span></button>
    </aside></div></div>`;
  crec.el = el;
  const $ = (s) => el.querySelector(s);
  const $$ = (s) => [...el.querySelectorAll(s)];
  api.addTab(crec);
  // viewer
  const canvas = $('.view2d');
  const viewer = crec.viewer = new SheetViewer(canvas, {
    getSheetSize: () => (crec.res ? { w: crec.res.frame.w, h: crec.res.frame.h } : { w: 420, h: 297 }),
    render: (cv, v) => {
      if (!crec.res) return Promise.resolve(true);
      const sl = crec.res.kind === 'model' && v.screenLw ? { pxPerMM: v.pxPerMM, fitPxPerMM: v.screenLw.fitPxPerMM, display: false } : null;
      return api.engine().renderCompareToCanvas(crec.res, cv, { pxPerMM: v.pxPerMM, offsetX: v.offsetX, offsetY: v.offsetY, screenLw: sl, current: crec.current || 0 });
    },
    onZoom: (p) => { $('.zoom').textContent = p + '%'; },
  });
  $('.fit').onclick = () => viewer.fit();
  $('.fit2').onclick = () => viewer.fit();
  $('.zin').onclick = () => viewer.zoomBy(1.25);
  $('.zout').onclick = () => viewer.zoomBy(0.8);
  $('.full').onclick = () => api.toggleFull(crec);
  $$('.cmp-prev').forEach(b => { b.onclick = () => step(-1); });
  $$('.cmp-next').forEach(b => { b.onclick = () => step(1); });
  canvas.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const st = 60 * (window.devicePixelRatio || 1), k = e.key;
    if (k === 'ArrowLeft') viewer.panBy(st, 0); else if (k === 'ArrowRight') viewer.panBy(-st, 0);
    else if (k === 'ArrowUp') viewer.panBy(0, st); else if (k === 'ArrowDown') viewer.panBy(0, -st);
    else if (k === '+' || k === '=') viewer.zoomBy(1.25); else if (k === '-' || k === '_') viewer.zoomBy(0.8);
    else if (k === 'f' || k === 'F' || k === '0') viewer.fit();
    else if (k === 'n' || k === 'N') step(1); else if (k === 'p' || k === 'P') step(-1);
    else return;
    e.preventDefault();
  });
  $('.cmp-close').onclick = () => api.close(crec);
  $('.cmp-swap').onclick = () => { const j = crec.job; run({ recA: j.recB, ia: j.ib, recB: j.recA, ib: j.ia }); };
  $('.cmp-sheet').onchange = () => {
    const j = crec.job, ib = +$('.cmp-sheet').value;
    const ia = matchingSheet(j.recA.doc, j.recB.doc.sheets[ib]);
    if (ia < 0) { api.toast(j.recA.name + ' has no matching sheet for ' + sheetLabel(j.recB.doc.sheets[ib], ib) + '.', true); $('.cmp-sheet').value = String(j.ib); return; }
    run({ recA: j.recA, ia, recB: j.recB, ib });
  };
  $('.cmp-pdf').onclick = () => makePdf();

  // ---- busy overlay ----
  let loader = null;
  const busy = (text) => {
    const b = $('.busy');
    const ctl = $$('.view-col button, .cmp-side button, .cmp-side select').filter(x => !x.classList.contains('full') && !x.classList.contains('cmp-close'));
    if (!text) {
      ctl.forEach(x => { x.disabled = false; });
      if (loader) { const l = loader; loader = null; l.finish(); setTimeout(() => { l.destroy(); b.classList.add('hidden'); b.classList.remove('done'); }, 260); }
      syncNav();
      return;
    }
    if (loader) loader.destroy();
    b.classList.remove('hidden', 'done');
    loader = createLoader(b, { mini: true });
    loader.begin(text, 4000);
    ctl.forEach(x => { x.disabled = true; });
  };

  // ---- run a comparison ----
  let runTok = 0;
  async function run(j) {
    const tok = ++runTok;
    for (const r of [j.recA, j.recB]) if (!r.doc || r.closed) { api.toast('Both drawings must stay open to compare them. Open ' + r.name + ' again.', true); return; }
    crec.job = j;
    $('.cmp-na').textContent = j.recA.name + ', ' + sheetWords(j.recA.doc.sheets[j.ia], j.ia);
    $('.cmp-nb').textContent = j.recB.name + ', ' + sheetWords(j.recB.doc.sheets[j.ib], j.ib);
    const ss = $('.cmp-sheet');
    ss.innerHTML = '';
    j.recB.doc.sheets.forEach((s, i) => { const o = document.createElement('option'); o.value = String(i); o.textContent = s.kind === 'model' ? 'Model' : 'Layout: ' + sheetLabel(s, i); ss.appendChild(o); });
    ss.value = String(j.ib);
    $('.error').classList.add('hidden');
    busy('Comparing the drawings');
    const t0 = performance.now();
    let res = null;
    try {
      res = await api.engine().compareSheets(j.recA.doc, j.ia, j.recB.doc, j.ib, {
        onProgress: (p) => { if (loader) loader.progress(p); },
        isCancelled: () => crec.closed || tok !== runTok,
      });
    } catch (e) {
      if (tok !== runTok || crec.closed || (e && e.cancelled)) return;
      console.error(e);
      busy(null);
      const box = $('.error');
      box.textContent = 'The drawings could not be compared. ' + (e && e.message ? e.message : '');
      box.classList.remove('hidden');
      return;
    }
    if (tok !== runTok || crec.closed) return;
    // for whoever reads the browser console while testing (not an error): what was compared and how long it took
    console.debug(`Compared ${j.recA.name} and ${j.recB.name} in ${Math.round(performance.now() - t0)} ms: ${res.counts.changes} changes in ${res.counts.areas} areas, ${res.counts.layers} layer changes`);
    crec.res = res;
    crec.current = 0;
    showResult();
    busy(null);
    viewer.fit();
  }

  // ---- result in the side panel ----
  const kindRgb = (k) => (k === 'removed' ? 'a' : k === 'added' ? 'b' : 'both');
  function showResult() {
    const r = crec.res, c = r.counts;
    $('.cmp-big').textContent = summary(r);
    const parts = [];
    if (c.changed) parts.push(c.changed + ' changed');
    if (c.removed) parts.push(c.removed + ' only in Rev A');
    if (c.added) parts.push(c.added + ' only in Rev B');
    $('.cmp-sub').textContent = c.changes ? parts.join(', ') + '.' : 'The two sheets are the same within ' + r.tolerance.text + '.';
    // layer changes
    const lc = $('.cmp-layers');
    lc.hidden = !r.layerChanges.length;
    const ul = lc.querySelector('.cmp-list');
    ul.innerHTML = '';
    for (const l of r.layerChanges) {
      const li = document.createElement('li');
      li.textContent = 'Layer ' + l.layer + ': ' + (l.text || l.from + ' is now ' + l.to) + ' (' + l.objects + (l.objects === 1 ? ' object' : ' objects') + ' on it).';
      ul.appendChild(li);
    }
    let how = 'Objects count as the same when every point matches within ' + r.tolerance.text + ' (one ten-millionth of the size of the drawings), with the same layer, colour, line type, line weight and text. AutoCAD object numbers (handles) are not used.';
    if (r.shift) {
      const sh = r.shift, mm = (v) => String(+Math.abs(v).toFixed(Math.abs(v) < 10 ? 2 : 1)) + ' mm';
      const parts = [];
      if (Math.abs(sh.dx) > 1e-6) parts.push(mm(sh.dx) + (sh.dx > 0 ? ' to the right' : ' to the left'));
      if (Math.abs(sh.dy) > 1e-6) parts.push(mm(sh.dy) + (sh.dy > 0 ? ' up' : ' down'));
      how += ' The two sheets are placed differently on the page, so Rev A was moved ' + parts.join(' and ') + ' to line up with Rev B.';
    }
    if (r.hiddenLayers.length) how += ' Layers you hid are left out: ' + r.hiddenLayers.slice(0, 12).join(', ') + (r.hiddenLayers.length > 12 ? ' and ' + (r.hiddenLayers.length - 12) + ' more' : '') + '.';
    $('.cmp-how').textContent = how;
    showArea();
  }
  function showArea() {
    const r = crec.res;
    const box = $('.cmp-area');
    if (!r || !r.areas.length) { box.hidden = true; syncNav(); return; }
    box.hidden = false;
    const ar = r.areas[(crec.current || 1) - 1];
    const h = box.querySelector('.cmp-h'), ul = box.querySelector('.cmp-list');
    ul.innerHTML = '';
    if (!crec.current) {
      h.textContent = 'Changes, area by area';
      const li = document.createElement('li'); li.className = 'cmp-small';
      li.textContent = 'Use Next to go from area to area, or pick an area here.';
      ul.appendChild(li);
      r.areas.slice(0, 60).forEach((a) => {
        const b = document.createElement('li');
        b.innerHTML = '<button class="cmp-row" type="button"><span class="cmp-num"></span><span class="cmp-row-t"></span></button>';
        b.querySelector('.cmp-num').textContent = String(a.id);
        b.querySelector('.cmp-row-t').textContent = a.changes.length === 1 ? r.changes[a.changes[0]].what : a.changes.length + ' changes: ' + r.changes[a.changes[0]].what + ' and more';
        b.querySelector('button').onclick = () => go(a.id);
        ul.appendChild(b);
      });
      if (r.areas.length > 60) { const li2 = document.createElement('li'); li2.className = 'cmp-small'; li2.textContent = 'And ' + (r.areas.length - 60) + ' more areas: use Next.'; ul.appendChild(li2); }
    } else {
      h.textContent = 'Area ' + ar.id + ' of ' + r.areas.length + ': ' + (ar.changes.length === 1 ? '1 change' : ar.changes.length + ' changes');
      for (const id of ar.changes.slice(0, 200)) {
        const ch = r.changes[id];
        const li = document.createElement('li');
        li.innerHTML = '<button class="cmp-row" type="button"><span class="cmp-key" aria-hidden="true"></span><span class="cmp-row-t"><span class="cmp-what"></span><span class="cmp-lay"></span></span></button>';
        li.querySelector('.cmp-key').classList.add(kindRgb(ch.kind));
        li.querySelector('.cmp-what').textContent = ch.what;
        li.querySelector('.cmp-lay').textContent = 'Layer ' + ch.layer + (ch.space === 'paper' ? ', on the sheet itself' : '');
        li.querySelector('button').onclick = () => zoomTo(ch.box, 0.6);
        ul.appendChild(li);
      }
      if (ar.changes.length > 200) { const li = document.createElement('li'); li.className = 'cmp-small'; li.textContent = 'And ' + (ar.changes.length - 200) + ' more in this area.'; ul.appendChild(li); }
    }
    syncNav();
  }
  function syncNav() {
    const r = crec.res, n = r ? r.areas.length : 0;
    const t = !r ? '' : !n ? 'No areas with changes' : crec.current ? 'Area ' + crec.current + ' of ' + n : n + (n === 1 ? ' area' : ' areas');
    $('.cmp-pos').textContent = t;
    $('.cmp-pos2').textContent = !r || !n ? '' : crec.current ? crec.current + ' / ' + n : '0 / ' + n;
    const busyNow = !!loader;
    $$('.cmp-prev, .cmp-next').forEach(b => { b.disabled = busyNow || !n; });
    el.classList.toggle('cmp-has-areas', n > 0);
  }
  function step(d) {
    const r = crec.res;
    if (!r || !r.areas.length) return;
    const n = r.areas.length;
    let k = (crec.current || 0) + d;
    if (k < 1) k = n; if (k > n) k = 1;
    go(k);
  }
  function go(k) {
    const r = crec.res;
    crec.current = k;
    showArea();
    const ar = r.areas[k - 1];
    zoomTo(ar.box, 0);
    viewer.schedule(true);
  }
  // show a sheet box (mm, y up) with the cloud and its number around it
  function zoomTo(box, extra) {
    if (!viewer.state || !crec.res) return;
    const H = crec.res.frame.h;
    const w0 = box[2] - box[0], h0 = box[3] - box[1];
    const pad = 2.5 + 0.04 * Math.max(w0, h0) + 6 + (extra || 0) * Math.max(w0, h0);
    const b = [box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad];
    const W = viewer.canvas.width, Hc = viewer.canvas.height, d = viewer.dpr, m = 28 * d;
    const fit = viewer.fitState();
    let s = Math.min((W - 2 * m) / Math.max(b[2] - b[0], 1e-3), (Hc - 2 * m) / Math.max(b[3] - b[1], 1e-3));
    if (fit) s = Math.min(s, fit.s * 80);
    s = Math.max(1e-4, Math.min(s, 4000));
    const cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2;
    viewer.animateTo({ s, x: W / 2 - cx * s, y: Hc / 2 - (H - cy) * s });
  }
  async function makePdf() {
    const r = crec.res;
    if (!r) return;
    busy('Making the PDF');
    try {
      const date = new Date().toLocaleDateString(undefined, { dateStyle: 'medium' });
      const bytes = await api.engine().exportComparePDF(r, { date, isCancelled: () => crec.closed });
      const name = 'Compare_' + safeName(r.names.a) + '_and_' + safeName(r.names.b) + '_' + safeName(r.names.sheetB) + '.pdf';
      busy(null);
      api.deliver(bytes, name, 'application/pdf');
    } catch (e) {
      busy(null);
      if (crec.closed) return;
      console.error(e);
      api.toast('The PDF could not be made. ' + (e && e.message ? e.message : ''), true);
    }
  }
  run(job);
  return crec;
}
const short = (n) => { const s = String(n).replace(/\.(dwg|dxf)$/i, ''); return s.length > 28 ? s.slice(0, 26) + '...' : s; };
function summary(r) {
  const c = r.counts;
  if (!c.changes && !c.layers) return 'No changes found';
  let t = !c.changes ? '' : (c.changes === 1 ? '1 change' : c.changes + ' changes') + (c.areas === 1 ? ' in 1 area' : ' in ' + c.areas + ' areas');
  if (c.layers) t += (t ? ', ' : '') + (c.layers === 1 ? '1 layer change' : c.layers + ' layer changes');
  return t;
}
