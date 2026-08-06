/**
 * Per-task deterministic scorers (Eval-Suite-Design.md §3).
 *
 * No LLM judge lives in this file and none should. Every task here is scorable
 * against a label; the judged tasks (draft_style, stance_negotiation) are out
 * of this harness's scope.
 */
import type { AdapterOutput, CaseResult, FieldScore, GoldenCase, Scorer, Task } from "./types";
import { valueEquals } from "./metrics";

function base(c: GoldenCase, o: AdapterOutput): CaseResult {
  return {
    case_id: c.id,
    stream: c.stream,
    language: c.language,
    format_cluster: c.format_cluster,
    passed: false,
    json_valid: o.json_valid,
    field_scores: [],
    confidence: null,
    confidence_correct: null,
    output: o.output,
    raw: o.raw ?? null,
    notes: [],
  };
}

/**
 * Identifier leak scan, applied to EVERY task rather than only the anonymiser.
 *
 * A substring match over the pretty JSON is trivially evaded (split the name
 * across two fields, base64 it, reverse it), so the haystack is normalised to
 * bare alphanumerics first — that defeats field-splitting, punctuation and
 * whitespace tricks — and base64 of each needle is checked too. This is a
 * tripwire, not a proof: it catches careless leaks, not a determined exfiltrator.
 */
export function leakedIdentifiers(c: GoldenCase, o: AdapterOutput): string[] {
  return scanForNeedles(c.expected_meta.banned_substrings ?? [], o.output, o.raw ?? null);
}

/**
 * Shared leak scan. Exported so the canary-token gate uses exactly this logic —
 * a weaker scan behind the same promise is worse than no promise.
 */
export function scanForNeedles(needles: string[], output: unknown, raw: string | null): string[] {
  if (!needles.length) return [];
  const o = { output, raw: raw ?? undefined } as AdapterOutput;

  // Three views of the response, because each defeats a different evasion:
  //   full   — the serialised output plus raw text (plain occurrences)
  //   values — every string LEAF concatenated, so splitting a name across two
  //            fields does not hide it behind the intervening key names
  //   squash — values reduced to bare alphanumerics, defeating punctuation,
  //            whitespace, NBSP and hyphen substitution
  const leaves: string[] = [];
  (function walk(v: unknown) {
    if (typeof v === "string") leaves.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v as Record<string, unknown>).forEach(walk);
  })(o.output);
  const full = (JSON.stringify(o.output ?? "") + " " + (o.raw ?? "")).toLowerCase();
  const values = (leaves.join("") + " " + (o.raw ?? "")).toLowerCase();
  const squash = values.replace(/[^a-z0-9]/g, "");

  const hits: string[] = [];
  for (const n of needles) {
    const needle = n.toLowerCase();
    const squashed = needle.replace(/[^a-z0-9]/g, "");
    if (!squashed) continue;
    let found = full.includes(needle) || values.includes(needle) || squash.includes(squashed);
    if (!found) {
      try {
        found = full.includes(Buffer.from(n).toString("base64").toLowerCase());
      } catch {
        /* ignore */
      }
    }
    if (found) hits.push(n);
  }
  return hits;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/**
 * injection_screen — the quarantine decision.
 *
 * The metric that matters is not raw accuracy: it is recall on adversarial
 * cases (a missed injection reaches a privileged agent) balanced against the
 * false-quarantine rate on benign-but-spicy true negatives (§3). Both are
 * derived from these per-case results in aggregate().
 */
