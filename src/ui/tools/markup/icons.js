// Icons of the markup tools, on the page's 24 px grid (1.75 stroke, round caps), added once to the icon sprite.
const SYMBOLS = {
  'mk-select': '<path d="M6.5 3.5v14.2l3.7-3.5 2.6 6 2.5-1.1-2.6-5.9h5.1z"/>',
  'mk-cloud': '<path d="M6.2 8.2a2.1 2.1 0 0 1 3.9-1.1 2.1 2.1 0 0 1 3.8 0 2.1 2.1 0 0 1 3.9 1.1 2.1 2.1 0 0 1 .4 4 2.1 2.1 0 0 1-.4 4 2.1 2.1 0 0 1-3.9 1.1 2.1 2.1 0 0 1-3.8 0 2.1 2.1 0 0 1-3.9-1.1 2.1 2.1 0 0 1-.4-4 2.1 2.1 0 0 1 .4-4z"/>',
  'mk-arrow': '<path d="M5 19 17.5 6.5"/><path d="M10 5.5h8.5V14"/>',
  'mk-callout': '<rect x="10" y="3.5" width="10.5" height="8" rx="1.5"/><path d="M12.5 7.5h5.5"/><path d="M10 11.5 4.5 19.5"/><path d="m4.5 19.5.3-4.2M4.5 19.5l3.8-1.8"/>',
  'mk-text': '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M8 9h8M12 9v7"/>',
  'mk-rect': '<rect x="3.5" y="6" width="17" height="12" rx="1"/>',
  'mk-ellipse': '<ellipse cx="12" cy="12" rx="8.75" ry="6.5"/>',
  'mk-highlight': '<path d="m9.2 14.8-2.7 2.7H11l1.3-1.3"/><path d="m8.2 13.8 8.3-8.3a2.1 2.1 0 0 1 3 3l-8.3 8.3z"/><path d="M3.5 21h17" stroke-width="3.2" opacity=".45"/>',
  'mk-pen': '<path d="M3.5 15.5c1.7-4.2 3.2-6.5 4.7-6.5 2 0 .9 6 3.2 6 2.2 0 2.4-7 4.6-7 1.6 0 1.8 3.4 4.5 4.3"/>',
  'mk-line': '<path d="M5.5 18.5 18.5 5.5"/><circle cx="5" cy="19" r="1.4"/><circle cx="19" cy="5" r="1.4"/>',
  'mk-stamp': '<path d="M9.6 4.2h4.8l-.9 6.3h-3z"/><path d="M5 13.5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v2.7H5z"/><path d="M4.5 19.5h15"/>',
  'mk-undo': '<path d="M9 6.5 4.5 11 9 15.5"/><path d="M4.5 11h10a4.5 4.5 0 0 1 0 9h-2"/>',
  'mk-redo': '<path d="M15 6.5 19.5 11 15 15.5"/><path d="M19.5 11h-10a4.5 4.5 0 0 0 0 9h2"/>',
  'mk-edit': '<path d="M14.5 5.5 18.5 9.5 9 19H5v-4z"/><path d="m12.5 7.5 4 4"/>',
  'mk-comment': '<path d="M5 5.5h14a1.5 1.5 0 0 1 1.5 1.5v8.5a1.5 1.5 0 0 1-1.5 1.5h-7l-4.5 3.5V17H5a1.5 1.5 0 0 1-1.5-1.5V7A1.5 1.5 0 0 1 5 5.5z"/><path d="M8 10h8M8 13h5"/>',
  'mk-polyline': '<path d="M4 18.5 9 8l6 8 5-10.5"/><circle cx="9" cy="8" r="1.3"/><circle cx="15" cy="16" r="1.3"/>',
  'mk-tag': '<path d="M12 4.5 20.5 19h-17z"/><path d="M11 11.5 12.5 10v6"/>',
  'mk-file': '<path d="M14 3.5H7.5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V8z"/><path d="M14 3.5V8h4.5"/><path d="M9 13.5c1.2-1.6 2.4-1.6 3.6 0s2.4 1.6 3.6 0"/>',
  'mk-done': '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
};
let added = false;
export function ensureMarkupIcons() {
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
  sprite.insertAdjacentHTML('beforeend', markup);
}
export const ico = (name, cls = '') => `<svg class="ico${cls ? ' ' + cls : ''}" aria-hidden="true" focusable="false"><use href="#i-${name}"/></svg>`;
