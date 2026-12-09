// Engine facade used by the UI (browser) and by node tests.
import { Dwg_File_Type, Dwg_Error, LibreDwg } from '@mlightcad/libredwg-web';
import { createLibreDwg } from './core/wasmlib.js';
import { FontSet, FONT_FILES } from './core/fonts.js';
import { buildDrawing } from './core/scene.js';
import { parseMText } from './core/text.js';
import { buildSheets } from './core/sheets.js';
import { scanDxfFixes, applyDxfFixes } from './core/dxffix.js';
import { prepareOleFrames } from './core/ole.js';
import { renderSheet, sheetGeometry, setSolidsModule } from './render/render.js';
import { CanvasDevice, fontFamily } from './render/canvasDevice.js';
import { plotColorFallback } from './render/colorfallback.js';
import { PNGEncoder, pngWithDpi } from './util/png.js';
import { repairConvertedDb } from './convert/repair.js';
import { readRawInfo } from './core/rawinfo.js';
import { countSkipped, skippedNotes, plotStyleNote } from './core/notes.js';

const isNode = typeof window === 'undefined';
const nodeImport = (m) => import(/* @vite-ignore */ m);
let lib = null, fonts = null, assetBase = '/', solids = null, ctbMod = null;
let nodeCanvas = null;

async function loadAsset(rel) {
  if (isNode) {
    const fs = await nodeImport('fs');
    const path = await nodeImport('path');
    const url = await nodeImport('url');
    const root = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '../public');
    return new Uint8Array(fs.readFileSync(path.join(root, rel)));
  }
  // fonts carry a version from the build (vite.config.js), so a changed font never comes from an old cache
  const ver = typeof __LAPIZ_FONT_VERSIONS__ !== 'undefined' && /^fonts\//.test(rel) ? __LAPIZ_FONT_VERSIONS__[rel.slice(6)] : null;
  const r = await fetch(assetBase + rel + (ver ? '?v=' + ver : ''));
  if (!r.ok) throw new Error('Could not load ' + rel);
  return new Uint8Array(await r.arrayBuffer());
}

export async function initEngine(opts = {}) {
  if (opts.assetBase) assetBase = opts.assetBase;
  if (!lib) {
    if (isNode) {
      const path = await nodeImport('path'); const url = await nodeImport('url');
      const dir = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '../node_modules/@mlightcad/libredwg-web/wasm/') + '/';
      lib = await LibreDwg.create(dir);
    } else {
      lib = await createLibreDwg(assetBase);
    }
  }
  if (!fonts) {
    fonts = new FontSet((file) => loadAsset('fonts/' + file));
    await fonts.init(); // only the main font: bold, serif and mono load when a drawing uses them
    if (!isNode) await registerBrowserFonts();
    else await registerNodeFonts();
  }
  try { solids = await import('./render/solids.js'); setSolidsModule(solids); } catch (e) { solids = null; }
  try { ctbMod = await import('./render/ctb.js'); } catch (e) { ctbMod = null; }
  return true;
}

const registered = new Set();
async function registerBrowserFonts() {
  for (const [key, f] of Object.entries(fonts.fonts)) {
    if (registered.has(key)) continue;
    try { const ff = new FontFace(fontFamily(key), f.bytes); await ff.load(); document.fonts.add(ff); registered.add(key); } catch (e) { /* ignore */ }
  }
}
async function registerNodeFonts() {
  if (!nodeCanvas) nodeCanvas = await nodeImport('@napi-rs/canvas');
  for (const [key, f] of Object.entries(fonts.fonts)) {
    if (registered.has(key)) continue;
    nodeCanvas.GlobalFonts.register(Buffer.from(f.bytes), fontFamily(key)); registered.add(key);
  }
}

function hx(v) { try { return (typeof v === 'bigint' ? v : BigInt(Math.round(Number(v)))).toString(16).toUpperCase(); } catch (e) { return String(v); } }
// Inventor and other applications write block references as custom classes (ACIDBLOCKREFERENCE...).
// Map entity handle -> owning block record handle, read from each block's list of owned entities.
function ownedEntityMap(dwgPtr) {
  const W = lib.wasmInstance;
  const map = new Map();
  const n = W.dwg_get_num_objects(dwgPtr);
  for (let i = 0; i < n; i++) {
    const obj = W.dwg_get_object(dwgPtr, i);
    if (W.dwg_object_get_dxfname(obj) !== 'BLOCK_HEADER') continue;
    try {
      const bh = hx(W.dwg_object_get_handle_object(obj).value);
      let o = W.get_first_owned_entity(obj), k = 0;
      while (o && k++ < 2000000) {
        const h = W.dwg_object_get_handle_object(o);
        if (h && h.value != null) map.set(hx(h.value), bh);
        o = W.get_next_owned_entity(obj, o);
      }
    } catch (e) { /* skip this block */ }
  }
  return map;
}

function readExtraInserts(dwgPtr, db) {
  const W = lib.wasmInstance;
  const layerByHandle = new Map(db.tables.LAYER.entries.map(l => [String(l.handle).toUpperCase(), l.name]));
  const out = [];
  let owners = null;
  const n = W.dwg_get_num_objects(dwgPtr);
  for (let i = 0; i < n; i++) {
    const obj = W.dwg_get_object(dwgPtr, i);
    const d = W.dwg_object_get_dxfname(obj);
    if (d !== 'ACIDBLOCKREFERENCE' && d !== 'ACAD_PROXY_ENTITY_INSERT') continue;
    try {
      const tio = W.dwg_object_to_entity_tio(obj);
      const ent = W.dwg_object_to_entity(obj);
      const v = (f) => { try { return lib.dwg_dynapi_entity_value(tio, f).data; } catch (e) { return undefined; } };
      const ref = v('block_header');
      let name = null;
      try { name = lib.dwg_ref_get_object_name(ref); } catch (e) { name = null; }
      if (!name) continue;
      try { const abs = lib.dwg_ref_get_absref(ref); const bh = db.tables.BLOCK_RECORD.entries.find(b => String(b.handle).toUpperCase() === hx(abs)); if (bh) name = bh.name; } catch (e) { /* keep */ }
      const own = W.dwg_object_entity_get_ownerhandle_object(ent);
      const lay = W.dwg_object_entity_get_layer_object_ref(ent);
      const col = W.dwg_object_entity_get_color_object(ent);
      const h = W.dwg_object_get_handle_object(obj);
      const ins = v('ins_pt') || { x: 0, y: 0, z: 0 }, sc = v('scale') || { x: 1, y: 1, z: 1 };
      // Inventor files often leave the owner handle empty: take it from the block's own list of entities.
      let owner = own && own.absolute_ref ? hx(own.absolute_ref) : null;
      if (!owner || owner === '0') { owners = owners || ownedEntityMap(dwgPtr); owner = owners.get(hx(h && h.value)) || null; }
      if (!owner) continue;
      out.push({
        type: 'INSERT', handle: hx(h && h.value), ownerBlockRecordSoftId: owner,
        layer: layerByHandle.get(hx(lay && lay.handleref && lay.handleref.value)) || '0',
        colorIndex: col && col.index != null ? col.index : 256, lineType: '', lineweight: 29, lineTypeScale: 1, isVisible: true,
        name, insertionPoint: ins, xScale: sc.x || 1, yScale: sc.y || 1, zScale: sc.z || 1, rotation: v('rotation') || 0,
        extrusionDirection: v('extrusion') || { x: 0, y: 0, z: 1 }, columnCount: 1, rowCount: 1, attribs: [],
      });
    } catch (e) { /* skip */ }
  }
  return out;
}

