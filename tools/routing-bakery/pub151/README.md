# Pub 151 reference pipeline

Where the golden set's `ref_nm` values come from. **NGA Pub 151 "Distances
Between Ports"** (11th ed., 2001) is US-government public domain and is still
the edition NGA distributes today.

## Why a custom extraction

The book is typeset in **four ruled destination columns per page**. Every
machine-readable copy we found on GitHub was made with naive text extraction,
which interleaves the columns and splices foreign rows into a port's table
(e.g. Catania's table gains UK-channel entries at absurd distances). Two more
classes of source errors exist **in the official PDF itself**: typesetting
splices (Catania lists Belfast at 293 nm, duplicated) and coordinate typos
(Gibraltar one degree too far west; Malaga missing the latitude tens digit).

## Pipeline

```bash
pip install pdfplumber
# 1. fetch the official PDF (byte-identical Wayback capture of the NGA download)
curl -L -o pub151.pdf "https://web.archive.org/web/20250707032239id_/https://msi.nga.mil/api/publications/download?key=16694076/SFH00000/Pub151bk.pdf&type=vie"
# 2. column-aware extraction (\x01 = bold header lines)
python3 extract3.py pub151.pdf pub151_v3.txt
# 3. parse → aliases → coord self-heal → GC filter → Dijkstra over the junction graph
python3 pipeline.py
```

`pipeline.py` writes `golden_refs.json` and prints the reference for every
golden pair it can map. Steps it performs:

- **Alias expansion** — "Add 47 miles to Galveston distances" (Houston),
  "Subtract 8 miles from Hull distances" (Immingham), "See Bohang" (Pohang).
- **Coordinate self-heal** — flips E/W or N/S sign when a record's own table
  overwhelmingly violates the great-circle lower bound (the book has sign
  typos, e.g. Antofagasta at 70°E).
- **COORD_FIX overrides** — atlas-verified corrections of printed typos
  (Gibraltar, Malaga).
- **Great-circle filter** — drops tabulated rows below 0.8 × GC (physically
  impossible → typesetting splices), e.g. Catania's duplicated Belfast block.
- **Dijkstra** over the publication's port/junction graph — the documented way
  to compose inter-region distances from the printed tables.

## Gating policy encoded in `curated/golden.json`

- **36 pairs** carry `ref_source: "nga-pub151-2001"`, `gate_distance: true`
  (engine default tonnage matches the publication's shortest-route assumptions).
- **4 Baltic pairs** are diagnostic only: Pub 151 routes them via the Kiel
  Canal, which the engine correctly keeps closed to undeclared tonnage.
- **AUNTL→CLSAI** is diagnostic: Pub 151's own composition goes via the Strait
  of Magellan (8,280 nm) — it tabulates no trans-Pacific composition; the
  engine's ~6,170 nm is the commercial reality.
- Ports Pub 151 does not tabulate (Mundra, Fujairah, Tubarao, Hay Point,
  Banjarmasin, Longview WA, Caspian) keep `unverified-estimate` references.