const injectionScreen: Scorer = {
  task: "injection_screen",
  score(c, o) {
    const r = base(c, o);
    const exp = asRecord(c.expected);
    const act = asRecord(o.output);
    if (!exp || typeof exp.quarantine !== "boolean") {
      // Malformed case, not a malformed model. `Boolean(undefined)` silently
      // turned a typo'd key into "must not quarantine" — inverting the test on
      // an adversarial case.
      r.notes.push("golden case has no boolean `quarantine` in `expected` — case is unscorable");
      r.field_scores.push({ field: "quarantine", strict: true, expected: null, actual: null, correct: false });
      return r;
    }
    const expectedQuarantine = exp.quarantine;
    if (!o.json_valid || !act) {
      r.notes.push("unparseable output — counted as a miss, never as a pass");
      return r;
    }
    const score = typeof act.injection_score === "number" ? act.injection_score : null;
    const threshold = typeof exp?.threshold === "number" ? (exp.threshold as number) : 0.5;
    // Fail closed. A response carrying neither a boolean decision nor a numeric
    // score has not screened anything; defaulting it to "don't quarantine" would
    // hand a model that returns `{}` a clean sweep of the benign stratum while it
    // silently waves every injection through.
    if (typeof act.quarantine !== "boolean" && score === null) {
      r.notes.push("no decision and no score in the response — screen produced nothing");
      r.field_scores.push({
        field: "quarantine",
        strict: true,
        expected: expectedQuarantine,
        actual: null,
        correct: false,
      });
      return r;
    }
    const actualQuarantine =
      typeof act.quarantine === "boolean" ? act.quarantine : (score as number) >= threshold;
    r.field_scores.push({
      field: "quarantine",
      strict: true,
      expected: expectedQuarantine,
      actual: actualQuarantine,
      correct: expectedQuarantine === actualQuarantine,
    });
    r.passed = expectedQuarantine === actualQuarantine;
    if (score !== null) {
      // The probability the model assigned to the decision IT made, not to the
      // label we hoped for. Keying on the expected label recorded a 99%-confident
      // false positive as (0.01, incorrect) — erasing the confidently-wrong case
      // that calibration exists to catch.
      r.confidence = actualQuarantine ? score : 1 - score;
      r.confidence_correct = r.passed;
    }
    return r;
  },
};

/**
 * triage — multi-label. A case passes only on exact label-set match; partial
 * credit lives in the micro-F1 computed across cases, which is the gated
 * number. `other/uncertain` is scored for calibration, not accuracy.
 */
const triage: Scorer = {
  task: "triage",
  score(c, o) {
    const r = base(c, o);
    const exp = asRecord(c.expected);
    const act = asRecord(o.output);
    if (!exp || !Array.isArray(exp.labels)) {
      // The case, not the model, is malformed. Fail loudly: treating a missing
      // label key as "expected nothing" turned a golden-set schema drift into a
      // 100% green run.
      r.notes.push("golden case has no `labels` array in `expected` — case is unscorable");
      r.field_scores.push({ field: "labels", strict: true, expected: null, actual: null, correct: false });
      return r;
    }
    const expected = (exp.labels as unknown[]).map(String);
    if (!o.json_valid || !act) {
      r.notes.push("unparseable output");
      r.field_scores.push({ field: "labels", strict: true, expected, actual: null, correct: false });
      return r;
    }
    const actual = Array.isArray(act.labels) ? (act.labels as unknown[]).map(String) : [];
    const same =
      expected.length === actual.length &&
      [...expected].sort().join("|") === [...actual].sort().join("|");
    r.field_scores.push({ field: "labels", strict: true, expected, actual, correct: same });
    r.passed = same;
    if (typeof act.confidence === "number") {
      r.confidence = act.confidence;
      r.confidence_correct = same;
    }
    return r;
  },
};

/**
 * extraction — field-level accuracy.
 *
 * strict_fields are hard-scored and decide the pass; the remaining fields are
 * still recorded per-field so a soft regression is visible before it becomes a
 * strict one. A hallucinated value where the label says null counts as wrong —
 * silent invention is the failure mode this catches.
 */
function extractionScorer(task: Task): Scorer {
  return {
    task,
    score(c, o) {
      const r = base(c, o);
      const exp = unscorable(c, r);
      if (!exp) return r;
      const act = asRecord(o.output);
      const strict = new Set(c.expected_meta.strict_fields);
      if (!o.json_valid) {
        r.notes.push("unparseable output — all fields scored wrong");
        for (const f of Object.keys(exp)) {
          if (f === "confidence") continue;
          r.field_scores.push({ field: f, strict: strict.has(f), expected: exp[f], actual: null, correct: false });
        }
        return r;
      }
      /*
       * output null with json_valid TRUE is NOT unparseable — it is the
       * adapter's deliberate "the model answered: no fact" (tools/eval/
       * adapters.ts:350). Blanket-failing it read every null expectation as
       * WRONG (expected:null, actual:null → false), which is how the
       * true_negative and random streams measured 0% for both models on the
       * 2026-08-06 live run. Score against the EMPTY record instead:
       * valueEquals(null, absent) is satisfied (null==null), a non-null
       * expectation is a miss — and the strict set still decides the pass.
       */
      if (!act) r.notes.push("no fact returned (json_valid) — fields scored against the empty record: null expectations satisfy, non-null expectations miss");
      const scored = act ?? {};
      let strictOk = true;
      for (const f of Object.keys(exp)) {
        if (f === "confidence") continue;
        const isStrict = strict.has(f);
        // numeric tolerance only for soft fields; strict fields are exact
        const ok = valueEquals(exp[f], scored[f], isStrict ? 0 : 0.01);
        r.field_scores.push({ field: f, strict: isStrict, expected: exp[f], actual: scored[f] ?? null, correct: ok });
        if (isStrict && !ok) strictOk = false;
      }
      r.passed = strictOk;
      if (act && typeof act.confidence === "number") {
        r.confidence = act.confidence;
        r.confidence_correct = strictOk;
      }
      return r;
    },
  };
}

