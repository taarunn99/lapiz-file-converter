// U3D (ECMA-363) writer for static triangle meshes.
// The bit stream + arithmetic coder is a direct port of the U3D reference implementation
// (CIFXBitStreamX / IFXHistogramDynamic), so compressed fields are encoded exactly the same way.

const AC_STATIC_FULL = 0x400;
const AC_MAX_RANGE = AC_STATIC_FULL + 0x3fff;
const AC_CONTEXT8 = 0;
const HALF = 0x8000, QUARTER = 0x4000;
const SWAP8 = [0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15];
const swapBits8 = (v) => (SWAP8[v & 0xf] << 4) | SWAP8[v >> 4];
const ELEPHANT = 0x1fff;

class Histogram {
  constructor() { this.counts = new Uint32Array(100); this.counts[0] = 1; this.total = 1; }
  freq(s) { return s < this.counts.length ? this.counts[s] : 0; }
  cum(s) { let c = 0; const n = Math.min(s, this.counts.length); for (let i = 0; i < n; i++) c += this.counts[i]; return c; }
  add(s) {
    if (s > 0xffff) return;
    if (this.total >= ELEPHANT) {
      let t = 0;
      for (let i = 0; i < this.counts.length; i++) { this.counts[i] >>= 1; t += this.counts[i]; }
      this.counts[0] += 1; t += 1; this.total = t;
    }
    if (s >= this.counts.length) { const n = new Uint32Array(s + 100); n.set(this.counts); this.counts = n; }
    this.counts[s] += 1; this.total += 1;
  }
}

export class BitStream {
  constructor() {
    this.buf = new Uint8Array(1024); this.bit = 0;
    this.low = 0; this.high = 0xffff; this.underflow = 0;
    this.compressed = false; this.ctx = new Map();
  }
  ensure(nbits) {
    const need = ((this.bit + nbits) >> 3) + 8;
    if (need > this.buf.length) { const n = new Uint8Array(Math.max(need, this.buf.length * 2)); n.set(this.buf); this.buf = n; }
  }
  writeBit(b) {
    this.ensure(1);
    if (b & 1) this.buf[this.bit >> 3] |= 1 << (this.bit & 7); else this.buf[this.bit >> 3] &= ~(1 << (this.bit & 7));
    this.bit++;
  }
  // --- arithmetic coder (port of WriteSymbolContextStatic / Dynamic) ---
  _encode(cum, freq, total) {
    const range = this.high + 1 - this.low;
    this.high = this.low - 1 + Math.floor(range * (cum + freq) / total);
    this.low = this.low + Math.floor(range * cum / total);
    let bit = this.low >>> 15;
    while ((this.high & HALF) === (this.low & HALF)) {
      this.high &= ~HALF; this.high += this.high + 1;
      this.writeBit(bit);
      while (this.underflow > 0) { this.underflow--; this.writeBit((~bit) & 1); }
      this.low &= ~HALF; this.low += this.low;
      bit = this.low >>> 15;
    }
    while ((this.high & QUARTER) === 0 && (this.low & QUARTER) === QUARTER) {
      this.high &= ~HALF; this.high <<= 1; this.low <<= 1;
      this.high |= HALF; this.high |= 1;
      this.low &= ~HALF;
      this.underflow++;
    }
  }
  _symbolStatic(context, value) {
    const n = context - AC_STATIC_FULL;
    let cum;
    if (value > n || value === 0) { value = 0; cum = 0; } else cum = value - 1;
    this._encode(cum, 1, n);
    return value === 0;
  }
  _symbolDynamic(context, value) {
    let h = this.ctx.get(context);
    if (!h) { h = new Histogram(); this.ctx.set(context, h); }
    const total = h.total;
    let cum = h.cum(value), freq = h.freq(value);
    if (freq === 0) { value = 0; cum = h.cum(0); freq = h.freq(0); }
    this._encode(cum, freq, total);
    h.add(value);
    return value === 0;
  }
  _symbol(context, value) {
    if (context === AC_CONTEXT8) return this._symbolContext8(value);
    if (context > AC_STATIC_FULL) return this._symbolStatic(context, value);
    return this._symbolDynamic(context, value);
  }
  _symbolContext8(value) {
    if (this.high === 0xffff && this.low === 0 && this.underflow === 0) {
      const bits = swapBits8(value & 0xff);
      for (let i = 0; i < 8; i++) this.writeBit((bits >> i) & 1);
      return false;
    }
    return this._symbolStatic(AC_STATIC_FULL + 256, value + 1);
  }
  // --- public writers ---
  u8(v) { this._symbol(AC_CONTEXT8, swapBits8(v & 0xff)); }
  u16(v) { this.u8(v & 0xff); this.u8((v >>> 8) & 0xff); }
  u32(v) { v >>>= 0; this.u16(v & 0xffff); this.u16((v >>> 16) & 0xffff); }
  u64(v) { const lo = v % 4294967296, hi = Math.floor(v / 4294967296); this.u32(lo); this.u32(hi); }
  f32(v) { const b = new DataView(new ArrayBuffer(4)); b.setFloat32(0, v, true); this.u32(b.getUint32(0, true)); }
  f64(v) { const b = new DataView(new ArrayBuffer(8)); b.setFloat64(0, v, true); this.u32(b.getUint32(0, true)); this.u32(b.getUint32(4, true)); }
  str(s) { const b = new TextEncoder().encode(s); this.u16(b.length); for (const x of b) this.u8(x); }
  cu32(context, value) {
    this.compressed = true;
    if (context && context < AC_MAX_RANGE) {
      const esc = this._symbol(context, value + 1);
      if (esc) {
        this.u32(value);
        if (!(context === AC_CONTEXT8 || context > AC_STATIC_FULL)) {
          let h = this.ctx.get(context); if (!h) { h = new Histogram(); this.ctx.set(context, h); }
          h.add(value + 1);
        }
      }
    } else this.u32(value);
  }
  // GetDataBlockX
  data() {
    if (this.compressed) { this.u32(0); this.compressed = false; }
    const bytes = (this.bit + 7) >> 3;
    return this.buf.slice(0, bytes);
  }
}

