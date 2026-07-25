import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import {
  detectRiskEvents, detectPortContextChanges, detectCellMove,
  type WatchEvent, type RiskEventRow, type PortContextRow, type IndexSnapshotRow,
} from "./detect";
import {
  parseProfile, relevance, severity, throttle, inQuietHours,
  DEFAULT_PREFS, SEND_THRESHOLD, type ProfileFootprint, type ThrottlePrefs,
} from "./score";
import { firstOrderImpact } from "./impact";

/**
 * F10 watcher — ORCHESTRATOR. Incremental over id cursors, deterministic
 * end-to-end, informational only. Every write error lands in stats (the
 * resolver/anonymizer lesson: a worker that reports success while writing
 * nothing is the worst failure mode in the pipeline).
 */

const SOURCE_BATCH = 500;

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

function titleFor(e: WatchEvent): string {
  switch (e.topic) {
    case "risk_event": return `Route risk: ${e.facts.event_type} (severity ${e.facts.severity})`;
    case "port_congestion": return `${e.facts.port}: congestion ${e.facts.from_days}→${e.facts.to_days} days`;
    case "port_da": return `${e.facts.port}: DA estimate ${Number(e.facts.from_usd).toLocaleString("en-US")}→${Number(e.facts.to_usd).toLocaleString("en-US")} USD`;
    case "port_restriction": return `${e.facts.port}: war-risk level ${e.facts.from_level}→${e.facts.to_level}`;
    case "cell_move": return `Market cell ${e.facts.market_cell_id}: index ${e.facts.direction} ${e.facts.z_score != null ? `(${e.facts.z_score}σ)` : "off a flat series"}`;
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
  }
  if (impactLine) lines.push(impactLine);
  lines.push(`Corroboration: ${corrLabel}. Informational only — any action goes through the normal approval flow.`);
  return lines.join(" ");
}

async function detectAll(db: ReturnType<typeof supabaseAdmin>, cursors: CursorMap, stats: WatchStats): Promise<{ events: WatchEvent[]; next: CursorMap }> {
  const events: WatchEvent[] = [];
  const next: CursorMap = { ...cursors };

  const { data: risks, error: riskErr } = await db
    .from("route_risk_events").select("id, route_id, event_type, severity, source, effective_at, expires_at")
    .gt("id", cursors.route_risk_events).order("id", { ascending: true }).limit(SOURCE_BATCH);
  if (riskErr) stats.errors.push(`route_risk_events fetch: ${riskErr.message}`);
  if (risks?.length) {
    events.push(...detectRiskEvents(risks as RiskEventRow[]));
    next.route_risk_events = risks[risks.length - 1].id;
  }

  const { data: pcs, error: pcErr } = await db
    .from("port_context").select("id, port_unlocode, as_of, war_risk_level, congestion_days, da_estimate_usd, da_source")
    .gt("id", cursors.port_context).order("id", { ascending: true }).limit(SOURCE_BATCH);
  if (pcErr) stats.errors.push(`port_context fetch: ${pcErr.message}`);
  for (const row of (pcs ?? []) as PortContextRow[]) {
    // previous snapshot for the same port BEFORE this row (by as_of, then id)
    const { data: prevRows, error: prevErr } = await db
      .from("port_context").select("id, port_unlocode, as_of, war_risk_level, congestion_days, da_estimate_usd, da_source")
      .eq("port_unlocode", row.port_unlocode).lt("as_of", row.as_of)
      .order("as_of", { ascending: false }).limit(1);
    if (prevErr) { stats.errors.push(`port_context prev ${row.port_unlocode}: ${prevErr.message}`); continue; }
    events.push(...detectPortContextChanges((prevRows?.[0] as PortContextRow) ?? null, row));
    next.port_context = Math.max(next.port_context, row.id);
  }

  const { data: snaps, error: snapErr } = await db
    .from("market_index_snapshots").select("id, market_cell_id, computed_at, level, n_contributors, is_published")
    .gt("id", cursors.market_index_snapshots).eq("is_published", true)
    .order("id", { ascending: true }).limit(SOURCE_BATCH);
  if (snapErr) stats.errors.push(`market_index_snapshots fetch: ${snapErr.message}`);
  for (const snap of (snaps ?? []) as IndexSnapshotRow[]) {
    const { data: trail, error: trailErr } = await db
      .from("market_index_snapshots").select("id, market_cell_id, computed_at, level, n_contributors, is_published")
      .eq("market_cell_id", snap.market_cell_id).eq("is_published", true).lt("id", snap.id)
      .order("id", { ascending: false }).limit(12);
    if (trailErr) { stats.errors.push(`snapshot trail cell ${snap.market_cell_id}: ${trailErr.message}`); continue; }
    const ev = detectCellMove(((trail ?? []) as IndexSnapshotRow[]).reverse(), snap);
    if (ev) events.push(ev);
    next.market_index_snapshots = Math.max(next.market_index_snapshots, snap.id);
  }

  return { events, next };
}

