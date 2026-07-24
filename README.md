# Navore AI

Intelligent freight broker — total market visibility, honest numbers.

**Docs (design source of truth):** see the project workspace —
`AI-Freight-Broker-Scope-of-Work.md` (SOW v1.1), `Eval-Suite-Design.md` (v0.2),
`Infrastructure-Checklist.md` (v1.1).

## Stack (SOW §5.1, pilot-trimmed)

- Next.js (App Router, TypeScript) — API + workers, deployed on Vercel
- Supabase (Postgres + pgvector, RLS, native partitioning — TimescaleDB unavailable on Supabase) — system of record
- Unipile — unified inbox ingestion (email / WhatsApp / Telegram)
- OpenRouter — all models (Kimi backbone + eval-selected task models)
- Cloudflare R2 — verbatim raw storage (object lock for audit export)
- Python (FastAPI, stateless) — engines service, deferred; voyage engine v0 runs in TS (`lib/engine/`) until volume justifies the split

## Backend status (2026-07-25)

Zones 1–3 closed loop. All endpoints secret-gated until Supabase Auth is wired.

| Endpoint | Cron | What it does |
|---|---|---|
| `POST /api/ingest/unipile` | — | Zone 1: webhook auth → dedup → tenant resolve → **verbatim R2 before processing** → `messages` |
| `POST/GET /api/workers/extract` | :23 | Zone 2: injection screen (≥0.7 → quarantine) → multi-label triage → JSON-schema extraction → `evidence` (model_id + confidence stamped) |
| `POST/GET /api/workers/resolve` | :41 | Zone 3, deterministic: entity resolution (no silent links <0.9) → common-root dedup → noisy-OR facets → `evidence_facets` |
| `POST/GET /api/workers/anonymize` | :57 | The only door to shared plane: wall rules, ≥24h delay, hierarchical k-anonymity (cell → class grain), `market_index_snapshots` |
| `POST /api/engine/voyage` | — | Deterministic voyage estimator: routing graph + weather margin (Open-Meteo) + bunkering program (given/ask/assume) + canals + war-risk → $/mt ↔ TCE, logged to `estimates` |
| `GET /api/data/open-tonnage` | — | Read API for the UI session: decay-scored corroborated facets with honesty metadata (x-tenant-id header is a pre-auth placeholder) |

Migrations: `supabase/migrations/0001..0005` (all applied to project `hnregoxhlyqwwibqdkty`).

### Env vars (see `.env.example`)

Set in Vercel production+development: `OPENROUTER_API_KEY`, `SUPABASE_URL`,
`INGEST_WEBHOOK_SECRET`, `CRON_SECRET`, `ANON_SALT`.
**Still needed (dashboard-only secrets):** `SUPABASE_SERVICE_ROLE_KEY`
(Supabase → Settings → API), `R2_ACCOUNT_ID` / `R2_ACCESS_KEY_ID` /
`R2_SECRET_ACCESS_KEY` (Cloudflare → R2 → API tokens). Without these the
workers return "not configured" — by design, nothing fails silently.

## Local development

```bash
npm install
npm run dev        # .env.local already holds the dev secrets (gitignored)
```

## Deployments

Vercel project: `navore-ai` (scope: artem-3603). Git-connected — push to `main`
auto-deploys. All deployed files live in this repo; local workspace is the
single source of truth.
