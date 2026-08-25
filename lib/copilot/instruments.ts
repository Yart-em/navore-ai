/**
 * X43.2.3 — THE MISSING INSTRUMENTS.
 *
 * "Instrument granularity is plan granularity (X14.1c): if the seat cannot
 * name it as a call, it cannot want it — which is why these are a
 * precondition, not a nicety." The circle machinery, the risk gate and the
 * re-poll rule were all real but reachable ONLY by worker paths the chat lane
 * could not drive, so the reasoning seat had no way to commission them.
 *
 * All read/engine class, all RLS-scoped, all stage-outcome-persisted by the
 * runner like every other capability. No model call lives here.
 */
import { z } from "zod";
import type { Capability, CapabilityContext, CapabilityResult } from "@/lib/copilot/registry";
import { orderRiskLegs, runRiskGate, loadRiskAreas } from "@/lib/engine/matching/risk-gates";
import { groupKeysForImos } from "@/lib/companies/groups";
import { walkAreaPresence } from "@/lib/ais/history";
import { readReachBasins } from "@/lib/ais/isochrone";

/**
 * X43.2.1 — the priced catalog: what another pass actually costs.
 *
 * X51.6 reframed the unit. Datalastic is FREE IN MONEY: its price is minutes
 * and a concurrency ceiling, and the desk's scarce resource before the laycan
 * is time. Real money is BetterContact enrichment and tokens. Pricing an AIS
 * sweep in dollars taught the seat to hoard the wrong thing — and the thing it
 * should hoard is the hour it does not have.
 */
export const INSTRUMENT_PRICES: Record<string, string> = {
  commission_sweep: "free in money; PRICED IN MINUTES — ~1 vendor call per tile against a concurrency ceiling. A monitoring circle is tens of tiles (minutes), a census hundreds (the better part of an hour). A census you did not need is an hour you do not have.",
  sweep_basin: "free in money; PRICED IN MINUTES — ~1 call per point. Monitoring = 1 point per circle (seconds); census = every tile of every circle; a circle's points ≈ the vessel records returned, capped 500/call, so a dense basin census is hundreds of calls and a long wait.",
  board_read: "free, instant — a database read of the lane's persisted board. Aim the slow calls with this one.",
  reachability_readout: "free, instant — geometry already held. Read BEFORE buying any geography.",
  ais_repoll: "free in money; ~1 call per hull against the concurrency ceiling — seconds for a shortlist, minutes for a basin. Cheap enough that a stale fix deciding a board is the expensive option.",
  vessel_history_window: "free in money; THE SLOWEST INSTRUMENT — months × vessels, one-month cap per request (X23.5). A 12-month check is ~12 calls for ONE hull. Fires last, on the post-behavioural shortlist only.",
  run_risk_gate: "the history walk's minutes across the shortlist — the slowest thing in the flow (X43.4b.2). The X44.11 ledger caps it: a month already covered is never re-walked.",
  propose_risk_area: "free, instant — a proposed risk_areas row for desk review; the gate may run against it labelled.",
};

async function orderRow(ctx: CapabilityContext, orderId: string) {
  const { data, error } = await ctx.db
    .from("cargo_orders")
    .select("id, load_port, disch_port, laycan_from, laycan_to, terms, load_lat, load_lon, disch_lat, disch_lon, reach_radius_nm, reach_basins, sweep_log")
    .eq("id", orderId).eq("tenant_id", ctx.tenantId).maybeSingle();
  if (error) throw new Error(`order read: ${error.message}`);
  return data as Record<string, unknown> | null;
}

/* ── reachability_readout ─────────────────────────────────────────────── */

