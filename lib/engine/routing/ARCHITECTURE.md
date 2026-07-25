# navore-routing/v1 — architecture and deviations from the spec

Implements `Sea-Routing-Spec.md` v1.0. Self-hosted, deterministic sea distances:
zero external providers at runtime, zero per-query cost, no network, no clock.

This document records **where the implementation departs from the spec sketch and
why**, and — more importantly — **what it does not deliver**. Read §6 before you
quote a distance to anyone.

```
tools/routing-bakery/          OFFLINE. Never ships.
  fetch-data.ts                Natural Earth 1:10m (public domain) → data-src/
  rasterize.ts                 B1  scanline land raster → water bitset
  components.ts                B2  connected basins
  curated/                     ← the ENTIRE hand-maintained surface
    straits.json                   19 carved cells for sub-grid straits
    gates.json                     7 canal + river gates with dimensional limits
    zones.json                     23 named straits / capes / risk / ice zones
    ports.json                     181 dry-bulk ports
    golden.json                    55 golden pairs + 10 behavioural scenarios
  calibrate.ts                 B5  multiplicative correction fit
  verify.ts                    B6  six checks; a failure blocks release
  bake.ts                      orchestrator → artifact + build-report.md

lib/engine/routing/            RUNTIME. Pure TS, in-process.
  data/routing-graph-v1.ts     the artifact (368 KB JSON as a string)
  grid.ts                      cell math, 16-direction model, bitmask
  geodesy.ts                   haversine, interpolation (shared with the bakery)
  graph.ts                     artifact → runtime lookups
  astar.ts                     A* over the implicit grid
  router.ts                    options, via[], zone_miles, calibration, cache
  index.ts                     public API
```

## 1. The core idea, unchanged

An edge exists **only** between adjacent water cells. There is no representation
for "shortcut through France", so v0's failure mode is inexpressible rather than
guarded. Curation shrinks to canals, straits and named zones — all of it in five
reviewable JSON files.

Two additions strengthen the invariant beyond the spec:

- **Corner-cut guards.** A diagonal or knight step is offered only if every cell
  its segment passes through is also water (`DIRS[].requires`). Without this, a
  16-direction model can slice through a one-cell land pinch — a real hole in
  "structurally impossible".
- **Only navigable basins are baked.** The mask contains the world ocean plus
  basins that actually hold a port. A port cannot snap into a lake or a one-cell
  raster puddle, because those are not in the mask at all. A 50-cell floor
  (`MIN_BASIN_CELLS`) keeps raster artifacts out.

## 2. Deviation: no B4 contraction — an implicit graph instead

The spec calls for contracting ~200k grid nodes to an 8–20k corridor skeleton to
keep the artifact at 1–3 MB.

**Adjacency is never materialised.** A neighbour is computed arithmetically from
the cell index; its legality is a bit test. So the artifact is a *bitset*, not a
node/edge list: **368 KB**, an order of magnitude under the spec's own target,
with no contraction step, no witness search, and no contraction-equality test to
maintain. Loss-free by construction rather than by proof.

The trade is that contraction was also the spec's answer to query latency, and an
implicit graph does not shrink the search. See §6.

## 3. Deviation: uniform grid, distortion in the edge weights

The spec sketches a "lat-scaled" grid. This uses a uniform 0.25° lat/lon lattice
and prices every edge at its true great-circle length, precomputed as an `ny × 16`
table. Geometry is therefore correct at every latitude; the only cost of
uniformity is redundant cells near the poles, which are ice or Antarctic. In
exchange, indexing is two integer ops and the heuristic separates into per-row and
per-column tables (`astar.ts`), which is most of the per-node speed.

## 4. Addition: carved straits, because 0.25° closes real ones

The spec anticipated *tags* on strait corridors. It did not anticipate that at
0.25° the raster **closes** them. Measured: the Mediterranean is a separate
4,063-cell basin (Gibraltar shut), as are the Black Sea and the Sea of Azov.

`curated/straits.json` holds centrelines for eight straits; the bakery walks each
as a **4-connected** chain, forcing its cells to water. Total: **19 cells**.

Two details that cost real debugging time:

- The chain must bridge diagonal steps. A diagonal-only link is not connectivity,
  because the router refuses diagonals whose shoulders are dry — a carve can look
  complete and leave the basin unreachable.
- Carved corridors are **exempted by name** from the land property test, and the
  whole chain is recorded in the artifact. A 0.25° cell centred on the Bosporus
  *is* mostly land at 1:10m; the strait is narrower than the grid, which is
  precisely why it needed carving. Enumerating the exemption in the artifact keeps
  it auditable instead of hidden in a test.

