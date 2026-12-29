import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { register } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

register("../telemetry/node-loader.mjs", import.meta.url);

const { STATIC_PAGES, MEMBER_ONLY_PAGES, isStaticPage, isMemberOnlyPath } = await import("../../lib/routes.ts");

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const source = (path: string) => readFileSync(join(ROOT, path), "utf8");

function sourceFiles(directory: string): string[] {
  return readdirSync(join(ROOT, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

/**
 * 누르지 않은 링크가 함수를 켜지 않게 한다(v1.68) — 미리 읽기는 정적 화면만.
 * 실제 산출물 대조는 빌드 끝의 scripts/qa/assert-static-pages.mjs.
 */
test("앱 안 링크는 components/Link 하나로만 만든다", () => {
  const direct = [...sourceFiles("app"), ...sourceFiles("components")].filter(
    (path) => path !== "components/Link.tsx" && /import \w+(?:, \{[^}]*\})? from "next\/link"/.test(source(path)),
  );
  assert.deepEqual(direct, []);
  assert.match(source("eslint.config.mjs"), /name: "next\/link",\s*importNames: \["default"\]/);
});

test("정적 화면만 미리 읽고, 나머지는 끄고 누른 뒤 옅어진다", () => {
  const link = source("components/Link.tsx");
  assert.match(link, /if \(isStaticPage\(href\)\) \{/);
  assert.match(link, /prefetch=\{prefetch \?\? false\}/);
  assert.match(link, /data-pending:opacity-40 data-pending:transition-none/);
  // 자체 진행 표시가 있는 페이지네이션은 두 번 옅어지지 않게 끈다.
  assert.match(source("components/Pagination.tsx"), /dimWhenPending=\{false\}/);
});

test("STATIC_PAGES 는 매 요청 렌더를 고른 화면과 회원 전용 화면을 담지 않는다", () => {
  for (const page of STATIC_PAGES) {
    const file = page === "/" ? "app/page.tsx" : `app${page}/page.tsx`;
    assert.doesNotMatch(source(file), /export const dynamic = "force-dynamic"/, page);
    assert.equal(isMemberOnlyPath(page), false, page);
  }
  for (const page of [...MEMBER_ONLY_PAGES, "/news", "/terms", "/privacy", "/consent", "/history/abc", "/share/abc", "/doll/abc"]) {
    assert.equal(isStaticPage(page), false, page);
  }
  for (const href of ["/", "/play?doll=boss-m", "/faq#refund", "/leaderboard?period=weekly"]) {
    assert.equal(isStaticPage(href), true, href);
  }
});

test("빌드가 산출물로 정적 화면을 다시 확인한다", () => {
  assert.match(source("package.json"), /next build && node scripts\/qa\/assert-static-pages\.mjs"/);
  assert.match(source("scripts/qa/assert-static-pages.mjs"), /MIN_REVALIDATE_SECONDS = 86_400/);
  assert.match(source("lib/config/get.ts"), /revalidate: 86400,/);
});

test("첫 클릭이 늦지 않게 로그인과 결제 화면이 첫 호출 함수를 미리 켠다", () => {
  assert.match(source("app/login/LoginForm.tsx"), /warmFunctions\(\["\/api\/auth\/prepare-signup"\]\)/);
  assert.match(source("app/credits/CreditsClient.tsx"), /if \(enabled\) warmFunctions\(\["\/api\/pay\/checkout"\]\)/);
  assert.match(source("lib/auth-oauth.ts"), /warmFunctions\(OAUTH_CALLBACK_WARM_TARGETS\)/);
  const warm = source("lib/http/warm-functions.ts");
  assert.match(warm, /method: "HEAD"/);
  assert.match(warm, /credentials: "omit"/);
});
