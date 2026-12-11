// Scale readout (first version: placeholder, filled in by u1-tools step 2).
export default {
  id: 'scale', always: true,
  mount(box) { const d = document.createElement('div'); d.className = 'scale-readout'; box.appendChild(d); return () => d.remove(); },
  onPointer() { return false; },
  drawOverlay() {},
};
