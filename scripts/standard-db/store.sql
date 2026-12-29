-- Fixed test fixture only. No privileges on existing application objects.
create schema standard_test;
revoke all on schema standard_test from public, anon, authenticated, service_role;
create table standard_test.bookings (
  booking text primary key check (booking ~ '^[0-9a-f]{32}$'),
  property text not null check (property ~ '^[0-9a-f]{32}$' and property <> booking),
  intent text unique not null check (intent ~ '^[0-9a-f]{32}$'),
  charge text unique not null check (charge ~ '^[0-9a-f]{32}$'),
  payment_event text unique check (payment_event ~ '^[0-9a-f]{32}$'),
  refund_event text unique check (refund_event ~ '^[0-9a-f]{32}$'),
  created_at timestamptz not null default clock_timestamp(),
  reconciled_at timestamptz,
  receipt text not null default 'held' check (receipt in ('held','cancelled')),
  status text not null default 'confirmed' check (status='confirmed'),
  needs_attention boolean not null default false,
  refunded_minor integer,
  check (payment_event is distinct from refund_event),
  check (case when reconciled_at is null then
    receipt='held' and not needs_attention and refunded_minor is null
  else
    payment_event is not null and refund_event is not null and receipt='cancelled'
    and needs_attention and refunded_minor is not distinct from 1000
  end)
);
create table standard_test.sweep (
  singleton boolean primary key check (singleton),
  last_success timestamptz not null
);
create table standard_test.approvals (
  session_digest text primary key check (session_digest ~ '^[0-9a-f]{64}$'),
  preview_digest text not null check (preview_digest ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz not null
);
alter table standard_test.bookings enable row level security;
alter table standard_test.sweep enable row level security;
alter table standard_test.approvals enable row level security;
revoke all on all tables in schema standard_test from public, anon, authenticated, service_role;

-- Serialize only this small test journal. Retain at most 64 fixtures. Duplicate
-- deliveries cannot rebind a booking, advance the clock or release a receipt.
create function public.standard_delivery_v1(
  p_kind text, p_booking text, p_property text, p_intent text, p_charge text, p_event text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  previous standard_test.bookings%rowtype;
begin
  if p_kind is null or p_kind not in ('payment','refund') or p_booking=p_property or
    exists(select 1 from unnest(array[p_booking,p_property,p_intent,p_charge,p_event]) x
           where x is null or x !~ '^[0-9a-f]{32}$') then return 'invalid'; end if;
  lock table standard_test.bookings in share row exclusive mode;
  select * into previous from standard_test.bookings where booking=p_booking;
  if found then
    if previous.property<>p_property or previous.intent<>p_intent or previous.charge<>p_charge then
      return 'conflict';
    end if;
    if (p_kind='payment' and previous.payment_event=p_event)
       or (p_kind='refund' and previous.refund_event=p_event) then return 'stored'; end if;
    if (p_kind='payment' and previous.payment_event is not null)
       or (p_kind='refund' and previous.refund_event is not null) then return 'conflict'; end if;
  end if;
  if exists (select 1 from standard_test.bookings where
      (booking<>p_booking and (intent=p_intent or charge=p_charge))
      or p_event in (payment_event,refund_event)) then return 'conflict'; end if;
  if previous.booking is null then
    delete from standard_test.bookings where created_at < clock_timestamp()-interval '30 days';
    if (select count(*) from standard_test.bookings)>=64 then return 'full'; end if;
  end if;
  insert into standard_test.bookings(booking,property,intent,charge,payment_event,refund_event)
  values (p_booking,p_property,p_intent,p_charge,
          case when p_kind='payment' then p_event end, case when p_kind='refund' then p_event end)
  on conflict (booking) do update set
    payment_event=coalesce(standard_test.bookings.payment_event,excluded.payment_event),
    refund_event=coalesce(standard_test.bookings.refund_event,excluded.refund_event);
  return 'stored';
end; $$;

-- Only the independent successful Standard test run can supply the proof.
-- SHA-256 over four truncated hashes, as in scripts/muse-standard-ledger.mjs.
create function public.standard_proof_v1(p_digest text)
returns text language plpgsql security definer set search_path = '' as $$
begin
  if p_digest is null or p_digest !~ '^[0-9a-f]{64}$' then return 'invalid'; end if;
  update standard_test.bookings set reconciled_at=coalesce(reconciled_at,clock_timestamp()),
    receipt='cancelled',needs_attention=true,refunded_minor=1000
  where payment_event is not null and refund_event is not null
    and encode(sha256(convert_to(payment_event||'/'||refund_event||'/'||intent||'/'||charge,'UTF8')),'hex')=p_digest;
  return case when found then 'recorded' else 'pending' end;
end; $$;

-- The server owns expiry and compares the pending preview in the same statement
-- that spends it. Never take a name, address, token, or any raw session material.
create function public.standard_approval_v1(p_action text, p_session text, p_preview text, p_ttl_ms integer)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if p_session is null or p_session !~ '^[0-9a-f]{64}$' or
     p_preview is null or p_preview !~ '^[0-9a-f]{64}$' then return false; end if;
  if p_action='claim' and p_ttl_ms=0 then
    delete from standard_test.approvals where session_digest=p_session
      and preview_digest=p_preview and expires_at>clock_timestamp();
    return found;
  end if;
  if p_action='save' and p_ttl_ms between 1 and 600000 then
    lock table standard_test.approvals in share row exclusive mode;
    delete from standard_test.approvals where expires_at<=clock_timestamp();
    if (select count(*) from standard_test.approvals)>=128 and
       not exists(select 1 from standard_test.approvals where session_digest=p_session) then return false; end if;
    insert into standard_test.approvals(session_digest,preview_digest,expires_at)
      values (p_session,p_preview,clock_timestamp()+p_ttl_ms*interval '1 millisecond')
    on conflict(session_digest) do update set preview_digest=excluded.preview_digest,expires_at=excluded.expires_at;
    return true;
  end if;
  return false;
end; $$;

create function public.standard_sweep_tick_v1()
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  insert into standard_test.sweep values(true, clock_timestamp())
  on conflict(singleton) do update set last_success=greatest(standard_test.sweep.last_success,excluded.last_success);
  return true;
end; $$;
create function public.standard_sweep_fresh_v1()
returns boolean language sql security definer set search_path = '' as $$
  select exists (select 1 from standard_test.sweep
    where last_success <= statement_timestamp() and last_success > statement_timestamp() - interval '900 seconds')
$$;

revoke all on function public.standard_delivery_v1(text,text,text,text,text,text), public.standard_proof_v1(text),
  public.standard_approval_v1(text,text,text,integer), public.standard_sweep_tick_v1(), public.standard_sweep_fresh_v1()
  from public, anon, authenticated;
grant execute on function public.standard_delivery_v1(text,text,text,text,text,text), public.standard_proof_v1(text),
  public.standard_approval_v1(text,text,text,integer), public.standard_sweep_tick_v1(), public.standard_sweep_fresh_v1()
  to service_role;