function prefsFor(rows: { topic: string; muted: boolean; cooldown_hours: number; daily_cap: number; quiet_from: number | null; quiet_to: number | null; tz: string }[] | null, topic: string): { prefs: ThrottlePrefs; tz: string } {
  const exact = rows?.find((r) => r.topic === topic) ?? rows?.find((r) => r.topic === "*");
  if (!exact) return { prefs: DEFAULT_PREFS, tz: "UTC" };
  return {
    prefs: {
      muted: exact.muted,
      cooldownHours: Number(exact.cooldown_hours),
      dailyCap: exact.daily_cap,
      quietFrom: exact.quiet_from,
      quietTo: exact.quiet_to,
    },
    tz: exact.tz || "UTC",
  };
}

export async function runWatchBatch(now = new Date()): Promise<WatchStats> {
  const db = supabaseAdmin();
  const stats: WatchStats = {
    events_detected: 0, desks_scored: 0, sent: 0,
    suppressed: { below_threshold: 0, muted: 0, cooldown: 0, daily_cap: 0, quiet_hours: 0, duplicate: 0 },
    warnings: [], errors: [],
  };

  const cursors = await loadCursors(db);
  const { events, next } = await detectAll(db, cursors, stats);
  stats.events_detected = events.length;

  const { data: profileRows, error: profErr } = await db
    .from("client_profiles").select("desk_id, tenant_id, lanes, watched_ports, watched_cells, active_inquiries");
  if (profErr) stats.errors.push(`client_profiles fetch: ${profErr.message}`);
  const profiles: ProfileFootprint[] = (profileRows ?? []).map(parseProfile);
  if (events.length > 0 && profiles.length === 0) {
    stats.warnings.push("events detected but ZERO client profiles exist — nobody to notify; is the profile worker running?");
  }

  for (const fp of profiles) {
    stats.desks_scored++;
    const { data: prefRows, error: prefErr } = await db
      .from("watch_prefs").select("topic, muted, cooldown_hours, daily_cap, quiet_from, quiet_to, tz")
      .eq("desk_id", fp.deskId);
    if (prefErr) { stats.errors.push(`watch_prefs ${fp.deskId}: ${prefErr.message}`); continue; }

    // one day-count per desk per run — cheap and race-tolerant (cap is a courtesy, not a ledger)
    const dayStart = new Date(now); dayStart.setUTCHours(0, 0, 0, 0);
    const { count: sentToday, error: cntErr } = await db
      .from("proactive_updates").select("id", { count: "exact", head: true })
      .eq("desk_id", fp.deskId).gte("created_at", dayStart.toISOString());
    if (cntErr) { stats.errors.push(`sent-today count ${fp.deskId}: ${cntErr.message}`); continue; }
    let sentSoFar = sentToday ?? 0;

    for (const event of events) {
      const score = relevance(event, fp);
      if (score < SEND_THRESHOLD) { stats.suppressed.below_threshold++; continue; }

      const { prefs, tz } = prefsFor(prefRows ?? null, event.topic);
      const { data: lastRows } = await db
        .from("proactive_updates").select("created_at")
        .eq("desk_id", fp.deskId).eq("topic", event.topic)
        .order("created_at", { ascending: false }).limit(1);
      const lastSameTopicAt = lastRows?.[0] ? new Date(lastRows[0].created_at) : null;

      const decision = throttle({
        prefs, lastSameTopicAt, sentToday: sentSoFar, now, localHour: localHourFor(now, tz),
      });
      if (!decision.send) { stats.suppressed[decision.reason]++; continue; }

      const sev = severity(event);
      const impact = firstOrderImpact(event, null);
      const impactLine = impact
        ? `First-order impact ≈ ${impact.direction === "cost_up" ? "+" : "−"}$${impact.delta_usd_per_mt}/mt (${impact.basis}${impact.assumed.length ? `; assumed: ${impact.assumed.join(", ")}` : ""}).`
        : null;

      const { error: insErr } = await db.from("proactive_updates").insert({
        tenant_id: fp.tenantId,
        desk_id: fp.deskId,
        topic: event.topic,
        event_key: event.eventKey,
        title: titleFor(event),
        body: bodyFor(event, sev.label, impactLine),
        severity: sev.level,
        corroboration: { n_sources: event.corroboration.nSources, single_source: event.corroboration.singleSource, label: sev.label },
        relevance: score,
        impact,
        source_refs: event.sourceRefs,
      });
      if (insErr) {
        if (insErr.code === "23505") { stats.suppressed.duplicate++; continue; } // already told this desk
        stats.errors.push(`insert ${event.eventKey} → desk ${fp.deskId}: ${insErr.message}`);
        continue;
      }
      stats.sent++;
      sentSoFar++;
    }
  }

  // Cursors advance ONLY when this run produced no write errors: a failed
  // insert must be retryable, not skipped forever (nothing silently dropped).
  if (stats.errors.length === 0) {
    for (const source of Object.keys(next)) {
      if (next[source] !== cursors[source]) await saveCursor(db, source, next[source], stats);
    }
  } else {
    stats.warnings.push("cursors NOT advanced due to errors — next run retries this window");
  }

  await appendAuditLog(db, "worker:watch", { stats });
  return stats;
}
