#!/usr/bin/env python3
"""Definitive Pub 151 pipeline (v3 text with \x01 bold sentinels):
  1. record parsing (name, coords, junctions, ports), incl. OCR coord cleanup
  2. alias records: "Add/Subtract N miles to/from X distances" and "See X"
  3. coordinate self-heal (the book itself has E/W sign typos, e.g. ANTOFAGASTA)
  4. great-circle sanity filter for typesetting splices (e.g. CATANIA's Belfast)
  5. Dijkstra reference distances for the golden pairs
"""
import re, json, math, heapq, sys

import os
HERE = os.path.dirname(os.path.abspath(__file__))
GOLDEN = os.path.join(HERE, '..', 'curated', 'golden.json')
TEXT = open(os.path.join(HERE, 'pub151_v3.txt')).read()

COORD_RE = re.compile(r'^\((\d+)[°˚](\d+)\'(\d+)"(N\.|S\.), ?(\d+)[°˚](\d+)\'(\d+)"(E\.|W\.)\) ?to: ?$')
SEE_COORD_RE = re.compile(r'^\((\d+)[°˚](\d+)\'(\d+)"(N\.|S\.), ?(\d+)[°˚](\d+)\'(\d+)"(E\.|W\.)\)')
DIST_RE = re.compile(r'^(.*?), ?([\d,]+)$')
BOLD = '\x01'

def is_header(line):
    return line.startswith(BOLD) and not line.startswith(BOLD + 'Junction') and not line.startswith(BOLD + 'Ports')

def clean_ocr_digits(line):
    # the OCR layer occasionally sets 1 as l and 0 as O inside digit groups
    def fix(m):
        return m.group(0).replace('l', '1').replace('O', '0')
    return re.sub(r"[\dlO°˚'\".,NSEW ]+", fix, line, count=1) if line.startswith('(') else line

def parse_coord(line):
    m = SEE_COORD_RE.match(line)
    if not m:
        return None
    lat = int(m.group(1)) + int(m.group(2)) / 60 + int(m.group(3)) / 3600
    if m.group(4) == 'S.':
        lat = -lat
    lon = int(m.group(5)) + int(m.group(6)) / 60 + int(m.group(7)) / 3600
    if m.group(8) == 'W.':
        lon = -lon
    return (lat, lon)

def parse_dests(lines):
    out, buf = [], ''
    for ln in lines:
        ln = ln.strip()
        if not ln:
            continue
        buf = f'{buf} {ln}'.strip()
        m = DIST_RE.match(buf)
        if m:
            name = re.sub(r'\s+', ' ', m.group(1)).strip(' ,')
            out.append((name, int(m.group(2).replace(',', ''))))
            buf = ''
    return out, buf

# ---------------------------------------------------------------- scan records
lines = TEXT.split('\n')
raw_records = []  # (name, coord, body)
i = 0
while i < len(lines):
    if is_header(lines[i]):
        name_lines = []
        while i < len(lines) and is_header(lines[i]):
            name_lines.append(lines[i].lstrip(BOLD).strip())
            i += 1
        coord_line = clean_ocr_digits(lines[i].strip()) if i < len(lines) else ''
        coord = parse_coord(coord_line) if coord_line.startswith('(') else None
        if coord is not None:
            name = re.sub(r'\s+', ' ', ' '.join(name_lines)).strip().rstrip('*').strip()
            # body: up to ~6 lines may belong to an alias sentence on the coord line
            i += 1
            body = []
            while i < len(lines) and not is_header(lines[i]):
                body.append(lines[i].lstrip(BOLD))
                i += 1
            raw_records.append((name, coord, coord_line, body))
    else:
        i += 1

# ---------------------------------------------------------------- split records vs aliases
def canon(s):
    s = re.sub(r'\(via[^)]*\)', '', s, flags=re.I)
    s = re.sub(r'\(south of[^)]*\)', '', s, flags=re.I)
    s = s.replace('’', "'").upper()
    s = re.sub(r'[^A-Z0-9]', '', s)
    return s

