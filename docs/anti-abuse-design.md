# 점수 어뷰징 방지 설계 (Anti-Abuse Design)

> 상태: **구현 완료**(PR1~6, 2026-07-02) + **제출 봉투 완결 v6**(2026-07-29) · 작성: 2026-07-02 · 근거: 프로덕션 전수조사
> 구현은 하단 "구현 계획"의 PR 단위로 진행했다. 신호별 최신 임계의 SoT 는 `lib/anti-abuse-rules.ts`.

## 1. 배경 — 무엇이 일어났나

프로덕션 리더보드 1·2위가 단일 유저(`ljd_@naver.com`, 카카오, 비관리자)의 조작 점수다.

| | 레코드1 (1위) | 레코드2 (2위) |
|---|---|---|
| score | 3,600,000 | 2,186,835 |
| duration | 30분(정확히 캡) | 29.6분 |
| 정체 | 오토클리커 apm 3,431(57타/초), 원점수 4.96M을 클라가 상한 3.6M로 클램프 | 직접 제출형: 연결 텔레메트리는 63K/3.5분(apm 197)인데 점수는 2.19M/29.6분 (34배 불일치) |
| 현재 탐지 | telemetry.suspicious=true (but 무효) | suspicious=false (완전 우회) |

근본 원인 3가지:
1. **서버가 점수를 재계산하지 않음** — `body.score`를 그대로 신뢰, 유일 방어는 `scoreCeiling(durationMs)` 상한 하나. (`app/api/score/route.ts:61-75`)
2. **상한이 관대** — `MAX_AVG_SCORE_PER_SEC`(당시 2000, v1.36 부터 4000 — 저글링 합산 ×4 반영)은 검증된 인간 최고(1,267/초, ×2 시절)의 1.6배, 정상 최고점(406K)의 ~9배 위조를 통과시킴.
3. **안티치트가 무력** — `validateGameplayStats`는 자기신고 숫자의 산술정합만 검사(→ ultScore에 몰아넣으면 통과), best-effort라 실패해도 점수는 저장. `telemetry.suspicious`는 점수·리더보드에 전혀 연결 안 됨(죽은 신호).

## 2. 목표 / 비목표

**목표**
- 오토클리커·매크로·직접 API 제출로 만든 점수가 리더보드/백분위/뱃지에 노출되지 않게 한다.
- 판정을 **서버 권위**로 이전한다(클라 판정 신뢰 제거).
- 어뷰징 의심 점수를 운영자가 종합 지표로 확인·대응할 수 있는 어드민 탭을 제공한다.
- 오탐은 **가역적**으로 처리한다(숨김→복원 가능, 하드 삭제/차단 지양).

**비목표**
- 100% 완벽 차단(불가능). 목표는 "현재 관측된 4~6배 격차 벡터를 오탐 없이 막고, 회색지대는 사람이 판단"이다.
- 게임 플레이 자체 제한(입력 속도 캡 등) — 정상 고속 플레이어 UX를 해치므로 하지 않는다.

## 3. 위협 모델 — 두 벡터

- **A. 엔진 경유 봇** (레코드1): 오토클리커가 실제 게임을 구동 → 텔레메트리에 초인적 apm 기록. rate 신호로 탐지 가능.
- **B. 직접 제출형** (레코드2): 게임 엔진을 (충분히) 거치지 않고 `POST /api/score`에 위조 payload 제출. rate 신호가 **텔레메트리에 없음**. 제출된 payload 자체의 내부 물리 타당성 + 텔레메트리 정합으로만 탐지 가능.

> 핵심 교훈: **rate 기반 탐지(apm 등)만으론 B를 절대 못 잡는다.** 반드시 제출 payload 검증 + 텔레메트리↔점수 정합을 함께 둔다.

## 4. 실측 기준선 (프로덕션 텔레메트리, 치터·suspicious 제외)

APM은 세션이 길수록 상한이 급락한다(짧은 세션은 버스트로 뻥튀기).

