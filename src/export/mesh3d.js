// 3D meshes for the viewer, GLB and 3D PDF export.
import { prepareSolids } from '../render/solids.js';
import { fastCDT } from '../acis/tess.js';

function colorOf(p) {
  const c = p.color && p.color.rgb ? p.color.rgb : [200, 200, 200];
  if (p.color && p.color.aci === 7) return [200, 200, 200];
  if (c[0] > 245 && c[1] > 245 && c[2] > 245) return [200, 200, 200];
  if (c[0] < 10 && c[1] < 10 && c[2] < 10) return [90, 90, 90];
  return c.slice(0, 3);
}

// One entry per ACIS prim (one 3D solid / body / region / surface entity) and one per run of face prims
// (3DFACE, POLYFACE, polygon mesh, MESH) of one layer and colour: positions/normals/indices + edge segments.
// Positions are relative to meshes.origin (float64, the centre of the whole model), so models at real world
// (survey) coordinates keep full float32 precision. opts.detail: tessellation level (default: 3D level for
// the size of the whole model, see render/solids.js).
export function collectMeshes(prims, opts = {}) {
  const solids = prims.filter(p => p.t === 'acis');
  prepareSolids(solids, opts.detail);
  // parts in drawing order, world coordinates (float64)
  const parts = [];
  let run = null, inst = null;
  for (const p of prims) {
    if (p.t === 'acis') {
      run = null; inst = null;
      const faces = [], edges = [];
      for (const b of p._bodies || []) { faces.push(...b.faces); edges.push(...b.edges); }
      parts.push({ faces, edges, color: colorOf(p), layer: layerOf(p), handle: p.handle, kind: p.kind || '3DSOLID' });
    } else if (p.t === 'face' || p.t === 'path') {
      // one entity instance = consecutive prims of one handle (its visible edges as paths, its faces)
      if (!inst || inst.handle !== p.handle) inst = { handle: p.handle, faces: [], paths: [] };
      if (p.t === 'path') { inst.paths.push(p); if (inst.run) addPathEdges(inst.run, p); continue; }
      const color = colorOf(p), layer = layerOf(p);
      if (!inst.run) {
        if (!run || run.layer !== layer || run.color.join() !== color.join()) {
          run = { faces: [], edges: [], color, layer, handle: p.handle, handles: new Set(), kind: 'FACE' };
          parts.push(run);
        }
        inst.run = run; run.handles.add(p.handle);
        for (const q of inst.paths) addPathEdges(run, q);
      }
      for (const poly of p.faces || [p.pts]) addPolygon(inst.run, poly);
    }
  }
  // origin: centre of everything, in float64
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  const grow = (q) => { for (let k = 0; k < 3; k++) { const v = q[k]; if (v < mn[k]) mn[k] = v; if (v > mx[k]) mx[k] = v; } };
  for (const pt of parts) { for (const f of pt.faces) for (const q of f.pos) grow(q); for (const e of pt.edges) for (const q of e) grow(q); }
  const origin = isFinite(mn[0]) ? [(mn[0] + mx[0]) / 2, (mn[1] + mx[1]) / 2, (mn[2] + mx[2]) / 2] : [0, 0, 0];
  const out = [];
  for (const pt of parts) {
    let nv = 0, ni = 0, ne = 0;
    for (const f of pt.faces) { nv += f.pos.length; ni += f.tris.length * 3; }
    for (const e of pt.edges) ne += Math.max(0, e.length - 1) * 6;
    if (!nv && !ne) continue;
    const positions = new Float32Array(nv * 3), normals = new Float32Array(nv * 3);
    const indices = new Uint32Array(ni), edges = new Float32Array(ne);
    let vo = 0, io = 0, eo = 0;
    for (const f of pt.faces) {
      const base = vo / 3;
      for (let i = 0; i < f.pos.length; i++) {
        const q = f.pos[i], n = f.nrm[i];
        positions[vo] = q[0] - origin[0]; positions[vo + 1] = q[1] - origin[1]; positions[vo + 2] = q[2] - origin[2];
        normals[vo] = n[0]; normals[vo + 1] = n[1]; normals[vo + 2] = n[2];
        vo += 3;
      }
      for (const t of f.tris) { indices[io++] = base + t[0]; indices[io++] = base + t[1]; indices[io++] = base + t[2]; }
    }
    for (const e of pt.edges) for (let i = 1; i < e.length; i++) {
      const a = e[i - 1], c = e[i];
      edges[eo++] = a[0] - origin[0]; edges[eo++] = a[1] - origin[1]; edges[eo++] = a[2] - origin[2];
      edges[eo++] = c[0] - origin[0]; edges[eo++] = c[1] - origin[1]; edges[eo++] = c[2] - origin[2];
    }
    const m = { positions, normals, indices, edges, color: pt.color, layer: pt.layer, handle: pt.handle, kind: pt.kind };
    if (pt.handles && pt.handles.size > 1) m.count = pt.handles.size;
    out.push(m);
  }
  out.origin = origin;
  return out;
}

