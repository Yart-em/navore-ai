import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { runCargoFunnel, indicatedUsdPerMt, type CargoStem, type VesselSpec } from "@/lib/engine/matching/cargo-funnel";
import { matchPortCode } from "@/lib/engine/matching/candidates";
import { MatchInputError } from "@/lib/engine/matching/funnel";
import { cargoKey } from "@/lib/market/identity";
import { resolveCell, laneKey, type CellMaps } from "@/lib/market-cells";

export const runtime = "nodejs";
export const maxDuration = 60;

const Vessel = z.object({
  imo: z.number().optional(),
  name: z.string().optional(),
  dwt: z.number().optional(),
  vessel_class: z.string().optional(),
  built_year: z.number().optional(),
  draft_m: z.number().optional(),
  geared: z.boolean().optional(),
  open_port: z.string().optional(),
  open_ports: z.array(z.string()).optional(),
  open_date: z.string().optional(),
});

const Stem = z.object({
  commodity: z.string().nullable().optional(),
  qty_mt: z.number().positive(),
  load_port: z.string().min(2),
  disch_port: z.string().min(2),
  laycan_from: z.string(),
  laycan_to: z.string(),
  stowage_factor: z.number().positive().optional(),
  needs_geared: z.boolean().optional(),
  max_age_y: z.number().optional(),
  indicated_rate: z.object({ value: z.number(), unit: z.string().nullable(), currency: z.string().nullable() }).nullable().optional(),
  account_class: z.string().nullable().optional(),
});

const Body = z.object({
  tenant_id: z.string().uuid(),
  vessel: Vessel,
  stems: z.array(Stem).optional(), // explicit list overrides the pool
});

