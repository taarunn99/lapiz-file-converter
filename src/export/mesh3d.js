// 3D meshes for the viewer and GLB export.
import { prepareSolids } from '../render/solids.js';

function colorOf(p) {
  const c = p.color && p.color.rgb ? p.color.rgb : [200, 200, 200];
  if (p.color && p.color.aci === 7) return [200, 200, 200];
  if (c[0] > 245 && c[1] > 245 && c[2] > 245) return [200, 200, 200];
  if (c[0] < 10 && c[1] < 10 && c[2] < 10) return [90, 90, 90];
  return c.slice(0, 3);
}

// One entry per ACIS prim (body group): positions/normals/indices + edge segments.
export function collectMeshes(prims) {
  const solids = prims.filter(p => p.t === 'acis');
  prepareSolids(solids);
  const out = [];
  for (const p of solids) {
    let nv = 0, ni = 0, ne = 0;
    for (const b of p._bodies || []) {
      for (const f of b.faces) { nv += f.pos.length; ni += f.tris.length * 3; }
      for (const e of b.edges) ne += Math.max(0, e.length - 1) * 6;
    }
    if (!nv && !ne) continue;
    const positions = new Float32Array(nv * 3), normals = new Float32Array(nv * 3);
    const indices = new Uint32Array(ni), edges = new Float32Array(ne);
    let vo = 0, io = 0, eo = 0;
    for (const b of p._bodies || []) {
      for (const f of b.faces) {
        const base = vo / 3;
        for (let i = 0; i < f.pos.length; i++) {
          const q = f.pos[i], n = f.nrm[i];
          positions[vo] = q[0]; positions[vo + 1] = q[1]; positions[vo + 2] = q[2];
          normals[vo] = n[0]; normals[vo + 1] = n[1]; normals[vo + 2] = n[2];
          vo += 3;
        }
        for (const t of f.tris) { indices[io++] = base + t[0]; indices[io++] = base + t[1]; indices[io++] = base + t[2]; }
      }
      for (const e of b.edges) for (let i = 1; i < e.length; i++) {
        const a = e[i - 1], c = e[i];
        edges[eo++] = a[0]; edges[eo++] = a[1]; edges[eo++] = a[2]; edges[eo++] = c[0]; edges[eo++] = c[1]; edges[eo++] = c[2];
      }
    }
    out.push({ positions, normals, indices, edges, color: colorOf(p), layer: p.layers ? p.layers[p.layers.length - 1] : '', handle: p.handle });
  }
  return out;
}

export function meshBounds(meshes) {
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (const m of meshes) {
    for (const arr of [m.positions, m.edges]) for (let i = 0; i < arr.length; i += 3) for (let k = 0; k < 3; k++) { const v = arr[i + k]; if (v < mn[k]) mn[k] = v; if (v > mx[k]) mx[k] = v; }
  }
  return { min: mn, max: mx };
}

// glTF 2.0 binary. CAD Z-up -> glTF Y-up: (x, y, z) -> (x, z, -y). Geometry is re-centred on the
// bounding box centre (stored as node translation) so large world coordinates keep float precision.
export function buildGLB(meshes) {
  const { min, max } = meshBounds(meshes);
  const c = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  // group by colour
  const groups = new Map();
  for (const m of meshes) {
    const key = m.color.join(',');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(m);
  }
  const bufs = []; let byteLen = 0;
  const bufferViews = [], accessors = [], gMeshes = [], materials = [], nodes = [];
  const push = (typed, target) => {
    const pad = (4 - (byteLen % 4)) % 4;
    if (pad) { bufs.push(new Uint8Array(pad)); byteLen += pad; }
    const u8 = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength);
    bufs.push(u8);
    bufferViews.push({ buffer: 0, byteOffset: byteLen, byteLength: u8.byteLength, ...(target ? { target } : {}) });
    byteLen += u8.byteLength;
    return bufferViews.length - 1;
  };
  const conv = (src) => {
    const out = new Float32Array(src.length);
    for (let i = 0; i < src.length; i += 3) { out[i] = src[i] - c[0]; out[i + 1] = src[i + 2] - c[2]; out[i + 2] = -(src[i + 1] - c[1]); }
    return out;
  };
  const convN = (src) => {
    const out = new Float32Array(src.length);
    for (let i = 0; i < src.length; i += 3) { out[i] = src[i]; out[i + 1] = src[i + 2]; out[i + 2] = -src[i + 1]; }
    return out;
  };
  const minmax = (a) => { const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity]; for (let i = 0; i < a.length; i += 3) for (let k = 0; k < 3; k++) { if (a[i + k] < mn[k]) mn[k] = a[i + k]; if (a[i + k] > mx[k]) mx[k] = a[i + k]; } return { mn, mx }; };
  for (const [key, list] of groups) {
    const col = key.split(',').map(Number);
    // merge
    let nv = 0, ni = 0, ne = 0;
    for (const m of list) { nv += m.positions.length; ni += m.indices.length; ne += m.edges.length; }
    const P = new Float32Array(nv), N = new Float32Array(nv), I = new Uint32Array(ni), E = new Float32Array(ne);
    let vo = 0, io = 0, eo = 0;
    for (const m of list) { const base = vo / 3; P.set(m.positions, vo); N.set(m.normals, vo); for (let i = 0; i < m.indices.length; i++) I[io++] = m.indices[i] + base; vo += m.positions.length; E.set(m.edges, eo); eo += m.edges.length; }
    const srgbToLin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    materials.push({ name: 'color_' + key, pbrMetallicRoughness: { baseColorFactor: [srgbToLin(col[0]), srgbToLin(col[1]), srgbToLin(col[2]), 1], metallicFactor: 0, roughnessFactor: 0.8 }, doubleSided: true });
    const mat = materials.length - 1;
    const prims = [];
    if (I.length) {
      const pp = conv(P), nn = convN(N);
      const { mn, mx } = minmax(pp);
      const pv = push(pp, 34962); accessors.push({ bufferView: pv, componentType: 5126, count: pp.length / 3, type: 'VEC3', min: mn, max: mx });
      const pa = accessors.length - 1;
      const nvw = push(nn, 34962); accessors.push({ bufferView: nvw, componentType: 5126, count: nn.length / 3, type: 'VEC3' });
      const na = accessors.length - 1;
      const iv = push(I, 34963); accessors.push({ bufferView: iv, componentType: 5125, count: I.length, type: 'SCALAR' });
      prims.push({ attributes: { POSITION: pa, NORMAL: na }, indices: accessors.length - 1, material: mat, mode: 4 });
    }
    if (E.length) {
      const ee = conv(E);
      const { mn, mx } = minmax(ee);
      const ev = push(ee, 34962); accessors.push({ bufferView: ev, componentType: 5126, count: ee.length / 3, type: 'VEC3', min: mn, max: mx });
      materials.push({ name: 'edges', pbrMetallicRoughness: { baseColorFactor: [0.02, 0.02, 0.02, 1], metallicFactor: 0, roughnessFactor: 1 } });
      prims.push({ attributes: { POSITION: accessors.length - 1 }, material: materials.length - 1, mode: 1 });
    }
    if (!prims.length) continue;
    gMeshes.push({ name: 'group_' + key, primitives: prims });
    nodes.push({ mesh: gMeshes.length - 1 });
  }
  const root = { name: 'drawing', children: nodes.map((_, i) => i + 1), translation: [c[0], c[2], -c[1]] };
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
