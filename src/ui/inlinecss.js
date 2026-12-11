// The site's Content Security Policy (vercel.json: style-src 'self') blocks style="..." attributes in HTML that
// the tools build as text. Tools write data-css="..." instead, and this applies it through the style object,
// which the policy allows. Runs for every element added to the page, before it is drawn.
function applyIn(node) {
  if (node.nodeType !== 1) return;
  if (node.hasAttribute('data-css')) node.style.cssText += ';' + node.getAttribute('data-css');
  for (const el of node.querySelectorAll('[data-css]')) el.style.cssText += ';' + el.getAttribute('data-css');
}
export function startInlineCss(root = document.documentElement) {
  applyIn(root);
  new MutationObserver((list) => {
    for (const m of list) {
      if (m.type === 'attributes') { if (m.target.hasAttribute('data-css')) m.target.style.cssText += ';' + m.target.getAttribute('data-css'); continue; }
      for (const n of m.addedNodes) applyIn(n);
    }
  }).observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-css'] });
}