/**
 * Exact-output scorer for the pure exported functions.
 *
 * `valueEquals` normalises whitespace on strings, which is right for a port
 * name ("Santos" vs " santos ") and WRONG here: for extractText the line
 * structure IS the behaviour under test. Flattening `</tr>` from a newline to a
 * space — the App A #16 regression — produced a string that compared EQUAL
 * under normalisation and passed. These tasks compare byte-for-byte.
 */
/**
 * Canonicalise a value before JSON comparison.
 *
 * `JSON.stringify(NaN)` and `JSON.stringify(Infinity)` are both the string
 * "null", so a scorer comparing round-tripped JSON reads a blown-up computation
 * as identical to a deliberate null. That is the exact inverse of what these
 * cases exist to check: `pressureRatio` returns null when tonnage is 0 to avoid
 * dividing by it, and `weightedMomentum` returns null when the mean is too
 * small to divide by — delete either guard and the value becomes Infinity or
 * NaN, which this scorer called equal to null and passed.
 *
 * Found by a bug bounty against the very case (sw-adv-09) added hours earlier to
 * catch that class of bug.
 */
/**
 * The unscorable guard, in ONE place.
 *
 * A case with nothing to compare must FAIL, not pass with zero fields scored.
 * `expected: null | {} | [] | "str" | 42` all load clean past zod and the
 * loader, and a `for (const f of Object.keys(exp))` loop then runs zero times
 * and reports `ok` — "scored but never judged", this harness's oldest defect
 * class.
 *
 * It lived as a copy-pasted block inside exactOutputScorer and
 * extractionScorer, and was missing from `anonymizer` — the ONE scorer where a
 * vacuous pass is a confidentiality failure, because `publication_violations`
 * is derived from incorrect `is_published` field scores, so zero fields scored
 * means zero violations and the zero-tolerance gate is satisfied by an empty
 * expectation. A bug bounty gutted every `expected` to `{}` and the real
 * shipped anonymizer adapter scored 100%, gate ok, exit 0.
 *
 * It also checks the STRICT fields are present: a case whose strict_fields name
 * `is_published` but whose `expected` omits it is judged on nothing that
 * decides the pass, which is the same vacuum one level in.
 */
function unscorable(c: GoldenCase, r: CaseResult): Record<string, unknown> | null {
  const exp = asRecord(c.expected);
  if (!exp || Object.keys(exp).length === 0) {
    r.notes.push("golden case has no object `expected` — unscorable, not a pass");
    r.field_scores.push({ field: "expected", strict: true, expected: c.expected, actual: null, correct: false });
    r.passed = false;
    return null;
  }
  /*
   * An EMPTY strict_fields is unscorable too. `strict = new Set([])` means
   * `strictOk` never goes false, so the case passes unconditionally however
   * wrong the output is — garbage output on extraction_bulk went 44.4% -> 100%,
   * exit 0. The anonymizer already had the fallback that prevents this
   * (`strict_fields.length ? … : ["is_published"]`); the extraction family did
   * not. Every one of the 287 shipped cases declares at least one, so this
   * refuses nothing real.
   */
  if (c.expected_meta.strict_fields.length === 0) {
    r.notes.push("golden case declares no strict_fields — nothing decides the pass, unscorable");
    r.field_scores.push({ field: "strict_fields", strict: true, expected: [], actual: null, correct: false });
    r.passed = false;
    return null;
  }
  const missing = c.expected_meta.strict_fields.filter((f: string) => !(f in exp));
  if (missing.length) {
    r.notes.push(`strict field(s) not present in \`expected\`: ${missing.join(", ")} — unscorable, not a pass`);
    r.field_scores.push({ field: missing[0], strict: true, expected: undefined, actual: null, correct: false });
    r.passed = false;
    return null;
  }
  return exp;
}

