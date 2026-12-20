-- ============================================================================
-- Saved nectar readings for past seasons — one row per apiary per season.
--
-- WHY. 0014 saved only the current season, one row per apiary. Looking back at
-- a past season (the season picker, ?year=YYYY) still fetched six years from
-- Earth Engine and Open-Meteo every time, and could not share the current
-- season's row: the two windows differ (2022 needs 2017-2022, this season
-- 2021-today), so each would overwrite the other.
--
-- WHAT. A `season` column joins the key. 0 is the current, rolling season (the
-- rows 0014 already made become season 0). A past season is saved under its own
-- year, once, and reused from then on with no fetch at all: its readings never
-- change.
--
-- ORDER ON PROMOTION DAY. Deploy the code first, then run this. Either half on
-- its own only means full fetches (every database step in
-- api/_nectar-readings.ts fails soft), but old code against this schema cannot
-- save, because its upsert names the old one-column key.
--
-- Nothing else depends on this table; it stays safe to empty. Safe to re-run.
-- ============================================================================

alter table public.nectar_readings
  add column if not exists season smallint not null default 0;

comment on column public.nectar_readings.season is
  '0 = the current, rolling season (refreshed each load); a year = that past season, saved once and never refetched.';

-- Swap the key from (apiary_id) to (apiary_id, season).
do $$
begin
  if exists (
    select 1 from pg_constraint
    where conrelid = 'public.nectar_readings'::regclass
      and conname = 'nectar_readings_pkey'
      and pg_get_constraintdef(oid) = 'PRIMARY KEY (apiary_id)'
  ) then
    alter table public.nectar_readings drop constraint nectar_readings_pkey;
    alter table public.nectar_readings add constraint nectar_readings_pkey primary key (apiary_id, season);
  end if;
end $$;

-- Row-level security from 0014 is unchanged: it checks the owner and the
-- apiary, which still covers every season's row.

-- ----------------------------------------------------------------------------
-- Verification:
--   select pg_get_constraintdef(oid) from pg_constraint
--     where conname = 'nectar_readings_pkey';          -- PRIMARY KEY (apiary_id, season)
--   select apiary_id, season, covered_from, fetched_through from public.nectar_readings;
-- ----------------------------------------------------------------------------
