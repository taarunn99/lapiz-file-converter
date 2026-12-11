// Matching the pieces of two drawings (pieces.js): a piece of drawing A and a piece of drawing B are the same when
// they are the same kind of object on the same layer with the same settings and text, and every coordinate of one is
// within the tolerance of the other. Handles (AutoCAD's object numbers) are never used: revisions often renumber them.
// A line, polyline or curve drawn the other way round, or a closed outline that starts at another corner, is the same
// line (it looks the same on the sheet).
import { primNums, clipNumsOf, placedPath } from './pieces.js';

const near = (a, b, tol) => Math.abs(a - b) <= tol;
function sameNums(a, b, tol) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!(Math.abs(a[i] - b[i]) <= tol)) return false;
  return true;
}

// ---------- paths in either direction ----------
// segments of a path with a single outline: { closed, segs: [{ op (1 line, 2 curve), a (start), q: [points] }] }
function segsOf(d, tol) {
  let start = null, cur = null, closed = false, nSub = 0;
  const segs = [];
  for (let i = 0; i < d.length;) {
    const op = d[i];
    if (op === 0) { if (++nSub > 1) return null; start = cur = [d[i + 1], d[i + 2], d[i + 3]]; i += 4; }
    else if (op === 1) { const q = [d[i + 1], d[i + 2], d[i + 3]]; segs.push({ op: 1, a: cur, q: [q] }); cur = q; i += 4; }
    else if (op === 2) { const q = [[d[i + 1], d[i + 2], d[i + 3]], [d[i + 4], d[i + 5], d[i + 6]], [d[i + 7], d[i + 8], d[i + 9]]]; segs.push({ op: 2, a: cur, q }); cur = q[2]; i += 10; }
    else { closed = true; i += 1; }
  }
  if (!start || !segs.length) return null;
  const back = Math.abs(cur[0] - start[0]) <= tol && Math.abs(cur[1] - start[1]) <= tol && Math.abs(cur[2] - start[2]) <= tol;
  if (closed && !back) segs.push({ op: 1, a: cur, q: [start] }); // the closing line
  return { closed: closed || back, segs };
}
const P3 = (a, b, tol) => near(a[0], b[0], tol) && near(a[1], b[1], tol) && near(a[2], b[2], tol);
function sameSeg(s, t, tol) {
  if (s.op !== t.op || !P3(s.a, t.a, tol)) return false;
  for (let k = 0; k < s.q.length; k++) if (!P3(s.q[k], t.q[k], tol)) return false;
  return true;
}
const revSeg = (s) => (s.op === 1 ? { op: 1, a: s.q[0], q: [s.a] } : { op: 2, a: s.q[2], q: [s.q[1], s.q[0], s.a] });
function sameCyclic(A, B, tol) {
  const n = A.length;
  for (let k = 0; k < n; k++) {
    if (!P3(A[k].a, B[0].a, tol)) continue;
    let ok = true;
    for (let i = 0; i < n && ok; i++) if (!sameSeg(A[(i + k) % n], B[i], tol)) ok = false;
    if (ok) return true;
  }
  return false;
}
function samePathAnyDirection(pa, pb, tol, ea, eb) {
  if (!pa || !pb || pa.d.length !== pb.d.length || pa.d.length > 40000) return false;
  const a = segsOf(placedPath(pa.d, ea && ea.xf), tol), b = segsOf(placedPath(pb.d, eb && eb.xf), tol);
  if (!a || !b || a.closed !== b.closed || a.segs.length !== b.segs.length) return false;
  const R = a.segs.slice().reverse().map(revSeg);
  if (!a.closed) {
    for (let i = 0; i < R.length; i++) if (!sameSeg(R[i], b.segs[i], tol)) return false;
    return true;
  }
  return sameCyclic(a.segs, b.segs, tol) || sameCyclic(R, b.segs, tol);
}

