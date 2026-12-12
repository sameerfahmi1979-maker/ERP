\set ON_ERROR_STOP on
-- Disposable PG17 fixture only. The contract stubs deliberately omit application data.
select current_database()='approval_policy_test' and current_user='r04' as isolated \gset
\if :isolated
\else
  \echo 'Requires the dedicated approval_policy_test database and r04 fixture owner'
  \quit 3
\endif
create schema if not exists erp_private;
do $$
declare n text;
begin
  foreach n in array array['anon','authenticated','service_role'] loop
    if not exists(select from pg_roles where rolname=n) then execute format('create role %I',n); end if;
  end loop;
end $$;
create table if not exists erp_private.global_approval_registry(action text primary key,modes text[] not null);
create table if not exists erp_private.global_approval_policies(
  policy_id uuid, version integer, definition jsonb, status text, company_id bigint, branch_id bigint,
  primary key(policy_id,version)
);
\ir ../../supabase/migrations/20261211120400_global_approval_policy.sql
begin;
set local plpgsql.check_asserts = on;
insert into erp_private.global_approval_registry values
 ('dms.document.file','{automatic,single,multiple,exception_only}'),
 ('admin.access.grant','{single,multiple}');
create function pg_temp.fixture_rule(n int, c int, b int, patch jsonb default '{}')
returns void language plpgsql as $$
declare pid uuid := ('00000000-0000-4000-8000-' || lpad(n::text,12,'0'))::uuid;
begin
  insert into erp_private.global_approval_policies values(pid,1,
    jsonb_build_object('policyId',pid,'version',1,'status','published','companyId',c,'branchId',b,
      'inheritGlobal',c is null,'module','dms','action','dms.document.file','subtype',null,
      'effectiveFrom','2020-01-01T00:00:00Z','effectiveUntil',null,'conditions','{}'::jsonb,
      'mode','single','steps','[{"roleId":8,"rule":"one"}]'::jsonb) || patch,'published',c,b);
end $$;
create function pg_temp.route(facts jsonb default '{}', a text default 'dms.document.file')
returns jsonb language sql as $$ select erp_private.global_approval_policy(a,1,10,'passport',facts) $$;
create function pg_temp.expect_hold(reason text, facts jsonb default '{}', a text default 'dms.document.file')
returns void language plpgsql as $$
begin
  perform pg_temp.route(facts,a);
  raise exception 'Route unexpectedly open, expected %',reason;
exception when sqlstate 'PT409' or sqlstate '22023' then
  if sqlerrm is distinct from reason then raise; end if;
