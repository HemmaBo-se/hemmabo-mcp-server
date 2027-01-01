-- Fresh operator schema only. All synthetic signals roll back.
begin;
do $$
declare
  a text := repeat('a',32);
  b text := repeat('b',32);
  h text := repeat('1',64);
  fn regprocedure := 'public.connect_test_operator_v1(text,text,text,text)'::regprocedure;
begin
  if exists(select from ops_connect_test.signals) then raise exception 'need a fresh fixture'; end if;
  if has_function_privilege('anon',fn,'execute') or has_function_privilege('authenticated',fn,'execute')
     or not has_function_privilege('service_role',fn,'execute') then raise exception 'grant'; end if;
  if has_table_privilege('anon','ops_connect_test.signals','select') or has_table_privilege('authenticated','ops_connect_test.signals','select')
     or has_table_privilege('service_role','ops_connect_test.signals','update') then raise exception 'table'; end if;
  if public.connect_test_operator_v1('status','','','') <> 'ready' then raise exception 'status'; end if;
  if public.connect_test_operator_v1('claim','live',a,'') <> 'invalid' then raise exception 'invalid'; end if;
  if public.connect_test_operator_v1('claim','connect',a,'') <> 'claimed' then raise exception 'first'; end if;
  if public.connect_test_operator_v1('claim','connect',b,'') <> 'held' then raise exception 'second'; end if;
  if public.connect_test_operator_v1('delivered','connect',a,h) <> 'changed' then raise exception 'early'; end if;
  if public.connect_test_operator_v1('accepted','connect',a,h) <> 'ok' then raise exception 'accept'; end if;
  if public.connect_test_operator_v1('delivered','connect',b,h) <> 'changed' then raise exception 'wrong receipt'; end if;
  if public.connect_test_operator_v1('delivered','connect',a,repeat('2',64)) <> 'changed' then raise exception 'wrong id'; end if;
  if public.connect_test_operator_v1('delivered','connect',a,h) <> 'ok' then raise exception 'delivery'; end if;
  if public.connect_test_operator_v1('claim','connect',b,'') <> 'held' then raise exception 'repeat'; end if;
  if public.connect_test_operator_v1('claim','sweep',b,'') <> 'claimed' then raise exception 'other class'; end if;
  if public.connect_test_operator_v1('blocked','sweep',b,'') <> 'ok' then raise exception 'block'; end if;
  if public.connect_test_operator_v1('claim','sweep',a,'') <> 'held' then raise exception 'blocked cooldown'; end if;
  if (select count(*) from ops_connect_test.signals) <> 2 then raise exception 'shape'; end if;
end; $$;
rollback;
