// Block counts (engine.countBlocks). count is AutoCAD's COUNT number: block references in MODEL SPACE that are
// visible (not hidden by layers), nested references included; xrefs and paper space left out. Further fields give
// the rest: hidden (model space references hidden by layers), paperSpace (visible references in paper space), all
// (every reference anywhere, hidden or not), bySheet, overlapping (references lying exactly on another reference of
// the same block: same insertion point, scale, rotation and mirror; AutoCAD COUNT flags these).
// - references nested inside other blocks are counted (top and nested are given apart);
// - a block array (MINSERT) counts rows x columns references;
// - a dynamic block whose grips were used is stored as an anonymous block (*U...): it is counted under the dynamic
//   block it came from (ACDB_BLOCKREPRESENTATION_DATA, read in rawdyn.js); an anonymous block with no such link keeps
//   its own name and is marked anonymous;
// - external references (xrefs) and blocks inside them are not blocks of this drawing and are not counted (unless
//   opts.includeXrefs); blocks of dimensions and tables are not block references and are never counted;
// - visible: references not hidden by layers (their own layer off, frozen or not printed, or the layer of a block
//   reference they are nested in frozen), with the layer overrides of the view;
// - bySheet: references visible on each sheet: the Model sheet shows model space; a layout shows its paper space and
//   the model space references whose insertion point is inside one of its viewports (not on a layer frozen there).
//   A reference seen in two viewports of the same sheet counts once on that sheet.
import { IDENT, mmul, apply, translate, scale, rotZ, ocsMatrix } from '../math3.js';
import { decodeTextCodes, mtextPlain } from '../text.js';
import { rootSpaces } from './layers.js';
import { sheetParts, partShows } from './findtext.js';
import { blockLabel } from './names.js';

function attValue(a) {
  try {
    if (a.mtextFlag && a.mtext && a.mtext.text) return mtextPlain(a.mtext.text).replace(/\n/g, ' ');
    const t = typeof a.text === 'string' ? a.text : a.text && typeof a.text.text === 'string' ? a.text.text : '';
    return decodeTextCodes(t).map(r => r.text).join('');
  } catch (e) { return String(a.text || ''); }
}
const isXrefBlock = (b) => !!b && (!!((b.flags || 0) & 12) || !!b.xrefPath);

// All block reference instances: [{ name (counted name), blockName (stored), handle, layer (as drawn), chain (layers
// of the references it is nested in), depth, root (model space or paper space block), pos (world / paper point of
// its insertion point), attrs: [{ tag, value }] }]
export function blockInstances(drawing, o = {}) {
  const { blocks, blocksByHandle } = drawing;
  const raw = drawing.extra && drawing.extra.raw;
  const dyn = (raw && raw.dynParents) || {};
  // *U block -> parent from any of its references that has the link
  const uParent = new Map();
  const walkAll = (ents) => { for (const e of ents || []) if (e.type === 'INSERT' && e.name && /^\*U/i.test(e.name)) { const p = dyn[String(e.handle).toUpperCase()]; const b = p && blocksByHandle.get(p); if (b && !uParent.has(e.name)) uParent.set(e.name, b.name); } };
  for (const b of drawing.db.tables.BLOCK_RECORD.entries) walkAll(b.entities);
  walkAll(drawing.db.entities);
  const countedName = (e) => {
    const p = dyn[String(e.handle).toUpperCase()];
    const b = p && blocksByHandle.get(p);
    if (b) return b.name;
    return uParent.get(e.name) || e.name;
  };
  const out = [];
  let budget = o.limit || 2000000;
  function walk(ents, M, inherit, chain, depth, root, stack) {
    for (const e of ents || []) {
      if (e.type !== 'INSERT' || !e.name) continue;
      const b = blocks.get(e.name);
      if (isXrefBlock(b) && !o.includeXrefs) continue;
      if (!o.includeXrefs && /\|/.test(e.name)) continue; // a block of an external reference
      if (stack.includes(e.name) || depth > 100) continue;
      const layer = e.layer === '0' && inherit != null ? inherit : (e.layer || '0');
      const rows = Math.max(1, e.rowCount || 1), cols = Math.max(1, e.columnCount || 1);
      const bp = b ? (b.basePoint || { x: 0, y: 0, z: 0 }) : { x: 0, y: 0, z: 0 };
      const Mo = mmul(M, ocsMatrix(e.extrusionDirection));
      const ip = e.insertionPoint || { x: 0, y: 0, z: 0 };
      const attrs = (e.attribs || []).map(a => ({ tag: String(a.tag || ''), value: attValue(a), invisible: !!(a.flags & 1) }));
      const name = countedName(e);
      for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
        if (--budget < 0) return;
        let Mi = mmul(Mo, translate(ip.x, ip.y, ip.z || 0));
        Mi = mmul(Mi, rotZ(e.rotation || 0));
        if (rows > 1 || cols > 1) Mi = mmul(Mi, translate(c * (e.columnSpacing || 0), r * (e.rowSpacing || 0), 0));
        const pos = apply(Mi, 0, 0, 0);
        const Ms = mmul(Mi, scale(e.xScale || 1, e.yScale || 1, e.zScale || 1));
        out.push({ name, blockName: e.name, handle: e.handle != null ? String(e.handle) : null, layer, chain, depth, root, pos, M: Ms, attrs, copy: rows * cols > 1 ? [r, c] : null, dynamic: name !== e.name });
        if (b && !isXrefBlock(b) || (b && o.includeXrefs)) {
          const Mb = mmul(Ms, translate(-bp.x, -bp.y, -(bp.z || 0)));
          walk(b.entities, Mb, layer, chain.concat(layer), depth + 1, root, stack.concat(e.name));
        }
      }
    }
  }
  for (const r of rootSpaces(drawing)) walk(r.entities, IDENT, null, [], 0, r, []);
  return out;
}

