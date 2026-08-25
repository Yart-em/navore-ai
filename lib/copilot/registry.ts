import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * X12.1 — the capability registry: the reachability contract between the
 * copilot and everything X1–X8 built. Every capability is
 * `{name, description, zod input, handler}`; every handler IMPORTS the same
 * lib function the API route uses — never a re-implementation, never an HTTP
 * hop to a secret-gated route (the harness rule applied to tools: if the
 * handler cannot import the decision, the registry is scoring a copy).
 *
 * Execution context is the turn's RLS-scoped client (auth.db): the copilot
 * reads exactly what the signed-in desk can read — own plane + released
 * market rows + coarsened sibling signals. Reads that touch P&C-flagged
 * deal rows exclude them inside the query (X12.5 — enforced by construction,
 * not by prompt). The ONLY service-role touch is dynamic and one-purpose:
 * propose_outreach's draft insert and the X16.1 ownership refresh (shared
 * reference data, RLS select-only) go through module-owned admin helpers;
 * every READ here stays on the scoped client.
 */

export interface CapabilityContext {
  /** the turn's RLS-scoped client — the ONLY db handle a handler ever gets */
  db: SupabaseClient;
  tenantId: string;
  deskId: string | null;
  now: Date;
  /** the turn's thread is P&C-marked: handlers that would surface thread- or
   *  deal-linked content from it must refuse (X12.5/acceptance 5) */
  threadIsPrivate: boolean;
  /** deal linkage for reuse lookups (chat_threads.linked_refs) */
  linkedRefs?: { vessel_imo?: number | null; negotiation_id?: string | null; cargo_order_id?: string | null; fixture_id?: string | null; estimate_id?: string | null } | null;
  /** X55.4: whose execution this is. The loop's env stamps `loop:<id>` — the
   *  lane capability runs its long synchronous phase-drive branch ONLY for
   *  that caller (the loop-run route carries the 800 s ceiling that branch
   *  needs); every other caller keeps the short fire-and-confirm shape. */
  turnId?: string | null;
}

export interface CapabilityResult {
  /** planner/compose-facing rendering — what lands in the reply window */
  summary: string;
  /** the full structured payload persisted in the stage outcome */
  payload: Record<string, unknown>;
  /** evidence/source row ids this result derives from (X12.8.4 traceability:
   *  answer chip → stage outcome → capability result → evidence row) */
  evidence_refs: string[];
  /** gaps the compose layer must name (a gap is an answer) */
  gaps: string[];
}

export interface Capability {
  name: string;
  class: "read" | "engine" | "draft";
  /** planner-facing doctrine, incl. per-capability usage notes (X12.4) */
  description: string;
  input: z.ZodType;
  handler: (args: Record<string, unknown>, ctx: CapabilityContext) => Promise<CapabilityResult>;
  /** a reused outcome older than this is re-run, not trusted (X12.8.3) */
  freshnessHours: number;
  /** X21.2 Phase 1 — value-of-information metadata: the future allocator's
   *  inputs. cost is an order-of-magnitude hint, produces the fields this
   *  fills, impact the heuristic decision weight. SHADOW LOGGING ONLY in
   *  Phase 1 — nothing allocates yet; cure ladders and doctrines unchanged. */
  voi?: CapabilityVoi;
  /** per-capability wall-clock override — a model-batch engine cannot live inside the 45 s default */
  timeoutMs?: number;
}

export interface CapabilityVoi {
  cost: "free" | "cheap" | "priced";
  produces: string[];
  impact: "high" | "medium" | "low";
}

const IMPACT_RANK = { high: 3, medium: 2, low: 1 } as const;
const COST_RANK = { free: 1, cheap: 2, priced: 3 } as const;

/** The Phase-1 shadow score: impact-per-cost as a plain number, logged on
 *  every call (the runner attaches it to the stage outcome). Heuristic, not
 *  calibrated — Phase 4 tunes these from the flywheel. */
export function shadowScore(voi: CapabilityVoi | undefined): { cost: string; impact: string; score: number } | null {
  if (!voi) return null;
  return { cost: voi.cost, impact: voi.impact, score: Math.round((IMPACT_RANK[voi.impact] / COST_RANK[voi.cost]) * 100) / 100 };
}

export class CapabilityError extends Error {}

const qErr = (table: string, error: { message: string } | null): void => {
  // a swallowed read error becomes "empty ledger" presented as truth — every
  // capability fails its own slice loudly instead (named in context_pack.gaps)
  if (error) throw new CapabilityError(`${table} read failed: ${error.message}`);
};

const hoursAgo = (now: Date, h: number): string => new Date(now.getTime() - h * 3600_000).toISOString();

const PRIVATE_REFUSAL: CapabilityResult = {
  summary: "this thread is marked private (P&C) — nothing is retrieved from it",
  payload: { refused: "private_thread" },
  evidence_refs: [],
  gaps: ["thread marked private — content excluded by construction"],
};

/* ─────────────────────────── READ class ─────────────────────────── */

import { matchRange, rangeMembership, type RangeMembership } from "@/lib/engine/matching/ranges";
import { matchPortCode, isRoutingPortCode } from "@/lib/engine/matching/candidates";
import { inferOpeningStates } from "@/lib/engine/matching/ais-openings";
import { willingnessRiskVerdict, isUaCreditPort, UA_CREDIT_PORTS } from "@/lib/engine/matching/willingness";
import { matchOpenMarker } from "@/lib/discovery/open-markers";
import { assessBallast } from "@/lib/ais/ballast";
import { resolveRegion } from "@/lib/market-cells";
import { declaredOpenValidity } from "@/lib/vessels/declared-opens";

/** X42.4 doctrine, applied to declared_opens (the X42.6 interim table — its
 *  migration is 0127, X55.7): a declared open is a position claim for its
 *  WINDOW; it expires 3 days after the window's last date (0085's
 *  valid_until = max(end) + 3d rule, the same arithmetic), else decays as
 *  heard_at + 10d (X42.21d). The rule itself lives in ONE module —
 *  lib/vessels/declared-opens — so no reader can fork it (X55.7); this
 *  re-export keeps the read plane's historic import path for the constant. */
export { DECLARED_OPEN_GRACE_MS } from "@/lib/vessels/declared-opens";

const tonnage_search: Capability = {
  name: "tonnage_search",
  class: "read",
  freshnessHours: 24, // positions decay fast — a day-old opening is already stale color
  description:
    "who is open, where — own extracted positions ∪ released market tonnage ∪ AIS-inferred openings. " +
    "Accepts free-text areas via the range grammar (\"danube\", \"ecsa\", \"skaw-passero\"). " +
    "Quote open_date with its freshness; an AIS-inferred opening is marked as inferred, never blended with reported ones.",
  input: z.object({
    area: z.string().nullish(),
    vessel_class: z.string().nullish(),
    dwt_max: z.number().positive().nullish(),
    dwt_min: z.number().positive().nullish(),
    /** X16.6a: a destination ISO class — when set, each candidate carries the
     *  risky-destination willingness gate (named list only; never a general
     *  familiarity filter) */
    destination_class: z.string().nullish(),
    limit: z.number().int().min(1).max(50).default(15),
  }),
  handler: async (args, ctx) => {
    const a = tonnage_search.input.parse(args) as {
      area?: string | null; vessel_class?: string | null; dwt_max?: number | null; dwt_min?: number | null; limit: number;
    };
    const gaps: string[] = [];
    const range = a.area ? matchRange(a.area) : null;
    // X55.10: range membership is the gazetteer's (the artifact is demoted to
    // routability) — one warm read per ask; an unreadable gazetteer is a NAMED
    // gap and the result honestly unscoped, never the artifact's member set.
    // Baseline members the gazetteer does not know ride the note, named.
    let rangeM: RangeMembership | null = null;
    if (range) {
      try {
        rangeM = await rangeMembership(ctx.db, range);
        if (rangeM.note) gaps.push(rangeM.note);
        if (rangeM.matchCodes.length === 0) {
          // a known range with zero gazetteer members is a curation/gazetteer
          // bug — loud, and the result is honestly UNSCOPED rather than
          // silently empty (the "not in the grammar" discipline below)
          gaps.push(`"${a.area}" is the ${range.key} range but the gazetteer holds NO member with coordinates — results are UNFILTERED, not area-scoped (X55.10)`);
          rangeM = null;
        }
      } catch (e) {
        gaps.push(`the gazetteer read failed (${(e as Error).message.slice(0, 120)}) — "${a.area}" membership is unknown, results are UNFILTERED, not area-scoped (X55.10)`);
      }
    }
    const rangePorts = rangeM?.matchCodes ?? null;
    // an area the grammar does not know must NOT silently become "unfiltered
    // global results labeled with the area" — that is a constraint claimed
    // applied that was never applied (round-1 HIGH). Named, and the result
    // is honestly global.
    if (a.area && !range) gaps.push(`"${a.area}" is not in the range grammar (known: skaw-passero, continent, usg, ecsa, wci) — results are UNFILTERED, not area-scoped`);
    const out: Record<string, unknown>[] = [];
    const evidence_refs: string[] = [];

    // own positions (tenant-scoped by the view's RLS)
    let q = ctx.db.from("open_tonnage_current")
      .select("subject_key, imo, vessel_name, vessel_class, dwt, window_from, last_seen_at, combined_confidence, n_evidence")
      .order("last_seen_at", { ascending: false })
      .limit(100);
    if (a.vessel_class) q = q.ilike("vessel_class", a.vessel_class);
    if (a.dwt_max) q = q.lte("dwt", a.dwt_max);
    if (a.dwt_min) q = q.gte("dwt", a.dwt_min);
    const { data: own, error: ownErr } = await q;
    qErr("open_tonnage_current", ownErr);
    // the current view exposes no position text — recover it from the latest
    // open_tonnage evidence payload per imo (same pattern as matching/pool.ts)
    // so own tonnage can earn a ring instead of always sorting cold.
    const ownImos = [...new Set((own ?? []).map((r) => r.imo as number | null).filter((x): x is number => x != null))];
    const ownPortByImo = new Map<number, string>();
    if (ownImos.length) {
      const { data: ownEv, error: ownEvErr } = await ctx.db.from("evidence")
        .select("imo, payload, observed_at")
        .eq("fact_type", "open_tonnage")
        .eq("quarantined", false)
        .in("imo", ownImos)
        .order("observed_at", { ascending: false })
        .limit(500);
      qErr("evidence(open_tonnage payloads)", ownEvErr);
      for (const row of ownEv ?? []) {
        if (row.imo == null || ownPortByImo.has(row.imo as number)) continue;
        const p = (row.payload ?? {}) as { load_port?: string | null };
        if (p.load_port?.trim()) {
          // a routing code when the matcher knows the text, raw text otherwise —
          // the ring cascade matches codes exactly and resolves text to a basin
          const t = p.load_port.trim();
          ownPortByImo.set(row.imo as number, matchPortCode(t) ?? t);
        }
      }
    }
    for (const r of own ?? []) {
      out.push({
        source: "own", imo: r.imo, vessel: r.vessel_name, class: r.vessel_class, dwt: r.dwt,
        open_port: r.imo != null ? ownPortByImo.get(r.imo as number) ?? null : null,
        confidence: r.combined_confidence, n_evidence: r.n_evidence, last_seen_at: r.last_seen_at,
      });
      // subject_key is a LOGICAL key ('imo:123'), not an evidence row id — it is
      // not pushed to evidence_refs (the traceability chain needs table row ids).
    }

    // X42.18(d) — the desk's DECLARED opens join the read plane alongside
    // evidence-derived own positions (the 266 hand-loaded positions; the
    // X42.6 interim until evidence-derived opens reach parity). tenant_id is
    // filtered EXPLICITLY as defense in depth: the table predates its
    // migration (0127, X55.7 — RLS lands there) and the worker path is
    // service-role, which bypasses RLS, so the filter is never delegated to
    // the client. Every column read is defensive and a shape change surfaces
    // as a named gap, never a silent empty.
    //
    // X52.9.2: the ABSORPTION of declared_opens into the evidence lane is
    // COMMISSIONED (a migration + lane replay), deliberately not built —
    // X55.7 gates it on the MEASURED parity pair (declared_opens_parity on
    // the open-tonnage read; X42.18's own condition), never an assumption.
    // Until it lands, this read plane carries the validity window itself —
    // the ONE shared rule (lib/vessels/declared-opens, X55.7) — and a row
    // PAST its window reads as stale/expired NAMED per row in the gaps,
    // never silently absent.
    if (a.vessel_class) {
      gaps.push(`declared desk opens carry no vessel_class column — excluded from this class-filtered read rather than claimed as matching "${a.vessel_class}"`);
    } else {
      const { data: declared, error: declErr } = await ctx.db.from("declared_opens")
        .select("*")
        .eq("tenant_id", ctx.tenantId)
        .order("heard_at", { ascending: false })
        .limit(300);
      if (declErr) {
        gaps.push(`declared_opens read failed (${declErr.message}) — the desk's declared positions are absent from this read, named not silent`);
      } else {
        const nowMs = ctx.now.getTime(); // the environment clock, never the wall — replayability (X52.9.2's pin caught the drift)
        const expiredRows: string[] = [];
        for (const row of declared ?? []) {
          const r = row as Record<string, unknown>;
          const openPort = (r.open_port ?? r.open_area ?? null) as string | null;
          const endIso = (r.open_date_to ?? r.open_to ?? null) as string | null;
          // X55.7: the ONE shared validity rule (declared end + 3d, else
          // heard + 10d decay) — past its window the row is stale/expired,
          // out of the live list, NAMED per row below with the rule's basis
          const verdict = declaredOpenValidity(r, nowMs);
          if (!verdict.valid) {
            expiredRows.push(`${(r.vessel_name as string | null) ?? "?"} (${verdict.basis})`);
            continue;
          }
          if (a.dwt_max && Number(r.dwt) > a.dwt_max) continue;
          if (a.dwt_min && Number(r.dwt) < a.dwt_min) continue;
          if (rangePorts && !(openPort && rangePorts.includes(String(openPort).toUpperCase()))) continue;
          out.push({
            source: "declared", // desk-reported, never blended with evidence-derived
            imo: null, vessel: r.vessel_name, class: null, dwt: r.dwt,
            open_port: openPort,
            open_date: r.open_date_from ?? null, open_date_to: endIso,
            heard_at: r.heard_at ?? null,
            // X55.7 item 3: the validity verdict rides EVERY declared row —
            // the loop reaches this read through executeCapabilityCall, so
            // the heard-opens candidate source carries its verdict per row
            valid_now: true, valid_basis: verdict.basis,
          });
        }
        if (expiredRows.length > 0) {
          gaps.push(
            `${expiredRows.length} declared open(s) past the X42.4/X42.21d validity window (declared end + 3d, else heard + 10d decay) read as stale/expired, off the live list: ` +
            `${expiredRows.slice(0, 10).join("; ")}${expiredRows.length > 10 ? `; … +${expiredRows.length - 10} more` : ""}`,
          );
        }
      }
    }

    // released market tonnage (market_read policy: released + participation)
    let mq = ctx.db.from("market_tonnage")
      .select("imo, vessel_name, vessel_class, dwt, open_port, open_date, last_cargo, corroboration_n, released_at, sanctions_flag")
      .eq("is_released", true)
      .order("open_date", { ascending: true, nullsFirst: false })
      .limit(100);
    if (a.vessel_class) mq = mq.ilike("vessel_class", a.vessel_class);
    if (a.dwt_max) mq = mq.lte("dwt", a.dwt_max);
    if (a.dwt_min) mq = mq.gte("dwt", a.dwt_min);
    const { data: mkt, error: mktErr } = await mq;
    qErr("market_tonnage", mktErr);
    for (const r of mkt ?? []) {
      if (rangePorts && !(r.open_port && rangePorts.includes(String(r.open_port).toUpperCase()))) continue;
      out.push({
        source: "market", imo: r.imo, vessel: r.vessel_name, class: r.vessel_class, dwt: r.dwt,
        open_port: r.open_port, open_date: r.open_date, last_cargo: r.last_cargo,
        corroboration_n: r.corroboration_n, sanctions_flag: r.sanctions_flag, released_at: r.released_at,
      });
    }

    // AIS-inferred openings — the three-state ladder (X14.3): discharging /
    // open / departed_ballast, each with its basis and the ballast evidence
    // behind the departed leg
    const { data: calls, error: callsErr } = await ctx.db.from("port_calls")
      .select("imo, port, first_seen_at, last_seen_at, departed_at")
      .gte("last_seen_at", hoursAgo(ctx.now, 24 * 30))
      .order("last_seen_at", { ascending: false })
      .limit(500);
    qErr("port_calls", callsErr);
    const { data: posRows, error: posErr } = await ctx.db.from("vessel_positions")
      .select("imo, draught_m, destination_text, observed_at, lat, lon")
      .gte("observed_at", hoursAgo(ctx.now, 24 * 30))
      .order("observed_at", { ascending: false })
      .limit(1000);
    qErr("vessel_positions", posErr);
    const { data: draftRows, error: draftErr } = await ctx.db.from("vessels").select("imo, summer_draft_m, dwt").limit(10000);
    qErr("vessels", draftErr);
    const summerByImo = new Map((draftRows ?? []).map((v) => [v.imo as number, (v.summer_draft_m as number | null) ?? null]));
    const latestFix = new Map<number, { draught_m: number | null; destination_text: string | null; observed_at: string; lat: number | null; lon: number | null }>();
    for (const p of posRows ?? []) {
      if (!latestFix.has(p.imo as number)) latestFix.set(p.imo as number, { draught_m: (p.draught_m as number | null) ?? null, destination_text: (p.destination_text as string | null) ?? null, observed_at: p.observed_at as string, lat: (p.lat as number | null) ?? null, lon: (p.lon as number | null) ?? null });
    }
    const lastCallAt = new Map<number, string>();
    for (const c of calls ?? []) {
      if (!lastCallAt.has(c.imo as number)) lastCallAt.set(c.imo as number, c.last_seen_at as string);
    }
    const inferred = inferOpeningStates(
      (calls ?? []).map((c) => ({ imo: c.imo as number, port: c.port as string, first_seen_at: c.first_seen_at as string, last_seen_at: c.last_seen_at as string, departed_at: c.departed_at as string | null })),
      {
        smallTonnageByImo: (imo) => {
          const d = (draftRows ?? []).find((v) => (v.imo as number) === imo)?.dwt as number | null | undefined;
          return d != null && d <= 30_000;
        },
        ballastByImo: (imo) => {
          const fix = latestFix.get(imo);
          if (!fix?.draught_m) return null;
          return assessBallast({ draughtM: fix.draught_m, summerDraftM: summerByImo.get(imo) ?? null, draughtObservedAt: fix.observed_at, lastPortCallAt: lastCallAt.get(imo) ?? null, now: ctx.now });
        },
        destinationByImo: (imo) => {
          // AIS destination text as broadcast (0056) — free text, resolved to
          // a code when the registry matcher knows it, passed through raw
          // otherwise (never a guess; an open marker is not a port — it is
          // the X14.2b signal, read by openMarkerByImo below)
          const t = latestFix.get(imo)?.destination_text;
          if (!t || !t.trim() || matchOpenMarker(t)) return null;
          return matchPortCode(t) ?? t.trim().toUpperCase();
        },
        openMarkerByImo: (imo) => matchOpenMarker(latestFix.get(imo)?.destination_text),
      },
    );
    let portlessOpenSignals = 0;
    for (const o of inferred) {
      if (rangePorts && !(o.open_port && rangePorts.includes(String(o.open_port).toUpperCase()))) {
        // X14.2b: a self-declared open vessel with NO readable position is
        // dropped from the area-scoped list — named, never silent (she
        // exists; her area simply cannot be verified)
        if (o.state === "open_signal" && o.open_port == null) portlessOpenSignals++;
        continue;
      }
      out.push({
        source: "ais_inferred", imo: o.imo, open_port: o.open_port, open_date: o.open_date,
        opening_state: o.state, opens_in_hours: o.opens_in_hours ?? null, idle_hours: o.idle_hours, basis: o.basis,
        ...(o.open_marker ? { open_signal: o.open_marker } : {}),
      });
    }
    if (portlessOpenSignals > 0) {
      gaps.push(`${portlessOpenSignals} vessel(s) broadcasting "TO ORDER"-class self-declared open (X14.2b) are NOT in the area-scoped list — no readable position; their area cannot be verified`);
    }

    // X16 cascade: every candidate keeps its ring, its mailbox state, and —
    // for a named risk destination — the willingness gate (X16.5/X16.6a).
    // Batch reads: evidence for mailbox sightings + UA-call recency, both
    // error-checked.
    const resultImos = [...new Set(out.map((v) => v.imo as number | null).filter((x): x is number => x != null))];
    const mailboxByImo = new Set<number>();
    const lastRiskCallByImo = new Map<number, string>();
    if (resultImos.length) {
      const { data: ev, error: evErr } = await ctx.db.from("evidence")
        .select("imo")
        .in("imo", resultImos)
        .limit(500);
      qErr("evidence", evErr);
      for (const r of ev ?? []) mailboxByImo.add(r.imo as number);
      // X23.7: UA-CREDIT ports only (Reni/Izmail/Ust-Dunaysk) — Sulina is
      // Romanian territory: a roads anchorage is Danube-system evidence for
      // the rings, never a Ukrainian call for the willingness credit/gate.
      // X55.9: the allowlist comes from the ONE shared willingness module,
      // and is enforced again IN CODE below — a UA port off the list never
      // earns the credit, whatever the query handed back.
      const { data: riskCalls, error: rcErr } = await ctx.db.from("port_calls")
        .select("imo, port, last_seen_at")
        .in("imo", resultImos)
        .in("port", [...UA_CREDIT_PORTS])
        .order("last_seen_at", { ascending: false })
        .limit(1000);
      qErr("port_calls", rcErr);
      for (const c of riskCalls ?? []) {
        if (!isUaCreditPort(c.port as string | null)) continue; // the second wall — the allowlist in code (X55.9)
        if (!lastRiskCallByImo.has(c.imo as number)) lastRiskCallByImo.set(c.imo as number, c.last_seen_at as string);
      }
    }
    const destClass = (a as { destination_class?: string }).destination_class;
    for (const v of out) {
      const imo = v.imo as number | null;
      v.mailbox_known = imo != null && mailboxByImo.has(imo);
      // departed_ballast: open_port is her DESTINATION (open-on-arrival), not
      // where she is — it feeds `destination`, never `currentPort`. Basin comes
      // from the vessel's own port, NEVER from the search text (feeding a.area
      // here fabricated Ring 2 willingness evidence for every candidate).
      const isBallast = v.opening_state === "departed_ballast";
      const port = (v.open_port as string | null) ?? null;
      const ringInput = {
        currentPort: isBallast ? null : port,
        currentBasin: isBallast ? null : resolveRegion(port),
        state: (v.opening_state as "discharging" | "open" | "departed_ballast" | "open_signal" | undefined) ?? "unknown" as const,
        open_marker: (v.open_signal as string | null) ?? null,
        destination: isBallast ? port : null,
        ballastNm: null,
        lastRiskCallAt: imo != null ? lastRiskCallByImo.get(imo) ?? null : null,
        now: ctx.now,
      };
      const ra = assignRing(ringInput);
      v.ring = ra.ring;
      v.ring_reason = ra.reason;
      if (ra.via_open_marker) v.via_open_marker = true;
      if (imo != null && lastRiskCallByImo.has(imo)) v.ua_call_recency = uaCallRecencyTier(lastRiskCallByImo.get(imo)!, ctx.now);
      if (destClass) {
        const gate = riskDestinationGate(destClass, imo != null ? lastRiskCallByImo.get(imo) ?? null : null, 90);
        v.risk_gate = gate.verdict;
        v.risk_gate_reason = gate.reason;
      }
    }
    // X16.1 enrichment join: the licensed ownership record rides the shortlist
    // (commercial manager = who fixes her; registry_confirmed, fetch date on it)
    if (resultImos.length) {
      const { data: owners, error: oErr } = await ctx.db.from("vessel_ownership")
        .select("imo, commercial_manager, commercial_manager_imo, commercial_manager_country, operator, beneficial_owner, confirmation_tier, fetched_at")
        .in("imo", resultImos)
        .limit(1000);
      qErr("vessel_ownership", oErr);
      const byImo = new Map((owners ?? []).map((o) => [o.imo as number, o]));
      for (const v of out) {
        const o = v.imo != null ? byImo.get(v.imo as number) : undefined;
        if (!o) continue;
        v.commercial_manager = o.commercial_manager ?? null;
        v.commercial_manager_imo = o.commercial_manager_imo ?? null;
        v.commercial_manager_country = o.commercial_manager_country ?? null;
        v.operator = o.operator ?? null;
        v.beneficial_owner = o.beneficial_owner ?? null;
        v.ownership_tier = o.confirmation_tier;
        v.ownership_fetched_at = o.fetched_at;
      }
    }

    // ── X23: willingness as the PRIMARY axis. Cohort A (proven UA callers +
    // operator-inherited) splits from Cohort B; ballast heading AWAY is
    // struck and named; recency is worth more than breadth (the caller rate
    // halves at six months — X23's own finding). The ring fields stay on
    // every row as evidence; the willingness score is the sort.
    const operatorHasCaller = new Set<string>();
    for (const v of out) {
      const imo = v.imo as number | null;
      const key = (v.commercial_manager_imo as number | null)?.toString() ?? (v.commercial_manager as string | null) ?? null;
      if (key && imo != null && lastRiskCallByImo.has(imo)) operatorHasCaller.add(key);
    }
    let struckCount = 0;
    const quarantinedRows: string[] = [];
    const scored: Record<string, unknown>[] = [];
    for (const v of out) {
      const imo = v.imo as number | null;
      const state = v.opening_state as string | undefined;
      const dest = state === "departed_ballast" ? (v.open_port as string | null) : null;
      // X55.9 — the SAME willingness risk verdict the x40 lane applies (one
      // shared module): a lane-quarantined hull (dwell >45d, a blocked-port
      // fossil position) never ranks cohort-A in chat. The verdict is NAMED
      // per hull in the gaps — never a silent divergence from the board.
      const fix = imo != null ? latestFix.get(imo) : undefined;
      const wv = willingnessRiskVerdict({
        daysStationary: typeof v.idle_hours === "number" ? (v.idle_hours as number) / 24 : null,
        position: fix?.lat != null && fix?.lon != null ? { lat: fix.lat, lon: fix.lon } : null,
        // a departed_ballast row's open_port IS her destination (open-on-arrival)
        destinationCode: dest,
        destinationText: fix?.destination_text ?? null,
        openPortCode: dest == null ? ((v.open_port as string | null) ?? null) : null,
      });
      if (wv.quarantined) {
        quarantinedRows.push(`${(v.vessel as string | null) ?? `IMO ${imo}`} — ${wv.reasons.join("; ")}`);
        continue;
      }
      const destCode = danubeCode(dest);
      // X23.2's C1 is IDLE and ballast — a moving ballaster is trajectory,
      // not C1; an idle vessel earns C1 only on draught evidence (recomputed
      // here from the same fix the ladder used, never assumed)
      let condition: "idle_ballast" | "laden_or_discharging" | "idle_not_ballast" | "indeterminate" | "unknown";
      if (state === "discharging") {
        condition = "laden_or_discharging";
      } else if (state === "departed_ballast") {
        condition = "idle_not_ballast"; // moving — the trajectory bonus is her score
      } else if (state === "open" && imo != null) {
        const fix = latestFix.get(imo);
        const b = fix?.draught_m
          ? assessBallast({ draughtM: fix.draught_m, summerDraftM: summerByImo.get(imo) ?? null, draughtObservedAt: fix.observed_at, lastPortCallAt: lastCallAt.get(imo) ?? null, now: ctx.now })
          : null;
        condition = b?.state === "ballast" ? "idle_ballast" : b?.state === "not_ballast" ? "idle_not_ballast" : "unknown";
      } else {
        condition = "unknown"; // open_signal/own/market: no state evidence — named
      }
      const ring = (v.ring as number | undefined) ?? 4;
      const position = ring <= 1 ? "danube_system" as const : ring === 2 ? "black_sea_marmara" as const : ring === 3 ? "near_med" as const : "far" as const;
      // trajectory: strike ONLY on a POSITIVE outside resolution. danubeCode
      // returns uppercased TEXT for unresolved destinations — text is not a
      // code, and text is never "away". A dest that resolves nowhere
      // (ISTANBUL until the matcher learns it, a typo) is "none", and a dest
      // that positively resolves outside the corridor is struck (X23.2).
      const inCorridor = (code: string | null): boolean =>
        code != null && (["UAREN", "UAIZM", "UAUST"].includes(code) ||
          DANUBE_SYSTEM_PORTS.has(code) || riverSegment(code) != null || DANUBE_CORRIDOR_PORTS.has(code));
      // a positive resolution is a routing code OR a resolvable name — text
      // that resolves neither way is "none", never struck
      const resolvedOutside = destCode != null && !inCorridor(destCode) && !BLACK_SEA_MARMARA_PORTS.has(destCode)
        ? (isRoutingPortCode(destCode) || matchPortCode(dest!) != null)
        : false;
      const trajectory =
        destCode && ["UAREN", "UAIZM", "UAUST"].includes(destCode) ? "ua_river_bound" as const :
        destCode && (DANUBE_SYSTEM_PORTS.has(destCode) || riverSegment(destCode) != null || DANUBE_CORRIDOR_PORTS.has(destCode)) ? "danube_system_bound" as const :
        destCode && BLACK_SEA_MARMARA_PORTS.has(destCode) ? "black_sea_bound" as const :
        v.open_signal ? "to_order" as const :
        resolvedOutside ? "ballast_away" as const :
        "none" as const;
      const operatorKey = (v.commercial_manager_imo as number | null)?.toString() ?? (v.commercial_manager as string | null) ?? null;
      const w = scoreWillingness({
        condition, position, trajectory,
        lastUaCallAt: imo != null ? lastRiskCallByImo.get(imo) ?? null : null,
        operatorKey,
        operatorHasProvenCaller: operatorKey != null && operatorHasCaller.has(operatorKey),
        now: ctx.now,
      });
      if (w.struck) { struckCount++; continue; }
      v.willingness_score = w.score;
      v.cohort = w.cohort;
      v.willingness_proven = w.proven;
      v.willingness_inherited = w.inherited;
      v.willingness_breakdown = w.breakdown;
      scored.push(v);
    }
    if (struckCount > 0) gaps.push(`${struckCount} candidate(s) struck: in ballast heading AWAY from the region (X23.2 — a ballaster with a fixed destination elsewhere is not a candidate here)`);
    if (quarantinedRows.length > 0) gaps.push(
      `${quarantinedRows.length} candidate(s) quarantined by the X40.5d willingness risk verdict — the lane's own checks over one shared module, so chat reads what the board reads (X55.9): ` +
      quarantinedRows.slice(0, 8).join("; ") + (quarantinedRows.length > 8 ? `; … +${quarantinedRows.length - 8} more` : ""),
    );
    // the sort: cohort A first (score desc), then B (score desc); X23.4 —
    // never look past rank 200 for a willing vessel
    scored.sort((x, y) =>
      ((x.cohort === "A" ? 0 : 1) - (y.cohort === "A" ? 0 : 1)) ||
      ((y.willingness_score as number) - (x.willingness_score as number)) ||
      (Number(y.mailbox_known) - Number(x.mailbox_known)),
    );
    out.length = 0;
    out.push(...scored);
    const cohortAN = scored.filter((v) => v.cohort === "A").length;
    if (scored.length > 0) gaps.push(`cohort split (X23.1): ${cohortAN} willing (A: proven + operator-inherited) of ${scored.length} — separate outreach populations, separate messaging; B is only worked if A cannot cover the stem`);

    const trimmed = out.slice(0, a.limit);
    if (out.length === 0) gaps.push(`no tonnage found${a.area ? ` in "${a.area}"` : ""}${a.vessel_class ? ` for class ${a.vessel_class}` : ""} across own positions, the released market plane, and AIS-inferred openings`);
    return {
      summary: trimmed.length
        ? `${trimmed.length} open vessel(s)${a.area ? (range ? ` (${a.area})` : ` (global — "${a.area}" not in the range grammar)`) : ""}: ` + trimmed.map((v) => `${v.vessel ?? `IMO ${v.imo}`} ${v.dwt ? `${v.dwt}dwt` : ""} [${v.source}]`).join("; ")
        : `no open tonnage${a.area ? ` in "${a.area}"` : ""}`,
      payload: { vessels: trimmed, range: range ?? null, total_found: out.length },
      evidence_refs,
      gaps,
    };
  },
};

