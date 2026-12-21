# Build 지침 — 휴대폰·외부 원격 접속 (upbit-bot v2.8.0, 서버 1.3.0)

## 기준
- 계획: `apps/upbit-bot/spec-remote.md`. 사용자가 결정 1~4 모두 ★권장안 승인(Tailscale serve, 원격 위험 동작 PIN, 서버 실행 조작 전부 허용(차단 목록 제외), 로그인 최대 30일·7일 미사용 만료).
- 브랜치 `claude/project-thread-4n6r13`(PR #11) 작업 트리 위에서. 버전: 앱 2.8.0(APP_VERSION, index.html `?v=` 전부, package.json, release 테스트), 서버 1.3.0.

## 수정 범위
`apps/upbit-bot/` 안(server/, main.js, ui/, index.html, style.css, package.json, tests/, server/README.md, server/.env 예시 파일). 그 밖은 건드리지 않는다.

## 반드시 지킬 보안 원칙
- `REMOTE_ENABLED` 기본 false이면 지금과 완전히 같게 동작(회귀 테스트로 증명).
- 서버는 계속 127.0.0.1에만 바인드. 0.0.0.0 바인드 금지.
- 원격 요청은 HTTPS 원격 호스트(REMOTE_HOSTS)와 Tailscale 사용자 헤더가 있어야만 통과. 원격에서는 LOCAL_TOKEN을 받지 않음. 원격 기기 세션은 HttpOnly·Secure·SameSite=Strict 쿠키, 서버엔 해시만 저장.
- 페어링 시작은 로컬에서만. 코드 8자리·5분·1회용, 시도 제한. PIN은 해시(scrypt 등 Node 내장)로 저장.
- API 키·카카오 토큰·LOCAL_TOKEN은 어떤 응답에도 넣지 않음. `.env` 변경·실행 위치 옮기기·직접 주문 API·카카오 연결은 원격 차단. "모두 정지"는 원격에서 PIN 없이 항상 가능.
- CSRF: Origin 검사 + 전용 헤더. 보안 헤더(HSTS·CSP·frame-ancestors none 등). 감사 로그(server/data 아래, 비밀값 없음), 새 기기 등록 카카오 알림(알림 켰을 때).
- 외부 라이브러리 추가 금지(Node 내장 crypto 사용).
- Tailscale serve가 Host 헤더를 넘기는 방식은 문서에 없으니, 서버가 X-Forwarded-Host 등도 고려하되 허용 목록 외 값은 거부하게 만들고 테스트로 양쪽 모두 확인.

## 금지
git commit/push. 실제 업비트·카카오·Tailscale 요청이나 가입. server/.env·server/data 를 만들었으면 끝나고 지운다. 직접 띄운 프로세스만 pid로 종료(127.0.0.2:8899 데모 서버는 건드리지 않음).

## 확인
`npm test` 전부 통과(보안 테스트 포함: 원격 토큰 거부, 허용 외 Host 거부, Tailscale 헤더 없음 거부, 페어링 만료·재사용·시도 제한, 쿠키 속성, PIN 필요한 동작, 모두 정지 PIN 없이, 비밀값 비노출, REMOTE_ENABLED=false 회귀). Playwright로 가짜 원격 요청(헤더 주입) 상태의 휴대폰 화면 1~2장 `/tmp/build-remote/`.

## 보고
바뀐 파일, spec과 다르게 정한 점과 이유, 테스트 결과, 오라버니가 직접 할 일 요약을 한국어로 짧게.
