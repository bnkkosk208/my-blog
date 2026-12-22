# Review 지침 — 화면에서 업비트 키 입력 (upbit-bot v2.10.0, 서버 1.4.0)

## 역할
Build와 별개로, 최신 커밋(`git show HEAD`)의 키 입력 기능을 검증하고 `apps/upbit-bot/review-key-input.md`를 쓴다. 문제가 있으면 `apps/upbit-bot/` 안에서 고친다(고친 내용은 review에 적는다).

## 기준
- 승인된 계획: `apps/upbit-bot/spec-key-input.md`(K1~K10 ★권장안). Build 지침: `.agents/upbit-bot/build-key-input.md`.

## 꼭 볼 것
1. 보안: 키 값이 어떤 응답·로그·감사 로그·에러·엔진 기록·내보내기·브라우저 저장소에도 안 남는지. 원격에서 PIN 없음/틀림/잠금, LOCAL_TOKEN이 원격에서 안 통하는지, 블로그 출처 거부, CSRF(Origin·전용 헤더), 줄바꿈·`=`·`$` 등으로 .env 다른 줄을 바꿀 수 없는지, 본문 크기·시도 제한, 실거래 실행 중 409, process.env 키일 때 409.
2. 원격 채널의 다른 .env 변경 금지(spec-remote)가 그대로인지.
3. 저장 뒤 재시작 없이 새 키가 쓰이는지(엔진 포함), 지운 뒤 키 없음 상태로 바르게 돌아가는지, .env 원자 쓰기·권한 600.
4. 기존 기능 회귀: REMOTE_ENABLED=false, 브라우저만(서버 없음)일 때 키 칸 숨김, 기존 설정 탭·백테스트.
5. 화면: Playwright로 390px 휴대폰과 1280px에서 설정 탭 키 칸(미설정·설정됨·오류) 확인, 가로 넘침·콘솔 오류 없음. 스크린샷은 `/tmp/review-keys/`.
6. 버전 표기 일관성(APP_VERSION, ?v=, package.json, 서버 VERSION·FEATURES).

## 범위·금지
`apps/upbit-bot/` 밖은 수정 금지. git commit/push 금지. 실제 업비트·카카오 요청 금지(가짜 fetch). server/.env·server/data를 만들면 끝나고 지운다. 직접 띄운 프로세스만 종료.

## 보고
review-key-input.md 요약(통과/고친 것/남은 위험), `npm test` 결과를 한국어로 짧게.
