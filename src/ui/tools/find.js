// Find tool (first version: placeholder, filled in by u1-tools step 2).
export default {
  id: 'find', label: 'Find', icon: 'tool-find', kind: 'panel',
  hint: '',
  panel(box) { box.innerHTML = '<div class="tp-empty"><strong>Coming soon</strong></div>'; },
  activate() {}, deactivate() {},
  onPointer() { return false; },
  drawOverlay() {},
};
