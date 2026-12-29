import { redirect } from "next/navigation";
import Link from "@/components/Link";
import { requireAdmin } from "@/lib/auth-server";
import { getSessionDetail } from "@/lib/admin-analytics";
import { SessionTimeline } from "@/components/admin/analytics/SessionTimeline";
import { DEVICE_KO } from "@/components/admin/DevicePerfPanel";
import { endReasonLabel } from "@/lib/admin-format";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function SessionDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const gate = await requireAdmin();
  if (!gate.ok) redirect("/");
  const { id } = await params;
  const s = await getSessionDetail(id);

  return (
    <main className="flex flex-1 flex-col px-5 py-8">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-5">
        <div className="flex items-center gap-2">
          <Link href="/admin/analytics/sessions" className="text-sm text-sky-600 underline">← 세션</Link>
          <h1 className="text-xl font-bold">세션 {id.slice(0, 8)}</h1>
        </div>

        {!s ? (
          <p className="rounded-lg border border-foreground/10 ui-surface p-3 text-sm text-zinc-500">
            세션을 찾을 수 없어요 — 30일 경과로 prune 됐거나 존재하지 않는 세션입니다.
          </p>
        ) : (
          <>
            <div className="grid grid-cols-3 gap-2 text-xs sm:grid-cols-4">
              <Field
                label="유형"
                value={s.is_anon ? "익명" : s.owner_name ? `회원 (${s.owner_name})` : "회원"}
                href={!s.is_anon && s.owner_id ? `/admin/users/${s.owner_id}` : undefined}
                wide // 「회원 (닉네임)」 — 3칸 격자 한 칸(375px 약 100px)이면 닉네임이 세 줄로 꺾인다(v1.58)
              />
              <Field label="종료" value={endReasonLabel(s.end_reason)} />
              <Field label="기기" value={DEVICE_KO[s.device_class] ?? s.device_class} />
              <Field
                label="시간(초)"
                value={
                  s.duration_ms === null
                    ? "—"
                    : String(Math.round(s.duration_ms / 1000))
                }
              />
              <Field label="점수" value={metric(s.score)} />
              <Field label="타격" value={metric(s.hit_count)} />
              <Field label="최대콤보" value={metric(s.max_combo)} />
              <Field label="궁극기" value={metric(s.ult_fire_count)} />
              <Field label="무기종수" value={metric(s.distinct_weapons)} />
              <Field label="맵순회" value={metric(s.distinct_maps)} />
              <Field label="APM" value={metric(s.apm)} />
              <Field
                label="tap비중"
                value={
                  s.tap_share === null
                    ? "—"
                    : `${Math.round(s.tap_share * 100)}%`
                }
              />
              <Field label="첫타(ms)" value={s.first_hit_ms == null ? "—" : String(s.first_hit_ms)} />
              <Field label="첫전환(ms)" value={s.first_switch_ms == null ? "—" : String(s.first_switch_ms)} />
              <Field label="동시터치" value={metric(s.max_touch)} />
              <Field label="키보드 동작" value={metric(s.key_actions)} />
              <Field label="플래그" value={`${s.suspicious ? "의심 " : ""}${s.has_gap ? "gap" : ""}`.trim() || "—"} />
            </div>

            <div>
              <h2 className="mb-1 text-xs font-bold text-zinc-500">무기 요약</h2>
              <pre className="overflow-x-auto rounded-lg bg-foreground/5 p-2 text-[11px]">{JSON.stringify(s.weapon_summary, null, 0)}</pre>
            </div>
            <div>
              <h2 className="mb-1 text-xs font-bold text-zinc-500">맵 요약</h2>
              <pre className="overflow-x-auto rounded-lg bg-foreground/5 p-2 text-[11px]">{JSON.stringify(s.map_summary, null, 0)}</pre>
            </div>

            <div>
              <h2 className="mb-1 text-xs font-bold text-zinc-500">타임라인</h2>
              <SessionTimeline timeline={s.timeline} />
            </div>
          </>
        )}
      </div>
    </main>
  );
}

function metric(value: number | null): string {
  return value === null ? "—" : value.toLocaleString();
}

function Field({ label, value, href, wide }: { label: string; value: string; href?: string; wide?: boolean }) {
  return (
    <div className={`rounded-lg border border-foreground/10 ui-surface p-2 ${wide ? "col-span-2" : ""}`}>
      <p className="text-[10px] text-zinc-500">{label}</p>
      {href ? (
        <p className="font-medium">
          <Link href={href} className="text-sky-600 underline-offset-2 hover:underline" title="회원 상세로 이동">
            {value}
          </Link>
        </p>
      ) : (
        <p className="tabular-nums font-medium">{value}</p>
      )}
    </div>
  );
}
