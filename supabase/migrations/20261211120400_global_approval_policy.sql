begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- Called only by trusted adapters after locking the subject and checking access.
-- The adapter also verifies role bindings, independence and native execution limits.
-- Policy publication takes the exclusive counterpart of this transaction lock.
create or replace function erp_private.global_approval_policy(
  p_action text, p_company bigint, p_branch bigint, p_subtype text, p_facts jsonb
) returns jsonb language plpgsql volatile security invoker set search_path = '' as $fn$
declare
  allowed text[];
  evaluated_at timestamptz;
  candidate record;
  d jsonb;
  c jsonb;
  k text;
  v jsonb;
  missing boolean;
  mismatch boolean;
  priorities integer[] := '{}';
  matched jsonb[] := '{}';
  chosen jsonb;
  selected_steps jsonb;
  required_steps jsonb;
  fallback boolean;
begin
  if p_company is null or p_company not between 1 and 9007199254740991
    or p_branch not between 1 and 9007199254740991
    or (p_subtype is not null and p_subtype !~ '^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,159}$')
    or jsonb_typeof(p_facts) is distinct from 'object' then
    raise exception 'invalid_policy_context' using errcode='22023';
  end if;
  perform pg_advisory_xact_lock_shared(hashtextextended('global-approval-publication',0));
  select r.modes into allowed from erp_private.global_approval_registry r where r.action=p_action;
  if not found then return null; end if;

  -- Accept exact JSON types only. Never coerce user-formatted monetary strings.
  for k,v in select key,value from jsonb_each(p_facts) loop
    if (case
      when k in ('documentFamily','requesterRelationship','revision') then
        jsonb_typeof(v) <> 'string' or (v #>> '{}') !~ '^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,159}$'
      when k='currency' then jsonb_typeof(v) <> 'string' or (v #>> '{}') !~ '^[A-Z]{3}$'
      when k='risk' then jsonb_typeof(v) <> 'string' or (v #>> '{}') not in ('low','medium','high','critical')
      when k='exception' then jsonb_typeof(v) <> 'boolean'
      when k='amountMinor' and jsonb_typeof(v)='number' then
        v::numeric not between 0 and 9007199254740991 or v::numeric <> trunc(v::numeric)
      when k='evidenceQuality' and jsonb_typeof(v)='number' then v::numeric not between 0 and 100
      else true end) then
      raise exception 'invalid_policy_facts' using errcode='22023';
    end if;
  end loop;
  fallback := coalesce(p_facts->'exception'='true'::jsonb,false);
  evaluated_at := clock_timestamp();

  for candidate in
    select p.*,
      case when p.branch_id is not null then 8 when p.company_id is not null then 4 else 0 end
      + case when p.definition->>'subtype' is not null then 3 when p.definition->>'action' is not null then 2
             when p.definition->>'module' is not null then 1 else 0 end as priority
    from erp_private.global_approval_policies p
    where p.status='published'
      and (p.company_id=p_company or (p.company_id is null and p.branch_id is null and p.definition->'inheritGlobal'='true'::jsonb))
      and (p.branch_id is null or p.branch_id=p_branch)
      and (p.definition->>'module' is null or p.definition->>'module'=split_part(p_action,'.',1))
      and (p.definition->>'action' is null or p.definition->>'action'=p_action)
      and (p.definition->>'subtype' is null or p.definition->>'subtype'=p_subtype)
      and (p.definition->>'effectiveFrom')::timestamptz <= evaluated_at
      and (p.definition->>'effectiveUntil' is null or evaluated_at < (p.definition->>'effectiveUntil')::timestamptz)
    order by priority desc, p.policy_id, p.version
  loop
    d := candidate.definition;
    c := d->'conditions';
    if d->>'status' is distinct from 'published' or (d->>'policyId')::uuid is distinct from candidate.policy_id
       or d->'version' is distinct from to_jsonb(candidate.version)
       or (d->>'companyId')::bigint is distinct from candidate.company_id
       or (d->>'branchId')::bigint is distinct from candidate.branch_id
       or jsonb_typeof(c) is distinct from 'object' or jsonb_typeof(d->'steps') is distinct from 'array'
       or c - array['documentFamily','risk','currency','requesterRelationship','revision',
          'minAmountMinor','maxAmountMinor','minEvidenceQuality'] <> '{}'::jsonb then
      raise exception 'invalid_policy_definition' using errcode='22023';
    end if;

    missing := false;
    mismatch := false;
    foreach k in array array['documentFamily','risk','currency','requesterRelationship','revision'] loop
      if c ? k then
        if not (p_facts ? k) then missing := true;
        elsif c->k <> p_facts->k then mismatch := true;
        end if;
      end if;
    end loop;
    if c ?| array['minAmountMinor','maxAmountMinor'] then
      if not (p_facts ? 'amountMinor') then missing := true;
      elsif (p_facts->>'amountMinor')::numeric < (c->>'minAmountMinor')::numeric
         or (p_facts->>'amountMinor')::numeric > (c->>'maxAmountMinor')::numeric then mismatch := true;
      end if;
    end if;
    if c ? 'minEvidenceQuality' then
      if not (p_facts ? 'evidenceQuality') then missing := true;
      elsif (p_facts->>'evidenceQuality')::numeric < (c->>'minEvidenceQuality')::numeric then mismatch := true;
      end if;
    end if;
    if mismatch then continue; end if;
    if missing then raise exception 'missing_material_fact' using errcode='PT409'; end if;
    priorities := array_append(priorities,candidate.priority);
    matched := array_append(matched,d);
  end loop;

  chosen := matched[1];
  if chosen is null then return null; end if;
  if cardinality(priorities) <> (select count(distinct x) from unnest(priorities) x) then
    raise exception 'policy_conflict' using errcode='PT409';
  end if;
  if ((chosen->>'mode')=any(allowed)) is not true then
    raise exception 'unsupported_mode' using errcode='PT409';
  end if;
  selected_steps := case when fallback then chosen->'fallback' else chosen->'steps' end;
  if jsonb_typeof(selected_steps) is distinct from 'array' or (fallback and selected_steps='[]'::jsonb) then
    raise exception 'missing_exception_route' using errcode='PT409';
  end if;
  foreach d in array matched loop
    if (d ? 'fallback' or d->>'mode'='exception_only') and not (p_facts ? 'exception') then
      raise exception 'missing_material_fact' using errcode='PT409';
    end if;
    required_steps := case when fallback then d->'fallback' else d->'steps' end;
    if jsonb_typeof(required_steps) is distinct from 'array'
      or jsonb_array_length(required_steps) > jsonb_array_length(selected_steps)
      or exists (select 1 from jsonb_array_elements(required_steps) with ordinality s(item,i)
         where item->>'rule'='all' and selected_steps->(i::integer-1)->>'rule' is distinct from 'all') then
      raise exception 'stricter_parent' using errcode='PT409';
    end if;
  end loop;
  return chosen;
end $fn$;

revoke all on function erp_private.global_approval_policy(text,bigint,bigint,text,jsonb)
  from public, anon, authenticated, service_role;
commit;
