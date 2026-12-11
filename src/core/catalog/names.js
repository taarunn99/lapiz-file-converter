// Readable names for layers and symbols (blocks) that come from attached drawings (external references, xrefs).
// AutoCAD names them after the drawing they came from:
// - attached, not bound: "XREF|LAYER" (the part after the last "|" is the layer's own name);
// - bound into the drawing: "XREF$0$LAYER", nested: "XREF$0$INNER$0$LAYER" (the number between the "$" signs is
//   usually 0; the part after the last "$n$" is the own name, the first part the attached drawing's file name).
// A symbol pasted or made by AutoCAD without a name gets a code instead: "A$C69EE63EB" (paste as block), "*U191"
// (anonymous block). Those have no readable name: they are "Unnamed symbol".

const SEP = /\$\d+\$|\|/;

// { own, from (outermost attached drawing) | null, inside: [middle drawings], full }
export function splitName(name) {
  const full = String(name == null ? '' : name);
  const parts = full.split(SEP);
  // "XREF$0$$0$NAME": an empty drawing name between two markers is left out
  const own = parts[parts.length - 1];
  if (parts.length < 2 || !parts[0] || !own) return { own: full, from: null, inside: [], full };
  return { own, from: parts[0], inside: parts.slice(1, -1).filter(Boolean), full };
}

// A symbol name that is a code, not a word: anonymous blocks (*U12, *X3) and AutoCAD's paste names (A$C + 8 hex
// digits, also with something after them: "A$C4E3821E4-flat-1", "A$C4E3821E245").
export const isCodeName = (own) => /^\*/.test(own) || /^A\$C[0-9A-F]{8}/i.test(own);

// Layer label: { own, from, inside, full, xref: true|false }
export function layerLabel(name) {
  const s = splitName(name);
  return { ...s, xref: s.from != null };
}

// Symbol label: { label (own name, or 'Unnamed symbol'), own, from, inside, unnamed, full }
export function blockLabel(name) {
  const s = splitName(name);
  const unnamed = isCodeName(s.own);
  return { ...s, label: unnamed ? 'Unnamed symbol' : s.own, unnamed };
}
