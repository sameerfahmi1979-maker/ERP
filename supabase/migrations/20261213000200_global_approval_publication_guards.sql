begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- Keep the installed RPC's owner, grants, independent-publisher checks and
-- version/audit logic. Only intercept publication, after the exact draft check
-- and under the existing exclusive global-approval-publication lock.
do $upgrade$
declare
  target regprocedure := 'public.global_approval_save(jsonb,text,text,jsonb)'::regprocedure;
  original text := pg_get_functiondef(target);
  anchor text := '-- Avoid overlap even when different users publish concurrently. Inclusive monetary bounds.';
  guard text := $guard$
      -- Registry membership is also used for simulation. Only accept routes
      -- and material facts actually supplied by a connected adapter.
      if c is null or (p_definition ? 'fallback') <> (m='exception_only')
        or (f ? 'revision' and f->>'revision' !~ '^[0-9a-f]{64}$')
        or (case
          -- Preserve only the existing qualified-cohort contract. The native
          -- adapter independently requires a current profile, service authority,
          -- publisher and worker checks. Publication cannot start a worker.
          when act='dms.document.file' then
            m not in ('automatic','exception_only') or b is null
            or p_definition->>'subtype' is distinct from 'EMIRATES_ID'
            or not (f ? 'revision') or f - array['documentFamily','revision'] <> '{}'
            or coalesce(f->>'documentFamily','EMIRATES_ID') <> 'EMIRATES_ID'
          when m not in ('single','multiple') then true
          when act='admin.access.grant' then
            f - array['risk','revision'] <> '{}'
            or coalesce(f->>'risk','high') <> 'high'
            or coalesce(p_definition->>'subtype','role') not in ('role','transfer')
          when act='reports.email.send' then
            b is not null or f - array['documentFamily','revision'] <> '{}'
            or coalesce(f->>'documentFamily' <> p_definition->>'subtype',false)
          when act in ('hr.wps.release','hr.settlement.release') then
            f - array['currency','minAmountMinor','maxAmountMinor','risk','revision'] <> '{}'
            or coalesce(f->>'risk','critical') <> 'critical'
            or case when act='hr.wps.release'
              then coalesce(p_definition->>'subtype','wps') not in ('wps','cheque','zero')
              else coalesce(p_definition->>'subtype','exit-cheque') not in ('exit-bank-transfer','exit-cheque')
            end
          else true
        end)
        then raise exception 'Unsupported approval route or selection criteria' using errcode='22023'; end if;

      -- Replacing a pinned version invalidates retries even if its replacement
      -- has narrower selectors. A different, more specific rule may also take
      -- over a pending route. Exclude demonstrably disjoint scopes and facts.
      if exists (
        select from erp_private.global_approval_requests req
        join erp_private.global_approval_policies pinned
          on (pinned.policy_id,pinned.version)=(req.policy_id,req.version)
        where req.company_id=c and req.action=act and (b is null or b=req.branch_id)
          and req.state in ('awaiting','authorized','executing','reconciliation')
          and (req.policy_id=k or (
            (not (f ? 'revision') or f->>'revision'=req.revision)
            and (p_definition->>'subtype' <> pinned.definition->>'subtype') is not true
            and (f->>'documentFamily' <> pinned.definition->'conditions'->>'documentFamily') is not true
            and (f->>'currency' <> pinned.definition->'conditions'->>'currency') is not true
            and ((f->>'minAmountMinor')::numeric > (pinned.definition->'conditions'->>'maxAmountMinor')::numeric) is not true
            and ((f->>'maxAmountMinor')::numeric < (pinned.definition->'conditions'->>'minAmountMinor')::numeric) is not true
          ))
      ) or (act='admin.access.grant' and exists (
        -- A native pending review also pins the absence of a policy.
        select from erp_private.admin_access_reviews pending
        where pending.company_id=c and (b is null or b=pending.branch_id)
          and pending.state='pending' and pending.policy_request is null
          and (not (f ? 'revision') or f->>'revision'=pending.fingerprint)
          and (p_definition->>'subtype' is null or p_definition->>'subtype'=
            case when pending.role_id is null then 'transfer' else 'role' end)
      )) then raise exception 'Finish affected pending approvals before publication' using errcode='PT409'; end if;

      $guard$;
begin
  if array_length(string_to_array(original,anchor),1) is distinct from 2
    or position('Unsupported approval route or selection criteria' in original)>0
    or to_regclass('erp_private.global_approval_requests') is null
    or to_regclass('erp_private.admin_access_reviews') is null then
    raise exception 'Unexpected global approval publication contract';
  end if;
  execute replace(original,anchor,guard||anchor);
end $upgrade$;
commit;
