# Review 지침 — 매수가 입력 · 즉시 매수 · 추가 매수 (upbit-bot v2.2.0)

## 역할
Build와 분리된 검증 담당. `apps/upbit-bot/spec-trade.md`(승인됨, 권장안 T1~T7)와 직전 커밋(f8d6f65)의 구현을 대조해 검증하고 `apps/upbit-bot/review-trade.md`를 작성한다.

## 수정 가능한 범위
- `apps/upbit-bot/review-trade.md` 작성.
- 명백한 버그(잘못된 계산·주문, 한도 우회, 화면 깨짐, 접근성 결함, 요청 한도 위반)는 `apps/upbit-bot/` 안에서 직접 고치고 가능하면 테스트 추가. `server/*`, `spec*.md`·기존 `review*.md`·블로그·다른 앱·`.agents/` 수정 금지. 커밋·push 금지. 실제 api.upbit.com 호출 금지(가짜 응답 사용).

## 점검 항목
1. `npm test`, 모든 JS `node --check`, release 버전 일치(2.2.0).
2. 돈이 걸린 로직을 코드로 꼼꼼히 읽는다: `mergeBuy`(평단·원가·수량·dryRun), `doManualBuy`(orderLock 안 재검사, 정지·exitOnly·한도·잔고·1회 최대·최소 금액, 실패 시 상태), `canBuy({addTo})`, 추가 매수 뒤 부분/전량 매도 실현손익, 자동 매수 신호와 수동 매수 경합(이중 매수 없음), 실거래 경로(LiveBroker·서버 장부 합산, DRY-RUN 섞임 차단), 저장·복원(`buys` 없는 옛 포지션).
3. 매수가 연동: 경계값(spec 6.1-1), 호가 단위(저가 코인 포함), 입력 중 커서·포커스 덮어쓰기 없음, 무한 연동 없음, 로딩 중·실행 중·보유 중 표시, 09:00 일봉 교체 후 갱신.
4. 브라우저(Playwright, require('playwright'), chromium.launch()): 375px·1280px. 카드 "매수" → 대화상자(금액 수정→미리보기, 한도 표시, 매수 후 봇 시작 기본 켬, Esc 포커스 복귀) → 체결 → "추가"로 전환 → 추가 매수 → 카드 "2회 매수"·평단 변경·익절/손절선 변경. 실행 중 종목에서도 동작. 정지+보유 "감시 안 함". 실거래 모드 대화상자 확인 체크(가능한 범위에서 가짜 서버). 가로 스크롤 없음, 터치 대상 ≥44px(label 포함), 다크 모드, 콘솔 오류 0, 카드 버튼이 가격·토글과 겹치지 않음.
5. 업비트 공개 API 요청 수가 늘지 않음.
6. 스크린샷(deviceScaleFactor 2): `/mnt/project-files/upbit-trade/card-375.png`(매수/추가 버튼 보이는 보드), `buy-dialog-375.png`(추가 매수 대화상자), `dip-price-375.png`(매수가 칸), `board-1280.png`. 네트워크 마운트라 폴더 전체 검색 금지, 경로 끝 슬래시.

## 보고
요약, 고친 것, 남은 위험, 스크린샷 경로를 한국어로 짧게.
