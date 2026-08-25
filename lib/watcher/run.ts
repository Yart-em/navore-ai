import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import {
  detectRiskEvents, detectPortContextChanges, detectCellMove,
  type WatchEvent, type RiskEventRow, type PortContextRow, type IndexSnapshotRow,
} from "./detect";
import {
  parseProfile, relevance, severity, throttle,
  SEND_THRESHOLD, type ProfileFootprint, type ThrottlePrefs, DEFAULT_PREFS,
} from "./score";
import { enrichEvent, enrichProfile, type EnrichMaps } from "./enrich";
import { firstOrderImpact } from "./impact";

/**
 * F10 watcher — ORCHESTRATOR. Deterministic, informational only.
 *
 * DETECTION and DELIVERY are decoupled (this is the fix for the review's
 * "quiet hours drops events forever"):
 *   - detectAndPersist() reads new source rows past each cursor, enriches
 *     events with port names + basins, and writes them into `watch_events`.
 *     The cursor advances on THIS write — detection progress no longer depends
 *     on whether any desk received anything.
 *   - deliver() scans NON-EXPIRED watch_events, scores each against every desk,
 *     and inserts a proactive_update when it's relevant and the throttle allows.
 *     A delivery the throttle DEFERS (quiet hours / cooldown / cap) is simply
 *     not inserted this run — the event row still exists, so the next run
 *     retries it. Deferred means later, not lost.
 *
 * Every write error lands in stats: a worker that reports success while writing
 * nothing is the worst failure mode in the pipeline.
 */

const SOURCE_BATCH = 500;
const DELIVER_SCAN = 2000; // live events considered per run

export interface WatchStats {
  events_detected: number;
  desks_scored: number;
  sent: number;
  suppressed: { below_threshold: number; muted: number; cooldown: number; daily_cap: number; quiet_hours: number; duplicate: number };
  warnings: string[];
  errors: string[];
}

interface CursorMap { [source: string]: number }

async function loadCursors(db: ReturnType<typeof supabaseAdmin>): Promise<CursorMap> {
  const { data } = await db.from("watch_cursors").select("source, cursor_id");
  const m: CursorMap = { route_risk_events: 0, port_context: 0, market_index_snapshots: 0 };
  for (const r of data ?? []) m[r.source] = Number(r.cursor_id) || 0;
  return m;
}

async function saveCursor(db: ReturnType<typeof supabaseAdmin>, source: string, cursorId: number, stats: WatchStats): Promise<void> {
  const { error } = await db.from("watch_cursors").upsert(
    { source, cursor_id: cursorId, updated_at: new Date().toISOString() },
    { onConflict: "source" }, // plain unique PK — inferable, not partial
  );
  if (error) stats.errors.push(`cursor ${source}: ${error.message}`);
}

/** Desk-local hour without pulling a tz library — Intl is built in. */
export function localHourFor(now: Date, tz: string): number {
  try {
    const h = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", hour12: false }).format(now);
    const n = Number(h);
    return Number.isFinite(n) ? n % 24 : now.getUTCHours();
  } catch {
    return now.getUTCHours(); // unknown tz string → honest fallback, not a crash
  }
}

/** Start-of-day in a desk's tz, as a UTC instant — so the daily cap counts the
 *  desk's local calendar day, not the UTC one. */
export function localDayStart(now: Date, tz: string): Date {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hour12: false,
    }).formatToParts(now);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "0";
    const localHour = Number(get("hour")) % 24;
    // subtract the elapsed local hours (+ current UTC minutes/seconds) to reach local midnight
    const ms = now.getTime() - (localHour * 3600 + now.getUTCMinutes() * 60 + now.getUTCSeconds()) * 1000 - now.getUTCMilliseconds();
    return new Date(ms);
  } catch {
    const d = new Date(now); d.setUTCHours(0, 0, 0, 0); return d;
  }
}

function titleFor(e: WatchEvent): string {
  switch (e.topic) {
    case "risk_event": return `Route risk: ${e.facts.event_type} (severity ${e.facts.severity})`;
    case "port_congestion": return `${e.facts.port}: congestion ${e.facts.from_days}→${e.facts.to_days} days`;
    case "port_da": return `${e.facts.port}: DA estimate ${Number(e.facts.from_usd).toLocaleString("en-US")}→${Number(e.facts.to_usd).toLocaleString("en-US")} USD`;
    case "port_restriction": return `${e.facts.port}: war-risk level ${e.facts.from_level}→${e.facts.to_level}`;
    case "cell_move": return `Market cell ${e.facts.market_cell_id}: index ${e.facts.direction} ${e.facts.z_score != null ? `(${e.facts.z_score}σ)` : "off a flat series"}`;
    case "eta_slip": return `ETA slip: ${e.facts.vessel} (${e.facts.direction} ${e.facts.slip_days} d vs plan)`;
    case "laycan_at_risk": return `Laycan at risk: ${e.facts.vessel} (margin ${e.facts.margin_days} d)`;
    case "awaiting_berth": return `Awaiting berth: ${e.facts.vessel} at ${e.facts.port} (${e.facts.idle_hours}h)`;
    case "deviation": return `Deviation: ${e.facts.vessel}`;
  }
}

