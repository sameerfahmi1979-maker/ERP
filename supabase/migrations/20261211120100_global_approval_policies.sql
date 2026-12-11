begin;
-- Additive. No active policies, grants to workers, or change to native execution.
create table erp_private.global_approval_registry(
  action text primary key, modes text[] not null check (cardinality(modes)>0)
);
insert into erp_private.global_approval_registry(action,modes) values
  ('dms.document.file',array['single','multiple','automatic','exception_only']),
  ('dms.document.renew',array['single','multiple']),
  ('dms.document.archive',array['single','multiple']),
  ('dms.document.dispose',array['single','multiple']),
  ('dms.profile.qualify',array['single','multiple']),
  ('dms.duplicate.resolve',array['single','multiple']),
  ('hr.leave.decide',array['single','multiple']),
  ('hr.attendance.decide',array['single','multiple']),
  ('hr.overtime.decide',array['single','multiple']),
  ('hr.offer.approve',array['single','multiple']),
  ('hr.employee.terminate',array['single','multiple']),
  ('hr.salary.change',array['single','multiple']),
  ('hr.payroll.approve',array['single','multiple']),
  ('hr.wps.release',array['single','multiple']),
  ('hr.settlement.release',array['single','multiple']),
  ('fleet.loan.approve',array['single','multiple']),
  ('fleet.dispatch.approve',array['single','multiple']),
  ('fleet.rental.approve',array['single','multiple']),
  ('workshop.estimate.approve',array['single','multiple']),
  ('workshop.job.release',array['single','multiple']),
  ('supply.stock.adjust',array['single','multiple']),
  ('supply.fuel.verify',array['single','multiple']),
  ('supply.purchase.commit',array['single','multiple']),
  ('finance.bank.verify',array['single','multiple']),
  ('admin.access.grant',array['single','multiple']),
  ('admin.policy.publish',array['single','multiple']),
  ('admin.master.change',array['single','multiple']),
  ('reports.email.send',array['single','multiple']),
  ('communications.email.send',array['single','multiple']),
  ('reports.export.release',array['single','multiple']);

create table erp_private.global_approval_policies(
  policy_id uuid not null, version integer not null check(version>0),
  company_id bigint references public.owner_companies(id), branch_id bigint references public.branches(id),
  definition jsonb not null, status text not null check(status in ('draft','published','revoked')),
  author_id bigint not null references public.user_profiles(id), publisher_id bigint references public.user_profiles(id),
  changed_at timestamptz not null default clock_timestamp(),
  primary key(policy_id,version),
  check(branch_id is null or company_id is not null),
  check(status is not distinct from definition->>'status'),
  check(status='draft' or (publisher_id is not null and publisher_id<>author_id))
);
create unique index global_approval_one_publication on erp_private.global_approval_policies(policy_id) where status='published';
create index global_approval_lookup on erp_private.global_approval_policies((definition->>'action'),company_id,branch_id) where status='published';
create table erp_private.global_approval_events(
  id bigint generated always as identity primary key, policy_id uuid not null, version integer not null,
  actor_id bigint not null references public.user_profiles(id),
  event text not null check(event in ('save','publish','revoke','supersede')),
  reason text not null check(length(btrim(reason)) between 1 and 1000),
  snapshot jsonb not null, recorded_at timestamptz not null default clock_timestamp(),
  foreign key(policy_id,version) references erp_private.global_approval_policies(policy_id,version)
);
alter table erp_private.global_approval_registry enable row level security;
alter table erp_private.global_approval_policies enable row level security;
alter table erp_private.global_approval_events enable row level security;
revoke all on erp_private.global_approval_registry,erp_private.global_approval_policies,erp_private.global_approval_events from public,anon,authenticated,service_role;

create function erp_private.global_approval_admin() returns bigint
language plpgsql stable security definer set search_path='' as $fn$
declare actor bigint := public.current_user_profile_id();
begin
  if auth.uid() is null or auth.jwt()->>'role' is distinct from 'authenticated'
    or public.f03_current_session_valid() is not true or public.current_user_is_global_admin() is not true
    or not exists (
      select 1 from public.user_profiles p join public.user_roles a on a.user_profile_id=p.id
      join public.roles r on r.id=a.role_id where p.id=actor and p.auth_user_id=auth.uid()
        and exists(select 1 from auth.users u where u.id=p.auth_user_id and u.deleted_at is null and (u.banned_until is null or u.banned_until<=clock_timestamp())) and p.status='active' and p.must_change_password is false
        and r.role_code='system_admin' and r.is_system_role and not exists(select 1 from erp_private.t02_role_validity t where t.assignment_id=a.id and t.valid_until<=clock_timestamp()) and a.is_active and r.is_active
        and a.owner_company_id is null and a.branch_id is null
    ) then raise exception 'Global system administrator required' using errcode='42501'; end if;
  return actor;
