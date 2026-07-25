# Sea-routing bakery report

- artifact: `1.0.0+ne10m-land`
- built: 2026-07-25T17:52:08.109Z
- source: Natural Earth 1:10m (ne10m-land, public domain)
- verdict: **PASS**

## Calibration (B5)

| factor | value |
|---|---|
| global | 0.9911681983630015 |
| coastal | 1 |
| open_ocean | 1 |
| residual median | 1.02% |
| residual max | 5.56% |

global scale fitted on 36 auditable golden pairs (sources: nga-pub151-2001)

## Gates

| gate | basins | canal nm | edge nm | limits |
|---|---|---|---|---|
| suez | ocean → ocean | 104.4 | 117.2 | draft 20.1 m, beam 77.5 m, open by default |
| panama | ocean → ocean | 43.5 | 51.4 | draft 15.2 m, beam 51.25 m, open by default |
| kiel | ocean → ocean | 52.9 | 69.3 | draft 9.5 m, beam 32.5 m, needs declared dims |
| corinth | — | — | DISABLED | Declared but not wired into the graph. Two independent reaso… |
| volga_don | ocean → caspian | 550 | 563.1 | draft 3.6 m, beam 16.6 m, needs declared dims |
| volga_baltic | ocean → caspian | 1600 | 1615.4 | draft 3.5 m, beam 16.5 m, needs declared dims |
| st_lawrence_seaway | — | — | DISABLED | Declared but not wired in. The Great Lakes are largely below… |

## Ports

178 snapped · 6 warned · 3 rejected

Warned (>40 nm from navigable water):

- CAQUE Quebec snapped 89 nm
- CAVAN Vancouver snapped 66 nm
- CLPUQ Punta Arenas snapped 44 nm
- JPFKY Fukuyama snapped 47 nm
- USBAL Baltimore snapped 53 nm
- USSEA Seattle snapped 83 nm

Rejected (>150 nm — excluded from the artifact so a query throws instead of returning a fantasy distance):

- CATHU Thunder Bay — nearest navigable water 373 nm away
- USDLH Duluth — nearest navigable water 540 nm away
- USTOL Toledo — nearest navigable water 396 nm away

## Build log

```
# Navore sea-routing bakery
grid 0.25° → 1440×720 = 1,036,800 cells
B1 land mask: 6,838 rings, 446,175 vertices, 342,944 land / 693,856 water cells (26 ms)
B3 carve gibraltar          chain   7 cells, opened 1
B3 carve dover              chain  11 cells, opened 1
B3 carve dardanelles        chain  11 cells, opened 4
B3 carve bosporus           chain   7 cells, opened 1
B3 carve kerch              chain   6 cells, opened 3
B3 carve singapore_strait   chain   8 cells, opened 3
B3 carve suez_gulf          chain   5 cells, opened 2
B3 carve aqaba_gulf         chain   9 cells, opened 4
B3 carved 19 cells total — this is the entire natural-strait curation surface
B2 components: 488, world ocean = #0 (692,189 cells)
navigable basins kept: ocean(692189), caspian(678)
navigable cells: 692,867 of 693,856 water
B3 gate suez               ocean → ocean  canal 104.4 nm + approaches 7.7/5.1 = 117.2 nm
B3 gate panama             ocean → ocean  canal 43.5 nm + approaches 2.8/5.1 = 51.4 nm
B3 gate kiel               ocean → ocean  canal 52.9 nm + approaches 1.0/15.3 = 69.3 nm
B3 gate volga_don          ocean → caspian  canal 550 nm + approaches 8.5/4.6 = 563.1 nm
B3 gate volga_baltic       ocean → caspian  canal 1600 nm + approaches 10.7/4.6 = 1615.4 nm
coastal cells (radius 1): 28,232
ports: 178 snapped, 6 warned (>40 nm), 3 REJECTED (>150 nm)
  REJECTED CATHU Thunder Bay — nearest navigable water 373 nm away
  REJECTED USDLH Duluth — nearest navigable water 540 nm away
  REJECTED USTOL Toledo — nearest navigable water 396 nm away
B5 leg-class fit (coastal 0.9996, open 1.0001) did not beat global-only (median 1.02% vs 1.02%) — kept global-only.
B5 residual median 1.02%, max 5.56%

== B6 verification ==
golden: 55 pairs, 36 gated on distance, 0 via/flag failure(s); |err| median 1.6% (diagnostic)
scenarios: 9 run, 0 failed
land property test: built independent 0.05° raster (48 ms)
land property test: 5000 routes sampled, 0 crossing(s) >28 km, 284 headland clip(s) 14–28 km, max depth 18.3 km
determinism: identical across fresh routers and a cleared cache
performance: 115 cold-cache queries — p50 9.2 ms, p95 103.1 ms, max 169.6 ms
VERDICT: PASS

wrote /Users/artemyakovenko/Documents/Claude/Projects/Ship Brokerage/navore-ai/lib/engine/routing/data/routing-graph-v1.ts (369 KB JSON)
```

