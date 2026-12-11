// Site words for the Symbols search: one thing has several names on drawings, so a search for one of them also finds
// the others ("drain" finds "floor gully", "Floor Trap" and a symbol on the layer A-FD).
// Where the words come from:
// - the 16 client drawings of the owner (UAE projects, GAJ and fit-out consultants): drains are named "floor gully",
//   "Floor Trap", "Floor-trap-01", "short floor channel", "FD" (on the layer MCTS-Drain), "FT" (on a sanitaryware
//   layer) or are unnamed symbols on the layer "A-FD"; doors "32_DOOR_900", "Door - Metric", "dr-700", "d-1600-200";
//   windows "3336_win_1200", "WIN600MM"; door and window tags "D-11", "ID-01", "W-10" (values of "00-Tags-Door Win",
//   matching the door and window schedule printed on the sheets);
// - UAE drainage specifications and drawing legends: floor trap, floor drain, gully trap (also "gulley"), floor
//   gully, roof and balcony drain, rainwater outlet, clean out; short codes FD (floor drain), FT (floor trap), FG
//   (floor gully), GT (gully trap), RWO (rainwater outlet), CO (clean out).
// Kept short on purpose: every extra word can find something that is not meant. Rules:
// - words match the start of a word in a name or layer ("drain" finds "MCTS-Drain" and "drainage", "trap" finds
//   "Floor Trap" but not "strap"); a word of two parts must appear as those two words ("floor channel");
// - codes match a whole word only ("FD" finds "A-FD" and "FD", not "FDN"); words are split at anything that is not a
//   letter, also at digits and capitals inside a word ("3336_win_1200" has the word "win", "FloorDrain" has "Drain");
// - tags are door and window numbers: a value or name that starts with the code, a hyphen and a digit ("D-11",
//   "ID-01", "W-10", "d-1600-200"); "W2 350x1800" (a wall type) is not a window;
// - FD is not used for values, and a search with a digit in it (FD-02, D-11) is searched only as typed: on door
//   schedules FD-02 is a fire door, not a floor drain.
export const SITE_WORDS = [
  { id: 'drain', name: 'drains', words: ['drain', 'gully', 'gulley', 'trap', 'outlet', 'floor channel', 'shower channel', 'clean out', 'cleanout', 'scupper'], codes: ['FD', 'FT', 'FG', 'GT', 'RWO', 'CO'], tags: [] },
  { id: 'door', name: 'doors', words: ['door'], codes: ['DR'], tags: ['D', 'ID'], numbers: 'door numbers such as D-11 and ID-01' },
  { id: 'window', name: 'windows', words: ['window'], codes: ['WIN'], tags: ['W'], numbers: 'window numbers such as W-10' },
];

// words of a text: letters only, split at digits, signs and a small letter followed by a capital
export function wordsOf(text, keepCase = false) {
  const ws = (String(text == null ? '' : text).match(/\p{L}+/gu) || []).flatMap(w => w.split(/(?<=\p{Ll})(?=\p{Lu})/u));
  return keepCase ? ws : ws.map(w => w.toLowerCase());
}
const phrase = (w) => wordsOf(w);

// The groups a search uses: a group is used when the search has one of its words (or the start of one, 4 letters or
// more: "gull") or one of its codes. Returns [{ group, why (the word typed) }].
export function groupsFor(q) {
  const qs = wordsOf(q);
  // a number such as FD-02 or D-11 is searched as typed (on door schedules FD-02 is a fire door)
  if (!qs.length || /\d/.test(String(q))) return [];
  const out = [];
  for (const g of SITE_WORDS) {
    let why = null;
    for (const t of qs) {
      if (g.codes.some(c => c.toLowerCase() === t)) { why = t; break; }
      if (g.words.some(w => { const p = phrase(w); return p.length === 1 ? t.startsWith(p[0]) || (t.length >= 4 && p[0].startsWith(t)) : false; })) { why = t; break; }
    }
    if (!why) { const qj = qs.join(' '); for (const w of g.words) if (phrase(w).length > 1 && qj.includes(phrase(w).join(' '))) { why = w; break; } }
    if (why) out.push({ group: g, why });
  }
  return out;
}

// The site word of group g found in a name or layer: the matching part of the text as written, or null.
export function siteWordIn(text, g) {
  const raw = wordsOf(text, true), ws = raw.map(w => w.toLowerCase());
  if (!ws.length) return null;
  for (const c of g.codes) { const k = ws.indexOf(c.toLowerCase()); if (k >= 0) return raw[k]; }
  for (const w of g.words) {
    const p = phrase(w);
    for (let i = 0; i + p.length <= ws.length; i++) {
      let ok = true;
      for (let j = 0; j < p.length && ok; j++) ok = j === p.length - 1 ? ws[i + j].startsWith(p[j]) : ws[i + j] === p[j];
      if (ok) return raw.slice(i, i + p.length).join(' ');
    }
  }
  return null;
}
// A door or window number of group g at the start of a value or name ("D-11", "ID-01", "W-10"), or null.
export function siteTagIn(text, g) {
  if (!g.tags.length) return null;
  const m = new RegExp('^\\s*(' + g.tags.join('|') + ')-\\d', 'i').exec(String(text == null ? '' : text));
  return m ? m[1].toUpperCase() + '-' : null;
}
