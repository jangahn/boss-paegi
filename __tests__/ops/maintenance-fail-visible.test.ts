import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  OPS_MAINTENANCE_ROUTE_BUDGET_MS,
  boundedBatchMayHaveMore,
  createOpsMaintenanceDeadline,
  opsMaintenanceDeadlineReached,
  opsMaintenanceResponseInit,
  opsMaintenanceStatus,
  opsMaintenanceTimeRemaining,
  runOpsMaintenanceWithDeadline,
} from "../../lib/ops-maintenance-status.ts";
import {
  advanceChronologicalCursor,
  chronologicalKeysetFilter,
  compareChronologicalKey,
  isAfterChronologicalCursor,
} from "../../lib/ops-keyset-pagination.ts";
import { discoverOpsRouteNames } from "./ops-route-inventory.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

function route(name: string): string {
  return readFileSync(join(HERE, `../../app/api/ops/${name}/route.ts`), "utf8");
}

test("generation recovery never reports green on query or durable retry failures", () => {
  // v1.04: 스윕 실체는 lib/character-gen/generation-sweep 으로 분해 — 내용 계약(스캔·카운터)은
  // 스테이지 lib 을, 스케줄러 응답·상태 매핑 계약은 route 를 각각 핀한다.
  const sweep = readFileSync(
    join(HERE, "../../lib/character-gen/generation-sweep.ts"),
    "utf8",
  );
  const source = route("gen-recover");
  assert.match(
    sweep,
    /if \(pageError\) \{[\s\S]*?SWEEP_SCAN_QUERY_FAILED/,
    "scan query failure must surface as a non-green outcome",
  );
  assert.match(
    source,
    /scan\.kind === "query_failed"[\s\S]*?"query_failed"[\s\S]*?opsMaintenanceResponseInit\(503\)/,
    "route must map a failed scan to 503 with the shared headers",
  );
  for (const errorName of [
    "deletedRowsError",
    "staleDoneError",
    "cleanupQueryError",
    "prErr",
  ]) {
    assert.match(
      sweep,
      new RegExp(`if \\(${errorName}\\) \\{[\\s\\S]*?counters\\.systemErrors\\+\\+`),
      `${errorName} must make the scheduler result non-green`,
    );
  }
  assert.match(
    sweep,
    /if \(pageError \|\| !Array\.isArray\(page\)\) \{\s*counters\.systemErrors\+\+;\s*stuckScanFailed = true/,
    "every failed or malformed page in the stuck-generation scan must make the scheduler result non-green",
  );
  assert.match(
    source,
    /const retryPending =\s*counters\.pending \+ counters\.cleanupPending \+ counters\.refundPending/,
  );
  assert.match(
    source,
    /const status = opsMaintenanceStatus\(\{[\s\S]*?systemErrors: counters\.systemErrors,[\s\S]*?retryPending,[\s\S]*?boundedBacklogs: counters\.boundedBacklogs,[\s\S]*?\}\)/,
  );
  assert.match(sweep, /if \(!Array\.isArray\(page\)\) \{/);
  assert.doesNotMatch(sweep, /\.range\(/);
  assert.doesNotMatch(source, /\.range\(/);
  assert.match(
    sweep,
    /let recoveryCursor: ChronologicalCursor \| null = null/,
  );
  assert.match(
    sweep,
    /pageQuery = pageQuery\.or\(\s*chronologicalKeysetFilter\(recoveryCursor\)/,
  );
  assert.match(sweep, /let stuckCursor: ChronologicalCursor \| null = null/);
  assert.match(
    sweep,
    /pageQuery = pageQuery\.or\(chronologicalKeysetFilter\(stuckCursor\)\)/,
  );
  assert.match(
    sweep,
    /advanceChronologicalCursor\(\s*validatedPage,\s*recoveryCursor/,
  );
  assert.match(sweep, /if \(allTargets\.length > SWEEP_LIMIT\)/);
  assert.match(
    source,
    /NextResponse\.json\([\s\S]*?\{ ok: status === 200, \.\.\.result \},[\s\S]*?opsMaintenanceResponseInit\(status\)/,
  );
});

test("generation recovery keyset cannot skip rows when earlier statuses leave the scan", () => {
  const createdAt = "2026-07-29T00:00:00.000Z";
  const rows = Array.from({ length: 2_000 }, (_, index) => ({
    id: `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`,
    created_at: createdAt,
    index,
  }));
  const firstPage = rows.slice(0, 1_000);
  const cursor = advanceChronologicalCursor(firstPage, null);
  assert.ok(cursor);
  assert.equal(
    chronologicalKeysetFilter(cursor),
    `created_at.gt.${createdAt},and(created_at.eq.${createdAt},id.gt.${firstPage.at(-1)!.id})`,
  );

  // Five hundred rows from page 1 concurrently transition out of queued/done.
  const mutableWindow = rows.filter((row) => row.index >= 500);
  const keysetSecondPage = mutableWindow
    .filter((row) => isAfterChronologicalCursor(row, cursor))
    .slice(0, 1_000);
  assert.equal(keysetSecondPage[0]?.index, 1_000);
  assert.equal(keysetSecondPage.at(-1)?.index, 1_999);

  // The former offset implementation starts at the shrunken offset 1000 and
  // therefore skips original rows 1000..1499.
  const offsetSecondPage = mutableWindow.slice(1_000, 2_000);
  assert.equal(offsetSecondPage[0]?.index, 1_500);

  assert.throws(
    () => advanceChronologicalCursor([firstPage.at(-1)!], cursor),
    /non_advancing_chronological_page/,
  );
});

test("generation recovery keyset preserves PostgreSQL microsecond order", () => {
  const earlier = {
    createdAt: "2026-07-29T00:00:00.000001Z",
    id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
  };
  const later = {
    createdAt: "2026-07-29T00:00:00.000002Z",
    id: "00000000-0000-4000-8000-000000000000",
  };
  assert.equal(compareChronologicalKey(earlier, later), -1);
  assert.deepEqual(
    advanceChronologicalCursor(
      [
        { created_at: earlier.createdAt, id: earlier.id },
        { created_at: later.createdAt, id: later.id },
      ],
      null,
    ),
    later,
  );
  assert.equal(
    compareChronologicalKey(earlier, {
      createdAt: "2026-07-29T09:00:00.000001+09:00",
      id: earlier.id,
    }),
    0,
  );
  assert.throws(
    () =>
      chronologicalKeysetFilter({
        createdAt: "2026-02-30T00:00:00Z",
        id: earlier.id,
      }),
    /invalid_chronological_cursor/,
  );
});

test("reconcile exposes unresolved work, refund retry states, faults, and full batches", () => {
  const source = route("reconcile");
  assert.match(
    source,
    /const retryPending = unresolved\.length \+ sweep\.retryPending/,
  );
  // 24h 시효 내 non-terminal 감시 상태는 retryPending 과 분리 — 합쳐지면
  // 스케줄러 응답이 장시간 연속 429 가 되어 cron-job.org 가 잡을 자동
  // 비활성화한다(2026-08-19 실사고). 관측(stale 경고)에는 포함, 제어(코드)에는 불포함.
  assert.match(source, /const watching: string\[\] = \[\]/);
  assert.match(source, /watching\.push\(row\.order_uuid\)/);
  assert.match(source, /watching: watching\.length,/);
  assert.doesNotMatch(
    source,
    /retryPending = unresolved\.length \+ watching/,
  );
  assert.match(
    source,
    /boundedBatchMayHaveMore\(rows\.length, BATCH\)[\s\S]*?sweep\.boundedBacklogs/,
  );
  assert.match(
    source,
    /requireSupabaseExactCount\([\s\S]*"pay\.reconcile\.open_issues"[\s\S]*\.from\("reconciliation_issues"\)[\s\S]*\.eq\("state", "open"\)/,
  );
  assert.match(
    source,
    /manualReview > 0 && openIssues === 0[\s\S]*systemErrors \+= 1/,
  );
  assert.match(
    source,
    /const status = opsMaintenanceStatus\(\{\s*systemErrors,\s*retryPending,\s*boundedBacklogs,\s*operatorPending: openIssues,/,
  );
  assert.match(
    source,
    /if \(status === 200\) \{[\s\S]*?heartbeat\([\s\S]*?admin,[\s\S]*?"success"[\s\S]*?\} else \{[\s\S]*?heartbeat\([\s\S]*?"failure"[\s\S]*?status === 503 \? "system_error" : "incomplete"/,
  );
  assert.match(
    source,
    /ok: status === 200,[\s\S]*?refundBlocked: sweep\.blocked,[\s\S]*?refundOutstanding: sweep\.outstanding,[\s\S]*?refundPending: sweep\.pending,[\s\S]*?opsMaintenanceResponseInit\(status\)/,
  );
});

test("content maintenance uses the same non-green scheduler contract", () => {
  const source = route("content-maintain");
  assert.match(
    source,
    /const status = opsMaintenanceStatus\(\{[\s\S]*?systemErrors: result\.systemErrors,[\s\S]*?retryPending,[\s\S]*?boundedBacklogs: result\.boundedBacklogs,[\s\S]*?\}\)/,
  );
  assert.match(
    source,
    /boundedBatchMayHaveMore\(result\.expired, EXPIRE_LIMIT\)/,
  );
  assert.match(
    source,
    /boundedBatchMayHaveMore\([\s\S]*?cleanup\.claimed,[\s\S]*?DURABLE_CLEANUP_LIMIT/,
  );
  assert.match(
    source,
    /drainAccountReactivationJobs\([\s\S]*?\{ maxDurationMs: REACTIVATION_BUDGET_MS \}[\s\S]*?reactivationRetryBacklog = reactivation\.retryBacklog/,
  );
  assert.ok(
    source.indexOf("drainAccountReactivationJobs(") <
      source.indexOf("listStorageObjectsPaginated<"),
    "reactivation must run before the unbounded Storage inventory walk",
  );
  assert.match(
    source,
    /reactivationFailures = reactivation\.failures[\s\S]*?reactivationClaimFailures = reactivation\.claimFailures[\s\S]*?reactivationBacklogSample = reactivation\.backlogSample/,
  );
  assert.match(
    source,
    /reactivation\.claimErrors > 0 \|\| reactivation\.healthErrors > 0[\s\S]*?result\.systemErrors \+=/,
  );
  assert.match(
    source,
    /Math\.max\([\s\S]*?result\.reactivationPending,[\s\S]*?result\.reactivationRetryBacklog/,
    "durable backoff rows must keep cron non-2xx even when no job is due",
  );
  assert.match(
    source,
    /generationProviderOutputScrubBacklog[\s\S]*?boundedBacklogs \+= 1/,
    "private provider URL scrub backlog must keep bounded maintenance non-green",
  );
  assert.match(
    source,
    /\.rpc\("prune_oauth_flow_intents",[\s\S]*?const parsed = parseOAuthFlowPruneResult\(prune\);[\s\S]*?if \(pruneError \|\| !parsed\)/,
    "OAuth pruning must reject failures and malformed acknowledgements through the exact parser",
  );
  assert.match(
    source,
    /result\.oauthFlowTargetAuthorityLossConverged =[\s\S]*?parsed\.targetAuthorityLossConverged[\s\S]*?result\.oauthFlowTargetAuthorityLossBacklog =[\s\S]*?parsed\.targetAuthorityLossBacklog[\s\S]*?result\.oauthFlowPendingExpiryBacklog =[\s\S]*?parsed\.pendingExpiryBacklog[\s\S]*?result\.oauthFlowTerminalRetentionBacklog =[\s\S]*?parsed\.terminalRetentionBacklog[\s\S]*?result\.oauthFlowUnconsumedMigrationBacklog =[\s\S]*?parsed\.unconsumedMigrationBacklog[\s\S]*?result\.oauthFlowUnreleasedContinueBacklog =[\s\S]*?parsed\.unreleasedContinueBacklog[\s\S]*?result\.oauthFlowUnboundClaimBacklog =[\s\S]*?parsed\.unboundClaimBacklog/,
    "all five authoritative OAuth backlog counts must be preserved in the response",
  );
  assert.match(
    source,
    /oauthFlowPruneHasBacklog\(parsed\)[\s\S]*?result\.boundedBacklogs \+= 1/,
    "any OAuth expiry, terminal-retention, unconsumed-migration, unreleased-continue, or unbound-claim backlog must keep cron non-green",
  );
  assert.match(
    source,
    /oauthFlowPruneErrors \+= 1;[\s\S]*?systemErrors \+= 1;/,
    "malformed or failed OAuth pruning must be a 503-class system error",
  );
  assert.match(
    source,
    /oauthAnonAuthCleanupBacklog = cleanup\.backlog[\s\S]*?retryPending =[\s\S]*?result\.oauthAnonAuthCleanupBacklog/,
    "future OAuth Auth-cleanup retries must remain non-green when no lease is due",
  );
  assert.match(
    source,
    /retryPending =[\s\S]*?result\.generationProviderOutputScrubBacklog/,
    "private provider URL scrub backlog must remain retry-visible",
  );
  assert.match(
    source,
    /NextResponse\.json\([\s\S]*?\{ ok, retryPending, \.\.\.result \},[\s\S]*?opsMaintenanceResponseInit\(status\)/,
  );
});

test("maintenance status is exhaustive and never green at a bounded queue edge", () => {
  for (let systemErrors = 0; systemErrors <= 2; systemErrors += 1) {
    for (let retryPending = 0; retryPending <= 2; retryPending += 1) {
      for (
        let boundedBacklogs = 0;
        boundedBacklogs <= 2;
        boundedBacklogs += 1
      ) {
        for (
          let operatorPending = 0;
          operatorPending <= 2;
          operatorPending += 1
        ) {
          const expected =
            systemErrors > 0
              ? 503
              : retryPending > 0 || boundedBacklogs > 0 || operatorPending > 0
                ? 429
                : 200;
          assert.equal(
            opsMaintenanceStatus({
              systemErrors,
              retryPending,
              boundedBacklogs,
              operatorPending,
            }),
            expected,
          );
        }
      }
    }
  }

  assert.equal(boundedBatchMayHaveMore(9, 10), false);
  assert.equal(boundedBatchMayHaveMore(10, 10), true);
  assert.equal(boundedBatchMayHaveMore(11, 10), true);
  assert.equal(boundedBatchMayHaveMore(Number.NaN, 10), true);
  assert.equal(
    opsMaintenanceStatus({
      systemErrors: Number.NaN,
      retryPending: 0,
      boundedBacklogs: 0,
    }),
    503,
  );
  assert.deepEqual(opsMaintenanceResponseInit(200), {
    status: 200,
    headers: { "Cache-Control": "no-store" },
  });
  assert.deepEqual(opsMaintenanceResponseInit(429), {
    status: 429,
    headers: {
      "Cache-Control": "no-store",
      "Retry-After": "60",
    },
  });
  assert.deepEqual(opsMaintenanceResponseInit(503), {
    status: 503,
    headers: {
      "Cache-Control": "no-store",
      "Retry-After": "60",
    },
  });
  assert.deepEqual(opsMaintenanceResponseInit(401), {
    status: 401,
    headers: { "Cache-Control": "no-store" },
  });
  assert.deepEqual(opsMaintenanceResponseInit(500), {
    status: 500,
    headers: {
      "Cache-Control": "no-store",
      "Retry-After": "60",
    },
  });
});

test("every ops route finishes before the scheduler timeout and never uses 207", () => {
  const routeNames = discoverOpsRouteNames();
  assert.ok(routeNames.length > 0, "ops route discovery must not be empty");
  for (const name of routeNames) {
    const source = route(name);
    assert.match(source, /export const maxDuration = 25;/, name);
    assert.doesNotMatch(source, /\b207\b/, name);
    assert.match(
      source,
      /opsMaintenanceResponseInit\((?:429|5\d\d)\)/,
      `${name}: retryable responses must flow through the shared Retry-After helper`,
    );
    assert.doesNotMatch(
      source,
      /\bstatus\s*:\s*(?:429|5\d\d)\b/,
      `${name}: no raw retryable status may bypass common headers`,
    );
    assert.match(
      source,
      /const deadline = createOpsMaintenanceDeadline\(\)/,
      name,
    );
    assert.match(
      source,
      /runOpsMaintenanceWithDeadline(?:<NextResponse>)?\([\s\S]*?deadline,/,
      name,
    );
    assert.match(
      source,
      /maintenance_time_budget[\s\S]*?opsMaintenanceResponseInit\(429\)|opsMaintenanceResponseInit\(429\)[\s\S]*?maintenance_time_budget/,
      name,
    );
    assert.match(
      source,
      /\.abortSignal\(deadline\.signal\)|opsMaintenanceDeadlineReached\(deadline|listStorageObjectsPaginated|drainAccountReactivationJobs|recoverQueuedGeneration/,
      `${name}: authoritative I/O must be abort-aware or followed by a cooperative fence`,
    );
  }
  assert.equal(OPS_MAINTENANCE_ROUTE_BUDGET_MS, 20_000);
  // 심박 기록 구현은 공용 기록기(lib/ops-cron-heartbeat)로 위임됐다(v1.02) —
  // "route 작업과 함께 취소된다" 불변식은 route 가 signal 을 위임하고 기록기가
  // abortSignal 을 거는 두 조각으로 나뉘어 각각 핀한다.
  const heartbeatLib = readFileSync(
    join(HERE, "../../lib/ops-cron-heartbeat.ts"),
    "utf8",
  );
  assert.match(
    heartbeatLib,
    /request\.abortSignal\(signal\)/,
    "shared recorder: heartbeat must be cancelled with route work",
  );
  for (const name of ["reconcile", "gen-recover"]) {
    const source = route(name);
    assert.match(source, /AbortSignal\.timeout\(1_000\)/, name);
    assert.match(
      source,
      /"failure",[\s\S]*?"time_budget",[\s\S]*?AbortSignal\.timeout\(1_000\)/,
      `${name}: timeout must attempt a bounded durable failure heartbeat`,
    );
    assert.match(
      source,
      /recordOpsCronHeartbeat\(admin, "[a-z-]+", phase, errorCode, signal\)/,
      `${name}: heartbeat wrapper must forward the route signal to the shared recorder`,
    );
  }
});

test("the shared monotonic deadline has exact boundary semantics", async () => {
  let now = 1_000;
  const deadline = createOpsMaintenanceDeadline(20_000, () => now);
  assert.equal(opsMaintenanceTimeRemaining(deadline), 20_000);
  assert.equal(opsMaintenanceDeadlineReached(deadline, 2_000), false);
  now = 19_000;
  assert.equal(opsMaintenanceTimeRemaining(deadline), 2_000);
  assert.equal(opsMaintenanceDeadlineReached(deadline, 2_000), true);
  now = 21_000;
  assert.equal(opsMaintenanceTimeRemaining(deadline), 0);

  let workCalled = false;
  const timedOut = await runOpsMaintenanceWithDeadline(
    deadline,
    async () => {
      workCalled = true;
      return "work";
    },
    () => "timeout",
  );
  assert.equal(timedOut, "timeout");
  assert.equal(workCalled, false);
});

test("timeout owns the result before abort-aware work can resolve", async () => {
  const deadline = createOpsMaintenanceDeadline(5);
  let timeoutObservedAbort = false;
  const result = await runOpsMaintenanceWithDeadline(
    deadline,
    () =>
      new Promise<string>((resolve) => {
        deadline.signal.addEventListener(
          "abort",
          () => resolve("late_work_result"),
          { once: true },
        );
      }),
    async () => {
      timeoutObservedAbort = deadline.signal.aborted;
      return "timeout_result";
    },
  );
  assert.equal(result, "timeout_result");
  assert.equal(timeoutObservedAbort, true);
  assert.equal(deadline.signal.aborted, true);
});
