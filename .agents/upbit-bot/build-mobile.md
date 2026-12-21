# Build 지침 — 모바일 기준 레이아웃 (upbit-bot v2.7.0)

## 기준
- 계획: `apps/upbit-bot/spec-mobile.md`. 사용자가 결정 D1~D4 모두 ★권장안 승인(PC는 지금처럼 여러 칸, 휴대폰 하단 바 A안, 계좌는 매번 접힌 채 시작, 키보드 열리면 아래 버튼 줄 숨김).
- 브랜치 `claude/project-thread-4n6r13`(PR #11) 작업 트리 위에서. 버전 v2.7.0: APP_VERSION, index.html `?v=` 전부, package.json, release 관련 테스트 모두 일치.

## 수정 범위
`apps/upbit-bot/` 안의 index.html, style.css, main.js, ui/*.js(필요한 것), package.json, tests/(새 tests/mobile.test.js 포함). 그 밖은 건드리지 않는다. 블로그 루트 index.html도 건드리지 않는다.

## 지켜야 할 것
- 기존 기능·id·확인 대화상자·실거래 게이트·로컬 서버 화면·Web Locks·종목 최대 수 유지. 하단 바 버튼은 기존 버튼을 대신 누르는 방식(spec대로).
- 위험 고지 문구는 항상 보이게 유지. 전 종목 청산은 하단 바에 넣지 않음.
- 브라우저 업비트 요청 수를 늘리지 않음. 외부 라이브러리 금지.
- 블로그 iframe(높이 720)에서도 깨지지 않게.
- git commit/push 금지. 실제 업비트·카카오 요청 금지. server/.env·server/data/ 만들면 지움. 직접 띄운 프로세스는 pid로만 종료.

## 확인
`npm test` 전부 통과, `node --check`. Playwright(설치됨)로 http://127.0.0.2 호스트(가짜 시세; 데모 서버가 /home/user/upbit-demo 를 127.0.0.2:8899 로 서빙 중이지만 그건 옛 빌드이므로, apps/upbit-bot 을 다른 포트로 직접 서빙해서 가짜 응답을 넣어 확인)에서 390×844·360×740·1280×800 스크린샷, 첫 카드 위치, 가로 스크롤 0, 콘솔 오류 0. 스크린샷은 `/tmp/build-mobile/`.

## 보고
바뀐 파일, spec과 다르게 정한 점과 이유, 테스트 결과, 스크린샷 경로를 한국어로 짧게.
