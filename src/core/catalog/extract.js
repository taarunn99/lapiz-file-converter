// Tables of block attribute values (engine.blockSchedule, what AutoCAD's DATAEXTRACTION gives for block attributes)
// and point coordinates (idPoint, what AutoCAD's ID command gives).
//
// blockSchedule: for every symbol (block) whose references carry values (attributes), such as door and window tags
// or room tags: one row per block reference, one column per value name (attribute tag), and the rows grouped by
// their values with a count per distinct combination (a door schedule's QTY column). The references taken are those
// Symbols counts (catalog/blocks.js): AutoCAD COUNT (visible references in model space, nested ones included, block
// arrays counted row by column), or what one sheet shows, or every visible reference of model and paper space.
// Columns follow the order of the attribute definitions in the block (the order AutoCAD lists them), then any other
// value name found on the references. Constant attributes (stored once in the block, not on each reference) are
// columns too, with their one value, as DATAEXTRACTION lists them. Invisible attributes are listed (they are data).
import { blockInstances } from './blocks.js';
import { rootSpaces } from './layers.js';
import { sheetParts, partShows } from './findtext.js';
import { blockLabel } from './names.js';
import { decodeTextCodes, mtextPlain } from '../text.js';

function attText(a) {
  try {
    if (a.mtextFlag && a.mtext && a.mtext.text) return mtextPlain(a.mtext.text).replace(/\n/g, ' ');
    const t = typeof a.text === 'string' ? a.text : a.text && typeof a.text.text === 'string' ? a.text.text : '';
    return decodeTextCodes(t).map(r => r.text).join('');
  } catch (e) { return String(a.text || ''); }
}
const natural = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });

// Attribute definitions of a block, in order: [{ tag, prompt, constant, invisible, value (constants) }]
function attDefs(block) {
  const out = [];
  for (const e of (block && block.entities) || []) {
    if (e.type !== 'ATTDEF') continue;
    const tag = String(e.tag || (e.text && e.text.tag) || '');
    if (!tag || out.some(d => d.tag === tag)) continue;
    const flags = e.flags != null ? e.flags : (e.text && e.text.flags) || 0;
    out.push({ tag, prompt: String(e.prompt || ''), constant: !!(flags & 2), invisible: !!(flags & 1), value: flags & 2 ? attText(e) : null });
  }
  return out;
}

// The references Symbols counts for these options (the same rule as catalog/blocks.js countBlocks).
// o: { sheetIdx (what that sheet shows), allSpaces (model and paper space), includeHidden }
function countedInstances(doc, scene, states, o) {
  const drawing = doc.drawing;
  if (!drawing._catInstances || drawing._catInstancesX !== false) {
    drawing._catInstances = blockInstances(drawing, { includeXrefs: false });
    drawing._catInstancesX = false;
  }
  const inst = drawing._catInstances;
  const z = states.get('0') || { frozen: false, hide: false };
  const S = (n) => states.get(n) || z;
  const shown = (it) => !S(it.layer).hide && !it.chain.some(l => S(l).frozen);
  const msRoot = rootSpaces(drawing)[0];
  if (o.sheetIdx == null) return inst.filter(it => (o.allSpaces ? true : it.root === msRoot) && (o.includeHidden || shown(it)));
  const raw = doc.sheetsRaw[o.sheetIdx];
  if (raw.kind === 'model') return inst.filter(it => it.root === msRoot && shown(it));
  const proot = drawing.blocksByHandle.get(String(raw.layout.paperSpaceTableId).toUpperCase());
  const parts = sheetParts(doc, o.sheetIdx, scene);
  const pp = parts.find(p => p.kind === 'paper');
  return inst.filter(it => {
    if (!shown(it)) return false;
    const probe = { layers: it.chain.concat(it.layer) };
    if (it.root === proot) { if (!pp) return false; const q = pp.P(it.pos[0], it.pos[1], it.pos[2]); return partShows(pp, probe, q[0], q[1]); }
    if (it.root !== msRoot) return false;
    for (const part of parts) {
      if (part.kind !== 'model') continue;
      const q = part.P(it.pos[0], it.pos[1], it.pos[2]);
      if (partShows(part, probe, q[0], q[1])) return true;
    }
    return false;
  });
}

