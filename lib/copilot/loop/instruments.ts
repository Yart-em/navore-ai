/**
 * X51.5(a) — THE REMAINING LANE STAGES BECOME INSTRUMENTS.
 *
 * "Instrument granularity is plan granularity (X14.1c): if the seat cannot
 * name it as a call, it cannot want it." The X44 chain ran TCE ranking,
 * contact-lane resolution and composition as stages INSIDE a worker: the loop
 * could see their output on the board but could never ask for one of them on
 * its own, at its own moment, over its own candidate set. These three make
 * them askable.
 *
 * Where the money is: NOTHING here computes a freight, a TCE or a distance.
 * `tce_rank` builds an engine input and calls the engine (the same
 * buildMiniEstimateInput → miniEstimate → price path the funnel uses);
 * `contact_lanes` calls the X48 lane resolver; `compose_board` is pure
 * assembly over facts other instruments already produced, with the honest
 * counters attached. A second copy of a money rule drifts, and the copy that
 * drifts is the one that misprices a vessel.
 *
 * The candidate FILTER is deliberately not re-implemented here: the spec /
 * laycan / intake / sea-feasibility gates live in the lane and are already
 * commissionable as `run_matching` + readable as `board_read`. Re-expressing
 * them would be a second gate that drifts from the first, and X51 is explicit
 * that the loop reads the deterministic plane rather than re-implementing it.
 */
import { z } from "zod";
import type { Capability, CapabilityContext, CapabilityResult } from "@/lib/copilot/registry";
import { buildMiniEstimateInput, miniEstimate, type MiniCandidate } from "@/lib/engine/matching/tce";
import { runMode, price } from "@/lib/engine/voyage-v2/engine";
import { getDistanceProvider } from "@/lib/engine/distance-provider";
import { attachLanes } from "@/lib/engine/matching/lanes";

/**
 * X51.6 team task 1 — prices are TIME and MONEY, and the desk's scarce
 * resource is usually the first one. "Datalastic is free in money — its price
 * is minutes and a concurrency ceiling; real money is BetterContact and
 * tokens." A catalog that prices everything in dollars teaches the seat to
 * hoard the wrong thing.
 */
export const LOOP_INSTRUMENT_PRICES: Record<string, string> = {
  tce_rank: "free, ~1 s — the engine runs locally: no vendor call, no LLM call",
  contact_lanes: "free, ~1 s — a database read of the contact graph",
  compose_board: "free, instant — assembly over facts already bought",
  register_order: "free, ~2-5 s — port resolution + the reach circle; it also COMMISSIONS the first sweep, whose minutes are the sweep's",
  enrich_contacts: "REAL MONEY (BetterContact, per contact) + minutes — async, so park on `contacts_enriched` rather than waiting",
};

interface OrderRow {
  id: string;
  load_port: string | null;
  disch_port: string | null;
  laycan_from: string | null;
  laycan_to: string | null;
  stem_qty: number | null;
  sf: number | null;
  max_draft_m: number | null;
  load_lat: number | null; load_lon: number | null;
  disch_lat: number | null; disch_lon: number | null;
}

async function loadOrder(ctx: CapabilityContext, orderId: string): Promise<OrderRow | null> {
  const { data, error } = await ctx.db
    .from("cargo_orders")
    .select("id, load_port, disch_port, laycan_from, laycan_to, stem_qty, sf, max_draft_m, load_lat, load_lon, disch_lat, disch_lon")
    .eq("id", orderId).eq("tenant_id", ctx.tenantId).maybeSingle();
  if (error) throw new Error(`order read: ${error.message}`);
  return (data as OrderRow | null) ?? null;
}

interface BoardRow {
  imo: number | null;
  name: string;
  score: number | null;
  eta_date: string | null;
  ballast_nm: number | null;
  enrichment: Record<string, unknown>;
}

