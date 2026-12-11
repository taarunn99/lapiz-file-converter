// Icons for the drawing tools, drawn on the same 24 px grid as the page's own icons (1.75 stroke, round caps).
// They are added once to the page's icon sprite, so every tool uses them as <svg><use href="#i-name"/></svg>.
const SYMBOLS = {
  // tool bar
  'tool-view': '<path d="M8.5 11.5V5.75a1.25 1.25 0 0 1 2.5 0V11m0-1.5V4.25a1.25 1.25 0 0 1 2.5 0V10.5m0-4.25a1.25 1.25 0 0 1 2.5 0V12m0-3.75a1.25 1.25 0 0 1 2.5 0v6.25A6.5 6.5 0 0 1 12 21h-.5a6 6 0 0 1-4.7-2.3l-3-3.8a1.3 1.3 0 0 1 1.9-1.8l2.8 2.4"/>',
  'tool-inspect': '<path d="M5 4.5 11 19l2.2-6.3L19.5 10.5z"/><path d="m13.2 12.7 5 5"/>',
  'tool-measure': '<path d="M3.6 15.9 15.9 3.6l4.5 4.5L8.1 20.4z"/><path d="m7.4 12.1 1.8 1.8M10 9.5l2.6 2.6M12.6 6.9l1.8 1.8"/>',
  'tool-markup': '<path d="M14.5 5.5 18.5 9.5 9 19H5v-4z"/><path d="m12.5 7.5 4 4"/><path d="M14 19.5h6"/>',
  'tool-layers': '<path d="m12 4 8.5 4.5L12 13 3.5 8.5z"/><path d="m3.5 12.5 8.5 4.5 8.5-4.5"/><path d="m3.5 16.25 8.5 4.25 8.5-4.25"/>',
  'tool-find': '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m20 20-4.9-4.9M7.75 9h5.5M7.75 12h3.5"/>',
  'tool-blocks': '<rect x="4" y="4" width="6.5" height="6.5" rx="1"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1"/><path d="M16.75 13.5v6.5M13.5 16.75H20"/>',
  // inside panels
  'eye': '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>',
  'eye-off': '<path d="M9.9 5.8A9.6 9.6 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a17 17 0 0 1-2.6 3.4M6.6 6.9C4 8.6 2.5 12 2.5 12S6 18.5 12 18.5c1.9 0 3.5-.6 4.9-1.5"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2M4 4l16 16"/>',
  'target': '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3.5"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3"/>',
  'chev-up': '<path d="m6.5 14.5 5.5-5.5 5.5 5.5"/>',
  'chev-down': '<path d="m6.5 9.5 5.5 5.5 5.5-5.5"/>',
  'chev-right': '<path d="m9.5 6.5 5.5 5.5-5.5 5.5"/>',
  'table': '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M3.5 9.5h17M3.5 14.5h17M9.5 9.5v10"/>',
  'search': '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>',
  'ruler': '<path d="M3 8.5h18v7H3z"/><path d="M7 8.5v3M11 8.5v4M15 8.5v3M19 8.5v4"/>',
  'pin': '<path d="M12 21s-6.5-6-6.5-11a6.5 6.5 0 0 1 13 0c0 5-6.5 11-6.5 11z"/><circle cx="12" cy="10" r="2.25"/>',
  'reset': '<path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3"/><path d="M4.5 4.5v4h4"/>',
};

let added = false;
export function ensureToolIcons() {
  if (added || typeof document === 'undefined') return;
  added = true;
  let sprite = document.querySelector('svg.sprite');
  if (!sprite) {
    sprite = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    sprite.setAttribute('class', 'sprite'); sprite.setAttribute('aria-hidden', 'true'); sprite.setAttribute('focusable', 'false');
    document.body.prepend(sprite);
  }
  const have = new Set([...sprite.querySelectorAll('symbol')].map(s => s.id));
  let markup = '';
  for (const [name, body] of Object.entries(SYMBOLS)) if (!have.has('i-' + name)) markup += `<symbol id="i-${name}" viewBox="0 0 24 24">${body}</symbol>`;
  // innerHTML on an SVG element parses the symbols in the SVG namespace
  sprite.insertAdjacentHTML('beforeend', markup);
}

// Markup for an icon: a sprite name ('tool-find', 'eye') or a full <svg> string given by a tool.
export function iconHTML(name, cls = '') {
  if (name && /^\s*</.test(name)) return name;
  return `<svg class="ico${cls ? ' ' + cls : ''}" aria-hidden="true" focusable="false"><use href="#i-${name || 'info'}"/></svg>`;
}
