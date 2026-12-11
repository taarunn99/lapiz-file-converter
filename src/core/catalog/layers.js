// Layer list and view-only layer switching (engine.listLayers, engine.setLayerOverrides).
//
// How hiding works (as AutoCAD does it):
// - an object is hidden when its layer is off, frozen or not plotted (the drawing as printed: Defpoints and layers
//   with "Plot" turned off are not printed);
// - an object on layer 0 inside a block takes the layer of the block reference (also for colour and linetype ByLayer),
//   through every level of nesting;
// - a block reference whose layer is frozen hides the whole block with everything in it, whatever their layers;
//   a block reference whose layer is only off hides the objects that take its layer (layer 0 inside, ByLayer) but not
//   the objects in the block that are on other layers;
// - layers frozen in a layout viewport stay hidden in that viewport (render.js), whatever the overrides say.
// Overrides: { [layerName]: true | false } turns a layer on (shown, thawed, printed) or off for viewing only;
// the key '*' gives the state of every layer not named (isolate: { '*': false, A: true }).
import { buildDrawing } from '../scene.js';
import { ACI, rgbInt } from '../colors.js';

const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// Overrides cleaned up: only boolean values, null when nothing is overridden. Names are matched without case
// (AutoCAD layer names are not case sensitive) against the drawing's layer table.
export function normalizeOverrides(drawing, ov) {
  if (!ov || typeof ov !== 'object') return null;
  const out = {};
  let n = 0;
  const byLower = new Map();
  for (const name of drawing.layers.keys()) byLower.set(String(name).toLowerCase(), name);
  for (const k of Object.keys(ov)) {
    const v = ov[k];
    if (typeof v !== 'boolean') continue;
    if (k === '*') { out['*'] = v; n++; continue; }
    const name = drawing.layers.has(k) ? k : byLower.get(String(k).toLowerCase());
    if (name == null) continue;
    out[name] = v; n++;
  }
  return n ? out : null;
}
export function overridesKey(ov) {
  if (!ov) return '';
  return Object.keys(ov).sort().map(k => (ov[k] ? '1' : '0') + k).join('\u0001');
}

// Per layer: frozen (hides whole block references on it) and hide (hides objects drawn on it).
export function layerStates(drawing, ov) {
  const st = new Map();
  for (const [name, L] of drawing.layers) {
    let frozen = !!L.frozen, hide = !!(L.off || L.frozen || (drawing.noPlot && drawing.noPlot(L)));
    const o = ov ? (own(ov, name) ? ov[name] : ov['*']) : undefined;
    if (o === true) { frozen = false; hide = false; } else if (o === false) hide = true;
    st.set(name, { frozen, hide });
  }
  return st;
}

// Filter for prims compiled with tagLayers: true when the prim shows with these layer states.
export function visFilter(states) {
  const z = states.get('0') || { frozen: false, hide: false };
  const S = (n) => states.get(n) || z; // unknown layer names take layer 0, as scene.js layerOf does
  const memo = new Map();
  return (p) => {
    const v = p.vis;
    if (!v) return true;
    let r = memo.get(v);
    if (r === undefined) {
      r = true;
      for (const n of v.f) if (S(n).frozen) { r = false; break; }
      if (r) for (const n of v.o) if (S(n).hide) { r = false; break; }
      memo.set(v, r);
    }
    return r;
  };
}

// ---------- layer list ----------
function layerRgb(L) {
  if (L.colorIndex === 256 || L.colorIndex == null) return { rgb: rgbInt(L.color ?? 0xffffff), aci: null };
  const ci = Math.abs(L.colorIndex) || 7;
  return { rgb: (ACI[ci] || ACI[7]).slice(), aci: ci };
}

