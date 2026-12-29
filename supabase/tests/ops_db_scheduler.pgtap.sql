-- ops_db_scheduler.pgtap.sql — 0134 DB 스케줄러의 판정 · 호출 · 감시 계약.
--
-- 단언: ① 설정이 없으면 아무 일도 하지 않는다 ② 할 일마다 맡는 라우트가 맞고, 아직 때가 아닌 일은 빠진다
--       ③ 할 일이 있는 라우트만 비밀값과 함께 부른다 ④ 같은 일이 남으면 5 → 10 → 20 → 40 → 60분, 새 일과 급한 일은 바로
--       ⑤ 닿지 못한 호출이 3번 이어지거나 작업이 실패 · 지연되면 비정상으로 알린다 ⑥ API 역할은 실행할 수 없다
-- 트랜잭션을 되돌리므로 pg_net 은 실제로 보내지 않는다(대기열 행만 확인).
-- Run only on a disposable database after applying every migration in order.

begin;
select plan(42);

-- ⑥ 권한
select is(
  (select count(*)::int
     from pg_catalog.pg_proc p
    cross join unnest(array['anon', 'authenticated', 'service_role']) as role_name
    where p.pronamespace = 'public'::regnamespace
      and (p.proname like 'bp\_ops\_%' or p.proname = 'bp_anti_abuse_rules_version')
      and has_function_privilege(role_name, p.oid, 'EXECUTE')),
  0, 'DB 스케줄러 함수와 프로시저는 API 역할이 실행할 수 없다');
select ok(not has_table_privilege('anon', 'public.ops_route_dispatches', 'SELECT')
          and not has_table_privilege('authenticated', 'public.ops_route_dispatches', 'SELECT')
          and not has_table_privilege('service_role', 'public.ops_route_dispatches', 'INSERT'),
          '호출 상태는 service_role 조회만 된다');
select is((select count(*)::int from cron.job where jobname like 'bp-%' and active), 10, '스케줄 10개가 등록돼 있다');
select throws_ok($$select public.ops_cron_heartbeat('unknown-job', 'start')$$, 'P0001', 'invalid_job', '모르는 작업의 심박은 거절한다');

-- ① 설정 없음
delete from vault.secrets where name in ('ops_app_origin', 'ops_cron_secret', 'ops_sentry_checkin_url');
select is(public.bp_ops_tick(), '{"enabled": false}'::jsonb, '설정이 없으면 판정하지 않는다');
select is(public.bp_ops_dispatch(), '{}'::text[], '설정이 없으면 부르지 않는다');
select is(public.bp_ops_sweep(), 0, '설정이 없으면 하루 1번 호출도 하지 않는다');

create temporary table fx (owner_id uuid not null default gen_random_uuid(), lot_id uuid);
insert into fx default values;
insert into auth.users (id, email) select owner_id, 'ops-' || owner_id || '@test.local' from fx;
insert into public.profiles (id, display_name) select owner_id, '스케줄러 픽스처' from fx
on conflict (id) do update set display_name = excluded.display_name;
insert into public.member_accounts (user_id, age_confirmed_at, terms_agreed_at, privacy_agreed_at)
select owner_id, now(), now(), now() from fx on conflict (user_id) do nothing;
with lot as (
  insert into public.credit_lots (user_id, source, qty, consumed, granted_at, expires_at)
  select owner_id, 'signup_bonus', 1, 1, now() - interval '1 day', now() + interval '300 days' from fx returning id
) update fx set lot_id = (select id from lot);

create function pg_temp.due(p_prefix text) returns text language sql as $$
  select coalesce(string_agg(d.route || case when d.urgent then '!' else '' end, ',' order by d.item), '')
    from public.bp_ops_due_items() d where d.item like p_prefix || '%'
$$;
create function pg_temp.gen(p_status text, p_age interval, p_requests text[], p_candidates jsonb, p_params jsonb default null)
returns uuid language sql as $$
  insert into public.ai_generations (owner_id, status, created_at, fal_request_ids, candidate_urls, gen_params, artifacts_cleaned_at)
  select owner_id, p_status, clock_timestamp() - p_age, p_requests, p_candidates, p_params,
         case when p_status in ('failed', 'picked', 'expired') then now() end from fx
  returning id
$$;

