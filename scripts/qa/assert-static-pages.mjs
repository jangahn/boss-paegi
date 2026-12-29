// 빌드 산출물 검사 — lib/routes.ts STATIC_PAGES 가 실제로 정적(CDN 응답)이고 하루에 한 번보다 자주 다시 만들어지지 않는지 본다.
// 루트 레이아웃에 cookies() 하나만 들어가도 전 화면이 매 요청 함수로 바뀌므로 빌드를 실패시킨다(v1.68).
import { readFileSync } from "node:fs";

const MIN_REVALIDATE_SECONDS = 86_400;
const root = new URL("../../", import.meta.url);
const routes = readFileSync(new URL("lib/routes.ts", root), "utf8");
const list = /export const STATIC_PAGES = \[([^\]]+)\] as const;/.exec(routes)?.[1];
const pages = list ? [...list.matchAll(/"([^"]+)"/g)].map((match) => match[1]) : [];
if (pages.length === 0) {
  console.error("lib/routes.ts 에서 STATIC_PAGES 를 읽지 못했습니다.");
  process.exit(1);
}

const manifest = JSON.parse(readFileSync(new URL(".next/prerender-manifest.json", root), "utf8"));
const problems = pages.flatMap((page) => {
  const entry = manifest.routes[page];
  if (!entry) return [`${page}: 정적 화면이 아닙니다(요청마다 함수가 켜집니다).`];
  const seconds = entry.initialRevalidateSeconds;
  return seconds === false || seconds >= MIN_REVALIDATE_SECONDS
    ? []
    : [`${page}: ${seconds}초마다 다시 만듭니다(최소 ${MIN_REVALIDATE_SECONDS}초).`];
});
if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`정적 화면 확인: ${pages.join(", ")}`);