function bodyFor(e: WatchEvent, corrLabel: string, impactLine: string | null): string {
  const lines: string[] = [];
  switch (e.topic) {
    case "risk_event":
      lines.push(`New ${e.facts.event_type} risk event effective ${e.facts.effective_at}${e.facts.expires_at ? ` until ${e.facts.expires_at}` : ""}.`);
      break;
    case "port_congestion":
      lines.push(`Congestion at ${e.facts.port} moved from ${e.facts.from_days} to ${e.facts.to_days} waiting days (${Number(e.facts.delta_days) > 0 ? "+" : ""}${e.facts.delta_days}).`);
      break;
    case "port_da":
      lines.push(`Port DA estimate at ${e.facts.port} moved from $${Number(e.facts.from_usd).toLocaleString("en-US")} to $${Number(e.facts.to_usd).toLocaleString("en-US")}.`);
      break;
    case "port_restriction":
      lines.push(`War-risk level at ${e.facts.port} changed ${e.facts.from_level} → ${e.facts.to_level}.`);
      break;
    case "cell_move":
      lines.push(`Published index level ${e.facts.level} vs trailing mean ${e.facts.trailing_mean}${e.facts.z_score != null ? ` — a ${e.facts.z_score}σ move` : ""}.`);
      break;
    case "eta_slip":
      lines.push(`Forecast ETA ${e.facts.forecast_eta} vs plan ${e.facts.planned_eta} (${e.facts.direction} ${e.facts.slip_days} days).`);
      break;
    case "laycan_at_risk":
      lines.push(`Forecast ETA ${e.facts.forecast_eta} vs cancelling ${e.facts.cancelling} — margin ${e.facts.margin_days} days.`);
      break;
    case "awaiting_berth":
      lines.push(
        `Idle at anchorage ${e.facts.idle_hours}h (AIS-inferred, not a berth confirmation).` +
          (e.facts.projected_demurrage_hours != null
            ? ` At current berthing pace ≈ ${e.facts.projected_demurrage_hours}h on demurrage${e.facts.projected_demurrage_usd != null ? ` ≈ $${Number(e.facts.projected_demurrage_usd).toLocaleString("en-US")}` : ""} — a projection, not a claim.`
            : ""),
      );
      break;
    case "deviation":
      lines.push(`${e.facts.detail} (${e.facts.basis}).`);
      break;
  }
  if (impactLine) lines.push(impactLine);
  lines.push(`Corroboration: ${corrLabel}. Informational only — any action goes through the normal approval flow.`);
  return lines.join(" ");
}

// ---------------------------------------------------------------------------
// enrichment maps — one fetch per run, so the scorer sees names + basins
// ---------------------------------------------------------------------------
async function buildEnrichMaps(db: ReturnType<typeof supabaseAdmin>, events: WatchEvent[], stats: WatchStats): Promise<EnrichMaps> {
  const codes = new Set<string>();
  const routeIds = new Set<number>();
  const cellIds = new Set<number>();
  for (const e of events) {
    e.ports.forEach((c) => codes.add(c));
    e.routeIds.forEach((r) => routeIds.add(r));
    e.cellIds.forEach((c) => cellIds.add(c));
  }
  const ports = new Map<string, { name: string; region: string | null }>();
  const routes = new Map<number, { loadRegion: string | null; dischRegion: string | null }>();
  const cellRoute = new Map<number, number>();

  if (codes.size > 0) {
    const { data, error } = await db.from("ports").select("unlocode, name, region_id, regions(name)").in("unlocode", [...codes]);
    if (error) stats.errors.push(`ports enrich: ${error.message}`);
    for (const p of data ?? []) {
      const region = (p as { regions?: { name?: string } | null }).regions?.name ?? null;
      ports.set(p.unlocode, { name: p.name, region });
    }
  }
  // route → both basin names (needs a two-hop join; do it explicitly for clarity)
  const routeIdList = [...routeIds];
  const cellIdList = [...cellIds];
  if (cellIdList.length > 0) {
    const { data, error } = await db.from("market_cells").select("id, route_id").in("id", cellIdList);
    if (error) stats.errors.push(`market_cells enrich: ${error.message}`);
    for (const c of data ?? []) if (c.route_id != null) { cellRoute.set(c.id, c.route_id); routeIds.add(c.route_id); }
  }
  const allRouteIds = [...routeIds];
  if (allRouteIds.length > 0) {
    const { data, error } = await db
      .from("routes")
      .select("id, load:load_region_id(name), disch:disch_region_id(name)")
      .in("id", allRouteIds);
    if (error) stats.errors.push(`routes enrich: ${error.message}`);
    for (const r of data ?? []) {
      const load = (r as { load?: { name?: string } | null }).load?.name ?? null;
      const disch = (r as { disch?: { name?: string } | null }).disch?.name ?? null;
      routes.set(r.id, { loadRegion: load, dischRegion: disch });
    }
  }
  void routeIdList;
  return { ports, routes, cellRoute };
}

