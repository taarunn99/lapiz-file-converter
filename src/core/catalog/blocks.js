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
// - outside: how many of the counted model space references lie far outside the plan (see planOf below; they stay in
//   count, as in AutoCAD COUNT), outsideAt: [{ handle, pos, dist (drawing units) }] of the first 50 of them;
// - refSets: [[layer, [values], references on this layer with exactly these values, how many of them far outside]].
// The result array has .plan = { how: 'sheets' | 'extents', regions, farShare } | null.
import { IDENT, mmul, apply, translate, scale, rotZ, ocsMatrix } from '../math3.js';
import { decodeTextCodes, mtextPlain } from '../text.js';
import { rootSpaces } from './layers.js';
import { sheetParts, partShows, insidePolys } from './findtext.js';
import { blockLabel } from './names.js';
import { viewExtents } from '../../render/render.js';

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

// ---------- symbols far outside the plan ----------
// AutoCAD COUNT counts every visible symbol in the Model, also one left far away from the drawing (a floor gully
// dropped 42 m off the building, a leftover of another plan). Such a symbol is on no printed sheet, so adding it to a
// quote is a mistake. "The plan" is what the sheets print of the Model: for every view (viewport) of every layout,
// the extents of the objects it shows (the Model sheet's rule, render.js viewExtents, which leaves out isolated
// strays), within the view's outline. A drawing whose layouts show nothing of the Model uses the Model's main extents
// (the same rule over the whole Model). A symbol is far outside the plan when its insertion point is inside no view
// and further from the shown objects than FAR_SHARE of their size (the larger side, in drawing units): a door cut by
// the edge of a view, or a symbol just beside the plan, is not flagged. The symbol is still counted (the AutoCAD
// COUNT number stays); rows give how many of their references are far outside.
const FAR_SHARE = 0.1;
// a point of a compiled object, to tell which view shows it
function anchorOf(p) {
  if ((p.t === 'path' || p.t === 'hatch') && p.d && p.d.length >= 4) return p.d;
  if (p.t === 'text' && p.org) return [0, p.org[0], p.org[1], p.org[2]];
  if (p.t === 'point' && p.at) return [0, p.at[0], p.at[1], p.at[2]];
  if (p.t === 'face' && p.pts && p.pts.length) return [0, p.pts[0][0], p.pts[0][1], p.pts[0][2]];
  return null;
}
// a region of the plan: what one view shows, as a box on its sheet (sheet mm) and the view's scale
function regionOf(part, prims, polys, shows) {
  const A = part.vt.A, t = part.vt.t;
  const x = [A[0], A[1], A[2]], y = [A[3], A[4], A[5]];
  const z = [x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]], lz = Math.hypot(z[0], z[1], z[2]) || 1;
  const ext = viewExtents(prims, { x, y, z: z.map(v => v / lz) }, shows);
  if (!ext) return null;
  const b = [ext.box[0] + t[0], ext.box[1] + t[1], ext.box[2] + t[0], ext.box[3] + t[1]];
  const cut = (c) => { b[0] = Math.max(b[0], c[0]); b[1] = Math.max(b[1], c[1]); b[2] = Math.min(b[2], c[2]); b[3] = Math.min(b[3], c[3]); };
  if (polys) { const c = [Infinity, Infinity, -Infinity, -Infinity]; for (const pl of polys) for (const q of pl) { c[0] = Math.min(c[0], q[0]); c[1] = Math.min(c[1], q[1]); c[2] = Math.max(c[2], q[0]); c[3] = Math.max(c[3], q[1]); } cut(c); }
  if (part.plot) cut(part.plot);
  const k = (Math.hypot(A[0], A[3]) + Math.hypot(A[1], A[4])) / 2; // sheet mm per drawing unit
  if (!(k > 0) || !(b[2] >= b[0] && b[3] >= b[1])) return null;
  return { P: part.P, polys, plot: part.plot, box: b, k, size: Math.max(b[2] - b[0], b[3] - b[1], 1e-9) / k };
}
const drawn = (p) => p.t !== 'xline' && !p.meshFace;
// { how: 'sheets' | 'extents', regions } or null (nothing to compare with)
export function planOf(doc, scene) {
  const regions = [], clips = []; // clips: every view, also one that shows nothing (a symbol inside it is on the sheet)
  let prims = null;
  for (let i = 0; i < doc.sheetsRaw.length; i++) {
    if (doc.sheetsRaw[i].kind !== 'layout') continue;
    let parts = [];
    try { parts = sheetParts(doc, i, scene); } catch (e) { continue; }
    for (const part of parts) {
      if (part.kind !== 'model' || !part.clip) continue;
      clips.push({ P: part.P, polys: part.clip, plot: part.plot });
      if (!prims) prims = scene.modelPrims() || [];
      const shows = (p) => { if (!drawn(p)) return false; const a = anchorOf(p); if (!a) return false; const q = part.P(a[1], a[2], a[3]); return partShows(part, p, q[0], q[1]); };
      const r = regionOf(part, prims, part.clip, shows);
      if (r) regions.push(r);
    }
  }
  if (regions.length) return { how: 'sheets', regions, clips };
  const mi = doc.sheetsRaw.findIndex(s => s.kind === 'model');
  if (mi < 0) return null;
  let parts = [];
  try { parts = sheetParts(doc, mi, scene); } catch (e) { return null; }
  const part = parts.find(p => p.kind === 'model');
  const r = part && regionOf(part, part.prims || [], null, drawn);
  return r ? { how: 'extents', regions: [r], clips } : null;
}
// How far a world point is from the plan: { dist (drawing units), size (of the region it is least far from, relative
// to its size), share (dist / size) }; dist 0 when the point is inside a view of a layout (on a sheet), even a view that
// shows nothing else, or inside the extents of what the views show.
export function outsidePlan(plan, pos) {
  let best = null;
  for (const C of plan.clips || []) {
    const q = C.P(pos[0], pos[1], pos[2] || 0), pl = C.plot;
    if ((!pl || (q[0] >= pl[0] && q[0] <= pl[2] && q[1] >= pl[1] && q[1] <= pl[3])) && insidePolys(C.polys, q[0], q[1])) return { dist: 0, size: 0, share: 0 };
  }
  for (const R of plan.regions) {
    const q = R.P(pos[0], pos[1], pos[2] || 0);
    const b = R.box;
    const d = Math.hypot(Math.max(b[0] - q[0], 0, q[0] - b[2]), Math.max(b[1] - q[1], 0, q[1] - b[3]));
    const dist = d / R.k, share = dist / R.size;
    if (!best || share < best.share) best = { dist, size: R.size, share };
  }
  return best;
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
  // far outside the plan: only model space references counted for the Model (or the whole drawing)
  const modelCount = o.sheetIdx == null || (doc.sheetsRaw[o.sheetIdx] && doc.sheetsRaw[o.sheetIdx].kind === 'model');
  let plan = null;
  if (modelCount && o.outside !== false) {
    const plans = drawing._catPlans || (drawing._catPlans = new Map());
    const pk = (scene && scene.view) || 'saved';
    if (!plans.has(pk)) {
      try { plans.set(pk, planOf(doc, scene)); } catch (e) { if (o.debugPlaces) console.error(e); plans.set(pk, null); }
      while (plans.size > 4) plans.delete(plans.keys().next().value);
    }
    plan = plans.get(pk);
  }
  inst.forEach((it, k) => {
    let r = rows.get(it.name);
    if (!r) {
      const b = drawing.blocks.get(it.name);
      const lb = blockLabel(it.name);
      r = { name: it.name, displayName: displayName(it.name, b), label: lb.label, from: lb.from, inside: lb.inside, unnamed: lb.unnamed, empty: !b || !(b.entities || []).length, count: 0, top: 0, nested: 0, hidden: 0, paperSpace: 0, all: 0, overlapping: 0, outside: 0, outsideAt: [], bySheet: {}, layers: [], attributes: {}, refSets: [], variants: [], anonymous: /^\*/.test(it.name), dynamic: false, _layers: new Set(), _var: new Set(), _at: new Set() };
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
    let far = false;
    if (plan && it.root === msRoot) {
      const w = outsidePlan(plan, it.pos);
      if (o.debugPlaces) (r._places || (r._places = [])).push([w ? w.share : null, w ? w.dist : null, w ? w.size : null, it.pos]);
      if (w && w.share > FAR_SHARE) {
        far = true;
        r.outside++;
        if (r.outsideAt.length < 50) r.outsideAt.push({ handle: it.handle, pos: it.pos.slice(0, 3), dist: w.dist });
      }
    }
    for (const a of it.attrs) {
      const t = r.attributes[a.tag] || (r.attributes[a.tag] = {});
      t[a.value] = (t[a.value] || 0) + 1;
    }
    // each reference's layer and values together (a search for a value or a layer counts the references that match
    // once each: "window" counts the tags on the window tag layer, not every door and window tag)
    const key = it.layer + '\u0002' + [...new Set(it.attrs.map(a => a.value))].join('\u0001');
    const vs = r._vs || (r._vs = new Map());
    const c = vs.get(key) || [0, 0];
    c[0]++; if (far) c[1]++;
    vs.set(key, c);
  });
  const res = [];
  for (const r of rows.values()) {
    r.layers = [...r._layers].sort(); r.variants = [...r._var].sort();
    if (r._vs) r.refSets = [...r._vs].map(([k, c]) => { const [l, v] = k.split('\u0002'); return [l, v ? v.split('\u0001') : [], c[0], c[1]]; });
    delete r._layers; delete r._var; delete r._at; delete r._vs;
    if (!r.count && (o.sheetIdx != null || !o.keepEmpty)) continue;
    res.push(r);
  }
  res.sort((a, b) => b.count - a.count || String(a.displayName).localeCompare(String(b.displayName)));
  // how "the plan" was found, for the words on screen: 'sheets' (the views of the layouts) or 'extents' (the Model)
  res.plan = plan ? { how: plan.how, regions: plan.regions.length, farShare: FAR_SHARE } : null;
  return res;
}

// Name to show: the symbol's own name (bound xref blocks "XREF$0$INNER$0$NAME" show as NAME (from XREF)); symbols
// with only a code for a name (*U191, A$C69EE63EB) show as "Unnamed symbol". The real name stays in name.
function displayName(name) {
  const lb = blockLabel(name);
  return lb.from ? `${lb.label} (from ${lb.from})` : lb.label;
}
