// Text helpers: AutoCAD special codes, MTEXT inline format parsing and simple layout.

const SPECIAL = { c: '\u00D8', d: '°', p: '±', '%': '%' };

// %%c %%d %%p %%nnn, %%u/%%o toggles. Returns runs [{text, underline, overline}]
export function decodeTextCodes(s) {
  if (s == null) return [{ text: '' }];
  s = String(s);
  const runs = [];
  let cur = '', u = false, o = false, k = false;
  const flush = () => { if (cur) runs.push({ text: cur, underline: u, overline: o, strike: k }); cur = ''; };
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '%' && s[i + 1] === '%' && i + 2 < s.length) {
      const c = s[i + 2].toLowerCase();
      if (c in SPECIAL) { cur += SPECIAL[c]; i += 2; continue; }
      if (c === 'u') { flush(); u = !u; i += 2; continue; }
      if (c === 'o') { flush(); o = !o; i += 2; continue; }
      if (c === 'k') { flush(); k = !k; i += 2; continue; }
      const m = /^\d{1,3}/.exec(s.slice(i + 2));
      if (m) { cur += String.fromCharCode(parseInt(m[0], 10)); i += 1 + m[0].length; continue; }
    }
    if (s[i] === '\\' && (s[i + 1] === 'U' || s[i + 1] === 'u') && s[i + 2] === '+') {
      const m = /^[0-9a-fA-F]{4}/.exec(s.slice(i + 3));
      if (m) { cur += String.fromCharCode(parseInt(m[0], 16)); i += 6; continue; }
    }
    cur += s[i];
  }
  flush();
  if (!runs.length) runs.push({ text: '' });
  return runs;
}

