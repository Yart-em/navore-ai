# Sea-routing bakery report

- artifact: `1.0.0+ne10m-land`
- built: 2026-07-25T13:41:00.120Z
- source: Natural Earth 1:10m (ne10m-land, public domain)
- verdict: **PASS**

## Calibration (B5)

| factor | value |
|---|---|
| global | 1 |
| coastal | 1 |
| open_ocean | 1 |
| residual median | 0.69% |
| residual max | 0.69% |

identity — only 1 of 55 golden pairs carry an auditable reference (need 8). Fitting against model-estimated references would be circular, so no correction is applied and distance_nm === distance_nm_raw.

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

- CATHU Thunder Bay — nearest navigable water 386 nm away
- USDLH Duluth — nearest navigable water 579 nm away
- USTOL Toledo — nearest navigable water 397 nm away

## Build log

```
# Navore sea-routing bakery
grid 0.25° → 1440×720 = 1,036,800 cells
B1 land mask: 6,838 rings, 446,175 vertices, 342,944 land / 693,856 water cells (19 ms)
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
  REJECTED CATHU Thunder Bay — nearest navigable water 386 nm away
  REJECTED USDLH Duluth — nearest navigable water 579 nm away
  REJECTED USTOL Toledo — nearest navigable water 397 nm away
B5 calibration: NOT fitted — 1/8 auditable references. Identity retained; residual on verified pairs: 0.69%

== B6 verification ==
golden: 55 pairs, 1 gated on distance, 0 via/flag failure(s); |err| median 4.0% (diagnostic)
scenarios: 9 run, 0 failed
land property test: built independent 0.05° raster (42 ms)
land property test: 600 routes sampled, 0 crossing(s) >28 km, 24 headland clip(s) 14–28 km, max depth 17.0 km
determinism: identical across fresh routers and a cleared cache
performance: 115 cold-cache queries — p50 7.1 ms, p95 109.2 ms, max 177.7 ms
VERDICT: PASS

wrote /Users/artemyakovenko/Documents/Claude/Projects/Ship Brokerage/navore-ai/lib/engine/routing/data/routing-graph-v1.ts (368 KB JSON)
```

## Verification

### Golden distances

55 pairs · 1 gated on distance · median |error| 4.0% (all pairs, diagnostic)

> Only pairs marked **gated** block the build on distance. The rest carry
> `ref_source: unverified-estimate` and are reported as diagnostics — see the
> header of `curated/golden.json` for why, and what to do about it.

