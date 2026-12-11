# Hand-written DXF test drawings with analytic answers (independent of the app's code).
# python3 test/qdxf/gen.py -> suite.dxf, layout.dxf, expected.json in this folder.
import json, math, os
HERE = os.path.dirname(os.path.abspath(__file__))

def g(*pairs):
    out = []
    for c, v in pairs:
        out.append(str(c)); out.append(str(v))
    return '\n'.join(out) + '\n'

HN = [0x200]
def owned(text, owner):
    # give every entity a handle (5) and its owner block record (330), as AutoCAD writes them
    lines = text.split('\n')
    out = []
    i = 0
    while i + 1 < len(lines):
        c, v = lines[i], lines[i + 1]
        out += [c, v]
        if c.strip() == '0' and v not in ('SECTION', 'ENDSEC', 'EOF'):
            HN[0] += 1
            out += ['5', '%X' % HN[0], '330', owner]
        i += 2
    return '\n'.join(out) + '\n'
BR = []  # (name, handle)
def block_records():
    s = g((0, 'TABLE'), (2, 'BLOCK_RECORD'), (5, '1'), (70, len(BR) + 2), (0, 'BLOCK_RECORD'), (5, '1F'), (2, '*Model_Space'), (0, 'BLOCK_RECORD'), (5, '1B'), (2, '*Paper_Space'))
    for n, h in BR: s += g((0, 'BLOCK_RECORD'), (5, h), (2, n))
    return s + g((0, 'ENDTAB'))
def header(extra=''):
    return g((0, 'SECTION'), (2, 'HEADER'), (9, '$ACADVER'), (1, 'AC1015'), (9, '$INSUNITS'), (70, 4), (9, '$MEASUREMENT'), (70, 1)) + extra + g((0, 'ENDSEC'))
def tables():
    return g((0, 'SECTION'), (2, 'TABLES')) + block_records() + g((0, 'TABLE'), (2, 'LAYER'), (70, 2),
             (0, 'LAYER'), (2, '0'), (70, 0), (62, 7), (6, 'CONTINUOUS'),
             (0, 'LAYER'), (2, 'HIDDENVP'), (70, 0), (62, 1), (6, 'CONTINUOUS'),
             (0, 'ENDTAB'), (0, 'ENDSEC'))
def block(name, ents):
    h = '%X' % (0x100 + len(BR))
    BR.append((name, h))
    return owned(g((0, 'BLOCK'), (8, '0'), (2, name), (70, 0), (10, 0), (20, 0), (30, 0), (3, name)) + ents + g((0, 'ENDBLK'), (8, '0')), h)
def lwpoly(pts, closed=True, bulges=None, layer='0', ps=False):
    s = g((0, 'LWPOLYLINE'), (8, layer)) + (g((67, 1)) if ps else '') + g((90, len(pts)), (70, 1 if closed else 0))
    for i, (x, y) in enumerate(pts):
        s += g((10, x), (20, y))
        if bulges and bulges[i]: s += g((42, bulges[i]))
    return s
def line(a, b, ps=False): return g((0, 'LINE'), (8, '0')) + (g((67, 1)) if ps else '') + g((10, a[0]), (20, a[1]), (30, 0), (11, b[0]), (21, b[1]), (31, 0))
def circle(c, r, ext=None):
    s = g((0, 'CIRCLE'), (8, '0'), (10, c[0]), (20, c[1]), (30, 0), (40, r))
    if ext: s += g((210, ext[0]), (220, ext[1]), (230, ext[2]))
    return s
def arc(c, r, a0, a1): return g((0, 'ARC'), (8, '0'), (10, c[0]), (20, c[1]), (30, 0), (40, r), (50, a0), (51, a1))
def ellipse(c, maj, ratio, p0, p1): return g((0, 'ELLIPSE'), (8, '0'), (10, c[0]), (20, c[1]), (30, 0), (11, maj[0]), (21, maj[1]), (31, 0), (40, ratio), (41, p0), (42, p1))
def spline(deg, knots, cps, weights=None):
    s = g((0, 'SPLINE'), (8, '0'), (210, 0), (220, 0), (230, 1), (70, 8 + (4 if weights else 0)), (71, deg), (72, len(knots)), (73, len(cps)), (74, 0))
    for k in knots: s += g((40, k))
    if weights:
        for w in weights: s += g((41, w))
    for (x, y) in cps: s += g((10, x), (20, y), (30, 0))
    return s
