// Reads a DWG or DXF file with LibreDWG (WebAssembly) into a plain JavaScript database, plus the values the
// converter leaves out (raw extras, legacy geometry, draw order, DXF fixes). Runs on the page, in node, or in the
// read worker (src/core/readWorker.js), so nothing here uses browser or node APIs. Moved unchanged from engine.js.
import { Dwg_File_Type, Dwg_Error } from '@mlightcad/libredwg-web';
import { scanDxfFixes, applyDxfFixes } from './dxffix.js';
import { readRawInfo } from './rawinfo.js';

let lib = null;
// l: a LibreDWG instance (LibreDwg.create or createLibreDwg); null drops it.
export function useLibrary(l) { lib = l; }
export function getLibrary() { return lib; }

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
export const isRuntimeError = (e) => typeof WebAssembly !== 'undefined' && WebAssembly.RuntimeError && e instanceof WebAssembly.RuntimeError;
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

// onStep(step) (optional): called with 'decode' before LibreDWG reads the file and 'objects' before its objects are converted.
export function readDb(bytes, fileName, onStep) {
  const refused0 = growRefused;
  try { return readDbOnce(bytes, fileName, onStep); } catch (e) {
    const mem = isMemoryFailure(e, refused0);
    // After running out of memory, or any WebAssembly crash (a damaged file can cause one too), LibreDWG's state
    // cannot be trusted: a new instance is made for the next file (initEngine).
    if (mem || isRuntimeError(e)) lib = null;
    if (!mem) throw e;
    throw e.kind === 'memory' ? e : memoryError(e);
  }
}
function readDbOnce(bytes, fileName, onStep) {
  // a DXF saved with a UTF-8 byte order mark reads as empty in LibreDWG: drop the mark
  if (bytes.length > 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) bytes = bytes.subarray(3);
  const isDxf = /\.dxf$/i.test(fileName) || isDxfText(bytes);
  if (isDxf && !isBinaryDxf(bytes)) { try { bytes = stripMTextEmbeddedObjects(bytes); } catch (e) { /* read as is */ } }
  if (onStep) onStep('decode');
  const { dwg, code } = readRaw(bytes, isDxf);
  if (onStep) onStep('objects');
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
// DWG files older than R13 (AC1009 = R11/R12 and earlier): magic AC1.x, AC2.x, AC100x
export function isPreR13(b) {
  const m = String.fromCharCode(...b.subarray(0, 6));
  return m.startsWith('AC') && !(m.startsWith('AC10') && +m.slice(4, 6) >= 12);
}
export function isBinaryDxf(b) {
  return String.fromCharCode(...b.subarray(0, Math.min(22, b.length))).startsWith('AutoCAD Binary DXF');
}

export function isDxfText(b) {
  const head = String.fromCharCode(...b.subarray(0, Math.min(64, b.length)));
  return /^\s*0\s*\r?\n\s*SECTION/.test(head) || head.startsWith('AutoCAD Binary DXF');
}

// ---------- handing a database from the read worker to the page ----------
// Parts of the database nothing uses after reading: the registered application names, and the XRECORD and DICTIONARY
// objects unless the drawing has block clips (scene.js blockClip reads them through SPATIAL_FILTER; readRawInfo is done
// with them by then). They are often a large share of the data the worker would otherwise copy to the page.
// With block clips, only the XRECORDs scene.js can reach are kept: the ACAD_XREC_ROUNDTRIP entry of a dictionary owned
// by a SPATIAL_FILTER (see dictsOf there); the other XRECORDs can be tens of MB.
export function pruneDb(db) {
  const o = db.objects;
  if (o && !(o.SPATIAL_FILTER && o.SPATIAL_FILTER.length)) { delete o.XRECORD; delete o.DICTIONARY; }
  else if (o && Array.isArray(o.XRECORD)) {
    const filters = new Set(o.SPATIAL_FILTER.map(f => String(f.handle).toUpperCase()));
    const keep = new Set();
    for (const d of o.DICTIONARY || []) {
      if (filters.has(String(d.ownerHandle || '').toUpperCase()) && d.entries && d.entries.ACAD_XREC_ROUNDTRIP) keep.add(String(d.entries.ACAD_XREC_ROUNDTRIP).toUpperCase());
    }
    o.XRECORD = o.XRECORD.filter(x => keep.has(String(x.handle).toUpperCase()));
  }
  if (db.tables) delete db.tables.APPID;
  return db;
}
// Database -> { packed, all }: every entity listed once in `all` (an entity can be in db.entities and in its block's
// list), the entity lists replaced by indexes into `all`, so the entities can be sent in parts. unpackDb restores the
// same structure with the same objects shared.
export function packDb(db) {
  const all = [], index = new Map();
  const ref = (arr) => {
    if (!Array.isArray(arr)) return arr;
    const out = new Array(arr.length);
    for (let i = 0; i < arr.length; i++) {
      const e = arr[i];
      let k = index.get(e);
      if (k === undefined) { k = all.length; index.set(e, k); all.push(e); }
      out[i] = k;
    }
    return out;
  };
  const br = db.tables.BLOCK_RECORD;
  const blocks = br.entries.map(b => {
    const c = { ...b };
    if ('entities' in b) c.entities = ref(b.entities);
    return c;
  });
  const packed = { ...db, entities: ref(db.entities), tables: { ...db.tables, BLOCK_RECORD: { ...br, entries: blocks } } };
  return { packed, all };
}
export function unpackDb(packed, all) {
  const get = (arr) => (Array.isArray(arr) ? arr.map(k => all[k]) : arr);
  packed.entities = get(packed.entities);
  for (const b of packed.tables.BLOCK_RECORD.entries) if ('entities' in b) b.entities = get(b.entities);
  return packed;
}