const cargo_search: Capability = {
  name: "cargo_search",
  class: "read",
  freshnessHours: 24,
  description:
    "what stems are working — own cargo orders ∪ released market cargoes. " +
    "Filter by commodity/ports/quantity; every stem carries its laycan and quantity, never a bare rate.",
  input: z.object({
    commodity: z.string().nullish(),
    load_port: z.string().nullish(),
    disch_port: z.string().nullish(),
    qty_min: z.number().positive().nullish(),
    limit: z.number().int().min(1).max(50).default(15),
  }),
  handler: async (args, ctx) => {
    const a = cargo_search.input.parse(args) as { commodity?: string | null; load_port?: string | null; disch_port?: string | null; qty_min?: number | null; limit: number };
    const out: Record<string, unknown>[] = [];
    const evidence_refs: string[] = [];
    const { data: own, error: ownErr } = await ctx.db.from("open_cargo_current")
      .select("subject_key, fact_type, combined_confidence, n_evidence, window_from, last_seen_at")
      .order("last_seen_at", { ascending: false })
      .limit(100);
    qErr("open_cargo_current", ownErr);
    for (const r of own ?? []) {
      out.push({ source: "own", subject_key: r.subject_key, confidence: r.combined_confidence, n_evidence: r.n_evidence, last_seen_at: r.last_seen_at });
      // subject_key is a LOGICAL key ('imo:123'), not an evidence row id — it is
      // not pushed to evidence_refs (the traceability chain needs table row ids).
    }
    let mq = ctx.db.from("market_cargoes")
      .select("commodity, qty_mt, load_port, disch_port, laycan_from, laycan_to, terms_headline, corroboration_n, released_at")
      .eq("is_released", true)
      .order("released_at", { ascending: false })
      .limit(100);
    if (a.qty_min) mq = mq.gte("qty_mt", a.qty_min);
    const { data: mkt, error: mktErr } = await mq;
    qErr("market_cargoes", mktErr);
    const matchText = (s: unknown, needle?: string | null) => !needle || String(s ?? "").toLowerCase().includes(needle.toLowerCase());
    for (const r of mkt ?? []) {
      if (!matchText(r.commodity, a.commodity)) continue;
      if (!matchText(r.load_port, a.load_port)) continue;
      if (!matchText(r.disch_port, a.disch_port)) continue;
      out.push({
        source: "market", commodity: r.commodity, qty_mt: r.qty_mt, load_port: r.load_port, disch_port: r.disch_port,
        laycan: [r.laycan_from, r.laycan_to].filter(Boolean).join(" → ") || null,
        terms: r.terms_headline, corroboration_n: r.corroboration_n, released_at: r.released_at,
      });
    }
    const trimmed = out.slice(0, a.limit);
    const gaps = out.length === 0 ? ["no cargo stems found on own orders or the released market plane for those filters"] : [];
    return {
      summary: trimmed.length
        ? `${trimmed.length} stem(s): ` + trimmed.map((s) => `${s.commodity ?? s.subject_key} ${s.qty_mt ? `${s.qty_mt}mt` : ""} ${s.load_port ? `${s.load_port}→${s.disch_port}` : ""} [${s.source}]`).join("; ")
        : "no stems on the ledgers",
      payload: { stems: trimmed, total_found: out.length },
      evidence_refs,
      gaps,
    };
  },
};

const port_call_history: Capability = {
  name: "port_call_history",
  class: "read",
  freshnessHours: 24 * 30, // trade history decays slowly — a call is a fact
  description:
    "who actually TRADES to a port or area — AIS port calls, ranked by recency. " +
    "The revealed-willingness read: a vessel that called the Danube three times this year is a different prospect than one that never has.",
  input: z.object({
    port: z.string(),
    limit: z.number().int().min(1).max(50).default(20),
  }),
  handler: async (args, ctx) => {
    const a = port_call_history.input.parse(args) as { port: string; limit: number };
    const code = matchPortCode(a.port) ?? a.port.toUpperCase();
    const range = matchRange(a.port);
    // X55.10: the range's member set is the gazetteer's; matchCodes carries
    // the artifact-era alias keys too, so calls recorded under a baked code
    // still match their gazetteer member. Baseline members the gazetteer does
    // not know ride the note — named, never silently absent.
    let ports: string[];
    let rangeNote: string | null = null;
    if (range) {
      const m = await rangeMembership(ctx.db, range);
      ports = m.matchCodes;
      rangeNote = m.note;
    } else {
      ports = [code];
    }
    // a full-gazetteer range can carry hundreds of members — chunk the `in`
    // (PostgREST URL ceilings) and merge; never a truncated member list
    const CHUNK = 150;
    const chunks: string[][] = [];
    for (let i = 0; i < ports.length; i += CHUNK) chunks.push(ports.slice(i, i + CHUNK));
    const merged: Record<string, unknown>[] = [];
    for (const part of chunks) {
      const { data: calls, error } = await ctx.db.from("port_calls")
        .select("imo, port, first_seen_at, last_seen_at, departed_at, fixes_count, source")
        .in("port", part)
        .order("last_seen_at", { ascending: false })
        .limit(200);
      qErr("port_calls", error);
      merged.push(...(calls ?? []));
    }
    merged.sort((x, y) => String(y.last_seen_at ?? "").localeCompare(String(x.last_seen_at ?? "")));
    const calls = merged.slice(0, 200);
    // vessel names for the callers
    const imos = [...new Set((calls ?? []).map((c) => c.imo as number))];
    const { data: vessels, error: vErr } = imos.length
      ? await ctx.db.from("vessels").select("imo, name, dwt, vessel_class").in("imo", imos)
      : { data: [], error: null };
    qErr("vessels", vErr);
    const nameOf = new Map((vessels ?? []).map((v) => [v.imo as number, v]));
    const history = (calls ?? []).slice(0, a.limit).map((c) => ({
      imo: c.imo,
      vessel: nameOf.get(c.imo as number)?.name ?? null,
      class: nameOf.get(c.imo as number)?.vessel_class ?? null,
      port: c.port, last_seen_at: c.last_seen_at, departed_at: c.departed_at,
      open_now: c.departed_at == null,
      fixes: c.fixes_count, source: c.source,
    }));
    const gaps = [
      ...(history.length === 0 ? [`no AIS port calls on record for "${a.port}" — coverage starts when the AIS worker has seen traffic`] : []),
      ...(rangeNote ? [rangeNote] : []),
    ];
    return {
      summary: history.length
        ? `${history.length} call(s) at ${a.port}: ` + history.map((h) => `${h.vessel ?? `IMO ${h.imo}`}${h.open_now ? " (there now)" : ""}`).join("; ")
        : `no recorded calls at ${a.port}`,
      payload: { calls: history, port: a.port, resolved_ports: ports },
      evidence_refs: [],
      gaps,
    };
  },
};

const vessel_lookup: Capability = {
  name: "vessel_lookup",
  class: "read",
  freshnessHours: 12,
  description:
    "one ship, everything held: particulars, the dry-cargo TYPE tag (type_text/type_specific — X46.1a; the lane's type gate reads it), sanctions status, position checks (claimed-vs-AIS verdicts), and this tenant's fixture history on her. " +
    "Fixture history excludes P&C-flagged rows by construction.",
  input: z.object({
    imo: z.number().int().positive().nullish(),
    name: z.string().nullish(),
  }),
  handler: async (args, ctx) => {
    const a = vessel_lookup.input.parse(args) as { imo?: number | null; name?: string | null };
    if (!a.imo && !a.name) throw new CapabilityError("vessel_lookup needs an imo or a name");
    let vq = ctx.db.from("vessels").select("*").limit(3);
    if (a.imo) vq = vq.eq("imo", a.imo);
    else vq = vq.ilike("name", `%${a.name}%`);
    const { data: vessels, error: vErr } = await vq;
    qErr("vessels", vErr);
    const v = (vessels ?? [])[0] as Record<string, unknown> | undefined;
    if (!v) {
      return { summary: `no vessel on the registry for ${a.imo ? `IMO ${a.imo}` : `"${a.name}"`}`, payload: { found: false }, evidence_refs: [], gaps: ["vessel not in the shared registry"] };
    }
    const imo = v.imo as number;
    const [{ data: checks, error: cErr }, { data: fixes, error: fErr }] = await Promise.all([
      ctx.db.from("position_checks").select("claimed_port, claimed_at, distance_nm, verdict, checked_at").eq("imo", imo).order("checked_at", { ascending: false }).limit(5),
      ctx.db.from("fixtures").select("id, fixed_on, subs_status, rate, heard_at").eq("imo", imo).eq("private", false).order("fixed_on", { ascending: false, nullsFirst: false }).limit(10),
    ]);
    qErr("position_checks", cErr);
    qErr("fixtures", fErr);
    return {
      summary: `${v.name ?? `IMO ${imo}`} (${v.vessel_class ?? "class unknown"}, ${v.dwt ?? "?"} dwt) — sanctions: ${v.sanctions_status ?? "unknown"}; ${(fixes ?? []).length} fixture(s) on our ledger`,
      payload: { found: true, vessel: v, position_checks: checks ?? [], fixtures: fixes ?? [] },
      evidence_refs: (fixes ?? []).map((f) => String(f.id)),
      gaps: (checks ?? []).length === 0 ? ["no position checks on record for this vessel (or unreadable at this scope pre-0053)"] : [],
    };
  },
};

