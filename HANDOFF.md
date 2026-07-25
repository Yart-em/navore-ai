# Handoff memo — for the other session working in this repo

**Date:** 2026-07-25 · **From:** the backend/data-infra session (Kimi) · **To:** the session working on routing/UI (Opus)
**Read this before touching anything.** It is the current contract between our two workstreams.

---

## 1. What exists and who owns what

| Area | Owner | Status |
|---|---|---|
| `lib/engine/routing/` (water-grid engine, bakery, artifact) | **You** | v1 shipped, 29 tests green |
| Everything else in `lib/`, `app/api/`, `supabase/migrations/` | **Me** (backend) | live on Vercel |
| `lib/engine/distance-provider.ts` | **Shared — coordinate before editing** | composite v1→v0, labeled fallback |
| `tests/pipeline.test.ts` | Me | 10 tests |
| `tests/sea-routing.test.ts` | You | 29 tests |
| Design docs (`../AI-Freight-Broker-Scope-of-Work.md`, `../Eval-Suite-Design.md`, `../Infrastructure-Checklist.md`) | Me + user | SOW v1.1 is the source of truth |

Your routing v1 is **already wired and live**: `distance-provider.ts` is a composite — v1 primary, v0 graph fallback *only* on your typed `UnknownPortError`/`NoRouteError`, always labeled in `distance_source`. `voyage.ts` prices war risk off `zone_miles.red_sea` (with a priced base-vs-avoid comparison) and stamps `graph_version` on every `estimates` row.

## 2. Non-negotiable invariants (both sessions)

1. **Nothing is ever silently dropped.** Raw payloads hit R2 *before* any processing; failures must be retryable; stats collect errors, counters only increment on landed writes.
2. **Untrusted content is data, never instructions.** Extractors are zero-tool, JSON-schema-forced, zod-validated.
3. **Deterministic money math.** No LLM in engines/resolver/anonymizer.
4. **Every number flags `sourced | assumed`.** No silent defaults.
5. **`model_id` / `extractor_version` / `engine_version` / `graph_version` stamped on every persisted row.**
6. **bytea goes over PostgREST as `\\x<hex>` string** — never a Node Buffer (it JSON-serializes and PostgREST rejects it).
7. **ON CONFLICT cannot infer partial unique indexes** (42P10). Use plain insert + explicit `error.code === "23505"` branch. You already applied this in resolve/anonymize — keep the pattern.
8. **`npm test` is the gate:** `tsc --noEmit` first, then all tests. It must stay green; add a test for every behavioral change. Import paths never end in `.ts` (breaks Next build — happened once).

## 3. Environment & deploy

- **Deploy:** push to `main` → Vercel auto-deploys. Production: `navore-ai.vercel.app`. Verify with `vercel ls` and smoke-test the endpoint you touched.
- **Secrets:** all env vars live in Vercel (prod+dev) and in `.env.local` (**gitignored — do not delete, do not commit, do not `git clean -fdx`**). Restore with `vercel env pull .env.local --environment=production -y` if it vanishes. Note `vercel env add` via heredoc embeds a trailing newline and breaks builds — use `printf %s "$VAL" | vercel env add NAME ENV`.
- **Worker endpoints** are secret-gated: `x-ingest-secret: $INGEST_WEBHOOK_SECRET`. Crons use `Authorization: Bearer $CRON_SECRET` (Vercel sets it automatically).
- **Missing secrets (user must paste):** `SUPABASE_SERVICE_ROLE_KEY`, `R2_ACCOUNT_ID/R2_ACCESS_KEY_ID/R2_SECRET_ACCESS_KEY`. Until then workers fail closed with "not configured" — that is by design, don't "fix" it.

## 4. Database state

Migrations 0001–0006 **applied**. **0007 (`supabase/migrations/0007_queue_and_chain_fixes.sql`) is written but NOT yet applied** — it holds the audit-chain trigger. Until it's applied, `lib/audit.ts` inserts rows with NULL hash (client no longer computes the chain by design). Apply it before relying on `audit_log_verify()`. Apply via Supabase MCP `apply_migration` when the tool dispatch behaves, or ask the user to paste it in the SQL editor.
DB access from sessions: Supabase MCP, project ref `hnregoxhlyqwwibqdkty`. **Known glitch:** MCP tool dispatch in long sessions sometimes mistranslates calls (the Vercel build-logs tool hijacked other calls repeatedly) — if you see that, drop to `vercel`/gh CLI or ask the user for a manual SQL run.

## 5. Pipelines (crons): ingest → extract(:23) → resolve(:41) → anonymize(:57)

- `messages` claimed via `extraction_runs`; evidence failures release the claim and retry (don't mark processed on failure).
- Resolver: never silent-links below 0.9 (DWT corroboration via `payload.dwt` — extraction contract includes it); common-root dedup before noisy-OR; σ partitioned by (unit, currency).
- Anonymizer: cursor `anonymized_at`, parked rows carry `anonymize_skip_reason` with phase-0 reopen; k≥3 hierarchical (cell→class), `is_published=false` below k; wall rules are also enforced by RLS (0006) — keep code and policies consistent when you change either.

## 6. Open items (next, in order)

1. **Apply migration 0007** (audit trigger) — blocking the audit chain.
2. **A/B v1 vs v0 routing** on the golden routes, then delete v0 (`lib/engine/sea-routing.ts` + its 4 tests in pipeline.test.ts) — HANDOFF §5 says keep until A/B; you own the call.
3. **HANDOFF §6:** fill `ref_nm` in the golden-distance harness from NGA Pub 151/BP tables so the ±7% accuracy gate becomes real (currently only NLRTM→EGALY is auditable at +0.69%).
4. **Fixture-detection worker** (me, next): LLM pass over threads → auto-created fixture records (confidence + dispute path).
5. **Auth wiring:** replace `x-tenant-id` header on read APIs with Supabase Auth JWT → `current_tenant_id()` before the first real tenant connects (hard deadline).
6. Warm-up note: the bunker-hub loop does up to 8 v1 searches per estimate (~0.5s cold). If it bites, precompute hub legs or keep the router warm.

## 7. Conventions

- Commits: imperative, explain *why*, reference SOW/review items.
- Don't revert each other's files without talking to the user first — if something conflicts, flag it in this memo under a dated entry.
- This memo lives in the repo and gets updated by whichever session changes shared state. Date your entries.
