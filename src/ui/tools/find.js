// Find: search all the words on every sheet (text, notes, symbol values, dimension text, tables). Results are
// grouped by sheet, the sheet on screen first; tapping one goes to it and makes it pulse. Next and previous step
// through them in order. In each sheet the exact word comes first ("D-11"), then the places where the words are
// inside a longer word ("WD-110"), under their own heading, and the count line gives both numbers. "Exact word"
// keeps only the exact ones; it is off at first, so a part of a word ("toil") still finds "TOILET".
import { esc, fmtNum } from './util.js';
import { iconHTML } from './icons.js';
import { isVisible, layerShortName } from './layers.js';
import { isWholeWord } from '../../core/catalog/words.js';
import './lists.css';

const S = new WeakMap();
const st = (ctx) => { let s = S.get(ctx); if (!s) { s = { q: '', matchCase: false, wholeWord: false, skipHidden: true, results: [], cur: -1, pulse: null, raf: 0, timer: 0, busy: false }; S.set(ctx, s); } return s; };
const can = (ctx) => typeof ctx.engine.findText === 'function';
const sheetName = (ctx, i) => { const s = ctx.doc.sheets[i]; return s ? (s.name || 'Sheet ' + (i + 1)) : 'Sheet ' + (i + 1); };

function hiddenLayer(ctx, name) {
  if (typeof ctx.engine.listLayers !== 'function' || name == null) return false;
  if (!st(ctx).layerMap) { try { st(ctx).layerMap = new Map(ctx.engine.listLayers(ctx.doc).map(L => [L.name, L])); } catch (e) { st(ctx).layerMap = new Map(); } }
  const L = st(ctx).layerMap.get(name);
  return L ? !isVisible(ctx, L) : false;
}

async function run(ctx) {
  const s = st(ctx);
  const q = s.q.trim();
  ctx.store.set('find', q ? { q, matchCase: s.matchCase, wholeWord: s.wholeWord, skipHidden: s.skipHidden } : undefined);
  s.layerMap = null;
  if (!q) { s.results = []; s.cur = -1; drawList(ctx); ctx.viewer.requestOverlay(); return; }
  s.busy = true; drawList(ctx);
  await new Promise(r => setTimeout(r, 0));
  let res = [];
  // the engine skips layers hidden on screen; to include them, every layer is asked for. Every match is asked for;
  // exact words and parts of longer words are told apart here.
  const o = { matchCase: s.matchCase, wholeWord: false };
  if (!s.skipHidden) o.layerOverrides = { '*': true };
  try { res = await ctx.engine.findText(ctx.doc, q, o) || []; } catch (e) { console.error(e); }
  if (q !== s.q.trim()) return; // typed on meanwhile
  const hiddenCount = s.skipHidden ? res.filter(r => hiddenLayer(ctx, r.layer)).length : 0;
  if (s.skipHidden) res = res.filter(r => !hiddenLayer(ctx, r.layer));
  for (const r of res) r.exact = exactOf(r);
  const partCount = res.filter(r => !r.exact).length;
  if (s.wholeWord) res = res.filter(r => r.exact);
  res = rank(res, ctx.sheetIdx);
  s.results = res; s.hiddenCount = hiddenCount; s.partCount = partCount; s.cur = -1; s.busy = false;
  drawList(ctx);
  ctx.viewer.requestOverlay();
}

// The found characters are a whole word (not inside a longer word such as "WD-110" for "D-11").
export function exactOf(r) {
  if (!Array.isArray(r.match) || !(r.match[1] > r.match[0])) return true;
  return isWholeWord(r.text, r.match[0], r.match[1]);
}
// Order of the results: the sheet on screen first, then the other sheets in order; on each sheet the exact words
// first, then the parts of longer words; each top to bottom, left to right on the sheet.
export function rank(res, here) {
  const so = (i) => (i === here ? -1 : i);
  return res.slice().sort((a, b) => so(a.sheetIdx) - so(b.sheetIdx) || (b.exact !== false) - (a.exact !== false) || (b.ymm - a.ymm) || (a.xmm - b.xmm));
}

