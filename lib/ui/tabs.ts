/**
 * Tablist keyboard navigation, as a decision rather than as a handler.
 *
 * It lives here because inside the component it could not be tested: an
 * adversarial round switched the cockpit's arrow keys from MANUAL activation
 * (arrows move focus; Enter/Space selects) to AUTOMATIC (arrows select), and
 * the whole suite stayed green — restoring, verbatim, a defect the component's
 * own comment describes at length. Selecting a tab refetches, and the default
 * tab runs a full anomaly-detection cycle that upserts `ops_incidents`,
 * auto-resolves rows and appends an audit entry. Holding ArrowRight for two
 * seconds is ~60 key repeats, so ~60 cycles and ~60 ledger rows.
 *
 * Returning an INTENT rather than calling a setter is what makes the manual/
 * automatic distinction expressible: `focus` and `select` are different
 * outcomes here, and a test can insist that an arrow produces the first.
 */

export type TabIntent =
  | { kind: "focus"; index: number }
  | { kind: "select"; index: number }
  | null;

/**
 * @param key    the KeyboardEvent key
 * @param index  the index of the tab the event fired on
 * @param count  how many tabs there are
 *
 * Returns null when the key is not ours — the caller must not preventDefault
 * on those, or it eats Tab, typing and browser shortcuts.
 */
export function tabIntent(key: string, index: number, count: number): TabIntent {
  if (count <= 0) return null;
  switch (key) {
    // Wrapping is deliberate: ARIA APG specifies it for a tablist, and a
    // keyboard user who cannot get from the last tab to the first by holding
    // one key has to reverse direction for no reason they can see.
    case "ArrowRight": return { kind: "focus", index: (index + 1) % count };
    case "ArrowLeft": return { kind: "focus", index: (index - 1 + count) % count };
    case "Home": return { kind: "focus", index: 0 };
    case "End": return { kind: "focus", index: count - 1 };
    // Explicit activation. The browser fires click for these on a <button>,
    // so the caller does NOT need to select here — but saying so is what makes
    // "arrows do not select" a checkable claim rather than an omission.
    case "Enter":
    case " ": return { kind: "select", index };
    default: return null;
  }
}
