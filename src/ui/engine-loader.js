// Loads the real engine (src/engine.js) when present, otherwise a stub so the UI still works.
const real = import.meta.glob('../engine.js');
export async function loadEngine() {
  const key = Object.keys(real)[0];
  if (key) {
    try { const m = await real[key](); return { engine: m, stub: false }; }
    catch (e) { console.error('engine failed to load, using stub', e); }
  }
  const m = await import('./engine-stub.js');
  return { engine: m, stub: true };
}
