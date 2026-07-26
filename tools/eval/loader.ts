/**
 * Golden-set loading and integrity checks (Eval-Suite-Design.md §2).
 *
 * Sets live as JSON in this directory so the harness runs with no database and
 * no credentials; `store.ts` syncs them to `golden_sets`/`golden_cases` when a
 * service key exists. The file is the source of truth either way — a frozen
 * set that drifts from its checkpoint is a failed load, not a warning.
 */
import { createHash } from "crypto";
import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import { GoldenSet, type GoldenCase, type Task } from "./types";

export const GOLDEN_DIR = join(__dirname, "golden");

export interface LoadIssue {
  level: "error" | "warning";
  message: string;
}

export interface LoadedSet {
  set: GoldenSet;
  issues: LoadIssue[];
  /** stable over case content; a frozen set's fingerprint must not move */
  fingerprint: string;
}

/**
 * Near-duplicate key. The same circular forwarded by five brokers must collapse
 * to one case (§2.2) or it silently five-times its own weight in the metric.
 */
export function dedupeKey(c: GoldenCase): string {
  // Order matters: strip the line-oriented furniture while the lines still
  // exist. Collapsing whitespace first kills the multiline ^> match and
  // forwarded copies then fail to collapse — the bug this guards against.
  const normalized = c.input_text
    .toLowerCase()
    .replace(/-{2,}\s*(original message|forwarded message)[\s\S]*$/i, "")
    .replace(/^[\s\u00a0>|]+/gm, "")
    .replace(/[\s\u00a0]+/g, " ")
    .trim();
  return createHash("sha1").update(`${c.task}:${normalized}`).digest("hex").slice(0, 16);
}

export function fingerprintSet(set: GoldenSet): string {
  const body = set.cases
    .map((c) => `${c.id}|${dedupeKey(c)}|${JSON.stringify(c.expected)}`)
    .sort()
    .join("\n");
  return createHash("sha256").update(`${set.task}:${set.version}:${body}`).digest("hex").slice(0, 16);
}

export function validateSet(raw: unknown): LoadedSet {
  const set = GoldenSet.parse(raw);
  const issues: LoadIssue[] = [];

  const ids = new Set<string>();
  for (const c of set.cases) {
    if (ids.has(c.id)) issues.push({ level: "error", message: `duplicate case id '${c.id}'` });
    ids.add(c.id);
    if (c.task !== set.task) {
      issues.push({ level: "error", message: `case '${c.id}' declares task '${c.task}' inside a '${set.task}' set` });
    }
    if (c.expected === undefined) {
      issues.push({ level: "error", message: `case '${c.id}' has no expected value` });
    }
    // Unadjudicated disagreement is not an error — it must simply not gate.
    if (c.label_quality.double_labeled && c.label_quality.iaa_adjudicated === false) {
      issues.push({
        level: "warning",
        message: `case '${c.id}' is double-labeled and unadjudicated — quarantined from gating`,
      });
    }
  }

  const byKey = new Map<string, string[]>();
  for (const c of set.cases) {
    const k = dedupeKey(c);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k)!.push(c.id);
  }
  for (const [, group] of byKey) {
    if (group.length > 1) {
      issues.push({
        level: "error",
        message: `near-duplicate cases collapse to one input: ${group.join(", ")}`,
      });
    }
  }

  return { set, issues, fingerprint: fingerprintSet(set) };
}

export function loadSet(task: Task, version?: number): LoadedSet {
  const files = readdirSync(GOLDEN_DIR).filter((f) => f.startsWith(`${task}.`) && f.endsWith(".json"));
  if (!files.length) throw new Error(`no golden set on disk for task '${task}'`);
  // Sort NUMERICALLY: `files.sort().at(-1)` puts triage.v10.json before
  // triage.v2.json, so the day a set reaches v10 CI silently gates against a
  // stale version while reporting the lower number.
  const versionOf = (f: string) => {
    const m = /\.v(\d+)\.json$/.exec(f);
    return m ? Number(m[1]) : NaN;
  };
  const picked = version
    ? files.find((f) => versionOf(f) === version)
    : files
        .filter((f) => Number.isFinite(versionOf(f)))
        .sort((a, b) => versionOf(a) - versionOf(b))
        .at(-1);
  if (!picked) throw new Error(`golden set ${task} v${version ?? "latest"} not found`);
  const raw = JSON.parse(readFileSync(join(GOLDEN_DIR, picked), "utf8"));
  const loaded = validateSet(raw);
  // The filename is metadata; the JSON is the truth. If they disagree, every
  // stored run's golden_set_version is wrong.
  if (loaded.set.version !== versionOf(picked)) {
    throw new Error(
      `golden set ${picked} declares version ${loaded.set.version} — filename and contents disagree`,
    );
  }
  // The header promises a frozen set cannot drift; make that real rather than
  // aspirational. A frozen set pins its own fingerprint.
  const declared = (raw as { fingerprint?: string }).fingerprint;
  if (loaded.set.frozen && declared && declared !== loaded.fingerprint) {
    throw new Error(
      `frozen golden set ${picked} has drifted: fingerprint ${loaded.fingerprint} != pinned ${declared}`,
    );
  }
  if (loaded.set.frozen && !declared) {
    loaded.issues.push({
      level: "warning",
      message: `set is frozen but pins no fingerprint — add "fingerprint": "${loaded.fingerprint}" to make drift detectable`,
    });
  }
  const errors = loaded.issues.filter((i) => i.level === "error");
  if (errors.length) {
    throw new Error(`golden set ${picked} is invalid:\n  - ${errors.map((e) => e.message).join("\n  - ")}`);
  }
  return loaded;
}

export function loadAllSets(): LoadedSet[] {
  return readdirSync(GOLDEN_DIR)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => validateSet(JSON.parse(readFileSync(join(GOLDEN_DIR, f), "utf8"))));
}

/** Cases that may not gate: unadjudicated disagreements (§2.3). */
export function gatingCases(set: GoldenSet): GoldenCase[] {
  return set.cases.filter(
    (c) => !(c.label_quality.double_labeled && c.label_quality.iaa_adjudicated === false),
  );
}