// ---------------------------------------------------------------------------
// PHASE 1 — detect new source rows and persist durable watch_events
// ---------------------------------------------------------------------------
async function detectAndPersist(db: ReturnType<typeof supabaseAdmin>, baseNow: Date, stats: WatchStats): Promise<void> {
  const cursors = await loadCursors(db);
  const next: CursorMap = { ...cursors };
  const raw: WatchEvent[] = [];

  const { data: risks, error: riskErr } = await db
    .from("route_risk_events").select("id, route_id, event_type, severity, source, effective_at, expires_at")
    .gt("id", cursors.route_risk_events).order("id", { ascending: true }).limit(SOURCE_BATCH);
  if (riskErr) stats.errors.push(`route_risk_events fetch: ${riskErr.message}`);
  if (risks?.length) { raw.push(...detectRiskEvents(risks as RiskEventRow[])); next.route_risk_events = risks[risks.length - 1].id; }

  const { data: pcs, error: pcErr } = await db
    .from("port_context").select("id, port_unlocode, as_of, war_risk_level, congestion_days, da_estimate_usd, da_source")
    .gt("id", cursors.port_context).order("id", { ascending: true }).limit(SOURCE_BATCH);
  if (pcErr) stats.errors.push(`port_context fetch: ${pcErr.message}`);
  for (const row of (pcs ?? []) as PortContextRow[]) {
    const { data: prevRows, error: prevErr } = await db
      .from("port_context").select("id, port_unlocode, as_of, war_risk_level, congestion_days, da_estimate_usd, da_source")
      .eq("port_unlocode", row.port_unlocode).lt("as_of", row.as_of)
      .order("as_of", { ascending: false }).limit(1);
    if (prevErr) { stats.errors.push(`port_context prev ${row.port_unlocode}: ${prevErr.message}`); continue; }
    raw.push(...detectPortContextChanges((prevRows?.[0] as PortContextRow) ?? null, row));
    next.port_context = Math.max(next.port_context, row.id);
  }

  // X55.6: legacy plane, repoint pending — cell-move detection needs the dated
  // published trail per cell (a new row vs its 12-snapshot trail);
  // signals_models is the current fit only (upsert, no history to diff).
  const { data: snaps, error: snapErr } = await db
    .from("market_index_snapshots").select("id, market_cell_id, computed_at, level, n_contributors, is_published, grain")
    .gt("id", cursors.market_index_snapshots).eq("is_published", true)
    .order("id", { ascending: true }).limit(SOURCE_BATCH);
  if (snapErr) stats.errors.push(`market_index_snapshots fetch: ${snapErr.message}`);
  for (const snap of (snaps ?? []) as IndexSnapshotRow[]) {
    const { data: trail, error: trailErr } = await db
      .from("market_index_snapshots").select("id, market_cell_id, computed_at, level, n_contributors, is_published, grain")
      .eq("market_cell_id", snap.market_cell_id).eq("is_published", true).eq("grain", snap.grain).lt("id", snap.id)
      .order("id", { ascending: false }).limit(12);
    if (trailErr) { stats.errors.push(`snapshot trail cell ${snap.market_cell_id}: ${trailErr.message}`); continue; }
    const ev = detectCellMove(((trail ?? []) as IndexSnapshotRow[]).reverse(), snap);
    if (ev) raw.push(ev);
    next.market_index_snapshots = Math.max(next.market_index_snapshots, snap.id);
  }

  stats.events_detected = raw.length;
  if (raw.length === 0) return;

  const errorsBefore = stats.errors.length;
  const maps = await buildEnrichMaps(db, raw, stats);
  // If enrichment errored, DO NOT persist: `ignoreDuplicates` means a degraded
  // (empty port_names/regions) row written now would win against every later
  // clean re-detection and score at the floor until expiry. Skip the upsert and
  // leave the cursor (it only advances on a clean run), so the whole window is
  // re-detected and enriched next run.
  if (stats.errors.length > errorsBefore) {
    stats.warnings.push("enrichment failed — events NOT persisted this run; window retried next run");
    return;
  }

  const DEFAULT_TTL_MS = 7 * 86400_000;
  const rows = raw.map((e0) => {
    const e = enrichEvent(e0, maps);
    // A risk event carries its own validity window; delivering past it is stale
    // ("until <past date>"). Cap the delivery horizon at the source expiry when
    // it is sooner than the default 7-day TTL.
    let expiresAt = new Date(baseNow.getTime() + DEFAULT_TTL_MS);
    const srcExp = typeof e.facts.expires_at === "string" ? new Date(e.facts.expires_at) : null;
    if (srcExp && !isNaN(srcExp.getTime()) && srcExp < expiresAt) expiresAt = srcExp;
    return {
      event_key: e.eventKey, topic: e.topic,
      ports: e.ports, port_names: e.portNames, regions: e.regions,
      cell_ids: e.cellIds, route_ids: e.routeIds,
      magnitude: e.magnitude, corroboration: e.corroboration,
      facts: e.facts, source_refs: e.sourceRefs,
      expires_at: expiresAt.toISOString(),
    };
  });
  // Idempotent on event_key: a re-detected row (cursor didn't advance last run)
  // collides and is ignored, not duplicated.
  const { error: insErr } = await db.from("watch_events").upsert(rows, { onConflict: "event_key", ignoreDuplicates: true });
  if (insErr) { stats.errors.push(`watch_events insert: ${insErr.message}`); return; }

  // Cursors advance only now that the events are durably stored, and only if no
  // detection error occurred (a failed source fetch retries its window).
  if (stats.errors.length === 0) {
    for (const source of Object.keys(next)) {
      if (next[source] !== cursors[source]) await saveCursor(db, source, next[source], stats);
    }
  } else {
    stats.warnings.push("cursors NOT advanced due to detection errors — next run retries this window");
  }
}

