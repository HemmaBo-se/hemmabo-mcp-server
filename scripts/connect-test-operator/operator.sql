-- Independent of booking reads and writes. The four allowed signals are test-only.
create schema ops_connect_test;
revoke all on schema ops_connect_test from public, anon, authenticated, service_role;
create table ops_connect_test.signals (
  signal text primary key check (signal in ('connect','attention','unfinished','sweep')),
  receipt text not null check (receipt ~ '^[0-9a-f]{32}$'),
  stage text not null check (stage in ('claimed','blocked','accepted','delivered')),
  fingerprint text check (fingerprint ~ '^[0-9a-f]{64}$'),
  started_at timestamptz not null,
  observed_at timestamptz not null,
  occurrences bigint not null default 1,
  delivered_at timestamptz
);
alter table ops_connect_test.signals enable row level security;
revoke all on table ops_connect_test.signals from public, anon, authenticated, service_role;

create function public.connect_test_operator_v1(p_action text, p_signal text, p_receipt text, p_lookup text)
returns text language plpgsql security definer set search_path = '' as $$
declare
  t timestamptz := clock_timestamp();
  previous ops_connect_test.signals%rowtype;
begin
  if p_action = 'status' and p_signal = '' and p_receipt = '' and p_lookup = '' then
    perform 1 from ops_connect_test.signals limit 1;
    return 'ready';
  end if;
  if p_signal is null or p_signal not in ('connect','attention','unfinished','sweep')
      or p_receipt is null or p_receipt !~ '^[0-9a-f]{32}$' or p_lookup is null then
    return 'invalid';
  end if;
  if p_action = 'claim' and p_lookup = '' then
    insert into ops_connect_test.signals (signal,receipt,stage,started_at,observed_at)
      values (p_signal,p_receipt,'claimed',t,t)
      on conflict (signal) do nothing;
    if found then return 'claimed'; end if;
    select * into strict previous from ops_connect_test.signals where signal = p_signal for update;
    -- The same incident never produces a second external POST.
    -- A blocked preflight had no send and can be revisited after ten minutes.
    if previous.receipt = p_receipt or previous.started_at > t - (case
      when previous.stage='blocked' then interval '10 minutes' else interval '24 hours' end) then
      update ops_connect_test.signals set occurrences=occurrences+1, observed_at=greatest(observed_at,t)
        where signal=p_signal;
      return 'held';
    end if;
    update ops_connect_test.signals set receipt=p_receipt,stage='claimed',fingerprint=null,
      started_at=t,observed_at=t,occurrences=1,delivered_at=null where signal=p_signal;
    return 'claimed';
  elsif p_action='blocked' and p_lookup='' then
    update ops_connect_test.signals set stage='blocked'
      where signal=p_signal and receipt=p_receipt and stage='claimed';
  elsif p_action='accepted' and p_lookup ~ '^[0-9a-f]{64}$' then
    update ops_connect_test.signals set stage='accepted',fingerprint=p_lookup
      where signal=p_signal and receipt=p_receipt and stage='claimed';
  elsif p_action='delivered' and p_lookup ~ '^[0-9a-f]{64}$' then
    update ops_connect_test.signals set stage='delivered',delivered_at=t
      where signal=p_signal and receipt=p_receipt and stage='accepted' and fingerprint=p_lookup;
  else
    return 'invalid';
  end if;
  if found then return 'ok'; end if;
  return 'changed';
end; $$;
revoke all on function public.connect_test_operator_v1(text,text,text,text) from public, anon, authenticated;
grant execute on function public.connect_test_operator_v1(text,text,text,text) to service_role;
