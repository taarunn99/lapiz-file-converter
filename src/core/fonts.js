// Font management: metrics for layout (fontkit), coverage based fallback, raw bytes for PDF embedding.
import fontkit from '@pdf-lib/fontkit';

// keys -> files
export const FONT_FILES = {
  sans: 'Arimo-Regular.ttf',
  sansBold: 'Arimo-Bold.ttf',
  serif: 'Tinos-Regular.ttf',
  mono: 'Cousine-Regular.ttf',
  noto: 'NotoSans-Regular.ttf',
  arabic: 'NotoSansArabic-Regular.ttf',
  cjk: 'NotoSansSC-Regular.ttf',
};
const FALLBACK_ORDER = ['noto', 'arabic', 'cjk'];

export class FontSet {
  constructor(loadBytes) {
    this.loadBytes = loadBytes; // async (fileName) => Uint8Array
    this.fonts = {}; // key -> { bytes, fk, upm, cap, xh, asc, desc }
    this.widthCache = new Map();
  }
  async load(key) {
    if (this.fonts[key]) return this.fonts[key];
    const bytes = await this.loadBytes(FONT_FILES[key]);
    const fk = fontkit.create(bytes);
    const upm = fk.unitsPerEm;
    const capRaw = fk.capHeight || (fk['OS/2'] && fk['OS/2'].capHeight) || upm * 0.716;
    const f = {
      key, bytes, fk, upm,
      cap: capRaw / upm,
      xh: (fk.xHeight || upm * 0.52) / upm,
      asc: fk.ascent / upm,
      desc: Math.abs(fk.descent) / upm,
    };
    this.fonts[key] = f;
    return f;
  }
  async init() { await Promise.all(['sans', 'serif', 'mono'].map(k => this.load(k))); }
  // load fallbacks needed for the given strings
  async ensureFor(strings) {
    const need = new Set();
    for (const s of strings) {
      for (const ch of s) {
        const cp = ch.codePointAt(0);
        if (cp < 0x250 || (cp >= 0x2000 && cp < 0x2400)) continue;
        if (this.fonts.sans.fk.hasGlyphForCodePoint(cp)) continue;
        if (cp >= 0x0600 && cp <= 0x06ff || cp >= 0x0750 && cp <= 0x077f || cp >= 0xfb50 && cp <= 0xfeff) need.add('arabic');
        else if (cp >= 0x2e80 && cp <= 0x9fff || cp >= 0xac00 && cp <= 0xd7af || cp >= 0xff00 && cp <= 0xffef || cp >= 0x3000 && cp <= 0x30ff) need.add('cjk');
        else need.add('noto');
      }
    }
    for (const k of need) { try { await this.load(k); } catch (e) { /* offline: keep going */ } }
  }
  // choose base font key from a text style font file name
  pick(fontName, bold) {
    const f = String(fontName || '').toLowerCase();
    if (/times|tinos|romant|romanc|romand|serif|georgia|garamond|cambria|book/.test(f)) return 'serif';
    if (/cour|cousine|mono|consol|monotxt/.test(f)) return 'mono';
    if (bold && this.fonts.sansBold) return 'sansBold';
    return 'sans';
  }
  has(key, cp) { const f = this.fonts[key]; return !!f && f.fk.hasGlyphForCodePoint(cp); }
  // split a string into runs by font coverage
  runs(str, key) {
    const out = [];
    let cur = '', ck = null;
    for (const ch of str) {
      const cp = ch.codePointAt(0);
      let k = key;
      if (cp > 32 && !this.has(key, cp)) {
        k = FALLBACK_ORDER.find(x => this.has(x, cp)) || key;
      }
      if (ck !== null && k !== ck) { out.push({ s: cur, key: ck }); cur = ''; }
      cur += ch; ck = k;
    }
    if (cur) out.push({ s: cur, key: ck });
    return out;
  }
  // width in em units (font size 1)
  width(str, key) {
    const ck = key + '\u0000' + str;
    let w = this.widthCache.get(ck);
    if (w !== undefined) return w;
    const f = this.fonts[key] || this.fonts.sans;
    try { w = f.fk.layout(str).advanceWidth / f.upm; } catch (e) { w = str.length * 0.55; }
    if (this.widthCache.size > 200000) this.widthCache.clear();
    this.widthCache.set(ck, w);
    return w;
  }
  metrics(key) { return this.fonts[key] || this.fonts.sans; }
}