// ---------------------------------------------------------------------------
// PHASE 2 — deliver live events to desks (retryable; defer ≠ drop)
// ---------------------------------------------------------------------------
interface WatchEventRow {
  id: number; event_key: string; topic: string; port_names: string[]; regions: string[];
  cell_ids: number[]; route_ids: number[]; magnitude: number;
  corroboration: { nSources: number; singleSource: boolean }; facts: Record<string, string | number | null>;
  source_refs: Record<string, unknown>;
}

function toWatchEvent(r: WatchEventRow): WatchEvent {
  return {
    topic: r.topic as WatchEvent["topic"], eventKey: r.event_key,
    ports: [], portNames: r.port_names ?? [], regions: r.regions ?? [],
    cellIds: r.cell_ids ?? [], routeIds: r.route_ids ?? [],
    magnitude: Number(r.magnitude), corroboration: r.corroboration,
    facts: r.facts, sourceRefs: r.source_refs,
  };
}

function prefsFor(rows: { topic: string; muted: boolean; cooldown_hours: number; daily_cap: number; quiet_from: number | null; quiet_to: number | null; tz: string }[] | null, topic: string): { prefs: ThrottlePrefs; tz: string } {
  const exact = rows?.find((r) => r.topic === topic) ?? rows?.find((r) => r.topic === "*");
  if (!exact) return { prefs: DEFAULT_PREFS, tz: "UTC" };
  return {
    prefs: { muted: exact.muted, cooldownHours: Number(exact.cooldown_hours), dailyCap: exact.daily_cap, quietFrom: exact.quiet_from, quietTo: exact.quiet_to },
    tz: exact.tz || "UTC",
  };
}

/** stem quantity from a desk's first active inquiry, for personalized impact. */
function stemOf(fp: ProfileFootprint): number | null {
  for (const q of fp.activeInquiries) {
    const anyQ = q as unknown as { qty?: unknown; quantity?: unknown };
    for (const v of [anyQ.qty, anyQ.quantity]) if (typeof v === "number" && v > 0) return v;
  }
  return null;
}

