import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { register } from "node:module";

register("../telemetry/node-loader.mjs", import.meta.url);

const { OPS_CRON_STALE_THRESHOLD_MS } = await import(
  "../../lib/ops-cron-heartbeat.ts"
);

/**
 * DB 스케줄러 침묵 감시 계약(v1.02 상호 감시 → v1.69 단일 감시) — 라우트를 부르는 주체가 DB 의 bp_ops_tick 하나이므로,
 * cron-job.org 가 하루 1번 조건 없이 부르는 두 라우트가 그 심박(last_started_at) 정지를 error 로 승격한다.
 */

test("silence threshold leaves headroom above the five-minute tick", () => {
  assert.deepEqual(Object.keys(OPS_CRON_STALE_THRESHOLD_MS), ["ops-tick"]);
  assert.equal(OPS_CRON_STALE_THRESHOLD_MS["ops-tick"], 20 * 60 * 1000);
  assert.ok(OPS_CRON_STALE_THRESHOLD_MS["ops-tick"] >= 3 * 5 * 60 * 1000);
});

test("both scheduled money routes watch the DB scheduler right after their own heartbeat", () => {
  for (const name of ["reconcile", "gen-recover"]) {
    const route = readFileSync(`app/api/ops/${name}/route.ts`, "utf8");
    // 감시는 자기 심박 기록 다음, 본 작업 전에 — 본 작업 실패가 감시를 굶기지 않게.
    assert.match(
      route,
      /heartbeat\(admin, "start", undefined, deadline\.signal\);[\s\S]{0,300}alertIfOpsCronSilent\(admin, "ops-tick", deadline\.signal\)/,
      name,
    );
    assert.equal(route.match(/alertIfOpsCronSilent\(/g)?.length, 1, name);
  }
});

test("gen-recover records the reconcile-convention heartbeat phases", () => {
  const genRecover = readFileSync("app/api/ops/gen-recover/route.ts", "utf8");
  assert.match(genRecover, /heartbeat\(admin, "start", undefined, deadline\.signal\)/);
  assert.match(
    genRecover,
    /heartbeat\([\s\S]*?admin,[\s\S]*?"failure",[\s\S]*?status === 503 \? "system_error" : "incomplete"/,
  );
  assert.match(genRecover, /heartbeat\(admin, "failure", "query_failed", deadline\.signal\)/);
  assert.match(
    genRecover,
    /heartbeat\([\s\S]*?createAdminClient\(\),[\s\S]*?"failure",[\s\S]*?"time_budget",[\s\S]*?AbortSignal\.timeout\(1_000\)/,
  );
});

test("watchdog and recorder stay best-effort — they never kill the host cron", () => {
  const lib = readFileSync("lib/ops-cron-heartbeat.ts", "utf8");
  assert.match(
    lib,
    /ops\.cron_heartbeat_stale/,
  );
  // 기록·감시의 모든 실패 경로는 warn 이며 throw 하지 않는다.
  assert.match(lib, /ops\.cron_heartbeat_fail/);
  assert.match(lib, /ops\.cron_heartbeat_watch_fail/);
  assert.doesNotMatch(lib, /throw /);
  // row 부재는 부트스트랩 — 침묵으로 치지 않는다.
  assert.match(lib, /if \(data === null\) return;/);
});
