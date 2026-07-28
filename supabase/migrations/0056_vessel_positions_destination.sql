-- 0056: vessel_positions.destination_text — the AIS destination field.
--
-- X14.3's departed_ballast state needs a READABLE destination to be an
-- open-on-arrival candidate. The Datalastic sweep parses it
-- (DiscoveredVessel.destinationText) and — until now — dropped it on the
-- floor, which made the third ladder state structurally dead in production
-- (round-1 MEDIUM). The 0001 schema had a destination column on the old
-- partitioned table; 0018's redefinition dropped it. This puts it back.
-- Free text as reported by the network ("CONSTANTA RO", "FOR ORDERS") —
-- resolution to a port code is the consumer's job, never guessed at write.

alter table vessel_positions add column if not exists destination_text text;

comment on column vessel_positions.destination_text is 'AIS-reported destination, free text as broadcast (often empty, sometimes stale). X14.3 departed_ballast reads it as the open-on-arrival hint; resolution via matchPortCode, never a guess at write time.';

notify pgrst, 'reload schema';
