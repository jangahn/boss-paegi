/**
 * 곧 부를 함수를 미리 켠다 — 오래 쉰 함수는 첫 호출이 1~2.5초 늦다(2026-08-19 실측).
 * HEAD 는 쿠키도 본문도 싣지 않아 도메인 효과가 없고, 405 를 포함한 어떤 응답이든 함수가 켜졌다는 뜻이다.
 * keepalive 라 화면을 떠나도 끝까지 간다. 실패는 무시한다 — 예열이 본 흐름에 영향을 주지 않는다.
 */
export function warmFunctions(targets: readonly string[]): void {
  for (const target of targets) {
    try {
      void fetch(target, {
        method: "HEAD",
        cache: "no-store",
        credentials: "omit",
        keepalive: true,
      }).catch(() => {});
    } catch {
      // Warming failures are irrelevant by design.
    }
  }
}
