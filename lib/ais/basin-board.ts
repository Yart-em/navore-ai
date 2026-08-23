/**
 * X50.1 — STANDING BASIN BOARDS: the market plane, finally materialized.
 *
 * The defect the SOW names: every artifact keyed on the ORDER, so the same
 * Black Sea was re-swept, re-enriched and re-sliced per cargo — 19,337
 * hulls in-radius read per circle — even when the basin was surfaced hours
 * ago. What is market-wide and order-independent belongs to the BASIN (the
 * X49.2 graph's nodes), kept continuously warm by the workers that already
 * run: fleet membership (basin_fleets, 0104 — accrues from the position
 * write paths), positions (the ais sweep's 3×/hour cadence), statics
 * (permanent by doctrine), type tags, dest resolutions (the permanent
 * X46.3 cache), contacts. This module is the READ PATH over exactly those
 * existing layers — no new cron, no new table: every layer's freshness is
 * read from the column the warming worker already stamps
 * (basin_fleets.last_seen, vessel_positions.observed_at, dest_resolutions.
 * created_at, vessel_contacts.last_seen_at).
 *
 * THE BOARD NEVER FABRICATES WARMTH. A basin is WARM only when the book
 * has members AND the positions layer's newest member fix is inside the
 * X50.3 position SLA (POSITION_SLA_MS — the one named constant, imported,
 * never re-stated). Anything else is COLD with the reason named: no
 * watched circle, no members, no fix in the read window, or the newest
 * fix older than the SLA. A cold board still carries every layer it could
 * read — the caller decides; the board never pretends.
 *
 * THE BOARD IS THE INPUT, NEVER THE VERDICT. The lane joins the board's
 * rows into the fleet assembly and the order's own gates (type, band,
 * draft-economics, sea-ETA vs cancelling, the behavioral verdicts) judge
 * them exactly like swept rows. Membership admits a hull to the BOOK;
 * the order's capture-union test (inCaptureSet) admits her to the RUN.
 *
 * The basin↔watched-circle bridge is geography, named: basin_fleets is
 * keyed on the sweep_geometry circle's key (X44.7), the board is keyed on
 * the X49.2 basin vocabulary (ISOCHRONE_BASINS). A watched circle whose
 * center sits inside the basin's extent feeds the basin's book. That is
 * generous on overlap (an Aegean roads circle is inside the Black Sea's
 * 600 nm extent) and sound anyway: the order's capture test, not the
 * book, decides what joins a run.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { greatCircleNm } from "@/lib/engine/routing/geodesy";
import { ISOCHRONE_BASINS, inCaptureSet, type CaptureCircle, type IsoBasin } from "@/lib/ais/isochrone";
import { POSITION_SLA_MS } from "@/lib/ais/sweep";
import { normalizeDestText } from "@/lib/pipeline/dest-resolve";

/** The board's position read window — the lane's CIRCLE_READ_WINDOW_H
 *  (336 h / 14 d, lane-run.ts) parity: discovery is not judgment, a hull
 *  that stopped broadcasting at anchor stays VISIBLE with her fix's age
 *  riding the row. Re-stated here because lane-run imports this module —
 *  the import direction may never flip. */
export const BOARD_POSITION_WINDOW_MS = 336 * 3600_000;

/** The served-member cap. The book is read in full for the counters, but
 *  the per-hull layers (positions, statics, dest, contacts) serve the
 *  most-recently-seen N — a bound the 300 s lane invocation can carry.
 *  Hitting the cap is named on the notes, never a quiet truncation. */
export const BOARD_MEMBER_CAP = 2_000;

/** PostgREST page size — the server caps EVERY response at 1,000 rows
 *  (the lane's sixth-row-cap lesson); every read here pages until a short
 *  page. */
const PAGE = 1_000;

export interface BasinBoardPosition {
  lat: number;
  lon: number;
  draught_m: number | null;
  destination_text: string | null;
  observed_at: string;
}