function block(type, data, meta = new Uint8Array(0)) {
  const pad = (n) => (4 - (n % 4)) % 4;
  const out = new Uint8Array(12 + data.length + pad(data.length) + meta.length + pad(meta.length));
  const dv = new DataView(out.buffer);
  dv.setUint32(0, type >>> 0, true); dv.setUint32(4, data.length, true); dv.setUint32(8, meta.length, true);
  out.set(data, 12);
  out.set(meta, 12 + data.length + pad(data.length));
  return out;
}
const concat = (arrs) => { const n = arrs.reduce((s, a) => s + a.length, 0); const o = new Uint8Array(n); let p = 0; for (const a of arrs) { o.set(a, p); p += a.length; } return o; };

const BT = {
  FILE_HEADER: 0x00443355, MOD_CHAIN: 0xffffff14, NODE_GROUP: 0xffffff21, NODE_MODEL: 0xffffff22,
  CLOD_DECL: 0xffffff31, CLOD_BASE: 0xffffff3b, SHADING_MOD: 0xffffff45, SHADER: 0xffffff53, MATERIAL: 0xffffff54,
};

function modifierChain(name, chainType, blocks) {
  const bs = new BitStream();
  bs.str(name); bs.u32(chainType); bs.u32(0);
  const len = new TextEncoder().encode(name).length;
  let padding = (4 - ((2 + len) & 3)) & 3;
  while (padding-- > 0) bs.u8(0);
  bs.u32(blocks.length);
  const head = bs.data();
  return block(BT.MOD_CHAIN, concat([head, ...blocks]));
}

const IDENT16 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

