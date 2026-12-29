"use client";

import { useState } from "react";
import Link from "@/components/Link";
import { FadeImg } from "@/components/FadeImg";
import { shortId, fmtKst } from "@/lib/admin-format";
import type { AdminGeneration, AdminGenStatus } from "@/lib/admin-generations";
import { useRoleConfig } from "@/components/RoleContentProvider";
import { roleFrom } from "@/lib/config/domains/roles";
import { asRole } from "@/lib/roles";
import { asGender, GENDER_SYMBOL } from "@/lib/gender";

const STATUS_META: Record<AdminGenStatus, { label: string; cls: string; icon: string }> = {
  requested: { label: "생성요청", cls: "bg-sky-500/15 text-sky-600", icon: "⏳" },
  rejected: { label: "거부", cls: "bg-orange-500/15 text-orange-600", icon: "🚫" },
  failed: { label: "기타 실패", cls: "bg-red-500/15 text-red-500", icon: "⚠️" },
  unpicked: { label: "선택 전", cls: "bg-amber-500/15 text-amber-600", icon: "🖼️" },
  expired: { label: "미선택 만료", cls: "bg-zinc-500/15 text-zinc-500", icon: "⌛" },
  picked: { label: "선택완료", cls: "bg-emerald-500/15 text-emerald-600", icon: "✅" },
};

const CREDIT_META: Record<AdminGeneration["creditNote"], { label: string; cls: string }> = {
  consumed: { label: "−1 차감", cls: "text-zinc-500" },
  refunded: { label: "차감→환불", cls: "text-emerald-600" },
  none: { label: "미차감", cls: "text-zinc-400" },
};

const FAIL_KO: Record<string, string> = {
  no_face: "얼굴 미검출(no_face)",
  multiple_people: "여러 명 감지(multiple_people)",
  face_obstructed: "얼굴 가림(face_obstructed)",
  no_credits: "크레딧 부족",
  submit_error: "제출 오류",
  submit_failed: "제출 실패",
  persist_failed: "기록 실패",
  provenance_presave_fail: "기록 실패(선저장)",
  fal_error: "생성 오류(fal)",
  no_requests: "요청 없음",
  timeout: "시간초과(30분)",
  expired: "후보 만료",
};


export function GenerationsTable({ rows }: { rows: AdminGeneration[] }) {
  return (
    <ul className="space-y-2">
      {rows.map((r) => (
        <GenRowItem key={r.id} row={r} />
      ))}
    </ul>
  );
}

