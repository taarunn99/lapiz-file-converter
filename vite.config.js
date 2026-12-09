import { defineConfig } from 'vite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// Copy runtime assets (libredwg wasm + fonts) from node_modules into public/ so they are
// served as static files. Runs for dev and build, so the deployment only needs source files.
const root = path.dirname(new URL(import.meta.url).pathname);
const nm = (p) => path.join(root, 'node_modules', p);
const WASM_SRC = '@mlightcad/libredwg-web/wasm/libredwg-web.wasm';
const assets = [
  ['@expo-google-fonts/arimo/400Regular/Arimo_400Regular.ttf', 'fonts/Arimo-Regular.ttf'],
  ['@expo-google-fonts/arimo/700Bold/Arimo_700Bold.ttf', 'fonts/Arimo-Bold.ttf'],
  ['@expo-google-fonts/tinos/400Regular/Tinos_400Regular.ttf', 'fonts/Tinos-Regular.ttf'],
  ['@expo-google-fonts/cousine/400Regular/Cousine_400Regular.ttf', 'fonts/Cousine-Regular.ttf'],
  ['@expo-google-fonts/noto-sans/400Regular/NotoSans_400Regular.ttf', 'fonts/NotoSans-Regular.ttf'],
  ['@expo-google-fonts/noto-sans-arabic/400Regular/NotoSansArabic_400Regular.ttf', 'fonts/NotoSansArabic-Regular.ttf'],
  ['@expo-google-fonts/noto-sans-sc/400Regular/NotoSansSC_400Regular.ttf', 'fonts/NotoSansSC-Regular.ttf'],
];
const shortHash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 12);
// Version of each font file, added to its URL (?v=) so a changed font is never served from an old cache.
const fontVersions = {};
for (const [src, dst] of assets) {
  const from = nm(src), to = path.join(root, 'public', dst);
  try {
    if (!fs.existsSync(from)) { console.warn('[assets] missing', src); continue; }
    fs.mkdirSync(path.dirname(to), { recursive: true });
    const a = fs.statSync(from), b = fs.existsSync(to) ? fs.statSync(to) : null;
    if (!b || b.size !== a.size) fs.copyFileSync(from, to);
    fontVersions[path.basename(dst)] = shortHash(fs.readFileSync(to));
  } catch (e) { console.warn('[assets] copy failed', src, e.message); }
}

// ---- LibreDWG WebAssembly ----
// The published binary asks for 1 GiB of memory before any file is opened (16384 pages). iPad and
// iPhone Safari may refuse that, so the copy we serve starts at 64 MiB and grows when a drawing needs
// more (the binary is built with memory growth; the maximum is kept). The copy gets a content-hashed
// name, so a browser can never pair a cached old binary with new JavaScript glue.
const WASM_INITIAL_PAGES = 1024; // 64 KiB pages: 64 MiB

