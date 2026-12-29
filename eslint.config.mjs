import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
// 금융 테이블 직접 쓰기·구 금융 RPC·logCreditEvent 금지(§13/§37) — 로컬 AST 룰(CommonJS default import).
import noDirectFinancialWrite from "./eslint-rules/no-direct-financial-write.js";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    files: ["app/**/*.{ts,tsx}", "lib/**/*.{ts,tsx}", "components/**/*.{ts,tsx}"],
    plugins: {
      "boss-paegi": { rules: { "no-direct-financial-write": noDirectFinancialWrite } },
    },
    rules: { "boss-paegi/no-direct-financial-write": "error" },
  },
  {
    // 앱 안 이동은 components/Link 하나로 — 동적 화면을 미리 읽어 함수를 켜는 링크가 다시 생기지 않게 한다.
    files: ["app/**/*.{ts,tsx}", "components/**/*.{ts,tsx}"],
    ignores: ["components/Link.tsx"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "next/link",
              importNames: ["default"],
              message: "components/Link 를 쓰세요(정적 화면만 미리 읽습니다).",
            },
          ],
        },
      ],
    },
  },
  {
    // `_`-prefix = 의도적 미사용(코드베이스 관례) — 표준 ignore 패턴으로 존중.
    // 예: selectProvider(_key) 향후 확장점. `_` 안 붙은 진짜 미사용은 그대로 경고.
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "warn",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // 스크래치 디렉토리(git 미추적, Development/CLAUDE.md) — 린트 제외.
    "_local/**",
    "_archive/**",
  ]),
]);

export default eslintConfig;