-- ② 판정: 생성
select is(pg_temp.due(''), '', '빈 DB 에는 할 일이 없다');
select pg_temp.gen('queued', interval '1 minute', array['a','b','c'], '[]');
select is(pg_temp.due('incomplete:'), '', '2분이 안 된 생성은 브라우저가 이어 가므로 부르지 않는다');
select pg_temp.gen('done', interval '10 minutes', array['a','b','c'], '["0.jpg","1.jpg","2.jpg"]');
select is(pg_temp.due('incomplete:'), '', '후보가 다 모인 생성은 할 일이 아니다');
select pg_temp.gen('queued', interval '10 minutes', array['a','b','c'], '["0.jpg"]');
select is(pg_temp.due('incomplete:'), 'gen-recover!', '후보가 덜 모인 생성은 30분까지 급한 일이다');
delete from public.ai_generations;
select pg_temp.gen('queued', interval '50 minutes', array['a','b','c'], '[]');
select is(pg_temp.due('incomplete:') || '|' || pg_temp.due('stuck:'), 'gen-recover|gen-recover', '30분 넘게 멈춘 생성은 환불할 일이다');
delete from public.ai_generations;
select pg_temp.gen('queued', interval '50 minutes', array[]::text[], '[]', '{"generation":{"candidates":[{"index":0,"submitState":"uncertain"}]}}');
select is(pg_temp.due('incomplete:') || '|' || pg_temp.due('stuck:'), 'gen-recover|', '제출 응답이 불확실하면 200분 전에는 환불하지 않는다');
delete from public.ai_generations;
select pg_temp.gen('queued', interval '201 minutes', array[]::text[], '[]', '{"generation":{"candidates":[{"index":0,"submitState":"uncertain"}]}}');
select is(pg_temp.due('stuck:'), 'gen-recover', '200분이 지나면 환불한다');
delete from public.ai_generations;
select pg_temp.gen('done', interval '25 hours', array['a'], '["0.jpg"]');
select is(pg_temp.due('expire:'), 'gen-recover', '24시간 동안 고르지 않은 생성은 만료할 일이다');
delete from public.ai_generations;
select pg_temp.gen('failed', interval '1 hour', array['a'], '[]');
select is(pg_temp.due(''), '', '정리까지 끝난 실패 생성은 할 일이 아니다');
update public.ai_generations set artifacts_cleaned_at = null, credit_lot_id = (select lot_id from fx), consumed_at = now();
select is(pg_temp.due('artifacts:') || '|' || pg_temp.due('refund:'), 'gen-recover|gen-recover', '산출물 정리와 환불이 남은 실패 생성은 할 일이다');
delete from public.ai_generations;

-- ② 판정: 주문
create function pg_temp.order_(p_status text, p_age interval, p_owner uuid) returns uuid language sql as $$
  with o as (select gen_random_uuid() as id)
  insert into public.orders (order_uuid, user_id, product_id, amount, credits, status, provider, payment_id, created_at,
                             expected_store_id, expected_currency, expected_channel_key)
  select o.id, p_owner, 'ops-test', 1000, 1, p_status, 'portone', replace(o.id::text, '-', ''), clock_timestamp() - p_age,
         'store', 'KRW', 'channel' from o returning order_uuid
$$;
create temporary table ord as select pg_temp.order_('pending', interval '90 minutes', (select owner_id from fx)) as id;
select is(pg_temp.due('order:'), '', '2시간이 안 된 미결 주문은 기다린다');
update public.orders set created_at = clock_timestamp() - interval '3 hours' where order_uuid = (select id from ord);
select is(pg_temp.due('order:'), 'reconcile', '2시간이 지난 미결 주문은 대사할 일이다');

-- ② 판정: 파일
insert into storage.objects (bucket_id, name, created_at) values ('dolls', 'tmp/face/ops-test/new.jpg', now() - interval '5 minutes');
select is(pg_temp.due('tmp-face:'), '', '12분이 안 된 얼굴 임시 파일은 쓰는 중이다');
insert into storage.objects (bucket_id, name, created_at) values ('dolls', 'tmp/face/ops-test/old.jpg', now() - interval '20 minutes');
select is(pg_temp.due('tmp-face:'), 'content-maintain', '12분이 지난 얼굴 임시 파일은 지울 일이다');

-- ③ 호출
select vault.create_secret('http://127.0.0.1:9', 'ops_app_origin');
select vault.create_secret('test-secret', 'ops_cron_secret');
create temporary table q0 as select coalesce(max(id), 0) as id from net.http_request_queue;
select is(public.bp_ops_dispatch(), array['content-maintain', 'reconcile'], '할 일이 있는 라우트만 부른다');
select results_eq(
  $$select url, method::text, headers ->> 'x-cron-secret' from net.http_request_queue where id > (select id from q0) order by url$$,
  $$values ('http://127.0.0.1:9/api/ops/content-maintain', 'POST', 'test-secret'), ('http://127.0.0.1:9/api/ops/reconcile', 'POST', 'test-secret')$$,
  '운영 라우트 주소와 비밀값으로 부른다');