// Objects per layer, as drawn: model space and every layout's paper space, block contents counted once per block
// reference (MINSERT: rows x columns), objects on layer 0 inside blocks counted on the block reference's layer.
// A block reference, a dimension, a table, an attribute each count as one object (dimension and table insides are not
// counted). Attributes are counted with their block reference (once, also when the reader lists them as entities too);
// attribute definitions inside a block are not drawn (the reference shows its attributes), so they are not counted.
// own: objects stored in the drawing whose own layer is this layer (model, paper and block definitions, attributes
// included, each object counted once).
export function layerCounts(drawing) {
  const { db, blocks } = drawing;
  const drawn = new Map(), stored = new Map();
  const add = (m, k, n) => m.set(k, (m.get(k) || 0) + n);
  const memo = new Map();
  function countBlock(b, inherit, stack) {
    const key = b.handle + '|' + (inherit == null ? '' : inherit);
    let m = memo.get(key);
    if (m) return m;
    m = new Map();
    if (stack.length > 100 || stack.includes(b)) return m;
    stack.push(b);
    for (const e of b.entities || []) countEntity(e, inherit, m, stack);
    stack.pop();
    memo.set(key, m);
    return m;
  }
  function countEntity(e, inherit, m, stack) {
    if (e.type === 'VIEWPORT' && e.viewportId === 1) return;
    if (e.type === 'ATTRIB' || (e.type === 'ATTDEF' && inherit != null)) return;
    const eff = e.layer === '0' && inherit != null ? inherit : (e.layer || '0');
    add(m, eff, 1);
    if (e.type === 'INSERT') {
      const n = Math.max(1, e.rowCount || 1) * Math.max(1, e.columnCount || 1);
      const b = blocks.get(e.name);
      if (b) for (const [k, v] of countBlock(b, eff, stack)) add(m, k, v * n);
      for (const a of e.attribs || []) add(m, a.layer === '0' && inherit != null ? inherit : (a.layer || '0'), 1);
    }
  }
  const roots = rootSpaces(drawing);
  for (const r of roots) for (const [k, v] of countBlock(r, null, [])) add(drawn, k, v);
  const seen = new Set();
  const storeOne = (e) => {
    if (!e || seen.has(e)) return;
    seen.add(e);
    if (e.type === 'VIEWPORT' && e.viewportId === 1) return;
    add(stored, e.layer || '0', 1);
    for (const a of e.attribs || []) storeOne(a);
  };
  for (const b of db.tables.BLOCK_RECORD.entries) for (const e of b.entities || []) storeOne(e);
  for (const e of db.entities || []) storeOne(e);
  return { drawn, stored };
}

// Model space and the paper space block of every layout (each block record once).
export function rootSpaces(drawing) {
  const { db, blocks, blocksByHandle } = drawing;
  const out = [];
  const ms = blocks.get('*Model_Space') || [...blocks.values()].find(b => /^\*model_space$/i.test(b.name));
  out.push(ms || { handle: 'MS', entities: (db.entities || []).filter(e => !e.isInPaperSpace) });
  const seen = new Set(out);
  for (const lay of (db.objects && db.objects.LAYOUT) || []) {
    const br = blocksByHandle.get(String(lay.paperSpaceTableId).toUpperCase());
    if (br && !seen.has(br)) { seen.add(br); out.push(br); }
  }
  // pre-R13 paper space (no LAYOUT objects)
  const ps = blocks.get('*Paper_Space') || [...blocks.values()].find(b => /^\*paper_space$/i.test(b.name));
  if (ps && !seen.has(ps)) out.push(ps);
  return out;
}

export function listLayers(drawing) {
  const { drawn, stored } = layerCounts(drawing);
  const rows = [];
  for (const L of drawing.db.tables.LAYER.entries) {
    const c = layerRgb(L);
    const noPlot = !!(drawing.noPlot && drawing.noPlot(L));
    rows.push({
      name: L.name, rgb: c.rgb, aci: c.aci,
      on: !L.off, frozen: !!L.frozen, locked: !!L.locked, plot: !noPlot,
      count: drawn.get(L.name) || 0, ownCount: stored.get(L.name) || 0,
      shown: !(L.off || L.frozen || noPlot), // drawn in the drawing as saved (printed)
      xref: /\|/.test(L.name) ? L.name.split('|')[0] : null,
    });
  }
  return rows;
}