parsed = {}
aliases = {}
leftovers = []
for name, coord, coord_line, body in raw_records:
    head = ' '.join([coord_line] + body[:3])
    m = re.search(r'(?:Add ([\d/ ]+) miles to|Subtract ([\d/ ]+) miles from) ([A-Za-z’\'., ]+?) distances', head)
    see = re.search(r'[) .] ?See ([A-Za-z’\'., ]+?)\.', head) if ' to:' not in coord_line else None
    if m:
        frac = m.group(1) or m.group(2)
        try:
            delta = eval(frac.strip(), {'__builtins__': {}}, {})
        except Exception:
            delta = None
        if delta is not None:
            aliases[name] = {'coord': coord, 'target': m.group(3).strip(), 'delta': float(delta) * (1 if m.group(1) else -1)}
            continue
    if see:
        aliases[name] = {'coord': coord, 'target': see.group(1).strip(), 'delta': 0.0}
        continue
    text = '\n'.join(body)
    junction_lines, port_lines = [], []
    if 'Junction Points*' in text:
        _, _, rest = text.partition('Junction Points*')
        sec = re.split(r'(?m)^Ports\s*$', rest, maxsplit=1)
        junction_lines = sec[0].split('\n')
        if len(sec) > 1:
            port_lines = sec[1].split('\n')
    else:
        sec = re.split(r'(?m)^Ports\s*$', text, maxsplit=1)
        if len(sec) > 1:
            port_lines = sec[1].split('\n')
    junctions, l1 = parse_dests(junction_lines)
    ports, l2 = parse_dests(port_lines)
    if l1 or l2:
        leftovers.append((name, l1, l2))
    rec = {'coord': coord, 'junctions': junctions, 'ports': ports}
    if name in parsed:
        if len(junctions) + len(ports) > len(parsed[name]['junctions']) + len(parsed[name]['ports']):
            parsed[name] = rec
    else:
        parsed[name] = rec

CANON2NAME = {}
for name in parsed:
    CANON2NAME.setdefault(canon(name), name)

# The book prints a few coordinates with typos (Gibraltar's longitude one degree
# too far west; Malaga's latitude missing the tens digit). Any atlas contradicts
# them — override so the great-circle filter judges rows against reality.
COORD_FIX = {
    'GIBRALTAR': (36 + 8 / 60, -(5 + 21.5 / 60)),
    'MALAGA, SPAIN': (36 + 43 / 60, -(4 + 27 / 60)),
}
for name, coord in COORD_FIX.items():
    if name in parsed:
        parsed[name]['coord'] = coord

def resolve_name(s):
    exact = CANON2NAME.get(canon(s))
    if exact:
        return exact
    # alias sentences cite the bare city ("Galveston", "Hull") — unique prefix
    c = canon(s)
    hits = [v for ck, v in CANON2NAME.items() if ck.startswith(c)]
    if len(hits) == 1:
        return hits[0]
    return None

# ---------------------------------------------------------------- expand aliases
expanded, alias_fail = 0, []
for a, info in aliases.items():
    t = resolve_name(info['target'])
    if t is None:
        alias_fail.append((a, info['target']))
        continue
    src = parsed[t]
    parsed[a] = {
        'coord': info['coord'],
        'junctions': [(d, nm + info['delta']) for d, nm in src['junctions']],
        'ports': [(d, nm + info['delta']) for d, nm in src['ports']],
        'alias_of': t,
    }
    CANON2NAME.setdefault(canon(a), a)
    expanded += 1
print(f'records: {len(parsed)} (aliases expanded: {expanded}, failed: {len(alias_fail)}), leftovers: {len(leftovers)}', file=sys.stderr)
for a, t in alias_fail:
    print(f'  alias target not found: {a} -> {t}', file=sys.stderr)

