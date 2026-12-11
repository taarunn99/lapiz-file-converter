// Symbols (blocks): how many of each symbol the drawing has, such as floor drains, doors or light fittings. The
// first view counts like AutoCAD's COUNT command (symbols in the Model, including symbols inside symbols);
// "This sheet" counts what one sheet shows and "Whole drawing" adds up every sheet. Open a symbol to see its values
// (for example door numbers) with their counts, and show where it is on the sheet. Export the table to Excel.
import { esc, el, fmtNum, saveBlob } from './util.js';
import { iconHTML } from './icons.js';
import { layersVersion } from './layers.js';

const S = new WeakMap();
const st = (ctx) => { let s = S.get(ctx); if (!s) { s = { scope: 'count', q: '', open: null, cache: new Map(), marks: null, markName: null }; S.set(ctx, s); } return s; };
const can = (ctx) => typeof ctx.engine.countBlocks === 'function';
const modelIdx = (ctx) => Math.max(0, ctx.doc.sheets.findIndex(s => s.kind === 'model'));
const sheetName = (ctx, i) => { const s = ctx.doc.sheets[i]; return s ? (s.name || 'Sheet ' + (i + 1)) : 'Sheet ' + (i + 1); };

function scopes(ctx) {
  const m = modelIdx(ctx);
  const out = [{ id: 'count', label: 'Model', sheetIdx: m, note: 'Counted like AutoCAD COUNT: symbols in the Model, including symbols inside other symbols.' }];
  if (ctx.sheetIdx !== m) out.push({ id: 'sheet', label: 'This sheet', sheetIdx: ctx.sheetIdx, note: `What the sheet ${sheetName(ctx, ctx.sheetIdx)} shows, counted once per place it appears. This can differ from AutoCAD COUNT.` });
  out.push({ id: 'all', label: 'Whole drawing', sheetIdx: null, note: 'Every symbol in the file, in the Model and on the sheets. This can differ from AutoCAD COUNT.' });
  return out;
}
async function counts(ctx, sc) {
  const s = st(ctx);
  const key = sc.id + '|' + sc.sheetIdx + '|' + layersVersion(ctx);
  if (!s.cache.has(key)) {
    let r = [];
    // the AutoCAD COUNT view counts only symbols that can be seen
    try { r = await ctx.engine.countBlocks(ctx.doc, { sheetIdx: sc.sheetIdx, visibleOnly: sc.id === 'count' }) || []; } catch (e) { console.error(e); }
    s.cache.set(key, r.filter(b => b && b.count > 0).sort((a, b) => b.count - a.count || String(a.displayName || a.name).localeCompare(String(b.displayName || b.name))));
  }
  return s.cache.get(key);
}

// Where a symbol is on the current sheet: from the engine (b.instances) or found with the query index.
async function findMarks(ctx, b) {
  const s = st(ctx);
  if (b.instances && b.instances[ctx.sheetIdx]) return b.instances[ctx.sheetIdx].map(p => ({ box: p.rect || { x0: p.xmm - 2, y0: p.ymm - 2, x1: p.xmm + 2, y1: p.ymm + 2 } }));
  if (typeof ctx.engine.getQueryIndex !== 'function') return null;
  const ix = await ctx.engine.getQueryIndex(ctx.doc, ctx.sheetIdx, {});
  const sh = ctx.sheet;
  const W = sh ? sh.widthMM : 1000, H = sh ? sh.heightMM : 1000;
  let hits = [];
  try { hits = ix.hitTest(W / 2, H / 2, Math.hypot(W, H), { limit: 2e6 }) || []; } catch (e) { console.error(e); return null; }
  const names = new Set([b.name, b.displayName].filter(Boolean));
  const groups = new Map();
  let k = 0;
  for (const h of hits) {
    if ((++k & 1023) === 0) await new Promise(r => setTimeout(r, 0));
    let info = null;
    try { info = ix.info(h.id); } catch (e) { continue; }
    if (!info) continue;
    // the outermost insert of this symbol that the object belongs to
    let key = null;
    if (info.type === 'INSERT' && info.insert && names.has(info.insert.name)) key = info.handle || h.id;
    else if (info.insert && names.has(info.insert.name)) key = info.insert.handle || info.insert.name + '@' + h.id;
    else if (info.blockPath) { const bp = info.blockPath.find(p => names.has(p.name)); if (bp) key = bp.handle || bp.name; }
    if (key == null) continue;
    // one insert can be seen through several views: keep them apart
    key += '|' + (info.viewportId == null ? '' : info.viewportId);
    let g = groups.get(key);
    if (!g) { g = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }; groups.set(key, g); }
    for (const pl of ix.outline(h.id) || []) for (const p of pl) { g.x0 = Math.min(g.x0, p[0]); g.y0 = Math.min(g.y0, p[1]); g.x1 = Math.max(g.x1, p[0]); g.y1 = Math.max(g.y1, p[1]); }
  }
  s.markInfo = null;
  return [...groups.values()].filter(g => isFinite(g.x0)).map(box => ({ box }));
}