const reachability_readout: Capability = {
  name: "reachability_readout",
  class: "read",
  freshnessHours: 6,
  description:
    "the order's search space: reach radius, sail-time bands, per-class ballast overlay. Read BEFORE planning a sweep.",
  // order_id resolves from the thread's linked refs when omitted — P_PLAN now
  // TELLS the planner to omit thread-known ids, so EVERY order-scoped
  // capability must honour the omission (trace 7: this one did not)
  input: z.object({ order_id: z.string().uuid().nullish() }),
  handler: async (args, ctx): Promise<CapabilityResult> => {
    const a = args as { order_id?: string | null };
    const roId = a.order_id ?? ctx.linkedRefs?.cargo_order_id ?? null;
    if (!roId) return { summary: "no order — none in the args and none on the thread's linked refs", payload: {}, evidence_refs: [], gaps: ["pass order_id or link the thread"] };
    a.order_id = roId;
    const o = await orderRow(ctx, roId);
    if (!o) return { summary: "no such cargo order for this desk", payload: {}, evidence_refs: [], gaps: ["the order id does not resolve — nothing to read a cone from"] };
    const radius = (o.reach_radius_nm as number | null) ?? null;
    // X49.2: the basin-budget isochrone when the order carries a complete
    // set — the sweep set the commission actually tiles; the bare radius is
    // the named radial fallback
    const reachBasins = readReachBasins(o.reach_basins);
    const sweep = (o.sweep_log ?? {}) as Record<string, unknown>;
    const coverage = typeof sweep.coverage_pct === "number" ? sweep.coverage_pct : null;
    const gaps: string[] = [];
    if (radius == null && reachBasins == null) gaps.push("reach_radius_nm is null on this order — the circle was never computed, so geography cannot bound the search yet");
    if (radius != null && reachBasins == null) gaps.push("no complete reach_basins set on this order — capture runs the LEGACY radial circle (named fallback, X49.2; the next commission slice computes the isochrone)");
    if (coverage == null) gaps.push("no sweep coverage recorded — the circle has never been tiled; a pool built now is what the DB happened to hold, not what is there");
    else if (coverage < 100) gaps.push(`the circle is only ${coverage}% swept — an unswept arc is unlooked-at, NOT empty (X42.34)`);
    // X43.4.2: bands, not one radius. The bands are read-outs over the same
    // number — the routed cone upgrade rides the engine, never this readout.
    const bands = radius == null ? [] : [
      { band: "0–3 d", nm: Math.round(radius * 0.25), note: "prompt — can sit on the laycan without burning days" },
      { band: "3–7 d", nm: Math.round(radius * 0.6), note: "the working ring for a normal laycan" },
      { band: "7 d–edge", nm: Math.round(radius), note: "the economic edge — worth buying only if the freight carries the ballast" },
    ];
    return {
      summary:
        reachBasins
          ? `reach isochrone (X49.2): ${reachBasins.length} basin circle(s) — ${reachBasins.map((b) => `${b.basin} ${b.radius_nm} nm (remaining ${b.remaining_budget_nm.toLocaleString()} nm${b.via.length ? `, via ${b.via.join("→")}` : ""})`).join("; ")}${coverage != null ? `, ${coverage}% swept` : ", never swept"}`
          : `reach ${radius ?? "unknown"} nm${coverage != null ? `, ${coverage}% swept` : ", never swept"}` +
            (bands.length ? ` — bands ${bands.map((b) => `${b.band}=${b.nm}nm`).join(", ")}` : ""),
      payload: { order_id: a.order_id, reach_radius_nm: radius, reach_basins: reachBasins, coverage_pct: coverage, bands, sweep_log: sweep },
      evidence_refs: [String(a.order_id)],
      gaps,
    };
  },
};

/* ── commission_sweep ─────────────────────────────────────────────────── */

const commission_sweep: Capability = {
  name: "commission_sweep",
  class: "engine",
  freshnessHours: 1,
  description:
    "buy geography: tile the order's circle. monitoring=working ring, census=whole cone. Use when coverage <100% or a " +
    "laycan window needs MORE SEARCH SPACE rather than another poll. Priced.",
  input: z.object({
    /** optional — resolves from the thread's linked cargo_order_id when
     *  omitted. The first live turn-trace showed the planner writing the
     *  literal placeholder "<from cargo_search outcome held in thread>":
     *  a plan CANNOT chain one call's output into another's args, so the
     *  context supplies the id instead of the model inventing one. */
    order_id: z.string().uuid().nullish(),
    mode: z.enum(["monitoring", "census"]).default("monitoring"),
  }),
  handler: async (args, ctx): Promise<CapabilityResult> => {
    const a = args as { order_id?: string | null; mode: "monitoring" | "census" };
    const orderId = a.order_id ?? ctx.linkedRefs?.cargo_order_id ?? null;
    if (!orderId) {
      return { summary: "no order to sweep — no order_id in the args and none on the thread's linked refs", payload: {}, evidence_refs: [], gaps: ["link the thread to a cargo order or pass order_id"] };
    }
    a.order_id = orderId;
    const o = await orderRow(ctx, orderId);
    if (!o) return { summary: "no such cargo order for this desk", payload: {}, evidence_refs: [], gaps: ["the order id does not resolve"] };
    const before = ((o.sweep_log ?? {}) as Record<string, unknown>).coverage_pct;
    const secret = process.env.INGEST_WEBHOOK_SECRET;
    const origin = process.env.APP_ORIGIN;
    if (!secret || !origin) {
      return {
        summary: `sweep NOT commissioned — ${!secret ? "INGEST_WEBHOOK_SECRET" : "APP_ORIGIN"} not configured`,
        payload: { order_id: a.order_id, mode: a.mode, dispatched: false },
        evidence_refs: [],
        gaps: ["the sweep could not be commissioned from here; the circle stays at its current coverage and the pool is what the DB holds"],
      };
    }
    let dispatched = false; let detail = "";
    try {
      const res = await fetch(`${origin}/api/workers/ais-sweep`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-ingest-secret": secret },
        body: JSON.stringify({ order_id: a.order_id, mode: a.mode }),
        signal: AbortSignal.timeout(5_000),
      });
      dispatched = true; detail = `http ${res.status}`;
    } catch (e) {
      const timeout = /abort|timeout/i.test((e as Error).name + " " + (e as Error).message);
      dispatched = timeout; detail = timeout ? "dispatch confirmed by timeout — the sweep self-chains untethered" : (e as Error).message.slice(0, 160);
    }
    return {
      summary: `${a.mode} sweep ${dispatched ? "commissioned" : "FAILED"} on the order's circle (${detail}); coverage before ${before ?? "unknown"}%`,
      payload: { order_id: a.order_id, mode: a.mode, dispatched, detail, coverage_before_pct: before ?? null, price: INSTRUMENT_PRICES.commission_sweep },
      evidence_refs: [String(a.order_id)],
      gaps: dispatched
        ? ["the sweep self-chains — coverage rises over the following minutes; re-read the reachability readout before judging the pool complete"]
        : [`the sweep was not commissioned (${detail}) — treat the circle as under-swept`],
    };
  },
};