// meshes: [{ name, positions: Float32Array (xyz), normals: Float32Array (xyz, per vertex), indices: Uint32Array, color:[r,g,b] 0..255 }]
export function buildU3D(meshes) {
  const header = (() => {
    const bs = new BitStream();
    bs.u32(0x00000000); // version (first edition)
    bs.u32(0x00000000); // profile
    bs.u32(0);          // declaration size (patched)
    bs.u64(0);          // file size (patched)
    bs.u32(106);        // character encoding: UTF-8 (MIB 106)
    return block(BT.FILE_HEADER, bs.data());
  })();
  const decl = [], cont = [];
  // group node "root"? keep models at world root (parent "")
  meshes.forEach((m, i) => {
    const nm = 'Model' + i, res = 'Mesh' + i, sh = 'Shader' + i, mat = 'Material' + i;
    const nv = m.positions.length / 3, nf = m.indices.length / 3;
    if (!nv || !nf) return;
    // --- node modifier chain: model node + shading modifier
    const node = (() => {
      const bs = new BitStream();
      bs.str(nm); bs.u32(1); bs.str(''); for (const v of IDENT16) bs.f32(v);
      bs.str(res); bs.u32(3); // visibility: front and back
      return block(BT.NODE_MODEL, bs.data());
    })();
    const shading = (() => {
      const bs = new BitStream();
      bs.str(nm); bs.u32(1); bs.u32(1 /* mesh */); bs.u32(1); bs.u32(1); bs.str(sh);
      return block(BT.SHADING_MOD, bs.data());
    })();
    decl.push(modifierChain(nm, 0, [node, shading]));
    // --- model resource chain: CLOD mesh declaration
    let r2 = 0, cx = 0, cy = 0, cz = 0;
    for (let k = 0; k < nv; k++) { cx += m.positions[3 * k]; cy += m.positions[3 * k + 1]; cz += m.positions[3 * k + 2]; }
    cx /= nv; cy /= nv; cz /= nv;
    for (let k = 0; k < nv; k++) { const dx = m.positions[3 * k] - cx, dy = m.positions[3 * k + 1] - cy, dz = m.positions[3 * k + 2] - cz; r2 = Math.max(r2, dx * dx + dy * dy + dz * dz); }
    const radius = Math.sqrt(r2) || 1;
    const quality = 1000;
    const qPos = Math.pow(1.0076537604105041, quality + 545) / radius;
    const qNrm = Math.pow(1.0048638204237854, quality + 857);
    const qCol = Math.pow(1.0022294514890519, quality + 1741);
    const declBlock = (() => {
      const bs = new BitStream();
      bs.str(res); bs.u32(0);         // name, chain index
      bs.u32(0);                      // mesh attributes (normals included)
      bs.u32(nf); bs.u32(nv); bs.u32(nv); bs.u32(0); bs.u32(0); bs.u32(0);
      bs.u32(1);                      // shading count
      bs.u32(0); bs.u32(0); bs.u32(0); // shading: attributes, texture layers, original shading id
      bs.u32(nv); bs.u32(nv);         // min resolution, final max resolution
      bs.u32(quality); bs.u32(quality); bs.u32(quality);
      bs.f32(1 / qPos); bs.f32(1 / qNrm); bs.f32(1 / qNrm); bs.f32(1 / qCol); bs.f32(1 / qCol);
      bs.f32(0.9); bs.f32(0.5); bs.f32(0.985); // normal crease, update, tolerance
      bs.u32(0);                      // bone count
      return block(BT.CLOD_DECL, bs.data());
    })();
    decl.push(modifierChain(res, 1, [declBlock]));
    // --- base mesh continuation
    const base = (() => {
      const bs = new BitStream();
      bs.str(res); bs.u32(0);
      bs.u32(nf); bs.u32(nv); bs.u32(nv); bs.u32(0); bs.u32(0); bs.u32(0);
      for (let k = 0; k < nv * 3; k++) bs.f32(m.positions[k]);
      for (let k = 0; k < nv * 3; k++) bs.f32(m.normals[k]);
      const ctxP = AC_STATIC_FULL + nv;
      for (let f = 0; f < nf; f++) {
        bs.cu32(1, 0); // shading id (uACContextBaseShadingID)
        for (let c = 0; c < 3; c++) {
          const vi = m.indices[3 * f + c];
          bs.cu32(ctxP, vi); // position index
          bs.cu32(ctxP, vi); // normal index
        }
      }
      bs.u32(0);
      return block(BT.CLOD_BASE, bs.data());
    })();
    cont.push(base);
    // --- shader + material
    const col = (m.color || [200, 200, 200]).map(v => v / 255);
    const shader = (() => {
      const bs = new BitStream();
      bs.str(sh); bs.u32(1); bs.f32(0); bs.u32(0x617); bs.u32(0x606); bs.u32(1); bs.u32(0); bs.u32(0); bs.str(mat);
      return block(BT.SHADER, bs.data());
    })();
    const material = (() => {
      const bs = new BitStream();
      bs.str(mat); bs.u32(0x3f);
      bs.f32(col[0] * 0.25); bs.f32(col[1] * 0.25); bs.f32(col[2] * 0.25); // ambient
      bs.f32(col[0]); bs.f32(col[1]); bs.f32(col[2]);                      // diffuse
      bs.f32(0.2); bs.f32(0.2); bs.f32(0.2);                                 // specular
      bs.f32(0); bs.f32(0); bs.f32(0);                                       // emissive
      bs.f32(0.1); bs.f32(1);                                                // reflectivity, opacity
      return block(BT.MATERIAL, bs.data());
    })();
    decl.push(shader, material);
  });
  const declSize = header.length + decl.reduce((s, b) => s + b.length, 0);
  const file = concat([header, ...decl, ...cont]);
  const dv = new DataView(file.buffer);
  // header data starts at byte 12: version(4) profile(4) declSize(4) fileSize(8)
  dv.setUint32(12 + 8, declSize, true);
  dv.setUint32(12 + 12, file.length, true); dv.setUint32(12 + 16, 0, true);
  return file;
}

