// Layers tool (first version: placeholder, filled in by u1-tools step 2).
export default {
  id: 'layers', label: 'Layers', icon: 'tool-layers', key: 'l', kind: 'panel',
  hint: '',
  panel(box) { box.innerHTML = '<div class="tp-empty"><strong>Coming soon</strong></div>'; },
  activate() {}, deactivate() {},
  onPointer() { return false; },
  drawOverlay() {},
};