## 5. Addition: two things the spec did not model

### 5.1 The Arctic is default-blocked

At 0.25° the Northern Sea Route is ordinary open water. Unguarded, the engine
returned **Shanghai→Rotterdam as 7,165 nm over the top of Russia** instead of
~10,500 via Suez, and silently dropped Panama from US Gulf → Far East routings.

v1 models no ice, no escort and no season (spec §2 non-goals). So the `arctic`
zone carries `default_blocked: true` and is opt-in via `allow_zones: ["arctic"]`.
The alternative — leaving it open — is a 30% under-estimate on the busiest
head-haul trades.

The block boxes **tile**: everything above 80°N is blocked for all longitudes
(the polar cap — a pole-adjacent origin could otherwise route over the top),
and between 66°N and 80°N everything is blocked except the western window
(lon −45…45), which stays open because the Norwegian and Barents seas are
ice-free year round, keeping Murmansk and Narvik normally reachable. An earlier
shape (eastern box only from 70°N, no cap box) left the Chukchi/East-Siberian
strip at 66–70°N and the whole cap unblocked — a latent seam into the NSR.

### 5.2 Inland waterways, and the Caspian as a trading basin

The Caspian has ports and trade; it reaches the sea for **suitable tonnage only**
via the Volga–Don and Volga–Baltic. That is the same mechanism as a canal, so it
is modelled as a gate with dimensional limits — a 3.4 m coaster reaches Astrakhan
from Constanta via `volga_don`; a supramax gets `NoRouteError`. No special case
in the search.

This forced a distinction worth keeping:

**`Gate.default_open`.** When the caller declares no vessel dimensions, only gates
that essentially all dry bulk transits are available (Suez, Panama). Kiel (9.5 m),
Corinth, and the river routes stay **shut**. Defaulting them open would let an
unspecified query confidently route a laden panamax down a 3.6 m river and return
a plausible short number. Failing closed makes the caller declare a draught to
unlock the unusual route.

River distances are approximations (`distance_confidence: "approximate"`) — 550 nm
for the Volga–Don, 1,600 nm for the Volga–Baltic, ±10–15%. They are flagged as
such so they are never read as surveyed canal lengths. **Seasonal ice closure on
both is not modelled.**

## 6. What this does NOT deliver

Two acceptance criteria in spec §6 are not met. Both are stated in the build
report on every run.

### 6.1 The ±7% distance gate — now real, and what it does not cover

The spec asks for ≥40 pairs with **published** reference distances, gated at ±7%
with median |error| ≤4%. `curated/golden.json` now carries **36 pairs gated on
auditable references from NGA Pub 151** ("Distances Between Ports", 11th ed.
2001, US-government public domain — still the edition NGA distributes).
Extraction is a custom column-aware parse of the official PDF with alias
expansion, coordinate self-heal, and a great-circle filter for the book's own
typesetting splices — see `tools/routing-bakery/pub151/README.md`; distances
are Dijkstra compositions over the publication's own port/junction graph.

Current standing: calibration fitted a **global factor of 0.9912** on those 36
pairs; residual median **1.02%**, max **5.56%** — inside the spec's ±3–5%
expectation band, measured against published figures rather than asserted
against estimates.

What the gate does **not** cover, deliberately:

- **Four Baltic pairs** (diagnostic): Pub 151 routes them via the Kiel Canal,
  which the engine correctly keeps closed to undeclared tonnage, so the engine
  is systematically longer there.
- **AUNTL→CLSAI** (diagnostic): Pub 151's own composition routes via the
  Strait of Magellan (8,280 nm) — it tabulates no trans-Pacific composition;
  the engine's ~6,170 nm is the commercial reality.
- **14 pairs** at ports Pub 151 does not tabulate (Mundra, Fujairah, Tubarao,
  Hay Point, Banjarmasin, Longview WA, the Caspian set) keep
  `unverified-estimate` references — diagnostics, never gated.

`expect_via` / `expect_not_via` remains hard-gated on all 55 pairs plus 9
behavioural scenarios: flag bugs are money bugs (canal dues, war-risk AP).

### 6.2 Warm-query p95 is over budget

| budget (spec §4) | target | measured |
|---|---|---|
| cold load | <150 ms | **5 ms** ✅ |
| memory | <60 MB | **38.8 MB** ✅ |
| warm query p95 | <30 ms | **~110 ms** ❌ (p50 ~7 ms) |

The tail is long inter-ocean routes: `BRTUB→CNQDG` expands 228k of 693k cells.

