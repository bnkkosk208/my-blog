# Review 지침 — upbit-bot v2.8.0 원격 접속 (서버 1.3.0) · 보안 중심

## 대상
작업 트리의 커밋 안 된 변경 전부. 계획 `apps/upbit-bot/spec-remote.md`(결정 1~4 ★권장안 승인). 새 파일 server/devices.js, ui/remote-access.js, tests/remote-access.test.js.

## 확인할 것 (적대적으로 본다)
1. 서버가 127.0.0.1에만 바인드. REMOTE_ENABLED=false면 v2.7과 동작 동일.
2. 원격 판정 우회 시도: Host/X-Forwarded-Host/X-Forwarded-Proto 위조, 대소문자·포트·후행 점, Tailscale 신원 헤더 위조(로컬 프로세스가 127.0.0.1로 직접 헤더를 붙여 보내는 경우 포함 — 이 위험과 완화가 적절한지 판단), 허용 로그인 불일치.
3. 인증: 원격에서 LOCAL_TOKEN 거부, 페어링(로컬에서만 시작, 8자리·5분·1회·시도 제한), 쿠키 속성, 세션 만료(30일/7일 미사용), 해시 저장, 기기 해제. 타이밍 안전 비교.
4. PIN: 필요한 동작 목록이 계획과 일치, 해시 저장, 잠금, "모두 정지"는 PIN 없이.
5. 원격 차단 목록(.env 변경·실행 위치 옮기기·직접 주문 API·카카오 연결·비밀값 조회)이 모든 라우트에서 빠짐없이 막히는지 라우트 표를 직접 대조.
6. CSRF(Origin+전용 헤더), 보안 헤더·CSP 해시, 응답·로그·감사 로그·에러 메시지에 비밀값(API 키, 카카오 토큰, LOCAL_TOKEN, PIN, 세션 원문) 없음.
7. 화면: 휴대폰 375px 원격 화면(가짜 헤더 주입)에서 등록·모의 시작/정지·모두 정지·PIN 대화상자, 콘솔 오류 0. 로컬 PC 화면(원격 꺼짐/켜짐) 회귀 없음. 데모(서버 없음) 화면 회귀 없음.
8. README ⑬ 안내가 비개발자에게 정확하고 안전한지(Funnel 금지, PIN, 해제 방법). 버전 일치(앱 2.8.0, 서버 1.3.0).

## 규칙
문제는 고치고 테스트를 더한다(수정 범위 apps/upbit-bot 안). 결과 `apps/upbit-bot/review-remote.md`. git commit/push 금지. 실제 업비트·카카오·Tailscale 요청 금지. server/.env·server/data 만들면 지움. 직접 띄운 프로세스만 pid로 종료(127.0.0.2:8899 데모 서버는 건드리지 않음). 스크린샷(375px, deviceScaleFactor 2) `remote-pair.png`, `remote-main.png`를 `/mnt/project-files/upbit-remote/`에(네트워크 마운트: 경로 끝 슬래시, 폴더 전체 검색 금지, 10초 뒤 다시 읽어 확인).

## 보고
요약, 발견·수정한 보안 문제(심각도), 남은 위험, npm test 결과, 스크린샷 경로를 한국어로 짧게.