async function latestBoard(ctx: CapabilityContext, orderId: string, limit: number): Promise<{ run_id: string; created_at: string; rows: BoardRow[] } | null> {
  const { data: run, error } = await ctx.db
    .from("matching_runs")
    .select("id, created_at")
    .eq("tenant_id", ctx.tenantId).eq("cargo_order_id", orderId)
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (error) throw new Error(`matching_runs read: ${error.message}`);
  if (!run) return null;
  const { data: rows, error: cErr } = await ctx.db
    .from("matching_candidates")
    .select("imo, name, score, eta_date, ballast_nm, enrichment")
    .eq("run_id", run.id)
    .order("score", { ascending: false })
    .limit(limit);
  if (cErr) throw new Error(`matching_candidates read: ${cErr.message}`);
  return {
    run_id: String(run.id),
    created_at: String(run.created_at),
    rows: ((rows ?? []) as Record<string, unknown>[]).map((r) => ({
      imo: (r.imo as number | null) ?? null,
      name: String(r.name ?? ""),
      score: (r.score as number | null) ?? null,
      eta_date: (r.eta_date as string | null) ?? null,
      ballast_nm: (r.ballast_nm as number | null) ?? null,
      enrichment: ((r.enrichment ?? {}) as Record<string, unknown>),
    })),
  };
}

/* ── tce_rank ─────────────────────────────────────────────────────────── */

