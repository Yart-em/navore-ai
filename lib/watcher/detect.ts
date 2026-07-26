/**
 * F10 watcher — DETECTORS. Pure functions: rows in, typed WatchEvents out.
 * No LLM anywhere in this directory ("watcher (code, not a model)" — SOW F10).
 *
 * Each detector answers one question: "did something change enough that a desk
 * whose footprint touches it would want to know?" Thresholds live here as
 * named constants so the tests pin them; relevance-to-a-specific-desk is the
 * scorer's job, not ours.
 */

/**
 * Every topic the watcher can emit — ONE list, with the type derived from it.
 *
 * It used to be a bare union, and `app/api/data/updates/prefs` kept a hand-copy
 * as a runtime allowlist. When X5.4 added the four voyage topics the union grew
 * and the copy did not, so a desk receiving `eta_slip` or `awaiting_berth`
 * could not mute them — the POST 400'd on its own topic. Silent for the
 * sender, and worst for exactly the alerts that fire daily on a live voyage.
 *
 * Deriving the type from the array means the next topic cannot repeat that:
 * add it here and every consumer sees it.
 */
export const LIVE_WATCH_TOPICS = [
  "risk_event",         // new route_risk_events row
  "port_congestion",    // congestion_days moved materially
  "port_da",            // da_estimate_usd moved materially
  "port_restriction",   // restrictions/war_risk_level changed
  "cell_move",          // published index level moved >1σ vs its own trailing window
] as const;

/**
 * Declared, detectable, and NOT YET EMITTED.
 *
 * They ARE produced now — `lib/voyage/progress.ts:282` writes them into
 * `watch_events` — and not one can reach a desk. That file persists them with
 * `port_names: []` and `regions: []` (:292-293), the deliver path reads those
 * straight off the row without enriching (`run.ts` enriches the DESK side
 * only), and `relevance()` scores exclusively on `portNames`, `regions` and
 * `cellIds`. Empty on all three pins `base` at its 0.05 floor, so every voyage
 * event scores <= 0.05 against a SEND_THRESHOLD of 0.5 and is counted into
 * `suppressed.below_threshold` on every run, for every desk, forever.
 *
 * → the voyage-spine owner: call `enrichEvent` before the insert, or fill
 *   `port_names`/`regions` from the voyage's load/disch ports at construction.
 *   It is the same defect enrich.ts was written for in F10, one layer down.
 *
 * They stay in `WatchTopic` because the throttle, the prefs allowlist and the
 * persisted rows all have to accept them the moment the detector is wired. But
 * a UI that lists "topics watched" must not present these as live, and the
 * split is here rather than in the UI because this file is where the truth is.
 *
 * → whoever wires the voyage detectors into `detectAndPersist`: move these up
 *   into LIVE_WATCH_TOPICS in the same commit.
 */
export const PENDING_WATCH_TOPICS = [
  "eta_slip",           // X5.4: voyage ETA moved past the slip threshold vs plan
  "laycan_at_risk",     // X5.4: forecast ETA past cancelling − buffer
  "awaiting_berth",     // X5.4: AIS idle at the destination anchorage ≥ N h (laytime accruing)
  "deviation",          // X5.4/X5.6: position off the corridor, or a contradicting position check
] as const;

/** Everything the type system and the prefs allowlist must accept. */
export const WATCH_TOPICS = [...LIVE_WATCH_TOPICS, ...PENDING_WATCH_TOPICS] as const;

export type WatchTopic = (typeof WATCH_TOPICS)[number];        // X5.4/X5.6: position off the corridor, or a contradicting position check

export interface Corroboration {
  nSources: number;
  singleSource: boolean;
}

export interface WatchEvent {
  topic: WatchTopic;
  /** Stable dedupe key — a desk must never be told the same thing twice. */
  eventKey: string;
  /** Ports (UN/LOCODE) this event touches — detector output. */
  ports: string[];
  /**
   * Human port names + basins the event touches. Detectors leave these EMPTY;
   * the orchestrator fills them from the ports/routes tables before scoring
   * (a port row knows its name and region, a route knows its two basins). The
   * scorer matches against these, never the raw unlocode — desks write
   * "Alexandria", not "EGALY". [enrichment layer]
   */
  portNames: string[];
  regions: string[];
  /** Market cells this event touches. */
  cellIds: number[];
  /** Route (trade-lane) ids this event touches. */
  routeIds: number[];
  /** 0..1 — how big the change is on its own terms, before desk relevance. */
  magnitude: number;
  corroboration: Corroboration;
  /** Typed facts for deterministic body templating — never free prose. */
  facts: Record<string, string | number | null>;
  /** Source row ids for provenance (SOW: every number carries its source). */
  sourceRefs: Record<string, unknown>;
}

