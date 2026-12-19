# Build 지침 — 봇 탭 메뉴를 종목 카드로 (upbit-bot v2.6.0)

## 기준
- 계획: `apps/upbit-bot/spec-card-actions.md` — 사용자가 결정 항목 1~4 모두 ★권장안 승인(설정 창/하단 시트, 창 안 안전장치 항상 펼침, 매도는 카드·삭제는 창 안, v2.6.0).
- 단, PR은 기존 브랜치 `claude/project-thread-4n6r13`(PR #11) 위에 그대로 쌓는다(브랜치 규칙). 버전은 v2.6.0으로 올린다: APP_VERSION, index.html의 `?v=`, package.json, release 테스트 등 버전이 적힌 곳 모두 일치.

## 수정 범위
`apps/upbit-bot/` 안의 index.html, main.js, style.css, ui/slots.js, 새 ui/slot-dialog.js, package.json, tests/ (spec 7·8절). 블로그 루트 index.html의 업비트 카드 설명은 "봇 탭" 표현이 있으면 맞게 한 줄 고쳐도 된다. 그 밖의 파일은 건드리지 않는다.

## 지켜야 할 것
- 기존 동작 유지: 실행 중 수정 제한, 조작 잠금, 확인 대화상자(매도·삭제), 실거래 게이트, 로컬 서버 실행(remote) 모드, 종목 최대 수(브라우저 5/서버 10), Web Locks 단일 탭 실행.
- 폼 요소 id는 바꾸지 않고 옮긴다(spec 권장).
- 대화상자: 열 때 포커스 이동, Esc로 닫기, 닫으면 ⚙ 버튼으로 포커스 복귀. 375px에서 가로 스크롤 0, 버튼 44px.
- 브라우저 업비트 요청 수를 늘리지 않는다(Origin 10초 1회 한도).
- 외부 라이브러리 추가 금지.
- git commit/push 하지 않는다. 실제 api.upbit.com·카카오 요청 금지. server/.env, server/data/ 만들면 지운다.

## 확인
`npm test` 전부 통과, 수정한 JS `node --check`. Playwright(require('playwright'), 설치됨)로 서버 없는 화면(호스트 127.0.0.2, 가짜 시세)에서 ⚙ 열기·값 수정·시작/정지·바로매수 후 카드 매도·삭제까지 한 번, 콘솔 오류 0, 375px 스크린샷 1~2장 `/tmp/build-card/`.

## 보고
바뀐 파일, spec과 다르게 정한 점과 이유, 테스트 결과를 한국어로 짧게.