export interface BasinBoardStatics {
  name: string | null;
  dwt: number | null;
  built_year: number | null;
  summer_draft_m: number | null;
  vessel_class: string | null;
  type_text: string | null;
  type_specific: string | null;
}

export interface BasinBoardMember {
  imo: number;
  /** the book's own columns, unioned across the basin's watched circles:
   *  first_seen = earliest, last_seen = latest, sightings summed,
   *  statics_state = the best-known (sized > vendor_miss > unknown) */
  first_seen: string;
  last_seen: string;
  sightings: number;
  statics_state: "unknown" | "sized" | "vendor_miss";
  position: BasinBoardPosition | null;
  statics: BasinBoardStatics | null;
  /** the X46.3 cached verdict for her current destination text, when the
   *  permanent cache holds one — read-only, never bought here */
  dest: { code: string | null; purpose: string } | null;
  /** vessel_contacts rows for this hull (tenant-scoped when the caller
   *  passed tenantId, platform-wide otherwise) */
  contacts: number;
}

export interface BasinBoardLayer {
  /** rows this layer contributes (membership rows, positioned members,
   *  registry rows, cached verdicts, hulls with contacts) */
  rows: number;
  freshest_at: string | null;
  age_ms: number | null;
  note: string;
}

export interface BasinBoard {
  basin_key: string;
  label: string;
  computed_at: string;
  /** WARM = the book has members AND the newest member fix is inside the
   *  position SLA. The ONLY warmth authority — never inferred, never
   *  fabricated. */
  warm: boolean;
  /** why cold, precisely — null when warm */
  cold_reason: string | null;
  /** the sweep_geometry keys whose centers sit inside the basin extent —
   *  the membership keys this board read */
  watched_circles: string[];
  layers: {
    membership: BasinBoardLayer;
    positions: BasinBoardLayer & { positioned: number; fresh_within_sla: number };
    statics: BasinBoardLayer & { sized: number; coverage_pct: number };
    dest: BasinBoardLayer & { texts: number; resolved: number };
    contacts: BasinBoardLayer & { with_contacts: number };
  };
  /** the counters the lane needs — members is the FULL book count; the
   *  per-hull counters are exact over the SERVED set (the cap is named) */
  counters: {
    members: number;
    positioned: number;
    sized: number;
    with_contacts: number;
    dest_resolved: number;
  };
  members: BasinBoardMember[];
  notes: string[];
}

const emptyLayer = (note: string): BasinBoardLayer => ({ rows: 0, freshest_at: null, age_ms: null, note });

function coldBoard(basinKey: string, label: string, now: Date, reason: string, notes: string[]): BasinBoard {
  return {
    basin_key: basinKey, label, computed_at: now.toISOString(),
    warm: false, cold_reason: reason, watched_circles: [],
    layers: {
      membership: emptyLayer(reason),
      positions: { ...emptyLayer(reason), positioned: 0, fresh_within_sla: 0 },
      statics: { ...emptyLayer(reason), sized: 0, coverage_pct: 0 },
      dest: { ...emptyLayer(reason), texts: 0, resolved: 0 },
      contacts: { ...emptyLayer(reason), with_contacts: 0 },
    },
    counters: { members: 0, positioned: 0, sized: 0, with_contacts: 0, dest_resolved: 0 },
    members: [], notes: [...notes, reason],
  };
}

const STATICS_RANK: Record<BasinBoardMember["statics_state"], number> = { unknown: 0, vendor_miss: 1, sized: 2 };

/**
 * Assemble one basin's warm surface from the layers that already exist.
 * Reads only — the ais/enrich workers are the freshness keepers; this
 * module never writes, never buys, never fabricates.
 */