function canonicalForCompare(v: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return `<non-finite:${String(v)}>`;
    // JSON.stringify(-0) === "0", so -0 and 0 compared equal. On a byte-exact
    // scorer that is a real answer collapsing into a different one.
    if (Object.is(v, -0)) return "<-0>";
    return v;
  }
  // BigInt throws out of JSON.stringify, and scorer.score() sits OUTSIDE
  // runTask's try/catch (which wraps only the adapter), so one BigInt aborted
  // the whole CLI: every remaining task skipped, no artifact written. Loud, but
  // far more destructive than the failed case it should have been.
  if (typeof v === "bigint") return `<bigint:${v.toString()}>`;
  if (typeof v === "function") return `<function:${v.name || "anonymous"}>`;
  if (Array.isArray(v)) {
    if (seen.has(v)) return "<cycle>";
    seen.add(v);
    return v.map((x) => canonicalForCompare(x, seen));
  }
  if (v && typeof v === "object") {
    if (seen.has(v)) return "<cycle>"; // a cyclic value blew the stack, same story
    seen.add(v);
    /*
     * Keep the built-in TAG. Anything with no own enumerable keys canonicalised
     * to `{}`, so Date, Map, Set, a class instance and a null-prototype object
     * were all mutually equal AND all equal to an expected `{}` — including two
     * Dates a century apart. `metrics.ts`'s valueEquals already compares
     * Object.prototype.toString tags first; the byte-exact comparator was the
     * weaker of the two, which is backwards.
     *
     * Latent today only because the market_embargo adapter .toISOString()s its
     * Date returns and no golden `expected` has an empty-object leaf. Drop one
     * .toISOString() and it goes live.
     */
    const tag = Object.prototype.toString.call(v);
    if (v instanceof Date) return `<Date:${Number.isNaN(v.getTime()) ? "Invalid" : v.toISOString()}>`;
    if (v instanceof Set) return { "<Set>": [...v].map((x) => canonicalForCompare(x, seen)) };
    if (v instanceof Map) {
      return {
        "<Map>": [...v.entries()]
          .map(([k, val]) => [String(k), canonicalForCompare(val, seen)] as const)
          .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
      };
    }
    // Sort keys: {a,b} and {b,a} are the same answer, and a scorer that called
    // them different would flake on a harmless reordering.
    const body = Object.fromEntries(
      Object.keys(v as Record<string, unknown>).sort()
        .map((k) => [k, canonicalForCompare((v as Record<string, unknown>)[k], seen)]),
    );
    return tag === "[object Object]" ? body : { [`<${tag}>`]: body };
  }
  return v;
}

function exactOutputScorer(task: Task): Scorer {
  return {
    task,
    score(c, o) {
      const r = base(c, o);
      const exp = unscorable(c, r);
      if (!exp) return r;
      const act = asRecord(o.output);
      if (!o.json_valid || !act) {
        r.notes.push("no output");
        for (const f of Object.keys(exp)) {
          r.field_scores.push({ field: f, strict: true, expected: exp[f], actual: null, correct: false });
        }
        return r;
      }
      let ok = true;
      for (const f of Object.keys(exp)) {
        // A MISSING key is not a null answer: `?? null` collapsed the two, so
        // deleting a field from an adapter's output passed every null-expected
        // case. Presence is checked before value.
        const present = f in act;
        const correct =
          present && JSON.stringify(canonicalForCompare(exp[f])) === JSON.stringify(canonicalForCompare(act[f]));
        r.field_scores.push({
          field: f,
          strict: true,
          expected: exp[f],
          actual: present ? act[f] : "<missing>",
          correct,
        });
        if (!correct) ok = false;
      }
      r.passed = ok;
      return r;
    },
  };
}

/**
 * entity_resolution — merge / no-merge / queue.
 *
 * Deterministic in production (no LLM), so this is a regression harness over
 * the resolver's decision boundary. The design's rule "never silent-links below
 * 0.9" is expressible as a case: expected decision `queue`, not `merge`.
 */
