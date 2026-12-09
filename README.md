# Lapiz File Converter

Open AutoCAD drawings (.dwg and .dxf) in the browser, without an AutoCAD licence.

- View the Model and every layout sheet (zoom, pan), including 3D models in their saved view.
- Download a 2D PDF (vector, real text), PNG (150 / 300 / 600 DPI), 3D model (.glb) and a 3D PDF (rotate in Adobe Acrobat).
- Files never leave the computer: everything runs in the browser. Recent files are kept in the browser only.

## Deploy on Vercel

1. Import this repository in Vercel (Add New, Project, pick `lapiz-file-converter`).
2. Framework preset: **Vite** (detected automatically). Build command `npm run build`, output directory `dist`. No environment variables are needed.
3. Deploy.

## Run locally

```
npm install
npm run dev
```

`vite.config.js` copies the DWG reader (WebAssembly) and the fonts from `node_modules` into `public/` on every build.

## How it works

- `src/engine.js` engine used by the page (open, render, export).
- `src/core` drawing compiler: entities, blocks, text, hatches, layouts and viewports.
- `src/acis` reader for AutoCAD 3D solids (ACIS SAT / SAB) and their tessellation.
- `src/render` canvas and PDF output, plot styles (CTB), 3D solids in 2D views.
- `src/export` GLB and 3D PDF (U3D) export.
- `src/ui` the web page.

DWG reading uses LibreDWG (via `@mlightcad/libredwg-web`).