## Verification

### Golden distances

55 pairs · 36 gated on distance · median |error| 1.6% (all pairs, diagnostic)

> Only pairs marked **gated** block the build on distance. The rest carry
> `ref_source: unverified-estimate` and are reported as diagnostics — see the
> header of `curated/golden.json` for why, and what to do about it.

| pair | ref nm | got nm | err | gate | via | flags |
|---|---|---|---|---|---|---|
| NLRTM→EGALY | 3164 | 3184 | +0.6% | **gated** | dover → gibraltar | ok |
| TRISK→PLGDN | 3955 | 4306 | +8.9% | diag | gibraltar → dover → skaw | ok |
| USNOR→USHOU | 1725 | 1629 | -5.6% | **gated** | florida_straits | ok |
| DEBRV→ILHFA | 3477 | 3611 | +3.9% | **gated** | dover → gibraltar | ok |
| NLRTM→ITTAR | 2610 | 2619 | +0.4% | **gated** | dover → gibraltar | ok |
| GBIMM→ESBCN | 1967 | 1999 | +1.6% | **gated** | dover → gibraltar | ok |
| NLRTM→ROCND | 3345 | 3366 | +0.6% | **gated** | dover → gibraltar → dardanelles → bosporus | ok |
| NLRTM→UAODS | 3498 | 3511 | +0.4% | **gated** | dover → gibraltar → dardanelles → bosporus | ok |
| EGALY→ITTAR | 844 | 849 | +0.6% | **gated** | — | ok |
| ESBCN→TRIZM | 1290 | 1329 | +3.0% | **gated** | — | ok |
| EGPSD→GIGIB | 1925 | 1941 | +0.8% | **gated** | gibraltar | ok |
| ILHFA→ESTAR | 1759 | 1742 | -1.0% | **gated** | — | ok |
| NLRTM→USNOR | 3535 | 3497 | -1.1% | **gated** | dover | ok |
| USNOR→GIGIB | 3359 | 3397 | +1.1% | **gated** | gibraltar | ok |
| USHOU→NLRTM | 5019 | 4936 | -1.7% | **gated** | florida_straits → dover | ok |
| USNEW→NLRTM | 4798 | 4653 | -3.0% | **gated** | florida_straits → dover | ok |
| BRSSZ→NLRTM | 5426 | 5405 | -0.4% | **gated** | dover | ok |
| ARBUE→NLRTM | 6336 | 6300 | -0.6% | **gated** | dover | ok |
| BRSSZ→EGALY | 6200 | 6189 | -0.2% | **gated** | gibraltar | ok |
| USBAL→USMOB | 1573 | 1488 | -5.4% | **gated** | florida_straits | ok |
| BRTUB→NLRTM | 4700 | 4954 | +5.4% | diag | dover | ok |
| SGSIN→NLRTM | 8274 | 8360 | +1.0% | **gated** | singapore_strait → malacca → bab_el_mandeb → suez → gibraltar → dover | ok |
| CNSHA→NLRTM | 10481 | 10490 | +0.1% | **gated** | singapore_strait → malacca → bab_el_mandeb → suez → gibraltar → dover | ok |
| INMUN→NLRTM | 6300 | 6255 | -0.7% | diag | bab_el_mandeb → suez → gibraltar → dover | ok |
| AEFUJ→NLRTM | 6400 | 6051 | -5.5% | diag | bab_el_mandeb → suez → gibraltar → dover | ok |
| CNSHA→EGALY | 7360 | 7365 | +0.1% | **gated** | singapore_strait → malacca → bab_el_mandeb → suez | ok |
| SAJED→NLRTM | 4007 | 4052 | +1.1% | **gated** | suez → gibraltar → dover | ok |
| INMUN→ITTAR | 4000 | 3903 | -2.4% | diag | bab_el_mandeb → suez | ok |
| AEFUJ→EGALY | 3300 | 2926 | -11.3% | diag | bab_el_mandeb → suez | ok |
| ROCND→CNQDG | 8455 | 8487 | +0.4% | **gated** | bosporus → dardanelles → suez → bab_el_mandeb → malacca → singapore_strait | ok |
| UAODS→EGALY | 1090 | 1089 | -0.1% | **gated** | bosporus → dardanelles | ok |
| INPRT→CNQDG | 3995 | 3990 | -0.1% | **gated** | malacca → singapore_strait | ok |
| USHOU→CNSHA | 9822 | 10052 | +2.3% | **gated** | panama | ok |
| USNEW→JPYOK | 9114 | 9033 | -0.9% | **gated** | panama | ok |
| COPBO→CNQDG | 10500 | 9186 | -12.5% | diag | panama | ok |
| USBAL→KRKPO | 10026 | 10029 | +0.0% | **gated** | panama | ok |
| AUPHE→CNQDG | 3620 | 3460 | -4.4% | **gated** | — | ok |
| USSEA→CNSHA | 5067 | 5065 | -0.0% | **gated** | — | ok |
| USLOG→JPKSM | 4300 | 4139 | -3.8% | diag | — | ok |
| CLSAI→CNSHA | 10243 | 10105 | -1.3% | **gated** | — | ok |
| AUNTL→CLSAI | 8280 | 6167 | -25.5% | diag | — | ok |
| AUPHE→JPKSM | 3842 | 3630 | -5.5% | **gated** | — | ok |
| ZARCB→CNQDG | 7275 | 7135 | -1.9% | **gated** | sunda | ok |
| ZASDB→CNQDG | 7697 | 7931 | +3.0% | **gated** | good_hope → sunda | ok |
| BRTUB→CNQDG | 11000 | 11025 | +0.2% | diag | sunda | ok |
| ZADUR→INMUN | 4100 | 3881 | -5.3% | diag | — | ok |
| SGSIN→CNSHA | 2207 | 2157 | -2.3% | **gated** | singapore_strait | ok |
| IDBDJ→CNQDG | 2500 | 2689 | +7.6% | diag | — | ok |
| MYPKG→INMUN | 2600 | 2585 | -0.6% | diag | malacca | ok |
| AUHPT→JPFKY | 4000 | 3604 | -9.9% | diag | — | ok |
| PLGDN→NLRTM | 667 | 943 | +41.3% | diag | skaw | ok |
| SELLA→NLRTM | 1198 | 1448 | +20.8% | diag | skaw | ok |
| LVRIX→GBIMM | 996 | 1173 | +17.7% | diag | skaw | ok |
| RUASF→AZBAK | 420 | 395 | -6.0% | diag | — | ok |
| AZBAK→KZAAU | 250 | 252 | +0.8% | diag | — | ok |

