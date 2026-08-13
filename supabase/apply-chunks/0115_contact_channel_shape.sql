-- 0115: X48 species 4(b) — fold every bare-string channel entry in
-- contacts.channel_ids into the canonical object shape. The book carried TWO
-- shapes side by side (crm_import's `["x@y"]` next to import/mining's
-- `[{v, source}]`), and dedup-by-email compared one shape and never saw the
-- other — chinabulker's "14 contacts" were 7 people twice, and 3,728 emails
-- sat on >1 contact row.
--
-- Canonical entry: {"v": <string>, "source": "unknown_legacy"} — a legacy
-- string carries no provenance, and inventing one would be worse than
-- naming it unknown. Existing objects pass through UNTOUCHED (their
-- status/type/verified_at are evidence). Non-array values pass through too.
--
-- Idempotent by the WHERE: only a row that still HOLDS a string element is
-- rewritten, so a re-run — and a row already canonical — is a no-op. Writes
-- from the lanes are canonical-only from X48(a) on (the ONE helper,
-- lib/contacts/channels.ts), so this pass converges, it does not chase.

update contacts
set channel_ids = (
  select jsonb_object_agg(entry.k, entry.new_val)
  from (
    select e.key as k,
           case
             when jsonb_typeof(e.value) = 'array' then (
               select jsonb_agg(
                 case
                   when jsonb_typeof(elem) = 'string'
                     then jsonb_build_object('v', elem, 'source', 'unknown_legacy')
                   else elem
                 end
               )
               from jsonb_array_elements(e.value) as elem
             )
             else e.value
           end as new_val
    from jsonb_each(channel_ids) as e
  ) entry
)
where channel_ids is not null
  and exists (
    select 1
    from (
      select e.value as v
      from jsonb_each(channel_ids) as e
      where jsonb_typeof(e.value) = 'array'
    ) arrays, jsonb_array_elements(arrays.v) as elem
    where jsonb_typeof(elem) = 'string'
  );