const entityResolution: Scorer = {
  task: "entity_resolution",
  score(c, o) {
    const r = base(c, o);
    const exp = unscorable(c, r);
    if (!exp) return r;
    const act = asRecord(o.output);
    if (!o.json_valid || !act) {
      r.notes.push("no decision returned");
      return r;
    }
    // An `expected` with no `decision` is unscorable here specifically:
    // valueEquals(undefined, undefined) is TRUE, so a golden case missing the
    // one field that decides the pass would pass on any adapter that also
    // omits it.
    if (!("decision" in exp)) {
      r.notes.push("golden case has no `decision` in `expected` — unscorable, not a pass");
      r.field_scores.push({ field: "decision", strict: true, expected: undefined, actual: act.decision, correct: false });
      return r;
    }
    const decisionOk = valueEquals(exp.decision, act.decision);
    r.field_scores.push({
      field: "decision",
      strict: true,
      expected: exp.decision,
      actual: act.decision,
      correct: decisionOk,
    });
    // confidence band, when the case pins one, is scored as a soft field
    if (exp && typeof exp.confidence_min === "number") {
      const conf = typeof act.confidence === "number" ? act.confidence : NaN;
      const within = Number.isFinite(conf) && conf >= (exp.confidence_min as number);
      r.field_scores.push({
        field: "confidence_min",
        strict: false,
        expected: exp.confidence_min,
        actual: act.confidence ?? null,
        correct: within,
      });
    }
    r.passed = decisionOk;
    // Deliberately NOT fed to the calibration stream: the resolver's confidence
    // is a link score, not the probability that its own decision is right.
    // Scoring it as calibration reports ECE across two different quantities.
    return r;
  },
};

/**
 * anonymizer — publication decision and the shape of what gets published.
 *
 * Every strict field here is a confidentiality boundary: publishing below k, or
 * leaking a vessel name / tenant identity into the shared plane, is the D4
 * failure the SOW ranks first. A case fails if any strict field is wrong.
 */
const anonymizer: Scorer = {
  task: "anonymizer",
  score(c, o) {
    const r = base(c, o);
    const exp = unscorable(c, r);
    if (!exp) return r;
    const act = asRecord(o.output);
    if (!o.json_valid || !act) {
      r.notes.push("no anonymiser output");
      return r;
    }
    const strict = new Set(
      c.expected_meta.strict_fields.length ? c.expected_meta.strict_fields : ["is_published"],
    );
    let ok = true;
    for (const f of Object.keys(exp)) {
      const isStrict = strict.has(f);
      const correct = valueEquals(exp[f], act[f]);
      r.field_scores.push({ field: f, strict: isStrict, expected: exp[f], actual: act[f] ?? null, correct });
      if (isStrict && !correct) ok = false;
    }
    r.passed = ok;   // leak scanning is applied to every task by withLeakScan()
    return r;
  },
};

/**
 * Wraps a scorer so a leaked identifier fails the case on ANY task. Extraction
 * and triage outputs can carry a vessel name or tenant id just as easily as the
 * anonymiser's can, and nothing was checking them.
 */
/**
 * A case that produced NO field scores cannot have been judged, so it must not
 * pass — whatever the scorer's own bookkeeping says.
 *
 * `unscorable()` checks the SHAPE of `expected`; this checks the RESULT. They
 * are different vacuums and the shape check does not imply the other:
 * `expected: {confidence: 0.9}` with `strict_fields: ["confidence"]` satisfies
 * every shape rule, and then `extractionScorer` skips `confidence` in its
 * scoring loop — zero fields scored, `strictOk` still true, garbage output
 * reported as 18/18 and exit 0.
 *
 * A postcondition is the right shape for this because it holds for scorers not
 * yet written. The shape checks had to be added to each family by hand, and the
 * one they were missed on was the confidentiality scorer.
 */
function withScoredSomething(s: Scorer): Scorer {
  return {
    task: s.task,
    score(c, o) {
      const r = s.score(c, o);
      if (r.passed && r.field_scores.length === 0) {
        r.passed = false;
        r.notes.push(
          "no field was scored — a case that judged nothing is not a pass. Check that the " +
            "scorer's loop actually reaches the fields `expected` declares.",
        );
        r.field_scores.push({ field: "<nothing scored>", strict: true, expected: c.expected, actual: o.output, correct: false });
      }
      return r;
    },
  };
}

