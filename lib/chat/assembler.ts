/**
 * The deterministic context assembler (SOW F14).
 *
 * ONE place, in code, decides what goes into a turn. Not the model, not the
 * call site. Given the same inputs it produces the same prompt, byte for byte —
 * that is what makes an assembled window auditable, and what lets the elision
 * rate be a metric rather than a vibe.
 *
 * Three rules do the real work:
 *
 *  1. WHOLE-UNIT ADMISSION. A unit goes in complete or not at all — knapsack,
 *     never scissors. When it will not fit, we swap it for a smaller *complete*
 *     form (see degrade.ts), we never cut it in half.
 *
 *  2. STABLE CONTENT FIRST. Admission runs in priority order (what matters
 *     most), but EMISSION runs in stability order (what changes least). The
 *     cached prefix is then never invalidated by trimming a volatile layer —
 *     which is the whole reason prompt caching pays for itself here.
 *
 *  3. EVICTION IS DECLARED. Anything dropped or degraded leaves a marker
 *     carrying its id, in the prompt. The model must never mistake an edited
 *     window for the whole truth, and everything omitted stays one tool call
 *     away — completeness by retrievability, not by stuffing.
 */

import { DEGRADE_LADDER, type AssembledContext, type DegradeForm, type Elision, type LayerPlan, type Unit } from "./types";
import { elisionMarker } from "./degrade";
import { DEFAULT_BUDGET_TOKENS, LAYER_CAP_SCALE_BASE, estimateTokens, estimateUnitTokens } from "./tokens";

export const ASSEMBLER_VERSION = "assembler-v1.0";

/**
 * Per-layer caps, from the SOW F14 table.
 *
 * `priority` is admission order — lower goes first, and claims budget first.
 * `emit` is output order — lower is printed first, most-stable to most-volatile.
 * `fixed` layers are contractual and are never trimmed by the budget.
 */
export interface LayerSpec {
  name: string;
  priority: number;
  emit: number;
  cap: number;
  fixed?: boolean;
  /**
   * Obligation-bearing layers may exceed their cap rather than drop content.
   * thread_state carries constraints/decisions/commitments, and F14 is explicit:
   * we compress volume, never obligations.
   */
  neverDrop?: boolean;
  /**
   * The layer's elisions must not name what they hid, nor offer it by id.
   *
   * For an ordinary layer the marker's id IS the recovery path — F14's
   * "completeness by retrievability". For a confidentiality layer it is the
   * opposite: the id is a disclosure and the retrieval must not exist.
   */
  opaqueElisions?: boolean;
}

/**
 * The smallest budget that can hold the contractual layers plus the declaration
 * of what was dropped.
 *
 * Exported so a caller can REFUSE BEFORE IT WRITES. `assembleContext` runs at
 * the end of a turn, by which point the user message is persisted and the
 * compaction cursor has moved — so a budget it cannot satisfy produced a "bad
 * request" that had already mutated the thread. It is a pure function of the
 * two fixed layers, so the check costs nothing.
 */
export function minimumBudgetTokens(
  system: string,
  profile: string,
  neverDrop: { state?: Unit[]; current?: Unit[] } = {},
): number {
  // THE `neverDrop` LAYERS COUNT TOO. The floor covered only the two `fixed`
  // layers, but `state` and `current` are declared "may exceed their cap rather
  // than drop content" — F14 compresses volume, never obligations — so they are
  // just as unskippable and just as much part of the minimum. A caller that
  // passed this exact number got `used = 3381` against `budget = 750` and the
  // refusal it exists to make came after the thread had already been mutated.
  //
  // Measured by RUNNING THE SAME ADMISSION the assembler runs, not by guessing
  // at the smallest form each unit offers. A neverDrop layer is capped by its
  // own `cap` and NOT by the budget still free — that is what "may exceed its
  // cap rather than drop content" means in practice — so what it spends does not
  // depend on the budget at all, and is therefore exactly computable here. A
  // smallest-form estimate was strictly lower than what assembly goes on to
  // spend whenever a wider form fits under the layer cap, which is the ordinary
  // case, so the floor would still have been a number the caller could pass and
  // still blow.
  const layerCost = (spec: LayerSpec, units: Unit[] = []) =>
    units.length === 0 ? 0 : renderLayer(spec, units, spec.cap).used_tokens;

  return estimateTokens(system) + estimateTokens(profile) +
    VARIABLE_LAYER_COUNT * MARKER_RESERVE +
    layerCost(LAYERS.state, neverDrop.state) +
    layerCost(LAYERS.current, neverDrop.current);
}