| 세션 길이 하한 | 표본 | p95 | p99 | 관측 최대 apm | ≈ 타/초 |
|---|---|---|---|---|---|
| 전체 | 155 | 861 | 1,104 | 1,147 | 19.1 (5초 버스트) |
| ≥60초 | 28 | 810 | 869 | **879** | 14.6 |
| ≥120초 | 12 | 531 | 565 | **574** | 9.6 |
| ≥300초 | 5 | 476 | 491 | **495** | 8.3 |

- 인간 **순간 버스트 상한 ≈ 19타/초 (apm ~1,150)**, **지속(1분+) ≈ 15타/초 (apm ~880)**, **2분+ ≈ 10타/초**.
- **멀티터치 재측정(2026-09-11, v1.36 투척·맵변경 ×4 이후)**: 5손가락·투척 9종·맵 6·44초 정상 플레이 130,130점 = **2,947점/초**, 16.7타/초(apm 1,000), 간격 CV 0.77, 텔레↔점수 0%(어드민 정상 확인). 5손가락 세션 114판의 apm 최대 1,129 — 단일 터치 시절 지속 상한 880 은 멀티터치엔 참조선일 뿐 신호가 아니다. (당시 S3 의 기준.)
- **제한 시간 판 재측정(2026-09-25, v1.53 뒤)**: 5손가락·맵 6·무기 9종·궁극기 7회·121.5초 정상 플레이 455,526점 = **3,748점/초**, 15.1타/초(apm 908), 간격 CV 1.1, 텔레 정상(어드민 정상 확인). 최대 120초로 짧게 몰아치는 판이라 종전 최대보다 27% 높다. 이 값이 현행 S3 의 기준(`HUMAN_SCORE_PER_SEC_OBSERVED`, v13).
- **인간 최대 1,147 ~ 봇 3,298 사이에 세션이 하나도 없음(깨끗한 공백)** → 임계를 이 사이 어디에 둬도 현재 데이터상 오탐 0.
- 버킷(5초) 단위: 봇은 318버킷 내내 median apm **3,610**(천장 고정), 인간 최고는 median **570**·순간 최고 1,128 한 번.

## 5. 탐지 신호 & 임계값

> **max_combo는 신호에서 제외.** 콤보는 1500ms 무입력에만 끊기므로, 연속 탭하는 인간은 수천 콤보를 쉽게 유지한다(실측: 인간이 combo_ratio 1.0로 2,646 콤보). 봇/인간을 가르지 못한다.

### 5.1 제출 시점 신호 (서버 — S1~S5·S7·S10 은 `body` payload 만으로 판정, S6/S8 은 연결 텔레메트리 링크/스냅샷 사용, S11 은 발행 설정의 최대 플레이 시간 사용)

