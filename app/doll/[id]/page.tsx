import Link from "@/components/Link";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { createAdminClient } from "@/lib/supabase/admin";
import { FadeImg } from "@/components/FadeImg";
import { signedDollUrl } from "@/lib/storage";
import { PUBLIC_ENV } from "@/lib/env";
import { dollDepartment, dollRank, dollTrait, reportNo } from "@/lib/report";
import { asRole } from "@/lib/roles";
import { getRoleConfig, getMarketingCopy } from "@/lib/config/getters";
import { roleFrom } from "@/lib/config/domains/roles";
import { resolveCopy } from "@/lib/config/template";
import { ReportButton } from "@/components/ReportButton";
import { log, errInfo } from "@/lib/log";
import { SupabaseOperationError } from "@/lib/supabase-operation";
import { BASE_DOLLS, DEFAULT_BASE_DOLL } from "@/lib/base-dolls";

// 삭제된 캐릭터 자리 = 기본 부장님 카드 썸네일(v1.61, 원본 게임 스프라이트 대신).
const DEFAULT_BOSS = BASE_DOLLS[DEFAULT_BASE_DOLL].thumb;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// private Storage signed URL을 HTML에 넣으므로 ISR stale 결과를 사용할 수 없다.
// 장기간 무방문 뒤 첫 요청도 요청 시점에 새 URL을 발급한다.
export const dynamic = "force-dynamic";

type DollRow = {
  id: string;
  image_url: string;
  created_at: string;
  role: string | null;
  deleted_at: string | null;
  profiles: { display_name: string } | null;
};

async function fetchDoll(id: string): Promise<DollRow | null> {
  if (!UUID_RE.test(id)) return null;
  const admin = createAdminClient();
  const { data, error } = await admin
    .from("dolls")
    .select("id, image_url, created_at, role, deleted_at, profiles(display_name)")
    .eq("id", id)
    .single();
  if (error) {
    if (error.code === "PGRST116") return null;
    log.warn("doll.detail_query_fail", { dollId: id, ...errInfo(error) });
    throw new SupabaseOperationError("doll.detail_query", error);
  }
  if (!data) return null;
  // image_url=경로(raw) 유지. 서명/삭제 분기는 렌더에서(deleted→기본보스, 아니면 signedDollUrl).
  // invisible takedown(0034): 삭제 캐릭터도 404 안 하고 캐릭터 영역만 기본 부장님으로 대체.
  return data as unknown as DollRow;
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const { id } = await params;
  const doll = await fetchDoll(id);
  if (!doll) return { title: "캐릭터를 찾을 수 없음" };
  const name = doll.profiles?.display_name ?? "익명";
  const role = asRole(doll.role);
  const cfg = await getRoleConfig();
  const rc = roleFrom(role, cfg);
  const mk = await getMarketingCopy();
  const title = resolveCopy(mk.share.dollOgTitle, rc.label, { 제작자: name });
  const description = resolveCopy(mk.share.dollOgDesc, rc.label, {
    특이사항: dollTrait(doll.id, role, cfg),
  });
  const ogUrl = `${PUBLIC_ENV.SITE_URL}/doll/${id}/opengraph-image`;
  return {
    title,
    description,
    openGraph: {
      title,
      description,
      images: [{ url: ogUrl, width: 1200, height: 630 }],
      locale: "ko_KR",
      type: "website",
    },
    twitter: {
      card: "summary_large_image",
      title,
      description,
      images: [ogUrl],
    },
  };
}

