-- 0091 — X42.29(b): the folder on the message row + the sync cursors.
--
-- messages.folder: the ROUTING signal (X28.2's folderPrior finally gets real
-- input on live mail) and an ops dimension (/ops shows per-folder intake).
-- Written by the delta-sync AND the backfill; NOT rewritten when a message
-- moves between folders after landing (first-landing folder is the signal).
--
-- channel_accounts.sync_state: the per-folder high-water marks for the
-- email delta-sync — {folders: {"<folder_id>": {date, id}}, flat: {...}}.
-- A LOST cursor is safe by design (over-fetch + dedup), only slow.

alter table messages add column if not exists folder text;
comment on column messages.folder is 'X42.29(b): the landing folder (item.folders[0]) — routing signal and /ops intake dimension; first-landing wins, moves never rewrite it.';

create index if not exists messages_folder_idx on messages (tenant_id, folder);

alter table channel_accounts add column if not exists sync_state jsonb not null default '{}'::jsonb;
comment on column channel_accounts.sync_state is 'X42.29(a): per-folder high-water marks for the email delta-sync — {folders: {folder_id: {date, id}}, flat: {...}}. Lost cursor = over-fetch + dedup, never loss.';

notify pgrst, 'reload schema';