const tce_rank: Capability = {
  name: "tce_rank",
  class: "engine",
  freshnessHours: 6,
  description:
    "rank the board by the MONEY, through the voyage engine: required freight to breakeven, plus TCE at a freight you name. " +
    "Prices the LIFTABLE intake the draft allows (X19.3), never dwt — a part-fit is priced on what she can actually load. " +
    "Free: the engine runs locally, no vendor call.",
  input: z.object({
    order_id: z.string().uuid().nullish(),
    /** owner-seat question: "at $28/mt, who earns what?" */
    freight_usd_mt: z.number().positive().nullish(),
    limit: z.number().int().min(1).max(60).default(40),
  }),
  handler: async (args, ctx): Promise<CapabilityResult> => {
    const a = args as { order_id?: string | null; freight_usd_mt?: number | null; limit: number };
    const orderId = a.order_id ?? ctx.linkedRefs?.cargo_order_id ?? null;
    if (!orderId) {
      return { summary: "no order — none in the args and none on the thread's linked refs", payload: {}, evidence_refs: [], gaps: ["pass order_id or link the thread"] };
    }
    const order = await loadOrder(ctx, orderId);
    if (!order) return { summary: "no such cargo order for this desk", payload: {}, evidence_refs: [], gaps: ["the order id does not resolve"] };
    const board = await latestBoard(ctx, orderId, a.limit);
    if (!board || board.rows.length === 0) {
      return {
        summary: "no board to rank — no matching run has persisted candidates for this order",
        payload: { order_id: orderId },
        evidence_refs: [String(orderId)],
        gaps: ["commission run_matching first; tce_rank prices a board, it does not build one"],
      };
    }
    if (!order.disch_port) {
      return {
        summary: `board of ${board.rows.length} held, but the order carries NO discharge port — a voyage without a discharge is not a voyage, so TCE is unpriceable (X2.5)`,
        payload: { order_id: orderId, run_id: board.run_id, ranked: [], unpriceable: true },
        evidence_refs: [String(board.run_id)],
        gaps: ["no discharge port on the order — the board stays score-ranked; resolve the discharge and re-rank"],
      };
    }

    // the laden leg, resolved ONCE for the order (the funnel's own path)
    let ladenNm: number | null = null;
    let ladenNote: string | null = null;
    try {
      const route = await getDistanceProvider().route(order.load_port ?? "", order.disch_port);
      ladenNm = route.distance_nm;
    } catch (e) {
      ladenNote = `laden leg ${order.load_port}→${order.disch_port} unresolvable (${(e as Error).message.slice(0, 120)}) — the engine cannot price without it`;
    }

    const qty = order.stem_qty ?? 0;
    const ranked: Record<string, unknown>[] = [];
    const unpriced: string[] = [];
    for (const r of board.rows) {
      const en = r.enrichment;
      const heldBe = typeof en.be_freight_usd_mt === "number" ? (en.be_freight_usd_mt as number) : null;
      const partFit = typeof en.part_fit_mt === "number" ? (en.part_fit_mt as number) : null;
      const pricedQty = partFit ?? qty;
      if (ladenNm == null || r.ballast_nm == null || pricedQty <= 0) {
        // the lane's own engine number stands; this instrument adds nothing
        // it can stand behind, and says so rather than inventing one
        ranked.push({
          imo: r.imo, name: r.name, be_freight_usd_mt: heldBe, tce_usd_day: null,
          basis: ladenNm == null ? (ladenNote ?? "laden leg unresolved") : r.ballast_nm == null ? "no ballast leg on the row — her position never routed" : "no priced quantity",
          free_at: en.free_at ?? null, eta_date: r.eta_date, cohort: en.cohort ?? null,
        });
        unpriced.push(r.name);
        continue;
      }
      const assumed: string[] = [];
      const cand: MiniCandidate = {
        name: r.name,
        imo: r.imo ?? undefined,
        dwt: (en.dwt as number | null) ?? null,
        draft_m: (en.draft_m as number | null) ?? null,
        vessel_class: (en.vessel_class as string | null) ?? null,
        idle_days: typeof en.idle_d === "number" ? (en.idle_d as number) : 0,
      } as unknown as MiniCandidate;
      const st = buildMiniEstimateInput(
        cand,
        {
          qty_mt: pricedQty,
          load_port: order.load_port ?? "",
          disch_port: order.disch_port,
          laycan_from: order.laycan_from ?? "",
          laycan_to: order.laycan_to ?? "",
          stowage_factor: order.sf ?? undefined,
          max_draft_m: order.max_draft_m ?? undefined,
        } as never,
        String(en.ballast_from_port ?? order.load_port ?? ""),
        { ballast: r.ballast_nm, laden: ladenNm },
        assumed,
      );
      const me = miniEstimate(st, assumed);
      let tce: number | null = null;
      if (a.freight_usd_mt != null) {
        // the owner-seat number, from the ENGINE: the same input, priced at
        // the freight the desk named. No arithmetic of ours touches it.
        const withFreight = { ...st, c: { ...st.c, freight: a.freight_usd_mt } };
        const R = runMode(withFreight, { balKn: withFreight.m.balKnF, balFo: withFreight.m.balFoF, ladKn: withFreight.m.ladKnF, ladFo: withFreight.m.ladFoF });
        tce = Math.round(price(withFreight, R).tce);
      }
      ranked.push({
        imo: r.imo, name: r.name,
        be_freight_usd_mt: Math.round(me.be_freight_usd_mt * 100) / 100,
        tce_usd_day: tce,
        voyage_days: me.voyage_days,
        priced_qty_mt: pricedQty,
        part_fit: partFit != null,
        free_at: en.free_at ?? null, eta_date: r.eta_date, cohort: en.cohort ?? null,
        basis: me.assumed,
      });
    }
    // charterer seat ranks by required freight (lowest first); owner seat by
    // TCE at the named freight (highest first) — the seat asked the question,
    // the rank answers the question it asked
    ranked.sort((x, y) =>
      a.freight_usd_mt != null
        ? ((y.tce_usd_day as number | null) ?? -Infinity) - ((x.tce_usd_day as number | null) ?? -Infinity)
        : ((x.be_freight_usd_mt as number | null) ?? Infinity) - ((y.be_freight_usd_mt as number | null) ?? Infinity),
    );
    const top = ranked.slice(0, 5).map((r) =>
      a.freight_usd_mt != null
        ? `${r.name} TCE $${r.tce_usd_day ?? "—"}/d`
        : `${r.name} BE $${r.be_freight_usd_mt ?? "—"}/mt`,
    );
    return {
      summary:
        `ranked ${ranked.length - unpriced.length} of ${ranked.length} hull(s) through the engine` +
        (a.freight_usd_mt != null ? ` at $${a.freight_usd_mt}/mt (owner seat, TCE)` : " by required freight (charterer seat)") +
        (top.length ? ` — ${top.join("; ")}` : ""),
      payload: {
        order_id: orderId, run_id: board.run_id, seat_axis: a.freight_usd_mt != null ? "tce_at_freight" : "required_freight",
        freight_usd_mt: a.freight_usd_mt ?? null, laden_nm: ladenNm,
        candidate_set: ranked, unpriced_count: unpriced.length,
        price: LOOP_INSTRUMENT_PRICES.tce_rank,
      },
      evidence_refs: [String(board.run_id)],
      gaps: [
        ...(ladenNote ? [ladenNote] : []),
        ...(unpriced.length ? [`${unpriced.length} hull(s) could not be priced here (${unpriced.slice(0, 6).join(", ")}${unpriced.length > 6 ? ", …" : ""}) — they keep the lane's own number where it exists, and NO number was invented for them`] : []),
      ],
    };
  },
};