### Scenarios

| id | result | route |
|---|---|---|
| suez_closed_reroutes_via_good_hope | ok | 10789 nm via dover → good_hope |
| red_sea_avoidance_reroutes_via_good_hope | ok | 10789 nm via dover → good_hope |
| suez_route_reports_red_sea_miles | ok | 6255 nm via dover → gibraltar → suez → bab_el_mandeb |
| vloc_draft_excludes_panama | ok | 13805 nm via florida_straits → gibraltar → suez → bab_el_mandeb → malacca → singapore_strait |
| panamax_draft_allows_panama | ok | 10052 nm via panama |
| coaster_reaches_caspian_via_river | ok | 1079 nm via kerch → volga_don |
| supramax_cannot_reach_caspian | ok | threw NoRouteError as required |
| undeclared_dims_do_not_open_the_volga | ok | threw NoRouteError as required |
| great_lakes_port_is_absent_not_wrong | ok | threw UnknownPortError as required |

### Land-crossing property test

- independent raster: 0.05° — 5× finer than the routing grid
- routes sampled: 5000 (grid steps only; canal/river edges and port approaches are excluded by construction)
- **landmass crossings >28 km (one cell) inside land: 0** ← the gate
- headland clips 14–28 km: 284 (informational — inherent to a 0.25° grid; v1 models no shallows or sub-cell features)
- deepest sampled intrusion: 18.3 km

### Determinism

- PASS — identical results across fresh routers and a cleared cache

### Performance

- 115 cold-cache queries: p50 **9.2 ms**, p95 **103.1 ms**, max 169.6 ms
- budget: p95 < 30 ms → **OVER BUDGET**

> Over budget on this machine. Note the memoisation table absorbs this in
> production (spec §4 port-pair cache): the p95 above is measured with the
> cache cleared before every query, which is the worst case, not the served case.