// Data that libredwg-web leaves out of its conversion, read from the raw LibreDWG objects in one pass:
// polygon meshes (POLYLINE_MESH) and HELIX entities (both dropped by the converter), the knot
// parameterisation of fit point splines, and for R11 and older DWGs: erased entities, colour ByLayer
// (no colour stored) and block references, which those files store as a block table index.
function readLegacyExtras(dwgPtr, db, preR13, isDxf) {
  const W = lib.wasmInstance;
  const T = db.tables;
  const layerName = new Map(T.LAYER.entries.map(l => [String(l.handle).toUpperCase(), l.name]));
  const ltypeName = new Map(T.LTYPE.entries.map(l => [String(l.handle).toUpperCase(), l.name]));
  // fit point splines and block references without a block name (any version) need the raw objects
  let fitSplines = 0, unnamed = 0;
  const count = (e) => {
    if (e.type === 'SPLINE') { if (!(e.controlPoints && e.controlPoints.length)) fitSplines++; }
    else if ((e.type === 'INSERT' || e.type === 'DIMENSION') && !e.name) unnamed++;
  };
  for (const e of db.entities) count(e);
  for (const b of T.BLOCK_RECORD.entries) for (const e of b.entities || []) count(e);
  const byHandle = new Map(); // converted entities (top level and block contents) by handle
  if (fitSplines || unnamed || preR13) {
    const visit = (e) => { const k = String(e.handle).toUpperCase(); const a = byHandle.get(k); if (a) a.push(e); else byHandle.set(k, [e]); };
    for (const e of db.entities) visit(e);
    for (const b of T.BLOCK_RECORD.entries) for (const e of b.entities || []) visit(e);
  }
  const brName = new Map(T.BLOCK_RECORD.entries.map(b => [String(b.handle).toUpperCase(), b.name]));
  const insertOf = new Map(); // INSERT handle -> block record handle, from each block's list of its references (R2004+)
  const val = (tio, f) => { try { const r = lib.dwg_dynapi_entity_value(tio, f); return r && r.success !== false ? r.data : undefined; } catch (e) { return undefined; } };
  let owners = null;
  const ms = T.BLOCK_RECORD.entries.find(b => /^\*model_space$/i.test(b.name));
  const ownerOf = (own, h) => {
    let o = own && own.absolute_ref != null ? hx(own.absolute_ref) : '';
    if (!o || o === '0') { owners = owners || ownedEntityMap(dwgPtr); o = owners.get(h) || (ms ? String(ms.handle) : ''); }
    return o;
  };
  const common = (obj) => {
    const ent = W.dwg_object_to_entity(obj);
    const h = hx(W.dwg_object_get_handle_object(obj).value);
    const col = W.dwg_object_entity_get_color_object(ent);
    const own = W.dwg_object_entity_get_ownerhandle_object(ent);
    const lay = W.dwg_object_entity_get_layer_object_ref(ent);
    const lt = W.dwg_object_entity_get_ltype_object_ref(ent);
    const rgb = col && (col.method === 194 || ((col.rgb >>> 24) & 255) === 194) ? (col.rgb & 0xffffff) : undefined;
    return {
      handle: h, ownerBlockRecordSoftId: ownerOf(own, h),
      layer: layerName.get(hx(lay && lay.handleref && lay.handleref.value)) || '0',
      color: rgb, colorIndex: col && col.index != null ? col.index : 256,
      lineType: ltypeName.get(hx(lt && lt.handleref && lt.handleref.value)) || '',
      lineweight: W.dwg_object_entity_get_line_weight(ent), lineTypeScale: W.dwg_object_entity_get_ltype_scale(ent),
      isVisible: !W.dwg_object_entity_get_invisible(ent), transparency: col && col.alpha,
    };
  };
  const out = [];
  const n = W.dwg_get_num_objects(dwgPtr);
  const vertexOf = (o) => { const t = W.dwg_object_to_entity_tio(o); const p = val(t, 'point') || {}; return { x: p.x || 0, y: p.y || 0, z: p.z || 0, flag: val(t, 'flag') | 0 }; };
  const polyMesh = (obj, i) => {
    const tio = W.dwg_object_to_entity_tio(obj);
    const flag = val(tio, 'flag') | 0, m = val(tio, 'num_m_verts') | 0, nn = val(tio, 'num_n_verts') | 0;
    const md = val(tio, 'm_density') | 0, nd = val(tio, 'n_density') | 0;
    let verts = [];
    let s = W.get_first_owned_subentity(obj), k = 0;
    while (s && k++ < 4000000) { if (/^VERTEX/.test(W.dwg_object_get_dxfname(s))) verts.push(vertexOf(s)); s = W.get_next_owned_subentity(obj, s); }
    // R11 and older: the vertices follow the mesh in the entity stream up to SEQEND
    if (!verts.length) for (let j = i + 1; j < n; j++) { const o = W.dwg_get_object(dwgPtr, j); if (!/^VERTEX/.test(W.dwg_object_get_dxfname(o))) break; verts.push(vertexOf(o)); }
    let M = m, N = nn;
    const fit = verts.filter(v => v.flag & 8), frame = verts.filter(v => !(v.flag & 16));
    if ((flag & 4) && md > 1 && nd > 1 && fit.length === md * nd) { verts = fit; M = md; N = nd; } // smoothed surface (SURFU x SURFV)
    else if (frame.length >= m * nn) verts = frame;
    const meshIndex = meshCount++;
    if (!(M > 0 && N > 0)) return null;
    const e = { type: 'POLYLINE2D', ...common(obj), flag: flag | 16, meshMVertexCount: M, meshNVertexCount: N, vertices: verts, extrusionDirection: { x: 0, y: 0, z: 1 } };
    if (verts.length < M * N) { if (verts.length || !isDxf) return null; e.dxfMeshIndex = meshIndex; } // DXF: vertices come from dxffix.js
    return e;
  };
  let meshCount = 0;
  const helix = (obj) => {
    const tio = W.dwg_object_to_entity_tio(obj);
    const nk = val(tio, 'num_knots') | 0, nc = val(tio, 'num_ctrl_pts') | 0;
    const e = { type: 'SPLINE', ...common(obj), flag: (val(tio, 'splineflags') | 0) & ~1, degree: val(tio, 'degree') || 3, fitPoints: [], controlPoints: [], knots: [] };
    if (nk > 0 && nc > 1) {
      const pts = lib.dwg_ptr_to_point4d_array(val(tio, 'ctrl_pts'), nc) || [];
      e.knots = Array.from(lib.dwg_ptr_to_double_array(val(tio, 'knots'), nk) || []);
      e.controlPoints = pts.map(p => ({ x: p.x, y: p.y, z: p.z }));
      if (val(tio, 'weighted')) e.weights = pts.map(p => p.w);
    }
    if (e.controlPoints.length < 2 || !e.knots.length) {
      // no spline data: build the helix from its parameters (base radius from the start point, top radius, turns)
      const c = val(tio, 'axis_base_pt'), s0 = val(tio, 'start_pt'), ax = val(tio, 'axis_vector') || { x: 0, y: 0, z: 1 };
      const rt = val(tio, 'radius') || 0, turns = val(tio, 'turns') || 1, th = val(tio, 'turn_height') || 0, cw = (val(tio, 'handedness') | 0) === 0;
      if (!c || !s0) return null;
      const al = Math.hypot(ax.x, ax.y, ax.z) || 1, a = [ax.x / al, ax.y / al, ax.z / al];
      const d = [s0.x - c.x, s0.y - c.y, s0.z - c.z], dn = d[0] * a[0] + d[1] * a[1] + d[2] * a[2];
      const u = [d[0] - a[0] * dn, d[1] - a[1] * dn, d[2] - a[2] * dn], rb = Math.hypot(...u);
      if (!(rb > 0)) return null;
      const ux = u.map(q => q / rb), vy = [a[1] * ux[2] - a[2] * ux[1], a[2] * ux[0] - a[0] * ux[2], a[0] * ux[1] - a[1] * ux[0]];
      const steps = Math.max(16, Math.ceil(turns * 72));
      for (let i = 0; i <= steps; i++) {
        const t = i / steps, ang = (cw ? -1 : 1) * 2 * Math.PI * turns * t, r = rb + (rt - rb) * t, h = dn + th * turns * t;
        const cs = Math.cos(ang) * r, sn = Math.sin(ang) * r;
        e.fitPoints.push({ x: c.x + ux[0] * cs + vy[0] * sn + a[0] * h, y: c.y + ux[1] * cs + vy[1] * sn + a[1] * h, z: c.z + ux[2] * cs + vy[2] * sn + a[2] * h });
      }
      e.type = 'POLYLINE3D'; e.flag = 0; e.vertices = e.fitPoints.map(p => ({ ...p, flag: 32 })); e.fitPoints = [];
    }
    return e;
  };
  const blockHeaders = [], blockRefs = [], erased = new Set(), noColor = new Set(), unresolved = [];
  for (let i = 0; i < n; i++) {
    const obj = W.dwg_get_object(dwgPtr, i);
    const ft = W.dwg_object_get_fixedtype(obj);
    try {
      if (ft === 30) { const m = polyMesh(obj, i); if (m) out.push(m); } // POLYLINE_MESH
      else if (ft === 645) { const h = helix(obj); if (h) out.push(h); } // HELIX
      else if (ft === 36 && fitSplines) { // SPLINE: knot parameterisation of fit point splines (0 chord, 1 square root, 2 uniform)
        const a = byHandle.get(hx(W.dwg_object_get_handle_object(obj).value));
        if (a && !(a[0].controlPoints && a[0].controlPoints.length)) { const kp = val(W.dwg_object_to_entity_tio(obj), 'knotparam'); for (const e of a) e.knotParameterization = kp | 0; }
      }
      if (unnamed && !preR13) {
        if (ft === 7 || ft === 8) { // INSERT / MINSERT whose block the converter could not name: resolve its block_header handle
          const h = hx(W.dwg_object_get_handle_object(obj).value), a = byHandle.get(h);
          if (a && !a[0].name) {
            const ref = val(W.dwg_object_to_entity_tio(obj), 'block_header');
            let nm = null;
            if (ref) {
              try { const abs = lib.dwg_ref_get_absref(ref); if (abs) nm = brName.get(hx(abs)); } catch (e) { /* null reference */ }
              if (!nm) { const ho = W.dwg_ref_get_handle_object(ref); if (ho && ho.value) nm = brName.get(hx(ho.value)); }
            }
            if (nm) { for (const e of a) e.name = nm; } else unresolved.push(h);
          }
        } else if (ft === 49) {
          const tio = W.dwg_object_to_object_tio(obj), ni = val(tio, 'num_inserts') | 0;
          if (ni > 0) {
            const bh = hx(W.dwg_object_get_handle_object(obj).value);
            for (const r of lib.dwg_ptr_to_object_ref_ptr_array(val(tio, 'inserts'), ni) || []) { try { const abs = lib.dwg_ref_get_absref(r); if (abs) insertOf.set(hx(abs), bh); } catch (e) { /* skip */ } }
          }
        }
      }
      if (!preR13) continue;
      if (ft === 49) { blockHeaders.push(hx(W.dwg_object_get_handle_object(obj).value)); continue; }
      if (W.dwg_object_get_supertype(obj) !== 0) continue;
      const h = hx(W.dwg_object_get_handle_object(obj).value);
      if (W.dwg_object_get_type(obj) & 0x80) erased.add(h); // R11: negative entity type = erased
      const tio = W.dwg_object_to_entity_tio(obj);
      const fr = lib.dwg_dynapi_common_value(tio, 'flag_r11');
      if (fr && fr.success !== false && !(fr.data & 1)) noColor.add(h); // no colour stored: ByLayer
      if (ft === 7 || (ft >= 20 && ft <= 26)) { // INSERT, DIMENSION_*: block given by its table index
        const ref = val(tio, ft === 7 ? 'block_header' : 'block');
        if (ref) { const ix = lib.dwg_ptr_to_uint16_t_array(ref + 40, 1); if (ix && ix.length) blockRefs.push([h, ix[0]]); }
      }
      if (ft === 7 && val(tio, 'has_attribs')) { // the ATTRIBs follow their INSERT up to SEQEND
        const atts = [];
        for (let j = i + 1; j < n; j++) {
          const o = W.dwg_get_object(dwgPtr, j);
          if (W.dwg_object_get_dxfname(o) !== 'ATTRIB') break;
          if (W.dwg_object_get_type(o) & 0x80) continue;
          const t = W.dwg_object_to_entity_tio(o);
          const fo = lib.dwg_dynapi_common_value(t, 'flag_r11');
          const a = { type: 'ATTRIB', ...common(o), tag: val(t, 'tag'), flags: val(t, 'flags') | 0, text: {
            text: val(t, 'text_value') || '', startPoint: val(t, 'ins_pt'), endPoint: val(t, 'alignment_pt'), textHeight: val(t, 'height'),
            rotation: val(t, 'rotation') || 0, xScale: val(t, 'width_factor'), obliqueAngle: val(t, 'oblique_angle') || 0,
            styleName: (() => { try { return lib.dwg_entity_text_get_style_name(t); } catch (e) { return ''; } })(),
            generationFlag: val(t, 'generation') | 0, halign: val(t, 'horiz_alignment') | 0, valign: val(t, 'vert_alignment') | 0,
            elevation: val(t, 'elevation') || 0, extrusionDirection: val(t, 'extrusion') } };
          if (fo && fo.success !== false && !(fo.data & 1) && a.colorIndex === 0) a.colorIndex = 256;
          if (a.text.startPoint) atts.push(a);
        }
        if (atts.length) for (const e of byHandle.get(h) || []) if (!e.attribs || !e.attribs.length) e.attribs = atts;
      }
    } catch (e) { /* skip this object */ }
  }
  // last resort: a block that lists the INSERT among its references
  for (const h of unresolved) { const nm = brName.get(insertOf.get(h)); if (nm) for (const e of byHandle.get(h) || []) e.name = nm; }
  if (preR13) {
    const names = brName;
    const table = blockHeaders.map(h => names.get(h)).filter(nm => nm && !/^\*(model|paper)_space/i.test(nm));
    for (const [h, ix] of blockRefs) { const nm = table[ix]; if (nm) for (const e of byHandle.get(h) || []) if (!e.name) e.name = nm; }
    for (const [h, a] of byHandle) if (noColor.has(h)) for (const e of a) if (e.colorIndex === 0) e.colorIndex = 256;
    for (const e of out) if (noColor.has(e.handle) && e.colorIndex === 0) e.colorIndex = 256;
    if (erased.size) {
      const keep = (e) => !erased.has(String(e.handle).toUpperCase());
      db.entities = db.entities.filter(keep);
      for (const b of T.BLOCK_RECORD.entries) if (b.entities) b.entities = b.entities.filter(keep);
      return out.filter(keep);
    }
  }
  return out;
}