| ID | 신호 | 플래그 조건 | 근거 |
|---|---|---|---|
| S1 | **지속 타격속도** `hitCount/durationSec` | ≥60초에서 > 18/s, 또는 임의 길이에서 > 25/s | 인간 지속 최대 ~15/s. REC2=23/s → 잡힘. REC1=57/s → 잡힘. |
| S2 | **무기별 점수 타당성** | 어떤 무기 w(≥1타)에서 `(weaponScores[w]−300)/weaponCounts[w] > 실효maxBase(w)×16×1.05`(v1.36: 콤보 ×4 × 무기변경 ×2 × 맵변경 ×2; v1.35 까지 ×8) | 타당 상한 = **실효 max base**(속도 배율 상한 반영: swipe ×2.0·throw ×2.2·grab fling strength+30, 고정무기는 strength) × 콤보캡4 × 다양성캡2. exact integer 집계이고 fresh 300도 정확히 1회 귀속되므로 표본 게이트가 필요 없다. v6에서 1~19타 분산 우회를 폐쇄했다. |
| S3 | **평균 점수/초** `score/durationSec` | > **4,500** (v13 = 인간 실측 3,748 × 약 1.2; v11 3,400·v1.36 2,800·종전 1,400) | 인간 실측 최대 3,748(2026-09-25 제한 시간 판). 봉투 5,500 > 4,500 > 3,748 유지. 1.2 배인 이유: 궁극기를 더 쓴 상위 판 추정 약 4,400. |
| S4 | **stats 누락/검증실패** | gameplayStats 없음 또는 `validateGameplayStats` 실패 | REC1의 "stats 없이 조용히 저장" 구멍을 닫음 → pending 처리. |
| S5 | **타격 간격 규칙성(CV)** | `intervalCV < 0.08` (hitCount ≥ 100) | 봇/매크로=거의 등간격(CV≈0), 인간은 편차가 큼. 클라 계측 미보정이라 보수적 0.08 시작(→§12). |
| S6 | **notable 무텔레메트리** | `score ≥ 300,000` AND 텔레 세션 링크 없음 | 리더보드 가치 점수는 텔레 정합 대상이어야 함 — 링크 자체를 뺀 위조 차단. |
| S7 | **장기 세션 × 고득점** | `durationMs > 900,000`(15분) AND `score > 4,050,000`(=4,500/s × 900s; v11 3,060,000·v10 2,520,000·v1.35 까지 1,260,000) | 15분 초과 구간의 **봉투 연장** — S3 는 비율이라 duration 에 비례해 상한이 늘어나므로, 15분 봉투 상수를 점수 하한으로 걸어 무플래그 위조 상한 126만을 duration 무관 불변으로 유지. ≤15분 & >126만은 산술상 반드시 S3 발화라 상보적. ⚠ v4 까지는 duration 단독 조건이라 **세션 캡(30분) 도달 정상 제출을 100% 오탐**(캡 완주·탭 방치 — `clampForSubmit` 이 정확히 캡으로 안착, route 400 은 strict `>` 라 통과. 사례 `0528dbad`: 46초 플레이+방치, 1,194점) → v5 점수 하한 결합(2026-07-13). |
| S8 | **연결 텔레 suspicious** | 제출 시점 `telemetry.suspicious = true` | 오토클리커는 단조 판정이라 제출 시점에 이미 확정 → 치명 가중(×3). suspicious 는 적재 RPC 가 서버에서 계산: raw 점수 > 초 × **4,000**(= 저장 상한, 0130 — 0126 이 2,000 을 못 올린 드리프트로 2,000~4,000 구간 정상 플레이가 전부 S8 오탐이었음) 또는 무기 타격 합계 ≠ hitCount(허용 max(10, 20%)). |
| S11 | **제한 시간 점수 상한**(v12, 2026-09-25 · v13 S3 연동) | `score > S3 × (최대 플레이 시간 + 5초)` — 최대 플레이 시간은 서버가 발행 설정(`session_limits.timeLimit.maxPlaySeconds`)에서 읽는다(120초면 v13 562,500 · v12 425,000) | 한 판은 최대 플레이 시간(+ 시간 종료 뒤 궁극기 마무리 여유)을 넘지 못하니 그동안 S3 비율로 낼 수 있는 점수가 정상 상한. 사람 실측 최대 3,748/초 × 125초 = 468,500(v12 에 걸린 실측 판 455,526 은 v13 에서 통과). 벽시계 duration 과 무관(탭 숨김으로 멈춘 시간 영향 없음). 무플래그 위조 상한 405만(S7 하한) → 56.25만. |
| S10 | **ultScore 몰아넣기** | `ultScore>0 & 사용 0`(치명 ×3) · 사용횟수 > `floor(hitCount/100 + max(hitCount−1,0)×0.1)` · `ultScore > 사용×8,000` | 첫 타 +0.01, 이후 매 타 switch bonus까지 최대 +0.11인 실제 게이지식의 보수적 수학 상한. 300ms switch cooldown은 무시하므로 정상보다 항상 같거나 넓지만, 과거 무조건 +2회 여유는 없다. |

S1·S2가 **직접 제출형(B)** 을 payload만으로 잡는 열쇠다. 위조자가 hitCount를 낮추면 avg-per-hit이 올라 S2에 걸리고, 높이면 S1에 걸린다(닫힌 박스). S2는 v6부터 1타에도 적용되어 무기 분산으로 사라지는 구간이 없다. 봉투의 실질 바인딩은 **S3**(S2×S1 최대 ≈ 704×18 ≈ 12,672/s ≫ S3 4,500/s)이며, **S7**이 15분 이후에도 같은 126만 상수를 유지한다.

