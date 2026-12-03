begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

insert into public.permissions(permission_code,permission_name,module_code,action_code,administrator_scope)
values
  ('dms.agents.operate','Operate DMS agents','dms','operate','branch'),
  ('dms.agents.schedule','Configure DMS agent schedules','dms','schedule','branch')
on conflict (permission_code) do nothing;

-- Binding is deliberately separate from operator permission, and no worker is
-- provisioned by this migration. A release must bind real lanes individually.
create table erp_private.dms_pipeline_agent_controls (
  company_id bigint not null references public.owner_companies(id),
  branch_id bigint not null references public.branches(id),
  stage_key text not null check (stage_key in ('intake', 'ai_fill', 'review', 'lifecycle')),
  worker_id text not null check (worker_id ~ '^[A-Za-z0-9_.:-]{1,128}$'),
  worker_auth_user_id uuid references auth.users(id) on delete set null,
  enabled boolean not null default false,
  paused boolean not null default false,
  control_version bigint not null default 0 check (control_version between 0 and 9007199254740991),
  mode text not null default 'observe' check (mode in ('observe', 'recommend')),
  interval_minutes numeric not null default 0.5
    check (interval_minutes between 0.5 and 10080 and mod(interval_minutes * 60, 1) = 0),
  time_zone text not null default 'Asia/Dubai',
  daily_time time,
  window_start time,
  window_end time,
  max_concurrency integer not null default 1 check (max_concurrency between 1 and 4),
  batch_limit integer not null default 25 check (batch_limit between 1 and 100),
  next_run_at timestamptz,
  run_now_at timestamptz,
  last_run_at timestamptz,
  last_run_status text check (last_run_status in ('completed', 'failed')),
  acknowledged_version bigint,
  acknowledged_at timestamptz,
  worker_seen_at timestamptz,
  worker_build text,
  primary key (company_id, branch_id, stage_key),
  check (not paused or enabled),
  check (acknowledged_version is null or acknowledged_version between 0 and control_version),
  check ((window_start is null and window_end is null)
    or (window_start is not null and window_end is not null and window_start <> window_end))
);

create table erp_private.dms_pipeline_agent_control_events (
  actor_auth_id uuid not null,
  request_id uuid not null,
  company_id bigint not null,
  branch_id bigint not null,
  stage_key text not null,
  command jsonb not null,
  before_state jsonb not null,
  after_state jsonb not null,
  accepted_revision bigint not null,
  accepted_run_id uuid,
  created_at timestamptz not null default clock_timestamp(),
  primary key (actor_auth_id, request_id),
  foreign key (company_id, branch_id, stage_key)
    references erp_private.dms_pipeline_agent_controls(company_id, branch_id, stage_key)
);

create index dms_pipeline_agent_control_events_scope_idx
  on erp_private.dms_pipeline_agent_control_events(company_id, branch_id, stage_key, created_at desc);

create table erp_private.dms_pipeline_agent_runs (
  id uuid primary key default gen_random_uuid(),
  company_id bigint not null,
  branch_id bigint not null,
  stage_key text not null,
  trigger_kind text not null check (trigger_kind in ('scheduled', 'manual')),
  status text not null default 'queued' check (status in ('queued', 'running', 'completed', 'failed')),
  control_version bigint not null,
  due_at timestamptz not null,
  attempted_at timestamptz,
  finished_at timestamptz,
  attempts integer not null default 0,
  lease_token uuid,
  lease_until timestamptz,
  foreign key (company_id, branch_id, stage_key)
    references erp_private.dms_pipeline_agent_controls(company_id, branch_id, stage_key)
);

create index dms_pipeline_agent_runs_open_idx
  on erp_private.dms_pipeline_agent_runs(company_id, branch_id, stage_key, due_at)
  where status in ('queued', 'running');

create unique index dms_pipeline_agent_runs_one_active_idx
  on erp_private.dms_pipeline_agent_runs(company_id, branch_id, stage_key) where status = 'running';

create unique index dms_pipeline_agent_runs_one_manual_idx
  on erp_private.dms_pipeline_agent_runs(company_id, branch_id, stage_key)
  where status in ('queued', 'running') and trigger_kind = 'manual';