function readExtra(dwgPtr) {
  const W = lib.wasmInstance;
  const extra = {};
  for (const v of ['ISOLINES', 'PDMODE', 'PDSIZE', 'FILLMODE', 'LTSCALE', 'PSLTSCALE', 'MIRRTEXT', 'DISPSILH']) {
    try { const val = lib.dwg_dynapi_header_data(dwgPtr, v); if (typeof val === 'number') extra[v] = val; } catch (e) { /* ignore */ }
  }
  const vs = new Map();
  // View twist (radians) of VIEWPORT entities and VPORT table entries, keyed by handle. The converter asks
  // for 'twist_angle' / 'view_twist', but this LibreDWG build names the field VIEWTWIST for both.
  const twists = new Map();
  extra.viewTwist = twists;
  try {
    const n = W.dwg_get_num_objects(dwgPtr);
    for (let i = 0; i < n; i++) {
      const obj = W.dwg_get_object(dwgPtr, i);
      const dxf = W.dwg_object_get_dxfname(obj);
      if (dxf === 'VIEWPORT' || dxf === 'VPORT') {
        try {
          const tio = dxf === 'VIEWPORT' ? W.dwg_object_to_entity_tio(obj) : W.dwg_object_to_object_tio(obj);
          const t = lib.dwg_dynapi_entity_data(tio, 'VIEWTWIST');
          const h = W.dwg_object_get_handle_object(obj);
          if (typeof t === 'number' && isFinite(t) && t !== 0 && h && h.value != null) twists.set(h.value.toString(16).toUpperCase(), t);
        } catch (e) { /* ignore */ }
      } else if (dxf === 'VISUALSTYLE') {
        const tio = W.dwg_object_to_object_tio(obj);
        const h = W.dwg_object_get_handle_object(obj);
        const name = lib.dwg_dynapi_entity_data(tio, 'description');
        if (h && h.value != null) vs.set(h.value.toString(16).toUpperCase(), name);
      }
    }
  } catch (e) { /* ignore */ }
  extra.visualStyles = vs;
  return extra;
}

// Raw LibreDWG counts used by the conversion fallback: all objects, and drawable entities (every entity object
// except the BLOCK / ENDBLK / SEQEND markers that every DWG has, so this counts what model space, the layouts and
// the block definitions really contain).
function rawCounts(dwgPtr) {
  const W = lib.wasmInstance;
  const objects = W.dwg_get_num_objects(dwgPtr);
  let drawable = 0;
  for (let i = 0; i < objects; i++) {
    const obj = W.dwg_get_object(dwgPtr, i);
    if (W.dwg_object_get_supertype(obj) !== 0) continue; // 0 = entity
    const d = W.dwg_object_get_dxfname(obj);
    if (d !== 'BLOCK' && d !== 'ENDBLK' && d !== 'SEQEND') drawable++;
  }
  return { objects, drawable };
}

// AutoCAD 2018+ DXF: MTEXT ends with a "101 Embedded Object" block (column data) whose group codes 10, 11, 40, 41, 71...
// mean other things there. LibreDWG's DXF reader lets them overwrite the real insertion point, direction, height,
// width and attachment, so the text lands at (1,0) huge and rotated. Drop that block from MTEXT entities before
// reading (text DXF only; the bytes are kept as they are, codepage untouched).
function stripMTextEmbeddedObjects(bytes) {
  const pat = [69, 109, 98, 101, 100, 100, 101, 100, 32, 79, 98, 106, 101, 99, 116]; // "Embedded Object"
  let found = false;
  outer: for (let i = 0, n = bytes.length - pat.length; i <= n; i++) {
    if (bytes[i] !== 69) continue;
    for (let k = 1; k < pat.length; k++) if (bytes[i + k] !== pat[k]) continue outer;
    found = true; break;
  }
  if (!found) return bytes;
  // byte preserving string (one char per byte)
  let s = '';
  for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
  const lines = s.split('\n');
  const keep = [];
  let ent = '', skipping = false, changed = false;
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const code = parseInt(lines[i], 10), val = lines[i + 1].replace(/\r$/, '');
    if (code === 0) { ent = val.trim(); skipping = false; }
    else if (skipping && code >= 1000) skipping = false; // extended data after the block stays
    else if (code === 101 && ent === 'MTEXT' && val.trim() === 'Embedded Object') { skipping = true; changed = true; }
    if (!skipping) keep.push(lines[i], lines[i + 1]);
  }
  if (!changed) return bytes;
  if (lines.length % 2) keep.push(lines[lines.length - 1]);
  const t = keep.join('\n');
  const out = new Uint8Array(t.length);
  for (let i = 0; i < t.length; i++) out[i] = t.charCodeAt(i);
  return out;
}