> **점수 봉투 계층(정합 불변식).** 세 값은 **의도적으로 다른 계층**이며 `MAX_AVG_SCORE_PER_SEC`(5500 — v1.59, 종전 4000/2000, `score-limits.ts` — 저장 하드상한, 클라 클램프+서버 400 거부+DB 함수 0133) ≥ `SCORE_PER_SEC_MAX`(4500 — v13, 종전 3400/2800/1400, S3 의심 플래그) ≥ 인간 실측 max(`HUMAN_SCORE_PER_SEC_OBSERVED` 3748 — 2026-09-25 제한 시간 판, 종전 2947/1267) 순서를 지킨다. 텔레메트리 적재 RPC 의 suspicious 비율 임계는 S3 가 아니라 저장 상한과 같은 5500 이다(0133, `telemetry-ingest-envelope.test.ts` 계약). **상한**은 정상 플레이를 절대 거부하지 않게 넉넉히 두고(넘으면 클램프/거부), **S3**는 그 아래에서 "의심→리뷰"로 flag한다. 같게 맞추지 말 것 — 상한을 낮추면 정상 고득점을 거부하고, S3를 올리면 봇을 놓친다. 텔레메트리는 클램프 **전** raw를 저장하므로 cron C1은 완주 텔레에서 `tscore(raw) ≥ 제출(clamp)`을 오탐하지 않도록 one-sided(§5.2).

### 5.2 cron 백스톱 신호 (텔레메트리 확정 후 — DB 가 매시 `bp_ops_integrity_scan` 으로 실행, v1.69)

텔레메트리는 delta 스트리밍이라 점수 제출 직후엔 미확정일 수 있음 → 정합 검사는 사후로.

**완주 게이트(C1·C1B 공통, v3/0054):** 정합 검사는 텔레가 **게임 끝까지 기록한 경우만** 수행한다 — `tscore>0` **그리고** `telemetry.end_reason ∈ {normal, time_limit, score_limit}`. `endSession(reason)`이 게임오버 사유로 텔레를 종료하므로 이 값이면 완주. `abandon/reload/hidden_timeout/null`은 조기 절단이라 duration·score가 부분값 → 정합 비교가 무의미(오탐). 근거: 텔레 duration은 collector `end()`에서 동결되는데 탭 30초+ 숨김 시 `hidden_timeout`으로 절단되는 반면, `scores.duration_ms`는 게임 벽시계(백그라운드 포함)라 정상 유저도 큰 "불일치"가 난다(전수조사 2026-07-08: 완주 텔레 184건 C1B 발화 0 / hidden_timeout 발화는 100%가 절단 아티팩트, 진짜 의심방향 0건). ⚠ 트레이드오프: 절단 텔레는 C1/C1B가 건너뛰므로 "탭 백그라운드로 텔레 절단 후 위조" 경로는 cron이 못 잡는다 — 단 위조 봉투는 제출시 **S3(4,500/s)**로 여전히 바인딩되고, 실제 절단-텔레 어뷰징은 관리자/오토클리커 판정이 담당(실측 REC2는 C1이 아니라 관리자 CONFIRMED_AUTOCLICKER로 차단).

