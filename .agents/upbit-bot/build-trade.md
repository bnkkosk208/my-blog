# Build 지침 — 매수가 입력 · 즉시 매수 · 추가 매수 (upbit-bot v2.2.0)

## 기준
- 계획: `apps/upbit-bot/spec-trade.md` (사용자 승인 완료: 권장안 T1~T7 ★ 그대로). 이 문서대로 구현한다.
- 기준 코드: 현재 작업 트리(v2.1.0). `spec-multi.md`·`spec-board.md`의 매매·한도·요청 규칙은 그대로.

## 수정 가능한 범위
`apps/upbit-bot/` 안의 `index.html`, `style.css`, `main.js`, `ui/*.js`(신규 `ui/manual-buy.js` 포함), `lib/strategies.js`, `lib/bot.js`, `lib/bot-manager.js`, 필요하면 `lib/market-rules.js`(호가 단위 함수), `tests/*`(신규 `tests/trade.test.js`), `package.json`, 필요하면 `quickstart.html` 안내 한 줄.
금지: `server/*`, `spec*.md`, `review*.md`, 블로그 파일, 다른 앱, `.agents/`. 커밋·push 금지. 실제 api.upbit.com 호출 금지(확인은 가짜 응답으로).

## 핵심 요구 (자세한 것은 spec-trade.md)
1. 조정 매수 매수가(원) 칸: 하락폭과 양방향 연동(가격→하락폭 소수 둘째 자리 올림, 하락폭→가격 호가 내림), 저장은 하락폭만. 검증 문구, 로딩 중 비활성, 실행 중 잠김. dropPct 0.01 단위 허용.
2. 지금 매수/추가 매수 버튼(카드 `.slot-buy` 44px + 봇 탭 `#buy-now-btn`, 실행 중에도 사용 가능), 확인 대화상자(`<dialog id="buy-dialog">`, 금액 수정·미리보기·한도 표시·정지 종목이면 "매수 후 봇 시작" 기본 켬·실거래면 확인 체크).
3. `BotEngine.manualBuy`/`doManualBuy`(orderLock, 한도·잔고·1회 최대·최소 금액·exitOnly 검사, 거부 시 haltBuys 안 부름, enteredDay 안 건드림), `mergeBuy` 순수 함수(자동 매수도 사용), `AccountLimits.canBuy({addTo})`, `BotManager.manualBuy`.
4. 카드·보유 표에 매수 횟수, 정지+보유는 "보유 · 감시 안 함", 최근 매매에 "수동 매수", 도달 알림 키 `${enteredAt}|${buys}`.
5. 업비트 공개 API 요청을 늘리지 않는다. 모바일 375px 가로 스크롤 없음, 터치 대상 ≥44px. 외부 데이터는 textContent로만.
6. 버전 2.2.0(index.html 쿼리·importmap·main.js APP_VERSION·package.json 일치, release.test 통과).
7. `tests/trade.test.js`: spec 6.1의 1~11(가능한 범위) 자동 테스트. package.json test 스크립트에 추가.

## 확인
`npm test` 전부 통과, 모든 JS `node --check`. Playwright(미리 설치됨, require('playwright'))로 가짜 응답 띄워 콘솔 오류 없는지만 간단히 확인. 정식 검증은 Review 단계.

## 보고
바뀐 파일, 계획과 다르게 정한 점과 이유, 테스트 결과를 한국어로 짧게.
