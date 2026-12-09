// Fix-ups for ASCII DXF input where LibreDWG's DXF reader loses data. The needed group codes are read straight
// from the DXF text and patched onto the converted entities (matched by handle):
// - ACAD_TABLE: block name (2), insertion point (10/20/30), direction (11/21/31) and block record (343) are not read,
//   so the table's *T block was never drawn.
// - MLINE: the per vertex element parameters (74 / 41 / 75 / 42) are not read, so every line lay on the centre line.
// - LEADER: AutoCAD leaves out group 71 (arrowhead flag) when the arrowhead is on; LibreDWG then reads "off".
// - POLYLINE polygon mesh (70 & 16): the VERTEX records are lost, so the mesh had no vertices.
const TYPES = /(?:^|\n)[ \t]*0[ \t]*\r?\n(ACAD_TABLE|MLINE|LEADER|POLYLINE)[ \t]*\r?\n/g;

export function scanDxfFixes(bytes) {
  if (!bytes || bytes.length < 16) return null;
  const head = String.fromCharCode(...bytes.subarray(0, 18));
  if (head.startsWith('AutoCAD Binary DXF')) return collectTags(binaryDxfTags(bytes));
  const text = new TextDecoder('latin1').decode(bytes);
  const found = new Map();
  found.meshes = [];
  TYPES.lastIndex = 0;
  let m;
  // group codes of one record from pos up to the next "0" line: { tags, handle, pos (start of the "0" line), next (its value) }
  const record = (pos) => {
    const tags = [];
    let handle = null, next = null;
    for (let guard = 0; guard < 200000; guard++) {
      const e1 = text.indexOf('\n', pos); if (e1 < 0) break;
      const code = parseInt(text.slice(pos, e1), 10);
      const e2 = text.indexOf('\n', e1 + 1); if (e2 < 0) break;
      const value = text.slice(e1 + 1, e2).replace(/\r$/, '');
      if (code === 0 || Number.isNaN(code)) { next = value.trim(); break; }
      if (code === 5 && handle == null) handle = value.trim().toUpperCase();
      tags.push([code, value]);
      pos = e2 + 1;
    }
    return { tags, handle, pos, next };
  };
  while ((m = TYPES.exec(text))) {
    const type = m[1];
    let r = record(m.index + m[0].length);
    if (type === 'POLYLINE') {
      const fl = r.tags.find(t => t[0] === 70);
      if (fl && (parseInt(fl[1], 10) & 16)) { // polygon mesh: its VERTEX records follow up to SEQEND
        const g = (c, d) => { const t = r.tags.find(x => x[0] === c); return t ? parseInt(t[1], 10) : d; };
        const mesh = { m: g(71, 0), n: g(72, 0), vertices: [] };
        while (r.next === 'VERTEX') {
          const p0 = text.indexOf('\n', text.indexOf('\n', r.pos) + 1) + 1;
          r = record(p0);
          const v = { x: 0, y: 0, z: 0, flag: 0 };
          for (const [c, val] of r.tags) { if (c === 10) v.x = num(val); else if (c === 20) v.y = num(val); else if (c === 30) v.z = num(val); else if (c === 70) v.flag = parseInt(val, 10) || 0; }
          mesh.vertices.push(v);
        }
        found.meshes.push(mesh);
      }
    } else if (r.handle) found.set(r.handle, { type, tags: r.tags });
    TYPES.lastIndex = Math.max(r.pos - 1, m.index + 1); // keep the newline in front of the next "0" line
  }
  return found.size || found.meshes.length ? found : null;
}

// Same records from a list of [code, value] tags (binary DXF).
function collectTags(all) {
  const found = new Map();
  found.meshes = [];
  const want = /^(ACAD_TABLE|MLINE|LEADER|POLYLINE)$/;
  const rec = (i) => { const tags = []; let j = i + 1; for (; j < all.length && all[j][0] !== 0; j++) tags.push(all[j]); return { tags, end: j }; };
  for (let i = 0; i < all.length; i++) {
    if (all[i][0] !== 0 || !want.test(all[i][1])) continue;
    const type = all[i][1];
    let r = rec(i);
    if (type === 'POLYLINE') {
      const fl = r.tags.find(t => t[0] === 70);
      if (fl && (parseInt(fl[1], 10) & 16)) {
        const g = (c, d) => { const t = r.tags.find(x => x[0] === c); return t ? parseInt(t[1], 10) : d; };
        const mesh = { m: g(71, 0), n: g(72, 0), vertices: [] };
        while (r.end < all.length && all[r.end][1] === 'VERTEX') {
          r = rec(r.end);
          const v = { x: 0, y: 0, z: 0, flag: 0 };
          for (const [c, val] of r.tags) { if (c === 10) v.x = num(val); else if (c === 20) v.y = num(val); else if (c === 30) v.z = num(val); else if (c === 70) v.flag = parseInt(val, 10) || 0; }
          mesh.vertices.push(v);
        }
        found.meshes.push(mesh);
      }
    } else {
      const h = r.tags.find(t => t[0] === 5);
      if (h) found.set(String(h[1]).trim().toUpperCase(), { type, tags: r.tags });
    }
    i = r.end - 1;
  }
  return found.size || found.meshes.length ? found : null;
}

