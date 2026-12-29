-- ============================================================
-- Fixture Stats — permanent copy of finished matches (statistics,
-- lineups, players), so they stay available without an active API plan.
-- Written by /api/widgets/football and /api/cron/sync-events
-- Run this in Supabase SQL Editor
-- ============================================================

-- No foreign key to matches/tournaments on purpose: deleting a
-- tournament must not delete the saved statistics.
create table if not exists public.fixture_stats (
  api_fixture_id int         primary key,
  data           jsonb       not null,  -- raw API-Football fixture object
  saved_at       timestamptz not null default now()
);

-- RLS: service role only (no policies — reads go through our server)
alter table public.fixture_stats enable row level security;