async function deliver(db: ReturnType<typeof supabaseAdmin>, now: Date, stats: WatchStats): Promise<void> {
  const { data: eventRows, error: evErr } = await db
    .from("watch_events")
    .select("id, event_key, topic, port_names, regions, cell_ids, route_ids, magnitude, corroboration, facts, source_refs")
    .gt("expires_at", now.toISOString())
    .order("id", { ascending: true }).limit(DELIVER_SCAN);
  if (evErr) { stats.errors.push(`watch_events fetch: ${evErr.message}`); return; }
  const events = ((eventRows ?? []) as WatchEventRow[]).map(toWatchEvent);
  const eventById = new Map(((eventRows ?? []) as WatchEventRow[]).map((r) => [r.event_key, r.id]));
  if (events.length === 0) return;
  // id range of the live window — used to fetch each desk's already-delivered
  // set as a bounded range query instead of a `.in(...2000 keys)` that would
  // blow the PostgREST URL length.
  const liveIds = ((eventRows ?? []) as WatchEventRow[]).map((r) => r.id);
  const minEventId = liveIds[0], maxEventId = liveIds[liveIds.length - 1];

  const { data: profileRows, error: profErr } = await db
    .from("client_profiles").select("desk_id, tenant_id, lanes, watched_ports, watched_cells, active_inquiries");
  if (profErr) stats.errors.push(`client_profiles fetch: ${profErr.message}`);
  const rawProfiles: ProfileFootprint[] = (profileRows ?? []).map(parseProfile);
  if (events.length > 0 && rawProfiles.length === 0) {
    stats.warnings.push("live events exist but ZERO client profiles — nobody to notify; is the profile worker running?");
  }

  // The producer (F9) stores lane/inquiry/watched endpoints as UN/LOCODEs;
  // events are enriched to names/regions. Resolve the desk tokens through the
  // SAME ports table so both halves speak one vocabulary — without this the
  // relevance ladder scores every desk at the floor and the watcher, though
  // green, delivers nothing.
  const deskCodes = new Set<string>();
  for (const fp of rawProfiles) {
    for (const l of fp.lanes) { if (l.load) deskCodes.add(l.load); if (l.disch) deskCodes.add(l.disch); }
    for (const p of fp.watchedPorts) deskCodes.add(p);
    for (const q of fp.activeInquiries) { if (q.loadPort) deskCodes.add(q.loadPort); if (q.dischPort) deskCodes.add(q.dischPort); }
  }
  const deskPorts = new Map<string, { name: string; region: string | null }>();
  if (deskCodes.size > 0) {
    const { data: pr, error: prErr } = await db.from("ports").select("unlocode, name, region_id, regions(name)").in("unlocode", [...deskCodes]);
    if (prErr) stats.errors.push(`desk ports enrich: ${prErr.message}`);
    for (const p of pr ?? []) {
      const region = (p as { regions?: { name?: string } | null }).regions?.name ?? null;
      deskPorts.set(p.unlocode, { name: p.name, region });
    }
  }
  const profiles = rawProfiles.map((fp) => enrichProfile(fp, deskPorts));

  for (const fp of profiles) {
    stats.desks_scored++;
    // Which of these events has this desk already been delivered? Bounded range
    // query over the live window's id range (no giant IN list).
    const { data: doneRows, error: doneErr } = await db
      .from("proactive_updates").select("event_key").eq("desk_id", fp.deskId)
      .gte("watch_event_id", minEventId).lte("watch_event_id", maxEventId);
    if (doneErr) { stats.errors.push(`delivered-set ${fp.deskId}: ${doneErr.message}`); continue; }
    const already = new Set((doneRows ?? []).map((r) => r.event_key));

    const { data: prefRows, error: prefErr } = await db
      .from("watch_prefs").select("topic, muted, cooldown_hours, daily_cap, quiet_from, quiet_to, tz").eq("desk_id", fp.deskId);
    if (prefErr) { stats.errors.push(`watch_prefs ${fp.deskId}: ${prefErr.message}`); continue; }

    const relevant = events.filter((e) => !already.has(e.eventKey) && relevance(e, fp) >= SEND_THRESHOLD);
    for (const e of events) if (!already.has(e.eventKey) && relevance(e, fp) < SEND_THRESHOLD) stats.suppressed.below_threshold++;
    if (relevant.length === 0) continue;

    // daily-cap denominator, in the desk's local day (fall back to the default tz)
    const { tz: deskTz } = prefsFor(prefRows ?? null, "*");
    const dayStart = localDayStart(now, deskTz);
    const { count: sentToday, error: cntErr } = await db
      .from("proactive_updates").select("id", { count: "exact", head: true })
      .eq("desk_id", fp.deskId).gte("created_at", dayStart.toISOString());
    if (cntErr) { stats.errors.push(`sent-today ${fp.deskId}: ${cntErr.message}`); continue; }
    let sentSoFar = sentToday ?? 0;

    // Deliver most-relevant first so the cap spends on what matters most.
    relevant.sort((a, b) => relevance(b, fp) - relevance(a, fp));
    // Cooldown is keyed by SUBJECT (this port / this cell), not bare topic —
    // otherwise a Santos change would be silenced for 6h just because an
    // Alexandria change of the same topic went out first. Same subject
    // re-alerting (Alexandria again tomorrow) still cools down. Tracked
    // within the run too, so we never read back a row we just inserted.
    const sentSubjectAt = new Map<string, Date>();

    for (const e of relevant) {
      const { prefs, tz } = prefsFor(prefRows ?? null, e.topic);
      const subj = subjectKey(e);
      let lastAt = subj !== null ? (sentSubjectAt.get(subj) ?? null) : null;
      if (!lastAt && subj !== null) {
        const likePrefix = `${subj.replace(/([%_\\])/g, "\\$1")}:%`; // escape LIKE metachars
        const { data: lastRows } = await db
          .from("proactive_updates").select("created_at").eq("desk_id", fp.deskId)
          .like("event_key", likePrefix).order("created_at", { ascending: false }).limit(1);
        lastAt = lastRows?.[0] ? new Date(lastRows[0].created_at) : null;
      }
      const decision = throttle({ prefs, lastSameTopicAt: lastAt, sentToday: sentSoFar, now, localHour: localHourFor(now, tz) });
      if (!decision.send) { stats.suppressed[decision.reason]++; continue; } // deferred: event row persists, retried next run

      const sev = severity(e);
      const impact = firstOrderImpact(e, stemOf(fp));
      const impactLine = impact
        ? `First-order impact ≈ ${impact.direction === "cost_up" ? "+" : "−"}$${impact.delta_usd_per_mt}/mt (${impact.basis}${impact.assumed.length ? `; assumed: ${impact.assumed.join(", ")}` : ""}).`
        : null;

      const { error: insErr } = await db.from("proactive_updates").insert({
        tenant_id: fp.tenantId, desk_id: fp.deskId, watch_event_id: eventById.get(e.eventKey) ?? null,
        topic: e.topic, event_key: e.eventKey, title: titleFor(e), body: bodyFor(e, sev.label, impactLine),
        severity: sev.level, corroboration: { n_sources: e.corroboration.nSources, single_source: e.corroboration.singleSource, label: sev.label },
        relevance: relevance(e, fp), impact, source_refs: e.sourceRefs,
      });
      if (insErr) {
        if (insErr.code === "23505") { stats.suppressed.duplicate++; continue; } // concurrent run beat us
        stats.errors.push(`insert ${e.eventKey} → desk ${fp.deskId}: ${insErr.message}`);
        continue;
      }
      stats.sent++;
      sentSoFar++;
      const subj2 = subjectKey(e);
      if (subj2 !== null) sentSubjectAt.set(subj2, now);
    }
  }
}

