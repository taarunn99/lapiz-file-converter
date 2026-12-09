# Third-party software in Lapiz File Converter

The site is built from the libraries below. They are bundled into the files every visitor downloads.
Licences were read from each package's `package.json` and licence files in `node_modules`.

## Libraries

| Library | Version | Licence | Used for | Source |
|---|---|---|---|---|
| @mlightcad/libredwg-web (LibreDWG compiled to WebAssembly) | 0.9.10 | GPL-3.0 | Reading DWG and DXF files | https://github.com/mlightcad/libredwg-web, LibreDWG: https://www.gnu.org/software/libredwg/ |
| pdf-lib | 1.17.1 | MIT | Writing PDF files | https://github.com/Hopding/pdf-lib |
| @pdf-lib/fontkit | 1.1.1 | MIT | Font reading and embedding | https://github.com/Hopding/fontkit |
| three | 0.187.0 | MIT | 3D viewer | https://github.com/mrdoob/three.js |
| fflate | 0.8.4 | MIT | Compression (PDF streams, PNG) | https://github.com/101arrowz/fflate |
| delaunator | 5.1.0 | ISC | Triangulation (3D solids) | https://github.com/mapbox/delaunator |
| @kninnug/constrainautor | 4.1.0 | ISC | Constrained triangulation (3D solids) | https://github.com/kninnug/constrainautor |
| cdt2d | 1.0.0 | MIT | Constrained triangulation (3D solids) | https://github.com/mikolalysenko/cdt2d |
| @node-projects/acad-ts | 3.10.0 | MIT | Converting AutoCAD 2007 files LibreDWG cannot read | https://github.com/node-projects/acad-ts |

Libraries these depend on and that are bundled with them: pako 1.0.11 (MIT and Zlib), tslib 1.14.1 (0BSD),
@pdf-lib/standard-fonts 1.0.0 (MIT), @pdf-lib/upng 1.0.1 (MIT), robust-predicates 3.0.3 (Unlicense),
robust-in-sphere 1.2.1, robust-orientation 1.2.1, binary-search-bounds 2.0.5, two-product 1.0.2, two-sum 1.0.0,
robust-sum 1.0.0, robust-scale 1.0.2, robust-subtract 1.0.0 (all MIT).

## Fonts

All font files are licensed under the SIL Open Font License 1.1 (OFL-1.1). The npm packages that deliver them
(@expo-google-fonts) are MIT.

| Font | Used for | Licence |
|---|---|---|
| Arimo Regular and Bold | Drawing text (sans serif) | OFL-1.1 |
| Tinos Regular | Drawing text (serif fonts such as Times) | OFL-1.1 |
| Cousine Regular | Drawing text (monospace fonts such as Courier) | OFL-1.1 |
| Noto Sans | Drawing text, characters missing from Arimo | OFL-1.1 |
| Noto Sans Arabic | Drawing text in Arabic | OFL-1.1 |
| Noto Sans SC | Drawing text in Chinese, Japanese and Korean | OFL-1.1 |
| Montserrat | The page's own interface text | OFL-1.1 (src/ui/fonts/Montserrat-OFL.txt) |

## GPL-3.0 and this site

LibreDWG is licensed under the GNU General Public License version 3. Its compiled WebAssembly file and JavaScript
are sent to every visitor. The complete source code of this site is public at
https://github.com/taarunn99/lapiz-file-converter, and the source of libredwg-web and LibreDWG is at the links
above. The page footer links to the source code.