/* ── sweep_basin (X14.1c) ─────────────────────────────────────────────── */

const sweep_basin: Capability = {
  name: "sweep_basin",
  class: "engine",
  freshnessHours: 1,
  description:
    "buy geography BY BASIN NAME — the doctrine circles (sweep_geometry), not an order's circle: 'danube', 'east med', " +
    "a chokepoint. monitoring = the cheap rotation (ONE point per circle per call, the day-rotation walking the tiles); " +
    "census = the complete hex cover of every resolved circle. COST MATH: ~1 vendor call per point; a circle's points = " +
    "its tile count; per-circle points ≈ the vessel records returned, capped 500/call — a dense circle truncates at the " +
    "cap, so a hot-basin census is hundreds of calls. For an ORDER's own circle use commission_sweep instead.",
  input: z.object({
    basin: z.string().min(1),
    mode: z.enum(["monitoring", "census"]).default("monitoring"),
  }),
  handler: async (args, ctx): Promise<CapabilityResult> => {
    const a = args as { basin: string; mode: "monitoring" | "census" };
    // Resolve FIRST, on the read plane — a bogus basin is a named refusal and
    // NOTHING is commissioned (never a silent empty sweep, X14.1c).
    const { basinCircles, circleTiles } = await import("@/lib/ais/sweep");
    const { rows, matched, known } = await basinCircles(ctx.db, a.basin);
    if (!rows.length) {
      return {
        summary:
          `NO basin "${a.basin}" — nothing commissioned. ` +
          (known.length ? `Known circles: ${known.slice(0, 10).join("; ")}${known.length > 10 ? ` (+${known.length - 10} more)` : ""}` : "sweep_geometry has NO enabled rows — the sweep's only source is empty"),
        payload: { resolved: false, basin: a.basin, mode: a.mode, known },
        evidence_refs: [],
        gaps: [`"${a.basin}" resolves to no doctrine circle — the refusal is named and NO sweep was commissioned; an unknown basin is not an empty basin`],
      };
    }
    const circles = rows.map((r) => ({ key: r.key, label: r.label, radius_nm: r.radius_nm, points: circleTiles(r).length }));
    const censusPoints = circles.reduce((s, c) => s + c.points, 0);
    const estimate = a.mode === "census" ? censusPoints : circles.length;
    const secret = process.env.INGEST_WEBHOOK_SECRET;
    const origin = process.env.APP_ORIGIN;
    if (!secret || !origin) {
      return {
        summary: `basin sweep NOT commissioned — ${!secret ? "INGEST_WEBHOOK_SECRET" : "APP_ORIGIN"} not configured`,
        payload: { resolved: true, matched, basin: a.basin, mode: a.mode, circles, dispatched: false },
        evidence_refs: circles.map((c) => c.key),
        gaps: ["the basin resolved but the sweep could not be commissioned from here — the circles stay at their current freshness"],
      };
    }
    let dispatched = false; let detail = "";
    try {
      const res = await fetch(`${origin}/api/workers/ais-sweep`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-ingest-secret": secret },
        body: JSON.stringify({ basin: a.basin, mode: a.mode }),
        signal: AbortSignal.timeout(5_000),
      });
      dispatched = true; detail = `http ${res.status}`;
    } catch (e) {
      const timeout = /abort|timeout/i.test((e as Error).name + " " + (e as Error).message);
      dispatched = timeout; detail = timeout ? "dispatch confirmed by timeout — the basin sweep runs untethered" : (e as Error).message.slice(0, 160);
    }
    return {
      summary:
        `${a.mode} basin sweep ${dispatched ? "commissioned" : "FAILED"}: "${a.basin}" → ${rows.length} circle(s) ` +
        `(${circles.map((c) => `${c.key} ${c.points}pt`).join(", ")}) — ~${estimate} vendor call(s) this mode; ${detail}`,
      payload: {
        resolved: true, matched, basin: a.basin, mode: a.mode, circles,
        points_estimate: estimate, census_points: censusPoints,
        dispatched, detail, price: INSTRUMENT_PRICES.sweep_basin,
      },
      evidence_refs: circles.map((c) => c.key),
      gaps: dispatched
        ? [`the sweep stamps the doctrine rows fresh as it runs — re-read basin_fleet_read for who the basin is holding before judging the book thin`]
        : [`the sweep was not commissioned (${detail}) — treat the basin's book as stale`],
    };
  },
};

/* ── ais_repoll ───────────────────────────────────────────────────────── */

