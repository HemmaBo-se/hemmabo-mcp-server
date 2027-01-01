-- Isolated empty test schema only, after store.sql and gaps.sql. Roll back all fixtures.
begin;
set local lock_timeout='2s';
do $$
declare
  who text;
  t timestamptz;
begin
  if exists(select from standard_test.sweep) then raise exception 'use a fresh test schema'; end if;
  foreach who in array array['anon','authenticated','service_role'] loop
    if has_schema_privilege(who,'standard_test','usage') or
       has_table_privilege(who,'standard_test.sweep','select,insert,update,delete') or
       has_function_privilege(who,'public.standard_sweep_observe_v2()','execute')<>(who='service_role')
    then raise exception 'privilege check failed'; end if;
  end loop;

  if public.standard_sweep_observe_v2() is not false then raise exception 'no heartbeat'; end if;
  if exists(select from standard_test.sweep) then raise exception 'probe created heartbeat'; end if;
  if public.standard_sweep_tick_v1() is not true then raise exception 'first tick'; end if;
  if public.standard_sweep_observe_v2() is not true then raise exception 'first success'; end if;

  -- The sweep recovered before the scheduler saw the 18m32s outage.
  update standard_test.sweep set last_success=clock_timestamp()-interval '1112 seconds';
  perform public.standard_sweep_tick_v1();
  update standard_test.sweep set last_success=clock_timestamp()-interval '600 seconds';
  perform public.standard_sweep_tick_v1();
  -- statement_timestamp() is fixed for this whole block.
  update standard_test.sweep set last_success=statement_timestamp() returning last_success into strict t;
  if public.standard_sweep_fresh_v1() is not true then raise exception 'manual read'; end if;
  if public.standard_sweep_observe_v2() is not false then raise exception 'recovered gap missed'; end if;
  if public.standard_sweep_observe_v2() is not true then raise exception 'gap reported twice'; end if;
  if not exists(select from standard_test.sweep where last_success=t and gap='quiet')
    then raise exception 'probe moved heartbeat'; end if;

  update standard_test.sweep set last_success=clock_timestamp()-interval '899 seconds';
  perform public.standard_sweep_tick_v1();
  if public.standard_sweep_observe_v2() is not true then raise exception 'short interval'; end if;
  update standard_test.sweep set last_success=clock_timestamp()-interval '900 seconds';
  perform public.standard_sweep_tick_v1();
  if public.standard_sweep_observe_v2() is not false then raise exception 'missed threshold'; end if;

  -- A current outage stays unhealthy until a new success. Recovery does not repeat it.
  update standard_test.sweep set last_success=clock_timestamp()-interval '900 seconds';
  if public.standard_sweep_observe_v2() is not false then raise exception 'stale'; end if;
  if public.standard_sweep_observe_v2() is not false then raise exception 'still stale'; end if;
  if not exists(select from standard_test.sweep where gap='seen') then raise exception 'unobserved'; end if;
  perform public.standard_sweep_tick_v1();
  if public.standard_sweep_observe_v2() is not true then raise exception 'recovery'; end if;

  update standard_test.sweep set last_success=clock_timestamp()+interval '1 hour',gap='pending'
    returning last_success into strict t;
  if public.standard_sweep_observe_v2() is not false then raise exception 'future'; end if;
  perform public.standard_sweep_tick_v1();
  if not exists(select from standard_test.sweep where last_success=t and gap='pending')
    then raise exception 'older tick lost state'; end if;
end; $$;
rollback;