alter table erp_private.dms_pipeline_agent_controls enable row level security;
alter table erp_private.dms_pipeline_agent_control_events enable row level security;
alter table erp_private.dms_pipeline_agent_runs enable row level security;
revoke all on erp_private.dms_pipeline_agent_controls, erp_private.dms_pipeline_agent_control_events,
  erp_private.dms_pipeline_agent_runs from public, anon, authenticated, service_role;

create function erp_private.dms_pipeline_in_window(p_time time, p_start time, p_end time)
returns boolean language sql immutable set search_path = ''
as $function$
  select case when p_start is null then true
    when p_start < p_end then p_time >= p_start and p_time < p_end
    else p_time >= p_start or p_time < p_end end
$function$;

create function erp_private.dms_pipeline_next_due(
  p_after timestamptz, p_interval numeric, p_zone text, p_daily time, p_start time, p_end time
) returns timestamptz language plpgsql stable set search_path = ''
as $function$
declare
  local_now timestamp := p_after at time zone p_zone;
  local_due timestamp := local_now::date + p_daily;
  due timestamptz;
begin
  if p_daily is not null then
    due := local_due at time zone p_zone;
    if due <= p_after then due := (local_due + interval '1 day') at time zone p_zone; end if;
    return due;
  end if;

  due := p_after + make_interval(secs => (p_interval * 60)::double precision);
  local_due := due at time zone p_zone;
  if erp_private.dms_pipeline_in_window(local_due::time, p_start, p_end) then return due; end if;
  if local_due::time > p_start then local_due := local_due + interval '1 day'; end if;
  return (local_due::date + p_start) at time zone p_zone;
end
$function$;

create function erp_private.dms_pipeline_control_state(
  c erp_private.dms_pipeline_agent_controls, p_operate boolean, p_configure boolean
) returns jsonb language sql stable set search_path = ''
as $function$
  select jsonb_build_object(
    'enabled', c.enabled, 'paused', c.paused, 'revision', c.control_version, 'mode', c.mode,
    'workerBound', true, 'intervalMinutes', c.interval_minutes, 'timeZone', c.time_zone,
    'dailyTime', left(c.daily_time::text, 5), 'windowStart', left(c.window_start::text, 5),
    'windowEnd', left(c.window_end::text, 5), 'nextRunAt', c.next_run_at, 'runNowAt', c.run_now_at,
    'maxConcurrency', c.max_concurrency, 'batchLimit', c.batch_limit,
    'lastRunAt', c.last_run_at, 'lastRunStatus', c.last_run_status,
    'acknowledgedRevision', c.acknowledged_version, 'acknowledgedAt', c.acknowledged_at,
    'workerSeenAt', c.worker_seen_at, 'workerBuild', c.worker_build,
    'canOperate', p_operate, 'canConfigure', p_configure
  )
$function$;

create function erp_private.dms_pipeline_agent_control(
  p_company bigint, p_branch bigint, p_stage text, p_action text,
  p_expected_version bigint, p_request uuid, p_reason text, p_mode text, p_interval_minutes numeric,
  p_time_zone text, p_max_concurrency integer, p_batch_limit integer,
  p_daily_time time, p_window_start time, p_window_end time
) returns jsonb language plpgsql volatile security definer set search_path = ''
as $function$
declare
  actor uuid := auth.uid();
  c erp_private.dms_pipeline_agent_controls%rowtype;
  recorded erp_private.dms_pipeline_agent_control_events%rowtype;
  command jsonb;
  before_state jsonb;
  current_state jsonb;
  can_operate boolean;
  can_configure boolean;
  accepted_run uuid;
  now_at timestamptz := clock_timestamp();