end $fn$;
revoke all on function erp_private.global_approval_admin() from public,anon,authenticated,service_role;

create function public.global_approval_settings() returns jsonb
language plpgsql stable security definer set search_path='' as $fn$
declare actor bigint := erp_private.global_approval_admin();
begin
  return jsonb_build_object(
    'policies',coalesce((select jsonb_agg(definition order by changed_at desc,policy_id,version) from erp_private.global_approval_policies),'[]'),
    'policyOwners',coalesce((select jsonb_object_agg(a.policy_id::text||':'||a.version,coalesce(p.display_name,p.full_name,'Administrator')) from erp_private.global_approval_policies a join public.user_profiles p on p.id=a.author_id),'{}'),
    'ownDraftKeys',coalesce((select jsonb_agg(policy_id::text||':'||version) from erp_private.global_approval_policies where author_id=actor and status='draft'),'[]'),
    'roleOptions',coalesce((select jsonb_agg(jsonb_build_object('id',id,'name',role_name,'companyId',owner_company_id,'scope',scope,'moduleCode',module_code) order by role_name,id) from public.approval_roles where owner_company_id is not null and scope in ('company','branch','module') and (scope<>'module' or module_code is not null) and is_active and can_approve and deleted_at is null),'[]'),
    'companyOptions',coalesce((select jsonb_agg(jsonb_build_object('id',id,'name',legal_name_en) order by legal_name_en,id) from public.owner_companies where status='active'),'[]'),
    'branchOptions',coalesce((select jsonb_agg(jsonb_build_object('id',id,'name',branch_name_en,'companyId',owner_company_id) order by branch_name_en,id) from public.branches where status='active' and operating_status='active'),'[]'),
    'history',coalesce((select jsonb_agg(to_jsonb(log) order by log.id desc) from (
      select e.id,e.policy_id,e.version,e.event,e.reason,e.recorded_at,coalesce(p.display_name,p.full_name,'Administrator') as actor
      from erp_private.global_approval_events e join public.user_profiles p on p.id=e.actor_id order by e.id desc limit 100
    ) log),'[]'));
end $fn$;
revoke all on function public.global_approval_settings() from public,anon,service_role;
grant execute on function public.global_approval_settings() to authenticated;

-- A published rule selects a route only. It cannot activate an adapter or issue a service grant.
create function public.global_approval_save(p_definition jsonb,p_intent text,p_reason text,p_previous jsonb)
returns jsonb language plpgsql security definer set search_path='' set lock_timeout='5s' as $fn$
declare
  actor bigint := erp_private.global_approval_admin();
  k uuid := (p_definition->>'policyId')::uuid;
  v integer := (p_definition->>'version')::integer;
  c bigint := (p_definition->>'companyId')::bigint;
  b bigint := (p_definition->>'branchId')::bigint;
  act text := p_definition->>'action';
  m text := p_definition->>'mode';
  f jsonb := p_definition->'conditions';
  s jsonb := p_definition->'steps';
  fb jsonb := coalesce(p_definition->'fallback','[]');
  r erp_private.global_approval_policies;
  prior erp_private.global_approval_policies;
  d jsonb;
  item jsonb;