| ID | 신호 | 플래그 조건 | 근거 |
|---|---|---|---|
| C1 | **텔레메트리↔점수 정합** (one-sided) | 완주 텔레에서 `(scores.score − telemetry.score)/score > 0.2` — **제출이 텔레(raw)보다 높을 때만** | REC2의 34배 위조(제출≫텔레) 차단. ⚠ 제출 점수는 클램프(min(raw, 초×2000)), 텔레는 raw 저장 → 완주 텔레에선 tscore ≥ 제출이 항상 성립. 대칭 `|·|` 은 이 클램프(정상)까지 오탐(예 `5c5e6435`: raw 171K→ceiling 130K, 32%)이라 **one-sided**(v4/0055). |
| C1B | **텔레메트리↔duration 정합** (대칭) | 완주 텔레에서 `|scores.duration_ms − telemetry.duration_ms|/telemetry.duration_ms > 0.2` | 제출 duration 위조 차단. duration 은 클램프가 없어(게임·텔레 둘 다 벽시계 종료시점) 위조가 양방향 가능 → **대칭 유지**. 절단 텔레는 완주 게이트로 제외. |
| C2 | **지속 apm (버킷)** | 세션 ≥60초에서 버킷 median apm > 1,200 | 봇 median 3,610 vs 인간 570. |
| C8 | **연결 텔레 suspicious** | 제출 후 텔레가 단조(monotonic)로 suspicious=true 확정 | 제출 시점엔 미확정이던 오토클리커를 사후 확정. |
| C3 | (생략) **타격 간격 규칙성 (jitter/CV)** | 제출 S5와 동일 | gameStore에서 이미 계산한 CV를 제출 S5가 판정하고 telemetry `interval_cv`에도 기록한다. 동일 클라 소스의 cron 재판정은 독립 증거가 아니므로 중복 신호를 만들지 않는다. |

### 5.3 판정
- 제출 신호(S1–S11) 또는 cron 신호(C1·C1B·C2·C8) 중 **하나라도** 발화 → `review_status='pending'` + `leaderboard_hidden=true`.
- `abuse_score` = 발화 신호의 가중합(리뷰 큐의 위험도 칩 표시·우선 식별용, 판정 자체는 boolean OR. 큐 정렬은 최신 제출순 — 표시 날짜와 동일 키).
- 임계는 인간 최대의 1.5~3배 위에 있어 현재 데이터상 오탐 0이지만, 고주사율+터보마우스 등 회색지대 가능성 때문에 **하드 리젝이 아니라 flag→운영자 리뷰(가역)** 로 둔다.

### 5.4 PC 키보드 입력(v1.50) — 봉투 불변 원칙

키보드(스페이스·방향키)는 **별도 점수 경로가 아니라 가상 포인터 제스처**다(`game/input/KeyboardInput.ts` → PlayScene 의 기존 포인터 핸들러). 점수식·무기 쿨다운·`reportHit` 라이프사이클 펜스를 그대로 타므로 위 신호·임계는 바뀌지 않는다(`ANTI_ABUSE_RULES_VERSION` 유지). 지켜야 할 것:

