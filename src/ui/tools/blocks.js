// Symbols (blocks): how many of each symbol the drawing has, such as floor drains, doors or light fittings. The
// first view counts like AutoCAD's COUNT command (symbols in the Model, including symbols inside symbols);
// "This sheet" counts what one sheet shows and "Whole drawing" counts the Model and the paper of every sheet (title
// block, logo, key plan), like AutoCAD COUNT run in the Model and in every layout. Open a symbol to see its values
// (for example door numbers) with their counts, and show where it is on the sheet. Export the table to Excel.
// Names: the symbol's own name (without the attached drawing's name, shown apart); symbols whose name is only a code
// (*U191, A$C69EE63EB) are "Unnamed symbol" with their layer and a small picture of the symbol. Search looks at the
// name, the symbol's values (door numbers, tags such as FD-02), the value names and the layers, and says what matched.
// A search for a site word also finds the other names drawings use for it (core/catalog/sitewords.js: "drain" finds
// "floor gully", "Floor Trap" and symbols on the layer A-FD; "door" finds door numbers D-11 and ID-01), and the matches
// are added up. Symbols far outside the plan (in the Model but on no sheet, such as a floor gully left 42 m from the
// building) stay in the count, as AutoCAD COUNT counts them, and are marked and added up apart.
import { esc, fmtNum, saveBlob, unitsInfo } from './util.js';
import { iconHTML } from './icons.js';
import { layersVersion } from './layers.js';
import { blockLabel, layerLabel } from '../../core/catalog/names.js';
import { groupsFor, siteWordIn, siteTagIn } from '../../core/catalog/sitewords.js';
import { fillSchedule, canSchedule } from './schedule.js';
import './lists.css';

const S = new WeakMap();
const st = (ctx) => { let s = S.get(ctx); if (!s) { s = { scope: 'count', q: '', open: null, cache: new Map(), marks: null, markName: null, pics: new Map() }; S.set(ctx, s); } return s; };
const can = (ctx) => typeof ctx.engine.countBlocks === 'function';
const modelIdx = (ctx) => Math.max(0, ctx.doc.sheets.findIndex(s => s.kind === 'model'));
const sheetName = (ctx, i) => { const s = ctx.doc.sheets[i]; return s ? (s.name || 'Sheet ' + (i + 1)) : 'Sheet ' + (i + 1); };

function scopes(ctx) {
  const m = modelIdx(ctx);
  const out = [{ id: 'count', label: 'Model', sheetIdx: m, note: 'Counted like AutoCAD COUNT: symbols in the Model, including symbols inside other symbols.' }];
  if (ctx.sheetIdx !== m) out.push({ id: 'sheet', label: 'This sheet', sheetIdx: ctx.sheetIdx, note: `What the sheet ${sheetName(ctx, ctx.sheetIdx)} shows, counted once per place it appears. This can differ from AutoCAD COUNT.` });
  out.push({ id: 'all', label: 'Whole drawing', sheetIdx: null, allSpaces: true, note: 'The Model and the paper of every sheet (title block, logo, key plan), counted like AutoCAD COUNT in each. A symbol of the Model that a sheet shows through a view is counted once, in the Model.' });
  return out;
}
async function counts(ctx, sc) {
  const s = st(ctx);
  const key = sc.id + '|' + sc.sheetIdx + '|' + layersVersion(ctx);
  if (!s.cache.has(key)) {
    let r = [];
    try { r = await ctx.engine.countBlocks(ctx.doc, sc.allSpaces ? { sheetIdx: null, allSpaces: true } : { sheetIdx: sc.sheetIdx }) || []; } catch (e) { console.error(e); }
    for (const b of r) if (b && !b.label) { const lb = blockLabel(b.name); Object.assign(b, { label: lb.label, from: lb.from, inside: lb.inside, unnamed: lb.unnamed }); }
    const list = r.filter(b => b && b.count > 0).sort((a, b) => b.count - a.count || String(a.displayName || a.name).localeCompare(String(b.displayName || b.name)));
    list.plan = r.plan || null;
    s.cache.set(key, list);
  }
  return s.cache.get(key);
}
const ownLayer = (n) => layerLabel(n).own;
const shownName = (b) => b.label || b.displayName || b.name || 'Symbol without a name';