def insert(name, at, sx=1, sy=1, rot=0, rows=1, cols=1, rs=0, cs=0):
    s = g((0, 'INSERT'), (8, '0'), (2, name), (10, at[0]), (20, at[1]), (30, 0), (41, sx), (42, sy), (43, 1), (50, rot))
    if rows > 1 or cols > 1: s += g((70, cols), (71, rows), (44, cs), (45, rs))
    return s
def hatch_poly(loops):
    s = g((0, 'HATCH'), (8, '0'), (10, 0), (20, 0), (30, 0), (210, 0), (220, 0), (230, 1), (2, 'SOLID'), (70, 1), (71, 0), (91, len(loops)))
    for i, pts in enumerate(loops):
        s += g((92, 2 | (1 if i == 0 else 16)), (72, 0), (73, 1), (93, len(pts)))
        for (x, y) in pts: s += g((10, x), (20, y))
        s += g((97, 0))
    s += g((75, 0), (76, 1), (98, 0))
    return s
def hatch_edges(circle_c, r, sq):
    # outer loop: one full arc edge; island: 4 line edges
    s = g((0, 'HATCH'), (8, '0'), (10, 0), (20, 0), (30, 0), (210, 0), (220, 0), (230, 1), (2, 'SOLID'), (70, 1), (71, 0), (91, 2))
    s += g((92, 1), (93, 1), (72, 2), (10, circle_c[0]), (20, circle_c[1]), (40, r), (50, 0), (51, 360), (73, 1), (97, 0))
    s += g((92, 16), (93, 4))
    for i in range(4):
        a, b = sq[i], sq[(i + 1) % 4]
        s += g((72, 1), (10, a[0]), (20, a[1]), (11, b[0]), (21, b[1]))
    s += g((97, 0), (75, 0), (76, 1), (98, 0))
    return s
def solid(p): return g((0, 'SOLID'), (8, '0'), (10, p[0][0]), (20, p[0][1]), (30, 0), (11, p[1][0]), (21, p[1][1]), (31, 0), (12, p[2][0]), (22, p[2][1]), (32, 0), (13, p[3][0]), (23, p[3][1]), (33, 0))
def point(p): return g((0, 'POINT'), (8, '0'), (10, p[0]), (20, p[1]), (30, 0))
def text(p, s): return g((0, 'TEXT'), (8, '0'), (10, p[0]), (20, p[1]), (30, 0), (40, 100), (1, s))

def agm_E(m):
    # complete elliptic integral of the second kind E(m), m = k^2, by the arithmetic-geometric mean
    a, b, c = 1.0, math.sqrt(1 - m), math.sqrt(m)
    s, p = 0.5 * c * c, 0.5
    while abs(c) > 1e-17:
        a, b, c = (a + b) / 2, math.sqrt(a * b), (a - b) / 2
        p *= 2; s += p * c * c
    K = math.pi / (2 * a)
    return K * (1 - s)
def ellipse_perimeter(a, b):
    if b > a: a, b = b, a
    return 4 * a * agm_E(1 - (b / a) ** 2)

