# Review 지침 — 종목 검색 개선 (upbit-bot v2.16.0)

## 역할
Build와 별개로 작업 트리의 변경(`git diff`, 새 파일 포함)을 검증하고 `apps/upbit-bot/review-market-search.md`(60줄 이내)를 쓴다. 문제는 `apps/upbit-bot/` 안에서 고치고 review에 적는다. server/·엔진·전략은 수정 금지.

## 기준
승인된 계획 `apps/upbit-bot/spec-market-search.md`(S1~S4 ★), Build 지침 `.agents/upbit-bot/build-market-search.md`. Build의 보고를 믿지 말고 직접 확인한다.

## 꼭 볼 것 (Playwright 실제 크롬 + 가짜 업비트 REST/WebSocket)
1. 사용자 요청 세 가지: 목록의 현재가·전일 대비 등락률, Enter(돋보기) 한 번으로 첫 결과 선택, 검색 중 안 맞는 기존 종목이 안 보이고 고른 뒤·다시 열 때 검색어가 비어 있음.
2. 한글 조합 중 Enter가 정확히 한 번 실행(CDP Input.imeSetComposition 등). 빈 검색어 Enter는 선택 안 함. 사용 중 종목은 선택 안 됨. Esc·dialog cancel은 목록만 먼저 닫음.
3. 매매 분리: 목록 시세가 app.prices/app.tickers/manager/저장소에 안 들어가고, 418·429·네트워크 실패에도 봇이 정지되지 않으며 검색은 된다.
4. 요청 수: 열고 닫기를 반복해도 규칙대로만 나가고 전략 캔들·연결보다 뒤. 실시간이 끊기면 자동 갱신 없음. 타이머 누수 없음.
5. 실행 중·잠금 때 안 열림, 다른 슬롯으로 바꿔 열 때 상태가 섞이지 않음, 원격 보기(app.remote)에서도 동작.
6. 화면: 390×844, 320×568, 1280, 라이트·다크. 가로 넘침·콘솔 오류 없음, 줄 44px 이상, 긴 이름. 키보드가 올라온 낮은 높이(390×420)에서 입력칸과 결과가 함께 보임.
7. 버전 표기 일관성, 남은 `market-select` 참조 없음.

## 스크린샷 (사용자에게 보여 줄 것, deviceScaleFactor 2)
`/mnt/project-files/upbit-search/`에 390 폭으로 `list-390.png`(전체 목록, 가격 보임), `search-390.png`("이더" 검색). 이 두 파일만 이 폴더에 쓴다.

## 금지
git commit/push, 하위 에이전트, 실제 업비트 요청. 직접 띄운 프로세스만 종료.

## 보고
통과 / 고친 것 / 남은 위험, `npm test` 결과를 한국어로 짧게.
