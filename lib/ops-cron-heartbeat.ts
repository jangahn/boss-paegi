import "server-only";
import type { createAdminClient } from "@/lib/supabase/admin";
import { log, errInfo } from "@/lib/log";

type AdminClient = ReturnType<typeof createAdminClient>;

/** 라우트가 심박을 남기는 작업. DB 안에서 도는 작업의 심박은 DB 가 직접 남긴다(0134). */
export type OpsCronJob = "reconcile" | "gen-recover";
/** 라우트가 멈춤을 확인하는 DB 작업 — 5분마다 할 일을 판정해 라우트를 부르는 bp_ops_tick(0134). */
export type OpsWatchedJob = "ops-tick";
export type OpsCronHeartbeatPhase = "start" | "success" | "failure";

/**
 * 침묵 임계 — 실행 주기(5분)의 여유 배수. last_started_at 이 이보다 오래 멈추면 DB 스케줄러가 선 것으로 보고
 * 라우트가 error 로 승격한다. 라우트는 cron-job.org 가 하루 1번 조건 없이 부르므로 DB 스케줄러가 서도 하루 안에 드러나고,
 * 그보다 빠른 감지는 bp_ops_tick 이 5분마다 보내는 Sentry 크론 감시 신호가 맡는다(신호가 끊기면 Sentry 가 알린다).
 */
export const OPS_CRON_STALE_THRESHOLD_MS: Record<OpsWatchedJob, number> = {
  "ops-tick": 20 * 60 * 1000,
};

/** cron 심박 기록 — best-effort: RPC 실패는 경고만 남긴다(심박이 cron 자체를 죽이면 안 됨). */
export async function recordOpsCronHeartbeat(
  admin: AdminClient,
  job: OpsCronJob,
  phase: OpsCronHeartbeatPhase,
  errorCode?: string,
  signal?: AbortSignal,
): Promise<void> {
  try {
    const request = admin.rpc("ops_cron_heartbeat", {
      p_job: job,
      p_phase: phase,
      p_error_code: errorCode ?? null,
    });
    const { error } = await (signal ? request.abortSignal(signal) : request);
    if (error) {
      log.warn("ops.cron_heartbeat_fail", { job, phase, ...errInfo(error) });
    }
  } catch (error) {
    log.warn("ops.cron_heartbeat_fail", { job, phase, ...errInfo(error) });
  }
}

/**
 * DB 스케줄러 침묵 감시 — 대상 작업의 last_started_at 이 임계보다 오래 멈춰 있으면
 * `ops.cron_heartbeat_stale`(error → Sentry 이슈)로 승격한다. row 부재는 첫 심박
 * 이전(부트스트랩)이라 침묵으로 치지 않고, 감시 실패도 경고만(감시가 본 cron 을 죽이면 안 됨).
 */
export async function alertIfOpsCronSilent(
  admin: AdminClient,
  job: OpsWatchedJob,
  signal?: AbortSignal,
): Promise<void> {
  try {
    let query = admin
      .from("ops_cron_heartbeats")
      .select("last_started_at")
      .eq("job_name", job);
    if (signal) query = query.abortSignal(signal);
    const { data, error } = await query.maybeSingle();
    if (error) {
      log.warn("ops.cron_heartbeat_watch_fail", { job, ...errInfo(error) });
      return;
    }
    if (data === null) return;
    const lastStartedAt =
      typeof data.last_started_at === "string"
        ? Date.parse(data.last_started_at)
        : NaN;
    if (!Number.isFinite(lastStartedAt)) {
      log.warn("ops.cron_heartbeat_watch_fail", {
        job,
        reason: "invalid_last_started_at",
      });
      return;
    }
    const staleThresholdMs = OPS_CRON_STALE_THRESHOLD_MS[job];
    const silentForMs = Date.now() - lastStartedAt;
    if (silentForMs > staleThresholdMs) {
      log.error("ops.cron_heartbeat_stale", {
        job,
        lastStartedAt: data.last_started_at,
        silentForMs,
        staleThresholdMs,
      });
    }
  } catch (error) {
    log.warn("ops.cron_heartbeat_watch_fail", { job, ...errInfo(error) });
  }
}
