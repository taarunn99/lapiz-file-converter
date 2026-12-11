// Blocks tool (first version: placeholder, filled in by u1-tools step 2).
export default {
  id: 'blocks', label: 'Blocks', icon: 'tool-blocks', key: 'b', kind: 'panel',
  hint: '',
  panel(box) { box.innerHTML = '<div class="tp-empty"><strong>Coming soon</strong></div>'; },
  activate() {}, deactivate() {},
  onPointer() { return false; },
  drawOverlay() {},
};
