// Word characters for "whole word" / "exact word" search: letters, digits and the underscore (as AutoCAD FIND).
export const WORD = /[\p{L}\p{N}_]/u;
// true when text.slice(i0, i1) is a whole word: no word character joins it on either side (a match that starts or
// ends with a non-word character, such as "-11" or "D-", only needs the side with a word character free).
export function isWholeWord(text, i0, i1) {
  const t = String(text);
  const m = t.slice(i0, i1);
  if (!m) return false;
  const b = [...t.slice(0, i0)].pop(), a = [...t.slice(i1)][0];
  const first = [...m][0], last = [...m].pop();
  return !((b && WORD.test(b) && WORD.test(first)) || (a && WORD.test(a) && WORD.test(last)));
}