/* ── contact_lanes ────────────────────────────────────────────────────── */

const contact_lanes: Capability = {
  name: "contact_lanes",
  class: "read",
  freshnessHours: 6,
  description:
    "who the desk can actually REACH for these hulls (X48, group-aware): a named human on a direct channel outranks a role mailbox. " +
    "Owner-fleet and company-known pivots are named. A hull the desk owns no lane to comes back as an explicit enrich " +
    "PROPOSAL, never as silence. Free — a read of the contact graph.",
  input: z.object({
    vessels: z.array(z.object({ imo: z.number().int().positive().nullish(), name: z.string().min(1) })).min(1).max(120),
  }),
  handler: async (args, ctx): Promise<CapabilityResult> => {
    const a = args as { vessels: { imo?: number | null; name: string }[] };
    const lanes = await attachLanes(
      ctx.db,
      ctx.tenantId,
      a.vessels.map((v) => ({ imo: v.imo ?? null, name: v.name })),
    );
    const rows = a.vessels.map((v, i) => {
      const lane = lanes[i];
      return {
        imo: v.imo ?? null, name: v.name,
        status: lane?.status ?? "enrichment-queued",
        named_human: (lane as { named_human?: unknown } | undefined)?.named_human ?? null,
        contact_ids: lane?.contact_ids ?? [],
        company_ids: lane?.company_ids ?? [],
        pivot: (lane as { pivot?: unknown } | undefined)?.pivot ?? null,
        note: lane?.note ?? null,
      };
    });
    const direct = rows.filter((r) => r.status === "direct");
    const named = rows.filter((r) => r.named_human != null);
    const owned = rows.filter((r) => r.status !== "enrichment-queued");
    const unreachable = rows.filter((r) => r.status === "enrichment-queued");
    return {
      summary:
        `${owned.length} of ${rows.length} hull(s) reachable on lanes the desk ALREADY owns ` +
        `(${direct.length} direct, ${named.length} with a named human) — ${unreachable.length} own no lane`,
      payload: {
        lanes: rows,
        counts: { total: rows.length, owned: owned.length, direct: direct.length, named_human: named.length, no_lane: unreachable.length },
        enrich_proposal: unreachable.length
          ? {
              vessels: unreachable.map((r) => ({ imo: r.imo, name: r.name })),
              what: "contact enrichment for the hulls with no lane — company resolution first, then a named human on a direct channel",
              note: "a PROPOSAL: nothing is bought here. The desk accepts it, or the board ships with these hulls marked unreachable rather than silently dropped.",
            }
          : null,
        price: LOOP_INSTRUMENT_PRICES.contact_lanes,
      },
      evidence_refs: rows.flatMap((r) => r.contact_ids.map(String)),
      gaps: unreachable.length
        ? [`${unreachable.length} hull(s) have no contact lane — they stay ON the board marked unreachable with the enrich proposal attached; a hull the desk cannot reach is a fact, not a reason to hide her`]
        : [],
    };
  },
};

/* ── compose_board ────────────────────────────────────────────────────── */