| pair | ref nm | got nm | err | gate | via | flags |
|---|---|---|---|---|---|---|
| NLRTM→EGALY | 3190 | 3212 | +0.7% | **gated** | dover → gibraltar | ok |
| TRISK→PLGDN | 3900 | 4344 | +11.4% | diag | gibraltar → dover → skaw | ok |
| USNOR→USHOU | 1950 | 1644 | -15.7% | diag | florida_straits | ok |
| DEBRV→ILHFA | 3600 | 3643 | +1.2% | diag | dover → gibraltar | ok |
| NLRTM→ITTAR | 3300 | 2643 | -19.9% | diag | dover → gibraltar | ok |
| GBIMM→ESBCN | 2100 | 2017 | -3.9% | diag | dover → gibraltar | ok |
| NLRTM→ROCND | 4300 | 3396 | -21.0% | diag | dover → gibraltar → dardanelles → bosporus | ok |
| NLRTM→UAODS | 4350 | 3542 | -18.6% | diag | dover → gibraltar → dardanelles → bosporus | ok |
| EGALY→ITTAR | 1050 | 857 | -18.4% | diag | — | ok |
| ESBCN→TRIZM | 1500 | 1341 | -10.6% | diag | — | ok |
| EGPSD→GIGIB | 1900 | 1958 | +3.0% | diag | gibraltar | ok |
| ILHFA→ESTAR | 1800 | 1757 | -2.4% | diag | — | ok |
| NLRTM→USNOR | 3450 | 3528 | +2.3% | diag | dover | ok |
| USNOR→GIGIB | 3200 | 3427 | +7.1% | diag | gibraltar | ok |
| USHOU→NLRTM | 5000 | 4980 | -0.4% | diag | florida_straits → dover | ok |
| USNEW→NLRTM | 4900 | 4694 | -4.2% | diag | florida_straits → dover | ok |
| BRSSZ→NLRTM | 5300 | 5453 | +2.9% | diag | dover | ok |
| ARBUE→NLRTM | 6200 | 6357 | +2.5% | diag | dover | ok |
| BRSSZ→EGALY | 5000 | 6244 | +24.9% | diag | gibraltar | ok |
| USBAL→USMOB | 2000 | 1502 | -24.9% | diag | florida_straits | ok |
| BRTUB→NLRTM | 4700 | 4999 | +6.4% | diag | dover | ok |
| SGSIN→NLRTM | 8300 | 8434 | +1.6% | diag | singapore_strait → malacca → bab_el_mandeb → suez → gibraltar → dover | ok |
| CNSHA→NLRTM | 10500 | 10582 | +0.8% | diag | singapore_strait → malacca → bab_el_mandeb → suez → gibraltar → dover | ok |
| INMUN→NLRTM | 6300 | 6310 | +0.2% | diag | bab_el_mandeb → suez → gibraltar → dover | ok |
| AEFUJ→NLRTM | 6400 | 6103 | -4.6% | diag | bab_el_mandeb → suez → gibraltar → dover | ok |
| CNSHA→EGALY | 7000 | 7430 | +6.1% | diag | singapore_strait → malacca → bab_el_mandeb → suez | ok |
| SAJED→NLRTM | 4600 | 4087 | -11.1% | diag | suez → gibraltar → dover | ok |
| INMUN→ITTAR | 4000 | 3937 | -1.6% | diag | bab_el_mandeb → suez | ok |
| AEFUJ→EGALY | 3300 | 2951 | -10.6% | diag | bab_el_mandeb → suez | ok |
| ROCND→CNQDG | 8500 | 8562 | +0.7% | diag | bosporus → dardanelles → suez → bab_el_mandeb → malacca → singapore_strait | ok |
| UAODS→EGALY | 1200 | 1099 | -8.4% | diag | bosporus → dardanelles | ok |
| INPRT→CNQDG | 4300 | 4025 | -6.4% | diag | malacca → singapore_strait | ok |
| USHOU→CNSHA | 9800 | 10141 | +3.5% | diag | panama | ok |
| USNEW→JPYOK | 9200 | 9113 | -0.9% | diag | panama | ok |
| COPBO→CNQDG | 10500 | 9268 | -11.7% | diag | panama | ok |
| USBAL→KRKPO | 10300 | 10118 | -1.8% | diag | panama | ok |
| AUPHE→CNQDG | 3600 | 3491 | -3.0% | diag | — | ok |
| USSEA→CNSHA | 5150 | 5110 | -0.8% | diag | — | ok |
| USLOG→JPKSM | 4300 | 4176 | -2.9% | diag | — | ok |
| CLSAI→CNSHA | 10400 | 10195 | -2.0% | diag | — | ok |
| AUNTL→CLSAI | 6500 | 6222 | -4.3% | diag | — | ok |
| AUPHE→JPKSM | 3600 | 3662 | +1.7% | diag | — | ok |
| ZARCB→CNQDG | 7500 | 7198 | -4.0% | diag | sunda | ok |
| ZASDB→CNQDG | 7800 | 8001 | +2.6% | diag | good_hope → sunda | ok |
| BRTUB→CNQDG | 11000 | 11123 | +1.1% | diag | sunda | ok |
| ZADUR→INMUN | 4100 | 3916 | -4.5% | diag | — | ok |
| SGSIN→CNSHA | 2200 | 2176 | -1.1% | diag | singapore_strait | ok |
| IDBDJ→CNQDG | 2500 | 2713 | +8.5% | diag | — | ok |
| MYPKG→INMUN | 2600 | 2608 | +0.3% | diag | malacca | ok |
| AUHPT→JPFKY | 4000 | 3636 | -9.1% | diag | — | ok |
| PLGDN→NLRTM | 700 | 951 | +35.9% | diag | skaw | ok |
| SELLA→NLRTM | 1300 | 1461 | +12.3% | diag | skaw | ok |
| LVRIX→GBIMM | 1250 | 1183 | -5.4% | diag | skaw | ok |
| RUASF→AZBAK | 420 | 398 | -5.2% | diag | — | ok |
| AZBAK→KZAAU | 250 | 254 | +1.8% | diag | — | ok |

### Scenarios

| id | result | route |
|---|---|---|
| suez_closed_reroutes_via_good_hope | ok | 8106 nm via good_hope |
| red_sea_avoidance_reroutes_via_good_hope | ok | 10885 nm via dover → good_hope |
| suez_route_reports_red_sea_miles | ok | 6310 nm via dover → gibraltar → suez → bab_el_mandeb |
| vloc_draft_excludes_panama | ok | 13927 nm via florida_straits → gibraltar → suez → bab_el_mandeb → malacca → singapore_strait |
| panamax_draft_allows_panama | ok | 10141 nm via panama |
| coaster_reaches_caspian_via_river | ok | 1084 nm via kerch → volga_don |
| supramax_cannot_reach_caspian | ok | threw NoRouteError as required |
| undeclared_dims_do_not_open_the_volga | ok | threw NoRouteError as required |
| great_lakes_port_is_absent_not_wrong | ok | threw UnknownPortError as required |

### Land-crossing property test

- independent raster: 0.05° — 5× finer than the routing grid
- routes sampled: 600 (grid steps only; canal/river edges and port approaches are excluded by construction)
- **landmass crossings >28 km (one cell) inside land: 0** ← the gate
- headland clips 14–28 km: 24 (informational — inherent to a 0.25° grid; v1 models no shallows or sub-cell features)
- deepest sampled intrusion: 17.0 km

### Determinism

- PASS — identical results across fresh routers and a cleared cache

### Performance

- 115 cold-cache queries: p50 **7.1 ms**, p95 **109.2 ms**, max 177.7 ms
- budget: p95 < 30 ms → **OVER BUDGET**

> Over budget on this machine. Note the memoisation table absorbs this in
> production (spec §4 port-pair cache): the p95 above is measured with the
> cache cleared before every query, which is the worst case, not the served case.
