-- 0058: outreach waves (X16.6). Blasting the whole shortlist tells the
-- market you're shopping and moves the price against you — staged waves
-- protect leverage. Wave 1 (rings 0–1 + mailbox-known) goes first; wave 2
-- (ring 2 recents) after responses or a timed window; wave 3 the broad tail.
-- Deferred is never discarded: the column says which wave a vessel sits in,
-- and the queue's ordering is the wave, then age.

alter table outreach_log add column if not exists wave smallint not null default 1;

comment on column outreach_log.wave is 'X16.6: 1 = rings 0–1 + mailbox-known (personalized, first); 2 = ring-2 recents (after wave-1 responses or T+24h); 3 = the broad tail (throttled). Every send still passes contact-confirmed + sanctions + human approval.';
