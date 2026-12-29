"use client";

import Link from "@/components/Link";
import Image from "next/image";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { useBfcacheReset } from "@/lib/use-bfcache-reset";
import { startOAuth, type OAuthProvider } from "@/lib/auth-oauth";
import { ensureAuth } from "@/lib/auth-client";
import { warmFunctions } from "@/lib/http/warm-functions";
import { safeNext } from "@/lib/oauth-metadata";
import { signInReviewer } from "@/lib/supabase/client";
import { Spinner } from "@/components/Spinner";
import { Paperclip, CornerFold } from "@/components/dossier";
import { useMediaAssets } from "@/components/MediaAssetsProvider";
import { ownRecordValue } from "@/lib/own-record";
import { runClientMutation } from "@/lib/client-mutation";
import { PAGE_LOADING_PROPS } from "@/lib/page-loading";
import {
  resolveOAuthFlowBrowserRecoveryPath,
} from "@/lib/oauth-flow-browser-recovery";

function redirectUnfinishedOAuthFlow(): boolean {
  const path =
    resolveOAuthFlowBrowserRecoveryPath(document.cookie);
  if (path === null) return false;
  window.location.replace(path);
  return true;
}

function KakaoIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden>
      <path
        fill="#191600"
        d="M9 1.6c-4.2 0-7.6 2.66-7.6 5.94 0 2.12 1.42 3.98 3.57 5.03-.16.57-.57 2.07-.65 2.39-.1.4.15.4.3.29.12-.08 1.93-1.31 2.72-1.85.54.08 1.1.12 1.66.12 4.2 0 7.6-2.66 7.6-5.94S13.2 1.6 9 1.6z"
      />
    </svg>
  );
}

function GoogleIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden>
      <path
        fill="#4285F4"
        d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.71-1.57 2.68-3.89 2.68-6.62z"
      />
      <path
        fill="#34A853"
        d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.02-3.7H.96v2.34A9 9 0 0 0 9 18z"
      />
      <path
        fill="#FBBC05"
        d="M3.98 10.72a5.4 5.4 0 0 1 0-3.44V4.94H.96a9 9 0 0 0 0 8.12l3.02-2.34z"
      />
      <path
        fill="#EA4335"
        d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.58C13.46.89 11.43 0 9 0A9 9 0 0 0 .96 4.94l3.02 2.34C4.68 5.16 6.66 3.58 9 3.58z"
      />
    </svg>
  );
}

const ERROR_MESSAGES: Record<string, string> = {
  email_required: "이메일 제공에 동의해야 가입할 수 있어요. 다시 시도해주세요.",
  oauth: "로그인에 실패했어요. 다시 시도해주세요.",
  exchange: "로그인 처리 중 문제가 생겼어요. 다시 시도해주세요.",
  oauth_flow: "다른 로그인 흐름이 끝나지 않았어요. 잠시 후 다시 시도해주세요.",
  // 약관 제5조 7항(본인 요청·확인 후 재활성화 가능)·탈퇴 화면 고지와 정합.
  account_deleted:
    "탈퇴 처리된 계정이에요. 재이용은 제한되며, 계정 복구를 원하시면 고객센터로 문의해 주세요. (캐릭터·하이라이트·생성권 등 데이터는 복구되지 않아요.)",
};

