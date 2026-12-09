import { defineConfig } from 'vite';
import fs from 'node:fs';
import path from 'node:path';

// Copy runtime assets (libredwg wasm + fonts) from node_modules into public/ so they are
// served as static files. Runs for dev and build, so the deployment only needs source files.
const root = path.dirname(new URL(import.meta.url).pathname);
const nm = (p) => path.join(root, 'node_modules', p);
const assets = [
  ['@mlightcad/libredwg-web/wasm/libredwg-web.wasm', 'wasm/libredwg-web.wasm'],
  ['@expo-google-fonts/arimo/400Regular/Arimo_400Regular.ttf', 'fonts/Arimo-Regular.ttf'],
  ['@expo-google-fonts/arimo/700Bold/Arimo_700Bold.ttf', 'fonts/Arimo-Bold.ttf'],
  ['@expo-google-fonts/tinos/400Regular/Tinos_400Regular.ttf', 'fonts/Tinos-Regular.ttf'],
  ['@expo-google-fonts/cousine/400Regular/Cousine_400Regular.ttf', 'fonts/Cousine-Regular.ttf'],
  ['@expo-google-fonts/noto-sans/400Regular/NotoSans_400Regular.ttf', 'fonts/NotoSans-Regular.ttf'],
  ['@expo-google-fonts/noto-sans-arabic/400Regular/NotoSansArabic_400Regular.ttf', 'fonts/NotoSansArabic-Regular.ttf'],
  ['@expo-google-fonts/noto-sans-sc/400Regular/NotoSansSC_400Regular.ttf', 'fonts/NotoSansSC-Regular.ttf'],
];
for (const [src, dst] of assets) {
  const from = nm(src), to = path.join(root, 'public', dst);
  try {
    if (!fs.existsSync(from)) { console.warn('[assets] missing', src); continue; }
    fs.mkdirSync(path.dirname(to), { recursive: true });
    const a = fs.statSync(from), b = fs.existsSync(to) ? fs.statSync(to) : null;
    if (!b || b.size !== a.size) fs.copyFileSync(from, to);
  } catch (e) { console.warn('[assets] copy failed', src, e.message); }
}

export default defineConfig({
  base: '/',
  optimizeDeps: { exclude: ['@mlightcad/libredwg-web'] },
  build: {
    target: 'es2020',
    chunkSizeWarningLimit: 6000,
    assetsInlineLimit: 0,
  },
  worker: { format: 'es' },
});