- **OS 키 반복은 입력이 아니다.** 키를 누르고 있으면 OS 가 25~33회/초로 keydown 을 반복한다 — 그대로 받으면 S1(지속 18/s)·C2(apm 1,200)에 걸리고 간격이 등간격이라 S5(CV<0.08)의 봇 지문과 같아진다. 호출부(`useKeyboardControls`)가 `event.repeat` 를 버리고, 누르고 있기는 keydown/keyup 으로만 해석한다(비비탄총 자동 발사·꼬집기 늘리기·펜).
- **처리량(점/초)은 포인터로 낼 수 있는 최대 이하**(`KEYBOARD_TUNING`): 키보드는 호흡이 빨라(입력 기억 + 여운 캔슬) 빈도가 포인터 쿨다운을 넘을 수 있는 대신 그만큼 한 타 세기를 낮춘다. 싸대기 = 키 한 번에 왕복 2타, 첫 타 계수 2.0(28점)·역타와 연타 1.6(22점), 임팩트 간격 최소 120ms → 지속 22 × 8.3 = 183점/초 ≤ 포인터 최대 28 × 6.7(쿨다운 150ms) = 187점/초. 잡아던지기 = power 1.0(50점) × 시작 간격 300ms = 167점/초(250ms 는 벽 타격까지 더하면 v1.50 당시 S3 3,400 ÷ 16 = 212점/초에 여유 2%). 투척 = 정지 릴리즈(터치 탭 발사와 같은 길), 탭·투척 최소 간격 80ms(12.5회/초 < 사람 실측 지속 14.6회/초 < S1 18/s). 비비탄 180ms·꼬집기 흔들기 140ms·궁극기 연타 45ms 는 기존 쿨다운 상속, 비비탄은 키를 여러 개 눌러도 발사 줄기 하나. `keyboard-input.test.ts` 「봉투」가 무기별 이론 최대 처리량 × 최대 배율 16 × 90%(무기변경 배율 ×2 는 10초 창에 5종을 써야 유지된다) ≤ S3(v13 4,500) 를 고정한다.
- **누르고 있는 자동 동작은 등간격이 아니어야 한다(S5).** 꼬집기·펜의 스페이스는 누르는 동안 타격이 계속 나가는데, 등속으로 움직이면 간격 CV 가 0.04(실측)로 S5(`<0.08`, 100타 이상)에 걸려 정상 플레이가 검토 대기로 숨는다. 그래서 자동 움직임의 속도를 0.55~1.45배로 출렁이게 했다(손으로 그릴 때처럼) — 실측 CV 펜 0.34·꼬집기 0.20, `keyboard-input.test.ts` 가 `INTERVAL_CV_MIN × 1.5` 초과를 고정. 계측(`selectIntervalCV`)과 임계는 그대로다. 비비탄총 자동 발사는 포인터로 꾹 누르는 것과 같은 경로라 손대지 않았다(프로드 60일: 총 위주 100타 이상 53세션 중 CV<0.12 0건 — 실제 플레이는 무기 전환·프레임 변동으로 흩어진다).
- **궁극기 발동은 버튼과 같은 경로**(`handleUltimate` — 게이지 소비·`ultimateCount` 증가). 씬의 `triggerUltimate` 를 직접 부르면 S10 의 `ultScore>0 & 사용 0`(치명 ×3)이 된다.
- **기록**: 키보드 판은 pointer 이벤트가 없어 `max_touch` 0 이다. 입력 출처는 `telemetry_sessions.key_actions`(받아들여진 공격 동작 수, mig 0131)로 남고 어뷰징 상세 「키보드 동작」에 표시된다 — 신호가 아니라 검토 맥락.

## 6. 제출 흐름 & UX (서버 권위)

```
게임종료 → "랭킹 등록 중…" (클라)
   → POST /api/score
        서버: 점수 저장 + 5.1 신호 판정
        ├ clean   → { status: "registered" }  → "랭킹에 등록되었습니다!" → 리더보드 노출
        └ flagged → { status: "pending" }     → 아래 안내 + leaderboard_hidden=true
```

- **하드 유저-리젝은 두지 않는다**(어뷰저에게 임계값을 노출하지 않기 위해, 그리고 포렌식 보존). 모든 점수는 저장하되 flagged면 숨김.
- `registered`/`pending`은 **서버가 결정**해 반환, 클라는 표시만. (현재 root cause인 "클라가 판정"을 뒤집는 핵심)

**flagged 종료화면 문구 (초안):**
> 랭킹 등록이 접수되었습니다.
> 비정상 플레이 패턴이 감지되어 **운영자 확인 후 랭킹에 반영**됩니다.
> ⚠ 매크로 등 부정한 방법으로 점수를 조작할 경우 **계정이 정지될 수 있습니다.**

**clean 문구:** "랭킹에 등록되었습니다!"

- 유저 본인 기록(마이페이지/공유)에는 pending 점수가 "확인 중" 상태로 보이되 리더보드 순위엔 미반영.

## 7. 데이터 모델 (additive 마이그레이션)