// ---------- thresholds (pinned by tests) ----------
export const CONGESTION_MIN_DELTA_DAYS = 2;
export const CONGESTION_MIN_RATIO = 1.5;      // ≥50% up / ≤2/3 down (small-base gate)
export const CONGESTION_ABS_ESCALATION = 5;   // |Δ|≥5 days fires regardless of ratio
export const DA_MIN_RATIO_DELTA = 0.15;  // ±15%
export const CELL_MOVE_MIN_SIGMA = 1.0;
export const CELL_MOVE_MIN_HISTORY = 4;  // trailing snapshots before σ is meaningful

// ---------- route risk events ----------

export interface RiskEventRow {
  id: number;
  route_id: number | null;
  event_type: string;
  severity: number;
  source: string | null;
  effective_at: string;
  expires_at: string | null;
}

export function detectRiskEvents(rows: RiskEventRow[]): WatchEvent[] {
  return rows.map((r) => ({
    topic: "risk_event",
    eventKey: `risk_event:${r.id}`,
    ports: [],
    portNames: [], regions: [],
    cellIds: [],
    routeIds: r.route_id != null ? [r.route_id] : [],
    magnitude: Math.min(Math.max(r.severity, 0), 3) / 3,
    corroboration: { nSources: 1, singleSource: true }, // one feed row = one source
    facts: {
      event_type: r.event_type,
      severity: r.severity,
      source: r.source,
      effective_at: r.effective_at,
      expires_at: r.expires_at,
    },
    sourceRefs: { route_risk_event_id: r.id },
  }));
}

// ---------- port context deltas ----------

export interface PortContextRow {
  id: number;
  port_unlocode: string;
  as_of: string;
  war_risk_level: number | null;
  congestion_days: number | null;
  da_estimate_usd: number | null;
  da_source: string | null;
}

/**
 * Compare each port's latest row against its previous one. Both rows must
 * exist — a first-ever snapshot is baseline, not news.
 */
export function detectPortContextChanges(prev: PortContextRow | null, curr: PortContextRow): WatchEvent[] {
  if (!prev || prev.port_unlocode !== curr.port_unlocode) return [];
  const out: WatchEvent[] = [];
  // A port_context row is one feed observation. `da_source === "own_paid"` is a
  // second source ONLY for the DA figure it describes — it says nothing about
  // congestion or war-risk, which ride the same row. Attaching it to those
  // topics would falsely label a single-feed congestion jump "2 sources" and
  // let it escape the single-source severity cap. So only port_da may claim it.
  const singleSourceCorr: Corroboration = { nSources: 1, singleSource: true };
  const daCorr: Corroboration = curr.da_source === "own_paid"
    ? { nSources: 2, singleSource: false }
    : singleSourceCorr;

  if (prev.congestion_days != null && curr.congestion_days != null) {
    const d = curr.congestion_days - prev.congestion_days;
    const ratio = prev.congestion_days > 0 ? curr.congestion_days / prev.congestion_days : Infinity;
    // Ratio gate catches proportional moves off a small base; the absolute
    // escalation catches big operational jumps off a HIGH base (20→29 days is
    // only +45% but +9 waiting days — material, and the ratio gate misses it).
    const ratioFires = Math.abs(d) >= CONGESTION_MIN_DELTA_DAYS && (ratio >= CONGESTION_MIN_RATIO || ratio <= 1 / CONGESTION_MIN_RATIO);
    const absFires = Math.abs(d) >= CONGESTION_ABS_ESCALATION;
    if (ratioFires || absFires) {
      out.push({
        topic: "port_congestion",
        eventKey: `port_congestion:${curr.port_unlocode}:${curr.id}`,
        ports: [curr.port_unlocode],
        portNames: [], regions: [],
        cellIds: [], routeIds: [],
        magnitude: Math.min(Math.abs(d) / 10, 1),
        corroboration: singleSourceCorr,
        facts: { port: curr.port_unlocode, from_days: prev.congestion_days, to_days: curr.congestion_days, delta_days: Math.round(d * 10) / 10 },
        sourceRefs: { port_context_id: curr.id, prev_port_context_id: prev.id },
      });
    }
  }

  if (prev.da_estimate_usd != null && curr.da_estimate_usd != null && prev.da_estimate_usd > 0) {
    const ratioDelta = (curr.da_estimate_usd - prev.da_estimate_usd) / prev.da_estimate_usd;
    if (Math.abs(ratioDelta) >= DA_MIN_RATIO_DELTA) {
      out.push({
        topic: "port_da",
        eventKey: `port_da:${curr.port_unlocode}:${curr.id}`,
        ports: [curr.port_unlocode],
        portNames: [], regions: [],
        cellIds: [], routeIds: [],
        magnitude: Math.min(Math.abs(ratioDelta) / 0.5, 1),
        corroboration: daCorr,
        facts: { port: curr.port_unlocode, from_usd: prev.da_estimate_usd, to_usd: curr.da_estimate_usd, delta_usd: curr.da_estimate_usd - prev.da_estimate_usd },
        sourceRefs: { port_context_id: curr.id, prev_port_context_id: prev.id },
      });
    }
  }

  if (prev.war_risk_level != null && curr.war_risk_level != null && curr.war_risk_level !== prev.war_risk_level) {
    out.push({
      topic: "port_restriction",
      eventKey: `port_restriction:${curr.port_unlocode}:${curr.id}`,
      ports: [curr.port_unlocode],
      portNames: [], regions: [],
      cellIds: [], routeIds: [],
      magnitude: Math.min(Math.abs(curr.war_risk_level - prev.war_risk_level) / 3, 1),
      corroboration: singleSourceCorr,
      facts: { port: curr.port_unlocode, from_level: prev.war_risk_level, to_level: curr.war_risk_level },
      sourceRefs: { port_context_id: curr.id, prev_port_context_id: prev.id },
    });
  }

  return out;
}