const ais_repoll: Capability = {
  name: "ais_repoll",
  class: "engine",
  freshnessHours: 0,
  description:
    "one FRESH pro-tier poll (position+draught+destination) for named hulls. Use when trim/state is ambiguous and a " +
    "live draught would settle it. PRICED: 1 call per hull. Stored rows carry a draught ~0.5% of the time.",
  input: z.object({ imos: z.array(z.number().int().positive()).min(1).max(40) }),
  handler: async (args, ctx): Promise<CapabilityResult> => {
    const a = args as { imos: number[] };
    // A LIVE poll, not a table read. The first cut of this handler selected
    // from vessel_positions and called the result "fresh" — live data says
    // draught_m is populated on 95 of 18,109 stored rows, so the instrument
    // would have reported a priced fresh poll and handed back a stale row
    // without the one field it exists to fetch.
    let fixes: { imo: number; draught_m: number | null; observed_at: string | null; destination_text: string | null; speed_kn: number | null }[] = [];
    let polled = false;
    let note = "";
    try {
      const { DatalasticProvider, AisNotConfigured } = await import("@/lib/ais/provider");
      try {
        const provider = new DatalasticProvider();
        const batch = await provider.latestPositions(a.imos, { pro: true });
        polled = true;
        fixes = batch.fixes.map((f) => ({
          imo: f.imo,
          draught_m: f.draughtM ?? null,
          observed_at: f.observedAt ?? null,
          destination_text: f.destinationText ?? null,
          speed_kn: f.speedKn ?? null,
        }));
      } catch (e) {
        if (e instanceof AisNotConfigured) note = "DATALASTIC_API_KEY not configured — no live poll was made";
        else note = `the vendor poll failed: ${(e as Error).message.slice(0, 160)}`;
      }
    } catch {
      note = "the AIS provider could not be loaded in this runtime";
    }

    if (!polled) {
      // Fall back to the STORED position, labelled as stored — never as fresh.
      const { data, error } = await ctx.db
        .from("vessel_positions")
        .select("imo, lat, lon, speed_kn, draught_m, destination_text, observed_at")
        .in("imo", a.imos)
        .order("observed_at", { ascending: false })
        .limit(a.imos.length * 4);
      if (error) throw new Error(`position read: ${error.message}`);
      const latest = new Map<number, Record<string, unknown>>();
      for (const r of (data ?? []) as Record<string, unknown>[]) {
        const imo = Number(r.imo);
        if (!latest.has(imo)) latest.set(imo, r);
      }
      const withDraught = [...latest.values()].filter((r) => r.draught_m != null).length;
      return {
        summary: `NO fresh poll (${note}) — falling back to ${latest.size} STORED position(s), ${withDraught} carrying a draught`,
        payload: { fresh: false, reason: note, positions: [...latest.values()], price: "none — nothing was bought" },
        evidence_refs: a.imos.map(String),
        gaps: [
          `this is NOT a fresh poll (${note}) — the positions are whatever the table last stored, and a stale draught cannot settle a trim question`,
          ...(withDraught < latest.size ? [`${latest.size - withDraught} of ${latest.size} stored position(s) carry no draught at all`] : []),
        ],
      };
    }

    const missing = a.imos.filter((i) => !fixes.some((f) => f.imo === i));
    const noDraught = fixes.filter((f) => f.draught_m == null).map((f) => f.imo);
    return {
      summary: `fresh pro poll: ${fixes.length} of ${a.imos.length} hull(s) answered${noDraught.length ? `, ${noDraught.length} without a draught` : ""}`,
      payload: { fresh: true, positions: fixes, missing, price: INSTRUMENT_PRICES.ais_repoll },
      evidence_refs: a.imos.map(String),
      gaps: [
        ...(missing.length ? [`${missing.length} hull(s) returned no fix — absence of a fix is not evidence of absence; they stay unresolved and named`] : []),
        ...(noDraught.length ? [`${noDraught.length} hull(s) answered without a draught — the trim question stays open for them, and a re-poll will not fix it`] : []),
      ],
    };
  },
};

/* ── vessel_history_window ────────────────────────────────────────────── */

const vessel_history_window: Capability = {
  name: "vessel_history_window",
  class: "engine",
  freshnessHours: 24,
  description:
    "a hull's track over N months — discharge-vs-arrival, and area-willingness evidence. PRICED ~1 credit/vessel-day, " +
    "one-month cap per request (12 months ≈ 12 calls). Spend on the smallest set that answers the question.",
  input: z.object({
    imo: z.number().int().positive(),
    months: z.number().int().min(1).max(24).default(12),
  }),
  handler: async (args, ctx): Promise<CapabilityResult> => {
    const a = args as { imo: number; months: number };
    const since = new Date(ctx.now.getTime() - a.months * 30 * 86_400_000).toISOString();
    const { data, error } = await ctx.db
      .from("vessel_positions")
      .select("imo, lat, lon, speed_kn, observed_at")
      .eq("imo", a.imo).gte("observed_at", since)
      .order("observed_at", { ascending: false }).limit(2000);
    if (error) throw new Error(`history read: ${error.message}`);
    const rows = (data ?? []) as Record<string, unknown>[];
    return {
      summary: `${rows.length} stored position(s) for IMO ${a.imo} over ${a.months} month(s)`,
      payload: { imo: a.imo, months: a.months, positions: rows, price: INSTRUMENT_PRICES.vessel_history_window },
      evidence_refs: [String(a.imo)],
      gaps: rows.length === 0
        ? [`no stored track for IMO ${a.imo} in ${a.months} months — the window is empty, which is not the same as the hull never having been there`]
        : [],
    };
  },
};