```sql
-- scores 확장
alter table scores add column review_status text not null default 'registered'
  check (review_status in ('registered','pending','cleared','voided'));
alter table scores add column leaderboard_hidden boolean not null default false;
-- (leaderboard_hidden = pending/voided/banned-user 일 때 true. review_status와 중복 같지만
--  리더보드/백분위 쿼리의 빠른 단일 컬럼 필터용. 트리거 또는 앱에서 동기 유지.)

-- 리뷰 큐 + 감사 (side 테이블, server-only)
create table score_flags (
  score_id uuid primary key references scores(id) on delete cascade,
  signals jsonb not null default '[]',      -- ["S1","C1",...] + 각 신호 관측값
  abuse_score int not null default 0,
  status text not null default 'pending'    -- pending|cleared|voided
    check (status in ('pending','cleared','voided')),
  action text,                              -- hide|void|clear|ban 등 마지막 조치
  reviewed_by uuid, reviewed_at timestamptz, reason text,
  created_at timestamptz not null default now()
);

-- 유저 단위 상태
alter table member_accounts add column abuse_status text not null default 'clean'
  check (abuse_status in ('clean','flagged','banned'));
```

## 8. 리더보드 / 백분위 / 뱃지 통합 (오염 실제 제거)

- `get_leaderboard`, `get_score_percentile` RPC에 `where review_status = 'registered'`(또는 `not leaderboard_hidden`) 추가.
- **뱃지 동반 숨김**: `user_badges.first_score_id`가 hidden 점수를 가리키면 그 뱃지는 프로필·수집카운트·종료화면에서 **제외**. 단 같은 임계를 만족하는 **clean 점수가 따로 있으면 유지**(재평가). `cleared` 되면 복원. (치터의 47종은 전부 hidden 점수 기반이라 전량 사라짐.)
- 백분위 모수에서 hidden 점수 제외 → 정상 유저 백분위 정상화.

## 9. 어드민 탭 `/admin/integrity` (무결성)

기존 `/admin/moderation`(신고/takedown, 가역 restore/permanent-delete) 패턴 미러링.

**9.1 리뷰 큐** — flagged 점수 목록, `abuse_score` 내림차순. 행: 유저(이메일 마스킹)·점수·시간·지속타격속도·score/초·발화 신호칩·현재 상태·리더보드 노출여부.

**9.2 상세 (종합 판단 지표)** — 한 점수당:
- **버킷별 apm 스파크라인** (봇=천장 고정 직선 / 인간=들쭉날쭉 → 육안 판별 1순위)
- 지속 타격속도(타/초) · score/초(제출 vs 텔레메트리) · hit_count · duration
- tap_share · max_touch · distinct_weapons · device_class · refresh_hz · dpr
- **텔레메트리↔점수 정합 배지** (일치 / N배 불일치 / 세션없음)
- 무기별 점수 타당성 (fresh 차감 avg/hit vs 실효 이론상한)
- **이 유저의 다른 세션·점수 이력** (첫 정상판 대비 이상치 — 치터도 초기엔 정상 75K였음)
- 발화 신호 목록 + abuse_score + 정상분포 대비 위치(percentile)

**9.3 액션 (전부 감사 로그, 가역 우선)**
- **Clear** — 오탐 해제: `review_status='cleared'`, `leaderboard_hidden=false`, 뱃지 복원.
- **Hide 유지** — pending 확정 유지(점수 보존, 숨김).
- **Void** — 점수 무효화: `review_status='voided'`, 뱃지 회수. (DB엔 보존)
- **Ban 유저** — `abuse_status='banned'`: **① 향후 점수 제출 차단(POST /api/score 거부)  ② 기존 전 점수 `leaderboard_hidden=true`**. 로그인·게임플레이·캐릭터 생성은 **막지 않음**.

**9.4 발견성** — analytics 세션 목록/대시보드에 flagged 카운트 배지 노출(현재는 세션 상세 1곳에만 있어 발견 불가).

## 10. 기존 데이터 처리 (결정됨)

- 레코드1·2(넓게는 봇 3건: +130,132) → **숨김 보존**(`review_status='pending'`+hidden), DB 보존해 포렌식·재검토 가능. **삭제 안 함.**
- 치터 계정(`ljd_@naver.com`) → **현재 조치 안 함**(정지 가능 안내 UX는 제공하되 이 유저는 미조치). 향후 재발 시 어드민에서 Ban.
- 뱃지 47종은 hidden 점수 기반이라 8번 규칙으로 자동 제외됨.

## 11. 구현 계획 (PR 분할)

