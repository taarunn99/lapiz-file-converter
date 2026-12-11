// Facts the libredwg-web converter does not hand over, read from the raw LibreDWG data (call before dwg_free):
// - block records: external reference (xref) flags and the xref file path. For DXF input the converter puts the
//   BLOCK_RECORD group 70 (insertion units) into "flags", so bits 4 and 8 there do not mean xref: they are
//   corrected here from LibreDWG's own xref fields.
// - drawn content the converter leaves out: PDF/DWF/DGN underlays and objects of add-on programs.
// - named plot styles (drawings that print with an .stb table): the style of each layer and of objects that set
//   their own, only when a layout prints with a named table whose styles differ.
// The result is plain data (it can be posted from a Web Worker).
import { readDynParents } from './catalog/rawdyn.js';

const T_BLOCK_HEADER = 49, T_LAYER = 51, T_DICTIONARY = 42, T_DICTIONARYWDFLT = 626;
const T_PDFUNDERLAY = 681, T_DWFUNDERLAY = 630, T_DGNUNDERLAY = 624, T_UNKNOWN_ENT = 65534;

// AutoCAD's own entity classes that LibreDWG can leave unread: these are not add-on objects.
const ACAD_CLASS = /^(ACIDBLOCKREFERENCE|ACAD_PROXY_ENTITY_INSERT|HELIX|LIGHT|CAMERA|ARC_DIMENSION|LARGE_RADIAL_DIMENSION|MESH|POLYLINE_MESH|SECTIONOBJECT|GEOPOSITIONMARKER|POINTCLOUD\w*|MPOLYGON|RTEXT|ARCALIGNEDTEXT|WIPEOUT|IMAGE|\w*UNDERLAY|\w*SURFACE|ACAD_TABLE|MULTILEADER|TOLERANCE|ACDB\w*|ACAD_\w*)$/i;

// Named plot style tables shipped with AutoCAD whose styles change how objects plot.
export const NAMED_TABLES_WITH_STYLES = /^monochrome\.stb$/i;

const hx = (v) => { try { return (typeof v === 'bigint' ? v : BigInt(Math.round(Number(v)))).toString(16).toUpperCase(); } catch (e) { return String(v); } };

