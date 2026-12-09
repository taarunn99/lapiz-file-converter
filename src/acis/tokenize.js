// Tokenizers for ACIS text (SAT) and binary (SAB) streams.
// Output: { version, header, records: [{ type, tokens: [...] }] }
// Token kinds: ptr, int, dbl, str, id (identifier / enum / bool word), bool, pos, vec, '{', '}'

export function tokenizeAcis(input) {
  if (typeof input === 'string') return tokenizeSat(input);
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const sig = String.fromCharCode(...bytes.subarray(0, 15));
  if (sig === 'ACIS BinaryFile' || sig === 'ASM BinaryFile4' || sig.startsWith('ASM BinaryFile')) return tokenizeSab(bytes);
  // text stored as bytes
  return tokenizeSat(new TextDecoder('latin1').decode(bytes));
}

function tokenizeSab(b) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let i = 15;
  const rdI = () => { const v = dv.getInt32(i, true); i += 4; return v; };
  const rdD = () => { const v = dv.getFloat64(i, true); i += 8; return v; };
  const rdS = (n) => { let s = ''; for (let k = 0; k < n; k++) s += String.fromCharCode(b[i + k]); i += n; return s; };
  const version = rdI(); rdI(); rdI(); const flags = rdI();
  const records = [];
  let cur = [];
  let typeParts = [];
  let headerTokens = null;
  while (i < b.length) {
    const t = b[i++];
    switch (t) {
      case 0x04: cur.push({ k: 'int', v: rdI() }); break;
      case 0x06: cur.push({ k: 'dbl', v: rdD() }); break;
      case 0x07: { const n = b[i++]; cur.push({ k: 'str', v: rdS(n) }); break; }
      case 0x08: { const n = dv.getUint16(i, true); i += 2; cur.push({ k: 'str', v: rdS(n) }); break; }
      case 0x09: { const n = rdI(); cur.push({ k: 'str', v: rdS(n) }); break; }
      case 0x0A: cur.push({ k: 'bool', v: true }); break;
      case 0x0B: cur.push({ k: 'bool', v: false }); break;
      case 0x0C: cur.push({ k: 'ptr', v: rdI() }); break;
      case 0x0D: { const n = b[i++]; typeParts.push(rdS(n)); cur.push({ k: 'type', v: typeParts.join('-') }); typeParts = []; break; }
      case 0x0E: { const n = b[i++]; typeParts.push(rdS(n)); break; }
      case 0x0F: cur.push({ k: '{' }); break;
      case 0x10: cur.push({ k: '}' }); break;
      case 0x11: {
        finish(cur);
        cur = [];
        break;
      }
      case 0x12: { const n = rdI(); cur.push({ k: 'str', v: rdS(n) }); break; }
      case 0x13: cur.push({ k: 'pos', v: [rdD(), rdD(), rdD()] }); break;
      case 0x14: cur.push({ k: 'vec', v: [rdD(), rdD(), rdD()] }); break;
      case 0x15: cur.push({ k: 'enum', v: rdI() }); break;
      case 0x16: { // 64 bit int
        const lo = dv.getUint32(i, true), hi = dv.getInt32(i + 4, true); i += 8;
        cur.push({ k: 'int', v: hi * 4294967296 + lo }); break;
      }
      case 0x17: cur.push({ k: 'dbl', v: rdD() }); break;
      case 0x01: cur.push({ k: 'int', v: b[i++] }); break;
      case 0x02: cur.push({ k: 'int', v: b[i++] }); break;
      case 0x03: cur.push({ k: 'int', v: dv.getInt16(i, true) }); i += 2; break;
      case 0x05: cur.push({ k: 'dbl', v: dv.getFloat32(i, true) }); i += 4; break;
      default:
        throw new Error('SAB: unknown tag 0x' + t.toString(16) + ' at ' + (i - 1));
    }
  }
  if (cur.length) finish(cur);
  function finish(toks) {
    if (!headerTokens) { headerTokens = toks; // header has no record type in first record
      // In SAB the header record ends before the first entity; but some files include the
      // first entity in the same "record" (no record end after header). Handle that.
      const ti = toks.findIndex(t => t.k === 'type');
      if (ti >= 0) { headerTokens = toks.slice(0, ti); pushRecord(toks.slice(ti)); }
      return;
    }
    pushRecord(toks);
  }
  function pushRecord(toks) {
    if (!toks.length) return;
    const first = toks[0];
    if (first.k !== 'type') { records.push({ type: '?', tokens: toks }); return; }
    // a "subtype" record type may appear later inside the record too (e.g. ref types). Keep them as tokens.
    records.push({ type: first.v, tokens: toks.slice(1) });
  }
  // strip trailing end marker
  while (records.length && /^End-of-/.test(records[records.length - 1].type)) records.pop();
  return { version, binary: true, header: headerTokens, records, flags };
}