function GenRowItem({ row }: { row: AdminGeneration }) {
  const roleCfg = useRoleConfig(); // 롤 호칭 = 발행 config
  const [open, setOpen] = useState(false);
  const st = STATUS_META[row.adminStatus];
  const credit = CREDIT_META[row.creditNote];
  const thumb = row.candidateThumbs[0] ?? null;

  return (
    <li className="rounded-2xl border border-foreground/10 ui-surface p-3">
      <div className="flex gap-3">
        {/* 대표 썸네일 — 선택 전/선택완료만 이미지, 만료 포함 그 외는 상태 아이콘 */}
        <div className="flex aspect-[3/4] w-16 shrink-0 items-center justify-center overflow-hidden rounded-md border border-foreground/10 bg-foreground/10 text-xl">
          {thumb ? (
            <FadeImg src={thumb} placeholder="shimmer" fit="contain" className="h-full w-full" />
          ) : (
            <span aria-hidden>{st.icon}</span>
          )}
        </div>

        <div className="min-w-0 flex-1 text-sm">
          {/* 소형 화면에서 ml-auto 액션이 칩 위로 겹치던 레이아웃 —
              1행=상태·차감·시각(nowrap), 액션은 별도 행 우측 정렬로 분리 */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-semibold ${st.cls}`}>
              {st.label}
            </span>
            <span className={`shrink-0 text-[11px] ${credit.cls}`}>{credit.label}</span>
            <span className="whitespace-nowrap text-[11px] text-zinc-400">· {fmtKst(row.createdAt)}</span>
          </div>
          <div className="mt-1 flex items-center justify-end gap-1">
            <Link
              href={`/admin/generations/${row.id}`}
              className="shrink-0 rounded-full border border-foreground/15 px-2 py-0.5 text-[11px] text-sky-600 transition hover:bg-foreground/10"
              title="생성 파라미터·프롬프트 상세"
            >
              상세 페이지 →
            </Link>
            <button
              type="button"
              onClick={() => setOpen((v) => !v)}
              className="shrink-0 rounded-full border border-foreground/15 px-2 py-0.5 text-[11px] text-zinc-500 transition hover:bg-foreground/10"
            >
              요약 <span className="text-[10px]">{open ? "▴" : "▾"}</span>
            </button>
          </div>

          {/* 클릭 필터: 회원 / 캐릭터 + 회원 상세 이동 */}
          <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px]">
            <Link
              href={`/admin/generations?ownerId=${row.ownerId}`}
              className="rounded-full border border-foreground/15 px-2 py-0.5 text-zinc-500 transition hover:bg-foreground/10"
              title="이 회원의 생성만 필터"
            >
              회원 {row.ownerName ?? shortId(row.ownerId)}
            </Link>
            <Link
              href={`/admin/users/${row.ownerId}`}
              className="text-sky-600 underline-offset-2 hover:underline"
              title="회원 상세로 이동"
            >
              회원 →
            </Link>
            {row.pickedDollId ? (
              <Link
                href={`/admin/dolls/${row.pickedDollId}`}
                className="rounded-full border border-foreground/15 px-2 py-0.5 font-mono text-zinc-500 transition hover:bg-foreground/10"
                title="캐릭터 상세"
              >
                캐릭터 {shortId(row.pickedDollId)}
              </Link>
            ) : (
              <span className="font-mono text-zinc-400">gen {shortId(row.id)}</span>
            )}
            {/* 캐릭터 행이 있으면 현재 롤·성별(+상태), 없으면 생성 시 선택 롤·판정 성별 (v1.29 목록 규약) */}
            <span className="text-zinc-400">
              롤 {roleFrom(asRole(row.doll?.role ?? row.role), roleCfg).label}{" "}
              {GENDER_SYMBOL[asGender(row.doll?.gender ?? row.gender)]}
            </span>
            {row.doll && row.doll.state !== "public" && (
              <span
                className={`shrink-0 whitespace-nowrap rounded-full px-1.5 py-0.5 text-[9px] font-bold ${
                  row.doll.state === "purged" ? "bg-red-500/90 text-white" : "bg-yellow-500/90 text-black"
                }`}
              >
                {row.doll.state === "purged" ? "영구삭제" : "숨김"}
              </span>
            )}
          </div>

          {open && <GenDetail row={row} />}
        </div>
      </div>
    </li>
  );
}

function GenDetail({ row }: { row: AdminGeneration }) {
  return (
    <div className="mt-2 space-y-2 rounded-lg border border-foreground/10 bg-background/40 p-2 text-[11px]">
      {/* 후보 — 선택 전: 최대 3장 / 선택완료: 고른 1장 / 미선택 만료: 서명·노출 안 함 */}
      {row.candidateThumbs.length > 0 ? (
        <div>
          <p className="mb-1 text-zinc-500">
            {row.adminStatus === "picked"
              ? `고른 캐릭터${row.pickedIndex !== null ? ` (후보 #${row.pickedIndex + 1})` : ""} · 나머지 후보는 선택 시 삭제됨`
              : `후보 ${row.candidateThumbs.length}장`}
          </p>
          <div className="flex gap-1.5">
            {row.candidateThumbs.map((u, i) => (
              <div
                key={i}
                className={`relative aspect-[3/4] w-20 overflow-hidden rounded-md border bg-foreground/10 ${
                  row.adminStatus === "picked" || row.pickedIndex === i
                    ? "border-emerald-500/60"
                    : "border-foreground/10"
                }`}
              >
                <FadeImg src={u} placeholder="shimmer" fit="contain" className="h-full w-full" />
                {row.pickedIndex === i && row.adminStatus === "picked" && (
                  <span className="absolute inset-x-0 bottom-0 bg-emerald-500/80 py-0.5 text-center text-[9px] font-bold text-white">
                    선택
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      ) : (
        <p className="text-zinc-500">
          {row.adminStatus === "requested"
            ? "생성 진행 중 — 아직 후보 없음."
            : row.adminStatus === "expired"
              ? row.candidateCount > 0
                ? `미선택 만료 — 후보 썸네일 미노출 (스토리지 정리 재시도 ${row.candidateCount}건).`
                : "미선택 만료 — 후보 스토리지 정리 완료(썸네일 없음)."
            : row.adminStatus === "rejected"
              ? "입력 사진 부적합으로 제출·차감 전 반려 — 생성 미진행."
              : `후보 이미지 없음${row.candidateCount > 0 ? ` (후보 ${row.candidateCount}건 기록·만료/삭제)` : ""}.`}
        </p>
      )}

      {/* 거부/실패 사유 */}
      {row.adminStatus === "rejected" ? (
        <p className="text-orange-600">
          거부 사유: {row.failReason ? (FAIL_KO[row.failReason] ?? row.failReason) : "미기록"}
        </p>
      ) : (
        row.adminStatus === "failed" && (
          <p className="text-red-500">
            실패 사유: {row.failReason ? (FAIL_KO[row.failReason] ?? row.failReason) : "미기록(0046 적용 전)"}
          </p>
        )
      )}

      {/* 메타 */}
      <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-zinc-400">
        <span>gen id: <span className="break-all font-mono">{row.id}</span></span>
        <span>회원 id: <span className="break-all font-mono">{row.ownerId}</span></span>
        {row.pickedDollId && (
          <span>캐릭터 id: <span className="break-all font-mono">{row.pickedDollId}</span></span>
        )}
        <span>생성: {fmtKst(row.createdAt)}</span>
        {row.updatedAt && <span>갱신: {fmtKst(row.updatedAt)}</span>}
      </div>
    </div>
  );
}
