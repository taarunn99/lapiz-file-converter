// Table of values of a symbol (Symbols panel), what AutoCAD's DATAEXTRACTION gives for block attributes: door and
// window tags, room tags and the like. Grouped: one row per distinct combination of values with how many symbols
// carry it (a schedule's QTY column); Each symbol: one row per block reference with its values, layer and position.
// Exported to Excel (the same writer the other lists use) and CSV. The numbers come from engine.blockSchedule, for the
// same symbols the Symbols list counts (Model like AutoCAD COUNT, this sheet, or the whole drawing).
import { esc, fmtNum, saveBlob } from './util.js';
import { iconHTML } from './icons.js';
import './totals.css';

const ROWS_SHOWN = 400;
const cache = new WeakMap(); // ctx -> Map(key -> schedule list)
function scheduleOf(ctx, opts, version) {
  let m = cache.get(ctx);
  if (!m) { m = new Map(); cache.set(ctx, m); }
  const key = (opts.allSpaces ? 'all' : opts.sheetIdx) + '|' + version;
  if (!m.has(key)) { let r = []; try { r = ctx.engine.blockSchedule(ctx.doc, opts) || []; } catch (e) { console.error(e); } m.set(key, r); }
  return m.get(key);
}
export const canSchedule = (ctx) => typeof ctx.engine.blockSchedule === 'function';

// Fill slot with the table of the symbol named name. opts: { sheetIdx } or { sheetIdx: null, allSpaces: true };
// st: a state object kept by the caller ({ each: false }); fileBase: a name for the downloads.
export function fillSchedule(slot, ctx, opts, name, version, st, fileBase) {
  const list = scheduleOf(ctx, opts, version);
  const t = list.find(x => x.name === name);
  if (!t) { slot.innerHTML = '<p class="bk-line muted">No symbol here carries values.</p>'; return; }
  const draw = () => {
    const each = !!st.each;
    let head, body;
    if (!each) {
      head = `<tr>${t.tags.map(x => `<th title="${esc(x.prompt || x.tag)}">${esc(x.tag)}</th>`).join('')}<th class="n">Count</th></tr>`;
      body = t.groups.map(g => `<tr>${g.values.map(v => `<td>${v === '' ? '<span class="muted">(empty)</span>' : esc(v)}</td>`).join('')}<td class="n">${fmtNum(g.count, 0)}</td></tr>`).join('')
        + `<tr class="sc-tot"><td colspan="${t.tags.length}">Total</td><td class="n">${fmtNum(t.count, 0)}</td></tr>`;
    } else {
      head = `<tr>${t.tags.map(x => `<th>${esc(x.tag)}</th>`).join('')}<th>Layer</th><th class="n">X</th><th class="n">Y</th></tr>`;
      body = t.rows.slice(0, ROWS_SHOWN).map(r => `<tr>${r.values.map(v => `<td>${esc(v)}</td>`).join('')}<td>${esc(r.layer)}</td><td class="n">${fmtNum(r.x, 2)}</td><td class="n">${fmtNum(r.y, 2)}</td></tr>`).join('');
    }
    slot.innerHTML = `<div class="sc-box"><p class="bk-line"><span>Values</span>${fmtNum(t.groups.length, 0)} different ${t.groups.length === 1 ? 'combination' : 'combinations'} on ${fmtNum(t.count, 0)} ${t.count === 1 ? 'symbol' : 'symbols'}</p>
      <div class="sc-bar"><div class="tp-seg" role="group" aria-label="How to list"><button type="button" data-sc="grouped" aria-pressed="${!each}">Grouped with counts</button><button type="button" data-sc="each" aria-pressed="${each}">Each symbol</button></div>
      <button type="button" class="btn small sc-xlsx">${iconHTML('table')}<span>Excel</span></button><button type="button" class="btn small ghost sc-csv"><span>CSV</span></button></div>
      <div class="sc-wrap" tabindex="0" aria-label="Table of values"><table class="sc-table"><thead>${head}</thead><tbody>${body}</tbody></table></div>
      ${each && t.rows.length > ROWS_SHOWN ? `<p class="tp-note">The first ${ROWS_SHOWN} of ${fmtNum(t.rows.length, 0)} are shown; the Excel and CSV files have them all.</p>` : ''}
      ${t.tags.some(x => x.invisible) ? '<p class="tp-note">Some values are hidden on the drawing (invisible attributes); they are listed here, as AutoCAD lists them.</p>' : ''}</div>`;
    slot.querySelector('.sc-bar .tp-seg').onclick = (e) => { const b = e.target.closest('button'); if (!b) return; st.each = b.dataset.sc === 'each'; draw(); };
    const tables = () => ctx.engine.scheduleTables(list, [name]);
    const base = fileBase + '_' + String(t.label).replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(0, 40) + '_values';
    slot.querySelector('.sc-xlsx').onclick = async () => {
      try { const X = await import('./xlsx.js'); const { grouped, each: rows } = tables(); saveBlob(new Blob([X.makeXlsx([{ name: 'Grouped', rows: grouped }, { name: 'Each symbol', rows }])], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), base + '.xlsx'); ctx.ui.toast('Downloaded ' + base + '.xlsx. Look in your Downloads folder.', false, 'ok'); }
      catch (e) { console.error(e); ctx.ui.toast('The table could not be saved. ' + (e && e.message ? e.message : ''), true); }
    };
    slot.querySelector('.sc-csv').onclick = async () => {
      try { const X = await import('./xlsx.js'); const { grouped, each: rows } = tables(); saveBlob(new Blob([X.makeCsv([...grouped, [], ...rows])], { type: 'text/csv;charset=utf-8' }), base + '.csv'); ctx.ui.toast('Downloaded ' + base + '.csv. Look in your Downloads folder.', false, 'ok'); }
      catch (e) { console.error(e); ctx.ui.toast('The table could not be saved. ' + (e && e.message ? e.message : ''), true); }
    };
  };
  draw();
}
