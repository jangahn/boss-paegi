import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import test from "node:test";

register("../telemetry/node-loader.mjs", import.meta.url);

const { createChunks, stringToBase64URL } = await import("@supabase/ssr");
const { MEMBER_ONLY_PAGES, isWebhookPath } = await import("../../lib/routes.ts");
const { OAUTH_FLOW_COOKIE_PREFIX, OAUTH_FLOW_PROOF_COOKIE_PREFIX } = await import("../../lib/cookies.ts");
const { AUTH_RECONCILE_PROBE_HEADER } = await import("../../lib/auth-reconcile.ts");
const { unstable_doesMiddlewareMatch: doesProxyMatch } = createRequire(import.meta.url)(
  "next/experimental/testing/server",
);

/**
 * proxy 실행 조건(v1.68) — 비회원 화면, 봇, 가동 감시는 함수를 켜지 않고, 회원과 확인이 필요한 요청은 빠짐없이 켠다.
 * 조건은 Next 가 빌드 때 읽는 상수라 소스의 리터럴을 그대로 평가해 Next 의 판정기로 돌린다.
 */
const proxySource = readFileSync(new URL("../../proxy.ts", import.meta.url), "utf8");
const configLiteral = /export const config = (\{[\s\S]*\});\s*$/.exec(proxySource)?.[1];
assert.ok(configLiteral, "proxy.ts 끝에서 config 리터럴을 찾지 못했다");
const config = new Function(`return ${configLiteral}`)();

const PROD = "sb-jxnzolkmeqjvrnzikcmb-auth-token";
const LOCAL = "sb-127-auth-token";

/** 실제 SDK 와 같은 방법으로 세션 쿠키를 만든다. */
function sessionCookie(name: string, isAnonymous: boolean, pad = 0): string {
  const session = {
    access_token: `header.${"x".repeat(700 + pad)}.signature`,
    token_type: "bearer",
    expires_in: 3600,
    expires_at: 1_800_000_000,
    refresh_token: "r".repeat(12),
    user: {
      id: "11111111-1111-4111-8111-111111111111",
      email: isAnonymous ? "" : "member@example.test",
      identities: isAnonymous ? [] : [{ identity_data: { name: "이름".repeat(400) } }],
      is_anonymous: isAnonymous,
    },
  };
  return createChunks(name, `base64-${stringToBase64URL(JSON.stringify(session))}`)
    .map((chunk: { name: string; value: string }) => `${chunk.name}=${chunk.value}`)
    .join("; ");
}

function runs(url: string, headers: Record<string, string> = {}): boolean {
  return doesProxyMatch({ config, url, headers, cookies: null });
}

const PUBLIC_URLS = ["/", "/play?doll=boss-m", "/leaderboard", "/gallery", "/badges", "/faq", "/login?next=%2Fgenerate", "/news", "/terms", "/history/abc", "/share/abc"];
const SAME_ORIGIN = { "sec-fetch-site": "same-origin" };

test("쿠키 없는 방문자, 봇, 가동 감시의 화면 요청은 proxy 를 켜지 않는다", () => {
  for (const url of PUBLIC_URLS) assert.equal(runs(url), false, url);
});

test("비회원 세션 쿠키 1개뿐이면 화면도 같은 사이트의 API 도 켜지 않는다 — base64 정렬 3가지, 다른 쿠키가 섞여도 같다", () => {
  for (const name of [PROD, LOCAL]) {
    for (const pad of [0, 1, 2]) {
      const anon = sessionCookie(name, true, pad);
      assert.ok(!anon.includes(`${name}.0=`), "비회원 세션은 나뉘지 않는 크기여야 한다");
      for (const cookie of [anon, `a=1; ${anon}`, `${anon}; signup_x=2`, `a=1;b=2; ${anon}; ${name}-code-verifier=base64-abc; c=3`]) {
        for (const url of PUBLIC_URLS) assert.equal(runs(url, { cookie }), false, `${url} ${name} pad${pad}`);
        assert.equal(runs("/api/score", { cookie, ...SAME_ORIGIN }), false);
      }
    }
  }
});

test("회원 세션은 나뉜 쿠키든 한 개든 모든 화면과 API 에서 켜진다", () => {
  for (const name of [PROD, LOCAL]) {
    const chunked = sessionCookie(name, false);
    assert.ok(chunked.includes(`${name}.0=`), "회원 세션은 나뉘는 크기로 시험한다");
    const single = `${name}=base64-${stringToBase64URL(JSON.stringify({ user: { is_anonymous: false } }))}`;
    for (const cookie of [chunked, single, `a=1; ${chunked}; b=2`]) {
      for (const url of [...PUBLIC_URLS, "/consent"]) assert.equal(runs(url, { cookie }), true, url);
      assert.equal(runs("/api/track", { cookie, ...SAME_ORIGIN }), true);
    }
  }
});

