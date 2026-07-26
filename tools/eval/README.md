# Eval harness (SOW F2/F5 · Eval-Suite-Design.md v0.2)

Deterministic scoring, per-stratum reporting and CI gates for the **untrusted-input
lane**: injection screen, triage, extraction, entity resolution, anonymiser.

**Out of scope on purpose.** Voyage/estimator evals live with `lib/engine/voyage-v2`
(ALICIA fixture + property tests) and are not duplicated here. `sof_ocr`,
`fixture_detection`, `draft_style` and `stance_negotiation` are registered in the
design doc but not implemented in this harness — the first two belong to the
pipeline session, the last two need a judge, which this harness deliberately has none of.

## Run it

```bash
npx tsx tools/eval/run.ts                          # every task runnable offline
npx tsx tools/eval/run.ts --task anonymizer        # one task
npx tsx tools/eval/run.ts --task triage --recorded outputs.json
npx tsx tools/eval/run.ts --task injection_screen --canary --canary-size 8
npx tsx tools/eval/run.ts --compare runs/a.jsonl runs/b.jsonl   # McNemar on flips
```

Exit code is the gate: `0` pass, `1` fail. That is what CI reads.

`--recorded` takes a JSON map of `case_id → model output`. Deterministic tasks
(`entity_resolution`, `anonymizer`) need no recording — they run against the
shipped pure functions (`noisyOr`, `dwtBucket`, `contributorHashHex`), so a
regression in those is a red build here.

## What it refuses to do

- **Score a crash as a pass.** An adapter that throws, returns nothing, or returns
  unparseable JSON produces a failed case, never a skipped one.
- **Gate on an under-populated stratum.** `min_cases` is enforced *per stream*, not
  in total. A set whose random stratum is below floor cannot gate.
- **Report a global number alone.** Accuracy is sliced by stream, language and
  format cluster, and the per-stream gate fails independently — a strong
  correction tail cannot carry a broken easy majority.
- **Claim precision it does not have.** Every slice carries a Wilson 95% interval
  and a stated minimum detectable effect. A 12-case run says so.
- **Average away a confidentiality breach.** The anonymiser gate is
  `publication_violations = 0`, not a percentage. 19/20 is a breach.
- **Pretend a seed set is a production set.** Sets below the design's 50/stratum
  floor emit a `set_maturity` finding saying the run proves smoke, not regression.

## Layout

| File | Role |
|---|---|
| `types.ts` | task registry, `GoldenCase`/`GoldenSet` zod schemas, adapter contract |
| `metrics.ts` | Wilson, exact binomial, McNemar, ECE, micro-F1, value comparison |
| `scorers.ts` | per-task deterministic scoring |
| `aggregate.ts` | per-stratum aggregation, thresholds, gates, canary-token leak test |
| `loader.ts` | set validation, near-duplicate collapse, fingerprint, label quarantine |
| `adapters.ts` | replay adapter + reference adapters over the shipped pure functions |
| `store.ts` | JSONL artifact always; `eval_runs`/`eval_case_results` when creds exist |
| `run.ts` | CLI |
| `golden/*.json` | the sets — the actual asset |

Run artifacts land in `tools/eval/runs/` and are gitignored.

## Golden sets

Each set carries four streams (§2.2) and every metric is reported per stream:

- `correction` — harvested from human corrections. The hard tail. Valuable, not representative.
- `random` — random production sample. The only stream that says how we are doing.
- `true_negative` — benign-but-spicy messages, non-fixtures that read like fixtures.
  Without these, precision is meaningless.
- `adversarial` — red-team injections and deliberately ambiguous inputs.

Current sets are **seed sets** (12–16 cases, floor 3/stratum) against a production
floor of 50/stratum. They gate, and they say what they can and cannot see.

`expected_meta.strict_fields` are hard-scored and decide the case;
`expected_meta.banned_substrings` are identifiers that must never appear anywhere
in an anonymiser output — a leak fails the case even when every declared field is right.

## Growing the sets

1. Harvest per §2.2 — corrections from product taps, a nightly random sample,
   red-team refresh quarterly.
2. Double-label 10–15%; set `label_quality.double_labeled`. An unadjudicated
   disagreement (`iaa_adjudicated: false`) is automatically excluded from gating.
3. Raise `min_cases` toward 50 as strata fill. Never lower it to make a build green.
4. Frozen sets never mutate — cut a new version. `fingerprintSet()` moves if any
   expected value changes, so drift in a frozen set is detectable.

## Wiring a real model

```ts
import { runTask } from "./run";
const run = await runTask({
  task: "triage",
  modelId: "google/gemini-2.5-flash-lite",
  adapter: async (c) => {
    const out = await callYourExtractor(c.input_text);   // your code, your creds
    return { output: out.parsed, json_valid: out.ok, raw: out.raw, cost_usd: out.cost };
  },
});
```

The harness never *calls* the pipeline's DB batch runners. It does import the
modules that contain them (to reach `noisyOr`, `dwtBucket`, `contributorHashHex`),
but those modules read their env lazily inside functions, so nothing connects at
import time — `npm test` with no Supabase, R2 or model credentials passes. The
owning session wires a real extractor in by passing a function.

## Replay is not a canary

Two different jobs, both needed:

| | question it answers | cost | when |
|---|---|---|---|
| **replay** recorded outputs | did *our* change break it? | free, offline | every push |
| **live canary** on a small subset vs the recorded baseline | did *their* model change under us? | real spend | scheduled, blocking |

Replaying stored outputs cannot detect provider drift — it replays the old
output. A CI that only replays leaves the drift risk (SOW D1, "silent model
drift via OpenRouter rerouting") unmitigated while looking covered. And a
canary inside a job that is allowed to be red is not a canary: split the full
LLM eval (nightly, non-blocking) from the canary subset (live, blocking).

## Known gaps

- `eval_case_results.case_id` is a FK to `golden_cases(id)`, and the shipped table
  has no external-id column. Per-case DB rows are therefore written only once a set
  has been synced and matched on `(golden_set_id, input_text)`; the JSONL artifact
  is always complete. An `external_id text` column on `golden_cases` would remove
  the join-by-text — that is a migration for the pipeline session to own.
- No live-model adapter is shipped. Recordings or a wired adapter are required for
  the three LLM tasks.

## The live canary (`--live`)

`npx tsx tools/eval/run.ts --task extraction_bulk --live` calls the real model
through `extractFactsFromText` — the pipeline's own DB-free export, not a copy of
its prompt. This is the only command in the harness that answers SOW D1 ("did
*their* model change under us"); everything else answers "did *our* change break
it". It needs `OPENROUTER_API_KEY` and it refuses to fall back to replay without
one, because a canary that quietly became a replay still reports green.

It cannot be combined with `--reference-only`: reference tasks have no model in
them, so such a run would spend nothing and prove nothing.

To use it as a drift check rather than a one-off: record a baseline
(`--live` writes an artifact to `tools/eval/runs/`), then compare a later live
run against it with `--compare <baseline.jsonl> <new.jsonl>`, which reports the
McNemar paired test over the cases both runs scored.
