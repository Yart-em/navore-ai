/**
 * X51.5(b) — THE LOOP AS THE DEFAULT RESOLUTION PATH (Artem, 2026-08-16),
 * broadened to EVERY resolution ask by X55.4 (Artem, 2026-08-24).
 *
 * X51.5 filed the cutover as parity-gated: golden-71 first, retirement after.
 * X55.4 closed that out: the parity gate is a MEASUREMENT, never a precondition
 * (X51's own note), the gate's harness (`lib/copilot/loop/parity.ts`) runs once
 * during the switchover as a recorded artifact, and the X44 chain is RETIRED as
 * a resolution path — its orchestration (the phase relay, the slice self-chains,
 * the chain-watch cron) is gone, and the loop drives the lane's phases as
 * instrument executions. What survives of the old path is the chained CHAT turn
 * for NON-resolution asks (a question, a read, a drafting ask — one hop, no
 * loop) and the deterministic plane the loop reads.
 *
 * What `X51_LOOP_DEFAULT=0` means now: the loop stops being the DEFAULT at the
 * automatic entry points (registration, the chat turn's plan hop). It cannot
 * revert resolution "to the chain" — the chain no longer resolves anything —
 * so a resolution ask with the switch off rides the chat chain's planner, which
 * can start a lane run through `run_matching` but cannot drive its phases; the
 * explicit doors (`resolve_loop`, `lane_trigger`) still start loops, because
 * they are the one resolve path (X47.E0). The switch is an emergency brake on
 * auto-entry, named as such — not a cutover reversal.
 *
 * Detection is DETERMINISTIC (the fallback-router's own doctrine: a router that
 * guesses is worse than the degrade it softens). An ask becomes a loop when it
 * reads as a cargo/tonnage RESOLUTION ask — against a linked order, or carrying
 * the order in itself — and is not one of the precise non-resolution classes
 * (a pure question, a read of the plane, an estimate, an outreach/drafting ask),
 * which the chat chain answers in one hop instead of standing up a run.
 */

/** The default-entry switch (X55.4: auto-entry off, NOT a chain revert — see the header). */
export function loopDefaultEnabled(): boolean {
  return (process.env.X51_LOOP_DEFAULT ?? "1") !== "0";
}

/**
 * Resolution phrasing: the desk asking for TONNAGE against a cargo. X55.4
 * broadened this from the original narrow list to the shapes resolution asks
 * actually arrive in — the narrow phrases are all still here (the first block),
 * the broad block covers the rest. NOT resolutions: "what's the market doing",
 * "who owns this ship", "estimate this voyage", "show me the board" — those
 * keep the chain, which answers them in one hop.
 */