exp = {}
E = ''
# 1 line
E += line((0, 0), (3, 4)); exp['line'] = {'length': 5}
# 2 rectangle 10 x 5 m
E += lwpoly([(0, 0), (10000, 0), (10000, 5000), (0, 5000)]); exp['rect'] = {'area': 5e7, 'perimeter': 30000}
# 3 half circle
E += lwpoly([(20000, 0), (22000, 0)], True, [1, 0]); exp['half'] = {'area': math.pi * 1e6 / 2, 'perimeter': math.pi * 1000 + 2000}
# 4 open polyline
E += lwpoly([(30000, 0), (34000, 0), (34000, 3000)], False); exp['open'] = {'area': 6e6, 'length': 7000, 'perimeter': 7000}
# 5 figure eight
E += lwpoly([(40000, 0), (42000, 2000), (42000, 0), (40000, 2000)]); exp['eight'] = {'area': None}
# 6 circle
E += circle((50000, 0), 600); exp['circle'] = {'area': math.pi * 360000, 'length': 1200 * math.pi, 'diameter': 1200}
# 7 arc r 100, 0..90
E += arc((60000, 0), 100, 0, 90); exp['arc'] = {'length': 50 * math.pi, 'area': 5000 * (math.pi / 2 - 1)}
# 8 ellipse 3000 x 2000
E += ellipse((70000, 0), (3000, 0), 2 / 3, 0, 2 * math.pi); P = ellipse_perimeter(3000, 2000)
exp['ellipse'] = {'area': 6e6 * math.pi, 'length': P}
# 9 quarter of the ellipse
E += ellipse((80000, 0), (3000, 0), 2 / 3, 0, math.pi / 2); exp['ellarc'] = {'length': P / 4, 'area': 6e6 * math.pi / 4 - 3e6}
# 10 splines
E += spline(1, [0, 0, 1, 2, 2], [(90000, 0), (90003, 4), (90006, 0)]); exp['spline1'] = {'length': 10}
E += spline(2, [0, 0, 0, 1, 1, 1], [(91000, 0), (91001, 2), (91002, 0)]); exp['spline2'] = {'length': math.sqrt(5) + math.asinh(2) / 2, 'area': 4 / 3}
E += spline(2, [0, 0, 0, 1, 1, 1], [(92001, 0), (92001, 1), (92000, 1)], [1, math.sqrt(0.5), 1]); exp['splineR'] = {'length': math.pi / 2, 'area': math.pi / 4 - 0.5}
# 11 hatch with island (polyline loops)
E += hatch_poly([[(100000, 0), (110000, 0), (110000, 10000), (100000, 10000)], [(104000, 4000), (106000, 4000), (106000, 6000), (104000, 6000)]])
exp['hatch'] = {'area': 96e6, 'perimeter': 48000}
# 12 hatch with edges: circle r 1000, island square 400
E += hatch_edges((120000, 0), 1000, [(119800, -200), (120200, -200), (120200, 200), (119800, 200)])
exp['hatchE'] = {'area': math.pi * 1e6 - 160000, 'perimeter': 2000 * math.pi + 1600}
# 13 square block scaled (2, -3), rotated 30
B = block('SQ', lwpoly([(0, 0), (1000, 0), (1000, 1000), (0, 1000)]))
E += insert('SQ', (130000, 0), 2, -3, 30); exp['ins'] = {'area': 6e6, 'perimeter': 10000}
# corner (1000, 1000) of the block -> world
c, s = math.cos(math.radians(30)), math.sin(math.radians(30))
x, y = 1000 * 2, 1000 * -3
exp['ins_corner'] = [130000 + c * x - s * y, 0 + s * x + c * y]
# 14 nested: OUTER holds SQ (2,-3,30); OUTER inserted at 0.5
B += block('OUTER', insert('SQ', (0, 0), 2, -3, 30))
E += insert('OUTER', (140000, 0), 0.5, 0.5, 0); exp['nested'] = {'area': 1.5e6, 'perimeter': 5000}
# 15 circle block stretched (2, 1): ellipse 200 x 100
B += block('CIR', circle((0, 0), 100))
E += insert('CIR', (150000, 0), 2, 1, 0); exp['stretch'] = {'area': math.pi * 20000, 'length': ellipse_perimeter(200, 100)}
# 16 MINSERT 2 rows x 3 columns, spacing 1500
E += insert('SQ', (160000, 0), 1, 1, 0, 2, 3, 1500, 1500); exp['minsert'] = {'count': 6, 'corner_r1c2': [160000 + 2 * 1500 + 1000, 1500 + 1000]}
# 17 mirrored arc block
B += block('ARCB', arc((0, 0), 100, 0, 90))
E += insert('ARCB', (170000, 0), -1, 1, 0); exp['mirror'] = {'length': 50 * math.pi, 'start': [170000, 100], 'end': [170000 - 100, 0]}
# 18 circle with extrusion (0, 0, -1): OCS x = world -x
E += circle((100, 0), 50, (0, 0, -1)); exp['ocs'] = {'center': [-100, 0, 0]}
# 19 solid 100 x 50
E += solid([(180000, 0), (180100, 0), (180000, 50), (180100, 50)]); exp['solid'] = {'area': 5000}
# 20 point, text
E += point((190000, 0)); exp['point'] = [190000, 0]
E += text((191000, 0), 'ABC'); exp['text'] = [191000, 0]
# 21 two crossing lines, line x circle, circle x circle, line x ellipse
E += line((200000, 0), (200010, 10)) + line((200000, 10), (200010, 0)); exp['x_ll'] = [200005, 5]
E += line((210000, -2000), (210000, 2000)) + circle((210000 + 300, 0), 500); exp['x_lc'] = [210000, 400]
E += circle((220000, 0), 500) + circle((220000 + 600, 0), 500); exp['x_cc'] = [220300, 400]
E += line((230000 + 1500, -3000), (230000 + 1500, 3000)) + ellipse((230000, 0), (3000, 0), 2 / 3, 0, 2 * math.pi)
exp['x_le'] = [231500, 2000 * math.sqrt(1 - 0.25)]