function readLeb(buf, pos) {
  let v = 0n, shift = 0n, b;
  const start = pos;
  do {
    if (pos >= buf.length) throw new Error('truncated LEB128');
    b = buf[pos++];
    v |= BigInt(b & 0x7f) << shift; shift += 7n;
  } while (b & 0x80);
  return { v, start, end: pos };
}
// LEB128 of v in exactly len bytes (padded form, valid in WebAssembly up to 5 bytes for u32, 10 for u64).
function writeLeb(v, len) {
  v = BigInt(v);
  const out = [];
  do { out.push(Number(v & 0x7fn)); v >>= 7n; } while (v > 0n);
  while (out.length < len) out.push(0);
  if (out.length > len) return null;
  for (let i = 0; i < out.length - 1; i++) out[i] |= 0x80;
  return out;
}
// Limits (memory type) at pos: returns the byte range of the minimum, the minimum, the maximum and the next position.
function readLimits(buf, pos) {
  const flags = buf[pos++];
  if (flags > 7) throw new Error('unknown limits flags ' + flags);
  const min = readLeb(buf, pos); pos = min.end;
  let max = null;
  if (flags & 1) { max = readLeb(buf, pos); pos = max.end; }
  return { min, max, is64: !!(flags & 4), next: pos };
}
function readName(buf, pos) { const n = readLeb(buf, pos); return n.end + Number(n.v); }
// Byte ranges of the minimum page count of every memory, defined (memory section) or imported.
function findMemoryLimits(bytes) {
  const found = [];
  let pos = 8;
  while (pos < bytes.length) {
    const id = bytes[pos];
    const size = readLeb(bytes, pos + 1);
    const start = size.end, end = start + Number(size.v);
    if (end > bytes.length) throw new Error('section runs past the end of the file');
    if (id === 5) { // memory section: vec(limits)
      const n = readLeb(bytes, start); let p = n.end;
      for (let i = 0; i < Number(n.v); i++) { const l = readLimits(bytes, p); found.push(l); p = l.next; }
    } else if (id === 2) { // import section: vec(import)
      const n = readLeb(bytes, start); let p = n.end;
      for (let i = 0; i < Number(n.v); i++) {
        p = readName(bytes, p); p = readName(bytes, p);
        const kind = bytes[p++];
        if (kind === 0) p = readLeb(bytes, p).end; // function: type index
        else if (kind === 1) { p += 1; p = readLimits(bytes, p).next; } // table: ref type + limits
        else if (kind === 2) { const l = readLimits(bytes, p); found.push(l); p = l.next; }
        else if (kind === 3) p += 2; // global: value type + mutability
        else if (kind === 4) { p += 1; p = readLeb(bytes, p).end; } // tag
        else throw new Error('unknown import kind ' + kind);
      }
    }
    pos = end;
  }
  return found;
}
export function patchWasmInitialMemory(input, pages) {
  const bytes = new Uint8Array(input);
  if (bytes.length < 8 || bytes[0] !== 0 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) throw new Error('not a WebAssembly file');
  const mems = findMemoryLimits(bytes);
  if (!mems.length) return { bytes, from: null };
  // patch from the end so earlier byte offsets stay valid
  let out = bytes;
  const from = [];
  for (const m of mems.slice().reverse()) {
    from.unshift(Number(m.min.v));
    if (m.min.v <= BigInt(pages)) continue;
    // same byte length (padded LEB128), so no section size or later offset changes
    const enc = writeLeb(pages, m.min.end - m.min.start);
    if (!enc) throw new Error('new page count does not fit');
    out = Uint8Array.from(out); out.set(enc, m.min.start);
  }
  const check = findMemoryLimits(out);
  if (check.some(m => m.min.v > BigInt(pages) || (m.max && m.max.v < m.min.v))) throw new Error('memory patch did not apply');
  if (typeof WebAssembly !== 'undefined' && WebAssembly.validate && !WebAssembly.validate(out)) throw new Error('patched binary does not validate');
  return { bytes: out, from };
}

let wasmFile = 'wasm/libredwg-web.wasm';
try {
  const src = fs.readFileSync(nm(WASM_SRC));
  let patched = src;
  try {
    const r = patchWasmInitialMemory(src, WASM_INITIAL_PAGES);
    patched = r.bytes;
    if (r.from) console.log(`[assets] libredwg-web.wasm initial memory: ${r.from.map(p => p / 16 + ' MiB').join(', ')} -> ${WASM_INITIAL_PAGES / 16} MiB`);
  } catch (e) { console.warn('[assets] wasm memory patch skipped:', e.message); }
  wasmFile = `wasm/libredwg-web.${shortHash(patched)}.wasm`;
  const dir = path.join(root, 'public', 'wasm');
  fs.mkdirSync(dir, { recursive: true });
  // remove copies from earlier builds (old names), so only the current binary is deployed
  for (const f of fs.readdirSync(dir)) if (/^libredwg-web.*\.wasm$/.test(f) && f !== path.basename(wasmFile)) fs.rmSync(path.join(dir, f));
  const to = path.join(root, 'public', wasmFile);
  if (!fs.existsSync(to) || fs.statSync(to).size !== patched.length) fs.writeFileSync(to, patched);
} catch (e) { console.warn('[assets] wasm copy failed', e.message); }

// The Emscripten glue names its default binary with new URL('libredwg-web.wasm', import.meta.url), which
// makes Vite emit an unused 7.9 MB hashed copy into dist/assets. The app always passes the file's URL
// (locateFile in src/core/wasmlib.js), so drop that reference.
const dropUnusedWasmCopy = {
  name: 'lapiz-drop-unused-wasm-copy',
  enforce: 'pre',
  transform(code, id) {
    if (!/libredwg-web[\\/]wasm[\\/]libredwg-web\.js$/.test(id.split('?')[0])) return null;
    const out = code.replace(/new URL\(\s*["']libredwg-web\.wasm["']\s*,\s*import\.meta\.url\s*\)\.href/g, '"libredwg-web.wasm"');
    return out === code ? null : { code: out, map: null };
  },
};

export default defineConfig({
  base: '/',
  plugins: [dropUnusedWasmCopy],
  define: {
    __LIBREDWG_WASM__: JSON.stringify(wasmFile),
    __LAPIZ_FONT_VERSIONS__: JSON.stringify(fontVersions),
  },
  optimizeDeps: { exclude: ['@mlightcad/libredwg-web'] },
  build: {
    target: 'es2020',
    chunkSizeWarningLimit: 6000,
    assetsInlineLimit: 0,
  },
  worker: { format: 'es', plugins: () => [dropUnusedWasmCopy] },
});