// Binary DXF -> [code, value] tags (values as strings, like the text format). Group code value types from the DXF reference.
function binaryDxfTags(b) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let i = 22;
  const r12 = dv.getUint16(i, true) > 1071; // R12 and older: 1 byte group codes (255 + 2 bytes for larger codes)
  const kind = (c) => {
    if ((c >= 10 && c <= 59) || (c >= 110 && c <= 149) || (c >= 210 && c <= 239) || (c >= 460 && c <= 469) || (c >= 1010 && c <= 1059)) return 'd';
    if ((c >= 60 && c <= 79) || (c >= 170 && c <= 179) || (c >= 270 && c <= 289) || (c >= 370 && c <= 389) || (c >= 400 && c <= 409) || (c >= 1060 && c <= 1070)) return 'h';
    if ((c >= 90 && c <= 99) || (c >= 420 && c <= 459) || c === 1071) return 'i';
    if (c >= 160 && c <= 169) return 'q';
    if (c >= 290 && c <= 299) return 'b';
    if ((c >= 310 && c <= 319) || c === 1004) return 'x';
    return 's';
  };
  const out = [];
  const td = new TextDecoder('latin1');
  while (i < b.length - 1) {
    let c;
    if (r12) { c = b[i++]; if (c === 255) { c = dv.getUint16(i, true); i += 2; } } else { c = dv.getUint16(i, true); i += 2; }
    let v;
    switch (kind(c)) {
      case 'd': v = String(dv.getFloat64(i, true)); i += 8; break;
      case 'h': v = String(dv.getInt16(i, true)); i += 2; break;
      case 'i': v = String(dv.getInt32(i, true)); i += 4; break;
      case 'q': v = String(dv.getInt32(i, true)); i += 8; break;
      case 'b': v = String(b[i]); i += 1; break;
      case 'x': { const n = b[i]; i += 1 + n; v = ''; break; }
      default: { let j = i; while (j < b.length && b[j] !== 0) j++; v = td.decode(b.subarray(i, j)); i = j + 1; }
    }
    out.push([c, v]);
    if (c === 0 && v === 'EOF') break;
  }
  return out;
}

export function applyDxfFixes(db, found) {
  if (!found) return;
  const fix = (e) => {
    const f = found.get(String(e.handle).toUpperCase());
    if (!f) return;
    try {
      if (f.type === 'ACAD_TABLE' && (e.type === 'ACAD_TABLE' || e.type === 'TABLE')) fixTable(e, f.tags);
      else if (f.type === 'MLINE' && e.type === 'MLINE') fixMline(e, f.tags);
      else if (f.type === 'LEADER' && e.type === 'LEADER') { if (!f.tags.some(t => t[0] === 71)) e.isArrowheadEnabled = true; }
    } catch (err) { /* keep the entity as read */ }
  };
  for (const e of db.entities || []) fix(e);
  for (const b of db.tables.BLOCK_RECORD.entries) for (const e of b.entities || []) fix(e);
  // polygon meshes read without vertices (engine.js readLegacyExtras marks them with dxfMeshIndex): same order as in the file
  if (found.meshes && found.meshes.length) {
    for (const e of db.entities || []) {
      if (e.dxfMeshIndex == null || (e.vertices && e.vertices.length)) continue;
      const mm = found.meshes[e.dxfMeshIndex];
      if (!mm || mm.m !== e.meshMVertexCount || mm.n !== e.meshNVertexCount) continue;
      let vs = mm.vertices.filter(v => !(v.flag & 16));
      if (vs.length < mm.m * mm.n) vs = mm.vertices;
      e.vertices = vs;
    }
  }
}

const num = (v) => parseFloat(v);
function point(tags, code, from = 0) {
  const i = tags.findIndex((t, k) => k >= from && t[0] === code);
  if (i < 0) return null;
  const p = { x: num(tags[i][1]), y: 0, z: 0 };
  for (let k = i + 1; k < Math.min(tags.length, i + 4); k++) {
    if (tags[k][0] === code + 10) p.y = num(tags[k][1]);
    else if (tags[k][0] === code + 20) p.z = num(tags[k][1]);
  }
  return p;
}

function fixTable(e, tags) {
  if (e.blockRecordHandle && e.rowCount) return; // read fine
  // codes after "100 AcDbBlockReference": 2 block name, 10/20/30 insertion point; after "100 AcDbTable": 343 block record, 11/21/31 direction
  const br = tags.findIndex(t => t[0] === 100 && /AcDbBlockReference/i.test(t[1]));
  const tb = tags.findIndex(t => t[0] === 100 && /AcDbTable/i.test(t[1]));
  const from = br >= 0 ? br : 0;
  const name = tags.find((t, k) => k >= from && t[0] === 2);
  const brh = tags.find((t, k) => k >= (tb >= 0 ? tb : 0) && t[0] === 343);
  const ins = point(tags, 10, from);
  const dir = point(tags, 11, tb >= 0 ? tb : from);
  if (name && !e.name) e.name = name[1].trim();
  if (brh && !e.blockRecordHandle) e.blockRecordHandle = brh[1].trim().toUpperCase();
  if (ins) e.startPoint = ins;
  if (dir && (Math.abs(dir.x) + Math.abs(dir.y)) > 1e-12) e.directionVector = dir;
}

function fixMline(e, tags) {
  const vs = e.vertices || [];
  if (!vs.length || vs.some(v => v.lines && v.lines.length)) return; // read fine
  let vi = -1, line = null;
  const per = [];
  for (const [code, value] of tags) {
    if (code === 11) { vi++; per[vi] = []; line = null; }
    else if (vi < 0) continue;
    else if (code === 74) { line = { numberOfSegmentParams: parseInt(value, 10) || 0, segmentParams: [], numberOfAreaFillParams: 0, areaFillParams: [] }; per[vi].push(line); }
    else if (code === 41 && line) line.segmentParams.push(num(value));
    else if (code === 75 && line) line.numberOfAreaFillParams = parseInt(value, 10) || 0;
    else if (code === 42 && line) line.areaFillParams.push(num(value));
  }
  if (per.length !== vs.length) return;
  vs.forEach((v, i) => { v.lines = per[i]; v.numberOfLines = per[i].length; });
}