export default async function DollPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const doll = await fetchDoll(id);
  if (!doll) notFound();

  const name = doll.profiles?.display_name ?? "익명";
  const role = asRole(doll.role);
  const cfg = await getRoleConfig();
  const rc = roleFrom(role, cfg);
  const mk = await getMarketingCopy();
  const rlabel = rc.label;
  const trait = dollTrait(doll.id, role, cfg);
  const joined = new Date(doll.created_at);
  // 삭제(takedown)면 기본 부장님(public sprite, 서명 X), 아니면 private 버킷 서명.
  const imgSrc = doll.deleted_at
    ? DEFAULT_BOSS
    : await signedDollUrl(doll.image_url, 600, { thumb: true });

  return (
    <main className="flex flex-1 flex-col items-center justify-center px-4 py-10">
      <div className="w-full max-w-sm">
        {/* ── 인사기록카드 (종이) ─────────────────────────── */}
        <div className="rounded-lg ui-surface p-5 text-zinc-900 shadow-2xl">
          <div className="border-b-2 border-zinc-800 pb-3 text-center">
            <p className="text-[10px] tracking-[0.3em] text-zinc-500">
              {reportNo(doll.id, doll.created_at)}
            </p>
            <h1 className="mt-1 text-xl font-extrabold tracking-tight">
              인사기록카드
            </h1>
          </div>

          <div className="mt-4 flex gap-4">
            {/* 증명사진란 */}
            <div className="shrink-0">
              <FadeImg
                src={imgSrc}
                alt={`${rlabel} 증명사진`}
                className="aspect-[3/4] w-28 rounded-md border-2 border-zinc-400 bg-zinc-100"
                fit="contain"
                placeholder="shimmer"
                errorText="캐릭터 이미지를 불러오지 못했어요."
              />
              <p className="mt-1 text-center text-[10px] text-zinc-400">
                (증명사진)
              </p>
            </div>

            <dl className="flex-1 space-y-2 text-sm">
              <CardRow label="성명">{rlabel}</CardRow>
              <CardRow label="직급">{dollRank(doll.id, role, cfg)}</CardRow>
              <CardRow label="소속">{dollDepartment(doll.id, role, cfg)}</CardRow>
              <CardRow label="제작자">{name}</CardRow>
              <CardRow label="등록일">
                {/* KST 고정 — 서버(UTC) 로컬 파싱 시 자정 근처 하루 밀림 방지. */}
                {joined.toLocaleDateString("en-CA", { timeZone: "Asia/Seoul" }).replace(/-/g, ".")}
              </CardRow>
            </dl>
          </div>

          <div className="mt-4 rounded-md border border-dashed border-zinc-400 bg-zinc-50 p-3">
            <p className="text-[10px] font-semibold text-zinc-500">특이사항</p>
            <p className="mt-0.5 text-sm font-medium">&ldquo;{trait}&rdquo;</p>
          </div>

          <div className="mt-3 flex justify-end">
            <span className="inline-block -rotate-12 rounded-full border-2 border-red-500 px-2 py-1.5 text-[10px] font-bold text-red-500">
              관리대상
            </span>
          </div>
        </div>

        {/* ── 후킹 CTA ───────────────────────────────────── */}
        <div className="mt-6 text-center">
          <p className="text-sm text-zinc-400">{resolveCopy(mk.share.dollHook, rlabel)}</p>
          <div className="mt-3 flex flex-col gap-2.5">
            <Link
              href="/generate"
              className="rounded-full bg-foreground px-6 py-4 text-base font-semibold text-paper-2 transition hover:opacity-90"
            >
              {resolveCopy(mk.share.dollCtaMake, rlabel)}
            </Link>
            <Link
              href="/play"
              className="rounded-full border border-foreground/15 ui-surface px-6 py-3.5 text-sm font-medium transition hover:bg-foreground/5"
            >
              {mk.share.dollCtaDefault}
            </Link>
          </div>
        </div>

        <div className="mt-5 text-center">
          <ReportButton dollId={doll.id} />
        </div>
      </div>
    </main>
  );
}

function CardRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-baseline gap-3 border-b border-zinc-200 pb-1.5">
      <dt className="w-12 shrink-0 text-xs font-semibold text-zinc-500">
        {label}
      </dt>
      <dd className="flex-1">{children}</dd>
    </div>
  );
}