select is(public.bp_ops_dispatch(), '{}'::text[], '방금 부른 같은 일은 다시 부르지 않는다');
create temporary table q1 as select coalesce(max(id), 0) as id from net.http_request_queue;
select is(public.bp_ops_sweep(), 3, '하루 1번은 할 일과 무관하게 부른다');
select is(
  (select string_agg(split_part(url, '/api/ops/', 2), ',' order by url) from net.http_request_queue where id > (select id from q1)),
  'content-maintain,gen-recover,reconcile', '하루 1번 호출은 세 라우트 전부다');

-- ④ 간격
create function pg_temp.after(p_minutes int) returns text language plpgsql as $$
begin
  update public.ops_route_dispatches set last_called_at = clock_timestamp() - make_interval(mins => p_minutes) where route = 'reconcile';
  return array_to_string(array(select r from unnest(public.bp_ops_dispatch()) r where r = 'reconcile'), ',');
end $$;
select is(pg_temp.after(4) || '|' || pg_temp.after(5), '|reconcile', '처음에는 5분 뒤에 다시 부른다');
select is(pg_temp.after(9) || '|' || pg_temp.after(10), '|reconcile', '그대로면 10분 뒤');
select is(pg_temp.after(19) || '|' || pg_temp.after(20), '|reconcile', '그다음은 20분 뒤');
select is(pg_temp.after(39) || '|' || pg_temp.after(40), '|reconcile', '그다음은 40분 뒤');
select is(pg_temp.after(59) || '|' || pg_temp.after(60) || '|' || pg_temp.after(59) || '|' || pg_temp.after(60), '|reconcile||reconcile', '1시간에서 멈춘다');
update public.orders set created_at = clock_timestamp() - interval '7 hours' where order_uuid = (select id from ord);
select is(pg_temp.after(1), 'reconcile', '시효를 넘겨 단계가 바뀌면 바로 부른다');
insert into auth.users (id, email) values ('0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a', 'ops-second@test.local');
insert into public.profiles (id, display_name) values ('0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a', '두 번째 픽스처') on conflict (id) do nothing;
select pg_temp.order_('pending', interval '3 hours', '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a');
select is(pg_temp.after(1), 'reconcile', '새 일이 더해지면 바로 부른다');
select pg_temp.gen('queued', interval '10 minutes', array['a','b','c'], '[]');
select is(public.bp_ops_dispatch() || public.bp_ops_dispatch(), array['gen-recover', 'gen-recover'], '급한 일은 판정마다 부른다');
delete from public.ai_generations;
delete from public.orders where product_id = 'ops-test';
select public.bp_ops_dispatch();
select is((select string_agg(route, ',') from public.ops_route_dispatches), 'content-maintain', '일이 없어진 라우트의 상태는 지운다');

-- ⑤ 감시
select is(public.bp_ops_unhealthy_jobs(), '{}'::text[], '막 설치한 DB 는 정상이다');
update public.ops_route_dispatches set unreachable_count = 3 where route = 'content-maintain';
select is(public.bp_ops_unhealthy_jobs(), array['content-maintain'], '3번 이어서 닿지 못한 라우트는 비정상이다');
delete from public.ops_route_dispatches;
select public.ops_cron_heartbeat('telemetry-maintain', 'start');
select public.bp_ops_finish('telemetry-maintain', 'budget_backlog', '{}');
select is(public.bp_ops_unhealthy_jobs(), array['telemetry-maintain'], '마지막 실행이 실패한 작업은 비정상이다');
update public.ops_cron_heartbeats set last_failed_at = null, last_succeeded_at = now() - interval '27 hours' where job_name = 'telemetry-maintain';
select is(public.bp_ops_unhealthy_jobs(), array['telemetry-maintain'], '하루 작업이 26시간 넘게 성공하지 못하면 비정상이다');
select vault.create_secret('http://127.0.0.1:9/checkin', 'ops_sentry_checkin_url');
select is(public.bp_ops_tick() -> 'unhealthy', '["telemetry-maintain"]'::jsonb, '판정 결과에 비정상 작업이 담긴다');
select is(
  (select convert_from(body, 'UTF8')::jsonb ->> 'status' from net.http_request_queue where url = 'http://127.0.0.1:9/checkin'),
  'error', 'Sentry 크론 감시에 실패로 알린다');
select is((select last_result -> 'unhealthy' from public.ops_cron_heartbeats where job_name = 'ops-tick'), '["telemetry-maintain"]'::jsonb, '판정 결과가 심박에 남는다');

select * from finish();
rollback;
