// Measure tool: placeholder until the measuring tool (u2-measure) replaces this file. Same module shape as the
// other tools (see host.js).
export default {
  id: 'measure', label: 'Measure', icon: 'tool-measure', key: 'm', kind: 'pointer',
  hint: { mouse: 'Click two points to measure the distance between them', touch: 'Tap two points to measure the distance between them' },
  panel(box) {
    box.innerHTML = '<div class="tp-empty"><svg class="ico" aria-hidden="true"><use href="#i-tool-measure"/></svg><strong>Measuring is coming soon</strong><span>Lengths, areas and angles will be measured here.</span></div>';
  },
  activate() {}, deactivate() {},
  onPointer() { return false; },
  drawOverlay() {},
};
