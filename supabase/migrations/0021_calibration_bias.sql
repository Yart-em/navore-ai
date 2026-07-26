-- 0021: rolling calibration bias (SOW F6).
-- Realized voyage results close the loop: median(realized / engine-breakeven − 1)
-- per trade lane over a rolling window. Applied to future estimates AND
-- disclosed — the engine says what its own history says about its numbers.

create table if not exists calibration_bias (
  trade_type     text not null,               -- lane "ECSA→Continent" (class grain later)
  window_days    integer not null default 90,
  bias_pct       numeric(6,3) not null,
  n              integer not null,            -- realized fixtures in the window
  computed_at    timestamptz not null default now(),
  engine_version text not null,
  primary key (trade_type, window_days)
);
alter table calibration_bias enable row level security;  -- service-role only