function tokenizeSat(text) {
  // AutoCAD "encrypted" SAT (R13/R14 3DSOLID data: every character c above space stored as 159 - c), in case it
  // reaches us undecoded: the plain text always starts with the version number
  if (!/^\s*\d/.test(text)) {
    const dec = (src) => { let o = ''; for (let i = 0; i < src.length; i++) { const c = src.charCodeAt(i); o += c <= 32 || c > 158 ? src[i] : String.fromCharCode(159 - c); } return o; };
    if (/^\s*\d+\s+\d+/.test(dec(text.slice(0, 40)))) text = dec(text);
  }
  // header: version line, then (ACIS 2.0 and later) a product line and a units / tolerances line.
  // ACIS 1.x (R13/R14, version 106) has no product and units lines: the records start on line 2.
  let pos = 0;
  const nextLine = () => { const e = text.indexOf('\n', pos); const line = text.slice(pos, e < 0 ? text.length : e); pos = e < 0 ? text.length : e + 1; return line; };
  const l1 = nextLine().trim().split(/\s+/);
  const version = parseInt(l1[0], 10);
  for (let k = 0; k < 2; k++) {
    const p0 = pos, line = nextLine();
    // an entity record (pointers, '#' terminator) is not a header line
    if (version < 400 && (/\$-?\d/.test(line) || /#\s*$/.test(line))) { pos = p0; break; }
  }
  // Tokenize remainder
  const s = text.slice(pos);
  const records = [];
  let toks = [];
  let n = s.length, i = 0;
  const isWs = (c) => c === 32 || c === 10 || c === 13 || c === 9;
  while (i < n) {
    const c = s.charCodeAt(i);
    if (isWs(c)) { i++; continue; }
    if (c === 35) { // '#'
      if (toks.length) {
        const first = toks[0];
        // In SAT >= 7.0 each record may start with an index like "-12"
        let k = 0;
        if (first.k === 'int' && toks[1] && toks[1].k === 'id') k = 1;
        const type = toks[k] && toks[k].k === 'id' ? toks[k].v : '?';
        records.push({ type, tokens: toks.slice(k + 1) });
      }
      toks = []; i++; continue;
    }
    if (c === 64) { // '@len string'
      let j = i + 1; while (j < n && !isWs(s.charCodeAt(j))) j++;
      const len = parseInt(s.slice(i + 1, j), 10);
      const start = j + 1;
      toks.push({ k: 'str', v: s.substr(start, len) });
      i = start + len; continue;
    }
    let j = i; while (j < n && !isWs(s.charCodeAt(j)) && s.charCodeAt(j) !== 35) j++;
    const w = s.slice(i, j); i = j;
    if (w === '{') { toks.push({ k: '{' }); continue; }
    if (w === '}') { toks.push({ k: '}' }); continue; }
    if (w[0] === '$') { toks.push({ k: 'ptr', v: parseInt(w.slice(1), 10) }); continue; }
    if (/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(w)) {
      toks.push(/[.eE]/.test(w) ? { k: 'dbl', v: parseFloat(w) } : { k: 'int', v: parseInt(w, 10) });
      continue;
    }
    toks.push({ k: 'id', v: w });
  }
  while (records.length && /^End-of-/.test(records[records.length - 1].type)) records.pop();
  return { version, binary: false, records };
}

// Debug helper: render tokens as text
export function tokStr(t) {
  switch (t.k) {
    case 'ptr': return '$' + t.v;
    case 'pos': case 'vec': return t.k + '(' + t.v.map(x => +x.toPrecision(6)).join(' ') + ')';
    case 'bool': return t.v ? 'T' : 'F';
    case 'str': return JSON.stringify(t.v);
    case 'enum': return 'E' + t.v;
    case '{': case '}': return t.k;
    case 'type': return '<' + t.v + '>';
    default: return String(typeof t.v === 'number' ? +t.v.toPrecision(7) : t.v);
  }
}