export const READ_CAPABILITIES_PART1: Capability[] = [tonnage_search, cargo_search, port_call_history, vessel_lookup];

/* ───────────────── market + signals reads ───────────────── */

import { laneKey, type CellMaps } from "@/lib/market-cells";
import { weightedMomentum } from "@/lib/signals/verdict";
import { assembleVerdict, type VerdictInput } from "@/lib/signals/verdict";
import { computeNegoLead } from "@/lib/signals/nego-lead";
import { pressureRatio, pressureNote } from "@/lib/signals/market-plane-feeds";

/** lane→cell resolution, the same two-map shape the matching routes use. */
async function loadCellMaps(db: SupabaseClient): Promise<CellMaps> {
  const { data: classCells, error: e1 } = await db.from("market_cells").select("id, vessel_class").is("route_id", null);
  const { data: lanes, error: e2 } = await db.from("market_cell_lanes").select("market_cell_id, vessel_class, load_region, disch_region");
  qErr("market_cells", e1);
  qErr("market_cell_lanes", e2);
  return {
    byLane: new Map((lanes ?? []).map((l) => [laneKey(l.vessel_class as string, l.load_region as string, l.disch_region as string), l.market_cell_id as number])),
    byClass: new Map((classCells ?? []).map((c) => [c.vessel_class as string, c.id as number])),
  };
}

import { resolveCell } from "@/lib/market-cells";

const market_read: Capability = {
  name: "market_read",
  class: "read",
  freshnessHours: 6,
  description:
    "cell level + basis for a lane or class: the fitted signals_models level with its note VERBATIM (the note field is the basis sentence — quote it, never paraphrase confidence upward), " +
    "plus cargo/tonnage pressure on the lane. Out-of-coverage is an answer, not an error.",
  input: z.object({
    vessel_class: z.string().nullish(),
    load_port: z.string().nullish(),
    disch_port: z.string().nullish(),
  }),
  handler: async (args, ctx) => {
    const a = market_read.input.parse(args) as { vessel_class?: string | null; load_port?: string | null; disch_port?: string | null };
    const cls = (a.vessel_class ?? "supramax").toLowerCase();
    const gaps: string[] = [];
    const maps = await loadCellMaps(ctx.db);
    const load = a.load_port ?? null;
    const disch = a.disch_port ?? null;
    const cell = resolveCell(maps, cls, load, disch);
    if (!cell) {
      return {
        summary: `no market coverage for ${cls}${load && disch ? ` on ${load}→${disch}` : ""} — the cell set does not extend there`,
        payload: { covered: false, vessel_class: cls, load_port: load, disch_port: disch },
        evidence_refs: [],
        gaps: [`no market cell for ${cls}${load && disch ? ` ${load}→${disch}` : ""} — coverage is stated, not interpolated`],
      };
    }
    // X55.6: the level read is REPOINTED off the legacy anonymized plane
    // (market_index_snapshots, life-support) onto `signals_models` — the
    // monthly partial-pool fit per cell (level, sigma, basis, note), the same
    // source /api/signals/verdict and /api/signals/impact already read.
    const { data: model, error: modelErr } = await ctx.db.from("signals_models")
      .select("level_usd_mt, sigma, basis, note, fitted_at, n_fixtures, n_quotes")
      .eq("market_cell_id", cell.cellId)
      .maybeSingle();
    qErr("signals_models", modelErr);

    // pressure: released cargoes vs tonnage on the lane's load region.
    // A null region must NEVER match another null — unresolvable port text
    // would otherwise compute "lane stats" over exactly the garbage subset
    // (round-1 HIGH). No resolvable lane → the slot says so, empty.
    const loadRegion = resolveRegion(load);
    const dischRegion = resolveRegion(disch);
    let pressure: { cargoes: number; tonnage: number; ratio: number | null; note: string } | null = null;
    if (loadRegion) {
      const [cargoesR, tonnageR] = await Promise.all([
        ctx.db.from("market_cargoes").select("load_port, disch_port").eq("is_released", true).limit(5000),
        ctx.db.from("market_tonnage").select("open_port, vessel_class").eq("is_released", true).limit(5000),
      ]);
      qErr("market_cargoes", cargoesR.error);
      qErr("market_tonnage", tonnageR.error);
      const cargN = (cargoesR.data ?? []).filter((c) => resolveRegion(c.load_port as string | null) === loadRegion && (!dischRegion || resolveRegion(c.disch_port as string | null) === dischRegion)).length;
      const tonN = (tonnageR.data ?? []).filter((t) => resolveRegion(t.open_port as string) === loadRegion && (!t.vessel_class || String(t.vessel_class).toLowerCase() === cls)).length;
      pressure = { cargoes: cargN, tonnage: tonN, ratio: pressureRatio(cargN, tonN), note: pressureNote(cargN, tonN) };
    } else {
      gaps.push("lane not resolvable to a region — pressure is withheld, not computed over the unresolvable tail");
    }

    if (!model) gaps.push(`no fitted level yet for this cell (signals_models, the monthly fit) — pressure is shown, the level is absent (never interpolated)`);
    return {
      summary: [
        model
          ? `${cls} ${loadRegion ?? ""}${dischRegion ? `→${dischRegion}` : ""}: level ${model.level_usd_mt} (fitted ${model.basis}, n=${(model.n_fixtures as number) + (model.n_quotes as number)}, ${String(model.fitted_at).slice(0, 10)}) — ${model.note}`
          : `${cls} ${loadRegion ?? ""}: no fitted level`,
        pressure ? `pressure ${pressure.note}` : "pressure withheld (lane unresolved)",
      ].join("; "),
      payload: {
        covered: true, cell_id: cell.cellId, vessel_class: cls, load_region: loadRegion, disch_region: dischRegion,
        level: model?.level_usd_mt ?? null, level_at: model?.fitted_at ?? null,
        level_basis: (model?.basis as string | undefined) ?? null,
        // the note field is the basis sentence — quote it verbatim, never paraphrase confidence upward
        level_note: (model?.note as string | undefined) ?? null,
        n_observations: model ? (model.n_fixtures as number) + (model.n_quotes as number) : 0,
        pressure,
      },
      evidence_refs: [],
      gaps,
    };
  },
};

const timing_verdict: Capability = {
  name: "timing_verdict",
  class: "read",
  freshnessHours: 3,
  description:
    "fix now or wait — all five slots (level, momentum, nego-lead, pressure, event risk) with the basis note verbatim and forward honestly absent. " +
    "A slot with no inputs says so; the verdict quotes its own hit-rate record when one exists.",
  input: z.object({
    vessel_class: z.string().nullish(),
    load_port: z.string().nullish(),
    disch_port: z.string().nullish(),
    seat: z.enum(["charterer", "owner"]).default("charterer"),
  }),
  handler: async (args, ctx) => {
    const a = timing_verdict.input.parse(args) as { vessel_class?: string | null; load_port?: string | null; disch_port?: string | null; seat: "charterer" | "owner" };
    const cls = (a.vessel_class ?? "supramax").toLowerCase();
    const maps = await loadCellMaps(ctx.db);
    const cell = resolveCell(maps, cls, a.load_port ?? null, a.disch_port ?? null);
    if (!cell) {
      return {
        summary: `no timing verdict — no market cell for ${cls}${a.load_port && a.disch_port ? ` ${a.load_port}→${a.disch_port}` : ""}`,
        payload: { covered: false },
        evidence_refs: [],
        gaps: [`no market coverage for ${cls} — the verdict cannot be computed outside coverage`],
      };
    }
    const gaps: string[] = [];
    // X55.6: the LEVEL slot is repointed onto signals_models (the monthly
    // partial-pool fit) — mirroring /api/signals/verdict's own split.
    const { data: model, error: modelErr } = await ctx.db.from("signals_models")
      .select("level_usd_mt, sigma, basis, note, fitted_at")
      .eq("market_cell_id", cell.cellId)
      .maybeSingle();
    qErr("signals_models", modelErr);
    // momentum over recent published snapshots (τ default 96h, mirroring the route)
    // X55.6: legacy plane, repoint pending — momentum needs a DATED per-cell
    // level series; signals_models is the current fit only (upsert, history
    // lives in audit) and no released-plane level series exists yet.
    const { data: snaps, error: snapsErr } = await ctx.db.from("market_index_snapshots")
      .select("level, computed_at")
      .eq("market_cell_id", cell.cellId)
      .eq("is_published", true)
      .order("computed_at", { ascending: false })
      .limit(30);
    qErr("market_index_snapshots", snapsErr);
    const momentum = weightedMomentum(
      (snaps ?? []).map((s) => ({ at: s.computed_at as string, level: s.level as number })),
      ctx.now,
      96,
    );

    const loadRegion = a.load_port ? resolveRegion(a.load_port) : null;
    const dischRegion = a.disch_port ? resolveRegion(a.disch_port) : null;
    const nowIso = ctx.now.toISOString();
    const [negosR, donesR, cargoesR, tonnageR, risksR, predsR] = await Promise.all([
      ctx.db.from("market_negos").select("load_port, disch_port, levels").eq("is_released", true).limit(500),
      ctx.db.from("market_fixtures").select("load_port, disch_port, rate_value, fixed_on, released_at").eq("is_released", true).eq("rate_unit", "usd_per_mt").eq("aggregable", true).eq("disputed", false).is("merged_into", null).not("rate_value", "is", null).not("fixed_on", "is", null).or("subs_status.is.null,subs_status.neq.failed").order("fixed_on", { ascending: false, nullsFirst: false }).limit(500),
      ctx.db.from("market_cargoes").select("load_port, disch_port").eq("is_released", true).limit(5000),
      ctx.db.from("market_tonnage").select("open_port, vessel_class").eq("is_released", true).limit(5000),
      ctx.db.from("route_risk_events").select("severity, event_type, route_id, effective_at").lte("effective_at", nowIso).or(`expires_at.is.null,expires_at.gt.${nowIso}`).limit(200),
      ctx.db.from("signals_predictions").select("hit").eq("market_cell_id", cell.cellId).not("evaluated_at", "is", null).order("evaluated_at", { ascending: false }).limit(100),
    ]);
    for (const [name, r] of [["market_negos", negosR], ["market_fixtures", donesR], ["market_cargoes", cargoesR], ["market_tonnage", tonnageR], ["route_risk_events", risksR]] as const) {
      qErr(name, r.error);
    }
    if (predsR.error) gaps.push(`hit-rate unreadable at this scope (${predsR.error.message}) — the verdict quotes its level without its record`);
    // A null region must NEVER match another null (unresolvable port text
    // would compute the lane's numbers over exactly the garbage subset —
    // round-1 HIGH). No resolvable lane → the lane-scoped slots say so.
    const laneScoped = loadRegion != null;
    if (!laneScoped) gaps.push("lane not resolvable to a region — nego-lead and pressure slots are withheld, not computed over the unresolvable tail");
    const inLane = (load: string | null, disch: string | null) =>
      laneScoped && resolveRegion(load) === loadRegion && (!dischRegion || resolveRegion(disch) === dischRegion);
    const levels = laneScoped ? (negosR.data ?? [])
      .filter((n) => inLane(n.load_port as string | null, n.disch_port as string | null))
      .flatMap((n) => ((n.levels ?? []) as { value?: number; unit?: string; occurred_at?: string }[]))
      .filter((l) => typeof l.value === "number" && l.occurred_at && l.unit === "usd_per_mt")
      .map((l) => ({ value: l.value as number, at: String(l.occurred_at) })) : [];
    const laneDones = laneScoped ? (donesR.data ?? []).filter((d) => inLane(d.load_port as string | null, d.disch_port as string | null)) : [];
    const lastDone = laneDones.length
      ? { value: laneDones[0].rate_value as number, at: String(laneDones[0].fixed_on ?? laneDones[0].released_at) }
      : null;
    const negoLead = levels.length || laneDones.length ? computeNegoLead(levels, lastDone) : null;
    if (laneScoped && !negoLead) gaps.push("no negotiation activity on this lane — the nego-lead slot is empty, not guessed");
    const cargN = laneScoped ? (cargoesR.data ?? []).filter((c) => inLane(c.load_port as string | null, c.disch_port as string | null)).length : 0;
    const tonN = laneScoped ? (tonnageR.data ?? []).filter((t) => resolveRegion(t.open_port as string) === loadRegion && (!t.vessel_class || String(t.vessel_class).toLowerCase() === cls)).length : 0;
    // route-scoped event risk — the cell's route only, never the world's
    // (the same bug the verdict route already fixed once, round-1 HIGH).
    // A CLASS cell has no route: event risk is WITHHELD (the route's own
    // `if (lane)` gate) — aggregating the world's risks under an
    // "on the route" label is the same fabrication one level down (r2 F1).
    const { data: cellRow, error: cellRowErr } = await ctx.db.from("market_cells").select("route_id").eq("id", cell.cellId).maybeSingle();
    qErr("market_cells", cellRowErr);
    const cellRisks = cellRow?.route_id == null ? [] : (risksR.data ?? []).filter(
      (r) => typeof r.severity === "number" && (r.route_id as number | null) === (cellRow.route_id as number | null),
    );
    if (cellRow?.route_id == null) gaps.push("class cell — event risk withheld (risk is route-scoped; there is no route to scope it to)");
    const eventRisk = cellRisks.length
      ? { severity_sum: cellRisks.reduce((x, r) => x + (r.severity as number), 0), topics: [...new Set(cellRisks.map((r) => String(r.event_type ?? "risk")))] }
      : null;
    const evaluated = (predsR.data ?? []).filter((p) => p.hit !== null);
    const hitRate = evaluated.length ? { hits: evaluated.filter((p) => p.hit === true).length, n: evaluated.length } : null;

    const verdict = assembleVerdict(
      {
        cell_id: String(cell.cellId),
        level: {
          value: (model?.level_usd_mt as number | null) ?? null,
          sigma: (model?.sigma as number | null) ?? null,
          basis: model ? ((model.basis as "cell" | "basin" | "none") ?? "cell") : "none",
          note: model ? (model.note as string) ?? `fitted level (${String(model.fitted_at).slice(0, 10)})` : "no fitted level for this cell yet (signals_models) — direction only",
        },
        momentum: momentum.slope_pct_week != null ? momentum : null,
        nego_lead: negoLead,
        pressure: laneScoped ? { ratio: pressureRatio(cargN, tonN), cargoes: cargN, tonnage: tonN, note: pressureNote(cargN, tonN) } : null,
        event_risk: eventRisk,
        hit_rate: hitRate,
        now: ctx.now,
      } satisfies VerdictInput,
      a.seat,
    );
    return {
      summary: `verdict (${a.seat}): ${verdict.direction} — ${verdict.stance}`,
      payload: { covered: true, cell_id: cell.cellId, seat: a.seat, verdict: verdict as unknown as Record<string, unknown> },
      evidence_refs: [],
      gaps,
    };
  },
};

const fixture_search: Capability = {
  name: "fixture_search",
  class: "read",
  freshnessHours: 12,
  description:
    "what printed — this tenant's fixtures (P&C-flagged excluded by construction) ∪ released market fixtures, with subs status and rate basis. " +
    "A fixture without a basis is never averaged or compared (§2.6a).",
  input: z.object({
    vessel_imo: z.number().int().positive().nullish(),
    load_port: z.string().nullish(),
    disch_port: z.string().nullish(),
    days: z.number().int().min(1).max(365).default(90),
    limit: z.number().int().min(1).max(50).default(15),
  }),
  handler: async (args, ctx) => {
    const a = fixture_search.input.parse(args) as { vessel_imo?: number | null; load_port?: string | null; disch_port?: string | null; days: number; limit: number };
    const since = hoursAgo(ctx.now, a.days * 24);
    let q = ctx.db.from("fixtures")
      .select("id, imo, fixed_on, subs_status, rate, terms, detection_confidence, heard_at")
      .eq("private", false)
      .gte("heard_at", since)
      .order("fixed_on", { ascending: false, nullsFirst: false })
      .limit(100);
    if (a.vessel_imo) q = q.eq("imo", a.vessel_imo);
    const { data: own, error: ownErr } = await q;
    qErr("fixtures", ownErr);
    const matchText = (s: unknown, needle?: string | null) => !needle || JSON.stringify(s ?? "").toLowerCase().includes(needle.toLowerCase());
    const out: Record<string, unknown>[] = [];
    for (const f of own ?? []) {
      if (!matchText(f.terms, a.load_port) && a.load_port) continue;
      out.push({ source: "own", id: f.id, imo: f.imo, fixed_on: f.fixed_on, subs_status: f.subs_status, rate: f.rate, terms: f.terms, heard_at: f.heard_at });
    }
    let mq = ctx.db.from("market_fixtures")
      .select("imo, vessel_name, dwt, rate_value, rate_unit, rate_basis, load_port, disch_port, laycan_from, laycan_to, fixed_on, released_at, corroboration_n")
      .eq("is_released", true)
      .is("merged_into", null) // X1.3: a tombstoned duplicate never displays as a live fixture
      .gte("released_at", since)
      .order("released_at", { ascending: false })
      .limit(100);
    if (a.vessel_imo) mq = mq.eq("imo", a.vessel_imo);
    if (a.load_port) mq = mq.ilike("load_port", `%${a.load_port}%`);
    if (a.disch_port) mq = mq.ilike("disch_port", `%${a.disch_port}%`);
    const { data: mkt, error: mktErr } = await mq;
    qErr("market_fixtures", mktErr);
    for (const f of mkt ?? []) {
      out.push({
        source: "market", imo: f.imo, vessel: f.vessel_name, rate: f.rate_value != null ? `${f.rate_value} ${f.rate_unit ?? ""}${f.rate_basis ? ` (${f.rate_basis})` : " (basis unknown)"}` : null,
        route: `${f.load_port ?? "?"}→${f.disch_port ?? "?"}`, fixed_on: f.fixed_on, corroboration_n: f.corroboration_n, released_at: f.released_at,
      });
    }
    const trimmed = out.slice(0, a.limit);
    const gaps = out.length === 0 ? [`no fixtures in the last ${a.days} days for those filters`] : [];
    return {
      summary: trimmed.length ? `${trimmed.length} fixture(s): ` + trimmed.map((f) => `${f.vessel ?? `IMO ${f.imo}`} ${f.fixed_on ?? "undated"} [${f.source}]`).join("; ") : "no fixtures found",
      payload: { fixtures: trimmed, total_found: out.length, days: a.days },
      evidence_refs: (own ?? []).map((f) => String(f.id)),
      gaps,
    };
  },
};

const nego_reads: Capability = {
  name: "nego_reads",
  class: "read",
  freshnessHours: 3, // the 3h plane: firm levels are the freshest thing on the market side
  description:
    "live firm levels on a lane — released negotiation records (levels only; party names are never stored on this plane, by schema). " +
    "Each level carries its occurred_at; quote the sequence, not just the last number.",
  input: z.object({
    load_port: z.string().nullish(),
    disch_port: z.string().nullish(),
    limit: z.number().int().min(1).max(20).default(5),
  }),
  handler: async (args, ctx) => {
    const a = nego_reads.input.parse(args) as { load_port?: string | null; disch_port?: string | null; limit: number };
    let q = ctx.db.from("market_negos")
      .select("load_port, disch_port, size_class, laycan_month, levels, last_event_at, corroboration_n")
      .eq("is_released", true)
      .order("last_event_at", { ascending: false })
      .limit(50);
    if (a.load_port) q = q.ilike("load_port", `%${a.load_port}%`);
    if (a.disch_port) q = q.ilike("disch_port", `%${a.disch_port}%`);
    const { data, error } = await q;
    qErr("market_negos", error);
    const rows = (data ?? []).slice(0, a.limit);
    const gaps = rows.length === 0 ? ["no released firm levels for that lane — the 3h plane has nothing here yet"] : [];
    return {
      summary: rows.length
        ? rows.map((n) => `${n.load_port}→${n.disch_port} (${n.size_class ?? "?"}): ${((n.levels ?? []) as { value?: number; unit?: string }[]).map((l) => l.value).join(" / ")} last ${String(n.last_event_at).slice(0, 16)}`).join("; ")
        : "no firm levels released on that lane",
      payload: { negos: rows as unknown as Record<string, unknown>[] },
      evidence_refs: [],
      gaps,
    };
  },
};