export async function readBasinBoard(
  db: SupabaseClient,
  basinKey: string,
  opts: {
    now?: Date;
    /** contacts are tenant-scoped rows (vessel_contacts, 0070) — pass the
     *  lane's tenant for the desk's own counter; omit for the platform-wide one */
    tenantId?: string;
    positionWindowMs?: number;
    positionSlaMs?: number;
    memberCap?: number;
  } = {},
): Promise<BasinBoard> {
  const now = opts.now ?? new Date();
  const windowMs = opts.positionWindowMs ?? BOARD_POSITION_WINDOW_MS;
  const slaMs = opts.positionSlaMs ?? POSITION_SLA_MS;
  const memberCap = opts.memberCap ?? BOARD_MEMBER_CAP;
  const notes: string[] = [];

  const basin: IsoBasin | undefined = ISOCHRONE_BASINS.find((b) => b.key === basinKey);
  if (!basin) {
    return coldBoard(basinKey, basinKey, now,
      `"${basinKey}" is not in the X49.2 basin vocabulary (ISOCHRONE_BASINS) — no board stands on an unnamed sea`, notes);
  }

  // ── the watched circles that feed this basin's book (geography, named)
  const { data: geom, error: gErr } = await db
    .from("sweep_geometry")
    .select("key, lat, lon, radius_nm")
    .eq("enabled", true)
    .limit(500);
  if (gErr) {
    return coldBoard(basinKey, basin.label, now,
      `sweep_geometry read failed: ${gErr.message} — warmth is never fabricated off a blind read`, notes);
  }
  const watched = ((geom ?? []) as { key: string; lat: number; lon: number; radius_nm: number }[])
    .filter((c) => greatCircleNm([basin.lat, basin.lon], [c.lat, c.lon]) <= basin.extentNm);
  const watchedKeys = watched.map((c) => c.key);
  if (!watchedKeys.length) {
    return coldBoard(basinKey, basin.label, now,
      `no enabled sweep_geometry circle inside the ${basin.label} extent — the standing sweep never eyes this water; a first order here builds the basin once, then it warms`, notes);
  }

  // ── membership (the X44.7 book), paged past the server row cap
  const memberRows: { imo: number; first_seen: string; last_seen: string; sightings: number; statics_state: string }[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await db
      .from("basin_fleets")
      .select("imo, first_seen, last_seen, sightings, statics_state")
      .in("basin_key", watchedKeys)
      .range(from, from + PAGE - 1);
    if (error) {
      return coldBoard(basinKey, basin.label, now,
        `basin_fleets read failed: ${error.message} — the book unreadable is a COLD board, named, never a warm guess`, notes);
    }
    memberRows.push(...((data ?? []) as typeof memberRows));
    if ((data ?? []).length < PAGE) break;
  }
  // union by hull across the basin's watched circles
  const byImo = new Map<number, BasinBoardMember>();
  for (const r of memberRows) {
    const imo = Number(r.imo);
    const prev = byImo.get(imo);
    if (!prev) {
      byImo.set(imo, {
        imo, first_seen: r.first_seen, last_seen: r.last_seen,
        sightings: Number(r.sightings) || 0,
        statics_state: (r.statics_state as BasinBoardMember["statics_state"]) ?? "unknown",
        position: null, statics: null, dest: null, contacts: 0,
      });
    } else {
      if (r.first_seen < prev.first_seen) prev.first_seen = r.first_seen;
      if (r.last_seen > prev.last_seen) prev.last_seen = r.last_seen;
      prev.sightings += Number(r.sightings) || 0;
      if (STATICS_RANK[(r.statics_state as BasinBoardMember["statics_state"]) ?? "unknown"] > STATICS_RANK[prev.statics_state]) {
        prev.statics_state = r.statics_state as BasinBoardMember["statics_state"];
      }
    }
  }
  const membersTotal = byImo.size;
  if (membersTotal === 0) {
    return coldBoard(basinKey, basin.label, now,
      `the book holds NO members for ${basin.label} (${watchedKeys.length} watched circle(s): ${watchedKeys.join(", ")}) — the basin was never swept into the book; the first build is the commission's, then every later cargo rides the warm board`, notes);
  }
  // the served set: most-recently-seen first, capped — the cap is named
  const all = [...byImo.values()].sort((a, b) => (a.last_seen < b.last_seen ? 1 : -1));
  const served = all.slice(0, memberCap);
  if (all.length > served.length) {
    notes.push(`membership ${membersTotal} exceeds the board's ${memberCap} member cap — serving the most-recently-seen ${served.length} (the tail stays readable via basin_fleet_read; named, never a quiet truncation)`);
  }
  const membershipFreshest = all.map((m) => m.last_seen).sort().reverse()[0] ?? null;

  // ── positions: the latest fix per served hull inside the read window —
  //    chunked (the .in() list) AND paged (the 1,000-row server cap)
  const since = new Date(now.getTime() - windowMs).toISOString();
  let positionsError: string | null = null;
  const servedImos = served.map((m) => m.imo);
  for (let i = 0; i < servedImos.length && positionsError == null; i += 200) {
    const chunk = servedImos.slice(i, i + 200);
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await db
        .from("vessel_positions")
        .select("imo, lat, lon, draught_m, destination_text, observed_at")
        .in("imo", chunk)
        .gte("observed_at", since)
        .order("observed_at", { ascending: false })
        .range(from, from + PAGE - 1);
      if (error) { positionsError = error.message; break; }
      for (const p of (data ?? []) as Record<string, unknown>[]) {
        const imo = p.imo as number | null;
        if (imo == null || p.lat == null || p.lon == null) continue;
        // the store's cutoff is ROW-REDUCTION only — the exact window
        // predicate re-runs here (the circle-read doctrine; a lenient or
        // truncated store can never widen the window)
        const observedMs = Date.parse(String(p.observed_at));
        if (!Number.isFinite(observedMs) || observedMs < now.getTime() - windowMs) continue;
        const m = byImo.get(imo);
        if (!m || m.position) continue; // newest first — the first row per hull wins
        m.position = {
          lat: p.lat as number, lon: p.lon as number,
          draught_m: (p.draught_m as number | null) ?? null,
          destination_text: (p.destination_text as string | null) ?? null,
          observed_at: String(p.observed_at),
        };
      }
      if ((data ?? []).length < PAGE) break;
    }
  }
  if (positionsError != null) {
    return coldBoard(basinKey, basin.label, now,
      `vessel_positions read failed: ${positionsError} — warmth is never fabricated off a blind read`, notes);
  }
  const positioned = served.filter((m) => m.position != null);
  const freshestFix = positioned.map((m) => m.position!.observed_at).sort().reverse()[0] ?? null;
  const fixAgeMs = freshestFix != null ? now.getTime() - Date.parse(freshestFix) : null;
  const freshWithinSla = positioned.filter((m) => now.getTime() - Date.parse(m.position!.observed_at) <= slaMs).length;

  // ── statics / type tags (the registry — permanent by doctrine)
  let staticsError: string | null = null;
  for (let i = 0; i < servedImos.length; i += 200) {
    const { data, error } = await db
      .from("vessels")
      .select("imo, name, dwt, built_year, summer_draft_m, vessel_class, type_text, type_specific")
      .in("imo", servedImos.slice(i, i + 200));
    if (error) { staticsError = error.message; break; }
    for (const v of (data ?? []) as Record<string, unknown>[]) {
      const m = byImo.get(v.imo as number);
      if (!m) continue;
      m.statics = {
        name: (v.name as string | null) ?? null,
        dwt: (v.dwt as number | null) ?? null,
        built_year: (v.built_year as number | null) ?? null,
        summer_draft_m: (v.summer_draft_m as number | null) ?? null,
        vessel_class: (v.vessel_class as string | null) ?? null,
        type_text: (v.type_text as string | null) ?? null,
        type_specific: (v.type_specific as string | null) ?? null,
      };
    }
  }
  if (staticsError != null) notes.push(`vessels read failed: ${staticsError} — the statics layer reads as uncovered this pass (named; the board's other layers stand)`);
  const sized = served.filter((m) => m.statics?.dwt != null);

  // ── dest resolutions: the permanent X46.3 cache over the fleet's current
  //    destination texts — READ-ONLY (a miss queues nothing from here; the
  //    enrich phase owns the buys)
  const destTexts = [...new Set(positioned
    .map((m) => m.position!.destination_text?.trim())
    .filter((t): t is string => !!t)
    .map(normalizeDestText)
    .filter(Boolean))];
  let destNewest: string | null = null;
  let destReadFailed = false;
  for (let i = 0; i < destTexts.length; i += 200) {
    const { data, error } = await db
      .from("dest_resolutions")
      .select("normalized_text, code, purpose, created_at")
      .in("normalized_text", destTexts.slice(i, i + 200));
    if (error) { destReadFailed = true; notes.push(`dest_resolutions read failed: ${error.message} — the dest layer reads as uncovered this pass (named)`); break; }
    const byText = new Map((data ?? []).map((r) => [String((r as { normalized_text: string }).normalized_text), r as { code: string | null; purpose: string; created_at: string }]));
    for (const m of positioned) {
      const t = m.position!.destination_text?.trim();
      if (!t) continue;
      const r = byText.get(normalizeDestText(t));
      if (r && (m.dest == null)) m.dest = { code: r.code ?? null, purpose: r.purpose };
      if (r && (destNewest == null || r.created_at > destNewest)) destNewest = r.created_at;
    }
  }
  const destResolved = positioned.filter((m) => m.dest?.code != null).length;

  // ── contacts (vessel_contacts — tenant-scoped when the caller names one)
  let contactsFailed = false;
  let contactsFreshest: string | null = null;
  const contactImos = new Set<number>();
  for (let i = 0; i < servedImos.length && !contactsFailed; i += 200) {
    const chunk = servedImos.slice(i, i + 200);
    for (let from = 0; ; from += PAGE) {
      let q = db.from("vessel_contacts").select("imo, tenant_id, last_seen_at").in("imo", chunk);
      if (opts.tenantId) q = q.eq("tenant_id", opts.tenantId);
      const { data, error } = await q.range(from, from + PAGE - 1);
      if (error) { contactsFailed = true; notes.push(`vessel_contacts read failed: ${error.message} — the contacts counter reads as zero this pass (named)`); break; }
      for (const r of (data ?? []) as { imo: number | null; last_seen_at: string }[]) {
        if (r.imo == null) continue;
        contactImos.add(r.imo);
        if (contactsFreshest == null || r.last_seen_at > contactsFreshest) contactsFreshest = r.last_seen_at;
      }
      if ((data ?? []).length < PAGE) break;
    }
  }
  for (const m of served) m.contacts = contactImos.has(m.imo) ? 1 : 0; // presence, not row volume

  // ── THE WARMTH VERDICT — never fabricated, never inferred beyond the SLA
  let warm = false;
  let coldReason: string | null = null;
  if (positioned.length === 0) {
    coldReason = `no member fix inside the ${Math.round(windowMs / 3600_000)} h read window (${membersTotal} members in the book) — positions are the perishable layer; without them the board is COLD`;
  } else if (fixAgeMs == null || fixAgeMs > slaMs) {
    coldReason = `the newest member fix is ${((fixAgeMs ?? 0) / 3600_000).toFixed(1)} h old — outside the ${slaMs / 3600_000} h position SLA (X50.3); the ais sweep has not covered ${basin.label} recently — COLD, the commission path carries this basin`;
  } else {
    warm = true;
  }

  const layerAge = (freshest: string | null) => (freshest != null ? now.getTime() - Date.parse(freshest) : null);
  const board: BasinBoard = {
    basin_key: basin.key, label: basin.label, computed_at: now.toISOString(),
    warm, cold_reason: warm ? null : coldReason, watched_circles: watchedKeys,
    layers: {
      membership: {
        rows: membersTotal, freshest_at: membershipFreshest, age_ms: layerAge(membershipFreshest),
        note: `${membersTotal} member(s) in the book across ${watchedKeys.length} watched circle(s) (${watchedKeys.join(", ")}); newest sighting ${membershipFreshest ?? "never"}`,
      },
      positions: {
        rows: positioned.length, positioned: positioned.length, fresh_within_sla: freshWithinSla,
        freshest_at: freshestFix, age_ms: fixAgeMs,
        note: `${positioned.length}/${served.length} served member(s) positioned inside the ${Math.round(windowMs / 3600_000)} h window; newest fix ${freshestFix ?? "none"}${fixAgeMs != null ? ` (${(fixAgeMs / 3600_000).toFixed(1)} h old)` : ""}; ${freshWithinSla} inside the ${slaMs / 3600_000} h SLA`,
      },
      statics: {
        rows: sized.length, sized: sized.length,
        coverage_pct: served.length ? Math.round((sized.length / served.length) * 1000) / 10 : 0,
        freshest_at: null, age_ms: null, // the registry is permanent by doctrine — no perishable freshness to state
        note: staticsError != null
          ? `statics layer unreadable this pass: ${staticsError} (named)`
          : `${sized.length}/${served.length} served member(s) sized (registry dwt) — ${served.length ? Math.round((sized.length / served.length) * 1000) / 10 : 0}% coverage`,
      },
      dest: {
        rows: destResolved, texts: destTexts.length, resolved: destResolved,
        freshest_at: destNewest, age_ms: layerAge(destNewest),
        note: destReadFailed
          ? "dest layer unreadable this pass (named)"
          : `${destTexts.length} distinct destination text(s) on positioned members; ${destResolved} member(s) carry a cached verdict with a port identity (the permanent X46.3 cache, read-only)`,
      },
      contacts: {
        rows: contactImos.size, with_contacts: contactImos.size,
        freshest_at: contactsFreshest, age_ms: layerAge(contactsFreshest),
        note: contactsFailed
          ? "contacts layer unreadable this pass (named)"
          : `${contactImos.size} served member(s) have vessel_contacts rows${opts.tenantId ? " for this tenant" : " (platform-wide)"}`,
      },
    },
    counters: {
      members: membersTotal,
      positioned: positioned.length,
      sized: sized.length,
      with_contacts: contactImos.size,
      dest_resolved: destResolved,
    },
    members: served,
    notes,
  };
  notes.push(warm
    ? `${basin.label} board WARM — ${membersTotal} members, ${positioned.length} positioned (${freshWithinSla} inside the ${slaMs / 3600_000} h SLA), ${sized.length} sized, ${contactImos.size} with contacts; newest fix ${((fixAgeMs ?? 0) / 3600_000).toFixed(1)} h old`
    : `${basin.label} board COLD — ${coldReason}`);
  return board;
}

/**
 * The lane's merge seam, pure: the board's positioned members that pass the
 * order's capture-union test (inCaptureSet — the SAME membership authority
 * the box read answers to), in the circle_positions row shape so the lane's
 * existing latest-per-hull merge consumes them unchanged. The board serves
 * ROWS — band, draft, sea-ETA and the behavioral verdicts judge them
 * downstream; nothing is pre-filtered by the order's gates here, and nothing
 * is admitted outside the capture set.
 */
export function boardCaptureRows(
  board: BasinBoard,
  captureCircles: CaptureCircle[],
): { imo: number; lat: number; lon: number; draught_m: number | null; destination_text: string | null; observed_at: string }[] {
  const out: { imo: number; lat: number; lon: number; draught_m: number | null; destination_text: string | null; observed_at: string }[] = [];
  for (const m of board.members) {
    const p = m.position;
    if (p == null) continue;
    if (!inCaptureSet(captureCircles, p.lat, p.lon)) continue;
    out.push({ imo: m.imo, lat: p.lat, lon: p.lon, draught_m: p.draught_m, destination_text: p.destination_text, observed_at: p.observed_at });
  }
  return out;
}
