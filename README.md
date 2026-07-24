# Navore AI

Intelligent freight broker — total market visibility, honest numbers.

**Docs (design source of truth):** see the project workspace —
`AI-Freight-Broker-Scope-of-Work.md` (SOW v1.1), `Eval-Suite-Design.md` (v0.2),
`Infrastructure-Checklist.md` (v1.1).

## Stack (SOW §5.1, pilot-trimmed)

- Next.js (App Router, TypeScript) — web cockpit, deployed on Vercel
- Supabase (Postgres + pgvector + TimescaleDB, RLS) — system of record
- Python (FastAPI, stateless, frozen contract) — extraction & engines service (to be added as `services/engines`)
- Unipile — unified inbox ingestion (email / WhatsApp / Telegram)
- OpenRouter — all models (Kimi 3 backbone + eval-selected task models)

## Local development

```bash
npm install
npm run dev
```

## Deployments

Vercel project: `navore-ai` (scope: artem-3603). All deployed files live in this
repo — nothing exists only on Vercel. Local workspace is the single source of truth.