const voyage_status: Capability = {
  name: "voyage_status",
  class: "read",
  freshnessHours: 3,
  description:
    "where is my ship — live voyages with the latest AIS position and the voyage's own progress events. " +
    "Position ages are stated (\"position is 9 days old\"); a voyage without a recent position says so.",
  input: z.object({
    imo: z.number().int().positive().nullish(),
    voyage_id: z.string().nullish(),
  }),
  handler: async (args, ctx) => {
    const a = voyage_status.input.parse(args) as { imo?: number | null; voyage_id?: string | null };
    let q = ctx.db.from("voyages").select("*").order("created_at", { ascending: false }).limit(5);
    if (a.voyage_id) q = q.eq("id", a.voyage_id);
    else if (a.imo) q = q.eq("vessel_imo", a.imo).neq("status", "complete");
    else q = q.neq("status", "complete");
    const { data: voyages, error } = await q;
    qErr("voyages", error);
    if (!(voyages ?? []).length) {
      return { summary: "no live voyage matches — check the fixture linkage or the vessel's IMO", payload: { voyages: [] }, evidence_refs: [], gaps: ["no active voyage found"] };
    }
    const out: Record<string, unknown>[] = [];
    for (const v of voyages ?? []) {
      const row = v as Record<string, unknown>;
      const imo = row.vessel_imo as number | null;
      const { data: pos, error: posErr } = imo
        ? await ctx.db.from("vessel_positions").select("lat, lon, speed_kn, course_deg, observed_at").eq("imo", imo).order("observed_at", { ascending: false }).limit(1).maybeSingle()
        : { data: null, error: null };
      qErr("vessel_positions", posErr);
      const ageH = pos?.observed_at ? Math.round((ctx.now.getTime() - Date.parse(pos.observed_at as string)) / 3600_000) : null;
      out.push({ voyage: row, position: pos ?? null, position_age_hours: ageH });
    }
    return {
      summary: out.map((o) => {
        const v = o.voyage as Record<string, unknown>;
        return `voyage ${String(v.id).slice(0, 8)} (${v.status})${o.position ? ` — position ${o.position_age_hours}h old` : " — no recent position"}`;
      }).join("; "),
      payload: { voyages: out },
      evidence_refs: [],
      gaps: out.filter((o) => !o.position).map((o) => `voyage ${String((o.voyage as Record<string, unknown>).id).slice(0, 8)}: no AIS position on record`),
    };
  },
};

const insurance_read: Capability = {
  name: "insurance_read",
  class: "read",
  freshnessHours: 24 * 7, // AP tables move weekly at fastest
  description:
    "war-risk AP by JWC zone — the insurance_context baseline the estimate engine prices from. " +
    "Quote the AP pct with its quote_date; a stale AP is named with its age.",
  input: z.object({ jwc_area: z.string().nullish() }),
  handler: async (args, ctx) => {
    const a = insurance_read.input.parse(args) as { jwc_area?: string | null };
    let q = ctx.db.from("insurance_context").select("jwc_area, war_risk_ap_pct, quote_date, hull_value_band, per_transit_usd, source_ref").order("quote_date", { ascending: false }).limit(50);
    if (a.jwc_area) q = q.ilike("jwc_area", `%${a.jwc_area}%`);
    const { data, error } = await q;
    qErr("insurance_context", error);
    const rows = data ?? [];
    return {
      summary: rows.length
        ? rows.map((r) => `${r.jwc_area}: ${r.war_risk_ap_pct}% AP (${String(r.quote_date).slice(0, 10)})`).join("; ")
        : `no war-risk context${a.jwc_area ? ` for "${a.jwc_area}"` : ""}`,
      payload: { zones: rows as unknown as Record<string, unknown>[] },
      evidence_refs: [],
      gaps: rows.length === 0 ? ["no insurance context on record for that zone"] : [],
    };
  },
};

/* ───────────────── desk-scoped reads ───────────────── */

import { groupThreads } from "@/lib/inbox/unified";
import { getRawObject } from "@/lib/r2";
import { extractText } from "@/lib/pipeline/extract";
import { renderProfileDigest } from "@/lib/chat/prompt";

/** thread ids marked P&C in this tenant — the exclusion every comms read applies. */
async function privateThreadIds(db: SupabaseClient): Promise<Set<string>> {
  // Bound: 10k P&C threads per tenant. Past it the tail would leak into
  // comms reads — the honest posture is to refuse rather than leak silently;
  // the count query below tells the two apart.
  const { count, error: cErr } = await db.from("chat_threads").select("id", { count: "exact", head: true }).eq("private", true);
  qErr("chat_threads", cErr);
  if ((count ?? 0) > 10_000) throw new CapabilityError(`tenant has ${count} P&C threads — past the exclusion bound; refusing to filter incompletely`);
  const { data, error } = await db.from("chat_threads").select("id").eq("private", true).limit(10_000);
  qErr("chat_threads", error);
  return new Set((data ?? []).map((t) => t.id as string));
}

const thread_search: Capability = {
  name: "thread_search",
  class: "read",
  freshnessHours: 1,
  description:
    "what was said, across threads — comms messages grouped per thread with short content snippets. " +
    "P&C-marked threads are excluded by construction (they do not exist for the copilot); content arrives fenced as UNTRUSTED data.",
  input: z.object({
    query: z.string().nullish(),
    limit: z.number().int().min(1).max(20).default(8),
  }),
  handler: async (args, ctx) => {
    if (ctx.threadIsPrivate) return PRIVATE_REFUSAL;
    const a = thread_search.input.parse(args) as { query?: string | null; limit: number };
    const priv = await privateThreadIds(ctx.db);
    const { data: msgs, error } = await ctx.db.from("messages")
      .select("id, channel, thread_ref, received_at, direction, raw_ref, quarantined")
      .order("received_at", { ascending: false })
      .limit(300);
    qErr("messages", error);
    const visible = (msgs ?? []).filter((m) => !priv.has(m.thread_ref as string) && m.quarantined !== true);
    const { threads } = groupThreads(visible.map((m) => ({ ...(m as Record<string, unknown>), read_at: null })) as never);
    // snippet support: fetch raw for the newest few messages with content
    const snippets = new Map<string, string>();
    const withRaw = visible.filter((m) => m.raw_ref).slice(0, 8);
    for (const m of withRaw) {
      try {
        const raw = await getRawObject(m.raw_ref as string);
        if (raw) snippets.set(m.thread_ref as string, extractText(raw).slice(0, 240));
      } catch { /* a missing raw is a gap, not a failure */ }
    }
    const q = a.query?.toLowerCase();
    // CommsThread shape (lib/inbox/unified): {thread_key, channels, last_at,
    // n_messages, unread, own_origin_last} — NOT thread_ref/messages. The
    // snippet map is keyed by the messages' thread_ref, which IS thread_key.
    type ThreadRow = { thread_key?: string; n_messages?: number; channels?: unknown; last_at?: string };
    const matched = (threads as ThreadRow[])
      .filter((t) => !q || JSON.stringify(t).toLowerCase().includes(q) || (snippets.get(String(t.thread_key)) ?? "").toLowerCase().includes(q))
      .slice(0, a.limit);
    const gaps: string[] = [];
    if (matched.length === 0) gaps.push(q ? `no threads mention "${a.query}" in reachable comms` : "no comms threads on record");
    if (priv.size > 0) gaps.push(`${priv.size} thread(s) are P&C-marked and excluded by construction`);
    return {
      summary: matched.length
        ? matched.map((t) => {
            const ref = String(t.thread_key);
            return `${ref} (${t.n_messages ?? "?"} msgs)${snippets.has(ref) ? ` — “${snippets.get(ref)!.slice(0, 120)}…”` : ""}`;
          }).join("; ")
        : `no threads match${q ? ` "${a.query}"` : ""}`,
      payload: { threads: matched as unknown as Record<string, unknown>[], snippets: Object.fromEntries(snippets) },
      evidence_refs: [],
      gaps,
    };
  },
};

const inbox_read: Capability = {
  name: "inbox_read",
  class: "read",
  freshnessHours: 1,
  description:
    "the unified inbox — comms threads with channels merged, newest first. " +
    "P&C-marked threads are excluded by construction.",
  input: z.object({ limit: z.number().int().min(1).max(20).default(8) }),
  handler: async (args, ctx) => {
    if (ctx.threadIsPrivate) return PRIVATE_REFUSAL;
    const a = inbox_read.input.parse(args) as { limit: number };
    const priv = await privateThreadIds(ctx.db);
    const { data: msgs, error } = await ctx.db.from("messages")
      .select("id, channel, thread_ref, received_at, direction, is_own_origin")
      .order("received_at", { ascending: false })
      .limit(300);
    qErr("messages", error);
    const visible = (msgs ?? []).filter((m) => !priv.has(m.thread_ref as string));
    const { threads, unassigned } = groupThreads(visible.map((m) => ({ ...(m as Record<string, unknown>), read_at: null })) as never);
    const top = (threads as unknown[]).slice(0, a.limit);
    return {
      summary: `${(threads as unknown[]).length} thread(s) (${(unassigned as unknown[]).length} unassigned); newest: ${top.map((t) => String((t as Record<string, unknown>).thread_key)).join(", ") || "none"}`,
      payload: { threads: top, unassigned_count: (unassigned as unknown[]).length, total: (threads as unknown[]).length },
      evidence_refs: [],
      gaps: priv.size > 0 ? [`${priv.size} thread(s) are P&C-marked and excluded by construction`] : [],
    };
  },
};

const client_profile: Capability = {
  name: "client_profile",
  class: "read",
  freshnessHours: 24,
  description:
    "my desk's derived profile — lanes, cargoes, active inquiries, watched ports/cells, vocabulary. " +
    "This is the seat context: who I am before what I ask.",
  input: z.object({}),
  handler: async (_args, ctx) => {
    if (!ctx.deskId) {
      return { summary: "no desk on this session — the profile is per-desk", payload: { found: false }, evidence_refs: [], gaps: ["no desk_id on the turn"] };
    }
    const { data, error } = await ctx.db.from("client_profiles")
      .select("lanes, cargoes, active_inquiries, watched_ports, watched_cells, vocabulary, derived_at")
      .eq("desk_id", ctx.deskId)
      .maybeSingle();
    qErr("client_profiles", error);
    let row = data as Record<string, unknown> | null;
    let derivedNow = false;
    if (!row) {
      // X42.19(d): derive-on-first-read — a missing profile computes NOW and
      // caches (the nightly cron owns the steady state; X42.8: a capability
      // without a fired trigger counts as not shipped, and this desk asked).
      // A derivation failure is a named gap, never a thrown turn.
      try {
        const { runClientProfileDerivation } = await import("@/lib/pipeline/client-profile");
        await runClientProfileDerivation(ctx.db, { onlyDeskId: ctx.deskId });
        const { data: derived } = await ctx.db.from("client_profiles")
          .select("lanes, cargoes, active_inquiries, watched_ports, watched_cells, vocabulary, derived_at")
          .eq("desk_id", ctx.deskId)
          .maybeSingle();
        row = (derived as Record<string, unknown> | null) ?? null;
        derivedNow = row != null;
      } catch (e) {
        return {
          summary: "no derived profile yet — the profile worker derives one from the desk's traffic",
          payload: { found: false }, evidence_refs: [],
          gaps: [`profile not derived yet, and the derive-on-first-read failed (${(e as Error).message.slice(0, 120)}) — named, not silent`],
        };
      }
    }
    if (!row) {
      return { summary: "no derived profile yet — the desk's traffic holds too little to derive one (the floors refused to invent a pattern)", payload: { found: false }, evidence_refs: [], gaps: ["profile derivation produced nothing — not enough attributed traffic yet"] };
    }
    // renderProfileDigest expects the normalized digest shape — raw columns
    // are nullable, and an un-normalized row throws TypeError inside the
    // digest (round-1 MEDIUM). Normalize exactly as the turn's loader does.
    const digest = renderProfileDigest({
      desk_id: ctx.deskId,
      lanes: Array.isArray(row.lanes) ? row.lanes : [],
      cargoes: Array.isArray(row.cargoes) ? row.cargoes : [],
      active_inquiries: Array.isArray(row.active_inquiries) ? row.active_inquiries : [],
      watched_ports: Array.isArray(row.watched_ports) ? row.watched_ports : [],
      watched_cells: Array.isArray(row.watched_cells) ? row.watched_cells : [],
      vocabulary: row.vocabulary && typeof row.vocabulary === "object" ? row.vocabulary : {},
    } as never);
    return {
      summary: digest || "profile present but empty",
      payload: { found: true, profile: row, digest, derived_on_first_read: derivedNow },
      evidence_refs: [],
      gaps: derivedNow ? ["profile derived on first read just now (cached — the nightly cron owns it from here)"] : [],
    };
  },
};

const updates_read: Capability = {
  name: "updates_read",
  class: "read",
  freshnessHours: 1,
  description:
    "what changed that touches this desk — the F10 proactive updates (congestion, DA moves, war risk, cell moves), desk-scoped when a desk is present. " +
    "Each update carries its relevance and corroboration; single-source items are labeled as such.",
  input: z.object({
    topic: z.string().nullish(),
    limit: z.number().int().min(1).max(30).default(10),
  }),
  handler: async (args, ctx) => {
    const a = updates_read.input.parse(args) as { topic?: string | null; limit: number };
    let q = ctx.db.from("proactive_updates")
      .select("id, topic, title, body, severity, corroboration, relevance, created_at, read_at")
      .order("created_at", { ascending: false })
      .limit(a.limit * 3);
    if (ctx.deskId) q = q.eq("desk_id", ctx.deskId);
    if (a.topic) q = q.eq("topic", a.topic);
    const { data, error } = await q;
    qErr("proactive_updates", error);
    const rows = (data ?? []).slice(0, a.limit);
    return {
      summary: rows.length
        ? rows.map((u) => `[${u.topic}] ${u.title} (${String(u.created_at).slice(0, 16)}${u.read_at ? ", read" : ""})`).join("; ")
        : "no updates — nothing material has changed in your watched scope",
      payload: { updates: rows as unknown as Record<string, unknown>[] },
      evidence_refs: rows.map((u) => String(u.id)),
      gaps: rows.length === 0 ? ["no proactive updates for this desk yet"] : [],
    };
  },
};

import { mailboxXref } from "@/lib/discovery/mailbox-xref";
import { syncOwnershipLive } from "@/lib/discovery/ownership";
import { runSieve, judgedHashesFor, storedFitsFor, criteriaHash, sieveStoreLive, type SieveCriteria, type SieveRow } from "@/lib/discovery/sieve";
import { chatJson, MODELS } from "@/lib/openrouter";
import { assignRing, riskDestinationGate, uaCallRecencyTier, DANUBE_SYSTEM_PORTS, BLACK_SEA_MARMARA_PORTS, DANUBE_CORRIDOR_PORTS, danubeCode } from "@/lib/discovery/rings";
import { riverSegment } from "@/lib/engine/routing/river-segments";
import { scoreWillingness } from "@/lib/discovery/willingness";
import { evaluateReachability, RULE_PACKS } from "@/lib/reachability/rule-packs";

const mailbox_xref: Capability = {
  name: "mailbox_xref",
  class: "read",
  freshnessHours: 6,
  description:
    "has THIS DESK's ledger seen the vessel — FIRST in the contact waterfall (X16.0). " +
    "A vessel the inbox has seen arrives with a channel attached: the broker who circulated her is a known, often-confirmed contact. " +
    "Mailbox-known outranks cold at equal fit — a contact path is worth more than a marginally shorter ballast.",
  input: z.object({
    imo: z.number().int().positive().nullish(),
    name: z.string().nullish(),
    /** X42.19(e): the planner thinks in candidate SETS — bulk shapes are
     *  accepted and fanned out per vessel internally (a bulk miss used to be
     *  a zod rejection: 'Invalid input' and zero sightings). Cap 10 per call. */
    imos: z.array(z.number().int().positive()).max(10).nullish(),
    names: z.array(z.string().min(2)).max(10).nullish(),
    limit: z.number().int().min(1).max(20).default(5),
  }),
  handler: async (args, ctx) => {
    const a = mailbox_xref.input.parse(args) as { imo?: number | null; name?: string | null; imos?: number[] | null; names?: string[] | null; limit: number };
    // the fan-out targets: singles first, then the bulk arrays — one vessel
    // per lookup, merged after (a bulk-shape miss degrades to slower, never
    // to nothing)
    const targets: { imo: number | null; vesselName: string | null }[] = [];
    if (a.imo || a.name) targets.push({ imo: a.imo ?? null, vesselName: a.name ?? null });
    for (const imo of a.imos ?? []) targets.push({ imo, vesselName: null });
    for (const name of a.names ?? []) targets.push({ imo: null, vesselName: name });
    if (targets.length === 0) throw new CapabilityError("mailbox_xref needs a vessel — imo/name, or imos/names (bulk, ≤10)");
    const gaps: string[] = [];
    if (targets.length > 10) gaps.push(`bulk call trimmed to 10 vessels (got ${targets.length}) — re-ask for the rest`);
    const perVessel: { imo: number | null; name: string | null; mailbox_known: boolean; sightings: number; best_contact: unknown }[] = [];
    const evidence_refs: string[] = [];
    let singleFull: Record<string, unknown> | null = null;
    for (const t of targets.slice(0, 10)) {
      try {
        const r = await mailboxXref(ctx.db, { imo: t.imo, vesselName: t.vesselName, limit: a.limit });
        perVessel.push({ imo: t.imo, name: t.vesselName, mailbox_known: r.mailbox_known, sightings: r.sightings.length, best_contact: r.best_contact ?? null });
        if (targets.length === 1) singleFull = r as unknown as Record<string, unknown>;
        evidence_refs.push(...r.sightings.map((s) => s.evidence_id));
        gaps.push(...r.gaps);
      } catch (e) {
        // one vessel's failure must not zero the set — named beside its row
        perVessel.push({ imo: t.imo, name: t.vesselName, mailbox_known: false, sightings: 0, best_contact: null });
        gaps.push(`${t.vesselName ?? `imo ${t.imo}`}: xref failed (${(e as Error).message.slice(0, 100)})`);
      }
    }
    const known = perVessel.filter((v) => v.mailbox_known);
    const summary = perVessel.length === 1
      ? (known.length
          ? `seen ${perVessel[0].sightings} time(s) in the ledger${perVessel[0].best_contact ? ` — strongest contact: ${(perVessel[0].best_contact as { name?: string }).name ?? "unnamed"}` : ""}`
          : "cold — the desk's ledger has never seen this vessel")
      : `${known.length} of ${perVessel.length} vessels are mailbox-known (${perVessel.filter((v) => !v.mailbox_known).map((v) => v.name ?? `imo ${v.imo}`).join(", ") || "none cold"})`;
    return {
      summary,
      payload: perVessel.length === 1 ? singleFull! : { vessels: perVessel, bulk: true },
      evidence_refs,
      gaps,
    };
  },
};