export const LAYERS: Record<string, LayerSpec> = {
  system: { name: "system", priority: 1, emit: 1, cap: 1500, fixed: true },
  profile: { name: "profile", priority: 6, emit: 2, cap: 200, fixed: true },
  state: { name: "state", priority: 3, emit: 3, cap: 400, neverDrop: true },
  outcomes: { name: "outcomes", priority: 4, emit: 4, cap: 1500 },
  turns: { name: "turns", priority: 5, emit: 5, cap: 1500 },
  // neverDrop: the turn being answered is not optional. Without it a ~9.6k-char
  // paste (one charter-party recap) pushed current_turn past the cap and the
  // whole layer collapsed to a marker — the model asked to answer a message it
  // could not see.
  current: { name: "current", priority: 2, emit: 6, cap: 3000, neverDrop: true },
  /**
   * Desk visibility Layer 2 — what the REST of the firm is seeing, coarsened.
   *
   * LOWEST admission priority and NOT neverDrop, deliberately: every other
   * layer is the desk's own material, and a firm-wide hint must be the first
   * thing to go under pressure rather than compete with an obligation. A small
   * cap for the same reason — this is a pointer, not a report.
   *
   * Emitted between the outcomes and the turns: it is aggregate context like an
   * artifact, and putting it after the current turn would read as an answer.
   */
  siblings: { name: "siblings", priority: 7, emit: 4.5, cap: 250, opaqueElisions: true },
};

/**
 * How many layers are subject to the budget, and therefore how many elision
 * markers must be reserved for. Derived, not typed twice: this was the literal
 * `4` in two places, and a fifth layer would have silently under-reserved.
 */
const VARIABLE_LAYER_COUNT = Object.values(LAYERS).filter((l) => !l.fixed).length;

export interface AssemblyInput {
  /** Layer 1 — system, honesty rules, glossary. Stable, prompt-cached prefix. */
  system: string;
  /** Layer 6 — client profile digest. */
  profile: string;
  /** Layer 3 — thread_state, rendered by compaction.ts through its own ladder. */
  state: Unit[];
  /** Layer 4 — referenced stage outcomes. */
  outcomes: Unit[];
  /** Layer 5 — recent turns verbatim. */
  turns: Unit[];
  /** Layer 2 — the current turn plus retrieval done for it. */
  current: Unit[];
  /**
   * Desk visibility Layer 2 — sibling-desk signals, ALREADY COARSENED.
   *
   * Optional because it is off for every desk until a human opts in, and
   * because an absent lane and an empty one mean the same thing here. What it
   * must never be is raw: `lib/chat/siblings.ts` is the only writer, and it
   * hands over what `coarsenSiblingRows` returned. The assembler cannot tell
   * the difference, which is exactly why the boundary is upstream of it.
   */
  siblings?: Unit[];
  budgetTokens?: number;
}

interface AdmitResult {
  admitted: { unit: Unit; form: DegradeForm; tokens: number }[];
  elided: Elision[];
  used: number;
}

/**
 * Deterministic ordering: weight desc, id asc, then the rendered text.
 *
 * The final tiebreak is not paranoia — Array.sort is stable, so two units with
 * equal (weight, id) would otherwise inherit INPUT order and the prompt would
 * stop being a pure function of its inputs. renderStateUnits gives every
 * constraint the same weight, so this is reachable.
 */
function byAdmissionOrder(a: Unit, b: Unit): number {
  if (a.weight !== b.weight) return b.weight - a.weight;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  const at = a.forms.full ?? a.forms.line ?? "";
  const bt = b.forms.full ?? b.forms.line ?? "";
  return at < bt ? -1 : at > bt ? 1 : 0;
}

/**
 * Emission order. Units carrying `seq` come FIRST, ordered by it; units without
 * follow in admission order.
 *
 * Interleaving the two by weight produced a non-transitive comparator — with
 * A(seq 0, w 1), C(seq 1, w 9) and B(no seq, w 5) you get A<C, C<B and B<A, a
 * cycle. V8 is then free to return anything, and it returned the transcript
 * backwards. A total order is required for "byte-identical prompt" to mean
 * anything across Node versions.
 */
