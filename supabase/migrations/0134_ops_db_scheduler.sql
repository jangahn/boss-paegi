-- 0134: 운영 크론을 DB 안으로 (v1.69, Vercel Hobby Fluid Active CPU 정지 구조 개선 2/2).
--
-- 배경(2026-12-28 실측): cron-job.org 가 하루 629번 Vercel 함수를 켜서 할 일이 있는지 물었는데, 30일 동안 gen-recover 는
-- 8,275번 중 2번, content-maintain 과 integrity-scan 은 688번 중 0번만 할 일이 있었다. 묻는 일은 DB 가 한다.
--  · DB 만 쓰는 정리 6종은 pg_cron 이 같은 함수를 직접 실행한다(telemetry · analytics · funnel · integrity · privacy · credit-expire).
--  · 외부 서비스를 부르는 3종(gen-recover · reconcile · content-maintain)은 5분마다 할 일을 SQL 로 확인하고,
--    있을 때만 pg_net 으로 라우트를 부른다. 라우트 코드는 그대로다.
--  · 같은 일이 그대로 남으면 부르는 간격을 2배씩(최대 1시간) 늘려, 풀리지 않는 일 하나가 함수를 계속 켜지 못하게 한다.
--  · 조건에 빠진 일이 있어도 하루 안에 처리되도록 3종을 하루 1번씩 조건 없이 부른다.
--  · cron-job.org 는 쓰지 않는다 — 연속 실패로 작업이 스스로 꺼지면 사이트가 돌아와도 크론이 돌아오지 않는다(2026-08-20, 12-28).
--    DB 스케줄러가 서면 5분마다 보내던 Sentry 크론 감시 신호가 끊겨 드러난다.
-- 설정은 Vault 에 둔다: ops_app_origin(앱 주소), ops_cron_secret(CRON_SECRET), ops_sentry_checkin_url(선택).
-- 설정이 없는 DB(로컬 · CI)에서는 스케줄이 돌아도 아무 일도 하지 않는다.

create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;

-- ── 심박: DB 작업까지 같은 표에 남긴다 ─────────────────────────────────────────────────────────────
alter table public.ops_cron_heartbeats add column if not exists last_result jsonb;
comment on column public.ops_cron_heartbeats.last_result is 'DB 작업의 마지막 실행 결과(함수가 돌려준 집계). 라우트 작업은 null.';

alter table public.ops_cron_heartbeats
  drop constraint ops_cron_heartbeats_job_name_check;
alter table public.ops_cron_heartbeats
  add constraint ops_cron_heartbeats_job_name_check
  check (job_name in (
    'credit-expire', 'reconcile', 'gen-recover',
    'ops-tick', 'telemetry-maintain', 'analytics-maintain', 'funnel-maintain',
    'integrity-scan', 'privacy-maintain', 'content-prune'
  ));

comment on table public.ops_cron_heartbeats is
  '운영 작업 심박 — ops-tick(5분)과 DB 정리 작업은 pg_cron, reconcile · gen-recover 는 할 일이 있을 때와 하루 1번. RPC-only write.';

