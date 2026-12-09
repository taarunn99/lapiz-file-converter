// Plot style tables (CTB): parsing, well-known tables and final plot colour.
import { unzlibSync, inflateSync } from 'fflate';
import { ACI, luminance } from '../core/colors.js';

export const CTB_LW_TABLE = [0.0, 0.05, 0.09, 0.10, 0.13, 0.15, 0.18, 0.20, 0.25, 0.30, 0.35, 0.40, 0.45, 0.50, 0.53, 0.60, 0.65, 0.70, 0.80, 0.90, 1.00, 1.06, 1.20, 1.40, 1.58, 2.00, 2.11];

function inflateCTB(bytes) {
  // header is plain text like "PIAFILEVERSION_2.0,CTBVER1,compress\r\npmzlibcodec" followed by
  // adler32 / decompressed size / compressed size and a zlib stream.
  for (let i = 0; i < Math.min(bytes.length - 2, 200); i++) {
    if (bytes[i] === 0x78 && (bytes[i + 1] === 0x9c || bytes[i + 1] === 0xda || bytes[i + 1] === 0x01 || bytes[i + 1] === 0x5e)) {
      try { return unzlibSync(bytes.subarray(i)); } catch (e) { try { return inflateSync(bytes.subarray(i + 2)); } catch (e2) { /* continue */ } }
    }
  }
  throw new Error('Not a valid plot style file');
}

function colorFromPacked(v) {
  if (v == null || !isFinite(v)) return null;
  if (v === -1) return null;
  const u = v >>> 0;
  const hi = (u >>> 24) & 0xff;
  if (hi === 0xc3 && (u & 0xffffff) === 0xffffff) return null; // use object color
  if (hi === 0xc3) { const a = u & 0xff; return ACI[a] ? ACI[a].slice() : null; }
  return [(u >> 16) & 255, (u >> 8) & 255, u & 255];
}

// Parse the decompressed text into a nested object.
function parseBlocks(text) {
  const root = {};
  const stack = [root];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const open = /^([^=]+)\{$/.exec(line);
    if (open) { const o = {}; stack[stack.length - 1][open[1].trim()] = o; stack.push(o); continue; }
    if (line === '}') { if (stack.length > 1) stack.pop(); continue; }
    const kv = /^([^=]+)=(.*)$/.exec(line);
    if (kv) {
      let v = kv[2];
      if (v.startsWith('"')) v = v.slice(1).replace(/"$/, '');
      stack[stack.length - 1][kv[1].trim()] = v;
    }
  }
  return root;
}

export function parseCTB(arrayBuffer) {
  const bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
  const text = new TextDecoder('latin1').decode(inflateCTB(bytes));
  const root = parseBlocks(text);
  const ps = root.plot_style || {};
  const lwTable = [];
  if (root.custom_lineweight_table) for (const [k, v] of Object.entries(root.custom_lineweight_table)) lwTable[+k] = parseFloat(v);
  const isCTB = root.aci_table_available === undefined || /true/i.test(root.aci_table_available);
  const entries = new Map();
  for (const [k, st] of Object.entries(ps)) {
    const idx = parseInt(k, 10);
    if (!isFinite(idx)) continue;
    const color = colorFromPacked(st.color !== undefined ? parseInt(st.color, 10) : -1);
    const policy = parseInt(st.color_policy || '0', 10) || 0;
    const lwi = parseInt(st.lineweight ?? '255', 10);
    let lw = null;
    if (lwi !== 255 && isFinite(lwi)) lw = (lwTable[lwi] ?? CTB_LW_TABLE[lwi]) ?? null;
    const screen = st.screen !== undefined ? parseFloat(st.screen) : 100;
    entries.set(idx + 1, { rgb: color, lw, screen: isFinite(screen) ? screen : 100, gray: !!(policy & 2), name: st.name || '' });
  }
  return {
    kind: isCTB ? 'ctb' : 'stb',
    description: root.description || '',
    map(aci) {
      if (aci == null) return null;
      return entries.get(aci) || null;
    },
  };
}

// Mapper for well-known plot style tables shipped with AutoCAD.
export function standardCtb(name) {
  const nm = String(name || '').toLowerCase().trim();
  if (!nm || nm === 'none' || nm === 'acad.ctb' || nm === 'acad.stb' || nm === 'default.ctb' || nm === 'default.stb') return { kind: 'object', map: () => null };
  if (nm === 'monochrome.ctb' || nm === 'monochrome.stb') return { kind: 'mono', map: () => ({ rgb: [0, 0, 0], lw: null, screen: 100 }) };
  if (nm === 'grayscale.ctb' || nm === 'grayscale.stb') return { kind: 'gray', map: () => ({ rgb: null, lw: null, screen: 100, gray: true }) };
  const m = /^screening\s*(\d+)%\.(ctb|stb)$/.exec(nm);
  if (m) { const s = +m[1]; return { kind: 'screen', map: () => ({ rgb: null, lw: null, screen: s }) }; }
  if (/fill patterns\.ctb/.test(nm)) return { kind: 'object', map: () => null };
  return null; // unknown (custom) table: caller decides
}

const WHITE = [255, 255, 255];

function applyScreen(c, screen) {
  if (screen == null || screen >= 100) return c;
  const s = Math.max(0, screen) / 100;
  return [255 - (255 - c[0]) * s, 255 - (255 - c[1]) * s, 255 - (255 - c[2]) * s].map(Math.round);
}
function gray(c) { const l = Math.round(luminance(c)); return [l, l, l]; }

// Final colour for a primitive colour {rgb:[r,g,b], aci, bg}.
// mode: 'color' | 'mono' | 'gray' | 'auto' (use ctbMap if given, else color)
export function plotColor(color, mode, ctbMap) {
  if (!color) return [0, 0, 0];
  if (color.bg) return WHITE;
  let rgb = color.rgb || [0, 0, 0];
  const isWhiteAci = color.aci === 7;
  if (mode === 'mono') return [0, 0, 0];
  if (mode === 'gray') { const c = isWhiteAci ? [0, 0, 0] : rgb; return gray(c); }
  if (mode === 'auto' && ctbMap) {
    const e = ctbMap.map(color.aci != null ? color.aci : nearestAci(rgb));
    if (e) {
      let c = e.rgb ? e.rgb : (isWhiteAci ? [0, 0, 0] : rgb);
      if (e.gray) c = gray(c);
      return applyScreen(c, e.screen);
    }
  }
  if (isWhiteAci) return [0, 0, 0];
  return rgb.slice();
}

// lineweight override from the plot style (mm) or null to keep the object lineweight
export function plotLineweight(color, mode, ctbMap) {
  if (mode !== 'auto' || !ctbMap || !color) return null;
  const e = ctbMap.map(color.aci != null ? color.aci : nearestAci(color.rgb || [0, 0, 0]));
  return e && e.lw != null ? e.lw : null;
}

const nearCache = new Map();
export function nearestAci(rgb) {
  const k = (rgb[0] << 16) | (rgb[1] << 8) | rgb[2];
  let v = nearCache.get(k);
  if (v !== undefined) return v;
  let best = 7, bd = Infinity;
  for (let i = 1; i < 256; i++) {
    const c = ACI[i]; const d = (c[0] - rgb[0]) ** 2 + (c[1] - rgb[1]) ** 2 + (c[2] - rgb[2]) ** 2;
    if (d < bd) { bd = d; best = i; }
  }
  nearCache.set(k, best);
  return best;
}