/**
 * Cooldown subject = topic + the port/cell it concerns, taken from the stable
 * `event_key` prefix (`port_congestion:EGALY:123` → `port_congestion:EGALY`).
 * Risk events have no recurring subject (each is a unique row) so they return
 * null — cooldown never silences a distinct risk event, only dedupe applies.
 */
function subjectKey(e: WatchEvent): string | null {
  if (e.topic === "risk_event") return null;
  const parts = e.eventKey.split(":");
  return parts.length >= 2 ? parts.slice(0, -1).join(":") : null;
}

// ── X44.13: chain resurrection ──────────────────────────────────────────────
// The tonnage-lane phase chain and the ais-sweep tile chain both hop via
// fire-and-forget fetches with a 5 s abort, and on this platform the abort is
// a COIN FLIP: the client disconnect can kill the spawned invocation before
// it starts. Proved live 2026-08-10 — the Orlivka enrich chain lost its 4th
// hop at 07:17 (202 in the log, no error anywhere) and sat dead four hours.
// Every lane handoff is now recorded on the order's lane_run_intent BEFORE it
// fires (lane-run.ts recordHandoff); this pass re-fires any recorded handoff
// that has no successor, and re-buys a sweep circle whose chain went quiet
// with tiles remaining. A lost coin flip costs minutes, not hours.

export interface ChainIntentRow {
  id: string;
  tenant_id: string;
  cargo_order_id: string;
  next_phase: string | null;
  next_depth: number | null;
  last_phase_at: string | null;
  dispatch_confirmed_at?: string | null;
  resurrections: number | null;
}