doc = header() + tables() + g((0, 'SECTION'), (2, 'BLOCKS')) + B + g((0, 'ENDSEC'), (0, 'SECTION'), (2, 'ENTITIES')) + owned(E, '1F') + g((0, 'ENDSEC'), (0, 'EOF'))
open(os.path.join(HERE, 'suite.dxf'), 'w').write(doc)

# ---- layout: paper space with a viewport at 1:50, twisted 30 degrees, showing the 10 x 5 m rectangle ----
VP = lambda c, w, h, vc, vh, tw, vid, ps=True: g((0, 'VIEWPORT'), (8, '0'), (67, 1), (10, c[0]), (20, c[1]), (30, 0), (40, w), (41, h), (68, 1), (69, vid),
    (12, vc[0]), (22, vc[1]), (16, 0), (26, 0), (36, 1), (17, 0), (27, 0), (37, 0), (45, vh), (51, tw), (90, 0))
BR.clear()
L = owned(lwpoly([(0, 0), (10000, 0), (10000, 5000), (0, 5000)]), '1F')
P_ = VP((210, 148.5), 420, 297, (210, 148.5), 297, 0, 1)
VC = (5000 * math.cos(math.radians(30)) - 2500 * math.sin(math.radians(30)), 5000 * math.sin(math.radians(30)) + 2500 * math.cos(math.radians(30)))  # view centre in the twisted view (DCS): the rectangle's middle
P_ += VP((200, 150), 300, 200, VC, 10000, 30, 2)
P_ += lwpoly([(10, 10), (410, 10), (410, 287), (10, 287)], True, None, '0', True)
L += owned(P_, '1B')
hdr = g((9, '$TILEMODE'), (70, 0), (9, '$PLIMMIN'), (10, 0), (20, 0), (9, '$PLIMMAX'), (10, 420), (20, 297))
doc = header(hdr) + tables() + g((0, 'SECTION'), (2, 'BLOCKS'), (0, 'ENDSEC'), (0, 'SECTION'), (2, 'ENTITIES')) + L + g((0, 'ENDSEC'), (0, 'EOF'))
open(os.path.join(HERE, 'layout.dxf'), 'w').write(doc)
s = 200 / 10000
tw = math.radians(30)
def to_paper(P):
    # AutoCAD: DCS = WCS turned by the view twist; paper = viewport centre + scale * (DCS - view centre)
    x, y = P[0], P[1]
    xd, yd = x * math.cos(tw) - y * math.sin(tw), x * math.sin(tw) + y * math.cos(tw)
    return [200 + s * (xd - VC[0]), 150 + s * (yd - VC[1])]
exp['layout'] = {'scale': 50, 'corner': [10000, 5000], 'corner_paper': to_paper((10000, 5000)), 'origin_paper': to_paper((0, 0)), 'side': 10000, 'paper_side_mm': 200}
json.dump(exp, open(os.path.join(HERE, 'expected.json'), 'w'), indent=1)
print('ok', len(exp))