const compose_board: Capability = {
  name: "compose_board",
  class: "read",
  freshnessHours: 0,
  description:
    "assemble the FINAL board: who can really do the job, her economics, her contact lane — with honest counters. " +
    "Every hull carries her sea-routed ETA, her required freight at the intake the draft allows, her willingness verdict " +
    "and the lane the desk already owns (or an explicit enrich proposal). Free — assembly over facts already bought.",
  input: z.object({
    order_id: z.string().uuid().nullish(),
    limit: z.number().int().min(1).max(60).default(40),
  }),
  handler: async (args, ctx): Promise<CapabilityResult> => {
    const a = args as { order_id?: string | null; limit: number };
    const orderId = a.order_id ?? ctx.linkedRefs?.cargo_order_id ?? null;
    if (!orderId) {
      return { summary: "no order — none in the args and none on the thread's linked refs", payload: {}, evidence_refs: [], gaps: ["pass order_id or link the thread"] };
    }
    const board = await latestBoard(ctx, orderId, a.limit);
    if (!board) {
      return {
        summary: "nothing to compose — no matching run has persisted for this order",
        payload: { order_id: orderId, rows: [] },
        evidence_refs: [String(orderId)],
        gaps: ["no board exists yet; the loop must commission run_matching (and the geography it needs) before composing"],
      };
    }
    const { data: runRow } = await ctx.db
      .from("matching_runs").select("stages").eq("id", board.run_id).maybeSingle();
    const stages = ((runRow?.stages ?? {}) as Record<string, unknown>);
    const rows = board.rows.map((r) => {
      const en = r.enrichment;
      const lanes = (en.lanes ?? {}) as Record<string, unknown>;
      return {
        imo: r.imo, name: r.name,
        dwt: en.dwt ?? null,
        cohort: en.cohort ?? null,
        eta_date: r.eta_date,
        sea_eta: (en.sea_eta ?? null) as unknown,
        free_at: en.free_at ?? null,
        be_freight_usd_mt: en.be_freight_usd_mt ?? null,
        clearing_freight_usd_mt: en.clearing_freight_usd_mt ?? null,
        tce_basis: en.tce_basis ?? null,
        readiness: en.readiness ?? null,
        lane_status: en.lane_status ?? null,
        named_human: en.named_human ?? null,
        contact_ids: lanes.contact_ids ?? [],
        pivot: lanes.pivot ?? null,
        reachable: en.lane_status != null && en.lane_status !== "enrichment-queued",
      };
    });
    const priced = rows.filter((r) => r.be_freight_usd_mt != null).length;
    const reachable = rows.filter((r) => r.reachable).length;
    const unresolved = Array.isArray(stages.unresolved) ? (stages.unresolved as unknown[]).length : 0;
    const headlines = Array.isArray(stages.headlines) ? (stages.headlines as string[]) : [];
    return {
      summary:
        `board composed for ${orderId.slice(0, 8)}: ${rows.length} hull(s) — ${priced} priced, ${reachable} on an owned contact lane, ` +
        `${rows.length - reachable} needing enrichment${unresolved ? `, ${unresolved} unresolved input(s) named` : ""}`,
      payload: {
        order_id: orderId, run_id: board.run_id, run_at: board.created_at,
        candidate_set: rows,
        counters: {
          on_board: rows.length, priced, unpriced: rows.length - priced,
          reachable, needs_enrichment: rows.length - reachable,
          unresolved_inputs: unresolved,
        },
        band: stages.band ?? null,
        headlines,
      },
      evidence_refs: [String(board.run_id)],
      gaps: [
        ...(rows.length - priced > 0 ? [`${rows.length - priced} hull(s) carry no breakeven — they are ON the board, ranked below the priced ones, with the reason on the row (never dropped for being unpriced)`] : []),
        ...(rows.length - reachable > 0 ? [`${rows.length - reachable} hull(s) have no contact lane the desk owns — each carries an enrich proposal rather than being quietly excluded`] : []),
      ],
    };
  },
};

/* ── register_order (X51.6: ACT FIRST) ───────────────────────────────── */

