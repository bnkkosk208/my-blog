# Build 지침 — 종목 검색 개선 (upbit-bot v2.16.0)

## 기준
- 계획: `apps/upbit-bot/spec-market-search.md`. 2026-12-23 사용자가 S1~S4 모두 ★권장안을 승인했다. 계획대로 구현하고 다르게 정한 점은 이유와 함께 보고한다.
- 지금 브랜치의 작업 트리에서 작업한다. 앱 버전 2.16.0(계획 5장의 표기 위치 전부), 서버 버전은 그대로.

## 수정 범위
`apps/upbit-bot/`의 `ui/market-picker.js`(새), `main.js`, `index.html`, `style.css`, `ui/slot-dialog.js`, `lib/upbit-public.js`, `package.json`, `tests/`. 그 밖(server/, 엔진·전략, 블로그, .agents, /mnt/project-files)은 건드리지 않는다.

## 반드시 지킬 것
- 목록 시세는 표시 전용: app.prices/app.tickers/manager/저장소에 넣지 않고, 실패해도 onDataError()를 부르지 않는다. 테스트로 증명.
- 종목마다 요청 금지. 목록 시세는 1건, 계획의 간격·우선순위·쉬는 규칙대로.
- changeMarket()의 규칙·저장·동기화는 그대로.
- 외부 라이브러리 금지. 외부 글자는 textContent로만. 기존 코드 스타일과 한국어 주석 유지.

## 금지
git commit/push, 하위 에이전트, 실제 업비트 요청(가짜 응답 사용). 직접 띄운 프로세스만 종료하고, server/.env·server/data를 만들었으면 지운다.

## 확인
`apps/upbit-bot`에서 `npm test`(실패하면 실패한 것만 다시). Playwright(설치돼 있음, `require('playwright')`)로 가짜 업비트 응답을 넣고 390×844에서 전체 목록·"이더" 검색·초성 검색·고른 뒤 화면을 확인, `/tmp/build-search/`에 저장.

## 보고
바뀐 파일, 계획과 다른 점과 이유, 테스트 결과, 남은 걱정을 한국어로 짧게.