/** A phase holds ≤800 s (X44.13d — tonnage-lane rides Fluid's ceiling) and
 *  dispatch-to-start lag has measured up to ~2 min — 16 min guarantees a
 *  LIVE phase is never resurrected into a duplicate chain. */
export const CHAIN_STALL_MS = 16 * 60_000;
export const CHAIN_LOOKBACK_MS = 6 * 3600_000;
export const CHAIN_MAX_RESURRECTIONS = 4;
/** X46.1(d): a hop whose dispatch was never CONFIRMED (the ack stamp) past
 *  this age was never fired at all — refire fast. The 16-min stall is for a
 *  successor that started and died. */
export const CHAIN_NEVER_FIRED_MS = 2 * 60_000;

export function laneChainsDue(rows: ChainIntentRow[], now: Date): ChainIntentRow[] {
  return rows
    .filter((r) => {
      if (!r.next_phase || r.next_phase === "done") return false;
      if ((r.resurrections ?? 0) >= CHAIN_MAX_RESURRECTIONS) return false;
      if (!r.last_phase_at) return false;
      const age = now.getTime() - new Date(r.last_phase_at).getTime();
      if (age > CHAIN_LOOKBACK_MS) return false;
      // X46.1(d): never-confirmed hops refire fast; confirmed hops wait the stall
      const neverFired = r.dispatch_confirmed_at == null;
      const threshold = neverFired ? CHAIN_NEVER_FIRED_MS : CHAIN_STALL_MS;
      return age >= threshold;
    })
    .slice(0, 3);
}

export interface SweepLogEntry { at?: string; remaining?: number }
/** Bounded spend: past this many slices in 12 h the circle stops re-buying
 *  until someone looks — a chain that slices forever without finishing is a
 *  defect to surface, not a bill to keep paying. */
export const SWEEP_ENTRY_CEILING = 40;

export function sweepResurrectionDue(log: unknown, now: Date): { due: boolean; reason: string } {
  if (!Array.isArray(log) || log.length === 0) return { due: false, reason: "no sweep log" };
  const entries = log.filter((e): e is SweepLogEntry => !!e && typeof e === "object");
  const last = entries[entries.length - 1];
  const at = typeof last?.at === "string" ? new Date(last.at).getTime() : NaN;
  const remaining = typeof last?.remaining === "number" ? last.remaining : 0;
  if (!(remaining > 0)) return { due: false, reason: "circle complete" };
  if (!Number.isFinite(at)) return { due: false, reason: "last entry undated" };
  const age = now.getTime() - at;
  if (age < CHAIN_STALL_MS) return { due: false, reason: "chain alive" };
  if (age > CHAIN_LOOKBACK_MS) return { due: false, reason: "beyond the resurrection window" };
  const recent = entries.filter((e) => typeof e.at === "string" && now.getTime() - new Date(e.at).getTime() < 12 * 3600_000).length;
  if (recent >= SWEEP_ENTRY_CEILING) return { due: false, reason: `entry ceiling (${recent} slices in 12h)` };
  return { due: true, reason: `${remaining} tile(s) remain, last slice ${Math.round(age / 60_000)} min ago` };
}

type WatchDb = ReturnType<typeof supabaseAdmin>;