// Draw order (DRAWORDER command): SORTENTSTABLE objects, which the converter does not keep.
// Returns Map(block record handle -> Map(entity handle -> sort handle)), all handles as upper case hex.
function readSortents(dwgPtr) {
  const W = lib.wasmInstance;
  const out = new Map();
  const ref = (r) => {
    if (!r) return null;
    const a = r.absolute_ref;
    if (a != null && a != 0) return hx(a);
    const v = r.handleref && r.handleref.value;
    return v != null && v != 0 ? hx(v) : null;
  };
  const n = W.dwg_get_num_objects(dwgPtr);
  for (let i = 0; i < n; i++) {
    const obj = W.dwg_get_object(dwgPtr, i);
    if (!obj || W.dwg_object_get_fixedtype(obj) !== 715) continue; // DWG_TYPE_SORTENTSTABLE
    try {
      const tio = W.dwg_object_to_object_tio(obj);
      const v = (f) => lib.dwg_dynapi_entity_value(tio, f).data;
      const num = v('num_ents');
      if (!(num > 0)) continue;
      const owner = hx(lib.dwg_ref_get_absref(v('block_owner')));
      const E = lib.dwg_ptr_to_object_ref_array(v('ents'), num), S = lib.dwg_ptr_to_object_ref_array(v('sort_ents'), num);
      const m = out.get(owner) || new Map();
      for (let k = 0; k < num; k++) { const he = ref(E[k]), hs = ref(S[k]); if (he && hs) m.set(he, hs); }
      if (m.size) out.set(owner, m);
    } catch (e) { /* skip this table */ }
  }
  return out;
}
// ---------- running out of memory ----------
// Very large drawings, or phones and tablets (which give a page much less memory), can make LibreDWG run out of
// WebAssembly memory. Its state cannot be trusted after that, so the instance is dropped and the next file gets a
// new one. The user is told the drawing is too big for this browser, not that the file is damaged.
export const MEMORY_MESSAGE = 'This drawing needs more memory than this browser can give it.';
// When the browser refuses to give LibreDWG more memory, its allocations fail and it usually crashes with a plain
// "memory access out of bounds", the same error a damaged file can cause. Counting refused memory growth tells the
// two apart.
let growRefused = 0;
if (typeof WebAssembly !== 'undefined' && WebAssembly.Memory && !WebAssembly.Memory.prototype.__lapizGrow) {
  const grow = WebAssembly.Memory.prototype.grow;
  WebAssembly.Memory.prototype.grow = function (n) { try { return grow.call(this, n); } catch (e) { growRefused++; throw e; } };
  WebAssembly.Memory.prototype.__lapizGrow = true;
}
const isRuntimeError = (e) => typeof WebAssembly !== 'undefined' && WebAssembly.RuntimeError && e instanceof WebAssembly.RuntimeError;
// out of memory: the library said so, or memory growth was refused during this read (refused0: count before)
function isMemoryFailure(e, refused0 = growRefused) {
  if (!e) return false;
  if (e.kind === 'memory') return true;
  if (growRefused > refused0) return true;
  return /out of (wasm )?memory|Cannot enlarge memory|Aborted\(OOM\)|Array buffer allocation failed|Maximum memory size exceeded|Out of memory/i.test(String(e.message || e));
}
function memoryError(cause) {
  const err = new Error(MEMORY_MESSAGE);
  err.kind = 'memory';
  if (cause) err.cause = cause;
  return err;
}
// LibreDWG read that also returns LibreDWG's error code (lib.dwg_read_data only logs it).
function readRaw(bytes, isDxf) {
  const W = lib.wasmInstance;
  if (!W || !W.FS || typeof W.dwg_read_file !== 'function') return { dwg: lib.dwg_read_data(bytes, isDxf ? Dwg_File_Type.DXF : Dwg_File_Type.DWG), code: 0 };
  const name = isDxf ? 'tmp.dxf' : 'tmp.dwg';
  try {
    W.FS.writeFile(name, bytes);
    const r = isDxf ? W.dxf_read_file(name) : W.dwg_read_file(name);
    if (r.error & Dwg_Error.OUTOFMEM) { try { W.dwg_abandon(r.data); } catch (e) { /* ignore */ } throw memoryError(); }
    return { dwg: r.data || 0, code: r.error | 0 };
  } finally {
    try { if (W.FS.analyzePath(name, false).exists) W.FS.unlink(name); } catch (e) { /* ignore */ }
  }
}

function readDb(bytes, fileName) {
  const refused0 = growRefused;
  try { return readDbOnce(bytes, fileName); } catch (e) {
    const mem = isMemoryFailure(e, refused0);
    // After running out of memory, or any WebAssembly crash (a damaged file can cause one too), LibreDWG's state
    // cannot be trusted: a new instance is made for the next file (initEngine).
    if (mem || isRuntimeError(e)) lib = null;
    if (!mem) throw e;
    throw e.kind === 'memory' ? e : memoryError(e);
  }
}
function readDbOnce(bytes, fileName) {
  // a DXF saved with a UTF-8 byte order mark reads as empty in LibreDWG: drop the mark
  if (bytes.length > 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) bytes = bytes.subarray(3);
  const isDxf = /\.dxf$/i.test(fileName) || isDxfText(bytes);
  if (isDxf && !isBinaryDxf(bytes)) { try { bytes = stripMTextEmbeddedObjects(bytes); } catch (e) { /* read as is */ } }
  const { dwg, code } = readRaw(bytes, isDxf);
  if (!dwg) throw new Error('This file could not be read. It may be damaged or not an AutoCAD drawing.');
  let db, extra, counts = null, owned = null;
  try {
    if (!isDxf) try { counts = rawCounts(dwg); } catch (e) { counts = null; }
    if (!isDxf) try { owned = ownedCounts(dwg); } catch (e) { owned = null; }
    db = lib.convert(dwg);
    extra = readExtra(dwg);
    try { extra.raw = readRawInfo(lib, dwg, db, isDxf); } catch (e) { /* ignore */ }
    try { extra.sortents = readSortents(dwg); } catch (e) { /* no draw order */ }
    try { const more = readExtraInserts(dwg, db); if (more.length) db.entities.push(...more); } catch (e) { /* ignore */ }
    try { const more = readLegacyExtras(dwg, db, !isDxf && isPreR13(bytes), isDxf); if (more.length) db.entities.push(...more); } catch (e) { /* ignore */ }
    if (isDxf) { try { applyDxfFixes(db, scanDxfFixes(bytes)); } catch (e) { /* ignore */ } }
  } finally {
    try { lib.dwg_free(dwg); } catch (e) { /* ignore */ }
  }
  return { db, extra, isDxf, counts, code, owned };
}

// Entities the file's blocks list (num_owned, AutoCAD 2004 and later) and how many of them LibreDWG could read.
// In 231 good files the two are equal (or nothing is listed, older versions); a damaged file reads far fewer.
function ownedCounts(dwgPtr) {
  const W = lib.wasmInstance;
  let listed = 0, found = 0;
  const n = W.dwg_get_num_objects(dwgPtr);
  for (let i = 0; i < n; i++) {
    const obj = W.dwg_get_object(dwgPtr, i);
    if (W.dwg_object_get_dxfname(obj) !== 'BLOCK_HEADER') continue;
    let no = 0;
    try { no = lib.dwg_dynapi_entity_value(W.dwg_object_to_object_tio(obj), 'num_owned').data | 0; } catch (e) { no = 0; }
    if (no <= 0) continue;
    let k = 0, o = W.get_first_owned_entity(obj);
    while (o && k < no) { k++; o = W.get_next_owned_entity(obj, o); }
    listed += no; found += k;
  }
  return { listed, found };
}

// ---------- fallback for DWG files LibreDWG cannot read (some AutoCAD 2007 files read as 0 objects) ----------
// Rule: a DWG file (never DXF) whose header is a version acad-ts reads (AC1009 to AC1032) is converted with acad-ts
// only when the direct LibreDWG read failed: it threw, it returned 0 objects, or it found no drawable entity at all
// (only BLOCK / ENDBLK / SEQEND markers, i.e. model space, every layout and every block definition empty).
// A drawing with even one line, text or block reference anywhere is never converted, so every file LibreDWG reads
// keeps the direct path. The converted read is used only if it has more drawable entities than the direct read.
const DWG_VERSION_NAMES = {
  AC1009: 'AutoCAD R12', AC1012: 'AutoCAD R13', AC1014: 'AutoCAD R14', AC1015: 'AutoCAD 2000', AC1018: 'AutoCAD 2004',
  AC1021: 'AutoCAD 2007', AC1024: 'AutoCAD 2010', AC1027: 'AutoCAD 2013', AC1032: 'AutoCAD 2018',
};
function dwgVersion(bytes) {
  if (!bytes || bytes.length < 6) return null;
  const v = String.fromCharCode(...bytes.subarray(0, 6));
  return DWG_VERSION_NAMES[v] ? v : null;
}
// A drawing that opens but is likely incomplete: LibreDWG error codes of 128 and above (classes, sections or pages not
// found, internal error, invalid file, read error), or fewer than 90% of the entities its blocks list could be read
// (only measurable for AutoCAD 2004 and later; found 0 means the walk does not work for this file).
function looksDamaged(read) {
  if (!read) return false;
  if ((read.code | 0) >= 128) return true;
  const o = read.owned;
  return !!o && o.listed > 0 && o.found > 0 && o.found < o.listed * 0.9;
}
function needsConversion(direct, version) {
  if (!version) return false;
  if (!direct) return true; // direct read threw
  if (direct.isDxf || !direct.counts) return false;
  return direct.counts.objects === 0 || direct.counts.drawable === 0;
}

