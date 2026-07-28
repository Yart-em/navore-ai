import { z } from "zod";

/**
 * X17.1 — documentary reachability per port range. Some vessels cannot or
 * will not call certain ranges for paperwork reasons: PSC ban lists, flag/
 * class/age combinations, ISM issues. Rule packs are per-range, named, and a
 * failing vessel is filtered with the rule NAMED — never a silent drop.
 *
 * EU/Paris-MoU is the first pack: the banned-ships list is public and small
 * (refreshed into `regulatory_bans` by the news worker). Detention-rate
 * flags ride the X16.1 ownership registry seed — until procured they are
 * `unknown`, stated.
 */

export interface ReachabilityInput {
  imo: number | null;
  flag: string | null;
  built_year: number | null;
  vessel_class: string | null;
  bannedImos: ReadonlySet<number>;
  /** X16.1's PSC history — unknown until the ownership feed is procured */
  pscDetentions: number | null;
}

export interface ReachabilityVerdict {
  reachable: boolean;
  rule: string | null;
  note: string;
}

export interface RulePack {
  range: string;
  evaluate: (v: ReachabilityInput) => ReachabilityVerdict;
}

/** The age past which Paris MoU targets a vessel for increased inspection
 *  (a targeting flag, not a ban — stated as advisory, never a filter). */
export const PARIS_MOU_ADVISORY_AGE_Y = 25;

export const EU_PARIS_MOU: RulePack = {
  range: "EU",
  evaluate: (v) => {
    if (v.imo != null && v.bannedImos.has(v.imo)) {
      return { reachable: false, rule: "paris_mou_ban", note: "on the Paris MoU banned-ships list — banned from EU ports, the rule named, never a silent drop" };
    }
    if (v.pscDetentions != null && v.pscDetentions >= 3) {
      return { reachable: false, rule: "paris_mou_detention_pattern", note: `${v.pscDetentions} PSC detentions on record — detention-pattern risk of refusal of access` };
    }
    if (v.built_year != null && new Date().getUTCFullYear() - v.built_year >= PARIS_MOU_ADVISORY_AGE_Y) {
      return { reachable: true, rule: null, note: `age ${new Date().getUTCFullYear() - v.built_year}y — Paris MoU inspection-targeting tier (advisory, not a ban)` };
    }
    return { reachable: true, rule: null, note: "no EU/Paris-MoU documentary bar on record" };
  },
};

export const RULE_PACKS: RulePack[] = [EU_PARIS_MOU];

export function evaluateReachability(v: ReachabilityInput, range: string): ReachabilityVerdict {
  const pack = RULE_PACKS.find((p) => p.range.toLowerCase() === range.toLowerCase());
  if (!pack) return { reachable: true, rule: null, note: `no rule pack for range "${range}" — no documentary bar evaluated (named, not assumed clear)` };
  return pack.evaluate(v);
}