export function LoginForm({ supportEmail }: { supportEmail?: string }) {
  const params = useSearchParams();
  const next = safeNext(params.get("next"));
  // PG 심사·테스트 계정 전용 ID/PW 진입 — `?reviewer=1` 일 때만 폼 노출(평상시 로그인 UI 불변).
  // 계정은 어드민(/admin/reviewers)이 발급하며, 일반 가입 경로가 아니다(안내문구로 명시).
  const reviewerMode = params.get("reviewer") === "1";
  const [rvEmail, setRvEmail] = useState("");
  const [rvPw, setRvPw] = useState("");
  const [rvBusy, setRvBusy] = useState(false);
  const [rvErr, setRvErr] = useState<string | null>(null);
  const rawAuto = params.get("auto");
  const auto: OAuthProvider | null =
    rawAuto === "kakao" || rawAuto === "google" ? rawAuto : null; // allowlist
  const errorKey = params.get("error");
  const errorMsg = errorKey
    ? ownRecordValue(ERROR_MESSAGES, errorKey) ?? ERROR_MESSAGES.oauth
    : null;

  const [busy, setBusy] = useState<OAuthProvider | null>(auto);
  const [err, setErr] = useState<string | null>(null);
  const [autoFailed, setAutoFailed] = useState(false);
  const autoStarted = useRef(false);
  const mountedRef = useRef(false);
  const authBusyRef = useRef(Boolean(auto));
  const authOperationEpochRef = useRef(0);
  const authAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (redirectUnfinishedOAuthFlow()) return;
    mountedRef.current = true;
    // 로그인 버튼이 처음 부르는 함수 — 주기 호출이 없어 식어 있으므로 화면을 여는 동안 켜 둔다.
    warmFunctions(["/api/auth/prepare-signup"]);
    return () => {
      mountedRef.current = false;
      authAbortRef.current?.abort(
        new Error("login_form_unmounted"),
      );
      authAbortRef.current = null;
    };
  }, []);

  // 자동 재로그인 (identity_already_exists 후) — useRef 로 StrictMode/재렌더 중복 실행 방지, 1회만.
  useEffect(() => {
    if (!auto || autoStarted.current) return;
    autoStarted.current = true;
    authBusyRef.current = true;
    const operationEpoch = authOperationEpochRef.current + 1;
    authOperationEpochRef.current = operationEpoch;
    authAbortRef.current?.abort(new Error("oauth_replaced"));
    const controller = new AbortController();
    authAbortRef.current = controller;
    startOAuth(auto, {
      next,
      forceSignIn: true,
      signal: controller.signal,
    })
      .catch(() => {
        if (
          mountedRef.current &&
          authOperationEpochRef.current === operationEpoch
        ) {
          authBusyRef.current = false;
          setAutoFailed(true);
          setBusy(null);
        }
      })
      .finally(() => {
        if (authAbortRef.current === controller) {
          authAbortRef.current = null;
        }
      });
  }, [auto, next]);

  // OAuth 페이지에서 뒤로가기 → bfcache 복원 시 React 상태(busy 스피너)가 그대로 살아나
  // 버튼이 로딩 상태로 방치되는 문제 해결(공유 훅 — credits/signup/reconsent 와 동일 패턴).
  useBfcacheReset(() => {
    if (redirectUnfinishedOAuthFlow()) return;
    authAbortRef.current?.abort(new Error("login_bfcache_restored"));
    authAbortRef.current = null;
    authOperationEpochRef.current += 1;
    authBusyRef.current = false;
    setBusy(null); // 멈춘 스피너 해제 → 버튼 재활성
    setRvBusy(false);
    autoStarted.current = false;
    if (auto) setAutoFailed(true); // 자동 재로그인 변형도 스피너 화면 풀고 버튼 노출
  });

  const onReviewerLogin = async () => {
    if (authBusyRef.current || !rvEmail.trim() || !rvPw) return;
    authBusyRef.current = true;
    const operationEpoch = authOperationEpochRef.current + 1;
    authOperationEpochRef.current = operationEpoch;
    setRvBusy(true);
    setRvErr(null);
    authAbortRef.current?.abort(new Error("auth_replaced"));
    const controller = new AbortController();
    authAbortRef.current = controller;
    try {
      // Join SessionBootstrap's anonymous-session single-flight before the
      // member sign-in. Otherwise a slower anonymous response can overwrite
      // the reviewer session that completed first.
      const expectedSession = await ensureAuth(controller.signal);
      const outcome = await runClientMutation({
        attempt: async (requestSignal) => {
          try {
            const session = await signInReviewer(
              requestSignal,
              expectedSession.user.id,
              rvEmail,
              rvPw,
            );
            return {
              kind: "confirmed" as const,
              value: session,
            };
          } catch (error) {
            return { kind: "rejected" as const, error };
          }
        },
        signal: controller.signal,
      });
      if (outcome.kind !== "confirmed") {
        throw outcome.kind === "rejected"
          ? outcome.error
          : new Error("reviewer_login_unconfirmed");
      }
      if (
        !mountedRef.current ||
        authOperationEpochRef.current !== operationEpoch
      ) {
        return;
      }
      // 성공 — 심사 동선 기본값은 충전 페이지(next 지정 시 그 경로).
      window.location.assign(params.get("next") ? next : "/credits");
    } catch {
      if (
        mountedRef.current &&
        authOperationEpochRef.current === operationEpoch
      ) {
        authBusyRef.current = false;
        setRvErr("로그인을 완료하지 못했어요. 잠시 후 다시 시도해주세요.");
        setRvBusy(false);
      }
    } finally {
      if (authAbortRef.current === controller) {
        authAbortRef.current = null;
      }
    }
  };

  const onLogin = async (provider: OAuthProvider) => {
    if (authBusyRef.current) return;
    authBusyRef.current = true;
    const operationEpoch = authOperationEpochRef.current + 1;
    authOperationEpochRef.current = operationEpoch;
    setBusy(provider);
    setErr(null);
    authAbortRef.current?.abort(new Error("oauth_replaced"));
    const controller = new AbortController();
    authAbortRef.current = controller;
    try {
      await startOAuth(provider, {
        next,
        signal: controller.signal,
      });
      // 성공 시 OAuth 페이지로 리다이렉트됨 (이 줄 도달 안 함).
    } catch {
      if (
        mountedRef.current &&
        authOperationEpochRef.current === operationEpoch
      ) {
        authBusyRef.current = false;
        setErr("로그인을 시작하지 못했어요. 잠시 후 다시 시도해주세요.");
        setBusy(null);
      }
    } finally {
      if (authAbortRef.current === controller) {
        authAbortRef.current = null;
      }
    }
  };

  // 자동 재로그인 진행 중 — 버튼 대신 스피너 (거부 화면 없음).
  if (auto && !autoFailed) {
    return (
      <main className="flex flex-1 flex-col items-center justify-center px-6 py-16 text-center">
        <h1 className="sr-only">로그인</h1>
        <div className="flex flex-col items-center gap-4">
          <Spinner className="h-8 w-8" />
          <p className="text-sm text-zinc-500">로그인 중…</p>
        </div>
      </main>
    );
  }

  return (
    <LoginCardFrame>
      {autoFailed && (
        <p
          role="alert"
          className="w-full rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-600 dark:text-amber-400"
        >
          자동 로그인에 실패했어요. 아래 버튼으로 다시 시도해주세요.
        </p>
      )}
      {errorMsg && (
        <div
          role="alert"
          className="w-full rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-500"
        >
          <p>{errorMsg}</p>
          {/* 탈퇴 안내 분기 한정 고객센터 노출 — 푸터가 /login self-hide 라
              복구 문의 창구가 없던 공백(약관 제5조 7항 정합) */}
          {errorKey === "account_deleted" && supportEmail && (
            <p className="mt-2 text-xs text-red-400">
              고객센터:{" "}
              <a className="underline underline-offset-2" href={`mailto:${supportEmail}`}>
                {supportEmail}
              </a>
            </p>
          )}
        </div>
      )}

      {reviewerMode && (
        <form
          className="flex w-full flex-col gap-2 rounded-xl border border-foreground/15 bg-foreground/5 p-4 text-left"
          onSubmit={(e) => {
            e.preventDefault();
            void onReviewerLogin();
          }}
        >
          <p className="text-sm font-semibold">심사용 계정 로그인</p>
          <p className="text-xs text-zinc-500">
            결제 심사(PG)용 테스트 계정 전용이에요. 일반 이용은 아래 카카오/Google 로그인을
            이용해주세요.
          </p>
          <label htmlFor="reviewer-email" className="sr-only">
            심사용 계정 이메일
          </label>
          <input
            id="reviewer-email"
            type="email"
            autoComplete="username"
            value={rvEmail}
            disabled={rvBusy || !!busy}
            onChange={(e) => setRvEmail(e.target.value)}
            placeholder="아이디(이메일)"
            className="rounded-lg border border-foreground/15 bg-white/60 px-3 py-2.5 text-sm dark:bg-black/20"
          />
          <label htmlFor="reviewer-password" className="sr-only">
            심사용 계정 비밀번호
          </label>
          <input
            id="reviewer-password"
            type="password"
            autoComplete="current-password"
            value={rvPw}
            disabled={rvBusy || !!busy}
            onChange={(e) => setRvPw(e.target.value)}
            placeholder="비밀번호"
            className="rounded-lg border border-foreground/15 bg-white/60 px-3 py-2.5 text-sm dark:bg-black/20"
          />
          {rvErr && (
            <p role="alert" className="text-xs text-red-500">
              {rvErr}
            </p>
          )}
          <button
            type="submit"
            disabled={rvBusy || !!busy || !rvEmail.trim() || !rvPw}
            className="mt-1 flex items-center justify-center gap-2 rounded-lg bg-foreground py-2.5 text-sm font-semibold text-paper-2 transition hover:opacity-90 disabled:opacity-50"
          >
            {rvBusy && <Spinner className="h-4 w-4" />}
            심사용 계정으로 로그인
          </button>
        </form>
      )}

      <ProviderButtons busy={busy} disabled={!!busy || rvBusy} onLogin={(provider) => void onLogin(provider)} />

      {err && (
        <p role="alert" className="text-sm text-red-400">
          {err}
        </p>
      )}

      <LoginFootnote />
    </LoginCardFrame>
  );
}

