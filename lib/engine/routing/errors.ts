/**
 * Typed failures. Spec §5.5: unknown port, unreachable pair, or over-draught for
 * every gate must surface as an error the engine can flag `sourced:"error"` —
 * never a guessed number. A silently plausible distance is the expensive bug.
 */

export class RoutingError extends Error {
  readonly graph_version: string;
  constructor(message: string, graphVersion: string) {
    super(message);
    this.name = new.target.name;
    this.graph_version = graphVersion;
  }
}

export class UnknownPortError extends RoutingError {
  readonly code: string;
  constructor(code: string, graphVersion: string) {
    super(`unknown port code "${code}" — not in the artifact's port table, and no coordinates supplied`, graphVersion);
    this.code = code;
  }
}

export class UnroutableOriginError extends RoutingError {
  readonly where: string;
  constructor(where: string, lat: number, lon: number, graphVersion: string) {
    super(
      `${where} at ${lat.toFixed(3)},${lon.toFixed(3)} does not snap to navigable water — landlocked, or in an endorheic basin (Caspian, Great Lakes above the seaway)`,
      graphVersion,
    );
    this.where = where;
  }
}

export class NoRouteError extends RoutingError {
  readonly from: string;
  readonly to: string;
  readonly excluded: string[];
  constructor(from: string, to: string, excluded: string[], graphVersion: string) {
    super(
      `no sea route ${from} → ${to}` +
        (excluded.length ? ` with ${excluded.join(", ")} excluded — the exclusion covers the only corridor` : ""),
      graphVersion,
    );
    this.from = from;
    this.to = to;
    this.excluded = excluded;
  }
}