// ---------- market-cell index moves ----------

export interface IndexSnapshotRow {
  id: number;
  market_cell_id: number;
  computed_at: string;
  level: number | null;
  n_contributors: number | null;
  is_published: boolean;
  /** cell | route | basin | class — levels differ by MAGNITUDE across grains.
   *  Non-null in the schema (0001: `grain text not null`). */
  grain: string;
}

/**
 * z-score of the latest PUBLISHED level against the cell's own trailing window.
 * Below CELL_MOVE_MIN_HISTORY priors, or with σ = 0, there is no move to
 * report — a flat series jumping once is exactly what we want to catch, but a
 * two-point series is noise wearing a trend costume.
 *
 * The trailing window is filtered to the LATEST row's grain: one market_cell_id
 * can be published at cell grain when contributors are thick and basin grain
 * when they thin out, and a basin level is a different magnitude — pooling them
 * inflates σ and hides real cell moves (or manufactures fake ones).
 */
export function detectCellMove(trailing: IndexSnapshotRow[], latest: IndexSnapshotRow): WatchEvent | null {
  if (!latest.is_published || latest.level == null) return null;
  const priors = trailing.filter((s) => s.is_published && s.level != null && s.id !== latest.id && s.grain === latest.grain);
  if (priors.length < CELL_MOVE_MIN_HISTORY) return null;
  const vals = priors.map((s) => s.level as number);
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
  const sd = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length);
  if (sd === 0) {
    if (latest.level === mean) return null;
    // A first move off a perfectly flat series is reportable but unquantifiable
    // in σ — magnitude from relative change instead. MUST clamp to 1: magnitude
    // is persisted to numeric(4,3) (max 9.999), and a >10× move off a
    // placeholder level would overflow the insert, stall the cursor, and wedge
    // the watcher permanently (the z-branch already clamps — this must too).
    const rel = mean !== 0 ? Math.min(Math.abs(latest.level - mean) / Math.abs(mean), 1) : 1;
    return cellMoveEvent(latest, mean, null, rel);
  }
  const z = (latest.level - mean) / sd;
  if (Math.abs(z) <= CELL_MOVE_MIN_SIGMA) return null;
  return cellMoveEvent(latest, mean, Math.round(z * 100) / 100, Math.min(Math.abs(z) / 3, 1));
}

function cellMoveEvent(latest: IndexSnapshotRow, mean: number, z: number | null, magnitude: number): WatchEvent {
  return {
    topic: "cell_move",
    eventKey: `cell_move:${latest.market_cell_id}:${latest.id}`,
    ports: [],
    portNames: [], regions: [],
    cellIds: [latest.market_cell_id],
    routeIds: [],
    magnitude,
    corroboration: {
      nSources: latest.n_contributors ?? 1,
      singleSource: (latest.n_contributors ?? 1) < 3,
    },
    facts: {
      market_cell_id: latest.market_cell_id,
      level: latest.level,
      trailing_mean: Math.round(mean * 100) / 100,
      z_score: z,
      direction: (latest.level ?? 0) >= mean ? "up" : "down",
    },
    sourceRefs: { market_index_snapshot_id: latest.id },
  };
}
