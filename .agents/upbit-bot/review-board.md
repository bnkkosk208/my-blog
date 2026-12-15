# Review 지침 — 종목 보드 화면 (upbit-bot v2.1.0)

## 역할
Build와 분리된 검증 담당. `apps/upbit-bot/spec-board.md`(승인됨)와 직전 커밋의 구현을 대조해 검증하고 `apps/upbit-bot/review-board.md`를 작성한다.

## 수정 가능한 범위
- `apps/upbit-bot/review-board.md` 작성.
- 명백한 버그(화면 깨짐, 잘못된 값 표시, 요청 한도 위반, 접근성 결함)는 `apps/upbit-bot/` 안에서 직접 고치고 가능하면 테스트 추가. `spec*.md`·기존 `review*.md`·블로그·다른 앱·`.agents/` 수정 금지. 커밋·push 금지. 실제 api.upbit.com 호출 금지(가짜 응답 사용).

## 점검 항목
1. `npm test`, 모든 JS `node --check`, release 버전 일치(2.1.0).
2. 브라우저(Playwright, require('playwright'), chromium.launch()): 375px·768px·1280px. 종목 5개 넣은 상태에서 카드 5개 동시 실시간 갱신, 포인트·도달 강조, 보유 시 수량·평가손익, 카드 선택→패널 전환, 카드별 시작/정지, 전체 버튼, 종목 추가/삭제, 최근 매매 3건 위치, 가로 스크롤 없음, 터치 대상 ≥44px, 하단 고지 띠가 내용 가리지 않음, 다크 모드, 콘솔 오류 0.
3. 요청: 로드 시 정지 종목 캔들 예약 순서·간격 ≥10.5초, 캐시 재사용, 탭 복귀·종목 삭제 시 폭주/불필요 요청 없음, 빈 캔들 응답일 때 동작(Build가 "불러오는 중"에 머물고 15초마다 재요청한다고 보고 — 한도와 표시가 적절한지 판단, 필요하면 개선).
4. 매매 동작 회귀: 모의 체결 후 계좌 요약·카드 손익 일치, v2.0 저장값 그대로 열리는지.
5. 스크린샷(deviceScaleFactor 2): 375px 전체 보드, 1280px — `/mnt/project-files/upbit-multi/board-375.png`, `board-1280.png` (경로 끝 슬래시 규칙: 네트워크 마운트, 폴더 전체 검색 금지).

## 보고
요약, 고친 것, 남은 위험, 스크린샷 경로를 한국어로 짧게.
