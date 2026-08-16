/**
 * X51.5(b) — THE LOOP AS THE DEFAULT RESOLUTION PATH (Artem, 2026-08-16).
 *
 * X51.5 filed the cutover as parity-gated: golden-71 first, retirement after.
 * Artem's direction is that the desk's UI resolves through the loop NOW, so
 * this is the switch — with the parity gate kept alive as a measurement rather
 * than a precondition (`lib/copilot/loop/parity.ts` still runs, and until it
 * has been run on a real order the loop is the default path on an unproven
 * recall). The mitigations that make that a reasonable trade rather than a
 * gamble:
 *
 *   1. The X44 chain is NOT deleted. It is the fallback: a resolution ask that
 *      cannot start a loop falls through to it, and `X51_LOOP_DEFAULT=0` puts
 *      every ask back on it without a deploy.
 *   2. The loop reads the same deterministic plane and composes over the same
 *      persisted board, so a loop board and a chain board are the same rows —
 *      what differs is which instruments were commissioned and in what order.
 *   3. Nothing about the gates changes: they run INSIDE the instruments, so
 *      the path a desk takes to a board cannot skip one.
 *
 * Detection is DETERMINISTIC and narrow (the fallback-router's own doctrine: a
 * router that guesses is worse than the degrade it softens). An ask only
 * becomes a loop when it reads as a resolution ask AND the thread is linked to
 * a cargo order — the two conditions under which the loop has something to
 * resolve and somewhere to put the answer. Everything else keeps the chain.
 */

/** The kill switch. Default ON; `X51_LOOP_DEFAULT=0` reverts to the chain. */
export function loopDefaultEnabled(): boolean {
  return (process.env.X51_LOOP_DEFAULT ?? "1") !== "0";
}

/**
 * Resolution phrasing: the desk asking for TONNAGE against a cargo. Kept
 * narrow on purpose — "what's the market doing", "who owns this ship" and
 * "estimate this voyage" are NOT resolutions and must keep the chain, which
 * answers them in one hop instead of standing up a loop.
 */
const RESOLUTION_PHRASES = [
  /\bfind\s+(me\s+)?(a\s+)?(vessels?|ships?|tonnage|hulls?)\b/i,
  /\b(suitable|available|open)\s+(vessels?|ships?|tonnage)\b/i,
  /\bwho\s+can\s+(lift|carry|load|do|fix|take)\b/i,
  /\bresolve\s+(this\s+)?(cargo|order|stem)?\b/i,
  /\b(tonnage|vessel|ship)\s+(search|screening|list|board)\b/i,
  /\bwhat\s+(vessels?|ships?|tonnage)\b/i,
  /\bcandidates?\s+for\s+(this|the)\s+(cargo|stem|order)\b/i,
  /\bmatch\s+(this\s+)?(cargo|stem|order)\b/i,
  /\bcover\s+(this\s+)?(cargo|stem)\b/i,
];

/** Asks that LOOK like resolutions but are one-shot reads — the chain's job. */
const NOT_RESOLUTION = [
  /\bestimate\b|\bvoyage calc|\btce for\b/i,
  /\blaytime|demurrage|despatch\b/i,
  /\bwho owns\b|\boperator of\b|\bmanager of\b/i,
  /\bdraft (a|an|the)\b|\bwrite (a|an|the)\b|\bemail\b/i,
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
    return { loop: false, reason: "X51_LOOP_DEFAULT=0 — the desk has reverted resolution to the X44 chain" };
  }
  const text = args.message.trim();
  if (NOT_RESOLUTION.some((r) => r.test(text))) {
    return { loop: false, reason: "the ask reads as a one-shot read (estimate / laytime / ownership / drafting), which the chain answers in a hop" };
  }
  const orderId = args.linkedRefs?.cargo_order_id ?? null;
  if (orderId) {
    if (!RESOLUTION_PHRASES.some((r) => r.test(text))) {
      return { loop: false, reason: "the ask does not read as a tonnage resolution — the chain keeps it" };
    }
    return {
      loop: true,
      reason: `a tonnage resolution against order ${orderId.slice(0, 8)} — resolved through the reasoning loop (X51), the desk's default path`,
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
  return { loop: false, reason: "the thread is not linked to a cargo order and the ask does not carry one — the chain keeps it" };
}

/**
 * Does this text carry a cargo order? Deliberately conservative: it must show
 * a CARGO/SIZE signal AND a WINDOW signal AND a PLACE signal, because the cost
 * of a false positive is a registered order nobody asked for. The corn ask —
 * "1/ pmx Brz corn, POL 1sp/1sb Sts/Tub/Pgua/Sfco sellers optn, POD BIK Iran,
 * 2H Sept, 8k pwwd shex" — clears all three.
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
  const place = /\bpol\b|\bpod\b|\bload\b|\bdisch(?:arge)?\b|\bfrom\b.*\bto\b|\b1sp\b|\b1sb\b/.test(t);
  return sizeOrCargo && window && place;
}