export async function resurrectStalledChains(db: WatchDb, now: Date, stats: WatchStats, fetchImpl: typeof fetch = fetch): Promise<void> {
  const origin = process.env.APP_ORIGIN;
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!origin || !secret) {
    stats.warnings.push("chain resurrection skipped: APP_ORIGIN or INGEST_WEBHOOK_SECRET unset");
    return;
  }
  const fire = async (path: string, body: object): Promise<string> => {
    try {
      const res = await fetchImpl(`${origin}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-ingest-secret": secret },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5_000),
      });
      return `http ${res.status}`;
    } catch (e) {
      return /abort|timeout/i.test((e as Error).name + " " + (e as Error).message)
        ? "fired (timeout-confirmed — the cron retries in a minute if it was lost again)"
        : `failed: ${(e as Error).message.slice(0, 120)}`;
    }
  };

  // lane phase chains
  try {
    // X46.1(d): the read window opens at the FAST threshold — never-confirmed
    // hops surface at 2 min; the due-filter holds confirmed hops to the stall
    const cutoffNew = new Date(now.getTime() - CHAIN_NEVER_FIRED_MS).toISOString();
    const cutoffOld = new Date(now.getTime() - CHAIN_LOOKBACK_MS).toISOString();
    const { data, error } = await db
      .from("lane_run_intents")
      .select("id, tenant_id, cargo_order_id, next_phase, next_depth, last_phase_at, dispatch_confirmed_at, resurrections")
      .not("next_phase", "is", null)
      .neq("next_phase", "done")
      .lt("last_phase_at", cutoffNew)
      .gt("last_phase_at", cutoffOld)
      .lt("resurrections", CHAIN_MAX_RESURRECTIONS)
      .order("last_phase_at", { ascending: true })
      .limit(10);
    if (error) throw new Error(error.message);
    for (const r of laneChainsDue((data ?? []) as ChainIntentRow[], now)) {
      const detail = await fire("/api/workers/tonnage-lane", {
        tenant_id: r.tenant_id, cargo_order_id: r.cargo_order_id,
        phase: r.next_phase, depth: r.next_depth ?? 0, persist: true,
      });
      // stamp BOTH counters — the bumped last_phase_at spaces retries; the
      // count caps them, so a broken phase cannot be re-bought forever
      const { error: upErr } = await db
        .from("lane_run_intents")
        .update({ resurrections: (r.resurrections ?? 0) + 1, last_phase_at: now.toISOString() })
        .eq("id", r.id);
      stats.warnings.push(
        `lane chain resurrected: order ${r.cargo_order_id} → ${r.next_phase}[${r.next_depth ?? 0}] attempt ${(r.resurrections ?? 0) + 1} (${detail})${upErr ? ` — stamp failed: ${upErr.message}` : ""}`,
      );
    }
  } catch (e) {
    stats.errors.push(`lane resurrection: ${(e as Error).message}`);
  }

  // sweep tile chains — bounded to orders that recently claimed a lane run
  // (they are the ones paying for a circle)
  try {
    const sinceIso = new Date(now.getTime() - CHAIN_LOOKBACK_MS).toISOString();
    const { data: intents, error } = await db
      .from("lane_run_intents")
      .select("cargo_order_id")
      .gt("created_at", sinceIso)
      .limit(50);
    if (error) throw new Error(error.message);
    const orderIds = [...new Set((intents ?? []).map((r) => r.cargo_order_id as string))].slice(0, 10);
    let fired = 0;
    for (const orderId of orderIds) {
      if (fired >= 2) break;
      const { data: co } = await db.from("cargo_orders").select("id, sweep_log").eq("id", orderId).maybeSingle();
      const verdict = sweepResurrectionDue(co?.sweep_log, now);
      if (!verdict.due) continue;
      const detail = await fire("/api/workers/ais-sweep", { order_id: orderId, kind: "chain", depth: 0 });
      fired += 1;
      stats.warnings.push(`sweep chain resurrected: order ${orderId} — ${verdict.reason} (${detail})`);
    }
  } catch (e) {
    stats.errors.push(`sweep resurrection: ${(e as Error).message}`);
  }
}

/** X44.13's own trigger used to ride a 5-minute cron of its own (the watch
 *  batch is hourly, which would price a lost dispatch at up to an hour).
 *  X55.4: the cron is DELETED with the chain relay it watched — the lane no
 *  longer self-dispatches, and the loop-wake sweep's stalled-running
 *  resurrection covers the equivalent failure for the loop. What remains is
 *  the manual door: the route POSTs/GETs here by hand. */
export async function runChainWatch(now = new Date()): Promise<WatchStats> {
  const db = supabaseAdmin();
  const stats: WatchStats = {
    events_detected: 0, desks_scored: 0, sent: 0,
    suppressed: { below_threshold: 0, muted: 0, cooldown: 0, daily_cap: 0, quiet_hours: 0, duplicate: 0 },
    warnings: [], errors: [],
  };
  await resurrectStalledChains(db, now, stats);
  // audit only when something happened — a quiet 5-min tick is not a record
  if (stats.warnings.length || stats.errors.length) {
    await appendAuditLog(db, "worker:chain-watch", { stats: { warnings: stats.warnings, errors: stats.errors } });
  }
  return stats;
}

export async function runWatchBatch(now = new Date()): Promise<WatchStats> {
  const db = supabaseAdmin();
  const stats: WatchStats = {
    events_detected: 0, desks_scored: 0, sent: 0,
    suppressed: { below_threshold: 0, muted: 0, cooldown: 0, daily_cap: 0, quiet_hours: 0, duplicate: 0 },
    warnings: [], errors: [],
  };

  await detectAndPersist(db, now, stats);
  await deliver(db, now, stats);
  await resurrectStalledChains(db, now, stats); // X44.13 — dead chains cost minutes, not hours

  await appendAuditLog(db, "worker:watch", { stats });
  return stats;
}