// ---- MTEXT ----
// Returns paragraphs: [{ align: 'l'|'c'|'r'|'j', items: [ {text, h (relative height factor), wf, oblique, color, font, underline, overline, strike, stack:{a,b,type}} | {br:true} | {tab:true} ] }]
export function parseMText(src) {
  const s = String(src || '');
  const paragraphs = [];
  let para = { align: null, items: [] };
  const stack = [];
  let st = { h: null, hRel: 1, wf: null, oblique: null, color: null, font: null, bold: false, italic: false, underline: false, overline: false, strike: false, track: 1 };
  let buf = '';
  const flush = () => { if (buf) { para.items.push({ text: buf, ...st }); buf = ''; } };
  const newPara = () => { flush(); paragraphs.push(para); para = { align: para.align, items: [] }; };
  let i = 0;
  const readTo = (ch) => { const j = s.indexOf(ch, i); const v = j < 0 ? s.slice(i) : s.slice(i, j); i = j < 0 ? s.length : j + 1; return v; };
  while (i < s.length) {
    const c = s[i];
    if (c === '\\') {
      const n = s[i + 1];
      i += 2;
      switch (n) {
        case 'P': newPara(); break;
        case 'X': newPara(); break;
        case 'N': newPara(); break;
        case '~': buf += ' '; break;
        case '\\': buf += '\\'; break;
        case '{': buf += '{'; break;
        case '}': buf += '}'; break;
        case 'L': flush(); st = { ...st, underline: true }; break;
        case 'l': flush(); st = { ...st, underline: false }; break;
        case 'O': flush(); st = { ...st, overline: true }; break;
        case 'o': flush(); st = { ...st, overline: false }; break;
        case 'K': flush(); st = { ...st, strike: true }; break;
        case 'k': flush(); st = { ...st, strike: false }; break;
        case 'H': {
          flush(); const v = readTo(';');
          const m = /^([-+]?[\d.]+(?:[eE][-+]?\d+)?)(x?)/.exec(v);
          if (m) { const f = parseFloat(m[1]); if (f > 0) { if (m[2]) st = { ...st, hRel: st.hRel * f }; else st = { ...st, h: f, hRel: 1 }; } }
          break;
        }
        case 'W': { flush(); const v = parseFloat(readTo(';')); if (v > 0) st = { ...st, wf: v }; break; }
        case 'Q': { flush(); const v = parseFloat(readTo(';')); if (isFinite(v)) st = { ...st, oblique: v }; break; }
        case 'T': { flush(); const v = parseFloat(readTo(';')); if (v > 0) st = { ...st, track: v }; break; }
        case 'A': { flush(); readTo(';'); break; }
        case 'C': { flush(); const v = parseInt(readTo(';'), 10); if (isFinite(v)) st = { ...st, color: { aci: v } }; break; }
        case 'c': { flush(); const v = parseInt(readTo(';'), 10); if (isFinite(v)) st = { ...st, color: { rgb: v & 0xffffff } }; break; }
        case 'F': case 'f': {
          flush(); const v = readTo(';');
          const parts = v.split('|');
          st = { ...st, font: parts[0], bold: parts.includes('b1'), italic: parts.includes('i1') };
          break;
        }
        case 'S': {
          flush(); const v = readTo(';');
          const m = /^(.*?)([\^/#])(.*)$/s.exec(v);
          if (m) para.items.push({ ...st, stack: { a: unescapeStack(m[1]), b: unescapeStack(m[3]), type: m[2] } });
          else buf += v;
          break;
        }
        case 'p': {
          // paragraph properties e.g. \pxqc; \pi-3,l3,t4;
          const v = readTo(';');
          const q = /q([lcrjd])/.exec(v);
          if (q) para.align = q[1] === 'd' ? 'l' : q[1];
          break;
        }
        case 'U': case 'u': {
          if (s[i] === '+') { const m = /^\+([0-9a-fA-F]{4})/.exec(s.slice(i)); if (m) { buf += String.fromCharCode(parseInt(m[1], 16)); i += 5; break; } }
          buf += '\\' + n; break;
        }
        case 'M': {
          if (s[i] === '+') { const m = /^\+(\d)([0-9a-fA-F]{4})/.exec(s.slice(i)); if (m) { buf += decodeMbcs(m[2]); i += 6; break; } }
          buf += '\\' + n; break;
        }
        default:
          if (n === undefined) break;
          buf += n;
      }
      continue;
    }
    if (c === '{') { flush(); stack.push(st); i++; continue; }
    if (c === '}') { flush(); if (stack.length) st = stack.pop(); i++; continue; }
    if (c === '^' && i + 1 < s.length) {
      const n = s[i + 1];
      if (n === 'J') { newPara(); i += 2; continue; }
      if (n === 'I') { flush(); para.items.push({ tab: true, ...st }); i += 2; continue; }
      if (n === ' ') { buf += '^'; i += 2; continue; }
      if (n === 'M') { i += 2; continue; }
    }
    if (c === '\t') { flush(); para.items.push({ tab: true, ...st }); i++; continue; }
    if (c === '\n') { newPara(); i++; continue; }
    if (c === '\r') { i++; continue; }
    if (c === '%' && s[i + 1] === '%' && i + 2 < s.length) {
      const k = s[i + 2].toLowerCase();
      if (k in SPECIAL) { buf += SPECIAL[k]; i += 3; continue; }
      const m = /^\d{1,3}/.exec(s.slice(i + 2));
      if (m) { buf += String.fromCharCode(parseInt(m[0], 10)); i += 2 + m[0].length; continue; }
    }
    buf += c; i++;
  }
  flush();
  paragraphs.push(para);
  return paragraphs;
}

function unescapeStack(t) { return t.replace(/\\(.)/g, '$1').replace(/%%c/gi, '\u00D8').replace(/%%d/gi, '°').replace(/%%p/gi, '±'); }
function decodeMbcs(hex) {
  try { const b = new Uint8Array([parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2), 16)]); return new TextDecoder('gbk').decode(b); } catch (e) { return '?'; }
}

// Plain text of an MTEXT string (for search / previews)
export function mtextPlain(src) {
  return parseMText(src).map(p => p.items.map(it => it.stack ? it.stack.a + '/' + it.stack.b : it.tab ? '\t' : (it.text || '')).join('')).join('\n');
}
