# Build 지침 — 전략 간소화 · RSI 지수 표시 (upbit-bot v2.3.0)

## 기준
- 계획: `apps/upbit-bot/spec-simplify.md` (사용자 승인 완료: 권장안 S1~S8 ★ 그대로). 이 문서대로 구현한다.
- 기준 코드: 현재 작업 트리(v2.2.1, 카드 윗부분 `.card-top` 래퍼 포함 — 유지할 것).

## 수정 가능한 범위
`apps/upbit-bot/` 안의 `index.html`, `style.css`, `main.js`, `ui/*.js`, `lib/strategies.js`, `lib/indicators.js`, `lib/backtest.js`, `lib/bot.js`, `lib/bot-manager.js`, `lib/slots.js`, `tests/*`, `package.json`, `DISCLAIMER.md`.
금지: `server/*`, `spec*.md`, `review*.md`, 블로그 파일, 다른 앱, `.agents/`. 커밋·push 금지. 실제 api.upbit.com 호출 금지(확인은 가짜 응답으로).

## 핵심 요구 (자세한 것은 spec-simplify.md)
1. 전략은 조정 매수(dip)만. vb/ma/rsi 판정·매개변수·백테스트·UI·테스트 삭제(spec 2.2 목록). `STRATEGY_UNIT = 'days'`.
2. 저장값 이전 `planStrategyMigration`/`migrateStrategies`(spec 2.4~2.5): 저장된 유효 dip 값 유지, 정지, wasRunning 제외, memo는 enteredDay만, 포지션 유지, 모드별 warn 로그, `notice:strategy23` 배너(닫기). v1 저장값의 vb/ma/rsi도 같은 규칙. 멱등.
3. 시작 확인 창: 보유 중이고 이미 익절선 이상/손절선 이하면 즉시 매도 경고(spec 2.6).
4. RSI 표시: `liveRsi`(Wilder 14, 일봉 캐시 + 오늘 봉이면 실시간 가격), `rsiView`(소수 첫째 자리 반올림 값 ≤ 45 → 과매도). 카드 가격 줄(`.slot-rsi`, 좁으면 통째로 다음 줄, 오른쪽 버튼에 가리지 않게)과 봇 탭 `#bot-rsi`. 과매도는 파랑(`--down`) 배지. 데이터 부족 "RSI —". 새 업비트 요청 0건(cache.peek만).
5. 카드 상태 줄의 "조정 · " 삭제, aria-label에 RSI 문구. 위험 고지·meta description·DISCLAIMER에서 돌파·이평 문구 정리.
6. 버전 2.3.0(index.html 쿼리·importmap·APP_VERSION·package.json 일치, release.test 통과).
7. 테스트: spec 5장 자동 테스트(이전, liveRsi 값, 45 경계, 데이터 부족, fetch 0건, dip 회귀, 시작 경고 가능하면). 새 테스트 파일이면 package.json test 스크립트에 추가.
8. 모바일 375px 가로 스크롤 없음, 터치 대상 ≥44px. 외부 데이터는 textContent로만.

## 확인
`npm test` 전부 통과, 모든 JS `node --check`. Playwright(미리 설치됨, require('playwright'))로 가짜 응답 띄워 콘솔 오류 없는지만 간단히 확인. 정식 검증은 Review 단계.

## 보고
바뀐 파일, 계획과 다르게 정한 점과 이유, 테스트 결과를 한국어로 짧게.