export function readRawInfo(lib, dwgPtr, db, isDxf) {
  const W = lib.wasmInstance;
  const out = { skipped: [], layerStyles: null, entityStyles: null };
  const blocks = db.tables.BLOCK_RECORD.entries;
  const blockByHandle = new Map(blocks.map(b => [String(b.handle).toUpperCase(), b]));
  const layerByHandle = new Map(db.tables.LAYER.entries.map(l => [String(l.handle).toUpperCase(), l.name]));
  // DWG: the converted flags are right, only xref blocks need their path. DXF: every block is checked.
  const needBlocks = isDxf || blocks.some(b => b.flags & 12);
  const named = (db.objects && db.objects.LAYOUT || []).some(l => l.plotSettings && NAMED_TABLES_WITH_STYLES.test(String(l.plotSettings.currentStyleSheet || '').trim()));
  // plot style names live in the ACAD_PLOTSTYLENAME dictionary (a dictionary with default, not converted)
  let psDict = null;
  if (named) for (const d of (db.objects && db.objects.DICTIONARY) || []) if (d.entries && d.entries.ACAD_PLOTSTYLENAME) psDict = String(d.entries.ACAD_PLOTSTYLENAME).toUpperCase();
  const styleName = new Map(); // placeholder handle -> style name (lower case)
  const layerRefs = [], entityRefs = [];
  const classes = new Map();
  const className = (type) => {
    if (!classes.has(type)) { let c = null; try { c = lib.dwg_get_class(dwgPtr, type - 500); } catch (e) { c = null; } classes.set(type, c && c.dxfname ? String(c.dxfname) : ''); }
    return classes.get(type);
  };
  const skipped = new Map(); // kind|owner|layer -> count
  const spaceHandle = (re) => { const b = blocks.find(x => re.test(x.name)); return b ? String(b.handle).toUpperCase() : ''; };
  const msH = spaceHandle(/^\*model_space$/i), psH = spaceHandle(/^\*paper_space$/i);
  const skip = (kind, obj) => {
    let owner = '', layer = '0';
    try {
      const ent = W.dwg_object_to_entity(obj);
      const o = W.dwg_object_entity_get_ownerhandle_object(ent);
      owner = o && o.absolute_ref != null ? hx(o.absolute_ref) : '';
      const r = W.dwg_object_entity_get_layer_object_ref(ent);
      layer = layerByHandle.get(hx(r && r.handleref && r.handleref.value)) || '0';
    } catch (e) { /* keep */ }
    if (!owner || owner === '0') {
      // model and paper space entities may carry no owner, only their space (entmode 2 model, 1 paper)
      try { const m = lib.dwg_dynapi_common_data(W.dwg_object_to_entity_tio(obj), 'entmode'); owner = m === 2 ? msH : m === 1 ? psH : ''; } catch (e) { /* keep */ }
    }
    const k = kind + '\u0000' + owner + '\u0000' + layer;
    skipped.set(k, (skipped.get(k) || 0) + 1);
  };
  const n = W.dwg_get_num_objects(dwgPtr);
  for (let i = 0; i < n; i++) {
    const obj = W.dwg_get_object(dwgPtr, i);
    const ft = W.dwg_object_get_fixedtype(obj);
    if (ft === T_BLOCK_HEADER) {
      if (!needBlocks) continue;
      try {
        const b = blockByHandle.get(hx(W.dwg_object_get_handle_object(obj).value));
        if (!b) continue;
        const tio = W.dwg_object_to_object_tio(obj);
        const g = (f) => { try { return lib.dwg_dynapi_entity_data(tio, f); } catch (e) { return undefined; } };
        if (isDxf) {
          const isXref = g('blkisxref'), overlay = g('xrefoverlaid');
          if (isXref !== undefined) b.flags = ((b.flags | 0) & ~12) | (isXref ? 4 : 0) | (overlay ? 8 : 0);
        }
        if (b.flags & 12) { const p = g('xref_pname'); if (p) b.xrefPath = String(p); }
      } catch (e) { /* keep the converted flags */ }
      continue;
    }
    if (ft === T_LAYER) {
      if (!named) continue;
      try {
        const tio = W.dwg_object_to_object_tio(obj);
        const ref = lib.dwg_dynapi_entity_data(tio, 'plotstyle');
        const name = layerByHandle.get(hx(W.dwg_object_get_handle_object(obj).value));
        if (name != null && ref) layerRefs.push([name, hx(lib.dwg_ref_get_absref(ref))]);
      } catch (e) { /* Normal */ }
      continue;
    }
    if (psDict && (ft === T_DICTIONARY || ft === T_DICTIONARYWDFLT)) {
      try { if (hx(W.dwg_object_get_handle_object(obj).value) === psDict) readDictionaryNames(lib, obj, styleName); } catch (e) { /* no names */ }
      continue;
    }
    if (ft === T_PDFUNDERLAY || ft === T_DWFUNDERLAY || ft === T_DGNUNDERLAY) {
      skip(ft === T_PDFUNDERLAY ? 'pdf' : ft === T_DWFUNDERLAY ? 'dwf' : 'dgn', obj);
    } else if (ft === T_UNKNOWN_ENT) {
      try {
        const t = W.dwg_object_get_type ? W.dwg_object_get_type(obj) : -1;
        const cn = t >= 500 ? className(t) : '';
        if (!ACAD_CLASS.test(cn)) skip('addon', obj);
      } catch (e) { /* ignore */ }
    }
    if (named && W.dwg_object_get_supertype(obj) === 0) {
      // plot style of an object: 0 ByLayer, 1 ByBlock, 2 Normal, 3 a named style
      try {
        const tio = W.dwg_object_to_entity_tio(obj);
        const fl = lib.dwg_dynapi_common_data(tio, 'plotstyle_flags');
        if (fl === 1 || fl === 2 || fl === 3) {
          const h = hx(W.dwg_object_get_handle_object(obj).value);
          let ref = null;
          if (fl === 3) { const r = lib.dwg_dynapi_common_data(tio, 'plotstyle'); ref = r ? hx(lib.dwg_ref_get_absref(r)) : null; }
          entityRefs.push([h, fl === 1 ? '*byblock' : null, ref]);
        }
      } catch (e) { /* ByLayer */ }
    }
  }
  if (named) {
    out.layerStyles = {}; out.entityStyles = {};
    for (const [name, ref] of layerRefs) out.layerStyles[name] = styleName.get(ref) || 'normal';
    for (const [h, special, ref] of entityRefs) out.entityStyles[h] = special || (ref && styleName.get(ref)) || 'normal';
  }
  for (const [k, count] of skipped) { const [kind, owner, layer] = k.split('\u0000'); out.skipped.push({ kind, owner, layer, count }); }
  try { out.dynParents = readDynParents(lib, dwgPtr, db); } catch (e) { out.dynParents = null; } // catalog: block counts
  return out;
}

// Adds item handle -> name (lower case) of a dictionary object to map. Names are wide strings in AutoCAD 2007
// and later drawings and byte strings before.
function readDictionaryNames(lib, obj, map) {
  const W = lib.wasmInstance;
  const tio = W.dwg_object_to_object_tio(obj);
  const n = lib.dwg_dynapi_entity_data(tio, 'numitems') | 0;
  if (!(n > 0) || n > 100000) return;
  const refs = lib.dwg_ptr_to_object_ref_array(lib.dwg_dynapi_entity_data(tio, 'itemhandles'), n);
  const tp = lib.dwg_dynapi_entity_data(tio, 'texts');
  const b = lib.dwg_ptr_to_unsigned_char_array(tp, 4 * n);
  const narrow = [];
  for (let k = 0; k < n; k++) narrow.push(W.UTF8ToString((b[4 * k] | b[4 * k + 1] << 8 | b[4 * k + 2] << 16 | b[4 * k + 3] << 24) >>> 0));
  let names = narrow;
  if (narrow.every(t => t.length <= 1)) { try { const wide = W.dwg_ptr_to_wchar_string_array(tp, n); if (wide && wide.length === n) names = wide; } catch (e) { /* keep */ } }
  refs.forEach((r, k) => { if (r && names[k] != null) map.set(hx(r.absolute_ref), String(names[k]).toLowerCase()); });
}