function highlight(r, q, matchCase) {
  const t = String(r.text);
  if (!q) return esc(t);
  let i, j;
  if (Array.isArray(r.match) && r.match[1] > r.match[0]) { i = r.match[0]; j = r.match[1]; }
  else { i = matchCase ? t.indexOf(q) : t.toLowerCase().indexOf(q.toLowerCase()); j = i + q.length; }
  if (i < 0) return esc(t.length > 120 ? t.slice(0, 117) + '...' : t);
  const from = Math.max(0, i - 40), to = Math.min(t.length, j + 60);
  return (from ? '...' : '') + esc(t.slice(from, i)) + '<mark>' + esc(t.slice(i, j)) + '</mark>' + esc(t.slice(j, to)) + (to < t.length ? '...' : '');
}

function drawList(ctx) {
  const s = st(ctx);
  const box = s.box;
  if (!box) return;
  const list = box.querySelector('.fd-list'), count = box.querySelector('.fd-count'), nav = box.querySelector('.fd-nav');
  const q = s.q.trim();
  nav.hidden = !s.results.length;
  if (s.busy) { count.textContent = 'Searching...'; return; }
  if (!q) { count.textContent = ''; list.innerHTML = `<li class="tp-empty">${iconHTML('tool-find')}<strong>Type a word or number</strong><span>For example a room name, “FFL”, “drain” or a door number. Every sheet is searched.</span></li>`; return; }
  const R = s.results;
  if (!R.length) {
    count.textContent = '';
    const parts = s.wholeWord && s.partCount ? `It is inside a longer word ${s.partCount} ${s.partCount === 1 ? 'time' : 'times'}: switch off Exact word to see ${s.partCount === 1 ? 'it' : 'them'}. ` : '';
    list.innerHTML = `<li class="tp-empty"><strong>“${esc(q)}” was not found${s.wholeWord ? ' as an exact word' : ''}</strong><span>${parts}${s.hiddenCount ? `${s.hiddenCount} more ${s.hiddenCount === 1 ? 'is' : 'are'} on hidden layers. ` : ''}${parts ? '' : `Check the spelling${s.matchCase || s.wholeWord ? ', or switch off Match case and Exact word' : ''}.`}</span></li>`;
    return;
  }
  const sheets = new Set(R.map(r => r.sheetIdx));
  const nExact = R.filter(r => r.exact !== false).length, nPart = R.length - nExact;
  count.textContent = `${fmtNum(R.length, 0)} found on ${sheets.size} ${sheets.size === 1 ? 'sheet' : 'sheets'}`
    + (nPart && nExact ? `: ${fmtNum(nExact, 0)} as the exact word, ${fmtNum(nPart, 0)} inside a longer word` : nPart ? `, all inside a longer word` : '')
    + (s.wholeWord && s.partCount ? `. ${fmtNum(s.partCount, 0)} more inside a longer word` : '')
    + (s.hiddenCount ? `, ${s.hiddenCount} more on hidden layers` : '');
  box.querySelector('.fd-pos').textContent = s.cur >= 0 ? `${s.cur + 1} of ${R.length}` : `${R.length}`;
  let html = '', last = -1;
  R.forEach((r, i) => {
    if (r.sheetIdx !== last) {
      if (last >= 0) html += '</ul></li>';
      last = r.sheetIdx;
      const n = R.filter(x => x.sheetIdx === r.sheetIdx).length;
      const kind = ctx.doc.sheets[r.sheetIdx] && ctx.doc.sheets[r.sheetIdx].kind === 'model' ? 'model' : 'layout';
      html += `<li class="fd-group"><p class="tp-group-h">${iconHTML(kind)}<span>${esc(sheetName(ctx, r.sheetIdx))}</span><span class="tp-pill">${n}</span>${r.sheetIdx === ctx.sheetIdx ? '<span class="fd-here">On screen</span>' : ''}</p><ul class="tp-list">`;
    }
    // the first part of a longer word on this sheet: a heading
    if (r.exact === false && (i === 0 || R[i - 1].sheetIdx !== r.sheetIdx || R[i - 1].exact !== false)) {
      const n = R.filter(x => x.sheetIdx === r.sheetIdx && x.exact === false).length;
      html += `<li class="fd-sub">Inside a longer word (${n})</li>`;
    }
    html += `<li><button type="button" class="fd-item${i === s.cur ? ' cur' : ''}" data-i="${i}" aria-current="${i === s.cur}"><span class="fd-t">${highlight(r, q, s.matchCase)}</span><span class="fd-l" title="${esc('Layer ' + (r.layer || '0'))}">Layer ${esc(layerShortName(r.layer || '0'))}</span></button></li>`;
  });
  html += '</ul></li>';
  list.innerHTML = html;
  const cur = list.querySelector('.fd-item.cur');
  if (cur) cur.scrollIntoView({ block: 'nearest' });
}

