-- STRIDE OS · Safe Strava connect
-- 1. A connect attempt is a one-time token tied to the signed-in person who
--    started it. The athlete comes from that row, never from the URL.
-- 2. Strava tokens are only touched by the server functions. The browser sees
--    athlete_strava_status (no tokens), read-only.
-- 3. Editing an imported run keeps its source, so the next sync recognises it
--    instead of adding a duplicate.
begin;

create table public.strava_oauth_states (
  token text primary key default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  athlete_id uuid not null references public.athletes(id) on delete cascade,
  requested_by uuid not null references auth.users(id) on delete cascade,
  expires_at timestamptz not null default now() + interval '10 minutes',
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);
alter table public.strava_oauth_states enable row level security;
revoke all on public.strava_oauth_states from public, anon, authenticated;
grant all on public.strava_oauth_states to service_role;

create function public.begin_strava_link(athlete_row_id uuid)
returns text language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  link_token text;
begin
  if uid is null or not exists (
    select 1 from public.athletes a
    where a.id = athlete_row_id and (a.coach_id = uid or a.athlete_user_id = uid)
  ) then
    raise exception 'not authorized for this athlete';
  end if;
  delete from public.strava_oauth_states
    where requested_by = uid or expires_at < now() - interval '1 day';
  insert into public.strava_oauth_states(athlete_id, requested_by)
    values (athlete_row_id, uid) returning token into link_token;
  return link_token;
end $$;
revoke all on function public.begin_strava_link(uuid) from public, anon;
grant execute on function public.begin_strava_link(uuid) to authenticated;

-- Single use: the update is the lock, so a replayed or raced token gets nothing.
create function public.consume_strava_link(link_token text, user_id uuid)
returns table(athlete_id uuid, coach_id uuid)
language sql security definer set search_path = public as $$
  with used as (
    update public.strava_oauth_states s set consumed_at = now()
    where s.token = link_token and s.requested_by = user_id
      and s.consumed_at is null and s.expires_at > now()
    returning s.athlete_id
  )
  select a.id, a.coach_id from used join public.athletes a on a.id = used.athlete_id
  where a.coach_id = user_id or a.athlete_user_id = user_id;
$$;
revoke all on function public.consume_strava_link(text, uuid) from public, anon, authenticated;
grant execute on function public.consume_strava_link(text, uuid) to service_role;

drop policy if exists "Athletes manage own Strava connection" on public.athlete_strava;
revoke all on public.athlete_strava from anon, authenticated;
revoke all on public.athlete_strava_status from anon, authenticated;
grant select on public.athlete_strava_status to authenticated;

create function public.keep_imported_workout_source()
returns trigger language plpgsql set search_path = public as $$
begin
  if old.source in ('strava','garmin','strava_csv','garmin_csv','manual_import') then
    new.source := old.source;
    new.source_ref := old.source_ref;
  end if;
  return new;
end $$;
create trigger workouts_keep_imported_source
  before update on public.workouts
  for each row execute function public.keep_imported_workout_source();

commit;