/**
 * The seat registers the order ITSELF. X51.6's acceptance makes the
 * alternative a defined failure: "the pasted 'matching engine ran but could
 * not produce a candidate list — register first' reply class is a FAILED run
 * by definition." A seat that can resolve but cannot register hands the desk
 * a to-do and calls it an answer.
 *
 * A THIN ADAPTER over the MCP action, deliberately: port resolution against
 * both the routing artifact and the ports table, stem/tolerance derivation,
 * X42.33(o) laycan inference, the reach circle and the commissioned sweep all
 * live there and are tested there. A second registration path would drift from
 * the first, and the half that drifts is the one that writes a wrong order.
 */
const register_order: Capability = {
  name: "register_order",
  class: "engine",
  freshnessHours: 0, // registering twice is a new order, never a reused outcome
  description:
    "REGISTER the cargo order from the desk's own terms text — do this yourself rather than asking the desk to confirm " +
    "(X51.6: act first, ask by exception). Resolves ports against the artifact + ports table, derives stem/tolerance, " +
    "infers the laycan from the message date, computes the reach circle and commissions the first sweep. An unresolved " +
    "port stays null and NAMED, never guessed. Costs seconds; no vendor money.",
  input: z.object({
    terms_text: z.string().min(3).describe("the verbatim terms line, as the desk wrote it"),
    cargo: z.string().nullish(),
    qty_mt: z.number().positive().nullish(),
    qty_max_mt: z.number().positive().nullish(),
    load_text: z.string().nullish(),
    disch_text: z.string().nullish(),
    laycan_from: z.string().nullish(),
    laycan_to: z.string().nullish(),
    vessel_class: z.string().nullish().describe("the band word from the ask — 'pmx', 'smx' (the band table resolves it)"),
    dwt_min: z.number().positive().nullish(),
    dwt_max: z.number().positive().nullish(),
    sf_cft: z.number().positive().nullish().describe("stowage factor; from the cargo table when the order does not state one — NAMED as assumed"),
    gear_required: z.boolean().nullish(),
    comm_total_pct: z.number().nullish(),
  }),
  handler: async (args, ctx): Promise<CapabilityResult> => {
    const a = args as Record<string, unknown>;
    const origin = process.env.APP_ORIGIN;
    const secret = process.env.INGEST_WEBHOOK_SECRET;
    if (!origin || !secret) {
      return {
        summary: "registration NOT attempted — APP_ORIGIN/INGEST_WEBHOOK_SECRET not configured, so the order could not commission its own circle",
        payload: { registered: false },
        evidence_refs: [],
        gaps: ["the order was not registered; without it there is nothing for the sweep or the lane to key on"],
      };
    }
    const { runMcpAction } = await import("@/lib/mcp/dispatch");
    const { supabaseAdmin } = await import("@/lib/supabase-admin");
    // the registration WRITES (order row, reach circle, sweep dispatch), so it
    // runs on the module-owned admin handle like the lane does (X43.1) — the
    // tenant is passed explicitly, never inferred
    const r = await runMcpAction({ db: supabaseAdmin(), origin, secret }, "register_order", ctx.tenantId, {
      ...Object.fromEntries(Object.entries(a).filter(([, v]) => v != null)),
    });
    const body = (r.body ?? {}) as Record<string, unknown>;
    if (r.status >= 400 || body.error) {
      return {
        summary: `registration FAILED: ${String(body.error ?? `http ${r.status}`)}`,
        payload: { registered: false, ...body },
        evidence_refs: [],
        gaps: [`the order was not registered (${String(body.error ?? r.status)}) — resolve the refusal before searching, a board with no order behind it cannot be priced`],
      };
    }
    const clarify = Array.isArray(body.needs_clarification) ? (body.needs_clarification as unknown[]) : [];
    const notes = Array.isArray(body.notes) ? (body.notes as string[]) : [];
    return {
      summary:
        `order ${String(body.id).slice(0, 8)} registered — ${String(body.load_port ?? "load UNRESOLVED")}→${String(body.disch_port ?? "disch UNRESOLVED")}` +
        `${body.reach_radius_nm != null ? `, reach ${body.reach_radius_nm} nm` : ""}` +
        `${body.sweep_commissioned ? ", sweep commissioned" : ""}`,
      payload: { registered: true, ...body },
      evidence_refs: [String(body.id ?? "")],
      gaps: [
        ...notes,
        ...(clarify.length
          ? [`${clarify.length} port(s) did not resolve — the order carries the free text, NOT a guessed code; state the ambiguity on the board and keep searching the range you can resolve`]
          : []),
      ],
    };
  },
};

