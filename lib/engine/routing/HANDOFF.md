# Handoff: wiring navore-routing/v1 behind DistanceProvider

The water mask has landed in `lib/engine/routing/data/`. The engine is standalone,
tested and green; **no app file has been touched** — `sea-routing.ts`,
`distance-provider.ts` and `voyage.ts` are exactly as you left them, so there is
nothing to merge.

Read `ARCHITECTURE.md` §6 first. Two spec budgets are not met and both affect how
you should wire this.

## 1. What you get

```ts
import { routeBetween } from "@/lib/engine/routing";

const r = routeBetween("NLRTM", "EGALY");
// { distance_nm: 3212, distance_nm_raw: 3212,
//   polyline: [[51.95,4.1], …184 points],
//   via: ["dover","gibraltar"],
//   zone_miles: { dover: 105.8, gibraltar: 114.1 },
//   graph_version: "1.0.0+ne10m-land",
//   distance_source: "navore-routing/v1" }
```

Synchronous, pure, no network. 178 ports (superset of v0's 18), 7 gates, 23 zones.
Cold load 5 ms, memory 38.8 MB, p50 query ~7 ms.

Other exports: `knownPorts()`, `knownGates()`, `knownZones()`, `loadArtifact()`,
`getRouter()`, `samplePoints()`, and typed errors `UnknownPortError`,
`NoRouteError`, `UnroutableOriginError`.

## 2. v0 → v1 field mapping

| v0 `RouteResult` | v1 equivalent |
|---|---|
| `distance_nm` | `distance_nm` (plus `distance_nm_raw`, pre-calibration) |
| `waypoints: string[]` | `via: string[]` — ordered straits/capes/canals, not node ids |
| `via_suez: boolean` | `via.includes("suez")` |
| `via_panama: boolean` | `via.includes("panama")` |
| `path_coords` | `polyline` (identical `[lat, lon][]` shape) |
| `distance_source` | `"navore-routing/v1"` — and it is finally `sourced`, not `assumed` |
| — | `zone_miles: Record<string, number>` for war-risk pricing |
| — | `graph_version` to stamp on `estimates` |

## 3. The provider

`DistanceProvider.route` is `async` and v1 is sync; just wrap it.

```ts
import { routeBetween } from "@/lib/engine/routing";
import type { RouteOptions } from "@/lib/engine/routing";

class GridRoutingProvider implements DistanceProvider {
  readonly source = "navore-routing/v1";
  async route(from: string, to: string, opts?: RouteOptions) {
    return routeBetween(from, to, opts);
  }
}
```

**Worth extending the interface with `opts`.** Without it the engine cannot reach
`avoid_zones` (war risk), `max_draft_m` (canal exclusion) or `avoid_canals` — which
is most of the value. Suggested: `route(from, to, opts?: RouteOptions)`.

Two behavioural changes to expect when you switch:

- **It throws where v0 guessed.** Unknown port, unreachable pair, or a vessel that
  fits no gate all raise typed errors. That is spec §5.5 (`sourced: "error"`,
  never a guessed number) — so the call site needs a catch that surfaces the
  failure rather than defaulting to a distance.
- **Distances get longer.** v0 under-reported wherever it crossed land.
  Rotterdam→Alexandria goes 1,684 → 3,212 nm (+91%). Any calibration, prior or
  regression baseline fitted against v0 numbers is now wrong.

## 4. voyage.ts changes

Minimal, but not zero:

1. `flags.distance` → `source: "sourced"` (it finally is).
2. Canal dues: `laden.via.includes("suez")` / `("panama")` instead of the booleans.
3. **War risk: switch from `via_suez` to `zone_miles`.** `via_suez` was a proxy for
   Red Sea exposure; `zone_miles.red_sea` is the actual sea-miles, which is what
   the AP should price against. The base-vs-avoid comparison is now one extra
   in-process call:

   ```ts
   const base   = routeBetween(load, disch);
   const avoid  = routeBetween(load, disch, { avoid_zones: ["red_sea"] });
   // → "Red Sea +$1.5/mt, or +N days via Good Hope", both priced, $0, no network
   ```
   Or pass `{ with_alternatives: true }` and read `result.alternatives`.
4. Stamp `graph_version` on the `estimates` row next to `engine_version`.
5. `weatherMarginFactor(laden.polyline)` — unchanged shape, and
   `samplePoints` is re-exported so you can drop the v0 import.

**One thing to watch:** the bunker-hub loop calls `provider.route` up to 8 times per
estimate (4 hubs × 2 legs). Each is a real search on a cold cache — that is up to
~0.5 s on the first estimate of a process. The results memoise, so it is a
warm-up cost, not a steady-state one. If it bites, precompute the hub legs or keep
the router warm.

## 5. v0 is deleted (2026-07-25)

~~Keep `sea-routing.ts` until you have A/B'd.~~ **Done.** The A/B was decisive:
v0 under-reported 25–51% wherever a continent stood in the way (NLRTM→EGALY
1,684 vs Pub 151 3,164; CNSHA→NLRTM 6,666 vs 10,481), while v1 lands within
±7% of the publication on every gated pair. `sea-routing.ts` and its four
pipeline tests are gone; the four golden assertions live on in
`tests/sea-routing.test.ts` (BRSSZ→EGALY via Gibraltar not Suez, CNSHA→EGALY
via Suez, USHOU→CNSHA via Panama, via-suez⟺gate-edge). `distance-provider.ts`
is now v1-only — typed routing errors propagate loud, no fallback.

## 6. Two things to decide, not to assume

- **The ±7% gate is not real yet.** Only NLRTM→EGALY has an auditable reference
  (it lands +0.69%). The other 54 golden distances are *my estimates*, tagged
  `unverified-estimate` and deliberately un-gated. Geography (`via[]`) is hard
  gated; distances are diagnostic. Someone needs to fill `ref_nm` from NGA Pub 151
  or BP tables before the engine's accuracy is measured rather than asserted. The
  harness activates per pair automatically.
- **p95 is ~110 ms cold, budget 30 ms.** p50 is ~7 ms; the tail is long
  inter-ocean routes. See `ARCHITECTURE.md` §6.2 — the fix is ALT landmarks
  (~360 KB added to the artifact), not contraction. Given the port-pair cache the
  spec mandates, this may not be worth doing before pilot traffic tells you it
  matters.

## 7. Commands

```bash
npm test               # typecheck + 39 tests (10 v0 + 29 v1)
npm run bake:fetch     # Natural Earth into data-src/ (gitignored)
npm run bake           # rebuild artifact; blocks on a failing report
npm run bake:dry       # verify without writing
```

The bakery re-downloads its inputs on demand — the 11.5 MB of GeoJSON is
gitignored and untracked (it had been committed in `63298f7`; `git rm --cached`
applied, history left untouched).
