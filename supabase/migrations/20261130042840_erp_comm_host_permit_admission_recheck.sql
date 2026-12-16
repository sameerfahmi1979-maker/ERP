-- This migration only changes first use of a server-bound actor permit.
-- Already prepaid control and cleanup still use their original coverage.
begin;

do $host_permit_admission$
declare
  predecessor constant regprocedure := 'erp_comm_cost.take_service_permit(uuid,text,text,text,uuid,jsonb)'::regprocedure;
  expected_checksum constant text := '2e06e0859be1009f6b6c30d0417dc1baff19199ad0aa5ef7928320fa69208728';
  source text := pg_get_functiondef(predecessor);
  source_checksum text;
  consume constant text := 'update erp_comm_cost.reservation set consumed_at=n, consumed_xid=pg_current_xact_id() where permit_id=p_permit;';
  guard constant text := $guard$if not erp_comm_cost.host_operation_covered(r.operation_id,r.approval_id,r.host_deployment_id,true) then
    raise sqlstate 'PT503' using message='budget_permit_unavailable';
  end if;
  $guard$;
  consume_at integer := strpos(source, consume);
begin
  select encode(sha256(convert_to(replace(p.prosrc, E'\r\n', E'\n'), 'UTF8')), 'hex')
    into strict source_checksum from pg_catalog.pg_proc p where p.oid = predecessor;
  if source_checksum is distinct from expected_checksum then
    raise exception 'Unexpected service permit predecessor checksum (%). Host admission recheck was not installed.', source_checksum;
  end if;

  if consume_at = 0 or strpos(substr(source, consume_at + length(consume)), consume) <> 0
    or strpos(source, 'if not erp_comm_cost.host_reservation_covered(r) or r.permit_id is null or r.consumed_at is not null') = 0
    or strpos(source, 'or not erp_comm_cost.permit_baseline_current(p_permit) or exists(select from erp_comm_cost.pause q where q.scope=r.scope and q.feature=r.feature)') = 0
    or strpos(source, guard) <> 0 then
    raise exception 'Unexpected service permit predecessor. Host admission recheck was not installed.';
  end if;

  execute replace(source, consume, guard || consume);
end
$host_permit_admission$;

commit;