// Runs acad-ts: in a module Web Worker in the browser (the page stays responsive), directly in node.
// The file's ArrayBuffer is transferred to the worker, not copied; the converted file is transferred back.
async function runAcadTs(bytes) {
  const whole = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength;
  let buffer = whole ? bytes.buffer : bytes.slice().buffer;
  if (!isNode && typeof Worker !== 'undefined') {
    let worker = null;
    try { worker = new Worker(new URL('./convert/acadts.worker.js', import.meta.url), { type: 'module' }); } catch (e) { worker = null; }
    if (worker) {
      const res = await new Promise((resolve) => {
        let started = false;
        worker.onerror = (ev) => { if (ev && ev.preventDefault) ev.preventDefault(); resolve(started ? { type: 'error', message: (ev && ev.message) || 'conversion failed', buffer: null } : { type: 'noworker' }); };
        worker.onmessage = (ev) => {
          const m = ev.data || {};
          if (m.type === 'ready') { started = true; worker.postMessage({ buffer }, [buffer]); }
          else resolve(m);
        };
      });
      worker.terminate();
      if (res.type === 'done') return res;
      if (res.type === 'error') throw new Error(res.message);
      // the worker could not start (old browser): convert on this thread below
    }
  }
  const m = await import('./convert/acadts.js');
  return m.convertDwg(buffer);
}

async function readWithFallback(bytes, fileName, opts) {
  let direct = null, directError = null;
  try { direct = readDb(bytes, fileName); } catch (e) { directError = e; }
  if (directError && directError.kind === 'memory') throw directError; // converting would need even more memory
  const version = direct && direct.isDxf ? null : dwgVersion(bytes);
  // opts.forceConversion (tests only): convert even a file LibreDWG reads, to measure what the round trip loses
  const force = !!opts.forceConversion && !!version;
  if (!force && !needsConversion(direct, version)) {
    if (direct) return direct;
    throw directError;
  }
  const say = (m) => { try { if (opts.onProgress) opts.onProgress(m); } catch (e) { /* ignore */ } };
  const label = DWG_VERSION_NAMES[version];
  say(`Converting an ${label} file. This can take a few seconds.`);
  const t0 = Date.now();
  let res = null, convError = null;
  try { res = await runAcadTs(bytes); } catch (e) { convError = e; }
  let conv = null;
  if (res && res.bytes) {
    say('Opening the converted drawing.');
    try { if (!lib) await initEngine(); conv = readDb(res.bytes, 'converted.dwg'); } catch (e) { convError = e; } // initEngine: LibreDWG was dropped after a crash
  }
  const before = direct && direct.counts && !force ? direct.counts.drawable : 0;
  if (!conv || !conv.counts || conv.counts.drawable <= before) {
    if (convError) console.warn('Conversion fallback failed:', convError);
    if (direct) return direct;
    throw directError;
  }
  const fixed = repairConvertedDb(conv.db, res.repair);
  conv.converted = {
    from: version, to: res.version, ms: Date.now() - t0, readMs: Math.round(res.readMs), writeMs: Math.round(res.writeMs),
    directObjects: direct && direct.counts ? direct.counts.objects : -1, objects: conv.counts.objects, drawable: conv.counts.drawable, fixed,
  };
  conv.convertedLabel = label;
  return conv;
}

// File name of an xref path or of a dropped file, without folder and .dwg/.dxf, lower case.
function xrefFileKey(p) { return String(p || '').split(/[\\/]/).pop().replace(/\.(dwg|dxf)$/i, '').trim().toLowerCase(); }
// Bind external references (xrefs) from sibling files dropped together, like AutoCAD does when the files are present.
function bindXrefs(db, siblings, depth = 0) {
  const bound = [];
  if (!siblings || !siblings.length || depth > 3) return bound;
  const byName = new Map(siblings.map(f => [xrefFileKey(f.name), f]));
  const xrefBlocks = db.tables.BLOCK_RECORD.entries.filter(b => (b.flags & 4) || (b.flags & 8));
  for (const xb of xrefBlocks) {
    // AutoCAD finds the file by the xref path's file name (any folder), then by the xref name
    const f = (xb.xrefPath && byName.get(xrefFileKey(xb.xrefPath))) || byName.get(String(xb.name).toLowerCase());
    if (!f) continue;
    let sub;
    try { sub = readDb(new Uint8Array(f.bytes), f.name).db; } catch (e) { continue; }
    bindXrefs(sub, siblings.filter(x => x !== f), depth + 1);
    const pre = xb.name + '|';
    const rn = (n) => n && !/^\*model_space$|^\*paper_space/i.test(n) ? pre + n : n;
    const layerMap = new Map();
    for (const l of sub.tables.LAYER.entries) {
      const nn = l.name === '0' ? '0' : pre + l.name;
      layerMap.set(l.name, nn);
      if (l.name !== '0' && !db.tables.LAYER.entries.some(x => x.name === nn)) db.tables.LAYER.entries.push({ ...l, name: nn, handle: 'X' + depth + '_' + l.handle });
    }
    for (const t of ['LTYPE', 'STYLE', 'DIMSTYLE']) {
      for (const e of (sub.tables[t] && sub.tables[t].entries) || []) if (!db.tables[t].entries.some(x => String(x.name).toLowerCase() === String(e.name).toLowerCase())) db.tables[t].entries.push(e);
    }
    const fix = (e) => {
      const c = { ...e, layer: layerMap.get(e.layer) || e.layer };
      if (c.type === 'INSERT' || c.type === 'DIMENSION') c.name = rn(c.name);
      if (c.attribs) c.attribs = c.attribs.map(fix);
      return c;
    };
    const subBlocks = sub.tables.BLOCK_RECORD.entries;
    const ms = subBlocks.find(b => /^\*model_space$/i.test(b.name));
    const own = new Map();
    for (const e of sub.entities) { const k = String(e.ownerBlockRecordSoftId).toUpperCase(); if (!own.has(k)) own.set(k, []); own.get(k).push(e); }
    const entsOf = (b) => { const set = new Set((b.entities || []).map(e => e.handle)); return (b.entities || []).concat((own.get(String(b.handle).toUpperCase()) || []).filter(e => !set.has(e.handle))); };
    for (const b of subBlocks) {
      if (b === ms || /^\*paper_space/i.test(b.name)) continue;
      const nn = rn(b.name);
      if (db.tables.BLOCK_RECORD.entries.some(x => x.name === nn)) continue;
      db.tables.BLOCK_RECORD.entries.push({ ...b, name: nn, handle: 'X' + depth + '_' + xb.name + '_' + b.handle, entities: entsOf(b).map(fix) });
    }
    xb.entities = ms ? entsOf(ms).map(fix) : [];
    xb.flags &= ~12;
    if (!bound.includes(f.name)) bound.push(f.name);
  }
  return bound;
}