# ---------------------------------------------------------------- coord self-heal
def gc_nm(a, b):
    DEG = math.pi / 180
    lat1, lon1 = a[0] * DEG, a[1] * DEG
    lat2, lon2 = b[0] * DEG, b[1] * DEG
    h = math.sin((lat2 - lat1) / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2
    return 2 * 3440.0647 * math.asin(min(1, math.sqrt(h)))

def resolve_dest(dest):
    return CANON2NAME.get(canon(dest))

healed = 0
for name, rec in parsed.items():
    rows = [(resolve_dest(d), nm) for lst in ('junctions', 'ports') for d, nm in rec[lst]]
    rows = [(parsed[t]['coord'], nm) for t, nm in rows if t and t in parsed]
    if len(rows) < 3:
        continue
    def violations(coord):
        return sum(1 for c2, nm in rows if nm < 0.8 * gc_nm(coord, c2))
    lat, lon = rec['coord']
    best = (lat, lon)
    best_v = violations(best)
    for cand in [(lat, -lon), (-lat, lon), (-lat, -lon)]:
        v = violations(cand)
        if v + 2 < best_v:  # flip only on clear evidence (the book has sign typos)
            best, best_v = cand, v
    if best != (lat, lon):
        rec['coord'] = best
        healed += 1
print(f'coordinates sign-healed: {healed}', file=sys.stderr)

# ---------------------------------------------------------------- graph + GC filter
ADJ = {}
def add(a, b, nm):
    ADJ.setdefault(a, {})
    ADJ.setdefault(b, {})
    if b not in ADJ[a] or nm < ADJ[a][b]:
        ADJ[a][b] = nm
    if a not in ADJ[b] or nm < ADJ[b][a]:
        ADJ[b][a] = nm

unresolved, rejected = {}, []
for name, rec in parsed.items():
    for lst in ('junctions', 'ports'):
        for dest, nm in rec[lst]:
            node = resolve_dest(dest)
            if node is None:
                unresolved[dest] = unresolved.get(dest, 0) + 1
                continue
            if node == name:
                continue
            gc = gc_nm(rec['coord'], parsed[node]['coord'])
            # The official table contains a handful of physically absurd rows
            # (typesetting splices, e.g. CATANIA "Belfast 293 nm" twice). A real
            # navigable distance cannot undercut 80% of the great circle.
            if nm < 0.80 * gc:
                rejected.append((name, node, nm, round(gc)))
                continue
            add(name, node, nm)

print(f'nodes: {len(ADJ)}, unresolved destinations: {len(unresolved)}, GC-rejected rows: {len(rejected)}', file=sys.stderr)
for r in rejected[:30]:
    print('  REJECT', r, file=sys.stderr)

# ---------------------------------------------------------------- dijkstra
def dijkstra(a, b):
    if a not in ADJ or b not in ADJ:
        return None, None
    dist, prev, pq, done = {a: 0}, {}, [(0, a)], set()
    while pq:
        d, u = heapq.heappop(pq)
        if u in done:
            continue
        done.add(u)
        if u == b:
            path = [u]
            while u in prev:
                u = prev[u]
                path.append(u)
            return d, list(reversed(path))
        for v, w in ADJ[u].items():
            nd = d + w
            if nd < dist.get(v, float('inf')):
                dist[v] = nd
                prev[v] = u
                heapq.heappush(pq, (nd, v))
    return None, None

CODE2PUB = {
    'ARBUE': 'BUENOS AIRES, ARGENTINA', 'AUNTL': 'NEWCASTLE, AUSTRALIA',
    'BRSSZ': 'SANTOS, BRAZIL', 'CLSAI': 'SAN ANTONIO, CHILE', 'CNQDG': 'QINGDAO, CHINA',
    'CNSHA': 'SHANGHAI, CHINA', 'DEBRV': 'BREMERHAVEN, GERMANY', 'EGALY': 'ALEXANDRIA, EGYPT',
    'EGPSD': 'PORT SAID, EGYPT', 'ESBCN': 'BARCELONA, SPAIN', 'GIGIB': 'GIBRALTAR',
    'ILHFA': 'HAIFA, ISRAEL', 'ITTAR': 'TARANTO, ITALY', 'JPYOK': 'YOKOHAMA, JAPAN',
    'NLRTM': 'ROTTERDAM, NETHERLANDS', 'PLGDN': 'GDANSK, POLAND', 'ROCND': 'CONSTANTA, ROMANIA',
    'SGSIN': 'SINGAPORE', 'TRISK': 'ISKENDERUN, TURKEY', 'TRIZM': 'IZMIR, TURKEY',
    'UAODS': 'ODESSA, UKRAINE', 'USBAL': 'BALTIMORE, MARYLAND, U.S.A.', 'USHOU': 'HOUSTON, TEXAS, U.S.A.',
    'USMOB': 'MOBILE, ALABAMA, U.S.A.', 'USNEW': 'NEW ORLEANS, LOUISIANA, U.S.A.',
    'USSEA': 'SEATTLE, WASHINGTON, U.S.A.', 'ZADUR': 'DURBAN, SOUTH AFRICA',
    'GBIMM': 'IMMINGHAM, ENGLAND', 'SELLA': 'LULEA, SWEDEN', 'KRKPO': 'POHANG, SOUTH KOREA',
    'LVRIX': 'RIGA, LATVIA', 'MYPKG': 'PORT KELANG, MALAYSIA', 'INPRT': 'PARADIP, INDIA',
    'USNOR': 'NORFOLK, VIRGINIA, U.S.A.', 'ZARCB': 'RICHARDS BAY, SOUTH AFRICA',
    'ZASDB': 'SALDANHA BAY, SOUTH AFRICA',
}
FUZZY = {
    'AEFUJ': ['FUJAIRAH', 'ALFUJAYRAH'], 'AUHPT': ['HAYPOINT'], 'AUPHE': ['PORTHEDLAND'],
    'BRTUB': ['TUBARAO'], 'COPBO': ['PUERTOBOLIVAR'], 'ESTAR': ['TARRAGONA'],
    'IDBDJ': ['BANJARMASIN', 'BANDJARMASIN'], 'INMUN': ['MUNDRA'],
    'JPFKY': ['FUKUYAMA'], 'JPKSM': ['KASHIMA'],
    'SAJED': ['JEDDAH', 'JIDDAH'], 'USLOG': ['LONGVIEW'],
}
for code, cands in FUZZY.items():
    for c in cands:
        hits = [v for ck, v in CANON2NAME.items() if c in ck]
        if hits:
            CODE2PUB[code] = hits[0]
            break

def pub(code):
    n = CODE2PUB.get(code)
    return resolve_name(n) if n else None

G = json.load(open(GOLDEN))
out = {}
print(f"\n{'pair':15} {'pub151':>7} {'est':>7}  junction route")
for p in G['pairs']:
    a, b = pub(p['from']), pub(p['to'])
    key = f"{p['from']}->{p['to']}"
    if not a or not b:
        print(f"{key:15} {'—':>7} {p['ref_nm']:>7}  unmapped")
        continue
    dist, path = dijkstra(a, b)
    if dist is None:
        print(f"{key:15} {'—':>7} {p['ref_nm']:>7}  no path")
        continue
    via = [x for x in path[1:-1] if parsed[x].get('alias_of') is None and len(parsed[x]['junctions']) >= 5]
    print(f"{key:15} {dist:>7} {p['ref_nm']:>7}  {' | '.join(via)[:100]}")
    out[key] = {'pub151': dist, 'est': p['ref_nm'], 'junctions': via, 'path': path}

json.dump(out, open(os.path.join(HERE, 'golden_refs.json'), 'w'), indent=1)
print('\npairs with a pub151 distance:', len(out))
