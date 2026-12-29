-- ============================================================
-- Scheduled jobs — replaces the "crons" section of vercel.json
-- (Vercel's free plan allows only one run per day per job).
-- Calls the same /api/cron/* routes at the same times (UTC).
-- Safe to run again: jobs with the same name are updated.
--
-- Run once BEFORE this file, with the CRON_SECRET value from Vercel:
--   select vault.create_secret('<CRON_SECRET>', 'cron_secret');
-- ============================================================

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Not exposed through the API
create schema if not exists private;
revoke all on schema private from public;

create or replace function private.call_cron(job_path text)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  secret text;
begin
  select decrypted_secret into secret
  from vault.decrypted_secrets
  where name = 'cron_secret';

  if secret is null then
    raise exception 'cron_secret is missing from Vault';
  end if;

  return net.http_get(
    url := 'https://guessandwin.vercel.app/api/cron/' || job_path,
    headers := jsonb_build_object('Authorization', 'Bearer ' || secret),
    timeout_milliseconds := 60000
  );
end;
$$;

revoke all on function private.call_cron(text) from public;

-- Live sync: checked every minute, but calls the site only when a match is
-- live or near kick-off (same window as src/lib/sync-live-matches.ts)
select cron.schedule('sync-live', '* * * * *', $$
  select private.call_cron('sync-live')
  where exists (
    select 1 from public.matches
    where api_fixture_id is not null
      and (status = 'live'
        or (status <> 'finished'
          and match_start_time between now() - interval '3 hours' and now() + interval '30 minutes'))
  )
$$);

select cron.schedule('ai-bets', '0 * * * *', $$
  select private.call_cron('ai-bets')
  where exists (select 1 from public.matches where status = 'scheduled')
$$);

select cron.schedule('sync-fixtures',    '0 */6 * * *',              $$select private.call_cron('sync-fixtures')$$);
select cron.schedule('sync-events',      '0 */3 * * *',              $$select private.call_cron('sync-events')$$);
select cron.schedule('sync-odds',        '0 6 * * *',                $$select private.call_cron('sync-odds')$$);
select cron.schedule('sync-top-scorers', '0 0,2,4,16,18,20,22 * * *', $$select private.call_cron('sync-top-scorers')$$);
select cron.schedule('refresh-leagues',  '0 0 * * 0',                $$select private.call_cron('refresh-leagues')$$);

-- Keep one week of run history
select cron.schedule('clean-cron-history', '30 3 * * *',
  $$delete from cron.job_run_details where end_time < now() - interval '7 days'$$);
