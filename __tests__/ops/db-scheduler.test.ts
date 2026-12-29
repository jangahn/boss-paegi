import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { register } from "node:module";
import test from "node:test";

register("../telemetry/node-loader.mjs", import.meta.url);

const { ANTI_ABUSE_RULES_VERSION } = await import("../../lib/anti-abuse-rules.ts");
const { PAYMENT_INTENT_EXPIRE_MS } = await import("../../lib/portone.ts");
const { QUEUED_STALE_MS, SUBMIT_ACK_STALE_MS } = await import("../../lib/character-gen/generation-deadlines.ts");
const preflight = await import("../../lib/character-gen/preflight-continuation-targets.ts");
const { CANDIDATE_TTL_MS } = await import("../../lib/generation.ts");
const { discoverOpsRouteNames } = await import("./ops-route-inventory.ts");

/**
 * DB 스케줄러(0134) ↔ 앱 계약 — 할 일 판정이 라우트의 조건보다 좁아지면 일이 최대 하루 밀린다.
 * 동작(호출 · 간격 · 감시)은 supabase/tests/ops_db_scheduler.pgtap.sql 이 실제 DB 에서 본다.
 */
const MIGRATIONS = "supabase/migrations";
const latestDefinition = (name: string): string => {
  const files = readdirSync(MIGRATIONS).filter((file) => file.endsWith(".sql")).sort();
  const bodies = files.map((file) => readFileSync(`${MIGRATIONS}/${file}`, "utf8")).filter((sql) => sql.includes(`function public.${name}(`));
  const sql = bodies.at(-1);
  assert.ok(sql, `${name} 정의를 찾지 못했다`);
  const start = sql.lastIndexOf(`create or replace function public.${name}(`);
  return sql.slice(start, sql.indexOf("\n$$;", start) === -1 ? sql.indexOf("$$;", start) : sql.indexOf("\n$$;", start));
};
const minutes = (ms: number) => ms / 60_000;
const hours = (ms: number) => ms / 3_600_000;

test("DB 가 쓰는 어뷰징 규칙 버전은 앱과 같다", () => {
  assert.match(latestDefinition("bp_anti_abuse_rules_version"), new RegExp(`select '${ANTI_ABUSE_RULES_VERSION}'::text`));
});

test("할 일 판정의 시간 조건은 라우트의 상수와 같다", () => {
  const due = latestDefinition("bp_ops_due_items");
  const sweep = readFileSync("lib/character-gen/generation-sweep.ts", "utf8");
  const reconcile = readFileSync("app/api/ops/reconcile/route.ts", "utf8");
  const content = readFileSync("app/api/ops/content-maintain/route.ts", "utf8");
  // 회수 창 2분~4시간
  assert.match(sweep, /RECOVER_WINDOW_MS = 4 \* 60 \* 60 \* 1000/);
  assert.match(sweep, /RECOVER_MIN_AGE_MS = 2 \* 60 \* 1000/);
  assert.match(due, /between c\.t - interval '4 hours' and c\.t - interval '2 minutes'/);
  // 멈춘 생성 30분, 제출 응답이 불확실하면 200분
  assert.match(due, new RegExp(`then interval '${minutes(SUBMIT_ACK_STALE_MS)} minutes' else interval '${minutes(QUEUED_STALE_MS)} minutes'`));
  assert.match(due, new RegExp(`g\\.status = 'done' and g\\.created_at < c\\.t - interval '${hours(CANDIDATE_TTL_MS)} hours'`));
  // 제출이 안 된 예약의 이어 가기 창과 방치 예약 환불
  assert.match(
    due,
    new RegExp(`list_generation_preflight_continuations\\(${preflight.PREFLIGHT_CONTINUE_MIN_AGE_MS / 1000}, ${preflight.PREFLIGHT_CONTINUE_MAX_AGE_COMMITTED_MS / 1000}, `),
  );
  assert.match(due, new RegExp(`list_stale_generation_preflight_owners\\(${preflight.PREFLIGHT_STALE_RELEASE_AGE_MS / 1000}, `));
  // 미결 주문 2시간, 시효를 넘기면 새 일로 본다
  assert.match(reconcile, /const STALE_MS = 2 \* 60 \* 60 \* 1000;/);
  assert.match(due, /o\.created_at < c\.t - interval '2 hours'/);
  assert.match(due, new RegExp(`interval '${hours(PAYMENT_INTENT_EXPIRE_MS)} hours' then ':expired'`));
  assert.match(due, /a\.state in \('pg_requested', 'pg_pending', 'pg_succeeded'\)/);
  // 남은 얼굴 임시 파일 12분
  assert.match(content, /const TMP_FACE_MAX_AGE_MS = 12 \* 60 \* 1000;/);
  assert.match(due, /o\.name like 'tmp\/face\/%' and o\.created_at < c\.t - interval '12 minutes'/);
});

test("DB 가 부르는 라우트는 남아 있는 ops 라우트 전부와 같다", () => {
  const dispatch = latestDefinition("bp_ops_dispatch");
  const called = [...dispatch.matchAll(/\('([a-z-]+)'\)/g)].map((match) => match[1]).sort();
  assert.deepEqual(called, discoverOpsRouteNames());
  const swept = [...latestDefinition("bp_ops_sweep").matchAll(/\('([a-z-]+)'\)/g)].map((match) => match[1]).sort();
  assert.deepEqual(swept, discoverOpsRouteNames());
});

test("하루치 쓰기 한도 행은 정리 1회 상한 안에 들어온다", () => {
  const sql = readFileSync(`${MIGRATIONS}/0134_ops_db_scheduler.sql`, "utf8");
  // docs/public-write-quotas.md 의 행위자별 하루 상한: 텔레메트리, 방문, 점수, 신고, 서명 주소, 시도 기록
  const dailyCeiling = 50_001 + 2_001 + 10_001 + 501 + 10_001 + 5_500;
  const batch = Number(/prune_public_write_quota_buckets\((\d+)\)/.exec(sql)?.[1]);
  assert.ok(batch > dailyCeiling, `${batch} <= ${dailyCeiling}`);
});

test("커밋하는 정리 프로시저는 예외를 삼키지 않는다 — 쓰기 한도 정리만 뒤 단계를 위해 실패를 결과로 남긴다", () => {
  const sql = readFileSync(`${MIGRATIONS}/0134_ops_db_scheduler.sql`, "utf8");
  assert.equal(sql.match(/exception when others/g)?.length, 1);
  assert.match(sql, /when \(v_quota ->> 'ok'\)::boolean is not true then 'quota_prune_failed'/);
  // 설정이 없는 DB(로컬 · CI)에서는 스케줄이 돌아도 바로 끝난다.
  assert.equal(sql.match(/if public\.bp_ops_setting\('ops_app_origin'\) is null then return; end if;/g)?.length, 7);
});
