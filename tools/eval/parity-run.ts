/**
 * tools/eval/parity-run.ts — the X55.4 switchover MEASUREMENT (golden-71).
 *
 *   npx tsx tools/eval/parity-run.ts --golden <file.json> --chain <run_id> --loop <run_id>
 *
 * The chain is retired (X55.4); this run is the parity harness's one live
 * firing — a RECORDED measurement, never a gate: the exit code reports usage
 * and I/O failures only, a PARITY NOT MET verdict is a finding to read, not
 * a rollback. What it records, twice over:
 *
 *   1. an artifact in tools/eval/runs/parity-<ts>.json (the store.ts
 *      convention — auditable and diffable without credentials);
 *   2. the audit log, via recordParityReport (the ops plane's memory), when
 *      a service key exists.
 *
 * The verdict text is written to stdout for the HANDOFF note. The golden file
 * is the 71-hull truth as JSON: [{ "imo": number|null, "name": string }, ...].
 * Both run ids are PERSISTED matching_runs (the chain's last board and the
 * loop-driven one) — the script buys nothing and runs no lane.
 */
import { loadEnvFile } from "node:process";
try { loadEnvFile(".env.local"); } catch { /* keys may come from the shell env */ }

import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runParityGate, recordParityReport, type ParityReport } from "@/lib/copilot/loop/parity";
import { RUNS_DIR } from "./store";

function arg(flag: string): string | null {
  const i = process.argv.indexOf(flag);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

async function main(): Promise<number> {
  const goldenPath = arg("--golden");
  const chainRunId = arg("--chain");
  const loopRunId = arg("--loop");
  if (!goldenPath || !chainRunId || !loopRunId) {
    console.error("usage: tsx tools/eval/parity-run.ts --golden <file.json> --chain <run_id> --loop <run_id>");
    return 1;
  }

  let golden: { imo: number | null; name: string }[];
  try {
    const raw = JSON.parse(readFileSync(goldenPath, "utf8")) as unknown;
    if (!Array.isArray(raw) || raw.length === 0) throw new Error("expected a non-empty array");
    golden = raw.map((r) => {
      const row = r as { imo?: unknown; name?: unknown };
      return { imo: typeof row.imo === "number" ? row.imo : null, name: String(row.name ?? "") };
    });
  } catch (e) {
    console.error(`golden set unreadable: ${(e as Error).message}`);
    return 1;
  }

  const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    console.error("SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY required (the boards are read from Postgres)");
    return 1;
  }
  const { createClient } = await import("@supabase/supabase-js");
  const db = createClient(url, key);

  console.log(`golden: ${golden.length} hulls (${goldenPath})`);
  console.log(`chain board: ${chainRunId} · loop board: ${loopRunId}`);
  const report: ParityReport = await runParityGate(db as never, { golden, chain_run_id: chainRunId, loop_run_id: loopRunId });

  // artifact first — the record must survive a db that will not take the append
  mkdirSync(RUNS_DIR, { recursive: true });
  const artifact = join(RUNS_DIR, `parity-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  writeFileSync(artifact, JSON.stringify({ kind: "x51-switchover-measurement", golden: goldenPath, chain_run_id: chainRunId, loop_run_id: loopRunId, ...report }, null, 2));
  console.log(`artifact: ${artifact}`);

  const rec = await recordParityReport(db as never, report, { chain_run_id: chainRunId, loop_run_id: loopRunId, golden: goldenPath });
  console.log(`audit: ${rec.recorded ? "recorded" : "NOT RECORDED"} (${rec.detail})`);

  console.log(`\n${report.verdict}`);
  for (const a of report.axes) console.log(`  ${a.passed ? "✔" : "✖"} ${a.axis}: ${a.note}`);
  if (report.chain_only.length) console.log(`  hulls the loop lost: ${report.chain_only.map((r) => r.name).join(", ")}`);
  if (report.loop_only.length) console.log(`  hulls the loop gained: ${report.loop_only.map((r) => r.name).join(", ")}`);
  // a measurement, not a gate: the verdict never decides the exit code
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e) => { console.error(`parity run failed: ${(e as Error).message}`); process.exit(1); },
);