async function go(ctx, i) {
  const s = st(ctx);
  const R = s.results;
  if (!R.length) return;
  s.cur = ((i % R.length) + R.length) % R.length;
  const r = R[s.cur];
  drawList(ctx);
  if (r.sheetIdx !== ctx.sheetIdx) await ctx.ui.selectSheet(r.sheetIdx);
  // zoom so the text is easy to read: about 30 px high on screen, never further out than the whole sheet
  const h = Math.max(r.hMM || 2.5, 0.2);
  const half = Math.max(h * 9, 4);
  ctx.viewer.zoomTo({ x0: r.xmm - half, y0: r.ymm - half * 0.6, x1: r.xmm + half, y1: r.ymm + half * 0.6 }, { maxZoom: 30 / h });
  pulse(ctx, r);
}
function pulse(ctx, r) {
  const s = st(ctx);
  s.pulse = { r, t0: performance.now() };
  const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  const tick = () => {
    s.raf = 0;
    if (!s.pulse) return;
    ctx.viewer.requestOverlay();
    if (!reduce && performance.now() - s.pulse.t0 < 1600) s.raf = requestAnimationFrame(tick);
  };
  if (s.raf) cancelAnimationFrame(s.raf);
  tick();
}

// box around a result on the screen (text runs to the right of its insertion point, rotated by rotDeg)
function resultBox(ctx, r) {
  const V = ctx.viewer;
  if (Array.isArray(r.box) && r.box.length === 4) {
    // the matched characters (engine), with a little room around them
    const c = r.box.reduce((a, p) => [a[0] + p[0] / 4, a[1] + p[1] / 4], [0, 0]);
    const pad = Math.max(r.hMM || 1, 0.2) * 0.35;
    return r.box.map(p => { const dx = p[0] - c[0], dy = p[1] - c[1], l = Math.hypot(dx, dy) || 1; return V.sheetToScreen(p[0] + dx / l * pad, p[1] + dy / l * pad); });
  }
  const h = Math.max(r.hMM || 2.5, 0.2), w = h * 0.62 * Math.min(Math.max(String(r.text).length, 1), 40);
  const a = (r.rotDeg || 0) * Math.PI / 180, c = Math.cos(a), sn = Math.sin(a);
  const pts = [[-h * 0.3, -h * 0.35], [w + h * 0.3, -h * 0.35], [w + h * 0.3, h * 1.35], [-h * 0.3, h * 1.35]]
    .map(([x, y]) => V.sheetToScreen(r.xmm + x * c - y * sn, r.ymm + x * sn + y * c));
  return pts;
}