const regulatory_reachability: Capability = {
  name: "regulatory_reachability",
  class: "read",
  freshnessHours: 24 * 7,
  description:
    "can this vessel call this range on PAPER — Paris MoU bans, detention patterns, age/flag advisories (X17.1). " +
    "A failing vessel is filtered with the rule NAMED, never a silent drop. PSC history is unknown until the ownership feed lands — stated, not assumed clear.",
  input: z.object({
    imo: z.number().int().positive().nullish(),
    range: z.string().default("EU"),
  }),
  handler: async (args, ctx) => {
    const a = regulatory_reachability.input.parse(args) as { imo?: number | null; range: string };
    const { data: bans, error: bErr } = await ctx.db.from("regulatory_bans").select("imo").limit(1000);
    qErr("regulatory_bans", bErr);
    const bannedImos = new Set((bans ?? []).map((b) => b.imo as number));
    let flag: string | null = null;
    let built_year: number | null = null;
    let vessel_class: string | null = null;
    const gaps: string[] = [];
    if (a.imo) {
      const { data: v, error: vErr } = await ctx.db.from("vessels").select("flag, built_year, vessel_class").eq("imo", a.imo).maybeSingle();
      qErr("vessels", vErr);
      if (v) { flag = (v.flag as string) ?? null; built_year = (v.built_year as number) ?? null; vessel_class = (v.vessel_class as string) ?? null; }
      else gaps.push(`IMO ${a.imo} not on the registry — reachability evaluated on the ban list alone`);
    }
    const verdict = evaluateReachability({ imo: a.imo ?? null, flag, built_year, vessel_class, bannedImos, pscDetentions: null }, a.range);
    if (bannedImos.size === 0) gaps.push("the Paris MoU banned list has not been fetched yet (news-refresh hasn't run) — ban evaluation is 'no data', not 'clear'");
    gaps.push("PSC detention history: unknown — the Inspections & Detention add-on is not procured (X16.1 covers OWNERSHIP, not PSC) — stated, not assumed");
    return {
      summary: `${a.range}: ${verdict.reachable ? "reachable" : `NOT reachable — ${verdict.rule}`} (${verdict.note})`,
      payload: { range: a.range, ...verdict, packs_available: RULE_PACKS.map((p) => p.range), banned_list_size: bannedImos.size },
      evidence_refs: [],
      gaps,
    };
  },
};

const port_situation: Capability = {
  name: "port_situation",
  class: "read",
  freshnessHours: 3,
  description:
    "the CURRENT situation at a port/area from WHITELISTED sources only (the whitelist lives in lib/news/refresh.ts — today the lane is dark for risk notes until a reachable beachhead source is procured). " +
    "Every note names its source, URL and date; high-impact claims carry single_source until corroborated. " +
    "A stale or missing cache is a named gap, never silence or model recall.",
  input: z.object({
    area: z.string(),
    kinds: z.array(z.string()).nullish(),
    limit: z.number().int().min(1).max(20).default(6),
  }),
  handler: async (args, ctx) => {
    const a = port_situation.input.parse(args) as { area: string; kinds?: string[] | null; limit: number };
    // same normalization the writer applies (lowercase, spaces→dashes) —
    // "Black Sea" the query must find "black-sea" the row
    const areaKey = a.area.trim().toLowerCase().replace(/\s+/g, "-");
    let q = ctx.db.from("risk_notes")
      .select("kind, summary, source_name, source_url, published_at, single_source")
      .eq("area_key", areaKey)
      .order("published_at", { ascending: false })
      .limit(a.limit);
    if (a.kinds?.length) q = q.in("kind", a.kinds);
    const { data: notes, error } = await q;
    qErr("risk_notes", error);
    const gaps: string[] = [];
    const rows = notes ?? [];
    if (rows.length === 0) {
      // staleness is PER-AREA: the newest note anywhere says nothing about
      // whether THIS area was ever covered
      const { data: latest } = await ctx.db.from("risk_notes").select("published_at").eq("area_key", areaKey).order("published_at", { ascending: false }).limit(1);
      const asOf = latest?.[0]?.published_at ? String(latest[0].published_at).slice(0, 10) : null;
      gaps.push(asOf
        ? `no fresh situation data for ${a.area} — the newest note on record for this area is ${asOf} (a named gap, not silence)`
        : `no situation data for ${a.area} on record — the news lane for this area is dark (whitelist in lib/news/refresh.ts); do not answer from model recall`);
    }
    for (const n of rows) {
      if (n.single_source && ["port_closed", "corridor_status", "attack", "closure"].includes(n.kind as string)) {
        gaps.push(`"${n.kind}" at ${a.area} is single-source (${n.source_name}) — treat as unconfirmed until a second whitelisted source carries it`);
      }
    }
    return {
      summary: rows.length
        ? rows.map((n) => `[${n.kind}] ${n.summary} — ${n.source_name}, ${String(n.published_at).slice(0, 10)}${n.single_source ? " (single source)" : ""}`).join("; ")
        : `no fresh situation data for ${a.area}`,
      payload: { area: a.area, notes: rows as unknown as Record<string, unknown>[] },
      evidence_refs: [],
      gaps,
    };
  },
};

const vessel_ownership: Capability = {
  name: "vessel_ownership",
  class: "read",
  freshnessHours: 24 * 30,
  description:
    "who owns and commercially manages her — the LICENSED registry record (X16.1, Datalastic ownership add-on): " +
    "beneficial owner / operator / technical & commercial manager with countries, flag, class society, built year, dwt, " +
    "and the REGISTRY name (diverges from the AIS broadcast name — divergences are aliased). This is the registry_confirmed " +
    "rung of the X16.2a ladder; name similarity is never evidence. A missing or >30 d stale record is refreshed live " +
    "(1 credit/vessel, stated); null parties are the vendor's honest non-coverage — the X16.2 waterfall is the fallback, named.",
  input: z.object({
    imo: z.number().int().positive().nullish(),
    name: z.string().nullish(),
  }),
  handler: async (args, ctx) => {
    const a = vessel_ownership.input.parse(args) as { imo?: number | null; name?: string | null };
    const gaps: string[] = [];
    let imo = a.imo ?? null;
    if (imo == null && a.name) {
      const { data: v, error: vErr } = await ctx.db.from("vessels").select("imo").ilike("name", `%${a.name}%`).limit(1).maybeSingle();
      qErr("vessels", vErr);
      imo = (v?.imo as number) ?? null;
      if (imo == null) {
        return { summary: `no vessel on the registry for "${a.name}"`, payload: { found: false }, evidence_refs: [], gaps: ["vessel not in the shared registry — the ownership feed is keyed by IMO"] };
      }
    }
    if (imo == null) throw new CapabilityError("vessel_ownership needs an imo or a name");

    let { data: rec, error: rErr } = await ctx.db.from("vessel_ownership").select("*").eq("imo", imo).maybeSingle();
    qErr("vessel_ownership", rErr);
    const stale = rec && Date.now() - Date.parse(rec.fetched_at as string) > 30 * 86_400_000;
    if (!rec || stale) {
      // refresh-on-read: 1 credit per vessel, named in the description — a
      // stored record never silently pretends to be fresh. Writes go through
      // the SERVICE-ROLE lane: ctx.db is RLS-scoped and vessel_ownership is
      // select-only for authenticated — writing here would deny every write,
      // persist nothing, and re-burn the vendor credit on every read.
      try {
        const s = await syncOwnershipLive([imo]);
        for (const d of s.not_covered_detail) {
          gaps.push(d.endsWith("vendor_404")
            ? "not on the ownership feed (vendor 404 — honest non-coverage, no credit burned) — the X16.2 waterfall (aggregator lead → operator site → LinkedIn → BetterContact) is the fallback"
            : `ownership feed returned no record for this vessel (${d}) — the X16.2 waterfall is the fallback`);
        }
        for (const e of s.errors) gaps.push(e);
        if (s.stored > 0) {
          const reread = await ctx.db.from("vessel_ownership").select("*").eq("imo", imo).maybeSingle();
          rec = reread.data ?? rec;
        }
      } catch (e) {
        gaps.push(`live ownership refresh failed: ${(e as Error).message}${rec ? " — showing the stored record with its fetch date" : ""}`);
      }
    }

    if (!rec) {
      return { summary: `no ownership record for IMO ${imo}`, payload: { found: false, imo }, evidence_refs: [], gaps };
    }
    const parties = ["beneficial_owner", "operator", "technical_manager", "commercial_manager"] as const;
    const nullParties = parties.filter((p) => rec![p] == null);
    if (nullParties.length === parties.length) {
      gaps.push("the feed covers the vessel but ALL parties are null (HENKE class) — registry confirms existence, not ownership; the X16.2 waterfall is the fallback");
    }
    if (rec.class_society == null || rec.class_society === "XX") {
      gaps.push(`class society: ${rec.class_society ?? "none recorded"}${rec.class_society === "XX" ? " (UNCLASSED — the screening lane's poster child)" : ""}`);
    }
    return {
      summary:
        `IMO ${imo}${rec.registered_name ? ` (registry: ${rec.registered_name})` : ""} — ` +
        `commercial manager: ${rec.commercial_manager ?? "not covered"}${rec.commercial_manager_country ? ` (${rec.commercial_manager_country})` : ""}; ` +
        `operator: ${rec.operator ?? "not covered"}; beneficial owner: ${rec.beneficial_owner ?? "not covered"}; ` +
        `flag ${rec.flag ?? "?"}, class ${rec.class_society ?? "?"}, built ${rec.built_year ?? "?"} [registry_confirmed, fetched ${String(rec.fetched_at).slice(0, 10)}]`,
      payload: { found: true, ...(rec as Record<string, unknown>) },
      evidence_refs: [],
      gaps,
    };
  },
};

const sieve_recheck: Capability = {
  name: "sieve_recheck",
  // X42.19(c): ENGINE class — it drives model batches, not a ledger read.
  timeoutMs: 150_000, // model batches over the tonnage list — the 45 s default timed it out in traces 4 AND 5
  // The chain gives engine calls a hop of their own with a fresh 240 s (the
  // 45 s shared-wrapper arithmetic is what killed it twice in one turn), and
  // its outcome persists as engine_run with 12 h reuse.
  class: "engine",
  freshnessHours: 12,
  description:
    "the X18.2a sieve — RECALL RECOVERY over rows the deterministic filters dropped: the typed criteria are the rubric, " +
    "dropped rows are judged by the easy-tier model in ~40-row batches (fits | fails | cannot_tell — missing data is not a NO). " +
    "THE SIEVE NOMINATES, NEVER PROMOTES: a fits verdict is an enrichment nomination (vessel_pro confirms or kills), not a " +
    "shortlist slot. cannot_tell rows carry missing_fields with per-field cure plans; free cures (ownership) run automatically. " +
    "The answer always carries the report line: deterministic N fit · sieve recovered +M · cannot_tell K.",
  input: z.object({
    vessel_class: z.string().nullish(),
    dwt_min: z.number().positive().nullish(),
    dwt_max: z.number().positive().nullish(),
    load_area: z.string().nullish(),
    laycan_from: z.string().nullish(),
    laycan_to: z.string().nullish(),
    cargo_fit: z.string().nullish(),
  }),
  handler: async (args, ctx) => {
    const criteria = sieve_recheck.input.parse(args) as SieveCriteria;
    // the typed deterministic universe: own positions ∪ the released market
    // plane (same two ledgers tonnage_search reads — the AIS ladder is
    // inference already and not re-sieved, stated)
    const rows: SieveRow[] = [];
    const { data: own, error: ownErr } = await ctx.db.from("open_tonnage_current")
      .select("imo, vessel_name, vessel_class, dwt")
      .limit(200);
    qErr("open_tonnage_current", ownErr);
    // same recovery as tonnage_search: the current view exposes no position
    // text — the latest open_tonnage evidence payload carries it, and
    // without it EVERY own row floods the sieve on any area-scoped ask
    const ownImos = [...new Set((own ?? []).map((r) => r.imo as number | null).filter((x): x is number => x != null))];
    const ownPortByImo = new Map<number, string>();
    if (ownImos.length) {
      const { data: ownEv, error: ownEvErr } = await ctx.db.from("evidence")
        .select("imo, payload, observed_at")
        .eq("fact_type", "open_tonnage")
        .eq("quarantined", false)
        .in("imo", ownImos)
        .order("observed_at", { ascending: false })
        .limit(500);
      qErr("evidence(open_tonnage payloads)", ownEvErr);
      for (const row of ownEv ?? []) {
        if (row.imo == null || ownPortByImo.has(row.imo as number)) continue;
        const p = (row.payload ?? {}) as { load_port?: string | null };
        if (p.load_port?.trim()) {
          const t = p.load_port.trim();
          ownPortByImo.set(row.imo as number, matchPortCode(t) ?? t);
        }
      }
    }
    for (const r of own ?? []) {
      rows.push({ source: "own", imo: r.imo as number | null, vessel_name: r.vessel_name as string | null, vessel_class: r.vessel_class as string | null, dwt: r.dwt as number | null, open_port: r.imo != null ? ownPortByImo.get(r.imo as number) ?? null : null, open_date: null });
    }
    const { data: mkt, error: mktErr } = await ctx.db.from("market_tonnage")
      .select("imo, vessel_name, vessel_class, dwt, open_port, open_date, last_cargo")
      .eq("is_released", true)
      .limit(500);
    qErr("market_tonnage", mktErr);
    for (const r of mkt ?? []) {
      rows.push({ source: "market", imo: r.imo as number | null, vessel_name: r.vessel_name as string | null, vessel_class: r.vessel_class as string | null, dwt: r.dwt as number | null, open_port: r.open_port as string | null, open_date: r.open_date as string | null, last_cargo: r.last_cargo as string | null });
    }

    const cHash = criteriaHash(criteria);
    const judged = await judgedHashesFor(ctx.db, cHash);
    const store = await sieveStoreLive();
    const stats = await runSieve(store, criteria, rows, {
      // X42.19(c): the extraction fleet's own ladder — Luna primary with the
      // v4-flash fallback chain (X42.13 shape), never a single-shot model
      // call, and the hop's headroom passed down so rows DEFER named rather
      // than die at the wrapper
      chat: (o) => chatJson({ ...o, fallbackModels: [MODELS.extractionFallback] }),
      model: MODELS.extractionBulk,
      judgedHashes: judged,
      now: ctx.now,
      freeCure: async (imos) => (await syncOwnershipLive(imos)).stored,
      tenantId: ctx.tenantId,
      timeBudgetMs: 200_000,
    });

    // the REPLAY (X18.2a reporting contract): a re-run must not forget the
    // recoveries it already made — stored fits merge with this run's, and
    // the report line counts the union. Enrichment of nominations is not
    // queued anywhere yet — stated, not implied.
    const priorFits = await storedFitsFor(ctx.db, cHash);
    // N2/N3: dedupe by row_hash against today's nominations, and subtract
    // every vessel re-judged THIS run — a stale fit must not survive a
    // fresher fails/cannot_tell on the same vessel
    const newHashes = new Set(stats.nominations.map((n) => n.row_hash));
    const rejudgedVessels = new Set(stats.rejudged_vessel_keys);
    const replayed = priorFits.filter((f) =>
      !newHashes.has(f.row_hash) && !rejudgedVessels.has(String(f.imo ?? f.vessel_name ?? "")));
    const recoveredTotal = stats.fits + replayed.length;
    if (replayed.length) {
      stats.report_line = stats.report_line.replace(
        `sieve recovered: +${stats.fits}`,
        `sieve recovered: +${recoveredTotal} total (${stats.fits} today, ${replayed.length} prior),`,
      );
    }

    const gaps = [...stats.errors];
    if (stats.rows_dropped_deterministic === 0) gaps.push("nothing was dropped deterministically — the sieve had no input (a clean screening, not a broken one)");
    gaps.push("the AIS-inferred ladder is not re-sieved — its rows are inference already; the sieve covers the typed ledgers (own ∪ released market)");
    if (stats.nominations.length || replayed.length) {
      gaps.push("nominations are NOT yet enqueued for enrichment — each needs its vessel_pro pull to confirm or kill; the enrichment queue is the next build step, named not implied");
    }
    return {
      summary: stats.report_line + (stats.nominations.length ? ` — nominations: ${stats.nominations.slice(0, 5).map((n) => n.vessel_name ?? `IMO ${n.imo}`).join(", ")}` : ""),
      payload: { ...stats as unknown as Record<string, unknown>, recovered_total: recoveredTotal, replayed_fits: replayed },
      evidence_refs: [],
      gaps,
    };
  },
};

const outcome_search: Capability = {
  name: "outcome_search",
  class: "read",
  freshnessHours: 1,
  description:
    "find PRIOR WORK on this tenant — stage outcomes (plans, packs, engine runs, candidate sets, sieve verdicts) " +
    "by entity: vessel imo, port/route text, kind, date range (X21.3: a related ask in a NEW thread has a path " +
    "back to the source work — retrieve its outcomes, refresh only what TTLs say is stale, continue).",
  input: z.object({
    imo: z.number().int().positive().nullish(),
    query: z.string().nullish(),
    kind: z.string().nullish(),
    since: z.string().nullish(),
    limit: z.number().int().min(1).max(50).default(20),
  }),
  handler: async (args, ctx) => {
    const a = outcome_search.input.parse(args) as { imo?: number | null; query?: string | null; kind?: string | null; since?: string | null; limit: number };
    if (!a.imo && !a.query && !a.kind) throw new CapabilityError("outcome_search needs an imo, a query, or a kind — an unscoped scan is not a search");
    let q = ctx.db.from("stage_outcomes")
      .select("id, kind, thread_id, created_at, payload")
      .order("created_at", { ascending: false })
      .limit(a.limit * 3);
    if (a.kind) q = q.eq("kind", a.kind);
    if (a.since) q = q.gte("created_at", a.since);
    // NO cast in the PostgREST filter: `payload::text` reaches SQL as a plain
    // jsonb column and Postgres answers `operator does not exist: jsonb ~~*
    // unknown` — this capability had crashed on its FIRST live call (the
    // Latakia turn-trace caught it). Text matching happens client-side over
    // the bounded page instead; kind/since still filter in SQL.
    const { data, error } = await q;
    qErr("stage_outcomes", error);
    const needle = (a.query ?? (a.imo != null ? String(a.imo) : null))?.toLowerCase() ?? null;
    const matched = needle
      ? (data ?? []).filter((r) => JSON.stringify(r.payload ?? {}).toLowerCase().includes(needle))
      : (data ?? []);
    const rows = matched.slice(0, a.limit);
    const gaps: string[] = [];
    if (a.imo) gaps.push("imo matching is text-level over the payload — a 7-digit number appearing in an unrelated field can match; kind/since narrow it, and every hit carries its thread for verification");
    return {
      summary: rows.length
        ? `${rows.length} prior outcome(s)${a.imo ? ` for IMO ${a.imo}` : ""}${a.kind ? ` of kind ${a.kind}` : ""}: ` +
          rows.slice(0, 5).map((r) => `${r.kind} ${r.id.slice(0, 8)} (${String(r.created_at).slice(0, 10)})`).join("; ")
        : "no prior outcomes match — this entity has no recorded work on the tenant",
      payload: {
        outcomes: rows.map((r) => ({ id: r.id, kind: r.kind, thread_id: r.thread_id, created_at: r.created_at, payload: r.payload })),
      } as unknown as Record<string, unknown>,
      evidence_refs: rows.map((r) => r.id as string),
      gaps,
    };
  },
};

/** X44.7 — the book of the usual suspects: who TRADES a basin, as a
 *  first-class read. Membership accrues from the position write paths. */
const basin_fleet_read: Capability = {
  name: "basin_fleet_read",
  class: "read",
  freshnessHours: 24 * 7,
  description:
    "who trades this basin — the persistent book (X44.7): every hull observed inside the watched circle, with first/last " +
    "seen, sighting count, and registry particulars joined. Membership IS willingness evidence ('does she trade the " +
    "Danube' = in the book with sightings). Newcomers get one-time statics on first appearance; per-run vendor spend " +
    "collapses to newcomers + the judged set's fresh polls.",
  input: z.object({
    basin: z.string().min(1),
    vessel_class: z.string().nullish(),
    limit: z.number().int().positive().max(500).nullish(),
  }),
  handler: async (args, ctx) => {
    const a = basin_fleet_read.input.parse(args) as { basin: string; vessel_class?: string | null; limit?: number | null };
    const { basinFleetRead } = await import("@/lib/ais/basin-fleets");
    const { members, total } = await basinFleetRead(ctx.db, a.basin, { vesselClass: a.vessel_class ?? undefined, limit: a.limit ?? 200 });
    return {
      summary: total
        ? `${total} hull(s) in the ${a.basin} book — most-seen: ${members.slice(0, 5).map((m) => `${m.name ?? m.imo} (${m.sightings}×)`).join(", ")}`
        : `the ${a.basin} book is empty — no hulls observed inside that circle yet (the sweep builds it)`,
      payload: { found: total > 0, basin: a.basin, members: members.slice(0, 100) } as unknown as Record<string, unknown>,
      evidence_refs: [],
      gaps: total === 0 ? ["an empty book means no sightings recorded — check the sweep is covering this circle"] : [],
    };
  },
};

