import Link from "@/components/Link";
import { notFound, redirect } from "next/navigation";
import { requireAdmin } from "@/lib/auth-server";
import { getIntegrityDetail } from "@/lib/admin-integrity";
import { IntegrityActions } from "@/components/admin/IntegrityActions";
import { formatDuration, weaponLabel } from "@/lib/report";
import { fmtKst } from "@/lib/admin-format";
import {
  HITS_PER_SEC_SUSTAINED,
  HUMAN_APM_SUSTAINED_OBSERVED,
  HUMAN_SCORE_PER_SEC_OBSERVED,
  INTERVAL_CV_MIN,
  MAX_REASONABLE_DURATION_MS,
  SCORE_PER_SEC_MAX,
  timeCapScoreCeiling,
} from "@/lib/anti-abuse-rules";
import { getSessionLimits } from "@/lib/config/getters";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const STATUS_LABEL: Record<string, string> = {
  registered: "정상",
  pending: "검토 대기",
  cleared: "정상 확인",
  voided: "무효",
};

/** 인간 지속 apm 상한 참조선(anti-abuse-rules HUMAN_APM_SUSTAINED_OBSERVED, 실측 ≥60s ~879) — 봇(≈3600 고정)과 육안 대비.
 *  임계·기준선은 전부 규칙 모듈 상수에서 온다(v11: 하드코딩 1,267·1,400·18×60·0.08·900000 제거). */
const HUMAN_APM_CEILING = HUMAN_APM_SUSTAINED_OBSERVED;