begin
  if actor is null or erp_private.business_principal_is_active() is not true then
    raise exception 'Agent control access denied' using errcode = '42501';
  end if;
  can_operate := erp_private.permission_in_scope('dms.agents.operate', p_company, p_branch) is true;
  can_configure := erp_private.permission_in_scope('dms.agents.schedule', p_company, p_branch) is true;
  if p_action = 'inspect' then
    if not (can_operate or can_configure
      or erp_private.permission_in_scope('dms.admin', p_company, p_branch) is true
      or erp_private.permission_in_scope('dms.documents.view', p_company, p_branch) is true) then
      raise exception 'Agent control access denied' using errcode = '42501';
    end if;
    select c0.* into c
    from erp_private.dms_pipeline_agent_controls c0
    join public.owner_companies o on o.id = c0.company_id and o.status = 'active'
    join public.branches b on b.id = c0.branch_id and b.owner_company_id = o.id and b.status = 'active'
    where c0.company_id = p_company and c0.branch_id = p_branch and c0.stage_key = p_stage;
    if not found then return null; end if;
    return erp_private.dms_pipeline_control_state(c, can_operate, can_configure);
  end if;

  if p_action is null or p_action not in ('on', 'off', 'pause', 'resume', 'configure', 'run_now')
    or p_expected_version is null or p_expected_version not between 0 and 9007199254740991
    or p_request is null or p_reason is null or length(p_reason) > 240 or btrim(p_reason) = '' then
    raise exception 'Invalid agent control request' using errcode = '22023';
  end if;
  if (p_action = 'configure' and not can_configure) or (p_action <> 'configure' and not can_operate) then
    raise exception 'Agent control access denied' using errcode = '42501';
  end if;
  if p_action = 'configure' then
    if p_mode is null or p_mode not in ('observe', 'recommend')
      or p_interval_minutes is null or p_interval_minutes not between 0.5 and 10080
      or mod(p_interval_minutes * 60, 1) <> 0
      or p_max_concurrency is null or p_max_concurrency not between 1 and 4
      or p_batch_limit is null or p_batch_limit not between 1 and 100
      or (p_window_start is null) <> (p_window_end is null)
      or p_window_start = p_window_end
      or exists (select 1 from unnest(array[p_daily_time, p_window_start, p_window_end]) t
        where extract(second from t) <> 0 or t = time '24:00')
      or (p_daily_time is not null and not erp_private.dms_pipeline_in_window(p_daily_time, p_window_start, p_window_end))
      or p_time_zone is null or length(p_time_zone) > 128
      or not exists (select 1 from pg_catalog.pg_timezone_names z where z.name = p_time_zone) then
      raise exception 'Invalid agent schedule' using errcode = '22023';
    end if;
  elsif num_nonnulls(p_mode, p_interval_minutes, p_time_zone, p_max_concurrency, p_batch_limit,
    p_daily_time, p_window_start, p_window_end) <> 0 then
    raise exception 'Invalid agent control parameters' using errcode = '22023';
  end if;

  perform 1 from public.owner_companies o where o.id = p_company and o.status = 'active' for share;
  if not found then raise exception 'Agent control scope unavailable' using errcode = '42501'; end if;
  perform 1 from public.branches b
  where b.id = p_branch and b.owner_company_id = p_company and b.status = 'active' for share;
  if not found then raise exception 'Agent control scope unavailable' using errcode = '42501'; end if;
  select c0.* into c from erp_private.dms_pipeline_agent_controls c0
  where c0.company_id = p_company and c0.branch_id = p_branch and c0.stage_key = p_stage for update;
  if not found then raise exception 'Agent control unavailable' using errcode = '55000'; end if;
  if erp_private.permission_in_scope(
      case when p_action = 'configure' then 'dms.agents.schedule' else 'dms.agents.operate' end,
      p_company, p_branch) is not true then
    raise exception 'Agent control access denied' using errcode = '42501';
  end if;

  command := jsonb_build_object(
    'stage', p_stage, 'action', p_action, 'expectedVersion', p_expected_version, 'reason', btrim(p_reason),
    'mode', p_mode, 'intervalMinutes', p_interval_minutes, 'timeZone', p_time_zone,
    'maxConcurrency', p_max_concurrency, 'batchLimit', p_batch_limit,
    'dailyTime', p_daily_time, 'windowStart', p_window_start, 'windowEnd', p_window_end
  );
  select e.* into recorded from erp_private.dms_pipeline_agent_control_events e
  where e.actor_auth_id = actor and e.request_id = p_request;
  if found then
    if (recorded.company_id, recorded.branch_id, recorded.command) is distinct from (p_company, p_branch, command) then
      raise exception 'Agent control request already used' using errcode = '23505';
    end if;
    return jsonb_build_object('state', erp_private.dms_pipeline_control_state(c, can_operate, can_configure),
      'receipt', jsonb_build_object('requestId', p_request, 'acceptedRevision', recorded.accepted_revision,
        'acceptedRunId', recorded.accepted_run_id, 'replayed', true));
  end if;
  if c.control_version <> p_expected_version then
    raise exception 'Agent control version changed' using errcode = '40001';
  end if;
  if p_action in ('pause', 'resume', 'run_now') and not c.enabled then
    raise exception 'An enabled agent is required' using errcode = '55000';
  end if;

  now_at := clock_timestamp();
  before_state := erp_private.dms_pipeline_control_state(c, can_operate, can_configure);
  if p_action = 'run_now' then
    if c.paused or c.mode <> 'recommend' or not erp_private.dms_pipeline_in_window(
        (now_at at time zone c.time_zone)::time, c.window_start, c.window_end) or c.run_now_at is not null then
      raise exception 'Run now is unavailable' using errcode = '55000';
    end if;
    accepted_run := p_request;
    insert into erp_private.dms_pipeline_agent_runs
      (id, company_id, branch_id, stage_key, trigger_kind, control_version, due_at)
    values (accepted_run, p_company, p_branch, p_stage, 'manual', c.control_version, now_at);
    c.run_now_at := now_at;
  else
    c.control_version := c.control_version + 1;
    case p_action
      when 'on' then c.enabled := true;
      when 'off' then c.enabled := false; c.paused := false;
      when 'pause' then c.paused := true;
      when 'resume' then c.paused := false;
      when 'configure' then
        c.mode := p_mode;
        c.interval_minutes := p_interval_minutes;
        c.time_zone := p_time_zone;
        c.max_concurrency := p_max_concurrency;
        c.batch_limit := p_batch_limit;
        c.daily_time := p_daily_time;
        c.window_start := p_window_start;
        c.window_end := p_window_end;
    end case;
    if not c.enabled or c.mode <> 'recommend' then
      c.next_run_at := null;
    elsif p_action in ('on', 'configure') then
      c.next_run_at := erp_private.dms_pipeline_next_due(now_at, c.interval_minutes, c.time_zone,
        c.daily_time, c.window_start, c.window_end);
    end if;
  end if;

  current_state := erp_private.dms_pipeline_control_state(c, can_operate, can_configure);
  insert into erp_private.dms_pipeline_agent_control_events
    (actor_auth_id, request_id, company_id, branch_id, stage_key, command, before_state, after_state, accepted_revision, accepted_run_id)
  values (actor, p_request, p_company, p_branch, p_stage, command, before_state, current_state, c.control_version, accepted_run);
  update erp_private.dms_pipeline_agent_controls
  set enabled = c.enabled, paused = c.paused, control_version = c.control_version,
    mode = c.mode, interval_minutes = c.interval_minutes, time_zone = c.time_zone,
    daily_time = c.daily_time, window_start = c.window_start, window_end = c.window_end,
    max_concurrency = c.max_concurrency, batch_limit = c.batch_limit, next_run_at = c.next_run_at,
    run_now_at = c.run_now_at
  where company_id = p_company and branch_id = p_branch and stage_key = p_stage;
  return jsonb_build_object('state', current_state,
    'receipt', jsonb_build_object('requestId', p_request, 'acceptedRevision', c.control_version,
      'acceptedRunId', accepted_run, 'replayed', false));