export const READ_CAPABILITIES_PART2: Capability[] = [
  market_read, timing_verdict, fixture_search, nego_reads, voyage_status, insurance_read,
  thread_search, inbox_read, client_profile, updates_read, mailbox_xref, regulatory_reachability, port_situation,
  vessel_ownership, sieve_recheck, outcome_search, basin_fleet_read,
];

/* ─────────────────────────── ENGINE class ─────────────────────────── */

import { estimate } from "@/lib/engine/voyage-v2/compose";
import { fetchInsurancePrelude } from "@/lib/engine/voyage-v2/ap-table";
import { ecsa, suez, baltic } from "@/lib/engine/voyage-v2/fixtures";
import { routeBetween } from "@/lib/engine/routing";
import { runMatchingFunnel } from "@/lib/engine/matching/funnel";
import { X43_INSTRUMENTS } from "@/lib/copilot/instruments";
import { X51_INSTRUMENTS, X51_INSTRUMENT_VOI } from "@/lib/copilot/loop/instruments";
import { supabaseAdmin } from "@/lib/supabase-admin";

/** X43.1: the lane WRITES (matching_runs/matching_candidates, sweep log) and
 *  dispatches workers, so it runs on the module-owned admin handle like the
 *  other write-capable helpers — the tenant is passed explicitly and every
 *  query inside the lane is tenant-filtered. Reads in this registry stay on
 *  the RLS-scoped client. */
const adminDbForLane = () => supabaseAdmin();

/** X43.2.1 — the new instruments' value-of-information metadata. */
const X43_INSTRUMENT_VOI: Record<string, { cost: "free" | "cheap" | "priced"; produces: string[]; impact: "high" | "medium" | "low" }> = {
  market_density:        { cost: "free",   produces: ["prior_distinct_hulls"],                     impact: "high" },
  board_read:            { cost: "free",   produces: ["candidate_set", "band", "headlines"],       impact: "high" },
  reachability_readout:  { cost: "free",   produces: ["reach_radius_nm", "bands", "coverage_pct"], impact: "high" },
  commission_sweep:      { cost: "priced", produces: ["coverage_pct", "swept_positions"],          impact: "high" },
  sweep_basin:           { cost: "priced", produces: ["basin_circles", "swept_positions"],         impact: "high" }, // X14.1c
  ais_repoll:            { cost: "priced", produces: ["draught_m", "destination_text", "speed_kn"], impact: "medium" },
  vessel_history_window: { cost: "priced", produces: ["track", "port_calls"],                      impact: "medium" },
  run_risk_gate:         { cost: "priced", produces: ["risk_partition", "inherited_via"],          impact: "high" },
  propose_risk_area:     { cost: "free",   produces: ["proposed_risk_area"],                       impact: "medium" }, // X44.11 layer 2
};
import { buildTonnagePool } from "@/lib/engine/matching/pool";
import { deadweightBand } from "@/lib/engine/matching/x40";
import { runCargoFunnel, CLASS_PRESET, type VesselSpec, type CargoStem } from "@/lib/engine/matching/cargo-funnel";
import { toCandidate } from "@/lib/engine/matching/candidates";
import { computeLaytime, LaytimeError } from "@/lib/engine/laytime";
import type { LaytimeInput } from "@/lib/engine/laytime";
import { toLaytimeEvents, reconcileReads } from "@/lib/pipeline/sof";
import { decomposeImpact } from "@/lib/engine/signals/model";
import type { VoyageProfile, PooledEstimate } from "@/lib/engine/signals/model";
import { cellTrendFeeds, feedsToDeltas } from "@/lib/signals/feeds";

const run_estimate: Capability = {
  name: "run_estimate",
  class: "engine",
  freshnessHours: 6,
  description:
    "full voyage estimate via voyage-v2 — the SAME engine as /estimate, so the estimate card is byte-identical to the standalone route for the same inputs. " +
    "Needs load/disch/qty; rate optional (without it you get the breakeven, honestly). Preset class particulars are named as assumed.",
  input: z.object({
    vessel_class: z.string().nullish(),
    dwt: z.number().positive().nullish(),
    load_port: z.string(),
    disch_port: z.string(),
    qty_mt: z.number().positive(),
    open_port: z.string().nullish(),
    rate_value: z.number().positive().nullish(),
    laycan_from: z.string().nullish(),
    laycan_to: z.string().nullish(),
  }),
  handler: async (args, ctx) => {
    const a = run_estimate.input.parse(args) as {
      vessel_class?: string | null; dwt?: number | null; load_port: string; disch_port: string; qty_mt: number;
      open_port?: string | null; rate_value?: number | null; laycan_from?: string | null; laycan_to?: string | null;
    };
    const cls = (a.vessel_class ?? "supramax").toLowerCase();
    const preset = (CLASS_PRESET[cls] ?? ecsa)();
    const assumed: string[] = [];
    if (!CLASS_PRESET[cls]) assumed.push(`no preset for class "${cls}" — supramax particulars (assumed)`);
    // the suez preset stands in for ultramax; anything else mapped onto it is
    // a substitution and is NAMED (the funnel's own convention, cargo-funnel.ts)
    if (CLASS_PRESET[cls] && CLASS_PRESET[cls] === suez && cls !== "ultramax") {
      assumed.push(`class "${cls}" priced on ultramax particulars (assumed)`);
    }
    const load = matchPortCode(a.load_port) ?? a.load_port.toUpperCase();
    const disch = matchPortCode(a.disch_port) ?? a.disch_port.toUpperCase();
    const open = a.open_port ? (matchPortCode(a.open_port) ?? a.open_port.toUpperCase()) : load;
    const [ballast, laden] = [routeBetween(open, load), routeBetween(load, disch)];
    const st: Parameters<typeof estimate>[0] = {
      ...preset,
      meta: { ...preset.meta, name: `copilot estimate · ${load}→${disch}`, dely: "dop" },
      v: { ...preset.v, dwt: a.dwt ?? preset.v.dwt },
      rows: [
        { port: open, unlocode: open, purpose: "dely", eu: false, ecaPort: false, nm: 0, eca: 0, wf: 0, qty: 0, rate: 0, terms: 1.0, turn: 0, extra: 0, da: 0 },
        { port: load, unlocode: load, purpose: "load", eu: false, ecaPort: false, nm: ballast.distance_nm, eca: 0, wf: 0, qty: a.qty_mt, rate: 10000, terms: 1.0, turn: 12, extra: 0, da: 50000 },
        { port: disch, unlocode: disch, purpose: "disch", eu: false, ecaPort: false, nm: laden.distance_nm, eca: 0, wf: 0, qty: a.qty_mt, rate: 10000, terms: 1.0, turn: 12, extra: 0, da: 50000 },
      ],
      c: { ...preset.c, qty: a.qty_mt, basis: "per_mt", freight: a.rate_value ?? 0, lumpsum: 0 },
      t: { ...preset.t, hire: preset.t.altTce, bonus: 0 },
      x: { canal: 0, warAp: 0, crewWar: 0, guards: 0, otherSec: 0 },
    };
    if (a.rate_value == null) assumed.push("no rate given — output is the BREAKEVEN, not a TCE");
    assumed.push("port DAs $50k flat, no war AP, handling 10k mt/d (assumed — the estimate card names these)");
    // X46.4: live fuel from the bulugo table — the SAME read path the
    // matching env and the standalone estimator ride, so the copilot's
    // estimate never diverges from the lane on the fuel number. A quote off
    // the fallback chain is an assumption and joins the list, labelled.
    const { bunkerQuote } = await import("@/lib/engine/bunker");
    const bqFo = await bunkerQuote(ctx.db, { load, disch, grade: "vlsfo" });
    const bqMgo = await bunkerQuote(ctx.db, { load, disch, grade: "mgo" });
    st.b = { pFo: bqFo.usd, pMgo: bqMgo.usd };
    for (const q of [bqFo, bqMgo]) if (q.source !== "bulugo") assumed.push(q.basis);
    const fuelBasis = `fuel: ${bqFo.basis} · ${bqMgo.basis}`;
    const insurance = await fetchInsurancePrelude(st.v.dwt);
    const result = estimate(st, { insurance });
    const best = result.modes[result.modes.best];
    // no rate given: lead with the BREAKEVEN — printing the negative TCE
    // first and disclaiming it second is a nonsense number in the lead slot
    const headline = a.rate_value != null
      ? `TCE $${Math.round(best.tce).toLocaleString("en-US")}/day, breakeven $${Math.round(best.beFreight * 100) / 100}/mt over ${Math.round(best.days * 10) / 10} d`
      : `BREAKEVEN $${Math.round(best.beFreight * 100) / 100}/mt over ${Math.round(best.days * 10) / 10} d (no rate given — no TCE, by design)`;
    return {
      summary:
        `estimate ${load}→${disch} ${a.qty_mt}mt (${cls}): ${headline} — ${fuelBasis}` +
        (assumed.length ? ` — ${assumed.join("; ")}` : ""),
      payload: { estimate: result as unknown as Record<string, unknown>, inputs: { vessel_class: cls, dwt: st.v.dwt, load_port: load, disch_port: disch, qty_mt: a.qty_mt, rate_value: a.rate_value ?? null, open_port: open }, assumed, fuel_basis: fuelBasis },
      evidence_refs: [],
      gaps: assumed,
    };
  },
};

/** X55.4: how long the loop's synchronous phase-drive waits on a lane phase.
 *  Sized against the loop hop (LOOP_HOP_MS): a seat plan turn (~≤75 s worst)
 *  plus this await plus the step's persistence must fit the hop with margin.
 *  A phase that outlives it keeps running untethered — the outcome says so
 *  and names the re-issue; the lane's cursors make that re-entry cheap. */
export const LANE_PHASE_SYNC_MS = 540_000;

const run_matching: Capability = {
  name: "run_matching",
  class: "engine",
  // the loop's phase-drive branch awaits a phase for up to LANE_PHASE_SYNC_MS —
  // the race ceiling must sit above it (the loop-run route carries the 800 s
  // platform ceiling that makes this safe; every other caller's branch returns
  // in seconds and never approaches it)
  timeoutMs: 585_000,
  freshnessHours: 6,
  description:
    "cargo → ranked vessels: the X2 funnel over the market-wide pool (own ∪ released ∪ AIS-inferred), TCE-ranked, every drop with stage + reason. " +
    "THE LANE RUNS IN PHASES AND YOU DRIVE THEM (X55.4): call with no phase to START a run; each answer is that phase's " +
    "own outcome and carries a `next` block — call again with the same cargo args PLUS `next` exactly as returned, until " +
    "the answer is the completed board (then compose_board assembles it). A phase answer lands when the phase completes " +
    "(minutes; the call waits). If an answer says the phase outlived the wait, park ~5 min and RE-ISSUE the same call — " +
    "the lane's cursors make the re-entry cheap; never start a rival run. " +
    "Explicit candidates accepted for what-ifs; the pool is built when absent.",
  input: z.object({
    qty_mt: z.number().positive(),
    load_port: z.string(),
    disch_port: z.string().nullish(),
    laycan_from: z.string(),
    laycan_to: z.string(),
    commodity: z.string().nullish(),
    max_age_y: z.number().int().positive().nullish(),
    needs_geared: z.boolean().nullish(),
    /** X42.19(a): the DWT band the spec stage enforces. Explicit bounds win;
     *  absent them, tolerance (+option_direction) DERIVES the band with the
     *  X40.1 arithmetic — the same numbers the worker lane computes. */
    dwt_min: z.number().positive().nullish(),
    dwt_max: z.number().positive().nullish(),
    tolerance: z.number().min(0).max(0.5).nullish(),
    option_direction: z.enum(["owners", "charterers"]).nullish(),
    /** m³/mt (or cft — normalized inside the band rule) — decides the
     *  deadweight-vs-cubic regime and feeds the intake check */
    stowage_factor: z.number().positive().nullish(),
    /** X43.1: the lane is keyed on a registered order — the chat path runs the
     *  SAME code as the worker, and that path needs the row. Falls back to the
     *  thread's linked order when the ask does not name one. */
    cargo_order_id: z.string().uuid().nullish(),
    /** the desk's freight idea ($/mt) — overrides the order's terms copy */
    freight_idea_usd_mt: z.number().positive().nullish(),
    /* ── X55.4: the drive cursor. The phase the lane executes (omitted =
     *  "start"); the rest threads the response's `next` block back verbatim —
     *  the lane does one phase per call and NEVER advances itself. ── */
    phase: z.enum(["start", "enrich", "price"]).nullish(),
    depth: z.number().int().min(0).max(12).nullish(),
    lane_slice: z.number().int().min(0).max(12).nullish(),
    run_id: z.string().uuid().nullish(),
    answered_empty: z.array(z.number().int().positive()).max(2000).nullish(),
  }),
  handler: async (args, ctx) => {
    const a = run_matching.input.parse(args) as {
      qty_mt: number; load_port: string; disch_port?: string | null; laycan_from: string; laycan_to: string;
      commodity?: string | null; max_age_y?: number | null; needs_geared?: boolean | null;
      dwt_min?: number | null; dwt_max?: number | null; tolerance?: number | null;
      option_direction?: "owners" | "charterers" | null; stowage_factor?: number | null;
      cargo_order_id?: string | null; freight_idea_usd_mt?: number | null;
      phase?: "start" | "enrich" | "price" | null; depth?: number | null; lane_slice?: number | null;
      run_id?: string | null; answered_empty?: number[] | null;
    };
    const load = matchPortCode(a.load_port) ?? a.load_port.toUpperCase();
    const disch = a.disch_port ? (matchPortCode(a.disch_port) ?? a.disch_port.toUpperCase()) : undefined;
    // X19.1: the register's draft values for the chain (load ∪ discharge) —
    // river caps and the requirement cap bind without them; register values
    // carry the static-datum freshness note (X19.4 lane pending)
    const draftByPort = new Map<string, number>();
    const chainCodes = [load, disch].filter((x): x is string => !!x);
    if (chainCodes.length) {
      const { data: portRows, error: portErr } = await ctx.db.from("ports").select("unlocode, max_draft_m").in("unlocode", chainCodes);
      qErr("ports", portErr);
      for (const p of portRows ?? []) if (p.max_draft_m != null) draftByPort.set(p.unlocode as string, Number(p.max_draft_m));
    }
    // X42.19(a): the DWT band. Explicit bounds win outright; otherwise the
    // X40.1 rule derives it from the stem (tolerance regime anchors the cap
    // to max-declarable × 1.11, the floor to min-declarable × 1.015 — the
    // 3-Aug lesson), and every derivation note is a named gap.
    const gaps: string[] = [];
    let minDwt = a.dwt_min ?? null;
    let maxDwt = a.dwt_max ?? null;
    if (minDwt == null || maxDwt == null) {
      const band = deadweightBand({
        qty_mt: a.qty_mt,
        tolerance: a.tolerance ?? null,
        option_direction: a.option_direction ?? null,
        stowage_factor: a.stowage_factor ?? null,
        geared: a.needs_geared ?? undefined,
      });
      if (minDwt == null) minDwt = Math.round(band.min_dwt);
      if (maxDwt == null) maxDwt = band.max_dwt;
      gaps.push(...band.notes);
      gaps.push(`dwt band derived (X40.1): ${minDwt.toLocaleString()}–${maxDwt.toLocaleString()} — the spec stage drops out-of-band hulls loudly, stage+reason named`);
    }
    const assumedBand = gaps;
    {
    }
    // ── X43.1: ONE MATCHING FLOW ────────────────────────────────────────
    // The audit's finding #3: this handler called the bare `runMatchingFunnel`
    // over `buildTonnagePool` — no reachability circle, no sweep, no
    // dest-capture, no trim/draft/blocked-port gates, no economics gate, no
    // fixability ranking and no `matching_runs` row. The desk's chat answer
    // was the weak old funnel while the real lane ran only behind the worker
    // route. That is exactly the observed symptom, and it is repealed here:
    // chat executes the SAME code path and writes the SAME rows.
    const orderId = a.cargo_order_id ?? ctx.linkedRefs?.cargo_order_id ?? null;
    if (!orderId) {
      // The bare-funnel path is RETIRED from chat (X43.1). Refusing loudly
      // beats quietly answering from a weaker instrument: a ranked list with
      // no circle, no sweep and no gates looks identical to a real one.
      return {
        summary:
          "this ask needs a registered cargo order — the chat lane runs the full X40 lane (circle → sweep → " +
          "dest-capture → gates → economics → ranking), and that path is keyed on an order row",
        payload: { requirement: { qty_mt: a.qty_mt, load_port: load, disch_port: disch ?? null, laycan: [a.laycan_from, a.laycan_to], commodity: a.commodity ?? null } },
        evidence_refs: [],
        gaps: [
          "no cargo_order_id on the ask or the thread — register the order first (register_order), then this lane " +
          "runs end to end. The old bare-funnel shortcut is retired (X43.1): it produced a ranked list with no " +
          "reachability circle, no sweep coverage and no gates, which is indistinguishable from a real answer and is not one.",
          ...assumedBand,
        ],
      };
    }
    // ── X55.4: THE LOOP DRIVES THE PHASES ─────────────────────────────────
    // The lane executes ONE phase per call and returns the drive-forward
    // state (`next`); the self-dispatching relay (and its watchdog) is
    // retired. For the LOOP caller (the execute env is stamped `loop:<id>`)
    // this call AWAITS the phase — the loop-run route's 800 s ceiling is
    // sized for it — and the phase's own response IS the outcome, so the
    // seat's next call is decided from evidence, not a timer guess. Every
    // other caller keeps the old shape: a 5 s dispatch confirmation plus the
    // CURRENT persisted board.
    const origin = process.env.APP_ORIGIN ?? "";
    const laneBody = {
      tenant_id: ctx.tenantId, cargo_order_id: orderId,
      phase: a.phase ?? "start",
      ...(a.depth != null ? { depth: a.depth } : {}),
      ...(a.lane_slice != null ? { lane_slice: a.lane_slice } : {}),
      ...(a.run_id ? { run_id: a.run_id } : {}),
      ...(a.answered_empty?.length ? { answered_empty: a.answered_empty.slice(0, 2000) } : {}),
      ...(a.freight_idea_usd_mt != null ? { freight_idea_usd_mt: a.freight_idea_usd_mt } : {}),
    };
    if (ctx.turnId?.startsWith("loop:")) {
      if (!origin || !process.env.INGEST_WEBHOOK_SECRET) {
        return {
          summary: `lane phase ${laneBody.phase} NOT called — APP_ORIGIN/INGEST_WEBHOOK_SECRET not configured`,
          payload: { phase: laneBody.phase, dispatched: false },
          evidence_refs: [String(orderId)],
          gaps: ["the lane could not be reached — the phase never ran and nothing was bought"],
        };
      }
      try {
        const res = await fetch(`${origin}/api/workers/tonnage-lane`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-ingest-secret": process.env.INGEST_WEBHOOK_SECRET },
          body: JSON.stringify(laneBody),
          signal: AbortSignal.timeout(LANE_PHASE_SYNC_MS),
        });
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (res.status === 409) {
          // the pacing claim: another run owns the window. One trigger = one
          // run stands (X42.33f) — the claimed run is the winner.
          return {
            summary: `the lane REFUSED the ${laneBody.phase} phase — ${String(body.reason ?? "a run is already claimed in the pacing window").slice(0, 200)}`,
            payload: { phase: laneBody.phase, http_status: 409, refused: true, ...body },
            evidence_refs: [String(orderId)],
            gaps: ["one trigger = one run: the claimed run is the one that stands — read the board it produces (board_read) rather than starting a rival"],
          };
        }
        if (res.status >= 400) {
          return {
            summary: `lane phase ${laneBody.phase} FAILED (http ${res.status}): ${String(body.error ?? "").slice(0, 200)}`,
            payload: { phase: laneBody.phase, http_status: res.status, ...body },
            evidence_refs: [String(orderId)],
            gaps: ["the phase did not complete — re-issue the SAME call; the lane's cursors (checked markers, the persisted slicing state) make the re-entry pick up where it died"],
          };
        }
        const next = (body.next ?? null) as Record<string, unknown> | null;
        const terminal = res.status === 200;
        // the terminal body carries the WHOLE composed board — hundreds of
        // rows with their enrichment blobs. That is the persisted plane's
        // content, not transcript content: hand the seat the counters and the
        // top slice, and let board_read / compose_board read the full board.
        const trimmed: Record<string, unknown> = { ...body };
        delete trimmed.stages; delete trimmed.reslices; delete trimmed.config;
        delete trimmed.unpriced; delete trimmed.dropped; delete trimmed.unresolved;
        if (Array.isArray(trimmed.candidates)) {
          const all = trimmed.candidates as Record<string, unknown>[];
          trimmed.candidates_total = all.length;
          trimmed.candidates = all.slice(0, 10).map((c) => ({
            imo: c.imo ?? null, name: c.name, be_freight_usd_mt: c.be_freight_usd_mt ?? null,
            eta_date: c.eta_date ?? null, lane_status: c.lane_status ?? null,
          }));
        }
        return {
          summary: terminal
            ? `lane run COMPLETE — the board is persisted (run ${String(body.run_id ?? "?").slice(0, 8)}, ${String(trimmed.candidates_total ?? "?")} candidate(s)); compose_board assembles the deliverable`
            : `lane phase ${String(body.phase_completed ?? laneBody.phase)} done` +
              (next ? ` — next: ${String(next.phase)}${next.phase === "price" ? ` slice ${String(next.lane_slice ?? 0)}` : ""}` : ""),
          payload: { phase: laneBody.phase, http_status: res.status, ...trimmed },
          evidence_refs: [String(body.run_id ?? orderId)],
          gaps: terminal
            ? ["the full board reads through board_read / compose_board — this outcome carries the counters and the top slice, not the rows"]
            : [`the run is mid-drive — call run_matching again with the same cargo args PLUS the \`next\` block exactly as returned${next ? ` (${JSON.stringify(next)})` : ""}; the lane does one phase per call and never advances itself (X55.4)`],
        };
      } catch (e) {
        const timeout = /abort|timeout/i.test((e as Error).name + " " + (e as Error).message);
        if (timeout) {
          // The phase OUTLIVED the synchronous window — it is still running
          // untethered on the platform. The response (and its `next`) is lost,
          // so the recovery is a timer park and a RE-ISSUE of the same call:
          // the lane's cursors (the checked markers, the persisted slicing
          // state) make the re-entry cheap and idempotent — a slice whose
          // window already persisted answers from the run row instead of
          // recomputing.
          return {
            summary: `lane phase ${laneBody.phase} outlived the ${Math.round(LANE_PHASE_SYNC_MS / 60_000)}-minute synchronous window — still running untethered; park ~5 min and RE-ISSUE the same call (a persisted slice answers cheaply from the run row)`,
            payload: { phase: laneBody.phase, dispatched: true, synchronous: false, reissue: laneBody },
            evidence_refs: [String(orderId)],
            gaps: ["the phase's outcome is not in hand — park (wake_after_minutes ~5) and re-issue the SAME call; do NOT start a fresh run (the pacing claim refuses one)"],
          };
        }
        return {
          summary: `lane phase ${laneBody.phase} could not be called: ${(e as Error).message.slice(0, 160)}`,
          payload: { phase: laneBody.phase, dispatched: false },
          evidence_refs: [String(orderId)],
          gaps: ["the phase never ran — nothing was bought; re-issue when the worker route answers"],
        };
      }
    }
    // NON-LOOP CALLER: DISPATCHED, never executed in-process. The start
    // phase's inline fresh sweep alone takes ~50 s and this caller's
    // capability budget does not host a phase — the first live turn-trace
    // with valid args promptly hit "capability timed out at 45s". The start
    // phase runs untethered; X55.4 names the driver of the follow-on phases:
    // the resolution loop that owns this order's run (the desk's explicit
    // `resolve_loop` starts one when the ask did not ride the loop entry).
    let dispatched = false; let dispatchDetail = "";
    if (origin && process.env.INGEST_WEBHOOK_SECRET) {
      try {
        const res = await fetch(`${origin}/api/workers/tonnage-lane`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-ingest-secret": process.env.INGEST_WEBHOOK_SECRET },
          body: JSON.stringify(laneBody),
          signal: AbortSignal.timeout(5_000),
        });
        dispatched = res.status < 500; dispatchDetail = `http ${res.status}`;
      } catch (e) {
        const timeout = /abort|timeout/i.test((e as Error).name + " " + (e as Error).message);
        dispatched = timeout; dispatchDetail = timeout ? "dispatch confirmed by timeout — the phase runs untethered" : (e as Error).message.slice(0, 120);
      }
    } else {
      dispatchDetail = "no APP_ORIGIN/secret — a fresh run could not be started from here";
    }
    {
      // the CURRENT persisted board rides back with the dispatch — the seat
      // judges real rows now; the resolution loop that owns the order drives
      // the follow-on phases and the board refreshes behind them (X55.4)
      const { data: run } = await adminDbForLane()
        .from("matching_runs")
        .select("id, created_at, stages")
        .eq("tenant_id", ctx.tenantId)
        .eq("cargo_order_id", orderId)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      // THE FULL-LIST CONTRACT (X43.5): the verdicts judge the FULL ranked
      // list, never a top slice — read every candidate row of the run, and be
      // LOUD if the transport cap is hit (PostgREST answers at most 1,000).
      // dwt / breakevens are NOT columns — they live in the enrichment jsonb.
      // The first read selected phantom columns, the error was destructured
      // away, and a 37-candidate board rendered as "0 candidates" — a read
      // that lies is worse than one that crashes (trace 5, measured).
      const { data: candRows, error: candErr } = run
        ? await adminDbForLane().from("matching_candidates")
            .select("imo, name, score, eta_date, enrichment")
            .eq("run_id", run.id).order("score", { ascending: false }).range(0, 999)
        : { data: null, error: null };
      if (candErr) throw new Error(`matching_candidates read: ${candErr.message}`);
      const liftCandidate = (r: Record<string, unknown>) => {
        const en = (r.enrichment ?? {}) as Record<string, unknown>;
        return {
          imo: r.imo, name: r.name, score: r.score, eta_date: r.eta_date, lane_status: en.lane_status ?? null,
          dwt: en.dwt ?? null, be_freight_usd_mt: en.be_freight_usd_mt ?? null,
          clearing_freight_usd_mt: en.clearing_freight_usd_mt ?? null,
          free_at: en.free_at ?? null, cost_rank: en.cost_rank ?? null, readiness: en.readiness ?? null,
        };
      };
      const cands = ((candRows ?? []) as Record<string, unknown>[]).map(liftCandidate) as Record<string, unknown>[];
      const st = (run?.stages ?? {}) as Record<string, unknown>;
      const headlines = Array.isArray(st.headlines) ? (st.headlines as string[]) : [];
      const ageMin = run ? Math.round((Date.now() - Date.parse(String(run.created_at))) / 60_000) : null;
      return {
        summary:
          `lane run ${dispatched ? `STARTED (phase ${laneBody.phase}, untethered — the resolution loop owning this order drives the follow-on phases; X55.4)` : `NOT started (${dispatchDetail})`}` +
          (run
            ? `; the CURRENT board (run ${String(run.id).slice(0, 8)}, ${ageMin} min old): ${cands.length} candidate(s)` +
              (cands.length ? ` — top: ${cands.slice(0, 5).map((c) => `${c.name ?? `IMO ${c.imo}`}${c.be_freight_usd_mt != null ? ` BE $${c.be_freight_usd_mt}/mt` : ""}`).join("; ")}` : "") +
              (headlines.length ? ` · ${headlines[0]}` : "")
            : "; NO board persisted yet — the price phase writes the first one; re-read via board_read"),
        payload: {
          dispatched, dispatch_detail: dispatchDetail,
          ...(run ? { run_id: run.id, board_age_minutes: ageMin, headlines, candidate_set: cands } : {}),
        } as unknown as Record<string, unknown>,
        evidence_refs: run ? [String(run.id)] : [String(orderId)],
        gaps: [
          ...(dispatched ? ["the follow-on phases are DRIVEN BY THE RESOLUTION LOOP that owns this order's run (X55.4 — the chain relay is retired); if no loop owns it, `resolve_loop` starts the drive"] : []),
          ...(run && ageMin != null && ageMin > 60 ? [`the board is ${ageMin} min old — the driven phases will refresh it; re-read board_read in a few minutes`] : []),
          ...(run ? [] : ["no persisted board yet — judge nothing; park on waiting and re-read"]),
          ...(cands.length === 1000 ? ["candidate read hit the 1,000-row transport cap — the tail is unread and SAID so (never a silent slice)"] : []),
          ...assumedBand,
        ],
      };
    }
    // (the in-process lane execution is DEAD — dispatched phases + current-board read above are the whole path now)

  },
};