const layerOf = (p) => p.layers ? p.layers[p.layers.length - 1] : '';

// one flat-shaded polygon (3 or more corners, world coordinates) of a face prim
function addPolygon(part, poly) {
  if (!poly) return;
  const pts = [];
  for (const q of poly) {
    if (!q || !isFinite(q[0]) || !isFinite(q[1]) || !isFinite(q[2] || 0)) return;
    const r = [q[0], q[1], q[2] || 0];
    if (!pts.length || !same(pts[pts.length - 1], r)) pts.push(r);
  }
  while (pts.length > 1 && same(pts[0], pts[pts.length - 1])) pts.pop();
  if (pts.length < 3) return;
  const n = newell(pts);
  const l = Math.hypot(n[0], n[1], n[2]);
  if (!(l > 0)) return;
  const nn = [n[0] / l, n[1] / l, n[2] / l];
  let tris;
  const agrees = (t) => dot(cross(sub(pts[t[1]], pts[t[0]]), sub(pts[t[2]], pts[t[0]])), nn) > 0;
  if (pts.length === 3) tris = [[0, 1, 2]];
  else if (pts.length === 4) {
    // split a concave quad on the diagonal through its reflex corner
    tris = [[0, 1, 2], [0, 2, 3]];
    if (!tris.every(agrees)) tris = [[0, 1, 3], [1, 2, 3]];
  } else {
    // concave polygons (MESH faces): constrained triangulation in the polygon's plane
    const ax = Math.abs(nn[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    const U = unit(cross(nn, ax)), V = cross(nn, U);
    const p2 = pts.map(q => [dot(q, U), dot(q, V)]);
    tris = fastCDT(p2, p2.map((_, i) => [i, (i + 1) % p2.length]));
    if (!tris || !tris.length) { tris = []; for (let i = 1; i + 1 < pts.length; i++) tris.push([0, i, i + 1]); }
    // keep the winding of the polygon (its normal)
    tris = tris.map(t => agrees(t) ? t : [t[0], t[2], t[1]]);
  }
  part.faces.push({ pos: pts, nrm: pts.map(() => nn), tris });
}
// visible edges of a face entity, from its path prim (lines; curves flattened)
function addPathEdges(part, p) {
  const d = p.d; if (!d) return;
  let cur = null, start = null, line = null;
  for (let i = 0; i < d.length;) {
    const op = d[i];
    if (op === 0) { cur = [d[i + 1], d[i + 2], d[i + 3]]; start = cur; line = [cur]; part.edges.push(line); i += 4; }
    else if (op === 1) { cur = [d[i + 1], d[i + 2], d[i + 3]]; if (line) line.push(cur); i += 4; }
    else if (op === 2) {
      const a = cur, b = [d[i + 1], d[i + 2], d[i + 3]], c = [d[i + 4], d[i + 5], d[i + 6]], e = [d[i + 7], d[i + 8], d[i + 9]];
      if (line && a) for (let k = 1; k <= 8; k++) { const t = k / 8, u = 1 - t; line.push([0, 1, 2].map(j => u * u * u * a[j] + 3 * u * u * t * b[j] + 3 * u * t * t * c[j] + t * t * t * e[j])); }
      cur = e; i += 10;
    } else { if (line && start && cur && !same(cur, start)) line.push(start); cur = start; i += 1; }
  }
}
const same = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]) <= 1e-12 * (1 + Math.abs(a[0]) + Math.abs(a[1]) + Math.abs(a[2]));
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
function newell(pts) {
  const n = [0, 0, 0];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    n[0] += (a[1] - b[1]) * (a[2] + b[2]); n[1] += (a[2] - b[2]) * (a[0] + b[0]); n[2] += (a[0] - b[0]) * (a[1] + b[1]);
  }
  return n;
}