// Search: what of a symbol matched the words typed: its name, values (attribute values), value names (tags) or
// layers. Returns null (no match) or { name: true|false, why: [{ kind, text, n }] }.
// groups: the site word groups of the search (groupsFor(q)); a match through them is { kind: 'syn', where: 'name' |
// 'layer' | 'value', text, word, group }, and synName is true when the name has a site word.
export function symbolMatch(b, q, groups = groupsFor(q)) {
  const t = String(q || '').trim().toLowerCase();
  if (!t) return { name: false, why: [] };
  const has = (x) => String(x == null ? '' : x).toLowerCase().includes(t);
  const lb = blockLabel(b.name);
  // a code name (A$C69EE63EB) is matched only when a code is typed: its letters A to F would match any word
  const name = has(b.label || lb.label) || (lb.unnamed ? /[$*]/.test(t) && has(lb.own) : has(lb.own));
  const why = [];
  for (const [tag, m] of Object.entries(b.attributes || {})) {
    const vals = Object.entries(m).filter(([v]) => has(v));
    for (const [v, n] of vals) why.push({ kind: 'value', text: v, tag, n });
    if (!vals.length && has(tag)) why.push({ kind: 'tag', text: tag, n: Object.values(m).reduce((a, c) => a + c, 0) });
  }
  for (const l of b.layers || []) if (has(ownLayer(l))) why.push({ kind: 'layer', text: ownLayer(l) });
  // other names for the same thing (site words), where the search itself did not match
  let synName = false;
  for (const { group: g } of groups) {
    if (!name) {
      const w = (lb.unnamed ? null : siteWordIn(lb.own, g)) || siteTagIn(lb.own, g);
      if (w) { synName = true; why.push({ kind: 'syn', where: 'name', text: lb.own, word: w, group: g }); }
    }
    for (const l of b.layers || []) {
      if (has(ownLayer(l))) continue;
      const w = siteWordIn(ownLayer(l), g);
      if (w) why.push({ kind: 'syn', where: 'layer', text: ownLayer(l), word: w, group: g });
    }
    for (const [tag, m] of Object.entries(b.attributes || {})) for (const [v, n] of Object.entries(m)) {
      if (has(v)) continue;
      const w = siteTagIn(v, g);
      if (w) why.push({ kind: 'syn', where: 'value', text: v, tag, n, word: w, group: g });
    }
  }
  return name || why.length ? { name, synName, why } : null;
}
// How many references of a matched symbol the search found: all of them when the name or a value name matched; only
// the references on a matching layer or carrying a matching value otherwise (a search for D-11 counts the 3 tags that
// read D-11, not all 20 door and window tags). A tag symbol ("00-Tags-Door Win") is counted by its references even
// when its name matched, when they tell which are meant ("window": the tags on the window tag layer or reading W-..).
// { n, out (far outside the plan) }.
export function matchedRefs(b, m, q, groups = groupsFor(q)) {
  const t = String(q || '').trim().toLowerCase();
  const has = (x) => !!t && String(x == null ? '' : x).toLowerCase().includes(t);
  const layerHit = (l) => has(ownLayer(l)) || groups.some(({ group }) => siteWordIn(ownLayer(l), group));
  const valueHit = (v) => has(v) || groups.some(({ group }) => siteTagIn(v, group));
  const sets = Array.isArray(b.refSets) ? b.refSets : null;
  const pick = () => { let n = 0, out = 0; for (const [l, vals, k, o] of sets) if (layerHit(l) || vals.some(valueHit)) { n += k; out += o || 0; } return { n, out }; };
  const whole = { n: b.count, out: b.outside || 0 };
  if (m.name || m.synName || m.why.some(w => w.kind === 'tag')) {
    if (sets && isTagSymbol(b)) { const r = pick(); if (r.n) return r; }
    return whole;
  }
  if (sets) return pick();
  return m.why.some(w => w.kind === 'layer' || (w.kind === 'syn' && w.where === 'layer')) ? whole
    : { n: m.why.filter(w => w.kind === 'value' || (w.kind === 'syn' && w.where === 'value')).reduce((a, w) => a + (w.n || 0), 0), out: 0 };
}
// A tag (label) symbol, such as door and window numbers: its name or a layer says "tag".
export const isTagSymbol = (b) => /tag/i.test(blockLabel(b.name).own) || (b.layers || []).some(l => /tag/i.test(ownLayer(l)));
// A distance in the drawing's units, in metres when they are known: "about 24 m".
function aboutDist(ctx, d) {
  const u = unitsInfo(ctx.doc.units);
  if (u.toMeters != null) { const m = d * u.toMeters; return 'about ' + fmtNum(m, m >= 10 ? 0 : 1) + ' m'; }
  return 'about ' + fmtNum(d, 0) + ' ' + u.short;
}
function farText(ctx, b, how) {
  const ds = (b.outsideAt || []).map(x => x.dist).filter(isFinite);
  if (!ds.length) return '';
  const lo = Math.min(...ds), hi = Math.max(...ds);
  const a = aboutDist(ctx, lo), z = aboutDist(ctx, hi);
  return (a === z ? a : a.replace('about ', '') + ' to ' + z.replace('about ', '')) + (how === 'extents' ? ' beyond the main drawing' : ' beyond what the sheets show');
}
const PLAN_WORDS = {
  sheets: 'Far outside the plan means: in the Model, but no sheet of this file shows it, and it lies more than a tenth of the plan\'s size away from what the sheets show (for example a copy left 40 m from the building).',
  extents: 'Far outside the plan means: it lies more than a tenth of the drawing\'s size away from the main drawing (for example a copy left 40 m from the building).',
};
function markIn(text, q) {
  const t = String(text), i = t.toLowerCase().indexOf(String(q).trim().toLowerCase());
  if (!q || i < 0) return esc(t);
  const j = i + String(q).trim().length;
  return esc(t.slice(0, i)) + '<mark>' + esc(t.slice(i, j)) + '</mark>' + esc(t.slice(j));
}
function whyHTML(m, q) {
  if (!m || !m.why.length) return '';
  const direct = m.why.filter(w => w.kind !== 'syn'), syn = m.why.filter(w => w.kind === 'syn');
  let h = '';
  if (direct.length) {
    const parts = direct.slice(0, 4).map(w => w.kind === 'value' ? `value ${markIn(w.text, q)}${w.n > 1 ? ` (${fmtNum(w.n, 0)})` : ''}`
      : w.kind === 'tag' ? `value name ${markIn(w.text, q)}` : `layer ${markIn(w.text, q)}`);
    h += `<span class="bk-why">Found in its ${parts.join(', ')}${direct.length > 4 ? `, and ${direct.length - 4} more` : ''}</span>`;
  }
  if (syn.length) {
    const parts = syn.slice(0, 3).map(w => (w.where === 'name' ? `name (“${esc(w.word)}”)` : w.where === 'layer' ? 'layer ' + markIn(w.text, w.word)
      : 'value ' + markIn(w.text, w.word) + (w.n > 1 ? ` (${fmtNum(w.n, 0)})` : '')));
    h += `<span class="bk-why">Another word for ${esc(syn[0].group.name)}, found in its ${parts.join(', ')}${syn.length > 3 ? `, and ${syn.length - 3} more` : ''}</span>`;
  }
  return h;
}