function byEmissionOrder(a: { unit: Unit }, b: { unit: Unit }): number {
  const as = a.unit.seq;
  const bs = b.unit.seq;
  if (as !== undefined && bs === undefined) return -1;
  if (as === undefined && bs !== undefined) return 1;
  if (as !== undefined && bs !== undefined && as !== bs) return as - bs;
  return byAdmissionOrder(a.unit, b.unit);
}

/** Forms in ladder order that this unit actually offers, widest first. */
function offeredForms(unit: Unit): DegradeForm[] {
  return DEGRADE_LADDER.filter((f) => unit.forms[f] !== undefined);
}

/**
 * Fit units into a token cap, stepping each down its degrade ladder as needed.
 *
 * `neverDrop` inverts the failure direction: rather than silently losing an
 * obligation, the layer overruns its cap and the overrun is reported.
 */
function admitUnits(layer: LayerSpec, units: Unit[], cap: number): AdmitResult {
  const ordered = [...units].sort(byAdmissionOrder);
  const admitted: AdmitResult["admitted"] = [];
  const elided: Elision[] = [];
  let used = 0;

  const note = (unit: Unit, form: DegradeForm | null) => {
    elided.push({
      layer: layer.name,
      id: unit.id,
      kind: unit.kind,
      degraded_to: form,
      marker: elisionMarker(unit.kind, unit.id, form),
    });
  };

  for (const unit of ordered) {
    const forms = offeredForms(unit);
    let placed = false;

    for (const form of forms) {
      const text = unit.forms[form]!;
      const cost = estimateUnitTokens(text);
      if (used + cost <= cap) {
        admitted.push({ unit, form, tokens: cost });
        used += cost;
        placed = true;
        // Only a genuine step-down is an elision. Recording one for `full`
        // fabricated entries like "reduced to full for budget" and inflated the
        // elision rate, which is supposed to be a metric rather than a vibe.
        if (form !== "full") note(unit, form);
        break;
      }
    }
    if (placed) continue;

    if (layer.neverDrop && forms.length > 0) {
      // Overrun rather than lose it. Take the genuinely smallest form on offer,
      // by measured size — the ladder is not guaranteed monotonic, so the last
      // rung is not necessarily the narrowest.
      let best = forms[0];
      let bestCost = estimateUnitTokens(unit.forms[best]!);
      for (const f of forms.slice(1)) {
        const c = estimateUnitTokens(unit.forms[f]!);
        if (c < bestCost) { best = f; bestCost = c; }
      }
      admitted.push({ unit, form: best, tokens: bestCost });
      used += bestCost;
      if (best !== "full") note(unit, best);
      continue;
    }

    note(unit, null);
  }

  return { admitted, elided, used };
}

/** At most this many ids are named individually in a tail marker. */
const MARKER_ID_LIMIT = 8;

/**
 * Budget held back per variable layer so its tail marker always fits.
 *
 * Declaring a drop is mandatory — it is the one thing never sacrificed — so
 * without a reserve a layer squeezed to a zero cap still emitted its marker and
 * pushed the assembly over budget, with no neverDrop layer involved. Reserving
 * up front keeps "used_tokens <= budget_tokens" an invariant instead of an
 * aspiration.
 */
const MARKER_RESERVE = 48;

function buildTail(layer: LayerSpec, dropped: Elision[], cap = Infinity): string {
  if (dropped.length === 0) return "";

  // A LAYER MAY BE OPAQUE, and then the tail counts without naming.
  //
  // The generic tail lists ids and promises "retrievable by id". For the
  // sibling layer the id encodes the market cell, so the tail disclosed which
  // cells a colleague is working — beneath the row floor, with no band — and
  // promised a retrieval that must never exist, because the only thing behind
  // a coarsened signal is the raw rows. The COUNT is still stated: a bound that
  // hides how much it hid is the silent truncation this function exists to
  // prevent.
  if (layer.opaqueElisions) {
    const text = `[${dropped.length} de-identified firm-wide signal(s) omitted for budget — ` +
      `not retrievable, not quotable]`;
    return estimateUnitTokens(text) <= cap
      ? text
      : `[${dropped.length} firm-wide signal(s) omitted]`;
  }

  if (dropped.length === 1) {
    // Cap-checked like the multi-drop form. This early return skipped the
    // bound entirely, so a layer squeezed to a zero cap still emitted its
    // marker — small, but it is the same "the marker does not fit" case, and
    // the overrun was then reported as an obligation-bearing layer overrunning.
    const one = dropped[0].marker;
    if (estimateUnitTokens(one) <= cap) return one;
    return `[1 ${layer.name} item omitted for budget; its id does not fit this budget]`;
  }

  // The marker itself has to FIT. Eight uuid ids cost ~120 tokens, so on a small
  // layer the tail alone could exceed the entire cap — `cap - reserve` clamped
  // to 0, the tail was appended anyway, and `used_tokens <= budget_tokens` broke
  // with no neverDrop layer involved, then reported to the desk as "an
  // obligation-bearing layer overran". Naming fewer ids is a real loss, so the
  // COUNT is always stated and the shortfall is always named: the desk is told
  // how many it cannot see, which is the difference between a bound and a
  // silent truncation.
  const head = `[${dropped.length} ${layer.name} items omitted for budget`;
  for (let n = Math.min(MARKER_ID_LIMIT, dropped.length); n > 0; n--) {
    const ids = dropped.slice(0, n).map((d) => d.id);
    const rest = dropped.length - n;
    const text = `${head} — retrievable by id: ${ids.join(", ")}` +
      `${rest > 0 ? ` +${rest} more` : ""}]`;
    if (estimateUnitTokens(text) <= cap) return text;
  }
  return `${head}; ids do not fit this budget]`;
}