// ---------- layer view: the drawing with some layers switched on or off ----------
// The prims of the whole drawing compiled once with tagLayers (every object, tagged); each set of overrides keeps
// the prims that show. Sheet geometry (sheet size, model view, viewports) stays that of the drawing as saved, so sheet
// coordinates do not move when layers are switched.
export class LayerView {
  constructor(doc, fonts, ov) {
    this.doc = doc; this.ov = ov; this.key = overridesKey(ov);
    const d = doc.drawing;
    if (!doc._tagged) {
      const extra = { ...(d.extra || {}), tagLayers: true, onWarn: null, onMissingImage: null };
      doc._tagged = { drawing: buildDrawing(d.db, fonts, extra), model: null, paper: new Map() };
    }
    this.T = doc._tagged;
    this.states = layerStates(d, ov);
    this.keep = visFilter(this.states);
    // the drawing as render.js sees it: layer states with the overrides (viewport frames), no extra no-plot rule
    const layers = new Map();
    for (const [name, L] of d.layers) { const s = this.states.get(name); layers.set(name, { ...L, off: s.hide, frozen: s.frozen }); }
    this.drawing = { ...d, layers, noPlot: () => false };
    this._model = null; this._paper = new Map(); this._sheets = new Map(); this._geo = new Map();
  }
  modelSource() {
    const { blocks, db } = this.T.drawing;
    return blocks.get('*Model_Space') || [...blocks.values()].find(b => /^\*model_space$/i.test(b.name)) || { entities: db.entities.filter(e => !e.isInPaperSpace) };
  }
  *modelPrimsG(slice) {
    if (!this._model) {
      if (!this.T.model) {
        const p = slice ? yield* this.T.drawing.compileBlockRecordG(this.modelSource(), 'model', slice) : this.T.drawing.compileBlockRecord(this.modelSource(), 'model');
        if (!this.T.model) this.T.model = p;
      }
      if (!this._model) this._model = this.T.model.filter(this.keep);
    }
    return this._model;
  }
  modelPrims() { return run(this.modelPrimsG(null)); }
  *paperPrimsG(idx, slice) {
    let f = this._paper.get(idx);
    if (!f) {
      let all = this.T.paper.get(idx);
      if (!all) {
        const raw = this.doc.sheetsRaw[idx];
        const src = { entities: raw.paperEntities || [] };
        all = slice ? yield* this.T.drawing.compileBlockRecordG(src, 'paper', slice) : this.T.drawing.compileBlockRecord(src, 'paper');
        this.T.paper.set(idx, all);
      }
      f = all.filter(this.keep);
      this._paper.set(idx, f);
    }
    return f;
  }
  // The sheet as render.js uses it, drawing the filtered prims.
  sheet(idx) {
    let s = this._sheets.get(idx);
    if (s) return s;
    const raw = this.doc.sheetsRaw[idx];
    const self = this;
    s = Object.create(raw);
    s._paper = null;
    if (raw.kind === 'model') {
      s.getPrims = () => self.modelPrims();
      s.getPrimsG = function* (slice) { return yield* self.modelPrimsG(slice); };
    } else {
      s.getModelPrims = () => self.modelPrims();
      s.getModelPrimsG = function* (slice) { return yield* self.modelPrimsG(slice); };
      s.getPaperPrims = () => run(self.paperPrimsG(idx, null));
      s.getPaperPrimsG = function* (slice) { return yield* self.paperPrimsG(idx, slice); };
    }
    this._sheets.set(idx, s);
    return s;
  }
  // Sheet geometry with the filtered model prims (the model sheet holds its prims in the geometry).
  geometry(g, idx) {
    if (!g.items.some(it => it.prims)) return g;
    const k = idx + '|' + g.widthMM + '|' + g.heightMM;
    let r = this._geo.get(k);
    if (r && r.src === g) return r.g;
    const m = this.modelPrims();
    const g2 = { ...g, items: g.items.map(it => (it.prims ? { ...it, prims: m } : it)) };
    this._geo.set(k, { src: g, g: g2 });
    return g2;
  }
}
function run(gen) { let r; while (!(r = gen.next()).done); return r.value; }
