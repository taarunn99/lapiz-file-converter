// Markup tool: placeholder until the markup tool (m1-markup) replaces this file. Same module shape as the other
// tools (see host.js).
export default {
  id: 'markup', label: 'Markup', icon: 'tool-markup', key: 'p', kind: 'pointer',
  hint: { mouse: 'Draw notes, clouds and stamps on the sheet', touch: 'Draw notes, clouds and stamps on the sheet' },
  panel(box) {
    box.innerHTML = '<div class="tp-empty"><svg class="ico" aria-hidden="true"><use href="#i-tool-markup"/></svg><strong>Markup is coming soon</strong><span>Notes, clouds, arrows and stamps will be added here.</span></div>';
  },
  activate() {}, deactivate() {},
  onPointer() { return false; },
  drawOverlay() {},
};