// opts.onProgress(message): plain text for the user while a slow step runs (converting an AutoCAD 2007 file).
// Note: when a file has to be converted, its ArrayBuffer is transferred to a worker, so pass a copy if you need
// the bytes afterwards.
export async function openDrawing(buffer, fileName = 'drawing.dwg', opts = {}) {
  if (!lib) await initEngine();
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const read = await readWithFallback(bytes, fileName, opts);
  const { db, extra } = read;
  let boundXrefs = [];
  try { boundXrefs = bindXrefs(db, opts.siblings || []); } catch (e) { /* ignore */ }
  const warnings = [];
  extra.onWarn = (w) => { if (warnings.length < 200) warnings.push(w); };
  let missingImages = 0;
  extra.onMissingImage = () => { missingImages++; };
  // fonts for every string in the drawing
  const strings = [];
  collectStrings(db, strings);
  try { strings.push(...prepareOleFrames(db).strings); } catch (e) { /* not drawn, counted in the notes */ }
  await fonts.ensureFor(strings);
  await fonts.ensureKeys(baseFontKeys(db, strings));
  if (!isNode) await registerBrowserFonts(); else await registerNodeFonts();
  const drawing = buildDrawing(db, fonts, extra);
  const vsName = (h) => extra.visualStyles.get(String(h).toUpperCase()) || null;
  const sheets = buildSheets(drawing, { visualStyleName: vsName });
  const has3D = hasSolids(db, sheets);
  const doc = {
    name: fileName.replace(/\.(dwg|dxf)$/i, ''), fileName, drawing, sheetsRaw: sheets,
    sheets: sheets.map((s, i) => ({ index: i, name: s.name, kind: s.kind })),
    has3D, warnings, geomCache: new Map(),
    get missingImages() { return missingImages; },
  };
  // The sheet AutoCAD shows when the file is opened: the current layout tab (TILEMODE 0, the layout on *Paper_Space)
  // or the Model tab (TILEMODE 1).
  try {
    const H = drawing.header || {}, BR = drawing.blocksByHandle;
    let act = sheets.findIndex(s => s.kind === 'model');
    if (H.TILEMODE === 0) {
      const k = sheets.findIndex(s => s.kind === 'layout' && s.layout && BR && /^\*paper_space$/i.test((BR.get(String(s.layout.paperSpaceTableId).toUpperCase()) || {}).name || ''));
      if (k >= 0) act = k;
    }
    doc.activeSheet = act >= 0 ? act : 0;
  } catch (e) { doc.activeSheet = 0; }
  // sizes
  for (const s of doc.sheets) {
    const g = geometry(doc, s.index, 'auto');
    s.widthMM = g.widthMM; s.heightMM = g.heightMM;
  }
  const xrefBlocks = db.tables.BLOCK_RECORD.entries.filter(b => (b.flags & 4) || (b.flags & 8));
  const xrefs = xrefBlocks.map(b => b.name);
  // name the files to look for (the xref path's file name with its extension), not the xref names
  const xrefFiles = [...new Set(xrefBlocks.map(b => { const n = (b.xrefPath && String(b.xrefPath).split(/[\\/]/).pop().trim()) || String(b.name); return /\.(dwg|dxf)$/i.test(n) ? n : n + '.dwg'; }))];
  if (boundXrefs.length) warnings.unshift(`Added ${boundXrefs.length} linked ${boundXrefs.length === 1 ? 'file' : 'files'} that you opened together with this drawing: ${boundXrefs.join(', ')}.`);
  if (xrefs.length) {
    const k = xrefFiles.length, one = k === 1;
    const list = xrefFiles.slice(0, 8).join(', ') + (k > 8 ? ` and ${k - 8} more` : '');
    warnings.unshift(`Part of this drawing is stored in ${k} other ${one ? 'file that was' : 'files that were'} not included: ${list}. Walls and other parts drawn in ${one ? 'that file are' : 'those files are'} missing. Ask the sender for ${one ? 'this file, then drop it' : 'these files, then drop them'} here together with this drawing.`);
  }
  doc.xrefs = xrefs;
  doc.missingXrefFiles = xrefFiles; // file names the UI can match against files dropped later
  // content that cannot be shown, one line per kind; then the print colour table note
  let skipped = null;
  try { skipped = countSkipped(drawing, sheets, extra.raw); } catch (e) { skipped = null; }
  if (skipped) { skipped.image = Math.max(skipped.image, missingImages); warnings.push(...skippedNotes(skipped)); }
  else if (missingImages) warnings.unshift(`${missingImages} attached image(s) are stored outside the DWG file and are shown as frames.`);
  try { const n = plotStyleNote(sheets, !!doc.customCtb, (nm) => !!(ctbMod && ctbMod.standardCtb && ctbMod.standardCtb(nm))); if (n) warnings.push(n); } catch (e) { /* ignore */ }
  doc.plotStyleOf = namedStyleResolver(extra.raw);
  if (read.converted) {
    doc.converted = read.converted;
    warnings.unshift(`This ${read.convertedLabel} file was converted inside your browser so it could be shown. Nothing was uploaded.`);
  } else if (looksDamaged(read) && (db.entities.length || db.tables.BLOCK_RECORD.entries.some(b => (b.entities || []).length))) {
    // (a file with nothing readable at all gets the page's "Nothing could be read" note instead)
    doc.damaged = true;
    warnings.unshift('This file looks damaged, part of the drawing may be missing.');
  }
  return doc;
}

// DWG files older than R13 (AC1009 = R11/R12 and earlier): magic AC1.x, AC2.x, AC100x
function isPreR13(b) {
  const m = String.fromCharCode(...b.subarray(0, 6));
  return m.startsWith('AC') && !(m.startsWith('AC10') && +m.slice(4, 6) >= 12);
}
function isBinaryDxf(b) {
  return String.fromCharCode(...b.subarray(0, Math.min(22, b.length))).startsWith('AutoCAD Binary DXF');
}
// Base fonts (bold, serif, mono) the drawing's text uses, chosen exactly as scene.js does (fonts.pick for every text
// style and every MTEXT inline font change), so only fonts a drawing needs are downloaded.
function baseFontKeys(db, strings) {
  const keys = new Set(['sans', fonts.pick('txt', false)]);
  for (const st of (db.tables.STYLE && db.tables.STYLE.entries) || []) keys.add(fonts.pick(st.font || st.extendedFont, false));
  for (const s of strings) {
    if (typeof s !== 'string' || !/\\[fF]/.test(s)) continue;
    try { for (const para of parseMText(s)) for (const it of para.items) if (it.font) keys.add(fonts.pick(it.font, it.bold)); } catch (e) { /* ignore */ }
  }
  return [...keys];
}
function isDxfText(b) {
  const head = String.fromCharCode(...b.subarray(0, Math.min(64, b.length)));
  return /^\s*0\s*\r?\n\s*SECTION/.test(head) || head.startsWith('AutoCAD Binary DXF');
}
function collectStrings(db, out) {
  const visit = (e) => {
    if (typeof e.text === 'string') out.push(e.text);
    else if (e.text && typeof e.text.text === 'string') out.push(e.text.text);
    if (e.textContent) out.push(e.textContent);
    if (e.mtext && e.mtext.text) out.push(e.mtext.text);
    if (e.attribs) e.attribs.forEach(visit);
    if (e.tag) out.push(e.tag);
  };
  for (const e of db.entities) visit(e);
  for (const b of db.tables.BLOCK_RECORD.entries) for (const e of b.entities || []) visit(e);
}
function hasSolids(db, sheets) {
  const is3d = (e) => e.sabBytes || e.data && typeof e.data === 'string' && (e.type === '3DSOLID' || e.type === 'BODY' || /SURFACE/.test(e.type));
  if (db.entities.some(is3d)) return true;
  for (const b of db.tables.BLOCK_RECORD.entries) if ((b.entities || []).some(is3d)) return true;
  // models made of faces (3DFACE, POLYFACE, polygon mesh, MESH) in model space
  const ms = sheets && sheets.find(s => s.kind === 'model');
  return ms ? faceModelStats(ms.getPrims(), ms.view && ms.view.dir).is3D : false;
}

// Is the set of face prims a real 3D model? 2D plans also contain faces: single face polyfaces and 3DFACEs
// used as fills, all lying flat (parallel to the XY plane), and some carry 3D blocks (trees made of faces)
// among thousands of 2D entities. A model needs faces that stand out of the XY plane (normal more than
// 1 degree from the Z axis) covering at least 1% of the face area, a height (Z extent of the faces) of at
// least 1% of their plan size, and either a saved 3D view (not looking straight down) or faces making at
// least 3% of everything drawn in model space.
export function faceModelStats(prims, viewDir) {
  let faces = 0, tilted = 0, area = 0, tiltedArea = 0, facePrims = 0, drawn = 0;
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  const cosTilt = Math.cos(Math.PI / 180);
  for (const p of prims) {
    if (p.t !== 'xline') drawn++;
    if (p.t !== 'face') continue;
    facePrims++;
    for (const poly of p.faces || [p.pts]) {
      if (!poly || poly.length < 3) continue;
      const n = [0, 0, 0];
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i], b = poly[(i + 1) % poly.length];
        n[0] += (a[1] - b[1]) * ((a[2] || 0) + (b[2] || 0)); n[1] += ((a[2] || 0) - (b[2] || 0)) * (a[0] + b[0]); n[2] += (a[0] - b[0]) * (a[1] + b[1]);
      }
      const A = Math.hypot(n[0], n[1], n[2]) / 2;
      if (!(A > 0) || !isFinite(A)) continue;
      faces++; area += A;
      for (const q of poly) for (let k = 0; k < 3; k++) { const v = q[k] || 0; if (v < mn[k]) mn[k] = v; if (v > mx[k]) mx[k] = v; }
      if (Math.abs(n[2]) < cosTilt * 2 * A) { tilted++; tiltedArea += A; }
    }
  }
  const size = faces ? Math.hypot(mx[0] - mn[0], mx[1] - mn[1]) : 0, height = faces ? mx[2] - mn[2] : 0;
  const d = viewDir || [0, 0, 1];
  const view3D = Math.hypot(d[0], d[1]) > 1e-6 * Math.abs(d[2]) || d[2] < 0;
  const share = drawn ? facePrims / drawn : 0;
  const is3D = tilted > 0 && tiltedArea >= 0.01 * area && height > 0 && height >= 0.01 * size && (view3D || share >= 0.03);
  return { faces, tilted, area, tiltedArea, height, size, share, view3D, is3D };
}