-- 0109 함수에서 작업 목록만 넓힌다.
create or replace function public.ops_cron_heartbeat(p_job text, p_phase text, p_error_code text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_job not in (
    'credit-expire', 'reconcile', 'gen-recover',
    'ops-tick', 'telemetry-maintain', 'analytics-maintain', 'funnel-maintain',
    'integrity-scan', 'privacy-maintain', 'content-prune'
  ) then raise exception 'invalid_job' using errcode = 'P0001'; end if;
  if p_phase not in ('start', 'success', 'failure') then raise exception 'invalid_phase' using errcode = 'P0001'; end if;
  insert into public.ops_cron_heartbeats (job_name, last_started_at, run_count)
  values (p_job, case when p_phase = 'start' then now() end, case when p_phase = 'start' then 1 else 0 end)
  on conflict (job_name) do update set
    last_started_at   = case when p_phase = 'start'   then now() else public.ops_cron_heartbeats.last_started_at end,
    last_succeeded_at = case when p_phase = 'success' then now() else public.ops_cron_heartbeats.last_succeeded_at end,
    last_failed_at    = case when p_phase = 'failure' then now() else public.ops_cron_heartbeats.last_failed_at end,
    last_error_code   = case when p_phase = 'failure' then p_error_code else public.ops_cron_heartbeats.last_error_code end,
    run_count         = public.ops_cron_heartbeats.run_count + case when p_phase = 'start' then 1 else 0 end;
end;
$$;
revoke all on function public.ops_cron_heartbeat(text, text, text) from public, anon, authenticated;
grant execute on function public.ops_cron_heartbeat(text, text, text) to service_role;

-- ── 설정 ──────────────────────────────────────────────────────────────────────────────────────────
create or replace function public.bp_ops_setting(p_name text)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select nullif(btrim(s.decrypted_secret), '')
    from vault.decrypted_secrets s
   where s.name = p_name
   order by s.updated_at desc
   limit 1
$$;
revoke all on function public.bp_ops_setting(text) from public, anon, authenticated, service_role;

-- 앱의 ANTI_ABUSE_RULES_VERSION(lib/anti-abuse-rules.ts)과 같은 값 — 규칙 버전을 올리는 마이그레이션이 함께 바꾼다.
-- __tests__/ops/db-scheduler.test.ts 가 두 값을 대조한다.
create or replace function public.bp_anti_abuse_rules_version()
returns text
language sql
immutable
set search_path = ''
as $$ select '2026-09-anti-abuse-v13'::text $$;
revoke all on function public.bp_anti_abuse_rules_version() from public, anon, authenticated, service_role;

-- ── 라우트가 처리할 일 목록 ─────────────────────────────────────────────────────────────────────────
-- 조건은 각 라우트의 첫 조회 조건과 같거나 넓다. item 은 일의 정체와 단계라서, 단계가 바뀌면 새 일로 본다.
-- urgent = 정해진 시간 안에 이어 가야 하는 일(간격을 늘리지 않는다).
create or replace function public.bp_ops_due_items()
returns table (route text, item text, urgent boolean)
language sql
stable
security definer
set search_path = ''
as $$
  with clock as (select pg_catalog.clock_timestamp() as t),
  inflight as (
    select g.id, g.status, g.created_at, g.candidate_urls,
           greatest(
             (select count(distinct slot) from unnest(g.fal_request_ids) slot where slot <> ''),
             (select count(distinct c ->> 'requestId') from pg_catalog.jsonb_array_elements(p.candidates) c where c ->> 'requestId' <> '')
           ) as requested,
           exists (
             select 1 from pg_catalog.jsonb_array_elements(p.candidates) c
              where c ->> 'submitState' in ('submitting', 'uncertain')
                and coalesce(c ->> 'requestId', '') = ''
           ) as unacknowledged
      from public.ai_generations g
     cross join lateral (
       select case when pg_catalog.jsonb_typeof(g.gen_params #> '{generation,candidates}') = 'array'
                   then g.gen_params #> '{generation,candidates}' else '[]'::jsonb end as candidates
     ) p
     where not g.cost_preflight_pending
       and g.status in ('queued', 'done')
  )
  -- gen-recover: 후보가 덜 모인 생성(2분~4시간). 30분까지는 결과가 살아 있어 매번 이어 간다.
  select 'gen-recover', 'incomplete:' || g.id, g.created_at > c.t - interval '35 minutes'
    from inflight g cross join clock c
   where g.created_at between c.t - interval '4 hours' and c.t - interval '2 minutes'
     and (g.requested > pg_catalog.jsonb_array_length(g.candidate_urls) or g.unacknowledged)
  union all
  -- 30분 넘게 멈춘 생성(제출 응답이 불확실하면 200분 뒤) — 실패 처리와 환불
  select 'gen-recover', 'stuck:' || g.id, false
    from inflight g cross join clock c
   where g.status = 'queued'
     and g.created_at < c.t - case when g.unacknowledged then interval '200 minutes' else interval '30 minutes' end
  union all
  -- 24시간 동안 고르지 않은 생성 — 만료
  select 'gen-recover', 'expire:' || g.id, false
    from inflight g cross join clock c
   where g.status = 'done' and g.created_at < c.t - interval '24 hours'
  union all
  select 'gen-recover', 'artifacts:' || g.id, false
    from public.ai_generations g
   where g.status in ('failed', 'picked', 'expired') and g.artifacts_cleaned_at is null
  union all
  select 'gen-recover', 'refund:' || g.id, false
    from public.ai_generations g
   where g.status = 'failed' and g.refunded_at is null and g.credit_lot_id is not null
  union all
  select 'gen-recover', 'deleted-owner:' || d.id, false
    from public.list_deleted_owner_inflight_generations(20) d
  union all
  -- 얼굴 검사 뒤 제출이 안 된 예약(1~30분) — 창이 닫히기 전에 이어 간다
  select 'gen-recover', 'continue:' || (r ->> 'id'), true
    from pg_catalog.jsonb_array_elements(public.list_generation_preflight_continuations(60, 1800, 50)) r
  union all
  select 'gen-recover', 'release:' || (o #>> '{}'), false
    from pg_catalog.jsonb_array_elements(public.list_stale_generation_preflight_owners(600, 50)) o
  union all
  -- reconcile: 2시간 넘은 미결 주문. 시효(6시간)를 넘기면 새 일로 보아 바로 부른다.
  select 'reconcile', 'order:' || o.order_uuid || case when o.created_at < c.t - interval '6 hours' then ':expired' else '' end, false
    from public.orders o cross join clock c
   where o.status in ('pending', 'failed')
     and o.canceled_at is null
     and o.paid_at is null
     and o.provider = 'portone'
     and o.payment_id is not null
     and o.created_at < c.t - interval '2 hours'
  union all
  -- 진행 중 환불 — 첫 요청 뒤 3시간은 같은 키로 재시도하는 창이라 매번 부른다
  select 'reconcile', 'refund-attempt:' || a.id || ':' || a.state,
         coalesce(a.pg_requested_at, a.created_at) > c.t - interval '195 minutes'
    from public.order_refund_attempts a cross join clock c
   where a.state in ('pg_requested', 'pg_pending', 'pg_succeeded')
  union all
  -- content-maintain: 재시도 시각이 된 작업. 작업마다 자기 재시도 간격(next_attempt_at)이 있다.
  select 'content-maintain', 'reactivation:' || j.request_id || ':' || j.attempt_count, false
    from public.account_reactivation_jobs j cross join clock c
   where (j.status = 'pending' and j.next_attempt_at <= c.t) or (j.status = 'leased' and j.leased_until <= c.t)
  union all
  select 'content-maintain', 'reactivation-repair:' || j.id || ':' || j.attempt_count, false
    from public.account_reactivation_legacy_repairs j cross join clock c
   where (j.status = 'pending' and j.next_attempt_at <= c.t) or (j.status = 'leased' and j.leased_until <= c.t)
  union all
  select 'content-maintain', 'anon-auth:' || j.cleanup_id || ':' || j.attempt_count, false
    from public.oauth_anon_auth_cleanup_jobs j cross join clock c
   where (j.status = 'pending' and j.next_attempt_at <= c.t) or (j.status = 'leased' and j.lease_expires_at <= c.t)
  union all
  select 'content-maintain', 'account-deletion:' || j.id || ':' || j.attempt_count, false
    from public.account_deletion_cleanup_jobs j cross join clock c
   where (j.status = 'pending' and j.next_attempt_at <= c.t) or (j.status = 'leased' and j.leased_until <= c.t)
  union all
  select 'content-maintain', 'moderation-purge:' || j.id || ':' || j.attempt_count, false
    from public.moderation_purge_jobs j cross join clock c
   where (j.status = 'pending' and j.next_attempt_at <= c.t) or (j.status = 'leased' and j.leased_until <= c.t)
  union all
  select 'content-maintain', 'object:' || j.id || ':' || j.attempt_count, false
    from public.storage_object_cleanup_jobs j cross join clock c
   where ((j.status = 'pending' and j.next_attempt_at <= c.t) or (j.status = 'leased' and j.leased_until <= c.t))
     and not public.bp_storage_path_is_referenced(j.bucket, j.path)
     and not exists (
       select 1 from public.storage_upload_intents i
        where i.bucket = j.bucket and i.path = j.path
          and i.purpose in ('avatar_upload', 'highlight_upload')
          and coalesce(i.last_token_horizon, i.expires_at) > c.t
     )
  union all
  select 'content-maintain', 'upload:' || i.id || ':' || i.attempt_count, false
    from public.storage_upload_intents i cross join clock c
   where (i.status in ('issued', 'confirmed') and i.cleanup_after <= c.t)
      or (i.status = 'pending' and i.next_attempt_at <= c.t)
      or (i.status = 'leased' and i.leased_until <= c.t)
  union all
  select 'content-maintain', 'reviewer:' || j.id || ':' || j.attempt_count, false
    from public.reviewer_account_jobs j cross join clock c
   where (j.status = 'pending' and j.next_attempt_at <= c.t) or (j.status = 'leased' and j.leased_until <= c.t)
  union all
  select 'content-maintain', 'pick:' || p.generation_id, false
    from public.list_generation_pick_materializations(20) p
  union all
  -- 남은 얼굴 임시 파일(12분+) — 라우트의 TMP_FACE_MAX_AGE_MS
  select 'content-maintain', 'tmp-face:' || o.id, false
    from storage.objects o cross join clock c
   where o.bucket_id = 'dolls' and o.name like 'tmp/face/%' and o.created_at < c.t - interval '12 minutes'
$$;
revoke all on function public.bp_ops_due_items() from public, anon, authenticated, service_role;

-- ── 라우트 호출 ────────────────────────────────────────────────────────────────────────────────────
create table if not exists public.ops_route_dispatches (
  route text primary key check (route in ('gen-recover', 'reconcile', 'content-maintain')),
  signature text not null,
  repeat_count int not null default 0 check (repeat_count >= 0),
  last_called_at timestamptz not null,
  last_request_id bigint,
  last_status int,
  unreachable_count int not null default 0 check (unreachable_count >= 0),
  updated_at timestamptz not null default now(),
  version int not null default 1
);
comment on table public.ops_route_dispatches is
  'DB 가 할 일이 있어 부른 라우트의 상태 — 남은 일의 지문(signature), 같은 지문으로 부른 횟수, 마지막 응답. 할 일이 없어지면 행을 지운다.';

drop trigger if exists trg_ops_route_dispatches_audit on public.ops_route_dispatches;
create trigger trg_ops_route_dispatches_audit before update on public.ops_route_dispatches
  for each row execute function public.set_updated_at_and_version();

alter table public.ops_route_dispatches enable row level security;
revoke all on table public.ops_route_dispatches from public, anon, authenticated, service_role;
grant select on table public.ops_route_dispatches to service_role;

create or replace function public.bp_ops_call_route(p_route text)
returns bigint
language sql
security definer
set search_path = ''
as $$
  select net.http_post(
    url := public.bp_ops_setting('ops_app_origin') || '/api/ops/' || p_route,
    body := '{}'::jsonb,
    headers := pg_catalog.jsonb_build_object('content-type', 'application/json', 'x-cron-secret', public.bp_ops_setting('ops_cron_secret')),
    timeout_milliseconds := 30000
  )
$$;
revoke all on function public.bp_ops_call_route(text) from public, anon, authenticated, service_role;

/* 할 일이 있는 라우트만 부르고 부른 이름을 돌려준다. */
create or replace function public.bp_ops_dispatch()
returns text[]
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_due record;
  v_state public.ops_route_dispatches%rowtype;
  v_repeat int;
  v_request_id bigint;
  v_called text[] := '{}';
begin
  if public.bp_ops_setting('ops_app_origin') is null or public.bp_ops_setting('ops_cron_secret') is null then return v_called; end if;

  -- 지난 호출의 응답: 라우트가 스스로 판단해 답한 200 · 429 · 503 만 닿은 것으로 본다(인증 실패 · 정지 · 시간 초과는 닿지 못함).
  update public.ops_route_dispatches d
     set last_status = coalesce(r.status_code, 0),
         unreachable_count = case when r.status_code in (200, 429, 503) then 0 else d.unreachable_count + 1 end
    from net._http_response r
   where r.id = d.last_request_id and d.last_status is null;

  for v_due in
    select r.route, i.signature, i.urgent
      from (values ('gen-recover'), ('reconcile'), ('content-maintain')) as r(route)
      left join (
        select d.route, pg_catalog.md5(pg_catalog.string_agg(d.item, ',' order by d.item)) as signature, bool_or(d.urgent) as urgent
          from public.bp_ops_due_items() d
         group by d.route
      ) i on i.route = r.route
     order by r.route
  loop
    if v_due.signature is null then
      delete from public.ops_route_dispatches d where d.route = v_due.route;
      continue;
    end if;

    select * into v_state from public.ops_route_dispatches d where d.route = v_due.route;
    if not found or v_state.signature <> v_due.signature or v_due.urgent then
      v_repeat := 0;
    elsif v_now < v_state.last_called_at
        + least(interval '5 minutes' * pg_catalog.power(2, least(v_state.repeat_count, 10)), interval '1 hour')
        - interval '30 seconds' then
      continue;
    else
      v_repeat := v_state.repeat_count + 1;
    end if;

    v_request_id := public.bp_ops_call_route(v_due.route);
    insert into public.ops_route_dispatches (route, signature, repeat_count, last_called_at, last_request_id)
    values (v_due.route, v_due.signature, v_repeat, v_now, v_request_id)
    on conflict (route) do update set
      signature = excluded.signature,
      repeat_count = excluded.repeat_count,
      last_called_at = excluded.last_called_at,
      last_request_id = excluded.last_request_id,
      last_status = null;
    v_called := v_called || v_due.route;
  end loop;
  return v_called;
end;
$$;
revoke all on function public.bp_ops_dispatch() from public, anon, authenticated, service_role;

/* 하루 1번: 세 라우트를 조건 없이 부른다 — 판정에서 빠진 일을 처리하고, 라우트가 남은 건수를 스스로 확인해 알린다. */
create or replace function public.bp_ops_sweep()
returns int
language plpgsql
security definer
set search_path = ''
as $$
begin
  if public.bp_ops_setting('ops_app_origin') is null or public.bp_ops_setting('ops_cron_secret') is null then return 0; end if;
  perform public.bp_ops_call_route(r.route)
     from (values ('gen-recover'), ('reconcile'), ('content-maintain')) as r(route);
  return 3;
end;
$$;
revoke all on function public.bp_ops_sweep() from public, anon, authenticated, service_role;

-- ── 감시 ──────────────────────────────────────────────────────────────────────────────────────────
/* 마지막 실행이 실패했거나, 제때 성공하지 못했거나, 부른 라우트에 연달아 닿지 못한 작업 이름. */
create or replace function public.bp_ops_unhealthy_jobs()
returns text[]
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(pg_catalog.array_agg(u.job order by u.job), '{}')
    from (
      select e.job
        from (values
          ('telemetry-maintain', interval '26 hours'),
          ('analytics-maintain', interval '26 hours'),
          ('funnel-maintain', interval '26 hours'),
          ('privacy-maintain', interval '26 hours'),
          ('credit-expire', interval '26 hours'),
          ('integrity-scan', interval '3 hours'),
          ('content-prune', interval '3 hours')
        ) as e(job, max_age)
        left join public.ops_cron_heartbeats h on h.job_name = e.job
        left join public.ops_cron_heartbeats tick on tick.job_name = 'ops-tick'
       where h.last_failed_at > coalesce(h.last_succeeded_at, '-infinity'::timestamptz)
          or h.last_succeeded_at < pg_catalog.clock_timestamp() - e.max_age
          -- 한 번도 성공하지 못한 작업은 첫 실행 시각이 지난 뒤부터 센다(5분 판정 횟수로 잰다).
          or (h.last_succeeded_at is null
              and tick.run_count > extract(epoch from e.max_age) / 300)
      union all
      -- 하루 1번 조건 없이 부르는 호출이 라우트에 닿지 못한 경우
      select h.job_name
        from public.ops_cron_heartbeats h
       where h.job_name in ('gen-recover', 'reconcile')
         and h.last_started_at < pg_catalog.clock_timestamp() - interval '50 hours'
      union all
      select d.route from public.ops_route_dispatches d where d.unreachable_count >= 3
    ) u
$$;
revoke all on function public.bp_ops_unhealthy_jobs() from public, anon, authenticated, service_role;

/* 5분마다: 할 일이 있는 라우트를 부르고, 상태를 Sentry 크론 감시로 알린다(신호가 끊기면 Sentry 가 알린다). */
create or replace function public.bp_ops_tick()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_checkin_url text := public.bp_ops_setting('ops_sentry_checkin_url');
  v_called text[];
  v_unhealthy text[];
begin
  if public.bp_ops_setting('ops_app_origin') is null then
    return pg_catalog.jsonb_build_object('enabled', false);
  end if;
  perform public.ops_cron_heartbeat('ops-tick', 'start');
  v_called := public.bp_ops_dispatch();
  v_unhealthy := public.bp_ops_unhealthy_jobs();
  if v_checkin_url is not null then
    perform net.http_post(
      url := v_checkin_url,
      body := pg_catalog.jsonb_build_object(
        'status', case when pg_catalog.cardinality(v_unhealthy) = 0 then 'ok' else 'error' end,
        'monitor_config', pg_catalog.jsonb_build_object(
          'schedule', pg_catalog.jsonb_build_object('type', 'crontab', 'value', '*/5 * * * *'),
          'checkin_margin', 5,
          'max_runtime', 5,
          'failure_issue_threshold', 3,
          'recovery_threshold', 1,
          'timezone', 'UTC'
        )
      ),
      headers := '{"content-type": "application/json"}'::jsonb,
      timeout_milliseconds := 5000
    );
  end if;
  perform public.ops_cron_heartbeat('ops-tick', 'success');
  update public.ops_cron_heartbeats
     set last_result = pg_catalog.jsonb_build_object('called', v_called, 'unhealthy', v_unhealthy)
   where job_name = 'ops-tick';
  return pg_catalog.jsonb_build_object('enabled', true, 'called', v_called, 'unhealthy', v_unhealthy);
end;
$$;
revoke all on function public.bp_ops_tick() from public, anon, authenticated, service_role;

-- ── DB 정리 작업 ───────────────────────────────────────────────────────────────────────────────────
-- 단계마다 커밋해 앞 단계 결과를 남긴다(이전 라우트가 단계별 RPC 로 하던 것과 같다). 커밋하는 프로시저에는
-- security definer 와 set 을 쓸 수 없어 이름을 전부 스키마까지 적는다. 예외로 끝나면 성공 심박이 없어 감시에 잡힌다.
create or replace function public.bp_ops_finish(p_job text, p_error_code text, p_result jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.ops_cron_heartbeat(p_job, case when p_error_code is null then 'success' else 'failure' end, p_error_code);
  update public.ops_cron_heartbeats set last_result = p_result where job_name = p_job;
end;
$$;
revoke all on function public.bp_ops_finish(text, text, jsonb) from public, anon, authenticated, service_role;

create or replace procedure public.bp_ops_telemetry_maintain()
language plpgsql
as $$
declare
  v_quota jsonb;
  v_rollup jsonb;
  v_prune jsonb;
  v_budget jsonb;
begin
  if public.bp_ops_setting('ops_app_origin') is null then return; end if;
  perform public.ops_cron_heartbeat('telemetry-maintain', 'start');
  commit;
  -- 하루 상한 행 수가 8만 건 2번 안에 들어온다(docs/public-write-quotas.md). 실패해도 뒤 단계는 진행한다.
  for v_batch in 1..2 loop
    begin
      v_quota := public.prune_public_write_quota_buckets(80000);
    exception when others then
      v_quota := pg_catalog.jsonb_build_object('ok', false, 'done', false, 'error', sqlstate);
    end;
    commit;
    exit when (v_quota ->> 'done')::boolean or (v_quota ->> 'ok')::boolean is not true;
  end loop;
  v_rollup := public.telemetry_rollup_days(3);
  commit;
  v_prune := public.telemetry_prune();
  commit;
  v_budget := public.telemetry_budget_refresh();
  commit;
  perform public.bp_ops_finish(
    'telemetry-maintain',
    case
      when (v_quota ->> 'ok')::boolean is not true then 'quota_prune_failed'
      when (v_rollup ->> 'ok')::boolean is not true
        or (v_prune ->> 'ok')::boolean is not true
        or (v_budget ->> 'ok')::boolean is not true then 'invalid_result'
      when (v_quota ->> 'done')::boolean is not true then 'quota_prune_backlog'
      when v_budget ->> 'degrade_mode' is distinct from 'full' then 'budget_backlog'
    end,
    pg_catalog.jsonb_build_object('quota', v_quota, 'rollup', v_rollup, 'prune', v_prune, 'budget', v_budget)
  );
end;
$$;

create or replace procedure public.bp_ops_analytics_maintain()
language plpgsql
as $$
declare
  v_rollup jsonb;
  v_prune jsonb;
begin
  if public.bp_ops_setting('ops_app_origin') is null then return; end if;
  perform public.ops_cron_heartbeat('analytics-maintain', 'start');
  commit;
  v_rollup := public.maintain_analytics_rollups(7);
  commit;
  v_prune := public.prune_analytics_events(90);
  commit;
  perform public.bp_ops_finish(
    'analytics-maintain',
    case when (v_rollup ->> 'ok')::boolean is not true or (v_prune ->> 'ok')::boolean is not true then 'invalid_result' end,
    pg_catalog.jsonb_build_object('rollup', v_rollup, 'prune', v_prune)
  );
end;
$$;

create or replace procedure public.bp_ops_funnel_maintain()
language plpgsql
as $$
declare
  v_rollup jsonb;
begin
  if public.bp_ops_setting('ops_app_origin') is null then return; end if;
  perform public.ops_cron_heartbeat('funnel-maintain', 'start');
  commit;
  v_rollup := public.admin_funnel_rollup_days(3);
  commit;
  perform public.bp_ops_finish(
    'funnel-maintain',
    case when (v_rollup ->> 'ok')::boolean is not true then 'invalid_result' end,
    pg_catalog.jsonb_build_object('rollup', v_rollup)
  );
end;
$$;

create or replace procedure public.bp_ops_integrity_scan()
language plpgsql
as $$
declare
  v_scan jsonb;
begin
  if public.bp_ops_setting('ops_app_origin') is null then return; end if;
  perform public.ops_cron_heartbeat('integrity-scan', 'start');
  commit;
  v_scan := public.integrity_scan_recent(6, public.bp_anti_abuse_rules_version());
  commit;
  perform public.bp_ops_finish(
    'integrity-scan',
    case when (v_scan ->> 'scanned') is null or (v_scan ->> 'flagged') is null then 'invalid_result' end,
    v_scan
  );
end;
$$;

create or replace procedure public.bp_ops_credit_expire()
language plpgsql
as $$
declare
  v_sweep jsonb;
  v_expired int := 0;
  v_done boolean := false;
begin
  if public.bp_ops_setting('ops_app_origin') is null then return; end if;
  perform public.ops_cron_heartbeat('credit-expire', 'start');
  commit;
  for v_batch in 1..50 loop
    v_sweep := public.sweep_expired(500);
    commit;
    v_expired := v_expired + (v_sweep ->> 'expired')::int;
    v_done := (v_sweep ->> 'expired')::int < 500;
    exit when v_done;
  end loop;
  perform public.bp_ops_finish(
    'credit-expire',
    case when v_done is not true then 'backlog' end,
    pg_catalog.jsonb_build_object('expired_lots', v_expired, 'done', v_done)
  );
end;
$$;

create or replace procedure public.bp_ops_privacy_maintain()
language plpgsql
as $$
declare
  v_retention jsonb;
  v_display jsonb;
  v_anon jsonb;
  v_backlog boolean;
begin
  if public.bp_ops_setting('ops_app_origin') is null then return; end if;
  perform public.ops_cron_heartbeat('privacy-maintain', 'start');
  commit;
  -- 한 번에 100건까지라 밀린 만큼 이어서 처리한다(docs/privacy-retention.md).
  for v_batch in 1..20 loop
    v_retention := public.maintain_privacy_retention(100);
    commit;
    v_display := public.prune_commerce_display_evidence(100);
    commit;
    exit when (v_retention ->> 'processed')::int + (v_retention ->> 'errors')::int < 100
          and (v_display ->> 'has_more')::boolean is not true;
  end loop;
  v_anon := public.oauth_anon_privacy_status();
  commit;
  -- 이전 라우트가 200 을 돌려주던 조건: 처리할 · 막힌 · 실패한 건이 모두 0.
  select bool_or(coalesce((v_retention ->> k)::numeric, 1) > 0) into v_backlog
    from unnest(array[
      'payment_ready', 'payment_blocked', 'payment_failures',
      'content_report_ready', 'content_report_blocked', 'content_report_failures'
    ]) k;
  perform public.bp_ops_finish(
    'privacy-maintain',
    case
      when (v_retention ->> 'ok')::boolean is not true
        or (v_display ->> 'ok')::boolean is not true
        or coalesce((v_anon ->> 'failures')::int, 1) > 0 then 'failed'
      when v_backlog
        or (v_display ->> 'has_more')::boolean
        or coalesce((v_anon ->> 'due')::int, 1) > 0
        or coalesce((v_anon ->> 'blocked')::int, 1) > 0
        or (v_anon ->> 'capped')::boolean is not false then 'backlog'
    end,
    pg_catalog.jsonb_build_object('retention', v_retention, 'display', v_display, 'anon', v_anon)
  );
end;
$$;

-- content-maintain 라우트의 DB 단계 — 만료 처리와 정리 작업 등록. 등록된 파일 정리는 다음 판정이 라우트를 부른다.
create or replace procedure public.bp_ops_content_prune()
language plpgsql
as $$
declare
  v_cost jsonb;
  v_oauth jsonb;
  v_highlight jsonb;
  v_upload jsonb;
begin
  if public.bp_ops_setting('ops_app_origin') is null then return; end if;
  perform public.ops_cron_heartbeat('content-prune', 'start');
  commit;
  v_cost := public.prune_generation_cost_controls(100);
  commit;
  v_oauth := public.prune_oauth_flow_intents(100);
  commit;
  v_highlight := public.request_expired_highlight_cleanup(100);
  commit;
  v_upload := public.enqueue_legacy_signed_upload_orphans(10);
  commit;
  perform public.bp_ops_finish(
    'content-prune',
    case
      when (v_cost ->> 'ok')::boolean is not true
        or v_oauth is null
        or (v_highlight ->> 'ok')::boolean is not true
        or (v_upload ->> 'ok')::boolean is not true then 'failed'
    end,
    pg_catalog.jsonb_build_object('cost', v_cost, 'oauth', v_oauth, 'highlight', v_highlight, 'upload', v_upload)
  );
end;
$$;

revoke all on procedure
  public.bp_ops_telemetry_maintain(),
  public.bp_ops_analytics_maintain(),
  public.bp_ops_funnel_maintain(),
  public.bp_ops_integrity_scan(),
  public.bp_ops_credit_expire(),
  public.bp_ops_privacy_maintain(),
  public.bp_ops_content_prune()
from public, anon, authenticated, service_role;

-- ── 스케줄(UTC) — 정리 작업의 KST 시각은 cron-job.org 때와 같다 ─────────────────────────────────────
select cron.schedule('bp-ops-tick', '*/5 * * * *', 'select public.bp_ops_tick()');
select cron.schedule('bp-integrity-scan', '0 * * * *', 'call public.bp_ops_integrity_scan()');
select cron.schedule('bp-content-prune', '30 * * * *', 'call public.bp_ops_content_prune()');
select cron.schedule('bp-telemetry-maintain', '5 15 * * *', 'call public.bp_ops_telemetry_maintain()');   -- KST 00:05
select cron.schedule('bp-analytics-maintain', '10 15 * * *', 'call public.bp_ops_analytics_maintain()');  -- KST 00:10
select cron.schedule('bp-funnel-maintain', '15 15 * * *', 'call public.bp_ops_funnel_maintain()');        -- KST 00:15
select cron.schedule('bp-privacy-maintain', '40 18 * * *', 'call public.bp_ops_privacy_maintain()');      -- KST 03:40
select cron.schedule('bp-credit-expire', '10 19 * * *', 'call public.bp_ops_credit_expire()');            -- KST 04:10
select cron.schedule('bp-ops-sweep', '30 19 * * *', 'select public.bp_ops_sweep()');                      -- KST 04:30
select cron.schedule(
  'bp-cron-history-prune', '20 19 * * *',                                                                -- KST 04:20
  $cron$delete from cron.job_run_details where end_time < now() - interval '7 days'$cron$
);

notify pgrst, 'reload schema';