begin
  if k is null or k::text is distinct from p_definition->>'policyId' or v is null or v<1
    or p_intent is null or p_intent not in ('save','publish','revoke')
    or length(btrim(coalesce(p_reason,''))) not between 1 and 1000 or octet_length(p_definition::text)>32768
    then raise exception 'Invalid policy request' using errcode='22023'; end if;
  perform pg_advisory_xact_lock(hashtextextended('global-approval-publication',0));
  perform erp_private.global_approval_admin();
  select * into r from erp_private.global_approval_policies where policy_id=k and version=v for update;
  -- A role or session may have changed while this request waited for the row.
  perform 1 from auth.users u join auth.sessions se on se.user_id=u.id
    join public.user_profiles up on up.auth_user_id=u.id
    join public.user_roles ur on ur.user_profile_id=up.id
    join public.roles ro on ro.id=ur.role_id
    where up.id=actor and u.id=auth.uid() and se.id::text=auth.jwt()->>'session_id'
    and (se.not_after is null or se.not_after>clock_timestamp())
    and ro.is_system_role and ro.role_code='system_admin' and ro.is_active and ur.is_active
    and ur.owner_company_id is null and ur.branch_id is null
    for share of u,se,up,ur,ro;
  if not found then raise exception 'Authorization changed' using errcode='42501'; end if;
  perform 1 from erp_private.t02_role_validity t join public.user_roles a on a.id=t.assignment_id
    where a.user_profile_id=actor for share of t;
  perform erp_private.global_approval_admin();
  if r.definition is distinct from p_previous then
    raise exception 'Policy changed. Refresh the version before continuing.' using errcode='40001'; end if;
  if p_intent='revoke' then
    if r.status is distinct from 'published' or r.definition is distinct from (p_definition||'{"status":"published"}')
      then raise exception 'Published version changed' using errcode='40001'; end if;
    update erp_private.global_approval_policies set status='revoked',definition=r.definition||'{"status":"revoked"}',changed_at=clock_timestamp()
      where policy_id=k and version=v returning definition into d;
  else
    if jsonb_typeof(p_definition)<>'object' or not (p_definition ?& array['policyId','version','companyId','branchId','inheritGlobal','module','action','subtype','status','effectiveFrom','effectiveUntil','mode','conditions','steps'])
      or (p_definition-array['policyId','version','companyId','branchId','inheritGlobal','module','action','subtype','status','effectiveFrom','effectiveUntil','mode','conditions','steps','fallback'])<>'{}'
      or (p_definition->>'version') !~ '^[1-9][0-9]*$'
      or (p_definition->>'companyId') !~ '^[1-9][0-9]*$' or (p_definition->>'branchId') !~ '^[1-9][0-9]*$'
      or jsonb_typeof(p_definition->'version')<>'number' or jsonb_typeof(p_definition->'companyId') not in ('number','null')
      or jsonb_typeof(p_definition->'branchId') not in ('number','null') or jsonb_typeof(p_definition->'inheritGlobal')<>'boolean'
      or (c is not null and (p_definition->>'inheritGlobal')::boolean) or (b is not null and c is null)
      or (c is not null and not exists(select 1 from public.owner_companies where id=c and status='active'))
      or (b is not null and not exists(select 1 from public.branches where id=b and owner_company_id=c and status='active' and operating_status='active'))
      or jsonb_typeof(p_definition->'subtype') not in ('string','null')
      or jsonb_typeof(p_definition->'module') not in ('string','null')
      or (p_definition->>'module') !~ '^[a-z][a-z0-9_]{0,79}$'
      or (p_definition->>'subtype') !~ '^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,159}$'
      or (act is null and p_definition->>'subtype' is not null)
      or m is null or m not in ('single','multiple','automatic','exception_only')
      or jsonb_typeof(s)<>'array' or jsonb_typeof(fb)<>'array' or jsonb_typeof(f)<>'object'
      or (p_definition->>'effectiveFrom') is null or (p_definition->>'effectiveFrom') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9]([.][0-9]{1,6})?)?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$'
      or ((p_definition->>'effectiveUntil') is not null and (p_definition->>'effectiveUntil') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9]([.][0-9]{1,6})?)?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$')
      or coalesce((p_definition->>'effectiveUntil')::timestamptz,'infinity') <= (p_definition->>'effectiveFrom')::timestamptz
      or (act is not null and (split_part(act,'.',1) is distinct from p_definition->>'module'
        or not exists(select 1 from erp_private.global_approval_registry x where x.action=act and m=any(x.modes))))
      then raise exception 'Invalid action, scope, mode or effective dates' using errcode='22023'; end if;
    if jsonb_array_length(s)>32 or jsonb_array_length(fb)>32
      or (m='single' and (jsonb_array_length(s)<>1 or s->0->>'rule' is distinct from 'one'))
      or (m='multiple' and jsonb_array_length(s)<2 and s->0->>'rule' is distinct from 'all')
      or (m in ('automatic','exception_only') and s<>'[]')
      or ((m='exception_only' or p_definition?'fallback') and fb='[]')
      or f-array['documentFamily','risk','currency','minAmountMinor','maxAmountMinor','minEvidenceQuality','requesterRelationship','revision']<>'{}'
      or ((f ?| array['minAmountMinor','maxAmountMinor']) and coalesce(f->>'currency','') !~ '^[A-Z]{3}$')
      or (f?'currency' and coalesce(f->>'currency','') !~ '^[A-Z]{3}$')
      or (f?'risk' and coalesce(f->>'risk','') not in ('low','medium','high','critical'))
      or exists(select 1 from jsonb_each(f) pair where case
        when key in ('minAmountMinor','maxAmountMinor') then jsonb_typeof(value)<>'number' or value::text !~ '^[0-9]+$' or (value::text)::numeric>9007199254740991
        when key='minEvidenceQuality' then jsonb_typeof(value)<>'number' or (value::text)::numeric not between 0 and 100
        else jsonb_typeof(value)<>'string' or (value#>>'{}') !~ '^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,159}$' end)
      or (f->>'minAmountMinor')::numeric > (f->>'maxAmountMinor')::numeric
      then raise exception 'Invalid approval conditions or routing' using errcode='22023'; end if;
    for item in select value from jsonb_array_elements(s||fb) loop
      if jsonb_typeof(item)<>'object' or item-array['roleId','rule']<>'{}'
        or coalesce(item->>'rule','') not in ('one','all') or jsonb_typeof(item->'roleId') is distinct from 'number'
        or not exists(select 1 from public.approval_roles a where a.id=(item->>'roleId')::bigint
           and a.is_active and a.can_approve and a.deleted_at is null and a.owner_company_id=c and a.scope in ('company','branch','module')
           and (a.scope<>'branch' or b is not null) and (a.scope<>'module' or a.module_code is not null)
           and (a.module_code is null or lower(a.module_code)=p_definition->>'module'))
        then raise exception 'Inactive or ineligible approval role' using errcode='22023'; end if;
    end loop;
    select * into prior from erp_private.global_approval_policies
      where policy_id=k and status <> 'draft' order by version desc limit 1;
    if coalesce(prior.version,0)+1<>v or (prior.version is not null and
      (prior.company_id is distinct from c or prior.branch_id is distinct from b
      or prior.definition->>'module' is distinct from p_definition->>'module'
      or prior.definition->>'action' is distinct from act
      or prior.definition->>'subtype' is distinct from p_definition->>'subtype')) then
      raise exception 'The next version must preserve the policy target' using errcode='40001';
    end if;
    if p_intent='save' then
      if p_definition->>'status' is distinct from 'draft' or (r.version is not null and
        (r.status<>'draft' or r.author_id<>actor)) then raise exception 'Only the draft author can edit' using errcode='42501'; end if;
      insert into erp_private.global_approval_policies(policy_id,version,definition,status,author_id,company_id,branch_id)
        values(k,v,p_definition,'draft',actor,c,b)
        on conflict(policy_id,version) do update set definition=excluded.definition,changed_at=clock_timestamp(),
          company_id=excluded.company_id,branch_id=excluded.branch_id returning definition into d;
    else
      if r.status is distinct from 'draft' or r.author_id=actor or p_definition is distinct from r.definition
        then raise exception 'Independent publication of the exact draft required' using errcode='42501'; end if;
      if act is null or (c is null and not (p_definition->>'inheritGlobal')::boolean)
        or (m in ('automatic','exception_only') and (c is null or b is null or nullif(btrim(p_definition->>'subtype'),'') is null))
        or coalesce((p_definition->>'effectiveUntil')::timestamptz,'infinity')<=clock_timestamp()
        or (prior.status='published' and (p_definition->>'effectiveFrom')::timestamptz>clock_timestamp())
        then raise exception 'Explicit eligible target and applicable interval required' using errcode='22023'; end if;
      -- Avoid overlap even when different users publish concurrently. Inclusive monetary bounds.
      if exists(select from erp_private.global_approval_policies x
        where x.status='published' and x.policy_id<>k and x.company_id is not distinct from c
          and x.branch_id is not distinct from b and x.definition->>'action'=act
          and x.definition->>'subtype' is not distinct from p_definition->>'subtype'
          and tstzrange((x.definition->>'effectiveFrom')::timestamptz,(x.definition->>'effectiveUntil')::timestamptz,'[)')
            && tstzrange((p_definition->>'effectiveFrom')::timestamptz,(p_definition->>'effectiveUntil')::timestamptz,'[)')
          and not exists(select 1 from unnest(array['documentFamily','risk','currency','requesterRelationship','revision']) q(attr)
            where f->>q.attr <> x.definition->'conditions'->>q.attr)
          and coalesce((f->>'minAmountMinor')::numeric,0)<=coalesce((x.definition->'conditions'->>'maxAmountMinor')::numeric,9007199254740991)
          and coalesce((x.definition->'conditions'->>'minAmountMinor')::numeric,0)<=coalesce((f->>'maxAmountMinor')::numeric,9007199254740991))
        then raise exception 'Conflicting approval policy' using errcode='23505'; end if;
      if prior.status='published' then
        update erp_private.global_approval_policies set status='revoked',definition=definition||'{"status":"revoked"}',changed_at=clock_timestamp()
          where policy_id=k and version=prior.version returning definition into d;
        insert into erp_private.global_approval_events(policy_id,version,actor_id,event,reason,snapshot)
          values(k,prior.version,actor,'supersede',p_reason,d);
      end if;
      update erp_private.global_approval_policies set status='published',publisher_id=actor,
        definition=definition||'{"status":"published"}',changed_at=clock_timestamp()
        where policy_id=k and version=v returning definition into d;
    end if;
  end if;
  insert into erp_private.global_approval_events(policy_id,version,actor_id,event,reason,snapshot)
    values(k,v,actor,p_intent,p_reason,d);
  return jsonb_build_object('policyId',k,'version',v,'status',d->>'status');
end $fn$;
revoke all on function public.global_approval_save(jsonb,text,text,jsonb) from public,anon,service_role;
grant execute on function public.global_approval_save(jsonb,text,text,jsonb) to authenticated;
commit;