// states: layer states (layers.js layerStates) of the view. o: { sheetIdx, allSpaces, includeHidden, keepEmpty,
// includeXrefs }. Rows with count 0 are left out unless keepEmpty.
export function countBlocks(doc, scene, states, o = {}) {
  const drawing = doc.drawing;
  if (!drawing._catInstances || drawing._catInstancesX !== !!o.includeXrefs) {
    drawing._catInstances = blockInstances(drawing, { includeXrefs: !!o.includeXrefs });
    drawing._catInstancesX = !!o.includeXrefs;
  }
  const inst = drawing._catInstances;
  const z = states.get('0') || { frozen: false, hide: false };
  const S = (n) => states.get(n) || z;
  const shown = (it) => !S(it.layer).hide && !it.chain.some(l => S(l).frozen);
  // which root (space) each sheet shows
  const msRoot = rootSpaces(drawing)[0];
  const sheetRoots = new Map(); // idx -> paper block
  for (const s of doc.sheetsRaw) if (s.kind === 'layout' && s.layout) sheetRoots.set(s, drawing.blocksByHandle.get(String(s.layout.paperSpaceTableId).toUpperCase()));
  const bySheetSets = new Map();
  const sheetList = o.sheetIdx != null ? [o.sheetIdx] : doc.sheets.map(s => s.index);
  for (const idx of sheetList) {
    const raw = doc.sheetsRaw[idx];
    const seen = new Set();
    if (raw.kind === 'model') { inst.forEach((it, k) => { if (it.root === msRoot && shown(it)) seen.add(k); }); }
    else {
      const proot = sheetRoots.get(raw);
      const parts = sheetParts(doc, idx, scene);
      inst.forEach((it, k) => {
        if (!shown(it)) return;
        const probe = { layers: it.chain.concat(it.layer) };
        if (it.root === proot) {
          const pp = parts.find(p => p.kind === 'paper');
          if (!pp) return;
          const q = pp.P(it.pos[0], it.pos[1], it.pos[2]);
          if (partShows(pp, probe, q[0], q[1])) seen.add(k);
        } else if (it.root === msRoot) {
          for (const part of parts) {
            if (part.kind !== 'model') continue;
            const q = part.P(it.pos[0], it.pos[1], it.pos[2]);
            if (partShows(part, probe, q[0], q[1])) { seen.add(k); break; }
          }
        }
      });
    }
    bySheetSets.set(idx, seen);
  }
  const rows = new Map();
  const tol = (v) => Math.round(v * 1e6) / 1e6;
  inst.forEach((it, k) => {
    let r = rows.get(it.name);
    if (!r) {
      const b = drawing.blocks.get(it.name);
      const lb = blockLabel(it.name);
      r = { name: it.name, displayName: displayName(it.name, b), label: lb.label, from: lb.from, inside: lb.inside, unnamed: lb.unnamed, empty: !b || !(b.entities || []).length, count: 0, top: 0, nested: 0, hidden: 0, paperSpace: 0, all: 0, overlapping: 0, bySheet: {}, layers: [], attributes: {}, variants: [], anonymous: /^\*/.test(it.name), dynamic: false, _layers: new Set(), _var: new Set(), _at: new Set() };
      rows.set(it.name, r);
    }
    if (it.dynamic) { r.dynamic = true; r._var.add(it.blockName); }
    for (const [idx, set] of bySheetSets) if (set.has(k)) r.bySheet[idx] = (r.bySheet[idx] || 0) + 1;
    const vis = shown(it), inModel = it.root === msRoot;
    r.all++;
    if (inModel && !vis) r.hidden++;
    if (!inModel && vis) r.paperSpace++;
    // the counted set: AutoCAD COUNT (model space, visible), or what one sheet shows
    const counted = o.sheetIdx != null ? bySheetSets.get(o.sheetIdx).has(k) : (o.allSpaces ? (vis || o.includeHidden) : inModel && (vis || o.includeHidden));
    if (!counted) return;
    r.count++;
    if (it.depth) r.nested++; else r.top++;
    r._layers.add(it.layer);
    const at = it.root.handle + '|' + it.M.map(tol).join(',');
    if (r._at.has(at)) r.overlapping++; else r._at.add(at);
    for (const a of it.attrs) {
      const t = r.attributes[a.tag] || (r.attributes[a.tag] = {});
      t[a.value] = (t[a.value] || 0) + 1;
    }
  });
  const res = [];
  for (const r of rows.values()) {
    r.layers = [...r._layers].sort(); r.variants = [...r._var].sort();
    delete r._layers; delete r._var; delete r._at;
    if (!r.count && (o.sheetIdx != null || !o.keepEmpty)) continue;
    res.push(r);
  }
  res.sort((a, b) => b.count - a.count || String(a.displayName).localeCompare(String(b.displayName)));
  return res;
}

// Name to show: the symbol's own name (bound xref blocks "XREF$0$INNER$0$NAME" show as NAME (from XREF)); symbols
// with only a code for a name (*U191, A$C69EE63EB) show as "Unnamed symbol". The real name stays in name.
function displayName(name) {
  const lb = blockLabel(name);
  return lb.from ? `${lb.label} (from ${lb.from})` : lb.label;
}
