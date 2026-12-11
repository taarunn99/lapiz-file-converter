// Inspect tool (first version: placeholder, filled in by u1-tools step 2).
export default {
  id: 'inspect', label: 'Inspect', icon: 'tool-inspect', key: 'i', kind: 'pointer',
  hint: '',
  panel(box) { box.innerHTML = '<div class="tp-empty"><strong>Coming soon</strong></div>'; },
  activate() {}, deactivate() {},
  onPointer() { return false; },
  drawOverlay() {},
};