// Small pictures of symbols, drawn by the drawing's own renderer (core/catalog/preview.js), cached per symbol.
let previewMod = null;
async function preview() { if (!previewMod) previewMod = await import('../../core/catalog/preview.js'); return previewMod; }
async function drawPics(ctx, box) {
  const s = st(ctx);
  const cvs = [...box.querySelectorAll('canvas.bk-pic, canvas.bk-big')];
  if (!cvs.length) return;
  let mod;
  try { mod = await preview(); } catch (e) { console.error(e); return; }
  const dpr = Math.min(2, (typeof devicePixelRatio === 'number' && devicePixelRatio) || 1);
  let k = 0;
  for (const c of cvs) {
    if (!c.isConnected) continue;
    const name = c.dataset.block, css = c.classList.contains('bk-big') ? 140 : 44, px = Math.round(css * dpr);
    const key = name + '|' + px;
    let pic = s.pics.get(key);
    if (pic === undefined) {
      if ((++k % 8) === 0) await new Promise(r => setTimeout(r, 0));
      const off = document.createElement('canvas'); off.width = px; off.height = px;
      let drew = false;
      try { drew = mod.drawBlockPreview(ctx.doc, name, off, { background: [255, 255, 255], margin: 0.1 }); } catch (e) { console.error(e); }
      pic = drew ? off : null;
      s.pics.set(key, pic);
    }
    if (!c.isConnected) continue;
    c.width = px; c.height = px;
    if (pic) c.getContext('2d').drawImage(pic, 0, 0);
    else { c.classList.add('empty'); c.title = 'This symbol has nothing to draw'; }
  }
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
  // the counted name, and the stored names of its copies (a dynamic block's *U copies)
  const names = new Set([b.name, b.displayName, ...(b.variants || [])].filter(Boolean));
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

// The box above the list: what the search found, added up (references far outside the plan apart, tags apart), and
// the other words searched; without a search, how many symbols are far outside the plan.
function totalHTML(ctx, sc, all, matched, q, groups, farOn) {
  if (!all.length) return '';
  const how = (all.plan && all.plan.how) || 'sheets';
  const count = sc.id === 'count' ? 'counted like AutoCAD COUNT' : sc.id === 'all' ? 'counted like AutoCAD COUNT in the Model and on each sheet' : 'what this sheet shows';
  if (!q) {
    const out = farOn ? all.reduce((a, b) => a + (b.outside || 0), 0) : 0;
    if (!out) return '';
    const n = all.reduce((a, b) => a + b.count, 0);
    return `<p class="bk-total-far">${iconHTML('info')}<span>${fmtNum(out, 0)} of the ${fmtNum(n, 0)} ${out === 1 ? 'is' : 'are'} far outside the plan (marked below): <b>${fmtNum(n - out, 0)} on the plan</b>.</span></p>${farWhy(how)}`;
  }
  if (!matched.length) return synHTML(groups);
  let n = 0, out = 0, tags = 0;
  for (const { b, m } of matched) { const r = matchedRefs(b, m, q, groups); n += r.n; if (farOn) out += r.out; if (isTagSymbol(b)) tags += r.n; }
  let h = `<p class="bk-total-h"><span class="bk-total-l">Found, added up</span><b class="bk-total-n">${fmtNum(n, 0)}</b><span class="bk-total-k">${fmtNum(matched.length, 0)} ${matched.length === 1 ? 'kind' : 'kinds'}, ${count}</span></p>`;
  if (out) h += `<p class="bk-total-far">${iconHTML('info')}<span>${fmtNum(out, 0)} of them ${out === 1 ? 'is' : 'are'} far outside the plan: <b>${fmtNum(n - out, 0)} on the plan</b>. AutoCAD COUNT counts all ${fmtNum(n, 0)}.</span></p>${farWhy(how)}`;
  if (tags && tags < n) h += `<p class="bk-total-tag">${fmtNum(tags, 0)} of them ${tags === 1 ? 'is a tag' : 'are tags'} (labels such as door and window numbers). A door or window and its tag are two symbols: count one of them, not both.</p>`;
  else if (tags && tags === n) h += `<p class="bk-total-tag">${n === 1 ? 'It is a tag' : 'All of them are tags'} (labels such as door and window numbers), not the drawn ${n === 1 ? 'symbol' : 'symbols'}.</p>`;
  return h + synHTML(groups);
}
// what "far outside the plan" means, and the other words searched: opened on a tap, so the list stays in view
const farWhy = (how) => `<details class="bk-more-d"><summary>What does far outside the plan mean?</summary><p>${esc(PLAN_WORDS[how])} AutoCAD COUNT counts such symbols too, so the counts in the list include them.</p></details>`;
function synHTML(groups) {
  if (!groups.length) return '';
  const names = groups.map(g => g.group.name).join(' and ');
  return `<details class="bk-more-d"><summary>Also searched as ${esc(names)}: other names drawings use</summary><p>Names used on drawings in the UAE, searched too: ${esc(groups.map(g => [...g.group.words, ...g.group.codes].join(', ') + (g.group.numbers ? ', and ' + g.group.numbers : '')).join('; '))}.</p></details>`;
}

export function exportRows(ctx, sc, list) {
  const perSheet = sc.sheetIdx == null;
  const sheetIdxs = perSheet ? [...new Set(list.flatMap(b => Object.keys(b.bySheet || {}).map(Number)))].sort((a, b) => a - b) : [];
  const far = sc.id !== 'sheet' && list.some(b => b.outside > 0);
  const head = ['Symbol (block)', 'From attached drawing', 'Count', ...(far ? ['Far outside the plan (in Count)'] : []), ...sheetIdxs.map(i => sheetName(ctx, i)), 'Layers', 'Name in the file'];
  const rows = [head, ...list.map(b => [shownName(b), b.from || '', b.count, ...(far ? [b.outside || 0] : []), ...sheetIdxs.map(i => (b.bySheet && b.bySheet[i]) || 0), (b.layers || []).map(ownLayer).join(', '), b.name])];
  rows.push(['Total', '', list.reduce((a, b) => a + b.count, 0), ...(far ? [list.reduce((a, b) => a + (b.outside || 0), 0)] : [])]);
  const vals = [['Symbol (block)', 'From attached drawing', 'Value name', 'Value', 'Count', 'Name in the file']];
  for (const b of list) for (const [tag, m] of Object.entries(b.attributes || {})) for (const [v, n] of Object.entries(m).sort((a, c) => c[1] - a[1])) vals.push([shownName(b), b.from || '', tag, v, n, b.name]);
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
      <label class="tp-search">${iconHTML('search')}<input type="search" placeholder="Search names, values (D-11, FD), layers" aria-label="Search symbols by name, value or layer" autocomplete="off" spellcheck="false"></label>
      <div class="bk-bar"><p class="tp-count-line bk-count" role="status" aria-live="polite"></p>
        <div class="bk-exp"><button class="btn small bk-xlsx" type="button">${iconHTML('table')}<span>Excel</span></button><button class="btn small ghost bk-csv" type="button"><span>CSV</span></button></div></div>
      <div class="bk-total" role="status" aria-live="polite" hidden></div>
      <ul class="tp-list bk-list" aria-label="Symbols"></ul>`;
    const list = box.querySelector('.bk-list'), count = box.querySelector('.bk-count'), input = box.querySelector('input'), totalBox = box.querySelector('.bk-total');
    input.value = s.q;
    let current = [];
    const draw = async () => {
      const sc = scs.find(x => x.id === s.scope);
      box.querySelector('.bk-note').textContent = sc.note;
      count.textContent = 'Counting...';
      const all = await counts(ctx, sc);
      if (s.box !== box) return;
      const q = s.q.trim();
      const groups = q ? groupsFor(q) : [];
      const matched = [];
      for (const b of all) { const m = q ? symbolMatch(b, q, groups) : { name: false, why: [] }; if (m) matched.push({ b, m }); }
      // name matches first, then matches by value or layer (each by count); symbols that draw nothing last
      const byName = (m) => (m.name || m.synName ? 1 : 0);
      matched.sort((x, y) => (!!x.b.empty - !!y.b.empty) || (q ? (byName(y.m) - byName(x.m)) : 0) || y.b.count - x.b.count || String(x.b.displayName || x.b.name).localeCompare(String(y.b.displayName || y.b.name)));
      current = matched.map(x => x.b);
      const total = all.reduce((a, b) => a + b.count, 0);
      count.textContent = all.length ? `${fmtNum(all.length, 0)} kinds, ${fmtNum(total, 0)} in total${q ? `. ${current.length} match` : ''}` : '';
      box.querySelector('.bk-exp').hidden = !all.length;
      // far outside the plan: only where the Model is counted (not "This sheet", which counts what the sheet shows)
      const farOn = sc.id !== 'sheet';
      totalBox.innerHTML = totalHTML(ctx, sc, all, matched, q, groups, farOn);
      totalBox.hidden = !totalBox.innerHTML;
      if (!all.length) { list.innerHTML = `<li class="tp-empty">${iconHTML('tool-blocks')}<strong>No symbols here</strong><span>${sc.sheetIdx == null ? 'This drawing has no symbols (blocks).' : 'Try Whole drawing.'}</span></li>`; return; }
      if (!current.length) { list.innerHTML = `<li class="tp-empty"><strong>No symbol named like “${esc(s.q)}”${groups.length ? ` or by another word for ${esc(groups.map(g => g.group.name).join(' or '))}` : ''}</strong><span>Names, values (such as door numbers) and layers were searched. Find (the text search) may find it as plain text.</span></li>`; return; }
      // the same name from the same attached drawing twice (from different drawings inside it): say which
      const seenAs = new Map();
      for (const { b } of matched) { const k = shownName(b) + '|' + (b.from || ''); seenAs.set(k, (seenAs.get(k) || 0) + 1); }
      list.innerHTML = matched.map(({ b, m }, i) => {
        const name = shownName(b);
        const open = s.open === b.name;
        const twin = !b.unnamed && seenAs.get(name + '|' + (b.from || '')) > 1;
        const from = b.from ? `from ${b.from}${twin && b.inside && b.inside.length ? ' › ' + b.inside.join(' › ') : ''}` : '';
        const fromLine = [b.unnamed && b.layers && b.layers.length ? `on layer ${ownLayer(b.layers[0])}${b.layers.length > 1 ? ` and ${b.layers.length - 1} more` : ''}` : '', from, b.empty ? 'draws nothing' : ''].filter(Boolean).join(', ');
        const part = q ? matchedRefs(b, m, q, groups).n : b.count; // a search can match only some of its references
        const far = farOn && b.outside > 0 ? `${b.outside === b.count ? (b.count === 1 ? 'Far' : 'All far') : fmtNum(b.outside, 0) + ' of ' + fmtNum(b.count, 0) + ' far'} outside the plan: ${farText(ctx, b, all.plan && all.plan.how)}` : '';
        let det = '';
        if (open) {
          const bySheet = Object.entries(b.bySheet || {}).filter(([, n]) => n > 0);
          det = '<div class="bk-det">';
          if (!b.empty) det += `<canvas class="bk-big" data-block="${esc(b.name)}" width="140" height="140" role="img" aria-label="Picture of the symbol"></canvas>`;
          det += `<p class="bk-line"><span>Name in the file</span>${esc(b.name)}</p>`;
          if (b.from) det += `<p class="bk-line"><span>Comes from</span>the attached drawing ${esc(b.from)}${b.inside && b.inside.length ? ', inside ' + esc(b.inside.join(' › ')) : ''}</p>`;
          if (b.dynamic && b.variants && b.variants.length) det += `<p class="bk-line"><span>Copies</span>${fmtNum(b.variants.length, 0)} changed ${b.variants.length === 1 ? 'copy' : 'copies'} of this symbol (stored as ${esc(b.variants.slice(0, 3).join(', '))}${b.variants.length > 3 ? '...' : ''}) are counted here</p>`;
          if (b.layers && b.layers.length) det += `<p class="bk-line"><span>Layer</span>${esc(b.layers.map(ownLayer).join(', '))}</p>`;
          if (far) {
            const at = (b.outsideAt || []).slice(0, 5).map(x => `X ${fmtNum(x.pos[0], 0)}, Y ${fmtNum(x.pos[1], 0)}`).join('; ');
            det += `<p class="bk-line bk-far-d"><span>Outside the plan</span>${esc(fmtNum(b.outside, 0) + ' of the ' + fmtNum(b.count, 0) + ' counted' + (at ? ', at ' + at + (b.outside > 5 ? ' and more' : '') : '') + '. ' + PLAN_WORDS[(all.plan && all.plan.how) || 'sheets'] + ' AutoCAD COUNT counts ' + (b.outside === 1 ? 'it' : 'them') + ', so the number above does too.')}</p>`;
          }
          if (sc.sheetIdx == null && bySheet.length) det += `<p class="bk-line"><span>Sheets</span>${bySheet.map(([k, n]) => `${esc(sheetName(ctx, +k))}: ${fmtNum(n, 0)}`).join(', ')}</p>`;
          const atts = Object.entries(b.attributes || {});
          for (const [tag, mm] of atts) {
            const vals = Object.entries(mm).sort((a, c) => c[1] - a[1]);
            det += `<div class="bk-att"><p class="bk-att-h">${esc(tag)}</p><ul>${vals.slice(0, 60).map(([v, n]) => `<li><span>${v === '' ? '(empty)' : markIn(v, q)}</span><b>${fmtNum(n, 0)}</b></li>`).join('')}${vals.length > 60 ? `<li class="bk-more">and ${vals.length - 60} more values in the Excel file</li>` : ''}</ul></div>`;
          }
          if (!atts.length) det += '<p class="bk-line muted">This symbol has no values (attributes).</p>';
          else if (canSchedule(ctx)) det += `<button class="btn small sc-open" type="button" data-i="${i}" aria-expanded="${s.sched === b.name}">${iconHTML('table')}<span>${s.sched === b.name ? 'Hide the table of values' : 'Table of values (schedule)'}</span></button>${s.sched === b.name ? '<div class="sc-slot"></div>' : ''}`;
          if (b.empty) det += '<p class="bk-line muted">This symbol has nothing to draw: it is counted, but it cannot be seen.</p>';
          det += `<button class="btn small bk-show" type="button" data-i="${i}">${iconHTML('pin')}<span>${s.markName === b.name ? 'Hide on the sheet' : 'Show where on this sheet'}</span></button></div>`;
        }
        const pic = b.unnamed ? `<canvas class="bk-pic" data-block="${esc(b.name)}" width="44" height="44" aria-hidden="true"></canvas>` : '';
        return `<li class="bk-row${open ? ' open' : ''}"><button type="button" class="bk-head" data-i="${i}" aria-expanded="${open}" title="${esc(b.name)}">${pic}
          <span class="bk-tx"><span class="bk-name">${m.name ? markIn(name, q) : m.synName ? markIn(name, (m.why.find(w => w.kind === 'syn' && w.where === 'name') || {}).word || '') : esc(name)}</span>${fromLine ? `<span class="bk-from">${esc(fromLine)}</span>` : ''}${whyHTML(m, q)}${part !== b.count ? `<span class="bk-from">${fmtNum(part, 0)} of these ${fmtNum(b.count, 0)} match, added up above</span>` : ''}${far ? `<span class="bk-far">${iconHTML('info')}${esc(far)}</span>` : ''}</span><span class="bk-n">${fmtNum(b.count, 0)}</span>${iconHTML(open ? 'chev-up' : 'chev-down')}</button>${det}</li>`;
      }).join('');
      const slot = list.querySelector('.sc-slot');
      if (slot) fillSchedule(slot, ctx, sc.allSpaces ? { sheetIdx: null, allSpaces: true } : { sheetIdx: sc.sheetIdx }, s.sched, layersVersion(ctx), s.schedSt || (s.schedSt = { each: false }), String(ctx.doc.name || 'drawing').replace(/\.(dwg|dxf)$/i, '').replace(/[^\p{L}\p{N} ._-]+/gu, '_').slice(0, 60));
      drawPics(ctx, list);
    };
    s.redraw = draw;
    box.querySelector('.tp-seg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; s.scope = b.dataset.scope; box.querySelectorAll('.tp-seg button').forEach(x => x.setAttribute('aria-pressed', String(x === b))); draw(); });
    input.addEventListener('input', () => { s.q = input.value; draw(); });
    list.addEventListener('click', async (e) => {
      const so = e.target.closest('.sc-open');
      if (so) { const b = current[+so.dataset.i]; s.sched = s.sched === b.name ? null : b.name; draw(); return; }
      const show = e.target.closest('.bk-show');
      if (show) {
        const b = current[+show.dataset.i]; const name = shownName(b);
        if (s.markName === b.name) { s.marks = null; s.markName = null; ctx.viewer.requestOverlay(); draw(); return; }
        show.disabled = true; show.querySelector('span').textContent = 'Looking...';
        const marks = await findMarks(ctx, b);
        s.marks = marks; s.markName = b.name;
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
      const b = current[+h.dataset.i];
      s.open = s.open === b.name ? null : b.name;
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