const run_cargo_matching: Capability = {
  name: "run_cargo_matching",
  class: "engine",
  freshnessHours: 6,
  description:
    "vessel → TCE-ranked stems: the X3 inverse funnel over own orders ∪ released cargoes. " +
    "Stems with unusable dates/quantities drop loudly (stage named); unpriced stems are kept, ranked below priced, never fabricated a rate.",
  input: z.object({
    vessel_name: z.string(),
    dwt: z.number().positive().nullish(),
    vessel_class: z.string().nullish(),
    built_year: z.number().int().nullish(),
    open_port: z.string().nullish(),
    open_date: z.string().nullish(),
  }),
  handler: async (args, ctx) => {
    const a = run_cargo_matching.input.parse(args) as {
      vessel_name: string; dwt?: number | null; vessel_class?: string | null; built_year?: number | null; open_port?: string | null; open_date?: string | null;
    };
    const vessel: VesselSpec = {
      name: a.vessel_name, dwt: a.dwt ?? null, vessel_class: a.vessel_class ?? null,
      built_year: a.built_year ?? undefined, open_port: a.open_port ? (matchPortCode(a.open_port) ?? a.open_port.toUpperCase()) : undefined,
      open_date: a.open_date ?? undefined,
    };
    // stems pool: released market cargoes (own open orders carry no structured
    // laycan at this layer — the view exposes keys, not stems)
    const { data: mkt, error } = await ctx.db.from("market_cargoes")
      .select("commodity, qty_mt, load_port, disch_port, laycan_from, laycan_to, corroboration_n")
      .eq("is_released", true)
      .order("released_at", { ascending: false })
      .limit(100);
    qErr("market_cargoes", error);
    const stems: CargoStem[] = [];
    const poolDrops: string[] = [];
    for (const s of mkt ?? []) {
      if (!(s.qty_mt > 0)) { poolDrops.push(`${s.commodity}: no quantity heard`); continue; }
      if (!s.laycan_to || !isFinite(Date.parse(s.laycan_to as string))) { poolDrops.push(`${s.commodity}: laycan_to unparseable`); continue; }
      stems.push({
        commodity: (s.commodity as string) ?? null,
        qty_mt: s.qty_mt as number,
        load_port: matchPortCode(s.load_port as string) ?? String(s.load_port).toUpperCase(),
        disch_port: matchPortCode(s.disch_port as string) ?? String(s.disch_port).toUpperCase(),
        laycan_from: String(s.laycan_from ?? "").slice(0, 10),
        laycan_to: String(s.laycan_to).slice(0, 10),
        confidence: 0.5, pool_source: "market",
      });
    }
    // per-stem cell levels (X3.2, the route's own enrichment): an unpriced
    // stem gets its lane's pooled level, or the funnel ranks NOTHING by TCE
    // and "TCE-ranked stems" is a label with no content (round-1 MEDIUM)
    const cls = (a.vessel_class ?? "supramax").toLowerCase();
    const maps = await loadCellMaps(ctx.db);
    const levelByCell = new Map<number, number>();
    for (const s of stems) {
      const cell = resolveCell(maps, cls, s.load_port, s.disch_port);
      if (!cell) continue;
      if (!levelByCell.has(cell.cellId)) {
        // X55.6: repointed off the legacy anonymized plane (market_index_snapshots,
        // life-support) onto signals_models — the monthly partial-pool fit per
        // cell, the same level the verdict and impact routes read.
        const { data: model, error: modelErr } = await ctx.db.from("signals_models")
          .select("level_usd_mt")
          .eq("market_cell_id", cell.cellId)
          .maybeSingle();
        qErr("signals_models", modelErr);
        if (model?.level_usd_mt != null) levelByCell.set(cell.cellId, model.level_usd_mt as number);
      }
      const lv = levelByCell.get(cell.cellId);
      if (lv != null) s.cell_rate = { value: lv, note: `pooled cell level (${cell.grain}, signals_models fit)` };
    }
    const funnel = runCargoFunnel(vessel, stems, { now: ctx.now });
    const gaps: string[] = [];
    if (stems.length === 0) gaps.push("no usable stems on the released plane — own-order stems need structured laycans the view does not carry yet");
    if (poolDrops.length) gaps.push(`${poolDrops.length} pool stem(s) dropped loudly at intake`);
    return {
      summary: `${funnel.survivors.length} stem(s) for ${a.vessel_name}: ` +
        (funnel.survivors.slice(0, 5).map((s) => `${s.commodity ?? "stem"} ${s.qty_mt}mt ${s.load_port}→${s.disch_port}${s.tce_usd_day != null ? ` TCE $${s.tce_usd_day.toLocaleString("en-US")}/d` : " (unpriced)"}`).join("; ") || "none") +
        (funnel.dropped.length ? ` — ${funnel.dropped.length} dropped with stage+reason` : ""),
      payload: {
        // X43.5 — THE FULL-LIST CONTRACT. `slice(0, 10)` here was pure
        // presentation-layer damage: the funnel returns every survivor, and
        // the desk was shown ten. The answer is the full ranked list, best to
        // worst; presentation may paginate, it may never hide.
        candidate_set: funnel.survivors as unknown as Record<string, unknown>[],
        dropped: funnel.dropped as unknown as Record<string, unknown>[],
        stages: funnel.stages as unknown as Record<string, unknown>,
        pool_dropped: poolDrops,
        vessel,
      },
      evidence_refs: [],
      gaps,
    };
  },
};

const run_laytime: Capability = {
  name: "run_laytime",
  class: "engine",
  freshnessHours: 0, // claim math is never reused — every ask recomputes
  description:
    "laytime/demurrage math — computeLaytime on SoF events (from a parsed document or given inline) against the CP terms. " +
    "Events the engine cannot compute on are surfaced, never swallowed; an unsupported clause throws to the human lane, never a guess.",
  input: z.object({
    /** required — the document is the audit trail; inline events are not accepted */
    sof_document_id: z.string().uuid(),
    terms: z.record(z.string(), z.unknown()),
    cargo_qty_mt: z.number().positive(),
  }),
  handler: async (args, ctx) => {
    const a = run_laytime.input.parse(args) as { sof_document_id: string; terms: Record<string, unknown>; cargo_qty_mt: number };
    const gaps: string[] = [];
    const evidence_refs: string[] = [a.sof_document_id];
    const { data: doc, error } = await ctx.db.from("sof_documents").select("ocr_reads").eq("id", a.sof_document_id).maybeSingle();
    qErr("sof_documents", error);
    if (!doc) throw new CapabilityError(`sof_document ${a.sof_document_id} not found at this tenant`);
    const reads = (doc.ocr_reads ?? {}) as { a?: { events?: unknown[] } | null; b?: { events?: unknown[] } | null };
    // a degraded document (one model family failed at parse time) has no
    // corroboration — its events are unconfirmed BY DESIGN, and computing on
    // them would present single-read guesses as two-read truth
    if (!reads.a?.events || !reads.b?.events) {
      return {
        summary: "this SoF document was parsed in degraded (single-read) mode — its events are unconfirmed by design; resolve the read first",
        payload: { degraded_document: true },
        evidence_refs,
        gaps: ["degraded single-read document — nothing is confirmed, laytime not computed on it"],
      };
    }
    const { confirmed } = reconcileReads(reads.a.events as never, reads.b.events as never);
    const converted = toLaytimeEvents(confirmed as never);
    const events = converted.events;
    if (converted.dropped.length) gaps.push(`${converted.dropped.length} event(s) the engine cannot compute on — shown, not deducted (X6.1)`);
    if (events.length === 0) {
      return {
        summary: "no confirmed events in this document — the two reads agree on nothing; the conflict lane is where this gets resolved",
        payload: { no_confirmed_events: true },
        evidence_refs,
        gaps: [...gaps, "zero confirmed events — laytime not computed"],
      };
    }
    try {
      const result = computeLaytime({ terms: a.terms as unknown as LaytimeInput["terms"], cargo_qty_mt: a.cargo_qty_mt, events } as LaytimeInput);
      return {
        summary: `laytime: allowed ${result.allowed_hours}h, used ${result.used_hours}h, excluded ${result.excluded_hours}h — demurrage $${result.demurrage_usd?.toLocaleString("en-US") ?? 0}, despatch $${result.despatch_usd?.toLocaleString("en-US") ?? 0}`,
        payload: { result: result as unknown as Record<string, unknown>, cargo_qty_mt: a.cargo_qty_mt, sof_document_id: a.sof_document_id },
        evidence_refs,
        gaps,
      };
    } catch (e) {
      if (e instanceof LaytimeError) {
        // the 422 lane is an ANSWER here, not a crash — the compose layer names it
        return { summary: `laytime cannot be computed on these terms: ${e.message} — routed to human review`, payload: { laytime_error: e.message, kind: e.name }, evidence_refs, gaps: [...gaps, `unsupported terms: ${e.message}`] };
      }
      throw e;
    }
  },
};

const route_distance: Capability = {
  name: "route_distance",
  class: "engine",
  freshnessHours: 24 * 30, // sea distances do not decay
  description:
    "sea distance between two ports — nm, canal routing, ECA/zone miles, graph version. " +
    "Port names resolve through the registry matcher; an unknown port is an error to name, never a guessed coordinate.",
  input: z.object({ from: z.string(), to: z.string() }),
  handler: async (args) => {
    const a = route_distance.input.parse(args) as { from: string; to: string };
    const from = matchPortCode(a.from) ?? a.from.toUpperCase();
    const to = matchPortCode(a.to) ?? a.to.toUpperCase();
    const r = routeBetween(from, to);
    return {
      summary: `${from}→${to}: ${Math.round(r.distance_nm).toLocaleString("en-US")} nm${r.via?.length ? ` via ${r.via.join(", ")}` : ""}`,
      payload: { from, to, distance_nm: r.distance_nm, via: r.via, zone_miles: r.zone_miles, graph_version: r.graph_version, distance_source: r.distance_source },
      evidence_refs: [],
      gaps: [],
    };
  },
};

const signals_impact: Capability = {
  name: "signals_impact",
  class: "engine",
  freshnessHours: 6,
  description:
    "Δ$/mt impact lines on a voyage — how today's signal deltas (bunker, cell rate, DA) move this voyage's economics, decomposed line by line with a net. " +
    "favors is objective (a rise favors owners); the seat only changes the lead.",
  input: z.object({
    cargo_qty_mt: z.number().positive(),
    fuel_mt: z.number().positive().nullish(),
    days: z.number().positive().nullish(),
    cell_id: z.string().nullish(),
    seat: z.enum(["charterer", "owner"]).default("charterer"),
  }),
  handler: async (args, ctx) => {
    const a = signals_impact.input.parse(args) as { cargo_qty_mt: number; fuel_mt?: number | null; days?: number | null; cell_id?: string | null; seat: "charterer" | "owner" };
    const cellId = a.cell_id ?? "class:supramax";
    const gaps: string[] = [];
    // the voyage profile: what the deltas act on (fuel/days assumed when absent, named)
    const voyage: VoyageProfile = {
      cargo_qty_mt: a.cargo_qty_mt,
      fuel_mt: a.fuel_mt ?? 800,
      days: a.days ?? 30,
      cell_id: cellId,
    };
    if (a.fuel_mt == null) gaps.push("fuel_mt assumed at 800 mt — the bunker line scales with it");
    if (a.days == null) gaps.push("voyage days assumed at 30 — the TCE line scales with it");
    // deltas from the feeds (shared with the signals fit worker)
    const feeds = await cellTrendFeeds();
    const deltas = feedsToDeltas(feeds);
    // the pooled level: the cell's fitted model (X55.6: repointed off the
    // legacy anonymized snapshots onto signals_models — exactly the
    // /api/signals/impact route's own read; readers never fit on the fly)
    const numericCell = /^\d+$/.test(cellId) ? Number(cellId) : null;
    let estimatePool: PooledEstimate;
    if (numericCell != null) {
      const { data: model, error } = await ctx.db.from("signals_models")
        .select("level_usd_mt, sigma, basis, note, fitted_at, n_fixtures").eq("market_cell_id", numericCell).maybeSingle();
      qErr("signals_models", error);
      estimatePool = {
        cell_id: cellId, basin_id: "", level: (model?.level_usd_mt as number | null) ?? null,
        sigma: (model?.sigma as number | null) ?? null,
        n_cell: (model?.n_fixtures as number) ?? 0, n_basin: 0,
        basis: (model?.basis as "cell" | "basin" | "none" | undefined) ?? "none",
        note: model ? ((model.note as string) ?? `fitted level (${String(model.fitted_at).slice(0, 10)})`) : "no fitted level for this cell (signals_models)",
      };
    } else {
      estimatePool = { cell_id: cellId, basin_id: "", level: null, sigma: null, n_cell: 0, n_basin: 0, basis: "none", note: "no cell resolution at this layer — impact is qualitative per line" };
      gaps.push("no numeric cell_id given — impact lines are qualitative, the net is withheld");
    }
    const impact = decomposeImpact(voyage, estimatePool, deltas, a.seat);
    return {
      summary: `impact on ${a.cargo_qty_mt}mt (${a.seat}): ${impact.basis_note}; net ${impact.net_usd_mt != null ? `$${Math.round(impact.net_usd_mt * 100) / 100}/mt` : "withheld (no quantitative basis)"}`,
      payload: { impact: impact as unknown as Record<string, unknown>, voyage, cell_id: cellId, assumed: gaps },
      evidence_refs: [],
      gaps,
    };
  },
};

