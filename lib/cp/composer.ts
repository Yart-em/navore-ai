/**
 * CP composer (SOW F11): recap → filled CP from the curated clause library,
 * with the diff view.
 *
 * Composition is deterministic: every library slot fills from our standard
 * position with fixture parameters interpolated; the fallback ladder rides
 * along as the negotiation margin; a counterparty text compares clause by
 * clause — our-position / fallback-N / counterparty-proposal / unresolved.
 * The LLM never writes contract language here: the library does.
 */

export interface ClauseRow {
  clause_text: string;
  our_position: string;
  fallbacks: string[];
}

export interface ComposedClause {
  slot: string;
  text: string;
  fallbacks: string[];
  unresolved_params: string[];
}

export type DiffStatus = "our-position" | "fallback" | "counterparty-proposal" | "unresolved";

export interface ClauseDiff {
  slot: string;
  status: DiffStatus;
  fallback_index?: number;
  counterparty_text?: string;
}

const PARAM_RE = /\{\{(\w+)\}\}/g;

/** Interpolate {{params}} into a template; unknown params stay marked. */
export function interpolate(template: string, params: Record<string, string | number>): { text: string; unresolved: string[] } {
  const unresolved = new Set<string>();
  const text = template.replace(PARAM_RE, (_, key: string) => {
    if (params[key] != null && params[key] !== "") return String(params[key]);
    unresolved.add(key);
    return `[${key}]`;
  });
  return { text, unresolved: [...unresolved] };
}

/** Fill every clause from its standard position. */
export function composeCp(library: ClauseRow[], params: Record<string, string | number>): ComposedClause[] {
  return library.map((c) => {
    const { text, unresolved } = interpolate(c.our_position, params);
    return { slot: c.clause_text, text, fallbacks: c.fallbacks, unresolved_params: unresolved };
  });
}

/**
 * The diff view: counterparty text vs the library, clause by clause.
 * Matching is exact against our position or any fallback — approximate
 * language is the copilot's job, never silently equated here.
 */
export function diffCp(
  composed: ComposedClause[],
  counterparty: Record<string, string>,
): ClauseDiff[] {
  return composed.map((c) => {
    const theirs = counterparty[c.slot];
    if (theirs == null) return { slot: c.slot, status: "unresolved" };
    if (theirs === c.text) return { slot: c.slot, status: "our-position" };
    const fbIdx = c.fallbacks.findIndex((f) => f === theirs);
    if (fbIdx >= 0) return { slot: c.slot, status: "fallback", fallback_index: fbIdx, counterparty_text: theirs };
    return { slot: c.slot, status: "counterparty-proposal", counterparty_text: theirs };
  });
}