export default {
  id: 'find', label: 'Find', icon: 'tool-find', kind: 'panel',
  hint: 'Search every sheet for a word or number',
  init(ctx) {
    const v = ctx.store.get('find');
    if (v && typeof v === 'object') Object.assign(st(ctx), { q: v.q || '', matchCase: !!v.matchCase, wholeWord: !!v.wholeWord, skipHidden: v.skipHidden !== false });
  },
  panel(box, ctx) {
    const s = st(ctx);
    s.box = box;
    if (!can(ctx)) {
      box.innerHTML = '<div class="tp-empty">' + iconHTML('tool-find') + '<strong>Find is not ready in this version</strong><span>Please check again after the next update.</span></div>';
      return () => { s.box = null; };
    }
    box.innerHTML = `
      <label class="tp-search">${iconHTML('search')}<input type="search" enterkeyhint="search" placeholder="Search text on every sheet" aria-label="Search text" autocomplete="off" spellcheck="false"></label>
      <div class="fd-opts">
        <label class="fd-opt"><input type="checkbox" class="fd-case"><span>Match case</span></label>
        <label class="fd-opt" title="Only the exact word: D-11 finds D-11 but not WD-110"><input type="checkbox" class="fd-word"><span>Exact word</span></label>
        <label class="fd-opt"><input type="checkbox" class="fd-hid"><span>Skip hidden layers</span></label>
      </div>
      <div class="fd-bar"><p class="tp-count-line fd-count" role="status" aria-live="polite"></p>
        <div class="fd-nav" hidden><span class="fd-pos"></span>
          <button class="tp-icon-btn fd-prev" type="button" aria-label="Previous result" title="Previous (Shift+Enter)">${iconHTML('chev-up')}</button>
          <button class="tp-icon-btn fd-next" type="button" aria-label="Next result" title="Next (Enter)">${iconHTML('chev-down')}</button></div></div>
      <ul class="tp-list fd-list" aria-label="Results"></ul>`;
    const input = box.querySelector('input[type="search"]');
    const mc = box.querySelector('.fd-case'), ww = box.querySelector('.fd-word'), hid = box.querySelector('.fd-hid');
    input.value = s.q; mc.checked = s.matchCase; ww.checked = s.wholeWord; hid.checked = s.skipHidden;
    hid.closest('label').hidden = typeof ctx.engine.listLayers !== 'function';
    const later = () => { clearTimeout(s.timer); s.timer = setTimeout(() => run(ctx), 220); };
    input.addEventListener('input', () => { s.q = input.value; later(); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); clearTimeout(s.timer); if (s.q.trim() && !s.results.length && !s.busy) run(ctx).then(() => go(ctx, 0)); else go(ctx, s.cur + (e.shiftKey ? -1 : 1)); if (ctx.isPhone) input.blur(); }
    });
    mc.onchange = () => { s.matchCase = mc.checked; run(ctx); };
    ww.onchange = () => { s.wholeWord = ww.checked; run(ctx); };
    hid.onchange = () => { s.skipHidden = hid.checked; run(ctx); };
    box.querySelector('.fd-prev').onclick = () => go(ctx, s.cur - 1);
    box.querySelector('.fd-next').onclick = () => go(ctx, s.cur + 1);
    box.querySelector('.fd-list').addEventListener('click', (e) => { const b = e.target.closest('.fd-item'); if (b) go(ctx, +b.dataset.i); });
    if (s.q.trim()) run(ctx); else drawList(ctx);
    if (!ctx.isPhone) requestAnimationFrame(() => { input.focus({ preventScroll: true }); input.select(); });
    return () => { if (s.box === box) s.box = null; clearTimeout(s.timer); };
  },
  activate() {},
  deactivate(ctx) { const s = st(ctx); s.pulse = null; s.cur = -1; },
  onSheet(ctx) { ctx.viewer.requestOverlay(); },
  onKey(e, ctx) {
    const s = st(ctx);
    if ((e.key === 'Enter' || e.key === 'F3') && s.results.length) { go(ctx, s.cur + (e.shiftKey ? -1 : 1)); return true; }
    return false;
  },
  onPointer() { return false; },
  drawOverlay(g, ctx) {
    if (ctx.activeTool !== 'find') return;
    const s = st(ctx);
    const here = s.results.filter(r => r.sheetIdx === ctx.sheetIdx);
    if (!here.length) return;
    // every result on this sheet: a soft gold box; the current one: a strong box and a pulse
    for (const r of here) {
      if (s.pulse && r === s.pulse.r) continue;
      const p = resultBox(ctx, r);
      g.beginPath(); p.forEach((q, i) => (i ? g.lineTo(q.x, q.y) : g.moveTo(q.x, q.y))); g.closePath();
      g.fillStyle = 'rgba(242, 196, 64, .28)'; g.fill();
      g.lineWidth = 1.25; g.strokeStyle = 'rgba(174, 143, 65, .9)'; g.stroke();
    }
    if (s.pulse && s.pulse.r.sheetIdx === ctx.sheetIdx) {
      const p = resultBox(ctx, s.pulse.r);
      const cx = p.reduce((a, q) => a + q.x, 0) / 4, cy = p.reduce((a, q) => a + q.y, 0) / 4;
      g.beginPath(); p.forEach((q, i) => (i ? g.lineTo(q.x, q.y) : g.moveTo(q.x, q.y))); g.closePath();
      g.fillStyle = 'rgba(242, 196, 64, .35)'; g.fill();
      g.lineWidth = 2.5; g.strokeStyle = '#1343c0'; g.stroke();
      const k = Math.min(1, (performance.now() - s.pulse.t0) / 1600);
      if (k < 1) {
        const R0 = Math.max(18, Math.hypot(p[1].x - p[0].x, p[1].y - p[0].y) / 2 + 8);
        for (const off of [0, 0.35]) {
          const kk = Math.max(0, Math.min(1, (k - off) / 0.65));
          if (kk <= 0 || kk >= 1) continue;
          g.beginPath(); g.arc(cx, cy, R0 + kk * 48, 0, Math.PI * 2);
          g.lineWidth = 3 * (1 - kk) + 0.5; g.strokeStyle = `rgba(19, 67, 192, ${0.65 * (1 - kk)})`; g.stroke();
        }
      }
    }
  },
};
