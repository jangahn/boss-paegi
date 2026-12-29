import Link from "@/components/Link";
import { FadeImg } from "@/components/FadeImg";
import type { GenerationRow, DollRow } from "@/lib/admin-types";
import { fmtKst, shortId } from "@/lib/admin-format";
import { asRole } from "@/lib/roles";
import { asGender, GENDER_SYMBOL } from "@/lib/gender";
import { roleFrom, type RoleConfig } from "@/lib/config/domains/roles";

const GEN_STATUS: Record<string, string> = {
  queued: "진행중",
  done: "완료(미선택)",
  picked: "채택됨",
  failed: "실패",
};
const GEN_COLOR: Record<string, string> = {
  queued: "text-amber-600",
  done: "text-sky-600",
  picked: "text-emerald-600",
  failed: "text-red-500",
};
// 역할 호칭은 DB 발행 config(roleFrom). cfg 는 서버 부모(getRoleConfig)에서 prop 으로. ROLE_META 는 roleFrom 내부 fallback.

/** AI 생성 내역(상태 포함) — candidate_urls 배열은 미반환, 후보 수만. */
export function GenerationsTable({ rows, cfg }: { rows: GenerationRow[]; cfg: RoleConfig }) {
  if (!rows.length) return <p className="text-sm text-zinc-400">생성 내역이 없어요.</p>;
  return (
    <div className="overflow-x-auto rounded-xl border border-foreground/10">
      <table className="whitespace-nowrap w-full text-left text-xs">
        <thead className="ui-surface text-zinc-500">
          <tr>
            <th className="px-2 py-1.5">시각(KST)</th>
            <th className="px-2 py-1.5">상태</th>
            <th className="px-2 py-1.5">롤 · 성별</th>
            <th className="px-2 py-1.5 text-right">후보</th>
            <th className="px-2 py-1.5">채택 캐릭터</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((g) => (
            <tr key={g.id} className="border-t border-foreground/5">
              <td className="whitespace-nowrap px-2 py-1.5 tabular-nums">
                <Link
                  href={`/admin/generations/${g.id}`}
                  className="text-sky-600 underline-offset-2 hover:underline"
                  title="생성 파라미터·프롬프트 상세"
                >
                  {fmtKst(g.created_at)}
                </Link>
              </td>
              <td className={`px-2 py-1.5 font-semibold ${GEN_COLOR[g.status] ?? ""}`}>
                {GEN_STATUS[g.status] ?? g.status}
              </td>
              {/* 캐릭터 행이 있으면 현재 롤·성별(+상태 칩), 없으면 생성 시 선택 롤 (v1.29 목록 규약) */}
              <td className="px-2 py-1.5">
                {roleFrom(asRole(g.doll?.role ?? g.role), cfg).label}
                {g.doll ? ` ${GENDER_SYMBOL[asGender(g.doll.gender)]}` : ""}
                {g.doll && g.doll.state !== "public" && (
                  <span
                    className={`ml-1 rounded-full px-1.5 py-0.5 text-[9px] font-bold ${
                      g.doll.state === "purged" ? "bg-red-500/90 text-white" : "bg-yellow-500/90 text-black"
                    }`}
                  >
                    {g.doll.state === "purged" ? "영구삭제" : "숨김"}
                  </span>
                )}
              </td>
              <td className="px-2 py-1.5 text-right tabular-nums">{g.candidate_count}</td>
              <td className="px-2 py-1.5 font-mono text-zinc-400">
                {g.picked_doll_id && g.doll ? (
                  <Link
                    href={`/admin/dolls/${g.picked_doll_id}`}
                    className="text-sky-600 underline-offset-2 hover:underline"
                    title="캐릭터 상세"
                  >
                    {shortId(g.picked_doll_id)}
                  </Link>
                ) : g.picked_doll_id ? (
                  shortId(g.picked_doll_id)
                ) : (
                  "—"
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * 보유 캐릭터(dolls) — 썸네일 그리드. 카드 클릭 → 어드민 캐릭터 상세(현재 상태·롤·성별 제어, v1.29).
 * 숨김=이미지 보임+노랑 "숨김" 칩, 영구삭제=placeholder+빨강 "영구삭제" 칩. (탈퇴=하드삭제는 목록서 사라짐.)
 */
export function DollsList({ rows, cfg }: { rows: DollRow[]; cfg: RoleConfig }) {
  if (!rows.length) return <p className="text-sm text-zinc-400">캐릭터가 없어요.</p>;
  return (
    <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4">
      {rows.map((d) => {
        const purged = !!d.artifacts_purged_at;
        const hidden = !!d.deleted_at && !purged;
        // 카드 클릭 → 어드민 캐릭터 상세(현재 상태·속성 제어·생성 기록 링크). 기록 없는 캐릭터도 상세는 있다.
        const href = `/admin/dolls/${d.id}`;
        const cardCls =
          "relative block rounded-xl border border-foreground/10 p-2 text-center text-[11px] transition";
        const inner = (
          <>
            {purged ? (
              <span className="absolute left-1.5 top-1.5 z-10 rounded-full bg-red-500/90 px-1.5 py-0.5 text-[9px] font-bold text-white">
                영구삭제
              </span>
            ) : hidden ? (
              <span className="absolute left-1.5 top-1.5 z-10 rounded-full bg-yellow-500/90 px-1.5 py-0.5 text-[9px] font-bold text-black">
                숨김
              </span>
            ) : null}
            {purged ? (
              <div className="mx-auto mb-1 flex h-20 w-20 items-center justify-center rounded-lg bg-foreground/10 text-2xl opacity-60">
                🗑️
              </div>
            ) : (
              <FadeImg
                src={d.image_url}
                placeholder="shimmer"
                fit="cover"
                className={`mx-auto mb-1 h-20 w-20 rounded-lg bg-foreground/10 ${
                  hidden ? "opacity-70" : ""
                }`}
              />
            )}
            <div className="font-medium">
              {roleFrom(asRole(d.role), cfg).label}{" "}
              <span className="text-zinc-400" title={`성별 ${d.gender} (보이스)`}>{GENDER_SYMBOL[asGender(d.gender)]}</span>
            </div>
            <div className="text-zinc-400">{fmtKst(d.created_at)}</div>
          </>
        );
        return (
          <li key={d.id}>
            <Link href={href} className={`${cardCls} hover:bg-foreground/5`} title="캐릭터 상세 (현재 상태·롤·성별 제어)">
              {inner}
              {!d.sourceGenerationId && (
                <div className="mt-0.5 text-[9px] text-zinc-500">생성 기록 없음</div>
              )}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