/**
 * POST /api/matching/cargoes — the inverse funnel (Market-Execution-SOW X3):
 * owner → best cargo at the best price. One vessel × the MARKET-WIDE stem
 * pool (own open_cargo_current ∪ released market_cargoes, deduped by stem
 * identity), TCE-ranked through the real voyage engine. Rates: the stem's
 * indicated rate when heard, else the lane's pooled cell level (12h plane),
 * else "none" — never fabricated. Secret-gated.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid input", issues: parsed.error.issues.slice(0, 8) }, { status: 400 });
  }
  const { tenant_id, vessel: vIn, stems: explicitStems } = parsed.data;
  const db = supabaseAdmin();

  try {
    // ---- vessel: registry fill + open position (own facet → market → AIS) ----
    const v: VesselSpec = {
      imo: vIn.imo,
      name: vIn.name ?? (vIn.imo ? `imo ${vIn.imo}` : "unknown"),
      dwt: vIn.dwt ?? null,
      vessel_class: vIn.vessel_class ?? null,
      built_year: vIn.built_year,
      draft_m: vIn.draft_m,
      geared: vIn.geared,
      open_port: vIn.open_port,
      open_ports: vIn.open_ports,
      open_date: vIn.open_date,
    };
    if (vIn.imo != null) {
      const { data: reg, error: regErr } = await db
        .from("vessels")
        .select("imo, name, dwt, vessel_class, built_year, geared")
        .eq("imo", vIn.imo)
        .maybeSingle();
      if (regErr) return NextResponse.json({ error: `vessel registry read failed: ${regErr.message}` }, { status: 500 });
      if (reg) {
        v.name = vIn.name ?? reg.name ?? v.name;
        v.dwt = vIn.dwt ?? reg.dwt ?? null;
        v.vessel_class = vIn.vessel_class ?? reg.vessel_class ?? null;
        v.built_year = vIn.built_year ?? reg.built_year ?? undefined;
        v.geared = vIn.geared ?? reg.geared ?? undefined;
      }
      if (!v.open_port && !(v.open_ports?.length)) {
        const { data: ownPos } = await db
          .from("open_tonnage_current")
          .select("last_seen_at")
          .eq("tenant_id", tenant_id)
          .eq("imo", vIn.imo)
          .maybeSingle();
        if (ownPos) {
          const { data: ev } = await db
            .from("evidence")
            .select("payload, observed_at")
            .eq("tenant_id", tenant_id)
            .eq("fact_type", "open_tonnage")
            .eq("quarantined", false) // a quarantined outlier is not a position
            .eq("imo", vIn.imo)
            .order("observed_at", { ascending: false })
            .limit(1);
          const p = (ev?.[0]?.payload ?? {}) as { load_port?: string; laycan_from?: string };
          if (p.load_port) {
            v.open_port = p.load_port.toUpperCase();
            v.open_date = p.laycan_from?.slice(0, 10) ?? ev![0].observed_at.slice(0, 10);
            v.open_date_source = p.laycan_from ? "sourced" : "assumed";
          }
        }
        if (!v.open_port) {
          // multiple released rows per imo are normal (identity is per position,
          // not per vessel): freshest wins; the error is surfaced, not swallowed.
          const { data: mkt, error: mktPosErr } = await db
            .from("market_tonnage")
            .select("open_port, open_date")
            .eq("imo", vIn.imo)
            .eq("is_released", true)
            .order("open_date", { ascending: false })
            .limit(1)
            .maybeSingle();
          if (mktPosErr) return NextResponse.json({ error: `market position lookup: ${mktPosErr.message}` }, { status: 500 });
          if (mkt?.open_port) {
            v.open_port = mkt.open_port;
            v.open_date = mkt.open_date ?? undefined;
            v.open_date_source = "sourced";
          }
        }
        if (!v.open_port) {
          const { data: call } = await db
            .from("port_calls")
            .select("port, last_seen_at")
            .eq("imo", vIn.imo)
            .is("departed_at", null)
            .order("last_seen_at", { ascending: false })
            .limit(1)
            .maybeSingle();
          if (call) {
            v.open_port = call.port;
            v.open_date = call.last_seen_at.slice(0, 10);
            v.open_date_source = "assumed"; // AIS-inferred, flagged
          }
        }
      }
    }

    // ---- stems: explicit, or the market-wide pool (X3.1) ----
    const stems: CargoStem[] = [];
    const skipped_unkeyed: string[] = [];
    const skipped_rates: { stem: string; reason: string }[] = [];
    if (explicitStems) {
      for (const s of explicitStems) {
        stems.push({ ...s, commodity: s.commodity ?? null, confidence: 1.0, pool_source: "explicit" });
      }
    } else {
      const seenKeys = new Set<string>();
      const { data: facets, error: fErr } = await db
        .from("open_cargo_current")
        .select("subject_key, current_score, last_seen_at")
        .eq("tenant_id", tenant_id)
        .order("current_score", { ascending: false })
        .limit(200);
      if (fErr) throw new Error(`open_cargo_current fetch: ${fErr.message} — is 0034 applied?`);

      const keys = (facets ?? []).map((f) => f.subject_key as string);
      // latest cargo_order evidence per subject_key carries the stem details
      const { data: ev } = keys.length
        ? await db
            .from("evidence")
            .select("payload, observed_at")
            .eq("tenant_id", tenant_id)
            .eq("fact_type", "cargo_order")
            .eq("quarantined", false)
            .order("observed_at", { ascending: false })
            .limit(500)
        : { data: [] };
      const scoreByKey = new Map((facets ?? []).map((f) => [f.subject_key as string, f.current_score as number]));
      const seenPayloadKeys = new Set<string>();
      for (const row of ev ?? []) {
        const p = (row.payload ?? {}) as Record<string, unknown>;
        const key = cargoKey({
          commodity: (p.subject as string) ?? null,
          qty_mt: typeof p.value === "number" ? p.value : null,
          load: (p.load_port as string) ?? null,
          disch: (p.disch_port as string) ?? null,
          laycan_from: (p.laycan_from as string) ?? null,
        });
        if (!key || !scoreByKey.has(key) || seenPayloadKeys.has(key)) continue;
        seenPayloadKeys.add(key);
        seenKeys.add(key);
        // X2.6 for cargoes: extraction payloads carry FREE TEXT ports ("Santos")
        // — resolve to codes for routing, exactly like the vessel pool does
        // (raw text rides stem_key/identity, codes drive the router).
        const loadCode = matchPortCode(String(p.load_port ?? "")) ?? String(p.load_port).toUpperCase();
        const dischCode = matchPortCode(String(p.disch_port ?? "")) ?? String(p.disch_port).toUpperCase();
        // Rate units are honored, never assumed (bug-bounty HIGH): a lumpsum
        // idea is not $/mt, a day-rate is not $/mt, EUR is not USD.
        const qty = typeof p.value === "number" ? p.value : 0;
        const unit = p.indicated_rate_unit as string | null;
        const ccy = (p.currency as string) ?? "USD";
        let indicated: CargoStem["indicated_rate"] = null;
        if (typeof p.indicated_rate === "number") {
          if (unit === "usd_per_mt" && ccy === "USD") {
            indicated = { value: p.indicated_rate, unit, currency: ccy };
          } else if (unit === "lumpsum" && ccy === "USD" && qty > 0) {
            indicated = { value: Math.round((p.indicated_rate / qty) * 100) / 100, unit: "usd_per_mt", currency: ccy, note: "converted from lumpsum" };
          } else {
            skipped_rates.push({ stem: key, reason: `indicated rate unit "${unit ?? "none"}"${ccy !== "USD" ? ` in ${ccy}` : ""} — shown unpriced, never mis-scaled (§2.6a)` });
          }
        }
        stems.push({
          stem_key: key,
          commodity: (p.subject as string) ?? null,
          qty_mt: qty,
          load_port: loadCode,
          disch_port: dischCode,
          laycan_from: String(p.laycan_from ?? "").slice(0, 10),
          laycan_to: String(p.laycan_to ?? p.laycan_from ?? "").slice(0, 10),
          // X3.2: the indicated rate the extraction now captures (extract-v0.4)
          indicated_rate: indicated,
          confidence: scoreByKey.get(key) ?? 0.5,
          pool_source: "own",
        });
      }
      for (const k of keys) if (!seenKeys.has(k)) skipped_unkeyed.push(k);

      const { data: market, error: mErr } = await db
        .from("market_cargoes")
        .select("identity_key, commodity, qty_mt, load_port, disch_port, laycan_from, laycan_to, account_class, corroboration_n")
        .eq("is_released", true)
        .limit(500);
      if (mErr) throw new Error(`market_cargoes fetch: ${mErr.message}`);
      for (const m of market ?? []) {
        if (seenKeys.has(m.identity_key as string)) continue;
        seenKeys.add(m.identity_key as string);
        stems.push({
          stem_key: m.identity_key as string,
          commodity: m.commodity as string | null,
          qty_mt: Number(m.qty_mt),
          load_port: matchPortCode(String(m.load_port ?? "")) ?? String(m.load_port).toUpperCase(),
          disch_port: matchPortCode(String(m.disch_port ?? "")) ?? String(m.disch_port).toUpperCase(),
          laycan_from: String(m.laycan_from).slice(0, 10),
          laycan_to: String(m.laycan_to ?? m.laycan_from).slice(0, 10),
          account_class: m.account_class as string | null,
          confidence: 0.5, // market plane: corroboration, not a ledger confidence (assumed)
          pool_source: "market",
        });
      }
    }

    // Pool stems with unusable dates/quantities are DROPPED LOUDLY, never
    // thrown (one bad pool row must not take the whole endpoint down);
    // explicit stems keep the strict door (MatchInputError → 400).
    const pool_dropped: { stem: CargoStem; stage: string; reason: string }[] = [];
    let funnelStems = stems;
    if (!explicitStems) {
      funnelStems = [];
      for (const s of stems) {
        if (!(s.qty_mt > 0)) {
          pool_dropped.push({ stem: s, stage: "spec", reason: "no quantity heard — intake unprovable" });
        } else if (!isFinite(Date.parse(s.laycan_to))) {
          pool_dropped.push({ stem: s, stage: "spec", reason: `laycan_to "${s.laycan_to}" unparseable — feasibility unprovable` });
        } else if (s.laycan_from && !isFinite(Date.parse(s.laycan_from))) {
          pool_dropped.push({ stem: s, stage: "spec", reason: `laycan_from "${s.laycan_from}" unparseable` });
        } else if (s.laycan_from && Date.parse(s.laycan_from) >= Date.parse(s.laycan_to) + 86_400_000) {
          // extraction swapped the window — unsatisfiable by construction;
          // the funnel throws on this class, the pool drops it loudly instead
          pool_dropped.push({ stem: s, stage: "spec", reason: `inverted laycan window (${s.laycan_from} → ${s.laycan_to})` });
        } else {
          funnelStems.push(s);
        }
      }
    }

    // ---- per-stem cell levels (X3.2) + nego-lead (X3.3) ----
    // every enrichment read is error-checked — a swallowed failure silently
    // demotes every rate-less stem to "none" (the class batch C killed in the
    // vessel route; the mirror gets the same contract)
    const { data: classCells, error: classCellsErr } = await db.from("market_cells").select("id, vessel_class").is("route_id", null);
    const { data: lanes, error: lanesErr } = await db.from("market_cell_lanes").select("market_cell_id, vessel_class, load_region, disch_region");
    if (classCellsErr || lanesErr) return NextResponse.json({ error: `cell maps read failed: ${(classCellsErr ?? lanesErr)!.message}` }, { status: 500 });
    const cellMaps: CellMaps = {
      byLane: new Map((lanes ?? []).map((l) => [laneKey(l.vessel_class, l.load_region, l.disch_region), l.market_cell_id])),
      byClass: new Map((classCells ?? []).map((c) => [c.vessel_class, c.id])),
    };
    const levelByCell = new Map<number, { level: number; computed_at: string }>();
    const negoLeadByRoute = new Map<string, { value: number; unit: string | null; at: string }>();
    const lastDoneByRoute = new Map<string, { value: number; unit: string | null; at: string }>();

    for (const s of stems) {
      // the funnel's own gate: "no usable price" covers non-positive values
      // AND foreign units — an explicit stem with a day-rate idea must still
      // get its lane cell, not surface as unpriced (round-2 LOW)
      if (indicatedUsdPerMt(s) == null) {
        const cls = v.vessel_class ?? null;
        const cell = cls ? resolveCell(cellMaps, cls, s.load_port, s.disch_port) : null;
        if (cell) {
          if (!levelByCell.has(cell.cellId)) {
            const { data: snap, error: snapErr } = await db
              .from("market_index_snapshots")
              .select("level, computed_at")
              .eq("market_cell_id", cell.cellId)
              .eq("is_published", true)
              .order("computed_at", { ascending: false })
              .limit(1)
              .maybeSingle();
            if (snapErr) return NextResponse.json({ error: `snapshot read cell ${cell.cellId}: ${snapErr.message}` }, { status: 500 });
            if (snap?.level != null) levelByCell.set(cell.cellId, { level: snap.level as number, computed_at: snap.computed_at as string });
          }
          const lv = levelByCell.get(cell.cellId);
          if (lv) s.cell_rate = { value: lv.level, note: `${cell.grain} cell level, ${lv.computed_at.slice(0, 10)}` };
        }
      }
      // X3.3: "last counter on this route printed $X" — the 3h plane's lead.
      const routeKey = `${s.load_port}→${s.disch_port}|${(v.vessel_class ?? "").toLowerCase()}`;
      if (!negoLeadByRoute.has(routeKey)) {
        const { data: nego, error: negoErr } = await db
          .from("market_negos")
          .select("levels, last_event_at")
          .eq("load_port", s.load_port)
          .eq("disch_port", s.disch_port)
          .eq("size_class", (v.vessel_class ?? "").toLowerCase())
          .eq("is_released", true)
          .order("last_event_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (negoErr) return NextResponse.json({ error: `negos read failed: ${negoErr.message}` }, { status: 500 });
        const levels = (nego?.levels ?? []) as { value?: number; unit?: string | null }[];
        const last = levels[levels.length - 1];
        if (nego && last?.value != null) {
          negoLeadByRoute.set(routeKey, { value: last.value, unit: last.unit ?? null, at: String(nego.last_event_at).slice(0, 13) + ":00" });
        }
      }
      // X3.3: "last done" on the route — the latest RELEASED fixture (12h plane).
      if (!lastDoneByRoute.has(routeKey)) {
        const { data: done, error: doneErr } = await db
          .from("market_fixtures")
          .select("rate_value, rate_unit, released_at")
          .eq("load_port", s.load_port)
          .eq("disch_port", s.disch_port)
          .eq("is_released", true)
          .is("merged_into", null) // X1.3: tombstoned duplicates never anchor a "last done"
          .not("rate_value", "is", null)
          .order("released_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (doneErr) return NextResponse.json({ error: `fixtures read failed: ${doneErr.message}` }, { status: 500 });
        if (done?.rate_value != null) {
          lastDoneByRoute.set(routeKey, { value: done.rate_value as number, unit: done.rate_unit as string | null, at: String(done.released_at).slice(0, 10) });
        }
      }
    }

    const funnel = runCargoFunnel(v, funnelStems, { now: new Date() });
    for (const s of funnel.survivors) {
      const routeKey = `${s.load_port}→${s.disch_port}|${(v.vessel_class ?? "").toLowerCase()}`;
      const lead = negoLeadByRoute.get(routeKey);
      if (lead) s.decomposition.push(`nego lead: last counter on ${s.load_port}→${s.disch_port} printed $${lead.value}${lead.unit ? ` ${lead.unit}` : ""} at ${lead.at}Z (3h plane)`);
      const done = lastDoneByRoute.get(routeKey);
      if (done) s.decomposition.push(`last done: $${done.value}${done.unit ? ` ${done.unit}` : ""} on the route, released ${done.at} (12h plane)`);
    }

    // ---- persist: run + candidates kind='cargo' (X3.4, the mirrored ledger) ----
    const { data: run, error: runErr } = await db
      .from("matching_runs")
      .insert({
        tenant_id,
        requirement: { vessel: vIn, stems_in: stems.length, explicit: !!explicitStems },
        stages: {
          ...funnel.stages,
          dropped: funnel.dropped.map((d) => ({ stem: `${d.stem.commodity ?? "stem"} ${d.stem.qty_mt}mt`, stage: d.stage, reason: d.reason })),
          skipped_unkeyed,
        },
        graph_version: "navore-routing/v1",
      })
      .select("id")
      .single();
    if (runErr) throw new Error(`run insert: ${runErr.message}`);

    if (funnel.survivors.length) {
      const { error: candErr } = await db.from("matching_candidates").insert(
        funnel.survivors.map((s) => ({
          run_id: run.id,
          tenant_id,
          kind: "cargo",
          imo: v.imo ?? null,
          name: `${s.commodity ?? "stem"} ${s.qty_mt}mt ${s.load_port}→${s.disch_port}`,
          // null, not 0: an unpriced stem is UNKNOWN, not zero-value — storing
          // 0 sorted it above a genuinely loss-making stem (the persisted
          // order contradicted the API order, round-1 MEDIUM)
          score: s.tce_usd_day ?? null,
          eta_date: s.eta_date ?? null,
          ballast_nm: s.ballast_nm != null ? Math.round(s.ballast_nm) : null,
          flags: s.flags,
          enrichment: {
            stem_key: s.stem_key ?? null,
            tce_usd_day: s.tce_usd_day ?? null,
            be_freight_usd_mt: s.be_freight_usd_mt ?? null,
            rate_basis: s.rate_basis,
            account_class: s.account_class ?? null,
            pool_source: s.pool_source,
            decomposition: s.decomposition,
          },
        })),
      );
      if (candErr) throw new Error(`candidates insert: ${candErr.message}`);
    }

    await appendAuditLog(db, "matching:cargoes", {
      tenant_id, run_id: run.id, vessel: v.name,
      stems_in: stems.length, survivors: funnel.survivors.length, dropped: funnel.dropped.length,
    });

    return NextResponse.json({
      run_id: run.id,
      vessel: v,
      stages: funnel.stages,
      skipped_unkeyed,
      skipped_rates,
      dropped: [
        ...pool_dropped,
        ...funnel.dropped.map((d) => ({ stem: d.stem, stage: d.stage, reason: d.reason })),
      ],
      survivors: funnel.survivors,
    });
  } catch (e) {
    if (e instanceof MatchInputError) {
      return NextResponse.json({ error: e.message, type: e.name }, { status: 400 });
    }
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