This is A* theory, not a coding defect. With an admissible heuristic, every node
with `f < C*` **must** be expanded, so tie-breaking and faster arithmetic cannot
reduce the count — measured: identical 228,558 expansions before and after both.
The straight-line heuristic is weak exactly when a continent forces a 2× detour.

Three honest options, in order of preference:

1. **ALT landmarks.** Precompute exact distances from ~8 landmarks to a 1°
   sub-lattice, store quantised (~360 KB, artifact → ~730 KB, still under the
   spec's 1–3 MB), and use `max_L(d(L,t) − d(L,u)) − slack` as the heuristic. It
   is a valid lower bound and it *knows about continents*, which is what the
   straight line does not. Expect a large reduction in expansions. **This is the
   recommended next step** — it replaces contraction as the performance lever.
2. Lean on the port-pair cache the spec already mandates (§4). The measured p95
   above clears the cache before every query, which is the worst case, not the
   served case; with ~300 active ports the working set is trivial and steady-state
   latency is ~0.
3. Bidirectional A*. Sound but fiddly to keep provably optimal.

What was **not** done: inflating the heuristic (weighted A*). It would hit the
budget immediately, but it trades away optimality — and a 2% suboptimality is
indistinguishable from a 2% distance error inside a ±7% accuracy claim.

### 6.3 Smaller gaps

- **Quantisation floor on short legs.** A 0.25° cell is ~15 nm; a route under
  ~100 nm is only a handful of cells, so grid quantisation dominates the error
  budget (measured: Dover–Calais +21%). This is the resolution's inherent
  accuracy floor for short legs, not a defect to chase — the ±7% target applies
  to trading distances, and sub-100 nm hops carry essentially no freight-money
  risk. A finer grid would lift it at the cost of a larger artifact and slower
  search; not worth it for v1's use case.
- **Ad-hoc coordinate snap limit.** `{lat, lon}` endpoints may snap at most
  **45 nm** to navigable water (`MAX_SNAP_NM`, graph.ts); beyond that the engine
  throws `UnroutableOriginError` rather than inventing an overland approach
  (measured before the cap: Moscow snapped 360 nm to the Gulf of Finland and
  "shipped" to Rotterdam; the Sahara 571 nm). All baked ports snap under 20 nm,
  so port codes are unaffected — only ad-hoc coordinates are capped.
- **Zero and co-cell routes.** Identical endpoints return exactly 0 nm; two
  ports sharing one grid cell are charged at most one port approach (the
  longer), never both.
- **Great Lakes ports are absent, loudly.** Duluth, Toledo and Thunder Bay do not
  snap to navigable water at 0.25° (the Lakes barely raster; Lake Superior does
  not survive at all). The bakery **rejects** them, so a query throws
  `UnknownPortError` rather than returning a confident distance to the Atlantic
  ~400 nm away. `st_lawrence_seaway` is declared with real Seawaymax limits but
  disabled — enabling it needs a finer grid or a carved Lakes system plus Welland.
- **Corinth** is declared and disabled: the Gulf of Corinth is below raster
  resolution, and its 17.6 m beam excludes every dry-bulk class in scope.
- **Headland clipping.** Paths may clip land features smaller than one cell. The
  property test therefore gates on intrusion deeper than one cell width (~28 km)
  and merely reports 14–28 km. Measured on 5,000 sampled routes: **zero**
  crossings, 284 clips, deepest intrusion 18.3 km. v1 models no shallows
  (spec §2 non-goals).
- **Risk zone boundaries approximate JWC listed areas** for sea-mile accounting.
  They are not the JWC definitions and must not be quoted as such.

## 7. Determinism and provenance

Same artifact + same query ⇒ identical result. No wall-clock, no randomness, no
network. Every result carries `graph_version` (semver + coastline vintage) and
`distance_source: "navore-routing/v1"`; `distance_nm_raw` is always reported
beside the calibrated figure, so a consumer can see exactly what the correction
did. Calibration is fitted on the 36 Pub-151-auditable golden pairs (global
0.9912; residuals and sources are written into the artifact's `calibration`
block and the build report).

## 8. Rebuilding

```bash
npm run bake:fetch     # once — Natural Earth into data-src/ (gitignored)
npm run bake           # → artifact + tools/routing-bakery/build/build-report.md
npm run bake:dry       # verify without writing the artifact
npm run bake -- --res 0.125 --version 1.1.0
npm test               # typecheck + acceptance suite
```

A failing verification blocks the write and exits non-zero. The build report and
`build/mask.png` are the review artifacts — a land mask is not reviewable as
numbers, and a one-row latitude offset would pass every unit test while quietly
ruining every distance.