/**
 * Render a layer, guaranteeing that any drop is DECLARED in the text.
 *
 * Two passes, no eviction. The previous design admitted greedily and then
 * evicted units to make room for the marker — which broke the guarantee twice
 * over: the marker had already been rendered, so it never named the evicted
 * units (they vanished with no id, no count, nothing), and eviction discarded
 * them whole instead of stepping them down their ladder, destroying a
 * 1495-token artifact that had a 19-token `ref` form available to free a
 * 15-token overflow.
 *
 * Reserving the marker's cost up front and re-admitting is deterministic and
 * cannot desynchronise the marker from what was actually dropped.
 */
function renderLayer(layer: LayerSpec, units: Unit[], cap: number): LayerPlan {
  let result = admitUnits(layer, units, cap);
  let dropped = result.elided.filter((e) => e.degraded_to === null);
  let tail = buildTail(layer, dropped, cap);

  // ITERATE UNTIL THE BODY AND ITS OWN MARKER BOTH FIT.
  //
  // Reserving once from the FIRST pass's dropped set and then building the
  // marker from the second's — which is larger, because reserving evicted more —
  // let the marker outgrow its reserve and the layer overrun its cap. Measured
  // at 29% over on a plain `turns` layer, which breaks `used_tokens <=
  // budget_tokens` with no neverDrop layer involved, and is then reported to the
  // desk as "an obligation-bearing layer overran" — a cause that is not the
  // cause. Convergence is on the pair, because each depends on the other.
  //
  // Each pass either fits or drops at least one more unit, so it terminates; the
  // bound is a backstop. The marker is always built from the FINAL dropped set,
  // which is what keeps it honest about what actually went.
  for (let pass = 0; pass < units.length + 2; pass++) {
    const tailTokens = tail ? estimateUnitTokens(tail) : 0;
    if (result.used + tailTokens <= cap) break;

    const next = admitUnits(layer, units, Math.max(0, cap - tailTokens));
    const nextDropped = next.elided.filter((e) => e.degraded_to === null);
    const nextTail = buildTail(layer, nextDropped, cap);
    const stalled =
      nextDropped.length === dropped.length && next.used === result.used;
    result = next;
    dropped = nextDropped;
    tail = nextTail;
    // A neverDrop layer cannot shed anything; it overruns loudly by design and
    // turn.ts warns. Anything else has simply run out of room to give.
    if (stalled) break;
  }

  const used = result.used + (tail ? estimateUnitTokens(tail) : 0);

  const body = [...result.admitted].sort(byEmissionOrder).map((a) => a.unit.forms[a.form]!);
  if (tail) body.push(tail);

  return {
    name: layer.name,
    priority: layer.priority,
    cap_tokens: cap,
    used_tokens: used,
    admitted: result.admitted.map((a) => ({ id: a.unit.id, form: a.form })),
    elided: result.elided,
    text: body.join("\n"),
  };
}

/**
 * A fixed layer is contractual: included whole, and measured.
 *
 * It can still overrun its cap — renderProfileDigest bounds item counts but not
 * string lengths — so the overrun is reported rather than silently stealing
 * budget from the variable layers.
 */
