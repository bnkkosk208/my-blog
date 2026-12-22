# Build 지침 — 화면에서 업비트 키 입력 (upbit-bot v2.10.0, 서버 1.4.0)

## 기준
- 계획: `apps/upbit-bot/spec-key-input.md`. 2026-12-22 사용자가 K1~K10 모두 ★권장안 승인. 계획서대로 구현하고, 다르게 정한 점은 보고에 이유와 함께 적는다.
- 브랜치 `claude/project-thread-ivxtl7` 작업 트리(최신 main 위) 그대로에서 작업. 버전: 앱 2.10.0(APP_VERSION, index.html `?v=` 전부, package.json, release 테스트에 있으면 거기도), 서버 1.4.0, FEATURES에 'keys'.
- 계획서가 짚은 기존 코드 문제 세 가지(엔진 serverInfo 복사본, loadEnv의 process.env 우선, setEnvValue 비원자 쓰기)를 함께 해결한다.

## 수정 범위
`apps/upbit-bot/` 안(server/, main.js, ui/, lib/ 필요 시, index.html, style.css, package.json, tests/, server/README.md, server/.env.example). 그 밖(블로그, 다른 앱, .agents, /mnt/project-files)은 건드리지 않는다.

## 반드시 지킬 보안 원칙
- 키는 쓰기 전용: 어떤 응답·로그·에러·감사 로그·엔진 기록·내보내기에도 키 값이 나오지 않는다(상태 API는 Access Key 끝 4자리와 Secret "설정됨"만). 테스트로 증명.
- 원격 채널: REMOTE_PIN 필수, 기존 PIN 확인·잠금 재사용. PIN 미설정이면 거부. 로컬 채널: LOCAL_TOKEN + PIN(설정돼 있으면). 블로그 출처(ALLOWED_PAGES_ORIGIN) 요청은 거부.
- 키 형식: 영문·숫자만, 20~100자, 본문 1KB 제한. 줄바꿈으로 다른 .env 줄을 끼워 넣을 수 없음을 테스트.
- `.env` 쓰기는 두 키 이름이 코드에 고정된 전용 함수로만, 임시 파일 → rename, 권한 600. 원격 채널의 다른 .env 변경 금지는 그대로.
- 실거래로 봇이 돌고 있으면 변경·삭제 409. 10분 5회 제한. 키 변경·삭제 시 카카오 알림(연결 시, 키 값·끝자리 없음).
- 외부 라이브러리 추가 금지.

## 금지
git commit/push. 실제 업비트·카카오 요청(테스트는 가짜 fetch). server/.env·server/data를 만들었으면 끝나고 지운다. 직접 띄운 프로세스만 pid로 종료.

## 확인
`npm test` 전부 통과(새 테스트 포함). Playwright로 휴대폰(390px) 설정 탭의 키 칸 화면(미설정·설정됨) 스크린샷을 `/tmp/build-keys/`에 저장. 브라우저만 쓸 때(서버 없음) 키 칸이 숨는지 확인.

## 보고
바뀐 파일, 계획과 다르게 정한 점과 이유, 테스트 결과, 오라버니가 직접 할 일을 한국어로 짧게.
