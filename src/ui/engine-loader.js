// Loads the real engine (src/engine.js). The stub (sample output) is used only in development, so the UI can be
// worked on without the engine. In the published site a failed engine load (weak connection, a blocked file, or a
// new version published while the page was open) is reported to the user, never replaced by sample output.
const real = import.meta.glob('../engine.js');
export async function loadEngine() {
  const key = Object.keys(real)[0];
  if (import.meta.env.DEV) {
    if (key) {
      try { const m = await real[key](); return { engine: m, stub: false }; }
      catch (e) { console.error('engine failed to load, using stub', e); }
    }
    const m = await import('./engine-stub.js');
    return { engine: m, stub: true };
  }
  if (!key) throw new Error('The drawing engine is missing from this build.');
  return { engine: await real[key](), stub: false };
}