/* ── run_risk_gate ────────────────────────────────────────────────────── */

const run_risk_gate: Capability = {
  name: "run_risk_gate",
  class: "engine",
  freshnessHours: 24,
  description:
    "willingness gate for a high-risk area: qualify by OBSERVED track, fleet-mate inheritance via current controller. " +
    "Fire LAST on the post-behavioural shortlist only — most expensive instrument in the flow. Unproven hulls leave " +
    "the outreach list but stay visible in the drops.",
  input: z.object({
    /** resolves from the thread's linked cargo_order_id when omitted (trace 5:
     *  the seat wrote an invalid placeholder here too) */
    order_id: z.string().uuid().nullish(),
    area: z.string(),
    window_months: z.number().int().min(1).max(24).default(12),
    candidates: z.array(z.object({
      imo: z.number().int().positive(),
      name: z.string(),
      operator: z.string().nullish(),
      operator_as_of: z.string().nullish(),
    })).min(1).max(200),
  }),
  handler: async (args, ctx): Promise<CapabilityResult> => {
    const a = args as {
      order_id?: string | null; area: string; window_months: number;
      candidates: { imo: number; name: string; operator?: string | null; operator_as_of?: string | null }[];
    };
    // trace 5: the seat wrote an invalid placeholder here too — context supplies it
    const riskOrderId = a.order_id ?? ctx.linkedRefs?.cargo_order_id ?? null;
    if (!riskOrderId) return { summary: "no order — none in the args and none on the thread's linked refs", payload: {}, evidence_refs: [], gaps: ["pass order_id or link the thread"] };
    a.order_id = riskOrderId;
    const o = await orderRow(ctx, riskOrderId);
    // X44.11 layer 1: table-backed areas, GEOMETRIC matching (country prefix
    // + coordinates); the const fallback inside loadRiskAreas is loud
    const { areas: riskAreaRows, note: areaLoadNote } = await loadRiskAreas(ctx.db as never);
    const legs = o
      ? orderRiskLegs({
          load_port: String(o.load_port ?? ""),
          disch_port: String(o.disch_port ?? ""),
          load_lat: o.load_lat as number | null, load_lon: o.load_lon as number | null,
          disch_lat: o.disch_lat as number | null, disch_lon: o.disch_lon as number | null,
        }, riskAreaRows)
      : [];
    const leg = legs.filter((l) => l.key === a.area);
    if (leg.length === 0) {
      return {
        summary: `the order does not touch "${a.area}" — the gate is not applicable`,
        payload: { order_id: a.order_id, area: a.area, applicable: false, legs: legs.map((l) => l.key) },
        evidence_refs: [], gaps: [`"${a.area}" is not one of this order's risk legs (${legs.map((l) => l.key).join(", ") || "none"}) — firing it would spend the most expensive instrument on a question the order never asked`],
      };
    }
    const gateArea = leg[0];
    // ── X44.11: THE CHECK LEDGER, consulted before any vendor spend ──
    // hit inside the window → proven; walked coverage spanning the window
    // with no hit → unproven from a COMPLETED walk; anything else → walk
    // THE GAP ONLY via the vendor, month-by-month, early exit.
    const windowStart = new Date(ctx.now.getTime() - a.window_months * 30 * 86_400_000);
    const imos = a.candidates.map((c) => c.imo);
    const ledger = new Map<number, { newest_hit_at: string | null; walked_from: string | null; hit_evidence: unknown; credits_spent: number }>();
    {
      const { data } = await ctx.db.from("area_willingness_checks")
        .select("imo, newest_hit_at, walked_from, hit_evidence, credits_spent")
        .eq("area_key", a.area).in("imo", imos);
      for (const row of (data ?? []) as Record<string, unknown>[]) {
        ledger.set(row.imo as number, {
          newest_hit_at: (row.newest_hit_at as string | null) ?? null,
          walked_from: (row.walked_from as string | null) ?? null,
          hit_evidence: row.hit_evidence,
          credits_spent: (row.credits_spent as number) ?? 0,
        });
      }
    }
    // ledger hits become track evidence the deterministic gate consumes —
    // the gate stays authoritative (X40.5c), the ledger only feeds it
    const trackFromLedger = (imo: number) => {
      const row = ledger.get(imo);
      if (!row?.newest_hit_at || Date.parse(row.newest_hit_at) < windowStart.getTime()) return null;
      return { portCalls: [{ area: a.area, at: row.newest_hit_at }], corridorPresence: [{ corridor: a.area, at: row.newest_hit_at }], currentLeg: null };
    };
    // the vendor walk for hulls with NO ledger answer — gap only, budget-bounded
    const WALK_DEADLINE = Date.now() + 110_000;
    const WALK_CAP = 20;
    const walkNotes: string[] = [];
    let walkCredits = 0;
    let walked = 0;
    for (const c of a.candidates) {
      if (walked >= WALK_CAP || Date.now() >= WALK_DEADLINE) {
        if (walked >= WALK_CAP) walkNotes.push(`vendor walk capped at ${WALK_CAP} hulls this call — the rest keep their ledger/local answer (re-fire for more)`);
        break;
      }
      const row = ledger.get(c.imo);
      const hasWindowHit = row?.newest_hit_at != null && Date.parse(row.newest_hit_at) >= windowStart.getTime();
      const coverageSpans = row?.walked_from != null && Date.parse(row.walked_from) <= windowStart.getTime();
      if (hasWindowHit || coverageSpans) continue; // the ledger already answers — zero calls
      walked++;
      try {
        const walk = await walkAreaPresence(c.imo, gateArea, a.window_months, { now: ctx.now, deadlineMs: WALK_DEADLINE });
        walkCredits += walk.billedDays;
        if (walk.truncatedNote) walkNotes.push(`${c.name}: ${walk.truncatedNote}`);
        ledger.set(c.imo, { newest_hit_at: walk.hitAt, walked_from: walk.walkedFrom, hit_evidence: walk.hitEvidence, credits_spent: (row?.credits_spent ?? 0) + walk.billedDays });
        await ctx.db.from("area_willingness_checks").upsert({
          imo: c.imo, area_key: a.area,
          walked_from: walk.walkedFrom, walked_to: walk.walkedTo,
          ...(walk.hitAt ? { newest_hit_at: walk.hitAt, hit_evidence: walk.hitEvidence } : {}),
          credits_spent: (row?.credits_spent ?? 0) + walk.billedDays,
          updated_at: new Date().toISOString(),
        }, { onConflict: "imo,area_key" });
      } catch (e) {
        walkNotes.push(`${c.name}: vendor walk failed (${(e as Error).message.slice(0, 80)}) — she stays on her local evidence, never silently unproven`);
      }
    }
    // X48: the GROUP plane rides the gate — the hulls' group keys resolve
    // from parent_group pointers (entity-wired, never name similarity); a
    // proven member seeds the group's willingness, nothing else inherits
    const groupKeys = await groupKeysForImos(ctx.db, ctx.tenantId, imos);
    const r = runRiskGate(leg, a.candidates.map((c) => ({
      imo: c.imo, name: c.name,
      operator: c.operator ?? null, operator_as_of: c.operator_as_of ?? null,
      group: groupKeys.get(c.imo),
      track: trackFromLedger(c.imo),
    })), ctx.now);
    const partition = { proven: [] as string[], inherited: [] as string[], inheritance_unverified: [] as string[], unproven: [] as string[] };
    for (const c of a.candidates) {
      const v = r.verdicts.get(c.imo);
      const s = v?.status ?? "unproven";
      if (s === "proven") partition.proven.push(c.name);
      else if (s === "inherited") partition.inherited.push(c.name);
      else if (s === "inherited_unverified") partition.inheritance_unverified.push(c.name);
      else partition.unproven.push(c.name);
    }
    return {
      summary:
        `${a.area} gate over ${a.candidates.length} shortlisted hull(s), ${a.window_months}-month window: ` +
        `${partition.proven.length} proven, ${partition.inherited.length} inherited, ` +
        `${partition.inheritance_unverified.length} inheritance-unverified, ${partition.unproven.length} unproven` +
        ` · ${walked} vendor walk(s), ${walkCredits} credit-day(s), ledger consulted first (X44.11)`,
      payload: {
        order_id: a.order_id, area: a.area, window_months: a.window_months, applicable: true,
        partition,
        verdicts: a.candidates.map((c) => ({ imo: c.imo, name: c.name, ...(r.verdicts.get(c.imo) ?? { status: "unproven" }) })),
        ledger_hits: imos.filter((i) => { const row = ledger.get(i); return row?.newest_hit_at != null && Date.parse(row.newest_hit_at) >= windowStart.getTime(); }).length,
        vendor_walks: walked, walk_credit_days: walkCredits,
        notes: [...(areaLoadNote ? [areaLoadNote] : []), ...walkNotes],
        price: INSTRUMENT_PRICES.run_risk_gate,
      },
      evidence_refs: a.candidates.map((c) => String(c.imo)),
      gaps: partition.unproven.length
        ? [`${partition.unproven.length} hull(s) are unproven for ${a.area} — a verdict from WALKED coverage where the walk completed, never from an empty local log (X44.11); they stay visible in the drops with the gate named and return if the desk widens the window or waives the gate (X43.4b.5)`]
        : [],
    };
  },
};

