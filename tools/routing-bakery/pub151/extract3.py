#!/usr/bin/env python3
"""Pub 151 extraction — column-aware text for the table pages.

The book is typeset in four ruled destination columns per page; naive text
extraction interleaves the columns and splices foreign rows into a port's table
(the flaw that corrupted every GitHub scrape we found). The pages carry their
column rules at fixed x positions; text starts a few points left of a rule and
record headers (Times-Bold) are centred, so:
  - roman fragments = table entries (left-aligned; binned by first-char x0)
  - bold fragments  = record headers / section titles (binned by centre)
A '\x01' sentinel prefixes bold lines in the output.

Usage: python3 extract3.py [input.pdf] [output.txt]   (needs: pip install pdfplumber)
"""
import pdfplumber, re, json, sys, os

HERE = os.path.dirname(os.path.abspath(__file__))
PDF = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, 'pub151.pdf')
OUT = sys.argv[2] if len(sys.argv) > 2 else os.path.join(HERE, 'pub151_v3.txt')
TOP, BOTTOM = 64.0, 728.5
BOLD = '\x01'

RULES = [65.0, 191.7, 318.3, 447.5]
# Text starts up to ~7 pt left of a rule and centred headers a touch further;
# the bin edge just needs to sit in the rule's dead zone.
EDGES = [RULES[0] - 10, RULES[1] - 10, RULES[2] - 10, RULES[3] - 10, 612.0]

def page_columns(page):
    chars = [c for c in page.chars if TOP <= c['top'] <= BOTTOM and c['text'].strip()]
    if not chars:
        return []

    def col_of(x):
        for ci in range(4):
            if EDGES[ci] <= x < EDGES[ci + 1]:
                return ci
        return 0 if x < EDGES[0] else 3

    rows = {}
    for c in chars:
        rows.setdefault(round(c['top'] / 3), []).append(c)

    cols = [[] for _ in range(4)]
    for key in sorted(rows):
        cs = sorted(rows[key], key=lambda c: c['x0'])
        top = sum(c['top'] for c in cs) / len(cs)
        # split into segments at font changes and column-sized gaps
        segs, cur = [], []
        for c in cs:
            font = 'bold' if 'Bold' in (c.get('fontname') or '') else 'roman'
            if cur and (c['x0'] - cur[-1][0]['x1'] > 18 or font != cur[0][2]):
                segs.append(cur)
                cur = []
            cur.append((c, c['x0'], font))
        if cur:
            segs.append(cur)
        for seg in segs:
            font = seg[0][2]
            if font == 'roman':
                ci = col_of(seg[0][1])
            else:
                cx = (seg[0][1] + seg[-1][0]['x1']) / 2
                ci = col_of(cx)
            out, prev = '', None
            for c, _, _ in seg:
                if prev is not None and c['x0'] - prev > 1.2:
                    out += ' '
                out += c['text']
                prev = c['x1']
            cols[ci].append((top, out, font == 'bold'))
    out = []
    for col in cols:
        col.sort(key=lambda t: t[0])
        out.append('\n'.join((BOLD if b else '') + t for _, t, b in col))
    return out

chunks = []
with pdfplumber.open(PDF) as pdf:
    for pi, page in enumerate(pdf.pages):
        chunks.extend(page_columns(page))
        if pi % 40 == 0:
            print(f'page {pi}', file=sys.stderr)
open(OUT, 'w').write('\n'.join(chunks))
print(f'wrote {OUT}', file=sys.stderr)