// Returns [{ name, label, from, unnamed, tags: [{ tag, prompt, constant, invisible }], count, rows: [{ handle, layer,
// values: [...], x, y, z, space, copy }], groups: [{ values: [...], count }] }], sorted by name; only symbols with
// at least one value name. Rows are in the order of their values (natural order: D-2 before D-10).
export function blockSchedule(doc, scene, states, o = {}) {
  const drawing = doc.drawing;
  const msRoot = rootSpaces(drawing)[0];
  const list = countedInstances(doc, scene, states, o);
  const byName = new Map();
  for (const it of list) {
    let t = byName.get(it.name);
    if (!t) {
      const b = drawing.blocks.get(it.name);
      const defs = attDefs(b);
      t = { name: it.name, defs, tags: defs.map(d => d.tag), rows: [], extra: new Set() };
      byName.set(it.name, t);
    }
    const vals = new Map();
    for (const a of it.attrs) {
      const tag = a.tag;
      if (!tag) continue;
      if (!t.tags.includes(tag)) { t.tags.push(tag); t.extra.add(tag); }
      const prev = vals.get(tag);
      vals.set(tag, prev == null ? a.value : prev === a.value ? prev : prev + '; ' + a.value);
    }
    t.rows.push({ handle: it.handle, layer: it.layer, vals, x: it.pos[0], y: it.pos[1], z: it.pos[2] || 0, space: it.root === msRoot ? 'model' : 'paper', copy: it.copy });
  }
  const out = [];
  for (const t of byName.values()) {
    if (!t.tags.length) continue;
    const consts = new Map(t.defs.filter(d => d.constant).map(d => [d.tag, d.value]));
    // a reference with no value of its own for a tag: the constant's value, else empty
    if (!t.rows.some(r => r.vals.size) && !consts.size) continue;
    const tags = t.tags.map(tag => { const d = t.defs.find(x => x.tag === tag); return { tag, prompt: d ? d.prompt : '', constant: !!(d && d.constant), invisible: !!(d && d.invisible) }; });
    const rows = t.rows.map(r => ({ handle: r.handle, layer: r.layer, x: r.x, y: r.y, z: r.z, space: r.space, copy: r.copy,
      values: t.tags.map(tag => (r.vals.has(tag) ? r.vals.get(tag) : consts.has(tag) ? consts.get(tag) : '')) }));
    const cmpRows = (a, b) => { for (let i = 0; i < a.values.length; i++) { const c = natural(a.values[i], b.values[i]); if (c) return c; } return 0; };
    rows.sort(cmpRows);
    const groups = [];
    for (const r of rows) {
      const g = groups[groups.length - 1];
      if (g && g.values.every((v, i) => v === r.values[i])) g.count++;
      else groups.push({ values: r.values.slice(), count: 1 });
    }
    const lb = blockLabel(t.name);
    out.push({ name: t.name, label: lb.label, from: lb.from, unnamed: lb.unnamed, tags, count: rows.length, rows, groups });
  }
  out.sort((a, b) => natural(a.label, b.label) || natural(a.name, b.name));
  return out;
}

// Tables for Excel and CSV: the grouped schedule (one row per distinct combination of values, with its count) and the
// list of every reference. names: which symbols (null = all in the schedule list).
export function scheduleTables(list, names = null) {
  const sel = names ? list.filter(t => names.includes(t.name)) : list;
  const grouped = [], each = [];
  for (const t of sel) {
    const nm = t.label + (t.from ? ' (from ' + t.from + ')' : '');
    grouped.push(['Symbol (block)', ...t.tags.map(x => x.tag), 'Count']);
    for (const g of t.groups) grouped.push([nm, ...g.values, g.count]);
    grouped.push(['Total ' + nm, ...t.tags.map(() => ''), t.count]);
    grouped.push([]);
    each.push(['Symbol (block)', ...t.tags.map(x => x.tag), 'Layer', 'X', 'Y', 'Space', 'AutoCAD handle', 'Name in the file']);
    for (const r of t.rows) each.push([nm, ...r.values, r.layer, r.x, r.y, r.space === 'paper' ? 'Paper' : 'Model', r.handle || '', t.name]);
    each.push([]);
  }
  while (grouped.length && !grouped[grouped.length - 1].length) grouped.pop();
  while (each.length && !each[each.length - 1].length) each.pop();
  return { grouped, each };
}

// ---------- point coordinates (AutoCAD ID) ----------
// The drawing coordinates of a point on the sheet: snapped to the drawing when an object point is within tolMM (end,
// middle, centre, quarter point, point object or dimension point, symbol insert point, crossing), then exact and in
// the drawing's coordinates (model coordinates through a view of a layout; paper coordinates on the sheet itself).
// Otherwise the point under the finger, marked approximate.
export const ID_MODES = ['endpoint', 'midpoint', 'center', 'quadrant', 'node', 'insertion', 'intersection'];
export function idPoint(ix, xmm, ymm, tolMM) {
  let sn = null;
  try { sn = ix.snap(xmm, ymm, tolMM, { modes: ID_MODES }); } catch (e) { sn = null; }
  if (sn) return { x: sn.world.x, y: sn.world.y, z: sn.world.z || 0, snapped: true, kind: sn.kind, exact: sn.exact !== false, space: sn.space, viewportId: sn.viewportId, units: sn.units, xmm: sn.xmm, ymm: sn.ymm, id: sn.id };
  const f = ix.freePoint(xmm, ymm);
  if (!f) return null;
  return { x: f.x, y: f.y, z: f.z || 0, snapped: false, kind: null, exact: false, space: f.space, viewportId: f.viewportId, units: f.units, xmm, ymm, overlap: !!f.overlap };
}