/* ── X44.11 layer 2: propose_risk_area — the seat NOMINATES, never promotes ── */

const propose_risk_area: Capability = {
  name: "propose_risk_area",
  class: "engine",
  freshnessHours: 24,
  description:
    "nominate a risk area the table does not know (X44.11 layer 2): writes a PROPOSED risk_areas row, review-queued — " +
    "the gate may run against it with output labelled. Every finding evidence-cited or 'model-knowledge only, desk confirms'.",
  input: z.object({
    key: z.string().min(2).max(40).regex(/^[a-z0-9_-]+$/),
    kind: z.enum(["war", "piracy", "sanctions"]),
    gate_mode: z.enum(["gate", "flag_premium", "flag_sanctions"]).default("gate"),
    display: z.string().min(3).max(120),
    countries: z.array(z.string().length(2)).max(8).default([]),
    port_tokens: z.array(z.string().min(2).max(40)).max(20).default([]),
    /** [latMin, latMax, lonMin, lonMax] — a corridor or a single coarse call box */
    bbox: z.array(z.number()).length(4).nullish(),
    evidence: z.string().min(10).max(500),
  }),
  handler: async (args, ctx): Promise<CapabilityResult> => {
    const a = args as { key: string; kind: "war" | "piracy" | "sanctions"; gate_mode: "gate" | "flag_premium" | "flag_sanctions"; display: string; countries: string[]; port_tokens: string[]; bbox?: number[] | null; evidence: string };
    const { data: existing } = await ctx.db.from("risk_areas").select("key, status").eq("key", a.key).maybeSingle();
    if (existing) {
      return {
        summary: `risk area "${a.key}" already exists (status ${String((existing as Record<string, unknown>).status)}) — nothing written; recognition happens ONCE`,
        payload: { key: a.key, written: false, existing_status: (existing as Record<string, unknown>).status },
        evidence_refs: [], gaps: [],
      };
    }
    const isTransit = a.bbox != null && a.port_tokens.length === 0;
    const { error } = await ctx.db.from("risk_areas").insert({
      key: a.key, kind: a.kind, display: a.display,
      boxes: {}, port_tokens: a.port_tokens, corridors: [], window_months: 12,
      provenance: `PROPOSED by the seat (X44.11 layer 2): ${a.evidence.slice(0, 400)}`,
      active: true, area_type: isTransit ? "transit" : "call",
      gate_mode: a.gate_mode, countries: a.countries.map((c) => c.toUpperCase()),
      codes: [], excludes: [], sanctions: a.kind === "sanctions",
      ...(a.bbox ? { corridor_bbox: a.bbox } : {}),
      status: "proposed",
    });
    if (error) throw new Error(`propose_risk_area: ${error.message}`);
    return {
      summary: `PROPOSED risk area "${a.key}" (${a.kind}, ${a.gate_mode}) written for desk review — the gate may run against it labelled (X44.11); the confirmed row serves every future order from layer 1`,
      payload: { key: a.key, written: true, status: "proposed", price: INSTRUMENT_PRICES.propose_risk_area },
      evidence_refs: [a.key],
      gaps: ["a PROPOSED area gates with its output labelled — desk confirmation removes the label"],
    };
  },
};