| PR | 범위 | 산출 |
|---|---|---|
| PR1 | 마이그(7번) + 리더보드/백분위/뱃지 필터(8번) + **기존 봇 3건 숨김**(10번) | 오염 즉시 제거 |
| PR2 | 서버 제출 판정(5.1) + 제출 UX/문구(6번) | 신규 어뷰징 차단(A·B 둘 다) |
| PR3 | 어드민 탭 `/admin/integrity`(9번) | 운영자 확인·대응 |
| PR4 | cron 백스톱 `/api/ops/integrity-scan`(5.2 C1·C2) + cron-job.org 등록 | 사후 정합 검사 |
| (후속) | 클라 텔레메트리에 jitter/CV(C3) 추가 | 가장 우회 불가 신호 |

각 PR은 상위 `Personal/CLAUDE.md` 룰 준수: 브랜치 최신화 → 구현 → README/docs 갱신 → merge commit(squash 금지) → ~300-400줄 모듈 분리.

## 12. 미해결 / 후속 논의

- **jitter/CV 실기기 보정**: 계측·S5는 구현됐지만 고주사율·터보마우스 실기기 분포는 이 자동 QA 범위 밖이다. 현재 0.08의 보수적 임계를 유지하고 운영 분포를 본 뒤 조정한다.
- **회색지대 정책**: 고주사율+터보마우스 정상 유저가 임계 근접 시 오탐 가능성 → flag→리뷰(가역)로 흡수. 데이터 쌓이면 임계 재조정.
- **레코드2 텔레메트리 오링크 원인**: 제출 시 세션ID 오첨부인지 백그라운드 누적인지 미확정(자동화 결론엔 무영향). C1이 어차피 잡음.
- **임계값 튜닝**: 5번 값은 현재 표본(비치터 155세션) 기반. 트래픽 증가 시 p99 재측정 권장.
- **S2 임계 교정 이력(2026-07-03)**: v1 산식(strength×8×1.15)이 속도 배율 경로·fresh 300 을 미반영해 오탐 2건(grab 247.8·214.9/타, 손 플레이) 발생 → 실효 max base 유도 + fresh 정확 차감 + margin 1.05 로 교정(`ANTI_ABUSE_RULES_VERSION=2026-07-anti-abuse-v2`). 검증: 클린 v2 251게임 535튜플 전수 FP 0(구 산식은 동일 데이터에서 19건 충돌), 실측 극값이 캡에 정확 안착(fist 96.0/gun 32.0/pen 24.0 = 캡). 임계가 캡×1.05 > 캡(per-hit gain 의 정수 하드 상한)이라 **모델이 유효한 한 오탐 불가**. ⚠ v1 stats(6/21 이전 5게임)는 ultScore 가 weaponScores 혼입이라 실측 기준선에서 제외해야 함.
- **S2 분포 모니터링 쿼리**(재보정·튜닝 변경 시 실행 — 무기별 fresh 차감 avg 분포):
  ```sql
  select k.key as weapon, count(*) as n,
         round(max(((st.gameplay_stats->'weaponScores'->>k.key)::numeric - 300) / w.cnt), 1) as adj_max,
         round((percentile_cont(0.99) within group (
           order by ((st.gameplay_stats->'weaponScores'->>k.key)::numeric - 300) / w.cnt))::numeric, 1) as adj_p99
  from public.scores s
  join public.score_stats st on st.score_id = s.id,
  lateral jsonb_object_keys(st.gameplay_stats->'weaponCounts') k(key),
  lateral (select (st.gameplay_stats->'weaponCounts'->>k.key)::numeric as cnt) w
  where s.review_status in ('registered','cleared')
    and st.gameplay_stats->>'v' = '2' and w.cnt >= 10
  group by k.key order by k.key;
  ```
- **S2 소량타격 우회 폐쇄(v6, 2026-07-29)**: `S2_MIN_HITS=1`. 9개 무기 각각 1..19타와 모든 9^1..9^4 무기 순열을 독립 득점 모델로 전수 검증해 이론 상한 이하 정상값은 통과하고 +1 초과는 발화함을 확인한다.