/**
 * 서버 HTML fallback(v1.60) — 폼이 useSearchParams 로 JS 뒤에 그려져 그때까지 빈 화면이던 것. 기본 화면(오류 안내·심사 폼 없음)과
 * 같은 카드를 싣는다. 버튼은 모양만 같고, 하이드레이션 뒤 본 폼으로 바뀐다(하이드레이션 전이라 어차피 클릭이 먹지 않는다).
 */
export function LoginFormFallback() {
  return (
    <LoginCardFrame loading>
      <ProviderButtons busy={null} disabled={false} />
      <LoginFootnote />
    </LoginCardFrame>
  );
}

/** 로그인 카드 틀(제목, 로고, 안내 문구) — 본 폼과 fallback 이 같이 쓴다. */
function LoginCardFrame({ loading = false, children }: { loading?: boolean; children: React.ReactNode }) {
  const { logoUrl } = useMediaAssets();
  return (
    <main
      {...(loading ? PAGE_LOADING_PROPS : {})}
      className="flex flex-1 flex-col items-center justify-center px-6 py-16 text-center"
    >
      <h1 className="sr-only">로그인</h1>
      <div className="relative flex w-full max-w-sm flex-col items-center gap-6 rounded-2xl border border-foreground/10 ui-surface px-7 pb-7 pt-10 shadow-sm">
        <Paperclip className="left-7" />
        <CornerFold />
        <Link href="/" aria-label="부장님 패기 홈">
          {/* 로고 자리 4:3 고정(v1.60, 128×96) — 로고 자산이 4:3(640×480)이다. 종전 640×640 이라 정사각 자리가 잡혔다가 로고가 오면서
              32px 줄어 아래가 당겨졌다. 다른 비율 로고는 object-contain 으로 자리 안에 맞춘다. */}
          <Image
            src={logoUrl ?? "/logo.png"}
            alt="부장님 패기"
            width={640}
            height={480}
            unoptimized
            priority
            className="h-24 w-32 max-w-full object-contain"
          />
        </Link>
        <p className="text-base leading-relaxed text-zinc-600 dark:text-zinc-400">
          로그인하고 나만의 캐릭터를
          <br />
          만들어보세요.
        </p>
        {children}
      </div>
    </main>
  );
}