/* ── X44.9 market_density: the base rate a board is judged against ────── */

const market_density: Capability = {
  name: "market_density",
  class: "read",
  freshnessHours: 24,
  description:
    "the basin's BASE RATE: distinct hulls circularising opens in a window. Read before calling a board sufficient " +
    "— a count an order of magnitude under the prior is instrument failure, not a thin market. Free.",
  input: z.object({
    basin: z.string().describe("free text — 'black sea', 'east med', 'river plate'"),
    class_hint: z.string().nullish(),
    window_days: z.number().int().min(7).max(365).default(30),
  }),
  handler: async (args, ctx): Promise<CapabilityResult> => {
    const a = args as { basin: string; class_hint?: string | null; window_days: number };
    const since = new Date(ctx.now.getTime() - a.window_days * 86_400_000).toISOString();
    // open-tonnage facts are the market SAYING who is available; that is the
    // honest base rate for "how many ships work this basin"
    const { data, error } = await ctx.db
      .from("evidence")
      .select("imo, payload, observed_at")
      .eq("tenant_id", ctx.tenantId)
      .eq("fact_type", "open_tonnage")
      .eq("quarantined", false)
      .gte("observed_at", since)
      .limit(2000);
    if (error) throw new Error(`market_density read: ${error.message}`);
    const rows = (data ?? []) as { imo: number | null; payload: Record<string, unknown> }[];
    const token = a.basin.trim().toLowerCase().split(/\s+/)[0] ?? "";
    const hulls = new Set<string>();
    let inBasin = 0;
    for (const r of rows) {
      const p = r.payload ?? {};
      const blob = `${String(p.open_port ?? "")} ${String(p.subject ?? "")} ${String(p.load_port ?? "")}`.toLowerCase();
      const hit = token.length >= 3 && blob.includes(token);
      if (hit) inBasin++;
      const key = r.imo != null ? String(r.imo) : String(p.subject ?? "").toLowerCase();
      if (key && (hit || !token)) hulls.add(key);
    }
    const prior = hulls.size;
    return {
      summary:
        `${prior} distinct hull(s) circularised opens${token ? ` matching "${a.basin}"` : ""} in the last ${a.window_days} d ` +
        `(${inBasin} open-tonnage facts) — the base rate a board for this basin should be judged against`,
      payload: {
        basin: a.basin, window_days: a.window_days, prior_distinct_hulls: prior,
        open_facts: inBasin, total_open_facts_scanned: rows.length,
        note: "a candidate board an ORDER OF MAGNITUDE under this prior indicates a truncated read, a half-swept circle or a wrong band — suspect the instruments (X44.9)",
      },
      evidence_refs: [],
      gaps: prior === 0
        ? [`no open-tonnage facts matched "${a.basin}" in ${a.window_days} d — the prior is UNKNOWN, so plausibility cannot be judged (not the same as a thin market)`]
        : [],
    };
  },
};