// Page setup of a sheet: "Plot with plot styles" (flag 32) and "Plot object lineweights" (flag 128; always on with
// plot styles). Files without plot settings plot with both, as new AutoCAD layouts do.
function plotFlags(sheet) {
  const ps = sheet.layout && sheet.layout.plotSettings;
  const f = ps && typeof ps.layoutFlag === 'number' ? ps.layoutFlag : null;
  return { styles: f == null || !!(f & 32), lineweights: f == null || !!(f & 160) };
}
// Plot style table of a sheet ("As set for printing"), also used for its lineweights in the other colour modes.
function ctbFor(doc, sheet, colorMode) {
  if (!ctbMod || !plotFlags(sheet).styles) return null;
  const name = String(sheet.ctb || '').toLowerCase();
  if (doc.customCtb) return doc.customCtb;
  try { return ctbMod.standardCtb ? ctbMod.standardCtb(name, doc.plotStyleOf) : null; } catch (e) { return null; }
}
// Named plot styles (.stb): style of a primitive from the layer it is drawn on, or the object's own setting.
// ByBlock takes the style of the block reference's layer.
function namedStyleResolver(raw) {
  if (!raw || !raw.layerStyles) return null;
  const L = raw.layerStyles, E = raw.entityStyles || {};
  return (p) => {
    const ls = p.layers || [];
    const own = p.handle != null ? E[String(p.handle).toUpperCase()] : null;
    if (own === '*byblock') return (ls.length > 1 && L[ls[ls.length - 2]]) || 'normal';
    if (own) return own;
    return L[ls.length ? ls[ls.length - 1] : '0'] || 'normal';
  };
}
function plotColorFn() { return ctbMod && ctbMod.plotColor ? ctbMod.plotColor : plotColorFallback; }

function geometry(doc, idx, modelPaper) {
  const key = idx + '|' + modelPaper;
  let g = doc.geomCache.get(key);
  if (!g) { g = sheetGeometry(doc.drawing, doc.sheetsRaw[idx], { modelPaper }); doc.geomCache.set(key, g); }
  return g;
}

function renderOpts(doc, idx, o = {}) {
  const sheet = doc.sheetsRaw[idx];
  const colorMode = o.colorMode || 'auto';
  const ctb = ctbFor(doc, sheet, colorMode);
  return {
    colorMode: colorMode === 'auto' && !ctb ? 'color' : colorMode,
    ctb,
    plotColor: plotColorFn(),
    plotLineweight: ctbMod && ctbMod.plotLineweight ? ctbMod.plotLineweight : null,
    plotLineweights: plotFlags(sheet).lineweights,
    plotFillStyle: ctbMod && ctbMod.plotFillStyle ? ctbMod.plotFillStyle : null,
    geometry: geometry(doc, idx, o.modelPaper || doc.modelPaper || 'auto'),
    warn: (w) => doc.warnings.length < 200 && doc.warnings.push(w),
  };
}

export function sheetSize(doc, idx, modelPaper = 'auto') { const g = geometry(doc, idx, modelPaper); return [g.widthMM, g.heightMM]; }

export function setModelPaper(doc, paper) {
  doc.modelPaper = paper || 'auto';
  for (const s of doc.sheets) { const g = geometry(doc, s.index, doc.modelPaper); s.widthMM = g.widthMM; s.heightMM = g.heightMM; }
}

// UI contract: pxPerMM, offsetX/offsetY = device pixel position of the sheet's top-left corner (y down).
// The canvas is not cleared (the viewer paints the paper).
export function renderSheetToCanvas(doc, idx, canvas, o = {}) {
  const ctx = canvas.getContext('2d');
  ctx.save();
  const dev = new CanvasDevice(ctx, { pxPerMM: o.pxPerMM || 2, topLeftPx: [o.offsetX || 0, o.offsetY || 0], background: null });
  dev.makeCanvas = (w, h) => {
    if (isNode) return nodeCanvas.createCanvas(w, h);
    if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
    const c = document.createElement('canvas'); c.width = w; c.height = h; return c;
  };
  try { renderSheet(doc.drawing, doc.sheetsRaw[idx], dev, renderOpts(doc, idx, { modelPaper: doc.modelPaper, ...o })); }
  finally { ctx.restore(); }
}

// ---------- PNG ----------
// One canvas can only be so big: iPhone and iPad Safari allow 4096 x 4096 pixels (16.7 million, WebKit bug 234321,
// raised only in 2024), desktop browsers more. A picture that does not fit is drawn in strips and tiles and written
// row by row with the project's own PNG encoder (src/util/png.js), so the whole picture is never in memory at once.
// out: largest picture made (bigger sheets are made at a lower DPI); canvas: largest single canvas;
// strip: bytes of one strip assembled from several tiles.
const IOS = !isNode && typeof navigator !== 'undefined' &&
  (/iPad|iPhone|iPod/.test(navigator.userAgent || '') || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));
const PNG_LIMITS = isNode ? { outSide: 32000, outArea: 300e6, side: 16384, area: 140e6, strip: 256e6 }
  : IOS ? { outSide: 32000, outArea: 120e6, side: 4096, area: 4096 * 4096, strip: 48e6 }
    : { outSide: 32000, outArea: 300e6, side: 16384, area: 100e6, strip: 128e6 };
export const PNG_MEMORY_MESSAGE = 'There is not enough memory in this browser to make a picture this large. Choose a lower sharpness (DPI) and try again.';

function newCanvas(w, h) {
  if (isNode) return nodeCanvas.createCanvas(w, h);
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas'); c.width = w; c.height = h; return c;
}
function freeCanvas(c) { try { c.width = 0; c.height = 0; } catch (e) { /* ignore */ } }
function context2d(c) {
  const ctx = c && c.getContext('2d');
  if (!ctx) throw Object.assign(new Error(PNG_MEMORY_MESSAGE), { kind: 'memory' });
  return ctx;
}

// o.dpi (default 300). Returns the real DPI used (lower than asked when the sheet is too big for that DPI):
// node { bytes, dpi, width, height }; browser a Blob with .dpi, .width, .height. The file has a pHYs chunk.
export async function exportPNG(doc, idx, o = {}) {
  const dpi = o.dpi || 300;
  const [w, h] = sheetSize(doc, idx, o.modelPaper || doc.modelPaper || 'auto');
  const L = { ...PNG_LIMITS, ...(o.limits || {}) }; // o.limits: tests only
  let k = dpi / 25.4;
  if (w * k > L.outSide) k = L.outSide / w; if (h * k > L.outSide) k = L.outSide / h;
  if (w * h * k * k > L.outArea) k = Math.sqrt(L.outArea / (w * h));
  const W = Math.max(1, Math.round(w * k)), Hh = Math.max(1, Math.round(h * k));
  const realDpi = Math.round(k * 25.4);
  let bytes = null, parts = null;
  if (W <= L.side && Hh <= L.side && W * Hh <= L.area) {
    try { bytes = await pngOneCanvas(doc, idx, o, k, W, Hh); } catch (e) {
      // the browser refused one canvas this big: draw it in small tiles instead
      if (isNode) throw e;
      console.warn('PNG: one canvas failed, drawing in tiles', e);
      L.side = Math.min(L.side, 4096); L.area = Math.min(L.area, 4096 * 4096); L.strip = Math.min(L.strip, 48e6);
    }
  }
  if (!bytes) parts = await pngTiles(doc, idx, o, k, W, Hh, L);
  if (isNode) return { bytes: bytes || concatBytes(parts), dpi: realDpi, width: W, height: Hh };
  const blob = new Blob(parts || [bytes], { type: 'image/png' });
  try { blob.dpi = realDpi; blob.width = W; blob.height = Hh; } catch (e) { /* ignore */ }
  return blob;
}
async function pngOneCanvas(doc, idx, o, k, W, H) {
  const canvas = newCanvas(W, H);
  try {
    const c2 = context2d(canvas); c2.fillStyle = '#fff'; c2.fillRect(0, 0, W, H);
    renderSheetToCanvas(doc, idx, canvas, { ...o, pxPerMM: k, offsetX: 0, offsetY: 0 });
    let png;
    if (isNode) png = canvas.toBuffer('image/png');
    else {
      const blob = canvas.convertToBlob ? await canvas.convertToBlob({ type: 'image/png' }) : await new Promise(r => canvas.toBlob(r, 'image/png'));
      if (!blob || !blob.size) throw new Error('canvas gave no picture');
      png = await blob.arrayBuffer();
    }
    return pngWithDpi(new Uint8Array(png), k * 25.4);
  } finally { if (!isNode) freeCanvas(canvas); }
}
async function pngTiles(doc, idx, o, k, W, H, L) {
  for (let attempt = 0; ; attempt++) {
    try { return await pngTilesOnce(doc, idx, o, k, W, H, L); } catch (e) {
      const mem = e && (e.kind === 'memory' || e instanceof RangeError);
      if (!mem) throw e;
      if (attempt >= 2) throw Object.assign(new Error(PNG_MEMORY_MESSAGE), { kind: 'memory', cause: e });
      // smaller pieces use less memory at once
      L = { ...L, side: Math.max(1024, L.side >> 1), area: Math.max(1 << 20, L.area / 4), strip: Math.max(8e6, L.strip / 4) };
    }
  }
}
async function pngTilesOnce(doc, idx, o, k, W, H, L) {
  const cols = Math.ceil(W / L.side), tw = Math.ceil(W / cols);
  let sh = Math.min(H, L.side, Math.floor(L.area / tw));
  if (cols > 1) sh = Math.min(sh, Math.floor(L.strip / (W * 4)));
  sh = Math.max(1, sh);
  const enc = new PNGEncoder(W, H, { alpha: false, dpi: k * 25.4 });
  const tile = newCanvas(tw, sh);
  try {
    const ctx = context2d(tile);
    const strip = cols > 1 ? new Uint8Array(W * sh * 4) : null;
    for (let y0 = 0; y0 < H; y0 += sh) {
      const hh = Math.min(sh, H - y0);
      for (let c = 0; c < cols; c++) {
        const x0 = c * tw, ww = Math.min(tw, W - x0);
        ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, tw, sh);
        renderSheetToCanvas(doc, idx, tile, { ...o, pxPerMM: k, offsetX: -x0, offsetY: -y0 });
        const px = ctx.getImageData(0, 0, ww, hh).data;
        if (!strip) enc.addRows(px, hh, ww * 4);
        else for (let r = 0; r < hh; r++) strip.set(px.subarray(r * ww * 4, (r + 1) * ww * 4), (r * W + x0) * 4);
      }
      if (strip) enc.addRows(strip, hh, W * 4);
      await new Promise(r => setTimeout(r, 0)); // let the page update between strips
    }
    return enc.finish();
  } finally { freeCanvas(tile); }
}
function concatBytes(parts) {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let p = 0; for (const a of parts) { out.set(a, p); p += a.length; }
  return out;
}