end $$;
do $$
declare who text;
begin
  foreach who in array array['anon','authenticated','service_role'] loop
    assert not has_function_privilege(who,'erp_private.global_approval_policy(text,bigint,bigint,text,jsonb)','execute');
  end loop;
  assert pg_temp.route() is null;
  perform pg_temp.fixture_rule(1,2,20);
  perform pg_temp.fixture_rule(2,1,11);
  perform pg_temp.fixture_rule(3,null,null,'{"inheritGlobal":false}');
  perform pg_temp.fixture_rule(4,1,10,'{"effectiveUntil":"2021-01-01T00:00:00Z"}');
  perform pg_temp.fixture_rule(5,1,10,'{"effectiveFrom":"2099-01-01T00:00:00Z"}');
  assert pg_temp.route() is null;
  perform pg_temp.fixture_rule(6,null,null,'{"subtype":"passport"}');
  assert pg_temp.route()->>'companyId' is null and pg_temp.route() is not null;
  perform pg_temp.fixture_rule(7,1,null);
  assert pg_temp.route()->>'companyId'='1';
  perform pg_temp.fixture_rule(8,1,10,'{"module":null,"action":null}');
  assert pg_temp.route()->>'branchId'='10';
  assert pg_temp.route('{}','unknown.action') is null;
  perform pg_temp.fixture_rule(9,1,10,'{"action":null}');
  assert pg_temp.route()->>'module'='dms';
  perform pg_temp.fixture_rule(10,1,10);
  assert pg_temp.route()->>'action'='dms.document.file';
  perform pg_temp.fixture_rule(11,1,10,'{"subtype":"passport","conditions":{"minAmountMinor":10,"maxAmountMinor":20,"currency":"AED","minEvidenceQuality":90}}');
  perform pg_temp.expect_hold('missing_material_fact');
  perform pg_temp.expect_hold('invalid_policy_facts','{"amountMinor":"20"}');
  perform pg_temp.expect_hold('invalid_policy_facts','{"amountMinor":1.25}');
  perform pg_temp.expect_hold('invalid_policy_facts','{"unknown":true}');
  assert pg_temp.route('{"currency":"USD"}')->>'subtype' is null;
  assert pg_temp.route('{"currency":"AED","amountMinor":10,"evidenceQuality":90}')->>'subtype'='passport';
  assert pg_temp.route('{"currency":"AED","amountMinor":20,"evidenceQuality":95}')->>'subtype'='passport';
  assert pg_temp.route('{"currency":"AED","amountMinor":21,"evidenceQuality":90}')->>'subtype' is null;
  assert pg_temp.route('{"currency":"AED","amountMinor":18,"evidenceQuality":89}')->>'subtype' is null;
  perform pg_temp.fixture_rule(12,1,10,'{"subtype":"passport","mode":"automatic","steps":[]}');
  perform pg_temp.expect_hold('policy_conflict','{"currency":"AED","amountMinor":20,"evidenceQuality":95}');
  perform pg_temp.expect_hold('stricter_parent','{"currency":"USD"}');
  perform pg_temp.fixture_rule(13,1,10,'{"module":"admin","action":"admin.access.grant","mode":"automatic","steps":[]}');
  perform pg_temp.expect_hold('unsupported_mode','{}','admin.access.grant');
  update erp_private.global_approval_policies set status='revoked';
  assert pg_temp.route() is null;
  perform pg_temp.fixture_rule(14,1,10,'{"mode":"exception_only","steps":[],"fallback":[{"roleId":8,"rule":"one"}]}');
  perform pg_temp.expect_hold('missing_material_fact');
  assert pg_temp.route('{"exception":true}')->'fallback'->0->>'roleId'='8';
  assert pg_temp.route('{"exception":false}')->'steps'='[]'::jsonb;
  perform pg_temp.fixture_rule(15,1,null,'{"mode":"multiple","steps":[{"roleId":9,"rule":"all"}],"fallback":[{"roleId":9,"rule":"all"}]}');
  perform pg_temp.expect_hold('stricter_parent','{"exception":true}');
  perform pg_temp.expect_hold('stricter_parent','{"exception":false}');
end $$;
-- T10. Synthetic adapter only, rolled back with this fixture. Neither an
-- absent rule nor an automatic decision classifies an operation as routine.
insert into erp_private.global_approval_registry(action,modes) values
 ('fixture.label.rename',array['routine','no_approval']),
 ('fixture.bank.change',array['single','multiple']),
 ('fixture.label.unclassified',array['no_approval']);
create temporary table fixture_rights(actor int, company int, branch int, action text);
insert into fixture_rights select 7,1,10,action from erp_private.global_approval_registry
 where action like 'fixture.%';
create temporary table fixture_receipts(operation uuid primary key,actor int,company int,branch int,action text);
create function pg_temp.routine_commit(op uuid, who int, c int, b int, act text)
returns boolean language plpgsql as $fixture$
begin
  if not exists(select from fixture_rights g join erp_private.global_approval_registry r using(action)
    where g.actor=who and g.company=c and g.branch=b and g.action=act and r.modes=array['routine','no_approval'])
    then return false; end if;
  if erp_private.global_approval_policy(act,c,b,null,'{}') is not null then return false; end if;
  insert into fixture_receipts values(op,who,c,b,act) on conflict do nothing;
  return exists(select from fixture_receipts where operation=op and actor=who and company=c and branch=b and action=act);
end $fixture$;
do $test$
declare op uuid:=gen_random_uuid();
begin
  assert pg_temp.routine_commit(op,7,1,10,'fixture.label.rename');
  assert pg_temp.routine_commit(op,7,1,10,'fixture.label.rename');
  assert not pg_temp.routine_commit(op,7,1,11,'fixture.label.rename');
  assert not pg_temp.routine_commit(op,7,2,10,'fixture.label.rename');
  assert not pg_temp.routine_commit(op,8,1,10,'fixture.label.rename');
  assert not pg_temp.routine_commit(gen_random_uuid(),7,1,10,'fixture.bank.change');
  assert not pg_temp.routine_commit(gen_random_uuid(),7,1,10,'fixture.label.unclassified');
  assert not pg_temp.routine_commit(gen_random_uuid(),7,1,10,'fixture.unknown');
  delete from fixture_rights where actor=7;
  assert not pg_temp.routine_commit(op,7,1,10,'fixture.label.rename');
  assert (select count(*)=1 from fixture_receipts);
end $test$;
\echo 'T10 explicit routine-only synthetic adapter, scoped access, refusal and replay passed'
rollback;
\echo 'Approval policy isolation, precedence, facts, conflict, inheritance and grants passed'