/* ── board_read ───────────────────────────────────────────────────────── */

/** The read door to the lane's PERSISTED board. run_matching runs in PHASES
 *  (start→enrich→price, each its own invocation) that the LOOP drives call by
 *  call (X55.4 — the chain relay is retired) — so without this read the seat
 *  literally could not see any board: the first live turn-trace judged air.
 *  The lane writes matching_runs; this reads the latest one for the order,
 *  candidate_set shaped for candidateRows so the behaviour verdicts can judge
 *  the REAL rows. */
const board_read: Capability = {
  name: "board_read",
  class: "read",
  freshnessHours: 1,
  description:
    "the CURRENT candidate board for a cargo order — the latest persisted matching run: ranked candidates with " +
    "breakevens, the band with its notes, the headlines. run_matching DRIVES a run phase by phase (its answers carry " +
    "`next` until the board completes); this is how you SEE the persisted board between and after those calls. " +
    "order_id resolves from the thread's linked refs when omitted.",
  input: z.object({
    order_id: z.string().uuid().nullish(),
    limit: z.number().int().min(1).max(60).default(40),
  }),
  handler: async (args, ctx): Promise<CapabilityResult> => {
    const a = args as { order_id?: string | null; limit: number };
    const orderId = a.order_id ?? ctx.linkedRefs?.cargo_order_id ?? null;
    if (!orderId) {
      return { summary: "no order — no order_id in the args and none on the thread's linked refs", payload: {}, evidence_refs: [], gaps: ["link the thread to a cargo order or pass order_id"] };
    }
    const { data: run, error } = await ctx.db
      .from("matching_runs")
      .select("id, created_at, stages, requirement")
      .eq("tenant_id", ctx.tenantId)
      .eq("cargo_order_id", orderId)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw new Error(`matching_runs read: ${error.message}`);
    if (!run) {
      return {
        summary: "no board yet — no matching run has completed for this order (run_matching starts one; the price phase persists it)",
        payload: { order_id: orderId },
        evidence_refs: [String(orderId)],
        gaps: ["no persisted board — commission run_matching and re-read once the phases complete"],
      };
    }
    const { data: candRows, error: cErr } = await ctx.db
      .from("matching_candidates")
      .select("imo, name, score, eta_date, enrichment")
      .eq("run_id", run.id)
      .order("score", { ascending: false })
      .limit(a.limit);
    if (cErr) throw new Error(`matching_candidates read: ${cErr.message}`);
    // dwt/breakevens live in the enrichment jsonb, not as columns (trace 5)
    const cands = ((candRows ?? []) as Record<string, unknown>[]).map((r) => {
      const en = (r.enrichment ?? {}) as Record<string, unknown>;
      return {
        imo: r.imo, name: r.name, score: r.score, eta_date: r.eta_date, lane_status: en.lane_status ?? null,
        dwt: en.dwt ?? null, be_freight_usd_mt: en.be_freight_usd_mt ?? null,
        clearing_freight_usd_mt: en.clearing_freight_usd_mt ?? null,
        free_at: en.free_at ?? null, cost_rank: en.cost_rank ?? null, readiness: en.readiness ?? null,
      };
    });
    const st = (run.stages ?? {}) as Record<string, unknown>;
    const band = (st.band ?? {}) as Record<string, unknown>;
    const headlines = Array.isArray(st.headlines) ? (st.headlines as string[]) : [];
    const ageMin = Math.round((ctx.now.getTime() - Date.parse(String(run.created_at))) / 60_000);
    const rows = cands;
    return {
      summary:
        `board for ${orderId.slice(0, 8)} — run ${String(run.id).slice(0, 8)}, ${ageMin} min old: ${rows.length} candidate(s)` +
        (rows.length ? `; top: ${rows.slice(0, 5).map((c) => `${c.name ?? `IMO ${c.imo}`}${c.be_freight_usd_mt != null ? ` BE $${c.be_freight_usd_mt}/mt` : ""}`).join("; ")}` : "") +
        (headlines.length ? ` · ${headlines[0]}` : ""),
      payload: {
        run_id: run.id, created_at: run.created_at, age_minutes: ageMin,
        band: { min_dwt: band.min_dwt ?? null, max_dwt: band.max_dwt ?? null, notes: Array.isArray(band.notes) ? (band.notes as string[]).slice(0, 6) : [] },
        headlines,
        candidate_set: rows as unknown as Record<string, unknown>[],
      } as unknown as Record<string, unknown>,
      evidence_refs: [String(run.id)],
      gaps: ageMin > 60 ? [`the board is ${ageMin} min old — a run started now would refresh it (positions decay fast)`] : [],
    };
  },
};

export const X43_INSTRUMENTS: Capability[] = [
  market_density, board_read,
  reachability_readout, commission_sweep, sweep_basin, ais_repoll, vessel_history_window, run_risk_gate,
  propose_risk_area, // X44.11 layer 2 — planner-reachable per the X44.0 standing rule
];
