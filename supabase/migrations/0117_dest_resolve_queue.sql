-- 0117 — golden-QA loop 3 (run 4a4f32ac, the X49 golden-QA programme):
-- dest_resolve_queue, the unresolved-destination LOOP-BACK.
--
-- The price phase's dest-capture resolves its distinct AIS destination texts
-- through the deterministic waterfall + the permanent dest_resolutions cache
-- (0111). The residue — texts that resolve NOWHERE — used to just die as
-- discharge_port_unresolved (143 hulls, 4 goldens on the Novo→Bizerte
-- autopsy), and the ENRICH phase's X46.3 model batch never saw them: its
-- drain window is a different cut of vessel_positions, so the model batch
-- and the texts that needed it never met (the X47.D.33a phase-order
-- inversion). This table is the hand-off:
--
--   price  persists the residue (first_seen_at stamped, idempotent on
--          (tenant_id, normalized_text) — a repeat sighting keeps the row);
--   enrich drains it FIRST on its next slice, ahead of/with its window
--          texts, and stamps asked_at when the text went through the batch;
--   a verdict banked in dest_resolutions — INCLUDING a negative one (purpose
--          'unknown', so a genuinely-unresolvable text is never re-bought) —
--          clears the row forever. A transient model failure banks nothing
--          and is re-asked next slice (the X46.3 omission doctrine).

create table if not exists dest_resolve_queue (
  tenant_id       uuid not null references tenants(id),
  normalized_text text not null,           -- normalizeDestText(): lowercase, [^a-z0-9]+ → space
  first_seen_at   timestamptz not null default now(),
  asked_at        timestamptz,             -- null until the enrich phase's dest batch put the text through the model batch
  primary key (tenant_id, normalized_text)
);

comment on table dest_resolve_queue is 'golden-QA loop 3 (X49): price-phase destination residue awaiting the enrich phase X46.3 model batch. A row clears when a verdict banks in dest_resolutions (never re-asked, a negative verdict included); asked_at marks texts already put through the batch — a transient failure re-asks, a bought verdict never does.';

alter table dest_resolve_queue enable row level security;
drop policy if exists read_all on dest_resolve_queue;
create policy read_all on dest_resolve_queue for select using (auth.role() = 'authenticated');

-- platform-internal hand-off: every desk may read the backlog, only the
-- service role writes it (the lane run's price/enrich phases) — the
-- rls-lint ratchet, per the 0111 pattern
revoke insert, update, delete on dest_resolve_queue from anon, authenticated;

notify pgrst, 'reload schema';
