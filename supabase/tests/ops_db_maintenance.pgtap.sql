-- ops_db_maintenance.pgtap.sql — 0134 DB 정리 프로시저가 끝까지 돌고 결과를 심박에 남기는지.
--
-- 단계마다 커밋하는 프로시저라 트랜잭션 안에서 부를 수 없다 — 이 파일은 트랜잭션을 열지 않고, 끝에서 남긴 설정과 심박을 지운다.
-- Run only on a disposable database after applying every migration in order.

select plan(4);

delete from vault.secrets where name in ('ops_app_origin', 'ops_cron_secret', 'ops_sentry_checkin_url');
delete from public.ops_cron_heartbeats;

call public.bp_ops_telemetry_maintain();
select is((select count(*)::int from public.ops_cron_heartbeats), 0, '설정이 없는 DB 에서는 정리도 하지 않는다');

select vault.create_secret('http://127.0.0.1:9', 'ops_app_origin') is not null as configured;
call public.bp_ops_telemetry_maintain();
call public.bp_ops_analytics_maintain();
call public.bp_ops_funnel_maintain();
call public.bp_ops_integrity_scan();
call public.bp_ops_credit_expire();
call public.bp_ops_privacy_maintain();
call public.bp_ops_content_prune();

select is(
  (select string_agg(job_name, ',' order by job_name) from public.ops_cron_heartbeats
    where last_started_at is not null and last_succeeded_at >= last_started_at and last_failed_at is null and job_name <> 'ops-tick'),
  'analytics-maintain,content-prune,credit-expire,funnel-maintain,integrity-scan,privacy-maintain,telemetry-maintain',
  '정리 작업 7개가 모두 성공으로 끝난다');
select is(
  (select string_agg(job_name, ',' order by job_name) from public.ops_cron_heartbeats where last_result is null and job_name <> 'ops-tick'),
  null, '작업마다 결과 집계를 남긴다');
select is(public.bp_ops_unhealthy_jobs(), '{}'::text[], '모두 끝나면 정상이다');

delete from vault.secrets where name in ('ops_app_origin', 'ops_cron_secret', 'ops_sentry_checkin_url');
delete from public.ops_cron_heartbeats;

select * from finish();