end
$function$;

create function public.dms_pipeline_agent_control(
  p_company bigint, p_branch bigint, p_stage text, p_action text,
  p_expected_version bigint, p_request uuid, p_reason text,
  p_mode text default null, p_interval_minutes numeric default null, p_time_zone text default null,
  p_max_concurrency integer default null, p_batch_limit integer default null,
  p_daily_time time default null, p_window_start time default null, p_window_end time default null
) returns jsonb language sql volatile security invoker set search_path = ''
as $function$
  select erp_private.dms_pipeline_agent_control(
    p_company, p_branch, p_stage, p_action, p_expected_version, p_request, p_reason,
    p_mode, p_interval_minutes, p_time_zone, p_max_concurrency, p_batch_limit,
    p_daily_time, p_window_start, p_window_end
  )
$function$;

create function erp_private.dms_pipeline_agent_schedule(
  p_company bigint, p_branch bigint, p_stage text, p_worker text, p_build text,
  p_action text, p_run uuid, p_token uuid, p_success boolean, p_observed_version bigint
) returns jsonb language plpgsql volatile security definer set search_path = ''
as $function$
declare
  c erp_private.dms_pipeline_agent_controls%rowtype;
  r erp_private.dms_pipeline_agent_runs%rowtype;
  now_at timestamptz;
  outcome text;