/* ─────────────────────────── DRAFT class (human-gated, always) ─────────────────────────── */

import { evaluateGuardrails } from "@/lib/outreach/guardrails";
import { composeCp, type ClauseRow } from "@/lib/cp/composer";

const propose_outreach: Capability = {
  name: "propose_outreach",
  class: "draft",
  freshnessHours: 0, // a proposal is never reused — every ask re-evaluates the guardrails
  description:
    "draft-first outreach proposal — runs the SAME guardrails as /api/outreach/propose (sanctions, cooldown, duplicate, active-negotiation) and, on allow, writes a PROPOSED row. " +
    "There is no send path here and never will be: approval stays with the desk.",
  input: z.object({
    counterparty_id: z.string().uuid(),
    contact_id: z.string().uuid().nullish(),
    imo: z.number().int().positive().nullish(),
    cargo_order_id: z.string().nullish(),
    text: z.string().nullish(),
    /** X16.6 wave input: the candidate's ring and mailbox state from the
     *  cascade — wave 1 (rings 0–1 + mailbox-known) is personalized first;
     *  wave 2 ring-2 recents; wave 3 the broad tail */
    ring: z.number().int().min(0).max(4).nullish(),
    mailbox_known: z.boolean().nullish(),
    /** ring-2 UA-call recency tier from the cascade — wave 2 is ring-2
     *  RECENTS only; a ring-2 with old/no UA history is the broad tail */
    ua_call_recency: z.enum(["recent_30", "recent_60", "older", "never"]).nullish(),
  }),
  handler: async (args, ctx) => {
    const a = propose_outreach.input.parse(args) as { counterparty_id: string; contact_id?: string | null; imo?: number | null; cargo_order_id?: string | null; text?: string | null; ring?: number | null; mailbox_known?: boolean | null; ua_call_recency?: "recent_30" | "recent_60" | "older" | "never" | null };
    const wave = a.mailbox_known === true || (a.ring != null && a.ring <= 1) ? 1
      : a.ring === 2 && (a.ua_call_recency === "recent_30" || a.ua_call_recency === "recent_60") ? 2
      : 3;
    const [companyR, contactR, vesselR, recentR, activeR, linkR, ownershipR] = await Promise.all([
      ctx.db.from("companies").select("sanctions_status").eq("id", a.counterparty_id).maybeSingle(),
      a.contact_id ? ctx.db.from("contacts").select("sanctions_status, confirmed_by_user").eq("id", a.contact_id).maybeSingle() : Promise.resolve({ data: null, error: null }),
      a.imo ? ctx.db.from("vessels").select("sanctions_status").eq("imo", a.imo).maybeSingle() : Promise.resolve({ data: null, error: null }),
      ctx.db.from("outreach_log").select("status, sent_at, imo, cargo_order_id").eq("counterparty_id", a.counterparty_id).order("sent_at", { ascending: false, nullsFirst: false }).limit(20),
      ctx.db.from("negotiations").select("id, imo, cargo_order_id, state").eq("tenant_id", ctx.tenantId).limit(50),
      // X39.4: the compose gate reads the graph's link for THIS pair here too —
      // the freshest claim wins (a denial supersedes every tier; only a NEWER
      // first-person claim supersedes the denial). The desk-facing surface
      // must not be the path where the Kamer-marine join stays possible.
      a.imo
        ? ctx.db.from("vessel_contacts")
            .select("relation, access_kind, source_tier, as_of, sign, disputed")
            .eq("tenant_id", ctx.tenantId)
            .eq("imo", a.imo)
            .eq("company_id", a.counterparty_id)
            .order("as_of", { ascending: false, nullsFirst: false })
            .limit(1)
            .maybeSingle()
        : Promise.resolve({ data: null, error: null }),
      a.imo ? ctx.db.from("vessel_ownership").select("fetched_at").eq("imo", a.imo).maybeSingle() : Promise.resolve({ data: null, error: null }),
    ]);
    qErr("companies", companyR.error);
    qErr("contacts", contactR.error);
    qErr("vessels", vesselR.error);
    qErr("outreach_log", recentR.error);
    qErr("negotiations", activeR.error);
    qErr("vessel_contacts", linkR.error);
    qErr("vessel_ownership", ownershipR.error);
    // X48 — one approach per GROUP per order: the SAME guardrail the HTTP
    // door runs, fed with the counterparty's group family and the OTHER
    // members' outreach on this stem. Solo companies skip the read.
    const { groupFamilyOf } = await import("@/lib/companies/groups");
    const family = await groupFamilyOf(ctx.db, ctx.tenantId, a.counterparty_id);
    const sisterIds = family.companyIds.filter((id) => id !== a.counterparty_id);
    let groupRecentOutreach: { counterparty_id: string; status: string; sent_at: string | null; cargo_order_id: string | null }[] = [];
    if (family.headId != null && sisterIds.length > 0 && a.cargo_order_id != null) {
      const r = await ctx.db.from("outreach_log")
        .select("counterparty_id, status, sent_at, cargo_order_id")
        .eq("tenant_id", ctx.tenantId)
        .in("counterparty_id", sisterIds)
        .eq("cargo_order_id", a.cargo_order_id)
        .limit(50);
      qErr("outreach_log", r.error);
      groupRecentOutreach = (r.data ?? []) as never;
    }
    const verdict = evaluateGuardrails(
      { counterparty_id: a.counterparty_id, contact_id: a.contact_id ?? undefined, imo: a.imo ?? undefined, cargo_order_id: a.cargo_order_id ?? undefined },
      {
        company: companyR.data ?? undefined,
        contact: contactR.data ?? undefined,
        vessel: vesselR.data ?? undefined,
        vesselLink: a.imo ? ((linkR.data ?? null) as never) : undefined,
        registryRecheck: (ownershipR.data ?? null) as never,
        recentOutreach: (recentR.data ?? []) as never,
        group: family.headId != null ? { head_id: family.headId, member_ids: family.memberIds } : null,
        groupRecentOutreach,
        activeNegotiations: (activeR.data ?? []) as never,
        now: ctx.now,
      },
    );
    if (verdict.verdict === "block") {
      // X11.4: a copilot-originated BLOCK is written too — a compromised
      // session probing guardrails at scale must move the desk's block rate,
      // not look like success. Same sanctioned write path as the proposal.
      try {
        const { supabaseAdmin } = await import("@/lib/supabase-admin");
        await supabaseAdmin().from("outreach_log").insert({
          tenant_id: ctx.tenantId,
          desk_id: ctx.deskId,
          counterparty_id: a.counterparty_id,
          imo: a.imo ?? null,
          cargo_order_id: a.cargo_order_id ?? null,
          status: "blocked",
          cooldown_until: verdict.cooldown_until ?? null,
          meta: { reasons: verdict.reasons, flags: verdict.flags, origin: "copilot_propose_outreach" },
        });
      } catch (e) {
        // a failed block record never changes the answer — the block stands
        return {
          summary: `outreach BLOCKED by guardrails: ${verdict.reasons.join("; ")} — no proposal written (block record also failed to persist: ${(e as Error).message})`,
          payload: { verdict: "block", reasons: verdict.reasons, flags: verdict.flags },
          evidence_refs: [],
          gaps: [`blocked: ${verdict.reasons.join("; ")}`, "the block itself failed to persist to outreach_log — outreach_anomaly cannot see this one"],
        };
      }
      return {
        summary: `outreach BLOCKED by guardrails: ${verdict.reasons.join("; ")} — recorded as blocked, no proposal written`,
        payload: { verdict: "block", reasons: verdict.reasons, flags: verdict.flags },
        evidence_refs: [],
        gaps: [`blocked: ${verdict.reasons.join("; ")}`],
      };
    }
    // draft-first: a PROPOSED row, never a send. approval is the desk's.
    // The WRITE goes through the service client with the tenant stamped
    // explicitly — the same path /api/outreach/propose uses (0026 revokes
    // authenticated inserts on outreach_log; every write path is service-role
    // by design). X12.1's no-service-role rule governs READS; a draft
    // proposal is the one sanctioned write, and it keeps the route's.
    const { supabaseAdmin } = await import("@/lib/supabase-admin");
    const { data: row, error } = await supabaseAdmin().from("outreach_log")
      .insert({
        tenant_id: ctx.tenantId,
        desk_id: ctx.deskId,
        counterparty_id: a.counterparty_id,
        imo: a.imo ?? null,
        cargo_order_id: a.cargo_order_id ?? null,
        status: "proposed",
        wave,
        meta: { via: "copilot", draft_text: a.text ?? null, guardrail_flags: verdict.flags, ring: a.ring ?? null, mailbox_known: a.mailbox_known ?? null },
      })
      .select("id")
      .single();
    qErr("outreach_log insert", error);
    return {
      summary: `proposal drafted for the desk's approval (wave ${wave}${wave > 1 ? `, releases after wave-1 responses or T+24h` : ""}; guardrails: allow${verdict.flags.length ? `, flags: ${verdict.flags.join("; ")}` : ""}) — nothing is sent until a human approves`,
      payload: { verdict: "allow", proposal_id: row?.id ?? null, wave, flags: verdict.flags, cooldown_until: verdict.cooldown_until },
      evidence_refs: row?.id ? [String(row.id)] : [],
      gaps: [],
    };
  },
};

const draft_cp_clause: Capability = {
  name: "draft_cp_clause",
  class: "draft",
  freshnessHours: 24 * 7, // the clause library moves with counsel, not the market
  description:
    "draft CP clauses from the firm's library — composeCp with your parameters; unresolved parameters are named, never filled by invention. " +
    "A draft for review, not a document that goes anywhere.",
  input: z.object({
    params: z.record(z.string(), z.union([z.string(), z.number()])).default({}),
    limit: z.number().int().min(1).max(40).default(20),
  }),
  handler: async (args, ctx) => {
    const a = draft_cp_clause.input.parse(args) as { params: Record<string, string | number>; limit: number };
    const { data: library, error } = await ctx.db.from("cp_clauses")
      .select("clause_text, our_position, fallbacks")
      .limit(a.limit * 3);
    qErr("cp_clauses", error);
    const clauses = composeCp((library ?? []) as ClauseRow[], a.params).slice(0, a.limit);
    const unresolved = clauses.filter((c) => c.unresolved_params.length > 0);
    return {
      summary: `${clauses.length} clause(s) drafted` + (unresolved.length ? ` — ${unresolved.length} with unresolved parameters (named inline)` : " — all parameters resolved"),
      payload: { clauses: clauses as unknown as Record<string, unknown>[], params: a.params },
      evidence_refs: [],
      gaps: unresolved.map((c) => `slot ${c.slot}: unresolved ${c.unresolved_params.join(", ")}`),
    };
  },
};

/* ─────────────────────────── the registry itself ─────────────────────────── */

/** X21.2 Phase 1: the metadata map — every capability's cost class, the
 *  fields it fills, and the heuristic decision weight. Attached at assembly
 *  so the capability definitions stay about behavior, and this list is the
 *  one place the allocator's priors live (Phase 4 calibrates from outcomes). */
const VOI: Record<string, CapabilityVoi> = {
  tonnage_search: { cost: "free", produces: ["open_vessels", "open_port", "open_date", "ring", "mailbox_known", "operator"], impact: "high" },
  outcome_search: { cost: "free", produces: ["prior_outcomes", "prior_work"], impact: "high" },
  basin_fleet_read: { cost: "free", produces: ["basin_members", "sightings", "statics_state"], impact: "high" },
  cargo_search: { cost: "free", produces: ["stems", "commodity", "load_port", "disch_port", "laycan"], impact: "high" },
  port_call_history: { cost: "free", produces: ["port_calls", "last_call_at", "trade_history"], impact: "medium" },
  vessel_lookup: { cost: "free", produces: ["registry", "sanctions_status", "position_checks"], impact: "medium" },
  market_read: { cost: "free", produces: ["cell_coverage", "fixtures", "rates"], impact: "medium" },
  timing_verdict: { cost: "free", produces: ["verdict", "momentum"], impact: "high" },
  fixture_search: { cost: "free", produces: ["fixtures"], impact: "medium" },
  nego_reads: { cost: "free", produces: ["levels", "negotiation_state"], impact: "medium" },
  voyage_status: { cost: "free", produces: ["voyage", "progress", "position_checks"], impact: "medium" },
  insurance_read: { cost: "free", produces: ["war_risk", "ap", "insurance_cost"], impact: "medium" },
  thread_search: { cost: "free", produces: ["threads"], impact: "low" },
  inbox_read: { cost: "free", produces: ["messages"], impact: "medium" },
  client_profile: { cost: "free", produces: ["profile", "lanes", "vocabulary"], impact: "low" },
  updates_read: { cost: "free", produces: ["updates"], impact: "low" },
  mailbox_xref: { cost: "free", produces: ["sightings", "best_contact", "mailbox_known"], impact: "high" },
  regulatory_reachability: { cost: "free", produces: ["bans", "reachability"], impact: "high" },
  port_situation: { cost: "free", produces: ["risk_notes", "situation"], impact: "high" },
  vessel_ownership: { cost: "cheap", produces: ["operator", "commercial_manager", "beneficial_owner", "flag", "class_society", "pi_club"], impact: "high" },
  sieve_recheck: { cost: "cheap", produces: ["nominations", "cannot_tell", "cure_queue"], impact: "high" },
  run_estimate: { cost: "free", produces: ["estimate", "tce", "breakeven"], impact: "high" },
  run_matching: { cost: "free", produces: ["candidates", "be_freight", "part_fit"], impact: "high" },
  run_cargo_matching: { cost: "free", produces: ["stems", "tce"], impact: "high" },
  run_laytime: { cost: "free", produces: ["laytime", "demurrage", "despatch"], impact: "medium" },
  route_distance: { cost: "free", produces: ["distance_nm", "via"], impact: "medium" },
  signals_impact: { cost: "free", produces: ["impact", "decomposition"], impact: "medium" },
  propose_outreach: { cost: "free", produces: ["proposal", "wave", "guardrail_verdict"], impact: "high" },
  draft_cp_clause: { cost: "free", produces: ["clause"], impact: "low" },
};

export const CAPABILITY_REGISTRY: Capability[] = [
  ...READ_CAPABILITIES_PART1,
  ...READ_CAPABILITIES_PART2,
  run_estimate, run_matching, run_cargo_matching, run_laytime, route_distance, signals_impact,
  propose_outreach, draft_cp_clause,
  // X43.2.3 — the instruments the reasoning seat needs in order to WANT
  // them: instrument granularity is plan granularity (X14.1c).
  ...X43_INSTRUMENTS,
  // X51.5(a) — the remaining lane stages, askable one at a time by the loop.
  ...X51_INSTRUMENTS,
].map((c) => ({ ...c, voi: VOI[c.name] ?? X43_INSTRUMENT_VOI[c.name] ?? X51_INSTRUMENT_VOI[c.name] }));

const byName = new Map(CAPABILITY_REGISTRY.map((c) => [c.name, c]));

export function getCapability(name: string): Capability | null {
  return byName.get(name) ?? null;
}

export function capabilityNames(): string[] {
  return CAPABILITY_REGISTRY.map((c) => c.name);
}

/** planner-facing catalog text: names + classes + doctrine (X12.1/X12.4). */
/**
 * The planner's catalog. X20.2: COMPRESSED — the catalog is the planner's
 * largest token block and its latency driver (a planner timeout on a retry
 * is how this got measured). One line per capability: name, class, the
 * doctrine's first sentence (bounded), and the input-field names so arg
 * shapes stay documented. The full descriptions stay on the registry for
 * every other consumer.
 */
/** One arg rendered WITH its contract — enum values, ranges, defaults. The
 *  first live turn-trace showed why names alone fail: the planner wrote
 *  option_direction "OO" then "owner" against an owners|charterers enum it
 *  had never been shown, and run_matching was unreachable in BOTH plans.
 *  A bound the model cannot see is a bound it can only violate. */
function argSpec(key: string, schema: unknown): string {
  // zod v4: the walkable definition lives at _zod.def {type, innerType, ...}
  let cur = schema as { _zod?: { def?: Record<string, unknown> } } | undefined;
  let suffix = "";
  let optional = false;
  for (let i = 0; i < 6; i++) {
    const def = cur?._zod?.def as (Record<string, unknown> & {
      type?: string; innerType?: unknown; defaultValue?: unknown;
      entries?: Record<string, unknown>; checks?: { _zod?: { def?: { check?: string; value?: number } } }[];
    }) | undefined;
    if (!def) break;
    const t = String(def.type ?? "");
    if (t === "default") {
      const dv = typeof def.defaultValue === "function" ? (def.defaultValue as () => unknown)() : def.defaultValue;
      if (dv !== undefined) suffix = `=${JSON.stringify(dv)}`;
      cur = def.innerType as typeof cur;
    } else if (t === "optional" || t === "nullable") {
      optional = true;
      cur = def.innerType as typeof cur;
    } else if (t === "enum") {
      return `${key}${optional ? "?" : ""}:${Object.keys(def.entries ?? {}).join("|")}${suffix}`;
    } else if (t === "number") {
      const cks = (def.checks ?? []).map((c) => c._zod?.def).filter(Boolean) as { check?: string; value?: number }[];
      const min = cks.find((c) => c.check === "greater_than")?.value;
      const max = cks.find((c) => c.check === "less_than")?.value;
      const range = min != null || max != null ? `num ${min ?? ""}..${max ?? ""}` : "num";
      return `${key}${optional ? "?" : ""}:${range}${suffix}`;
    } else if (t === "string") {
      return `${key}${optional ? "?" : ""}${suffix}`;
    } else if (t === "boolean") {
      return `${key}${optional ? "?" : ""}:bool${suffix}`;
    } else if (t === "array") {
      // trace 5: the seat wrote mailbox_xref imos and run_risk_gate candidates
      // in the wrong SHAPE — a bare name reads as scalar. Render the element.
      const el = (def as { element?: unknown }).element as { _zod?: { def?: { type?: string; shape?: Record<string, unknown> } } } | undefined;
      const elDef = el?._zod?.def;
      const elType = String(elDef?.type ?? "");
      if (elType === "object" && elDef?.shape) {
        return `${key}${optional ? "?" : ""}:[{${Object.keys(elDef.shape).join(",")}}]${suffix}`;
      }
      return `${key}${optional ? "?" : ""}:${elType === "number" ? "num" : elType || "any"}[]${suffix}`;
    } else if (t === "object") {
      const shp = (def as { shape?: Record<string, unknown> }).shape;
      return `${key}${optional ? "?" : ""}:{${shp ? Object.keys(shp).join(",") : "…"}}${suffix}`;
    } else break;
  }
  return `${key}${optional ? "?" : ""}${suffix}`;
}

export function catalogText(): string {
  return CAPABILITY_REGISTRY.map((c) => {
    const firstSentence = c.description.split(/(?<=[.!?])\s/)[0];
    const doctrine = firstSentence.length > 140 ? `${firstSentence.slice(0, 137)}…` : firstSentence;
    let argNames = "";
    try {
      const inputDef = (c.input as { _def?: { shape?: (() => Record<string, unknown>) | Record<string, unknown> } })._def;
      const shape = typeof inputDef?.shape === "function" ? inputDef.shape() : inputDef?.shape;
      if (shape) argNames = ` args: {${Object.entries(shape).map(([k, v]) => argSpec(k, v)).join(", ")}}`;
    } catch { /* arg names are a convenience, never a failure */ }
    return `- ${c.name} [${c.class}] ${doctrine}${argNames}`;
  }).join("\n");
}