const RESOLUTION_PHRASES = [
  /* ── the original X51.5(b) narrow list — every entry still admitted ── */
  /\bfind\s+(me\s+)?(a\s+)?(vessels?|ships?|tonnage|hulls?)\b/i,
  /\b(suitable|available|open)\s+(vessels?|ships?|tonnage)\b/i,
  /\bwho\s+can\s+(lift|carry|load|do|fix|take)\b/i,
  /\bresolve\s+(this\s+)?(cargo|order|stem)?\b/i,
  /\b(tonnage|vessel|ship)\s+(search|screening|list|board)\b/i,
  /\bwhat\s+(vessels?|ships?|tonnage)\b/i,
  /\bcandidates?\s+for\s+(this|the)\s+(cargo|stem|order)\b/i,
  /\bmatch\s+(this\s+)?(cargo|stem|order)\b/i,
  /\bcover\s+(this\s+)?(cargo|stem)\b/i,
  /* ── X55.4: the broadened shapes — a resolution ask in its real clothes ── */
  /\bany\s+tonnage\b/i,                                            // "any tonnage for this stem?"
  /\btonnage\s+(for|to|against|on)\b/i,                            // a bare tonnage ask
  /\b(vessels?|ships?|hulls?)\s+for\s+(this|the|a)\b/i,            // "vessels for a 30k wheat stem"
  /\b(screen|shortlist|rank)\w*\s+(the\s+|this\s+)?(candidates?|hulls?|vessels?|ships?|tonnage|board)\b/i,
  /\brun\s+(matching|the\s+lane|the\s+board|this\s+(order|stem|cargo))\b/i,
  /\bre-?run\s+(the\s+|this\s+)?(order|cargo|stem|lane|board|matching)\b/i,
  /\bwork\s+(this|the)\s+(order|stem|cargo)\b/i,
  /\bwhat\s+(have|do)\s+we\s+got\b/i,                              // "what have we got for this one"
  /\bwho('s| is|\s+else)\s+(open|free|around)\b/i,                 // "who's open for this window"
];

/**
 * Asks that LOOK like resolutions but are one-shot reads — the chain's job.
 * Precise classes only: an estimate, a laytime calc, an ownership read, a
 * drafting/outreach ask, a market/fact question, or a READ of the plane's
 * current state (the board, a run, the queue) — reading what exists is never
 * a reason to stand up a resolution run.
 */
const NOT_RESOLUTION = [
  /\bestimate\b|\bvoyage calc|\btce for\b/i,
  /\blaytime|demurrage|despatch\b/i,
  /\bwho owns\b|\boperator of\b|\bmanager of\b/i,
  /\bdraft (a|an|the)\b|\bwrite (a|an|the)\b|\bemail\b/i,
  // X55.4: a pure market/fact question is a read, not a resolution
  /\bhow'?s the market\b|\bwhat'?s the market\b|\bmarket doing\b|\bmarket (rates?|levels?) (in|for|at)\b/i,
  // X55.4: a read of EXISTING state — the board/run/sweep as it stands
  /\b(show|read|view|list|status of|where'?s|what'?s on)\b[^.!?]{0,60}\b(board|run|loop|sweep|queue|pipeline|book)\b/i,
];

export interface LoopEntryVerdict {
  /** dispatch a loop for this ask */
  loop: boolean;
  /** why — carried onto the loop row and into the marker, never implicit */
  reason: string;
}

export function loopEntryVerdict(args: {
  message: string;
  linkedRefs?: { cargo_order_id?: string | null } | null;
  /** a retry re-enters the SAME machinery the first ask used (X20.2's spirit) */
  isRetry?: boolean;
}): LoopEntryVerdict {
  if (!loopDefaultEnabled()) {
    return { loop: false, reason: "X51_LOOP_DEFAULT=0 — loop auto-entry is off (X55.4: there is no chain to revert to; the explicit doors — resolve_loop / lane_trigger — still start a loop)" };
  }
  const text = args.message.trim();
  if (NOT_RESOLUTION.some((r) => r.test(text))) {
    return { loop: false, reason: "the ask reads as a one-shot read (estimate / laytime / ownership / drafting / market question / a read of existing state), which the chat chain answers in a hop" };
  }
  const orderId = args.linkedRefs?.cargo_order_id ?? null;
  if (orderId) {
    // X55.4: the resolution reading is admit-wide on a linked thread — the
    // narrow phrases, the broadened tonnage-ask shapes, or a fresh order
    // pasted over the linked one. What stays out is what the exclusions
    // named above, deliberately.
    const admitted = RESOLUTION_PHRASES.some((r) => r.test(text)) || looksLikeAnOrder(text);
    if (!admitted) {
      return { loop: false, reason: "the ask does not read as a tonnage resolution — the chat chain keeps it" };
    }
    return {
      loop: true,
      reason: `a tonnage resolution against order ${orderId.slice(0, 8)} — resolved through the reasoning loop (X51), the one resolve path (X47.E0 / X55.4)`,
    };
  }
  // X51.6 ACT FIRST: an ORDER PASTED INTO CHAT is a resolution ask whose order
  // does not exist yet. The old rule ("no linked order, no loop") is exactly
  // what produced the corn-ask failure — the desk pasted a live order and got
  // "confirm and register" back. The loop takes it and registers it ITSELF.
  if (looksLikeAnOrder(text)) {
    return {
      loop: true,
      reason: "the ask IS an order — the loop registers it itself and resolves it (X51.6 act-first; a 'confirm and register' reply is a failed run by definition)",
    };
  }
  return { loop: false, reason: "the thread is not linked to a cargo order and the ask does not carry one — the chat chain keeps it" };
}

/**
 * Does this text carry a cargo order? Deliberately conservative: it must show
 * a CARGO/SIZE signal AND a WINDOW signal AND a PLACE signal, because the cost
 * of a false positive is a registered order nobody asked for. The corn ask —
 * "1/ pmx Brz corn, POL 1sp/1sb Sts/Tub/Pgua/Sfco sellers optn, POD BIK Iran,
 * 2H Sept, 8k pwwd shex" — clears all three. X55.4 widened the PLACE signal to
 * the bare tonnage-ask shape ("30k wheat Novorossiysk → Mersin, 10-15 Sep"):
 * the arrow/range dash and "ex <load>" carry the same fact the POL/POD words do.
 */
export function looksLikeAnOrder(text: string): boolean {
  const t = text.toLowerCase();
  const sizeOrCargo =
    /\b(pmx|panamax|kmx|kamsarmax|smx|supra(?:max)?|umx|ultra(?:max)?|hmax|handymax|handy(?:size)?|cape(?:size)?|coaster)\b/.test(t) ||
    /\b(corn|maize|wheat|barley|soya|soybeans?|sunflower|rapeseed|canola|fertili[sz]er|urea|clinker|cement|coal|iron ore|bauxite|scrap|hms|sugar|salt|grain)\b/.test(t);
  const window =
    /\b(1h|2h|first half|second half|early|mid|end)\s*(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)/.test(t) ||
    /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s*\d{1,2}\s*[-–/]\s*\d{1,2}/.test(t) ||
    /\blaycan\b|\bspot\b|\bprompt\b/.test(t) ||
    /\b\d{1,2}\s*[-–/]\s*\d{1,2}\s*(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)/.test(t);
  const place =
    /\bpol\b|\bpod\b|\bload\b|\bdisch(?:arge)?\b|\bfrom\b.*\bto\b|\b1sp\b|\b1sb\b/.test(t) ||
    // X55.4: the bare tonnage ask's own place shapes — "A → B", "A –> B", "ex A"
    /(→|–>|-{1,2}>)\s*[a-z]/.test(t) || /\bex\s+[a-z]{3}/.test(t);
  return sizeOrCargo && window && place;
}