function samePart(a, b, tol, ea, eb) {
  if (a.tok !== b.tok) return false;
  if (sameNums(primNums(a.p, ea), primNums(b.p, eb), tol)) return true;
  // a path without holes or width: drawn the other way round or from another corner
  if (a.tok.charCodeAt(0) === 80 /* P */ && a.p && b.p && !a.p.holes && !b.p.holes && !a.p.widthW && !b.p.widthW) return samePathAnyDirection(a.p, b.p, tol, ea, eb);
  return false;
}

// Same piece: same token, same clip, and the parts pair up (in order, or else in any order).
export function samePiece(a, b, tol) {
  if (a.tok !== b.tok) return false;
  if (a.prims[0].clip && !sameNums(clipNumsOf(a), clipNumsOf(b), tol)) return false;
  const P = a.parts, Q = b.parts, ea = a.env, eb = b.env;
  if (P.length !== Q.length) return false;
  // corners of the boxes first (a quick test with room to spare: text boxes are derived from the compared points),
  // then every coordinate
  for (let i = 0; i < 6; i++) if (!(Math.abs(a.box[i] - b.box[i]) <= 3 * tol)) return false;
  let ok = true;
  for (let i = 0; i < P.length && ok; i++) if (!samePart(P[i], Q[i], tol, ea, eb)) ok = false;
  if (ok) return true;
  if (P.length > 600) return false;
  const used = new Uint8Array(Q.length);
  outer: for (let i = 0; i < P.length; i++) {
    for (let j = 0; j < Q.length; j++) if (!used[j] && samePart(P[i], Q[j], tol, ea, eb)) { used[j] = 1; continue outer; }
    return false;
  }
  return true;
}

// Pairs every piece of A with a piece of B that is the same (each piece used once: two identical lines on top of each
// other in A and one in B leave one of A's unmatched). Sets a.match = b and b.match = a. Generator (time slices).
// Candidates are found through a grid of the pieces' box centres (cells of 16 tolerances; the 9 cells around a centre
// hold every piece whose centre is within the tolerance).
export function* matchPieces(A, B, tol, slice) {
  const cell = Math.max(tol * 16, 1e-12);
  const grid = new Map();
  // tokens become short numbers for the grid keys
  const ids = new Map();
  const idOf = (t) => { let v = ids.get(t); if (v === undefined) { v = ids.size; ids.set(t, v); } return v; };
  const cellOf = (pc) => [Math.floor((pc.box[0] + pc.box[3]) / 2 / cell), Math.floor((pc.box[1] + pc.box[4]) / 2 / cell)];
  for (let i = 0; i < B.length; i++) {
    if (slice && (i & 511) === 511 && slice.due()) yield 0.5 * i / B.length;
    const b = B[i];
    b.match = null;
    const [ix, iy] = cellOf(b);
    const k = idOf(b.tok) + ':' + ix + ',' + iy;
    const l = grid.get(k);
    if (l) l.push(b); else grid.set(k, [b]);
  }
  // Two passes: identical objects can stand on top of each other (a text and the same text inside a block). First a
  // piece is paired only with a piece held the same way (same kind of top level object, block name and nesting
  // depth); then what is left is paired with any piece that looks the same.
  let same = 0;
  for (const a of A) a.match = null;
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < A.length; i++) {
      if (slice && (i & 255) === 255 && slice.due()) yield 0.5 + 0.25 * pass + 0.25 * i / A.length;
      const a = A[i];
      if (a.match) continue;
      const id = ids.get(a.tok);
      if (id === undefined) continue; // no piece of B looks like it
      const [ix, iy] = cellOf(a);
      search: for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        const l = grid.get(id + ':' + (ix + dx) + ',' + (iy + dy));
        if (!l) continue;
        for (const b of l) {
          if (b.match || (pass === 0 && b.holder !== a.holder)) continue;
          if (samePiece(a, b, tol)) { a.match = b; b.match = a; same++; break search; }
        }
      }
    }
  }
  return same;
}