begin
  if p_action is null or p_action not in ('heartbeat', 'claim', 'finish')
    or p_build is null or p_build !~ '^[a-zA-Z0-9_.:-]{1,128}$'
    or (p_action = 'finish' and (p_run is null or p_token is null or p_success is null))
    or (p_action <> 'finish' and num_nonnulls(p_run, p_token, p_success) <> 0)
    or (p_action <> 'heartbeat' and p_observed_version is not null)
    or p_observed_version not between 0 and 9007199254740991 then
    raise exception 'Invalid schedule operation' using errcode = '22023';
  end if;
  perform 1 from public.owner_companies o where o.id = p_company and o.status = 'active' for share;
  if not found then raise exception 'Worker binding denied' using errcode = '42501'; end if;
  perform 1 from public.branches b
  where b.id = p_branch and b.owner_company_id = p_company and b.status = 'active' for share;
  if not found then raise exception 'Worker binding denied' using errcode = '42501'; end if;
  select c0.* into c from erp_private.dms_pipeline_agent_controls c0
  where c0.company_id = p_company and c0.branch_id = p_branch and c0.stage_key = p_stage
    and c0.worker_id = p_worker for update;
  if not found then raise exception 'Worker binding denied' using errcode = '42501'; end if;
  now_at := clock_timestamp();

  if p_action = 'heartbeat' then
    update erp_private.dms_pipeline_agent_controls c0
    set worker_seen_at = now_at, worker_build = p_build,
      acknowledged_at = case when p_observed_version = c.control_version
        and c.acknowledged_version is distinct from c.control_version
        then now_at else c.acknowledged_at end,
      acknowledged_version = case when p_observed_version = c.control_version
        then c.control_version else c.acknowledged_version end
    where c0.company_id = p_company and c0.branch_id = p_branch and c0.stage_key = p_stage
    returning * into c;
    return erp_private.dms_pipeline_control_state(c, false, false);
  end if;

  if p_action = 'finish' then
    select * into r from erp_private.dms_pipeline_agent_runs
    where id = p_run and company_id = p_company and branch_id = p_branch and stage_key = p_stage for update;
    if not found or r.lease_token is distinct from p_token then
      raise exception 'Schedule lease changed' using errcode = '40001';
    end if;
    outcome := case when p_success then 'completed' else 'failed' end;
    if r.status in ('completed', 'failed') and r.status = outcome then
      return jsonb_build_object('status', outcome);
    end if;
    if not c.enabled or c.paused or c.acknowledged_version is distinct from c.control_version
      or r.status <> 'running' or r.lease_until <= now_at or r.control_version <> c.control_version then
      raise exception 'Schedule lease changed' using errcode = '40001';
    end if;
    update erp_private.dms_pipeline_agent_runs
    set status = outcome, finished_at = now_at, lease_until = null where id = r.id;
    update erp_private.dms_pipeline_agent_controls
    set last_run_at = now_at, last_run_status = outcome,
      run_now_at = case when r.trigger_kind = 'manual' then null else c.run_now_at end
    where company_id = p_company and branch_id = p_branch and stage_key = p_stage;
    return jsonb_build_object('status', outcome);
  end if;

  if not c.enabled or c.paused or c.mode <> 'recommend' or c.acknowledged_version is distinct from c.control_version
    or not erp_private.dms_pipeline_in_window((now_at at time zone c.time_zone)::time, c.window_start, c.window_end) then
    return null;
  end if;
  select * into r from erp_private.dms_pipeline_agent_runs
  where company_id = p_company and branch_id = p_branch and stage_key = p_stage and status = 'running'
  for update;
  if found and r.lease_until > now_at and r.control_version = c.control_version then return null; end if;
  if r.id is null then
    select * into r from erp_private.dms_pipeline_agent_runs
    where company_id = p_company and branch_id = p_branch and stage_key = p_stage and status = 'queued'
      and due_at <= now_at order by due_at, id limit 1 for update;
  end if;
  if r.id is null then
    if c.next_run_at is null or c.next_run_at > now_at then return null; end if;
    insert into erp_private.dms_pipeline_agent_runs
      (company_id, branch_id, stage_key, trigger_kind, control_version, due_at)
    values (p_company, p_branch, p_stage, 'scheduled', c.control_version, c.next_run_at)
    returning * into r;
    update erp_private.dms_pipeline_agent_controls
    set next_run_at = erp_private.dms_pipeline_next_due(now_at, c.interval_minutes, c.time_zone,
      c.daily_time, c.window_start, c.window_end)
    where company_id = p_company and branch_id = p_branch and stage_key = p_stage;
  end if;
  update erp_private.dms_pipeline_agent_runs
  set status = 'running', attempts = attempts + 1, attempted_at = now_at,
    control_version = c.control_version, lease_token = gen_random_uuid(), lease_until = now_at + interval '15 minutes'
  where id = r.id returning * into r;
  return jsonb_build_object(
    'runId', r.id, 'leaseToken', r.lease_token, 'controlVersion', r.control_version,
    'mode', c.mode, 'batchLimit', c.batch_limit, 'maxConcurrency', c.max_concurrency,
    'leaseExpiresAt', r.lease_until, 'trigger', r.trigger_kind
  );