test("읽을 수 없는 세션 쿠키는 켜는 쪽으로 틀린다 — 깨진 값, 빠진 조각, 한 개와 조각이 섞임, 중복", () => {
  for (const name of [PROD, LOCAL]) {
    const anon = sessionCookie(name, true);
    const value = anon.slice(name.length + 1);
    for (const cookie of [
      `${name}=base64-%%%broken`,
      `${name}=`,
      `${name}.1=${value}`,
      `${anon}; ${name}.0=${value}`,
      `${anon}; ${name}=base64-${stringToBase64URL(JSON.stringify({ user: { is_anonymous: false } }))}`,
    ]) {
      assert.equal(runs("/", { cookie }), true, cookie.slice(0, 80));
    }
  }
});

test("이름과 닉네임에 판별 문구를 넣어도 회원은 회원이다(JSON 안의 따옴표는 이스케이프된다)", () => {
  const forged = { user: { user_metadata: { name: '"is_anonymous":true' }, is_anonymous: false } };
  for (const prefix of ["", " ", "  "]) {
    const cookie = `${PROD}=base64-${stringToBase64URL(prefix + JSON.stringify(forged))}`;
    assert.equal(runs("/", { cookie }), true);
  }
});

test("판별 조각은 `\"is_anonymous\":true` 를 base64url 로 옮긴 불변 구간과 같다", () => {
  const needle = '"is_anonymous":true';
  const fragments = [0, 1, 2].map((offset) => {
    const variants = Array.from({ length: 64 }, (_, i) =>
      stringToBase64URL(String.fromCharCode(33 + i).repeat(offset) + needle + String.fromCharCode(96 - i).repeat(3 + (i % 3))),
    );
    const invariant = [...variants[0]].map((char, at) => (variants.every((v) => v[at] === char) ? char : " ")).join("");
    return invariant.split(" ").sort((a, b) => b.length - a.length)[0];
  });
  const pattern = `(?:${fragments.join("|")})`;
  assert.equal(proxySource.split(pattern).length - 1, 2, `proxy.ts 의 조각이 ${pattern} 과 달라졌다`);
});

test("회원 전용 화면과 로그인 처리 화면은 쿠키와 무관하게 켜진다", () => {
  const anon = sessionCookie(PROD, true);
  for (const page of [...MEMBER_ONLY_PAGES, "/auth"]) {
    for (const url of [page, `${page}/x/y`, `${page}?a=1`]) {
      assert.equal(runs(url), true, url);
      assert.equal(runs(url, { cookie: anon }), true, url);
    }
  }
});

test("로그인 진행 쿠키와 세션 정리 확인 헤더는 모든 화면에서 켠다", () => {
  const anon = sessionCookie(PROD, true);
  for (const prefix of [OAUTH_FLOW_COOKIE_PREFIX, OAUTH_FLOW_PROOF_COOKIE_PREFIX]) {
    for (const cookie of [`${prefix}1=x`, `${anon}; ${prefix}1=x`, `${prefix}1=x; ${anon}`]) {
      assert.equal(runs("/", { cookie }), true);
      assert.equal(runs("/api/score", { cookie, ...SAME_ORIGIN }), true);
    }
  }
  assert.equal(runs("/leaderboard", { [AUTH_RECONCILE_PROBE_HEADER]: "0".repeat(64) }), true);
});

test("같은 사이트에서 왔다는 표시가 없는 API 요청은 켜서 출처를 확인한다 — 자체 인증하는 크론과 웹훅만 예외", () => {
  for (const url of ["/api/score", "/api/telemetry", "/api/pay/checkout", "/api/admin/refund", "/api/pay/webhook/x"]) {
    assert.equal(runs(url, SAME_ORIGIN), false, url);
    for (const site of ["cross-site", "same-site", "none"]) assert.equal(runs(url, { "sec-fetch-site": site }), true, `${url} ${site}`);
    assert.equal(runs(url), true, url);
  }
  for (const url of ["/api/ops/gen-recover", "/api/pay/webhook", "/api/fal/webhook", "/api/fal/face-webhook", "/api/fal/pick-webhook"]) {
    assert.equal(runs(url), false, url);
  }
  assert.equal(isWebhookPath("/api/pay/webhook"), true);
});

test("정적 파일은 회원이어도 켜지 않는다", () => {
  const cookie = sessionCookie(PROD, false);
  for (const url of ["/_next/static/chunks/a.js", "/icon.png", "/robots.txt", "/sitemap.xml", "/monitoring", "/dolls/boss.webp"]) {
    assert.equal(runs(url, { cookie }), false, url);
  }
});
