-- 0067: X24.2 — contacts.title (+ seniority). "Chartering coordinator"
-- versus "Chief financial officer" decides who is written to first; there
-- was nowhere to record it. seniority stays nullable text until ordering
-- is automated — a rank invented today would sort wrongly forever.

alter table contacts add column if not exists title text;
alter table contacts add column if not exists seniority text;

comment on column contacts.title is 'X24.2: the person''s role at the company ("chartering coordinator", "CFO") — decides who is written to first.';
comment on column contacts.seniority is 'X24.2: nullable until ordering is automated — never a guessed rank.';

notify pgrst, 'reload schema';