end
$function$;

create function public.dms_pipeline_agent_schedule(
  p_company bigint, p_branch bigint, p_stage text, p_worker text, p_build text, p_action text,
  p_run uuid default null, p_token uuid default null, p_success boolean default null,
  p_observed_version bigint default null
) returns jsonb language sql volatile security invoker set search_path = ''
as $function$
  select erp_private.dms_pipeline_agent_schedule(p_company, p_branch, p_stage, p_worker, p_build,
    p_action, p_run, p_token, p_success, p_observed_version)
$function$;

revoke all on function erp_private.dms_pipeline_in_window(time,time,time),
  erp_private.dms_pipeline_next_due(timestamptz,numeric,text,time,time,time),
  erp_private.dms_pipeline_control_state(erp_private.dms_pipeline_agent_controls,boolean,boolean)
  from public, anon, authenticated, service_role;
revoke all on function
  erp_private.dms_pipeline_agent_control(bigint,bigint,text,text,bigint,uuid,text,text,numeric,text,integer,integer,time,time,time),
  public.dms_pipeline_agent_control(bigint,bigint,text,text,bigint,uuid,text,text,numeric,text,integer,integer,time,time,time),
  erp_private.dms_pipeline_agent_schedule(bigint,bigint,text,text,text,text,uuid,uuid,boolean,bigint),
  public.dms_pipeline_agent_schedule(bigint,bigint,text,text,text,text,uuid,uuid,boolean,bigint)
  from public, anon, authenticated, service_role;
grant execute on function
  erp_private.dms_pipeline_agent_control(bigint,bigint,text,text,bigint,uuid,text,text,numeric,text,integer,integer,time,time,time),
  public.dms_pipeline_agent_control(bigint,bigint,text,text,bigint,uuid,text,text,numeric,text,integer,integer,time,time,time)
  to authenticated;
grant execute on function
  erp_private.dms_pipeline_agent_schedule(bigint,bigint,text,text,text,text,uuid,uuid,boolean,bigint),
  public.dms_pipeline_agent_schedule(bigint,bigint,text,text,text,text,uuid,uuid,boolean,bigint)
  to service_role;

notify pgrst, 'reload schema';
commit;