function exportRows(ctx, sc, list) {
  const perSheet = sc.sheetIdx == null;
  const sheetIdxs = perSheet ? [...new Set(list.flatMap(b => Object.keys(b.bySheet || {}).map(Number)))].sort((a, b) => a - b) : [];
  const head = ['Symbol (block)', 'Count', ...sheetIdxs.map(i => sheetName(ctx, i)), 'Layers'];
  const rows = [head, ...list.map(b => [b.displayName || b.name, b.count, ...sheetIdxs.map(i => (b.bySheet && b.bySheet[i]) || 0), (b.layers || []).join(', ')])];
  rows.push(['Total', list.reduce((a, b) => a + b.count, 0)]);
  const vals = [['Symbol (block)', 'Value name', 'Value', 'Count']];
  for (const b of list) for (const [tag, m] of Object.entries(b.attributes || {})) for (const [v, n] of Object.entries(m).sort((a, c) => c[1] - a[1])) vals.push([b.displayName || b.name, tag, v, n]);
  return { rows, vals };
}

export default {
  id: 'blocks', label: 'Symbols', icon: 'tool-blocks', key: 'b', kind: 'panel',
  hint: 'Count symbols (blocks) such as drains, doors and fittings',
  panelHint: 'Symbols (blocks) are shapes drawn once and used many times, such as a floor drain or a door.',
  panel(box, ctx) {
    const s = st(ctx);
    s.box = box;
    if (!can(ctx)) {
      box.innerHTML = '<div class="tp-empty">' + iconHTML('tool-blocks') + '<strong>Counting symbols is not ready in this version</strong><span>Please check again after the next update.</span></div>';
      return () => { s.box = null; };
    }
    const scs = scopes(ctx);
    if (!scs.find(x => x.id === s.scope)) s.scope = 'count';
    box.innerHTML = `
      <div class="tp-seg" role="group" aria-label="What to count">${scs.map(x => `<button type="button" data-scope="${x.id}" aria-pressed="${x.id === s.scope}">${esc(x.label)}</button>`).join('')}</div>
      <p class="tp-note bk-note"></p>
      <label class="tp-search">${iconHTML('search')}<input type="search" placeholder="Search symbols" aria-label="Search symbols" autocomplete="off" spellcheck="false"></label>
      <div class="bk-bar"><p class="tp-count-line bk-count" role="status" aria-live="polite"></p>
        <div class="bk-exp"><button class="btn small bk-xlsx" type="button">${iconHTML('table')}<span>Excel</span></button><button class="btn small ghost bk-csv" type="button"><span>CSV</span></button></div></div>
      <ul class="tp-list bk-list" aria-label="Symbols"></ul>`;
    const list = box.querySelector('.bk-list'), count = box.querySelector('.bk-count'), input = box.querySelector('input');
    input.value = s.q;
    let current = [];
    const draw = async () => {
      const sc = scs.find(x => x.id === s.scope);
      box.querySelector('.bk-note').textContent = sc.note;
      count.textContent = 'Counting...';
      const all = await counts(ctx, sc);
      if (s.box !== box) return;
      const q = s.q.trim().toLowerCase();
      current = q ? all.filter(b => String(b.displayName || b.name).toLowerCase().includes(q)) : all;
      const total = all.reduce((a, b) => a + b.count, 0);
      count.textContent = all.length ? `${fmtNum(all.length, 0)} kinds, ${fmtNum(total, 0)} in total${q ? `. ${current.length} match` : ''}` : '';
      box.querySelector('.bk-exp').hidden = !all.length;
      if (!all.length) { list.innerHTML = `<li class="tp-empty">${iconHTML('tool-blocks')}<strong>No symbols here</strong><span>${sc.sheetIdx == null ? 'This drawing has no symbols (blocks).' : 'Try Whole drawing.'}</span></li>`; return; }
      if (!current.length) { list.innerHTML = `<li class="tp-empty"><strong>No symbol named like “${esc(s.q)}”</strong></li>`; return; }
      list.innerHTML = current.map((b, i) => {
        const name = b.displayName || b.name;
        const open = s.open === name;
        const shownName = name || 'Symbol without a name';
        let det = '';
        if (open) {
          const bySheet = Object.entries(b.bySheet || {}).filter(([, n]) => n > 0);
          det = '<div class="bk-det">';
          if (b.layers && b.layers.length) det += `<p class="bk-line"><span>Layer</span>${esc(b.layers.join(', '))}</p>`;
          if (sc.sheetIdx == null && bySheet.length) det += `<p class="bk-line"><span>Sheets</span>${bySheet.map(([k, n]) => `${esc(sheetName(ctx, +k))}: ${fmtNum(n, 0)}`).join(', ')}</p>`;
          const atts = Object.entries(b.attributes || {});
          for (const [tag, m] of atts) {
            const vals = Object.entries(m).sort((a, c) => c[1] - a[1]);
            det += `<div class="bk-att"><p class="bk-att-h">${esc(tag)}</p><ul>${vals.slice(0, 60).map(([v, n]) => `<li><span>${esc(v === '' ? '(empty)' : v)}</span><b>${fmtNum(n, 0)}</b></li>`).join('')}${vals.length > 60 ? `<li class="bk-more">and ${vals.length - 60} more values in the Excel file</li>` : ''}</ul></div>`;
          }
          if (!atts.length) det += '<p class="bk-line muted">This symbol has no values (attributes).</p>';
          det += `<button class="btn small bk-show" type="button" data-i="${i}">${iconHTML('pin')}<span>${s.markName === name ? 'Hide on the sheet' : 'Show where on this sheet'}</span></button></div>`;
        }
        return `<li class="bk-row${open ? ' open' : ''}"><button type="button" class="bk-head" data-i="${i}" aria-expanded="${open}">
          <span class="bk-name">${esc(shownName)}</span><span class="bk-n">${fmtNum(b.count, 0)}</span>${iconHTML(open ? 'chev-up' : 'chev-down')}</button>${det}</li>`;
      }).join('');
    };
    s.redraw = draw;
    box.querySelector('.tp-seg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; s.scope = b.dataset.scope; box.querySelectorAll('.tp-seg button').forEach(x => x.setAttribute('aria-pressed', String(x === b))); draw(); });
    input.addEventListener('input', () => { s.q = input.value; draw(); });
    list.addEventListener('click', async (e) => {
      const show = e.target.closest('.bk-show');
      if (show) {
        const b = current[+show.dataset.i]; const name = b.displayName || b.name;
        if (s.markName === name) { s.marks = null; s.markName = null; ctx.viewer.requestOverlay(); draw(); return; }
        show.disabled = true; show.querySelector('span').textContent = 'Looking...';
        const marks = await findMarks(ctx, b);
        s.marks = marks; s.markName = name;
        ctx.viewer.requestOverlay();
        if (marks && marks.length) {
          const r = marks.reduce((a, m) => ({ x0: Math.min(a.x0, m.box.x0), y0: Math.min(a.y0, m.box.y0), x1: Math.max(a.x1, m.box.x1), y1: Math.max(a.y1, m.box.y1) }), { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity });
          ctx.viewer.zoomTo(r, { margin: 40 });
          ctx.ui.toast(`${marks.length} ${name} on ${sheetName(ctx, ctx.sheetIdx)}.`);
        } else ctx.ui.toast(marks ? `No ${name} is shown on this sheet.` : 'Showing symbols on the sheet is not ready in this version.');
        draw();
        return;
      }
      const h = e.target.closest('.bk-head');
      if (!h) return;
      const b = current[+h.dataset.i]; const name = b.displayName || b.name;
      s.open = s.open === name ? null : name;
      draw();
    });
    const doExport = async (kind) => {
      const sc = scs.find(x => x.id === s.scope);
      const list2 = await counts(ctx, sc);
      const { rows, vals } = exportRows(ctx, sc, list2);
      const base = String(ctx.doc.name || 'drawing').replace(/[^\p{L}\p{N} ._-]+/gu, '_').slice(0, 80) + '_symbols_' + (sc.sheetIdx == null ? 'whole-drawing' : sc.id === 'count' ? 'model' : sheetName(ctx, sc.sheetIdx).replace(/[^\p{L}\p{N}._-]+/gu, '_'));
      try {
        if (kind === 'csv') {
          const { makeCsv } = await import('./xlsx.js');
          saveBlob(new Blob([makeCsv([...rows, [], ...vals])], { type: 'text/csv;charset=utf-8' }), base + '.csv');
          ctx.ui.toast('Downloaded ' + base + '.csv. Look in your Downloads folder.', false, 'ok');
        } else {
          const { makeXlsx } = await import('./xlsx.js');
          const data = makeXlsx([{ name: 'Count', rows }, { name: 'Values', rows: vals }]);
          saveBlob(new Blob([data], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), base + '.xlsx');
          ctx.ui.toast('Downloaded ' + base + '.xlsx. Look in your Downloads folder.', false, 'ok');
        }
      } catch (e) { console.error(e); ctx.ui.toast('The table could not be saved. ' + (e && e.message ? e.message : ''), true); }
    };
    box.querySelector('.bk-xlsx').onclick = () => doExport('xlsx');
    box.querySelector('.bk-csv').onclick = () => doExport('csv');
    draw();
    return () => { if (s.box === box) { s.box = null; s.redraw = null; } };
  },
  activate() {},
  deactivate(ctx) { const s = st(ctx); s.marks = null; s.markName = null; },
  onSheet(ctx) { const s = st(ctx); s.marks = null; s.markName = null; s.cache.forEach((v, k) => { if (k.startsWith('sheet|')) s.cache.delete(k); }); if (s.scope === 'sheet') s.scope = 'count'; },
  onPointer() { return false; },
  drawOverlay(g, ctx) {
    if (ctx.activeTool !== 'blocks') return;
    const s = st(ctx);
    if (!s.marks || !s.marks.length) return;
    const V = ctx.viewer;
    g.lineWidth = 2; g.strokeStyle = '#1343c0'; g.fillStyle = 'rgba(19, 67, 192, .10)';
    for (const m of s.marks) {
      const a = V.sheetToScreen(m.box.x0, m.box.y1), b = V.sheetToScreen(m.box.x1, m.box.y0);
      const pad = 5, x = Math.min(a.x, b.x) - pad, y = Math.min(a.y, b.y) - pad, w = Math.max(Math.abs(b.x - a.x) + 2 * pad, 12), h = Math.max(Math.abs(b.y - a.y) + 2 * pad, 12);
      g.beginPath(); if (g.roundRect) g.roundRect(x, y, w, h, 6); else g.rect(x, y, w, h);
      g.fill(); g.stroke();
    }
  },
};
