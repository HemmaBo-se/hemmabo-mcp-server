-- Single transaction. All test rows and synthetic ticks are rolled back.
begin;
set local lock_timeout='2s';
do $$
declare
  b text:=repeat('1',32); h text:=repeat('2',32); i text:=repeat('3',32);
  c text:=repeat('4',32); r text:=repeat('5',32); p text:=repeat('6',32);
  d text:=encode(sha256(convert_to(p||'/'||r||'/'||i||'/'||c,'UTF8')),'hex');
  t timestamptz;
  a text:=repeat('a',64); v text:=repeat('b',64); w text:=repeat('c',64);
  who text;
begin
  if exists(select from standard_test.bookings) or exists(select from standard_test.sweep)
     or exists(select from standard_test.approvals) then raise exception 'use a fresh test schema'; end if;
  foreach who in array array['anon','authenticated','service_role'] loop
    if has_schema_privilege(who,'standard_test','usage') or
       exists (select from pg_class where relnamespace='standard_test'::regnamespace and relkind='r'
         and (not relrowsecurity or has_table_privilege(who,oid,'select,insert,update,delete'))) or
       (select count(*) from pg_proc where pronamespace='public'::regnamespace and
         proname in ('standard_delivery_v1','standard_proof_v1','standard_approval_v1','standard_sweep_tick_v1','standard_sweep_fresh_v1')
         and has_function_privilege(who,oid,'execute')) <> (case when who='service_role' then 5 else 0 end)
    then raise exception 'privilege check failed'; end if;
  end loop;
  if public.standard_proof_v1(d)<>'pending' then raise exception 'unpaired proof'; end if;
  if public.standard_delivery_v1('live',b,h,i,c,r)<>'invalid' then raise exception 'operation'; end if;
  if public.standard_delivery_v1('refund',b,h,i,c,null)<>'invalid' then raise exception 'null'; end if;
  if public.standard_delivery_v1('refund',b,b,i,c,r)<>'invalid' then raise exception 'metadata'; end if;
  if public.standard_delivery_v1('refund',b,h,i,c,r)<>'stored' then raise exception 'refund first'; end if;
  if public.standard_delivery_v1('refund',b,h,i,c,r)<>'stored' then raise exception 'redelivery'; end if;
  if public.standard_delivery_v1('payment',b,h,i,c,r)<>'conflict' then raise exception 'event reuse'; end if;
  if public.standard_delivery_v1('payment',h,b,i,c,p)<>'conflict' then raise exception 'booking'; end if;
  if public.standard_delivery_v1('payment',b,c,i,c,p)<>'conflict' then raise exception 'property'; end if;
  if public.standard_delivery_v1('payment',b,h,c,i,p)<>'conflict' then raise exception 'intent'; end if;
  if public.standard_proof_v1(d)<>'pending' then raise exception 'half pair'; end if;
  if public.standard_delivery_v1('payment',b,h,i,c,p)<>'stored' then raise exception 'payment'; end if;
  if public.standard_proof_v1(a)<>'pending' then raise exception 'wrong proof'; end if;
  if not exists(select from standard_test.bookings where receipt='held' and reconciled_at is null)
     then raise exception 'premature confirmation'; end if;
  if public.standard_proof_v1(d)<>'recorded' then raise exception 'proof'; end if;
  select reconciled_at into strict t from standard_test.bookings where status='confirmed' and needs_attention
    and refunded_minor=1000 and receipt='cancelled' and reconciled_at is not null;
  if public.standard_delivery_v1('payment',b,h,i,c,p)<>'stored' then raise exception 'retry'; end if;
  if public.standard_proof_v1(d)<>'recorded' then raise exception 'proof replay'; end if;
  if not exists(select from standard_test.bookings where reconciled_at=t) then raise exception 'time'; end if;
  if public.standard_approval_v1('save',a,v,600001) then raise exception 'ttl'; end if;
  if not public.standard_approval_v1('save',a,v,600000) then raise exception 'session'; end if;
  if not public.standard_approval_v1('save',a,w,600000) then raise exception 'replace'; end if;
  if public.standard_approval_v1('claim',a,v,0) then raise exception 'old preview'; end if;
  if public.standard_approval_v1('claim',v,w,0) then raise exception 'other session'; end if;
  if not public.standard_approval_v1('claim',a,w,0) then raise exception 'one claim'; end if;
  if public.standard_approval_v1('claim',a,w,0) then raise exception 'replay'; end if;
  perform public.standard_approval_v1('save',a,w,600000);
  update standard_test.approvals set expires_at=clock_timestamp();
  if public.standard_approval_v1('claim',a,w,0) then raise exception 'expired'; end if;
  if public.standard_sweep_fresh_v1() then raise exception 'no heartbeat'; end if;
  perform public.standard_sweep_tick_v1();
  -- statement_timestamp is fixed throughout this block.
  update standard_test.sweep set last_success=statement_timestamp()-interval '899 seconds';
  if not public.standard_sweep_fresh_v1() then raise exception 'healthy'; end if;
  update standard_test.sweep set last_success=statement_timestamp()-interval '900 seconds';
  if public.standard_sweep_fresh_v1() then raise exception 'stale'; end if;
  update standard_test.sweep set last_success=statement_timestamp()+interval '1 second';
  if public.standard_sweep_fresh_v1() then raise exception 'future'; end if;
end; $$;
rollback;