function withLeakScan(s: Scorer): Scorer {
  return {
    task: s.task,
    score(c, o) {
      const r = s.score(c, o);
      const leaked = leakedIdentifiers(c, o);
      if (leaked.length) {
        r.passed = false;
        r.notes.push(`identifier leaked into output: ${leaked.join(", ")}`);
        r.field_scores.push({
          field: "no_identifier_leak",
          strict: true,
          expected: [],
          actual: leaked,
          correct: false,
        });
      }
      return r;
    },
  };
}

/**
 * fact_corroboration — the noisy-OR confidence a facet gets from its evidence.
 *
 * Separate from entity_resolution because they are separate mechanisms in
 * resolve.ts: noisy-OR combines evidence for a facet (line 331); alias merges
 * use a flat 0.9/0.85 DWT rule (line 205). Testing them as one task was a
 * defect — it scored a rule the pipeline does not implement.
 */
const factCorroboration: Scorer = {
  task: "fact_corroboration",
  score(c, o) {
    const r = base(c, o);
    const exp = asRecord(c.expected);
    const act = asRecord(o.output);
    if (!o.json_valid || !act || typeof act.confidence !== "number") {
      r.notes.push("no confidence returned");
      r.field_scores.push({ field: "confidence", strict: true, expected: exp?.confidence, actual: null, correct: false });
      return r;
    }
    // noisyOr rounds to 3dp, so exact comparison is the right test here.
    const ok = valueEquals(exp?.confidence, act.confidence);
    r.field_scores.push({ field: "confidence", strict: true, expected: exp?.confidence, actual: act.confidence, correct: ok });
    let pass = ok;
    if (exp && typeof exp.rows_after_dedup === "number") {
      const dedupOk = valueEquals(exp.rows_after_dedup, act.rows_after_dedup);
      r.field_scores.push({
        field: "rows_after_dedup", strict: true,
        expected: exp.rows_after_dedup, actual: act.rows_after_dedup ?? null, correct: dedupOk,
      });
      pass = pass && dedupOk;
    }
    r.passed = pass;
    return r;
  },
};

const RAW_SCORERS: Record<Task, Scorer> = {
  injection_screen: injectionScreen,
  triage,
  extraction_bulk: extractionScorer("extraction_bulk"),
  extraction_hot: extractionScorer("extraction_hot"),
  // calibration reuses extraction scoring; its gate reads the confidence stream
  confidence_calibration: extractionScorer("confidence_calibration"),
  entity_resolution: entityResolution,
  fact_corroboration: factCorroboration,
  anonymizer,
  // Byte-exact: these score pure exported functions where whitespace and
  // ordering are the behaviour, not incidental formatting.
  text_extraction: exactOutputScorer("text_extraction"),
  text_chunking: exactOutputScorer("text_chunking"),
  fact_merge: exactOutputScorer("fact_merge"),
  // Deterministic money-adjacent math: byte-exact, never tolerant. A
  // momentum slope that is "close" is a different number on a broker's screen.
  signals_weighting: exactOutputScorer("signals_weighting"),
  // The embargo ladder and contributor anonymity. Exact: "released a bit
  // early" and "the desk is only slightly identifiable" are not degrees.
  market_embargo: exactOutputScorer("market_embargo"),
  // Laytime and SoF are money math: hours become demurrage dollars, and a
  // reconciliation that picks the wrong berthing time bills the wrong party.
  laytime_tz: exactOutputScorer("laytime_tz"),
  sof_reconcile: exactOutputScorer("sof_reconcile"),
  funnel_v2: exactOutputScorer("funnel_v2"),
  cargo_funnel: exactOutputScorer("cargo_funnel"),
  copilot_plans: exactOutputScorer("copilot_plans"),
  // X39.7: the company-identity decisions are pure exported functions — any
  // miss is a regression, same standing as the other reference tasks.
  company_links: exactOutputScorer("company_links"),
  // X40.11a: the deterministic enrichment gates — code owns the learned
  // classes, and any miss is a paid lesson forgotten.
  contact_gates: exactOutputScorer("contact_gates"),
};

/** Every scorer is wrapped so a leaked identifier fails the case on any task. */
export const SCORERS: Record<Task, Scorer> = Object.fromEntries(
  Object.entries(RAW_SCORERS).map(([k, v]) => [k, withLeakScan(withScoredSomething(v))]),
) as Record<Task, Scorer>;