export function meshBounds(meshes) {
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (const m of meshes) {
    for (const arr of [m.positions, m.edges]) for (let i = 0; i < arr.length; i += 3) for (let k = 0; k < 3; k++) { const v = arr[i + k]; if (v < mn[k]) mn[k] = v; if (v > mx[k]) mx[k] = v; }
  }
  return { min: mn, max: mx };
}

// glTF 2.0 binary. CAD Z-up -> glTF Y-up: (x, y, z) -> (x, z, -y). Coordinates are scaled to metres
// (opts.unitScale = metres per drawing unit; glTF is in metres). Geometry stays re-centred on the bounding
// box centre (stored with meshes.origin as the root node translation) so large world coordinates keep
// float precision. One node per entity (named by layer and handle), one material per colour.
export function buildGLB(meshes, opts = {}) {
  if (!meshes || !meshes.some(m => m.indices.length || m.edges.length)) throw new Error('This drawing has no 3D objects to export.');
  const us = opts.unitScale > 0 ? opts.unitScale : 1;
  const org = meshes.origin || [0, 0, 0];
  const { min, max } = meshBounds(meshes);
  const c = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  const bufs = []; let byteLen = 0;
  const bufferViews = [], accessors = [], gMeshes = [], materials = [], nodes = [];
  // all data of one kind in one buffer view; accessors point into it
  const views = {};
  const viewOf = (kind, target) => views[kind] || (views[kind] = { parts: [], len: 0, target });
  const addTo = (kind, target, typed) => {
    const v = viewOf(kind, target);
    const u8 = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength);
    const off = v.len; v.parts.push(u8); v.len += u8.byteLength;
    return { v, off };
  };
  const conv = (src) => {
    const out = new Float32Array(src.length);
    for (let i = 0; i < src.length; i += 3) { out[i] = (src[i] - c[0]) * us; out[i + 1] = (src[i + 2] - c[2]) * us; out[i + 2] = -(src[i + 1] - c[1]) * us; }
    return out;
  };
  const convN = (src) => {
    const out = new Float32Array(src.length);
    for (let i = 0; i < src.length; i += 3) { out[i] = src[i]; out[i + 1] = src[i + 2]; out[i + 2] = -src[i + 1]; }
    return out;
  };
  const minmax = (a) => { const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity]; for (let i = 0; i < a.length; i += 3) for (let k = 0; k < 3; k++) { if (a[i + k] < mn[k]) mn[k] = a[i + k]; if (a[i + k] > mx[k]) mx[k] = a[i + k]; } return { mn, mx }; };
  const srgbToLin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  const matByColor = new Map();
  const material = (col) => {
    const key = col.join(',');
    if (!matByColor.has(key)) {
      materials.push({ name: 'color_' + key, pbrMetallicRoughness: { baseColorFactor: [srgbToLin(col[0]), srgbToLin(col[1]), srgbToLin(col[2]), 1], metallicFactor: 0, roughnessFactor: 0.8 }, doubleSided: true });
      matByColor.set(key, materials.length - 1);
    }
    return matByColor.get(key);
  };
  let edgeMat = -1;
  const pending = []; // accessors waiting for their buffer view index
  const used = new Map();
  meshes.forEach((m, mi) => {
    const prims = [];
    if (m.indices.length) {
      const pp = conv(m.positions), nn = convN(m.normals);
      const { mn, mx } = minmax(pp);
      const nv = pp.length / 3;
      const a = addTo('pos', 34962, pp); accessors.push({ componentType: 5126, count: nv, type: 'VEC3', min: mn, max: mx }); pending.push([accessors.length - 1, a]);
      const pa = accessors.length - 1;
      const b = addTo('nrm', 34962, nn); accessors.push({ componentType: 5126, count: nv, type: 'VEC3' }); pending.push([accessors.length - 1, b]);
      const na = accessors.length - 1;
      // 16 bit indices when they fit (65535 is the reserved restart value)
      const small = nv < 65535;
      const idx = small ? Uint16Array.from(m.indices) : m.indices;
      const ci = addTo(small ? 'idx16' : 'idx32', 34963, idx);
      accessors.push({ componentType: small ? 5123 : 5125, count: idx.length, type: 'SCALAR' }); pending.push([accessors.length - 1, ci]);
      prims.push({ attributes: { POSITION: pa, NORMAL: na }, indices: accessors.length - 1, material: material(m.color), mode: 4 });
    }
    if (m.edges.length) {
      const ee = conv(m.edges);
      const { mn, mx } = minmax(ee);
      const e = addTo('edge', 34962, ee); accessors.push({ componentType: 5126, count: ee.length / 3, type: 'VEC3', min: mn, max: mx }); pending.push([accessors.length - 1, e]);
      if (edgeMat < 0) { materials.push({ name: 'edges', pbrMetallicRoughness: { baseColorFactor: [0.02, 0.02, 0.02, 1], metallicFactor: 0, roughnessFactor: 1 } }); edgeMat = materials.length - 1; }
      prims.push({ attributes: { POSITION: accessors.length - 1 }, material: edgeMat, mode: 1 });
    }
    if (!prims.length) return;
    // name: layer and handle of the entity (unique names help CAD and 3D tools)
    let name = (m.layer || '0') + (m.handle != null && m.handle !== '' ? ' [' + m.handle + ']' : '');
    const k = used.get(name) || 0; used.set(name, k + 1); if (k) name += ' (' + (k + 1) + ')';
    const extras = { layer: m.layer || '0' };
    if (m.handle != null && m.handle !== '') extras.handle = String(m.handle);
    if (m.kind) extras.type = m.kind;
    if (m.count) extras.entities = m.count;
    gMeshes.push({ name, primitives: prims });
    nodes.push({ name, mesh: gMeshes.length - 1, extras });
  });
  // lay out the buffer views (4 byte aligned)
  for (const [kind, v] of Object.entries(views)) {
    const pad = (4 - (byteLen % 4)) % 4;
    if (pad) { bufs.push(new Uint8Array(pad)); byteLen += pad; }
    v.index = bufferViews.length;
    // vertex data shared by several accessors needs its stride (12 bytes: 3 floats)
    bufferViews.push({ buffer: 0, byteOffset: byteLen, byteLength: v.len, ...(v.target === 34962 ? { byteStride: 12 } : {}), target: v.target, name: kind });
    for (const u8 of v.parts) bufs.push(u8);
    byteLen += v.len;
  }
  for (const [ai, { v, off }] of pending) { accessors[ai].bufferView = v.index; if (off) accessors[ai].byteOffset = off; }
  const t = [(org[0] + c[0]) * us, (org[2] + c[2]) * us, -(org[1] + c[1]) * us];
  const root = { name: opts.name || 'drawing', children: nodes.map((_, i) => i + 1), translation: t.map(v => v || 0) };
  const gltf = {
    asset: { version: '2.0', generator: 'Lapiz File Converter' },
    scene: 0, scenes: [{ nodes: [0] }],
    nodes: [root, ...nodes],
    meshes: gMeshes, materials, accessors, bufferViews,
    buffers: [{ byteLength: byteLen }],
  };
  const enc = new TextEncoder();
  let json = enc.encode(JSON.stringify(gltf));
  const jpad = (4 - (json.length % 4)) % 4;
  const jsonChunk = new Uint8Array(json.length + jpad); jsonChunk.set(json); jsonChunk.fill(0x20, json.length);
  const bpad = (4 - (byteLen % 4)) % 4;
  const binLen = byteLen + bpad;
  const total = 12 + 8 + jsonChunk.length + 8 + binLen;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, total, true);
  dv.setUint32(12, jsonChunk.length, true); dv.setUint32(16, 0x4e4f534a, true);
  out.set(jsonChunk, 20);
  let o = 20 + jsonChunk.length;
  dv.setUint32(o, binLen, true); dv.setUint32(o + 4, 0x004e4942, true); o += 8;
  for (const b of bufs) { out.set(b, o); o += b.length; }
  return out;
}

// metres per drawing unit (INSUNITS; unitless drawings: millimetres if metric, inches if imperial)
const UNIT_M = { 1: 0.0254, 2: 0.3048, 3: 1609.344, 4: 0.001, 5: 0.01, 6: 1, 7: 1000, 8: 2.54e-8, 9: 2.54e-5, 10: 0.9144, 11: 1e-10, 12: 1e-9, 13: 1e-6, 14: 0.1, 15: 10, 16: 100, 17: 1e9, 18: 1.495978707e11, 19: 9.4607304725808e15, 20: 3.0856776e16, 21: 1200 / 3937, 22: 100 / 3937, 23: 3600 / 3937, 24: 6336000 / 3937 };
export function metresPerUnit(insunits, measurement) {
  const u = insunits | 0;
  if (UNIT_M[u]) return UNIT_M[u];
  return measurement === 0 ? 0.0254 : 0.001;
}