export default async function AdminIntegrityDetailPage({
  params,
}: {
  params: Promise<{ scoreId: string }>;
}) {
  const gate = await requireAdmin();
  if (!gate.ok) redirect("/");
  const { scoreId } = await params;
  const d = await getIntegrityDetail(scoreId);
  if (!d) notFound();
  // S11 기준(v12) — 지금 발행된 최대 플레이 시간. 플래그 행에 저장된 임계는 「발화 신호」 목록이 보여 준다.
  const timeCapSeconds = (await getSessionLimits()).timeLimit.maxPlaySeconds;
  const timeCapCeiling = timeCapScoreCeiling(timeCapSeconds);

  const scorePerSec = d.durationMs > 0 ? Math.round((d.score / d.durationMs) * 1000) : 0;
  const t = d.telemetry;
  const scoreMismatch =
    t?.score != null && d.score > 0 ? Math.round((Math.abs(d.score - t.score) / d.score) * 100) : null;

  return (
    <main className="mx-auto w-full max-w-3xl px-4 py-6">
      <Link href="/admin/integrity" className="text-sm text-sky-600 underline-offset-4 hover:underline">
        ← 리뷰 큐
      </Link>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <h1 className="text-xl font-bold tabular-nums">{d.score.toLocaleString()}점</h1>
        <span className="rounded-full bg-foreground/10 px-2 py-0.5 text-xs text-zinc-400">
          {STATUS_LABEL[d.reviewStatus] ?? d.reviewStatus}
        </span>
        {d.abuseStatus === "banned" && (
          <span className="rounded-full bg-red-600 px-2 py-0.5 text-xs font-semibold text-white">정지된 유저</span>
        )}
        {d.flag && <span className="text-sm font-semibold text-red-500">위험도 {d.flag.abuseScore}</span>}
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-zinc-500">
        <Link
          href={`/admin/users/${d.ownerId}`}
          className="text-sky-600 underline-offset-2 hover:underline"
          title="회원 상세로 이동"
        >
          {d.ownerName} {d.email ? `· ${d.email}` : ""} →
        </Link>
        <Link
          href={`/admin/integrity?ownerId=${d.ownerId}`}
          className="rounded-full border border-foreground/15 px-2 py-0.5 text-[11px] transition hover:bg-foreground/10"
          title="이 유저의 다른 flag만 필터"
        >
          이 유저 flag 모아보기
        </Link>
        <span className="text-[11px] text-zinc-400">· {fmtKst(d.createdAt)}</span>
      </div>

      {/* 종합 지표 */}
      <Section title="점수 지표">
        <Grid>
          <Field
            label="점수/초"
            value={`${scorePerSec.toLocaleString()} (인간 실측 ≤${HUMAN_SCORE_PER_SEC_OBSERVED.toLocaleString()} · S3 >${SCORE_PER_SEC_MAX.toLocaleString()})`}
            warn={scorePerSec > SCORE_PER_SEC_MAX}
          />
          <Field
            label="제한 시간 점수 상한"
            value={`S11 >${timeCapCeiling.toLocaleString()} (최대 ${timeCapSeconds}초)`}
            warn={d.score > timeCapCeiling}
          />
          <Field label="지속 타격속도" value={apmToRate(t?.apm)} warn={(t?.apm ?? 0) > HITS_PER_SEC_SUSTAINED * 60} />
          <Field label="소요 시간" value={formatDuration(d.durationMs)} warn={d.durationMs > MAX_REASONABLE_DURATION_MS} />
          <Field label="최대 콤보" value={d.maxCombo?.toLocaleString() ?? "—"} />
          <Field label="주력 무기" value={weaponLabel(d.weapon)} />
          <Field label="rules" value={d.flag?.rulesVersion ?? "—"} />
        </Grid>
      </Section>

      {/* 발화 신호 */}
      {d.flag && d.flag.signals.length > 0 && (
        <Section title="발화 신호">
          <ul className="space-y-1 text-sm">
            {d.flag.signals.map((s, i) => (
              <li key={i} className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-red-500">{s.id}</span>
                {s.value != null && (
                  <span className="text-zinc-500">
                    값 {s.value}{s.threshold != null ? ` / 임계 ${s.threshold}` : ""}
                  </span>
                )}
                <span className="text-[11px] text-zinc-400">({s.source})</span>
              </li>
            ))}
          </ul>
          {d.flag.reason && <p className="mt-2 text-xs text-zinc-500">사유: {d.flag.reason}</p>}
        </Section>
      )}

      {/* 텔레메트리 */}
      <Section title="텔레메트리">
        {t ? (
          <>
            <Grid>
              <Field label="APM" value={t.apm?.toLocaleString() ?? "—"} warn={(t.apm ?? 0) > HUMAN_APM_CEILING} />
              <Field label="tap 비율" value={t.tapShare != null ? t.tapShare.toFixed(2) : "—"} />
              <Field label="max touch" value={t.maxTouch?.toString() ?? "—"} />
              <Field label="키보드 동작" value={t.keyActions?.toLocaleString() ?? "—"} />
              <Field label="무기 종류" value={t.distinctWeapons?.toString() ?? "—"} />
              <Field label="간격 CV" value={t.intervalCv != null ? t.intervalCv.toFixed(3) : "—"} warn={t.intervalCv != null && t.intervalCv < INTERVAL_CV_MIN} />
              <Field label="기기/주사율" value={`${t.deviceClass ?? "—"} / ${t.refreshHz ?? "—"}Hz`} />
              <Field
                label="텔레↔점수 정합"
                value={t.score == null ? "세션 점수 없음" : scoreMismatch != null ? `${scoreMismatch}% 차이` : "—"}
                warn={scoreMismatch != null && scoreMismatch > 20}
              />
              <Field label="suspicious 플래그" value={t.suspicious ? "TRUE" : "false"} warn={t.suspicious} />
            </Grid>
            <ApmSparkline data={t.bucketApm} />
          </>
        ) : (
          <p className="text-sm text-zinc-500">연결된 텔레메트리 세션이 없습니다 (직접 제출 가능성).</p>
        )}
      </Section>

      {/* 이 유저의 다른 점수 */}
      {d.otherScores.length > 0 && (
        <Section title="이 유저의 다른 점수">
          <ul className="space-y-1 text-sm">
            {d.otherScores.map((o) => (
              <li key={o.id} className="flex items-center gap-3">
                <span className="tabular-nums text-foreground">{o.score.toLocaleString()}점</span>
                <span className="text-xs text-zinc-500">{STATUS_LABEL[o.reviewStatus] ?? o.reviewStatus}</span>
                <span className="text-[11px] text-zinc-400">{fmtKst(o.createdAt)}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {/* 조치 */}
      <Section title="조치">
        <IntegrityActions
          scoreId={d.scoreId}
          ownerId={d.ownerId}
          reviewStatus={d.reviewStatus}
          reviewVersion={d.reviewVersion}
          abuseStatus={d.abuseStatus}
          abuseVersion={d.abuseVersion}
        />
      </Section>
    </main>
  );
}

function apmToRate(apm: number | null | undefined): string {
  if (apm == null) return "—";
  return `${(apm / 60).toFixed(1)}타/초 (인간 지속 ≤~${Math.round(HUMAN_APM_SUSTAINED_OBSERVED / 60)} · S1 >${HITS_PER_SEC_SUSTAINED})`;
}

/** 버킷별 apm 스파크라인 — 봇=천장 고정 직선 / 인간=들쭉날쭉. 인간 상한 참조선 포함. */
function ApmSparkline({ data }: { data: number[] }) {
  if (!data || data.length < 2) {
    return <p className="mt-3 text-xs text-zinc-500">버킷 데이터 부족(스파크라인 생략).</p>;
  }
  const W = 640, H = 120, pad = 4;
  const max = Math.max(...data, HUMAN_APM_CEILING * 1.2, 1);
  const stepX = (W - pad * 2) / (data.length - 1);
  const y = (v: number) => H - pad - (v / max) * (H - pad * 2);
  const pts = data.map((v, i) => `${(pad + i * stepX).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  const ceilingY = y(HUMAN_APM_CEILING).toFixed(1);
  return (
    <div className="mt-3">
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full rounded-md border border-foreground/10 bg-foreground/5">
        <line
          x1={pad} y1={ceilingY} x2={W - pad} y2={ceilingY}
          className="stroke-amber-500" strokeDasharray="4 3" strokeWidth="1" opacity="0.7"
        />
        <text x={pad + 2} y={Number(ceilingY) - 3} className="fill-amber-500" fontSize="10">
          인간 지속 상한 ~{HUMAN_APM_CEILING}
        </text>
        <polyline points={pts} fill="none" className="stroke-red-500" strokeWidth="1.5" />
      </svg>
      <p className="mt-1 text-[11px] text-zinc-500">
        버킷별 APM. 봇/매크로는 천장에 고정된 평평한 직선, 사람은 들쭉날쭉하며 대부분 주황 참조선 아래.
      </p>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-5 rounded-2xl border border-foreground/10 ui-surface p-4">
      <h2 className="mb-2 text-sm font-semibold text-foreground">{title}</h2>
      {children}
    </section>
  );
}
function Grid({ children }: { children: React.ReactNode }) {
  return <div className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3">{children}</div>;
}
function Field({ label, value, warn }: { label: string; value: string; warn?: boolean }) {
  return (
    <div>
      <div className="text-[11px] text-zinc-500">{label}</div>
      <div className={`text-sm ${warn ? "font-bold text-red-500" : "text-foreground"}`}>{value}</div>
    </div>
  );
}