function fixedLayer(layer: LayerSpec, text: string): LayerPlan {
  const used = estimateTokens(text);
  const elided: Elision[] = [];
  if (used > layer.cap) {
    elided.push({
      layer: layer.name,
      id: layer.name,
      kind: "fixed_layer_overrun",
      degraded_to: "full",
      marker: `[${layer.name} layer is ${used} tokens against a ${layer.cap} cap — ` +
        `contractual, so not trimmed; shorten the source]`,
    });
  }
  return {
    name: layer.name,
    priority: layer.priority,
    cap_tokens: layer.cap,
    used_tokens: used,
    admitted: text ? [{ id: layer.name, form: "full" as DegradeForm }] : [],
    elided,
    text,
  };
}

export function assembleContext(input: AssemblyInput): AssembledContext {
  const budget = input.budgetTokens ?? DEFAULT_BUDGET_TOKENS;
  // X21.7: per-layer caps scale proportionally off the 12k tuning base —
  // UPWARD ONLY. A 12k-or-smaller request assembles byte-identically to the
  // pre-raise behavior (deliberate small budgets are a real instrument —
  // inspection, pressure tests); the default 100k window keeps every
  // layer's share of the room. Elision machinery itself is unchanged.
  const capScale = Math.max(1, budget / LAYER_CAP_SCALE_BASE);
  const layerSpec = (l: LayerSpec): LayerSpec => ({ ...l, cap: Math.round(l.cap * capScale) });

  const plans = new Map<string, LayerPlan>();
  // the FIXED layers' caps are contractual fixed sizes — they do NOT scale
  // with the window (that is what "fixed" means; only the variable layers'
  // shares scale per X21.7)
  plans.set("system", fixedLayer(LAYERS.system, input.system));
  plans.set("profile", fixedLayer(LAYERS.profile, input.profile));

  let spent = plans.get("system")!.used_tokens + plans.get("profile")!.used_tokens;

  // The floor is the contractual layers PLUS one marker's worth for each
  // variable layer, because declaring a drop is never optional. Below that the
  // assembly cannot both respect the budget and stay honest, so it refuses
  // rather than quietly overrunning.
  // One reserve per VARIABLE layer, counted rather than hard-coded — the
  // number was `4` and adding a fifth layer would have under-reserved by one
  // marker, which is the whole budget invariant off by a marker.
  const markerFloor = VARIABLE_LAYER_COUNT * MARKER_RESERVE;
  if (spent + markerFloor > budget) {
    throw new Error(
      `context budget ${budget} cannot hold the fixed layers (${spent} tokens) plus ` +
      `${markerFloor} tokens of elision markers. System prompt and profile digest are ` +
      `contractual, and declaring what was dropped is not optional — raise the budget.`,
    );
  }

  const variable: { spec: LayerSpec; units: Unit[] }[] = [
    { spec: layerSpec(LAYERS.current), units: input.current },
    { spec: layerSpec(LAYERS.state), units: input.state },
    { spec: layerSpec(LAYERS.outcomes), units: input.outcomes },
    { spec: layerSpec(LAYERS.turns), units: input.turns },
    { spec: layerSpec(LAYERS.siblings), units: input.siblings ?? [] },
  ].sort((a, b) => a.spec.priority - b.spec.priority);

  // Hold back one marker's worth for every variable layer still to come, so a
  // later layer can always afford to declare what it dropped.
  let reserveLeft = variable.length * MARKER_RESERVE;

  for (const { spec, units } of variable) {
    reserveLeft -= MARKER_RESERVE;
    // A layer never gets more than its cap, nor more than the budget still free
    // once the remaining layers' marker reserves are set aside.
    const free = budget - spent - reserveLeft;
    const cap = spec.neverDrop ? spec.cap : Math.max(0, Math.min(spec.cap, free));
    const plan = renderLayer(spec, units, cap);
    plans.set(spec.name, plan);
    spent += plan.used_tokens;
  }

  const ordered = [...plans.values()].sort(
    (a, b) => (LAYERS[a.name]?.emit ?? 99) - (LAYERS[b.name]?.emit ?? 99),
  );

  const elisions = ordered.flatMap((p) => p.elided);
  const prompt = ordered.map((p) => p.text).filter((t) => t.length > 0).join("\n\n");

  return {
    assembler_version: ASSEMBLER_VERSION,
    budget_tokens: budget,
    used_tokens: spent,
    layers: ordered,
    elisions,
    prompt,
  };
}