/* ── enrich_contacts (X51.6 team task 2: real money, async → wake) ────── */

const enrich_contacts: Capability = {
  name: "enrich_contacts",
  class: "engine",
  freshnessHours: 24,
  description:
    "BUY contacts for companies the desk owns no lane to (BetterContact). This is REAL MONEY, unlike the AIS instruments " +
    "— fire it only on companies already on the board, never speculatively. Async: it runs in the background, so PARK " +
    "on the `contacts_enriched` event rather than waiting.",
  input: z.object({
    company_ids: z.array(z.string().uuid()).min(1).max(25),
    why: z.string().min(10).describe("which hulls on the board this unblocks — an enrichment with no board behind it is speculative spend"),
  }),
  handler: async (args, ctx): Promise<CapabilityResult> => {
    const a = args as { company_ids: string[]; why: string };
    const origin = process.env.APP_ORIGIN;
    const secret = process.env.INGEST_WEBHOOK_SECRET;
    if (!origin || !secret) {
      return {
        summary: "enrichment NOT commissioned — APP_ORIGIN/INGEST_WEBHOOK_SECRET not configured",
        payload: { dispatched: false, company_ids: a.company_ids },
        evidence_refs: a.company_ids,
        gaps: ["no enrichment was bought; the hulls with no lane stay unreachable and must be shown that way"],
      };
    }
    const { fireWorker } = await import("@/lib/ops/dispatch");
    const fired = await fireWorker(origin, secret, "/api/workers/enrich-contacts", {
      tenant_id: ctx.tenantId, company_ids: a.company_ids, dry_cargo: true,
    });
    return {
      summary:
        `enrichment ${fired.dispatched ? "commissioned" : "FAILED"} for ${a.company_ids.length} compan${a.company_ids.length === 1 ? "y" : "ies"} ` +
        `(${fired.detail}) — REAL MONEY spent; results land asynchronously`,
      payload: {
        dispatched: fired.dispatched, detail: fired.detail, company_ids: a.company_ids, why: a.why,
        wake_event: "contacts_enriched",
        price: LOOP_INSTRUMENT_PRICES.enrich_contacts,
      },
      evidence_refs: a.company_ids,
      gaps: fired.dispatched
        ? ["the enrichment runs in the background — PARK on `contacts_enriched` and re-read the lanes when it lands; do not block on it and do not re-fire it"]
        : [`the enrichment was not commissioned (${fired.detail}) — the hulls stay unreachable and the board must say so`],
    };
  },
};

export const X51_INSTRUMENTS: Capability[] = [tce_rank, contact_lanes, compose_board, register_order, enrich_contacts];

export const X51_INSTRUMENT_VOI: Record<string, { cost: "free" | "cheap" | "priced"; produces: string[]; impact: "high" | "medium" | "low" }> = {
  tce_rank: { cost: "free", produces: ["be_freight_usd_mt", "tce_usd_day", "voyage_days"], impact: "high" },
  contact_lanes: { cost: "free", produces: ["lane_status", "named_human", "contact_ids", "enrich_proposal"], impact: "high" },
  compose_board: { cost: "free", produces: ["board", "counters"], impact: "high" },
  register_order: { cost: "free", produces: ["order_id", "load_port", "disch_port", "reach_radius_nm"], impact: "high" },
  // the only instrument in the loop that spends the desk's actual money
  enrich_contacts: { cost: "priced", produces: ["contacts", "channels"], impact: "high" },
};
