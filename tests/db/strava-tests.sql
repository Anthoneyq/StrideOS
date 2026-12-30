-- Strava connect tokens and imported-run source. Uses the fixtures created by
-- rls-trigger-tests.sql (coach c0a0, athletes a1/a2, athlete logins a0a1/a0a2).
\set ON_ERROR_STOP on
\set QUIET on
reset role;

set role authenticated;
select set_config('test.uid', '00000000-0000-0000-0000-00000000a0a2', false);
do $$ begin
  perform public.begin_strava_link('00000000-0000-0000-0000-0000000000a1');
  raise exception 'FAIL S1: another athlete started a connection';
exception when others then if sqlerrm not like '%not authorized%' then raise; end if; end $$;
\echo PASS S1: only the coach or that athlete can start a connection

select set_config('test.uid', '00000000-0000-0000-0000-00000000c0a0', false);
do $$ begin
  perform 1 from public.strava_oauth_states;
  raise exception 'FAIL S2: browser role read connect tokens';
exception when insufficient_privilege then null; end $$;
do $$ begin
  perform access_token from public.athlete_strava;
  raise exception 'FAIL S2: browser role read Strava tokens';
exception when insufficient_privilege then null; end $$;
do $$ begin
  delete from public.athlete_strava_status;
  raise exception 'FAIL S2: browser role changed a connection through the status view';
exception when insufficient_privilege then null; end $$;
do $$ begin
  perform public.consume_strava_link('x', auth.uid());
  raise exception 'FAIL S2: browser role consumed a token';
exception when insufficient_privilege then null; end $$;
\echo PASS S2: the browser cannot read or change tokens

create temp table link(token text);
insert into link select public.begin_strava_link('00000000-0000-0000-0000-0000000000a1');
reset role;
do $$
declare t text := (select token from link); n int;
begin
  select count(*) into n from public.consume_strava_link(t, '00000000-0000-0000-0000-00000000a0a2');
  if n <> 0 then raise exception 'FAIL S3: someone else used the token'; end if;
  select count(*) into n from public.consume_strava_link(t, '00000000-0000-0000-0000-00000000c0a0')
    where athlete_id = '00000000-0000-0000-0000-0000000000a1' and coach_id = '00000000-0000-0000-0000-00000000c0a0';
  if n <> 1 then raise exception 'FAIL S3: the owner could not use the token'; end if;
  select count(*) into n from public.consume_strava_link(t, '00000000-0000-0000-0000-00000000c0a0');
  if n <> 0 then raise exception 'FAIL S3: token worked twice'; end if;
  insert into public.strava_oauth_states(token, athlete_id, requested_by, expires_at)
    values ('old', '00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-00000000c0a0', now() - interval '1 second');
  select count(*) into n from public.consume_strava_link('old', '00000000-0000-0000-0000-00000000c0a0');
  if n <> 0 then raise exception 'FAIL S3: expired token worked'; end if;
end $$;
\echo PASS S3: tokens are personal, single use and expire

insert into public.workouts (coach_id, athlete_id, workout_date, workout_type, source, source_ref)
  values ('00000000-0000-0000-0000-00000000c0a0', '00000000-0000-0000-0000-0000000000a1', '2026-12-20', 'easy', 'strava', 'S-1');
set role authenticated;
update public.workouts set workout_type = 'tempo', source = 'coach_entry' where source_ref = 'S-1';
reset role;
do $$
declare n int;
begin
  perform 1 from public.workouts where source_ref = 'S-1' and source = 'strava' and workout_type = 'tempo';
  if not found then raise exception 'FAIL S4: editing an imported run changed its source'; end if;
  insert into public.workouts (coach_id, athlete_id, workout_date, workout_type, source, source_ref)
    values ('00000000-0000-0000-0000-00000000c0a0', '00000000-0000-0000-0000-0000000000a1', '2026-12-20', 'easy', 'strava', 'S-1')
    on conflict (athlete_id, source, source_ref) do nothing;
  select count(*) into n from public.workouts where source_ref = 'S-1';
  if n <> 1 then raise exception 'FAIL S4: next sync duplicated an edited run'; end if;
end $$;
\echo PASS S4: an edited import keeps its source and is not duplicated