export async function exportPDF(doc, o = {}) {
  const { PDFDocument } = await import('pdf-lib');
  const fontkit = (await import('@pdf-lib/fontkit')).default;
  const { PdfDevice } = await import('./render/pdfDevice.js');
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  pdf.setTitle(doc.name); pdf.setCreator('Lapiz File Converter'); pdf.setProducer('Lapiz File Converter');
  const dev = new PdfDevice(pdf, fonts);
  // default: every layout sheet, or the Model sheet when the drawing has no layouts (like AutoCAD "all layouts")
  let list = o.sheets && o.sheets.length ? o.sheets : doc.sheets.filter(s => s.kind === 'layout').map(s => s.index);
  if (!list.length) list = doc.sheets.map(s => s.index);
  // embed only the fonts the exported sheets use
  if (dev.prepareFonts) await dev.prepareFonts(usedFontKeys(doc, list));
  for (const idx of list) {
    await renderSheet(doc.drawing, doc.sheetsRaw[idx], dev, renderOpts(doc, idx, o));
  }
  if (dev.finalize) await dev.finalize();
  return await pdf.save({ useObjectStreams: true });
}
function usedFontKeys(doc, list) {
  const keys = new Set();
  const scan = (prims) => { for (const p of prims || []) if (p.t === 'text' && p.s) keys.add(p.font); };
  for (const idx of list) {
    const s = doc.sheetsRaw[idx];
    if (!s) continue;
    if (s.kind === 'model') scan(s.getPrims());
    else { scan(s.viewports && s.viewports.length ? s.getModelPrims() : null); scan(s._paper || (s._paper = s.getPaperPrims())); }
  }
  return [...keys];
}

// Meshes of the model's 3D objects (solids and face models), computed once per drawing. Positions are
// relative to meshes.origin; meshes.viewDir is the direction to look from and meshes.viewTwist its twist
// (the drawing's saved 3D view, otherwise a standard south east isometric view with no twist);
// meshes.unitScale is metres per drawing unit.
export async function get3DMeshes(doc) {
  if (!solids) return [];
  const m = await import('./export/mesh3d.js');
  return meshes3D(doc, m);
}
function meshes3D(doc, m) {
  if (!doc.meshes3D) {
    const meshes = m.collectMeshes(all3DPrims(doc));
    meshes.viewDir = viewDir3D(doc);
    const ms = doc.sheetsRaw.find(s => s.kind === 'model');
    meshes.viewTwist = meshes.viewDir.saved && ms && ms.view ? ms.view.twist || 0 : 0;
    const H = doc.drawing.header || {};
    meshes.unitScale = m.metresPerUnit(H.INSUNITS, H.MEASUREMENT);
    doc.meshes3D = meshes;
  }
  return doc.meshes3D;
}
function viewDir3D(doc) {
  const ms = doc.sheetsRaw.find(s => s.kind === 'model');
  const d = ms && ms.view && ms.view.dir;
  if (d && Math.hypot(d[0], d[1], d[2]) > 0 && (Math.hypot(d[0], d[1]) > 1e-6 * Math.abs(d[2]) || d[2] < 0)) { const v = d.slice(0, 3); v.saved = true; return v; }
  return [1, -1, 1];
}
function all3DPrims(doc) {
  const ms = doc.sheetsRaw.find(s => s.kind === 'model');
  const prims = ms ? ms.getPrims() : [];
  // face entities bring their visible edges (path prims with the same handle)
  const faceHandles = new Set();
  for (const p of prims) if (p.t === 'face' && p.handle != null) faceHandles.add(p.handle);
  return prims.filter(p => p.t === 'acis' || p.t === 'face' || (p.t === 'path' && p.handle != null && faceHandles.has(p.handle)));
}
export async function exportGLB(doc) {
  const m = await import('./export/mesh3d.js');
  const meshes = meshes3D(doc, m);
  if (!meshes.length) throw new Error('This drawing has no 3D objects to export.');
  return m.buildGLB(meshes, { unitScale: meshes.unitScale, name: doc.name });
}
export async function export3DPDF(doc, o = {}) {
  const m = await import('./export/mesh3d.js');
  const p = await import('./export/pdf3d.js');
  const meshes = meshes3D(doc, m);
  if (!meshes.some(x => x.indices.length)) throw new Error('This drawing has no 3D objects to export.');
  const poster = await renderPoster(meshes, 1800, 1100, meshes.viewDir, meshes.viewTwist);
  return p.build3DPdf(meshes, { title: doc.name, posterRGBA: poster.rgba, posterW: poster.w, posterH: poster.h, viewDir: meshes.viewDir, viewTwist: meshes.viewTwist });
}

// Shaded picture of the meshes seen from `dir` with view twist `twist` (radians, as AutoCAD's VIEWTWIST)
// (default: the meshes' view, or isometric). 3D PDF poster.
export async function renderPoster(meshes, W, H, dir, twist) {
  const { Raster, makeView } = await import('./render/raster.js');
  const ss = 2;
  const R = new Raster(W * ss, H * ss, [255, 255, 255, 255]);
  const V = makeView(dir || meshes.viewDir || [1, -1, 1], dir ? twist || 0 : meshes.viewTwist || 0);
  let mn = [Infinity, Infinity], mx = [-Infinity, -Infinity], c3 = [0, 0, 0], n = 0;
  for (const me of meshes) for (let i = 0; i < me.positions.length; i += 3) {
    const x = me.positions[i], y = me.positions[i + 1], z = me.positions[i + 2];
    const u = V.x[0] * x + V.x[1] * y + V.x[2] * z, v = V.y[0] * x + V.y[1] * y + V.y[2] * z;
    if (u < mn[0]) mn[0] = u; if (v < mn[1]) mn[1] = v; if (u > mx[0]) mx[0] = u; if (v > mx[1]) mx[1] = v; n++;
  }
  if (!n) return { rgba: R.rgba, w: W * ss, h: H * ss };
  const sc = Math.min(W * ss * 0.9 / ((mx[0] - mn[0]) || 1), H * ss * 0.9 / ((mx[1] - mn[1]) || 1));
  const cu = (mn[0] + mx[0]) / 2, cv = (mn[1] + mx[1]) / 2;
  const proj = (x, y, z) => [W * ss / 2 + ((V.x[0] * x + V.x[1] * y + V.x[2] * z) - cu) * sc, H * ss / 2 - ((V.y[0] * x + V.y[1] * y + V.y[2] * z) - cv) * sc, (V.z[0] * x + V.z[1] * y + V.z[2] * z) * sc];
  const L = [0.35, 0.45, 0.82];
  for (const me of meshes) {
    const P = [], C = [];
    const col = me.color || [200, 200, 200];
    for (let i = 0; i < me.positions.length; i += 3) {
      P.push(proj(me.positions[i], me.positions[i + 1], me.positions[i + 2]));
      const nx = me.normals[i], ny = me.normals[i + 1], nz = me.normals[i + 2];
      const vx = V.x[0] * nx + V.x[1] * ny + V.x[2] * nz, vy = V.y[0] * nx + V.y[1] * ny + V.y[2] * nz, vz = V.z[0] * nx + V.z[1] * ny + V.z[2] * nz;
      const d = Math.abs(vx * L[0] + vy * L[1] + vz * L[2]);
      const sh = 0.35 + 0.65 * d;
      C.push([col[0] * sh, col[1] * sh, col[2] * sh]);
    }
    const tris = [];
    for (let i = 0; i < me.indices.length; i += 3) tris.push([me.indices[i], me.indices[i + 1], me.indices[i + 2]]);
    R.fillTriangles(P, C, tris);
  }
  for (const me of meshes) {
    const E = me.edges; if (!E) continue;
    for (let i = 0; i + 5 < E.length; i += 6) R.drawLine(proj(E[i], E[i + 1], E[i + 2]), proj(E[i + 3], E[i + 4], E[i + 5]), [40, 40, 40], 1.5, true, 3);
  }
  const d = R.downsample(ss);
  return { rgba: d.rgba, w: d.w, h: d.h };
}
export function getFonts() { return fonts; }
