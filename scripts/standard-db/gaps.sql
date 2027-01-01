-- Apply once after store.sql, in a single transaction. Preserve the existing
-- heartbeat. Multiple unobserved gaps are reported together.
alter table standard_test.sweep add column gap text not null default 'quiet'
  check (gap in ('quiet','pending','seen'));

-- A newer success closes a stale period already observed by the scheduler.
-- Otherwise remember any missed interval until the next scheduled observation.
create or replace function public.standard_sweep_tick_v1()
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  insert into standard_test.sweep as s(singleton,last_success) values(true,clock_timestamp())
  on conflict(singleton) do update set
    last_success=excluded.last_success,
    gap=case
      when s.gap='seen' then 'quiet'
      when s.gap='pending' or s.last_success<=excluded.last_success-interval '900 seconds' then 'pending'
      else 'quiet'
    end
  where excluded.last_success>s.last_success;
  return true;
end; $$;

-- Scheduled probes only. The read-only v1 freshness check remains unchanged.
-- 'seen' records an observation, without claiming notification or human receipt.
create function public.standard_sweep_observe_v2()
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  s standard_test.sweep%rowtype;
  observed_at timestamptz;
begin
  select * into s from standard_test.sweep where singleton for update;
  if not found then return false; end if;
  observed_at:=clock_timestamp();
  if s.last_success>observed_at then return false; end if;
  if s.last_success<=observed_at-interval '900 seconds' then
    if s.gap<>'seen' then update standard_test.sweep set gap='seen' where singleton; end if;
    return false;
  end if;
  if s.gap='pending' then
    update standard_test.sweep set gap='quiet' where singleton;
    return false;
  end if;
  return s.gap='quiet';
end; $$;

revoke all on function public.standard_sweep_observe_v2() from public, anon, authenticated;
grant execute on function public.standard_sweep_observe_v2() to service_role;