function ProviderButtons({
  busy,
  disabled,
  onLogin,
}: {
  busy: OAuthProvider | null;
  disabled: boolean;
  onLogin?: (provider: OAuthProvider) => void;
}) {
  return (
    <div className="mt-2 flex w-full flex-col gap-3">
      <button
        type="button"
        onClick={onLogin && (() => onLogin("kakao"))}
        disabled={disabled}
        className="flex items-center justify-center gap-2 rounded-xl bg-[#FEE500] py-4 text-base font-semibold text-[#191600] transition hover:opacity-90 disabled:opacity-50"
      >
        {busy === "kakao" ? <Spinner className="h-5 w-5" /> : <KakaoIcon />}
        카카오로 시작하기
      </button>
      <button
        type="button"
        onClick={onLogin && (() => onLogin("google"))}
        disabled={disabled}
        className="flex items-center justify-center gap-2 rounded-xl border border-foreground/20 bg-white py-4 text-base font-semibold text-zinc-800 transition hover:bg-zinc-50 disabled:opacity-50"
      >
        {busy === "google" ? <Spinner className="h-5 w-5" /> : <GoogleIcon />}
        Google로 시작하기
      </button>
    </div>
  );
}

function LoginFootnote() {
  return (
    <>
      <p className="mt-2 text-xs leading-relaxed text-zinc-500">
        새 계정으로 가입하면 현재 비회원 기록(점수 등)이 이전됩니다. 기존 계정으로
        로그인하면 비회원 기록은 이전되지 않습니다.
      </p>
      <Link
        href="/"
        className="text-sm text-zinc-500 underline-offset-4 transition hover:text-foreground hover:underline"
      >
        ← 홈으로
      </Link>
    </>
  );
}