// ---------- minimal reader for tests: block list + base mesh decoding ----------
export function readBlocks(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = [];
  let p = 0;
  while (p + 12 <= bytes.length) {
    const type = dv.getUint32(p, true), size = dv.getUint32(p + 4, true), meta = dv.getUint32(p + 8, true);
    const data = bytes.subarray(p + 12, p + 12 + size);
    out.push({ type, size, meta, offset: p, data });
    p += 12 + size + ((4 - size % 4) % 4) + meta + ((4 - meta % 4) % 4);
    if (type === BT.MOD_CHAIN) {
      // nested blocks: parse header to find their start
      const r = new BitReader(data);
      const nlen = r.u16(); r.skipBytes(nlen); r.u32(); const attr = r.u32();
      if (attr & 1) r.skipBytes(16); if (attr & 2) r.skipBytes(24);
      const padding = (4 - ((2 + nlen) & 3)) & 3; r.skipBytes(padding);
      const cnt = r.u32();
      out[out.length - 1].children = readBlocks(data.subarray(r.pos >> 3)).slice(0, cnt);
    }
  }
  return out;
}

export class BitReader {
  constructor(bytes) { this.b = bytes; this.pos = 0; this.low = 0; this.high = 0xffff; this.underflow = 0; this.ctx = new Map(); }
  bitAt(i) { return (this.b[i >> 3] >> (i & 7)) & 1; }
  readBit() { const v = this.bitAt(this.pos); this.pos++; return v; }
  skipBytes(n) { for (let i = 0; i < n; i++) this.u8(); }
  // Generic WNC decoding of one symbol; mirrors the encoder.
  _decode(total, findSym) {
    // read code: 1 bit + underflow skip + 15 bits, from current position without consuming (reference semantics)
    const start = this.pos;
    let code = this.bitAt(start);
    let q = start + 1 + this.underflow;
    for (let i = 0; i < 15; i++) code = (code << 1) | this.bitAt(q + i);
    const range = this.high + 1 - this.low;
    const cumTarget = Math.floor((total * (1 + code - this.low) - 1) / range);
    const { sym, cum, freq } = findSym(cumTarget);
    const high = this.low - 1 + Math.floor(range * (cum + freq) / total);
    const low = this.low + Math.floor(range * cum / total);
    // replay the encoder's renormalisation to know how many bits were emitted
    let L = low, Hh = high, bits = 0;
    while ((Hh & HALF) === (L & HALF)) { Hh = ((Hh & ~HALF) << 1) | 1; L = (L & ~HALF) << 1; bits++; }
    if (bits > 0) { bits += this.underflow; this.underflow = 0; }
    while ((Hh & QUARTER) === 0 && (L & QUARTER) === QUARTER) { Hh = ((Hh & ~HALF) << 1) | HALF | 1; L = (L << 1) & 0x7fff; this.underflow++; }
    this.low = L & 0xffff; this.high = Hh & 0xffff;
    this.pos += bits;
    return sym;
  }
  _static(n) { return this._decode(n, (c) => ({ sym: c + 1, cum: c, freq: 1 })); }
  _dynamic(context) {
    let h = this.ctx.get(context); if (!h) { h = new Histogram(); this.ctx.set(context, h); }
    const sym = this._decode(h.total, (c) => { let acc = 0; for (let s = 0; s < h.counts.length; s++) { if (c < acc + h.counts[s]) return { sym: s, cum: acc, freq: h.counts[s] }; acc += h.counts[s]; } return { sym: 0, cum: 0, freq: h.counts[0] }; });
    h.add(sym);
    return sym;
  }
  u8() {
    if (this.high === 0xffff && this.low === 0 && this.underflow === 0) {
      let v = 0; for (let i = 0; i < 8; i++) v |= this.readBit() << i; return v;
    }
    const s = this._static(256) - 1; return swapBits8(s);
  }
  u16() { return this.u8() | (this.u8() << 8); }
  u32() { return (this.u16() | (this.u16() << 16)) >>> 0; }
  f32() { const v = this.u32(); const d = new DataView(new ArrayBuffer(4)); d.setUint32(0, v, true); return d.getFloat32(0, true); }
  str() { const n = this.u16(); const a = []; for (let i = 0; i < n; i++) a.push(this.u8()); return new TextDecoder().decode(new Uint8Array(a)); }
  cu32(context) {
    if (context && context < AC_MAX_RANGE) {
      const v = context > AC_STATIC_FULL ? this._static(context - AC_STATIC_FULL) : this._dynamic(context);
      if (v !== 0) return v - 1;
      const r = this.u32();
      if (!(context > AC_STATIC_FULL)) { this.ctx.get(context).add(r + 1); }
      return r;
    }
    return this.u32();
  }
}

export function decodeBaseMesh(data) {
  const r = new BitReader(data);
  const name = r.str(); const chain = r.u32();
  const nf = r.u32(), nv = r.u32(), nn = r.u32(); r.u32(); r.u32(); r.u32();
  const pos = new Float32Array(nv * 3), nrm = new Float32Array(nn * 3);
  for (let i = 0; i < nv * 3; i++) pos[i] = r.f32();
  for (let i = 0; i < nn * 3; i++) nrm[i] = r.f32();
  const idx = new Uint32Array(nf * 3), nidx = new Uint32Array(nf * 3), shade = [];
  for (let f = 0; f < nf; f++) {
    shade.push(r.cu32(1));
    for (let c = 0; c < 3; c++) { idx[3 * f + c] = r.cu32(AC_STATIC_FULL + nv); nidx[3 * f + c] = r.cu32(AC_STATIC_FULL + nn); }
  }
  return { name, chain, nf, nv, pos, nrm, idx, nidx, shade };
}
