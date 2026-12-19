# Review 지침 — upbit-bot v2.6.0 (봇 탭 제거, 종목 카드 ⚙ 설정 창·매도 버튼)

## 대상
작업 트리의 커밋 안 된 변경(`git diff`, 새 파일 ui/slot-dialog.js, tests/cards.test.js). 계획: `apps/upbit-bot/spec-card-actions.md`(결정 1~4 ★권장안 승인). Build 보고의 "계획과 다른 점" 4가지(시작 확인 직후 창 닫기, 설정 오류 배지는 마켓 있는 종목만, 삭제 버튼 빨간 테두리·초기 포커스, 정지 뒤 포커스 이동)도 타당한지 본다.

## 확인할 것
1. 기존 동작 회귀 없음: 실행 중 수정 제한, 조작 잠금, 매도·삭제 확인, 실거래 게이트, 종목 최대 수(브라우저 5/서버 10), Web Locks 단일 탭, 매도 후 자동 정지, 카카오 알림 영역, 백테스트가 선택 종목을 따름, 로그 탭 종목 필터.
2. **로컬 서버(원격 보기) 화면**과 **다른 탭이 실행 중인 보기 전용 상태**를 브라우저로 직접 확인(Build가 못 함). 로컬 서버는 apps/upbit-bot/server를 가짜 업비트로 띄워(이전 review-bg.md·review-slots-card.md의 방식 참고) 127.0.0.1에서 연다. 서버 없는 화면은 127.0.0.2.
3. 설정 창 접근성: 포커스 이동·Esc·포커스 복귀·스크린리더 이름, 확인 창이 설정 창 위에 뜨는지.
4. 375·1280px, 라이트·다크: 가로 스크롤 0, 버튼 44px, 카드 버튼 겹침 0, 하단 시트가 화면을 넘지 않음(입력 시 키보드 공간 포함 생각), 콘솔 오류 0.
5. 브라우저 업비트 요청 수가 늘지 않음.
6. 버전 일치(APP_VERSION, ?v=, package.json, release 테스트).

## 규칙
문제는 고치고 테스트를 더한다(수정 범위: apps/upbit-bot 안). `apps/upbit-bot/review-card-actions.md`에 결과를 쓴다. git commit/push 금지. 실제 업비트·카카오 요청 금지. server/.env·server/data/는 만들었으면 지운다. 직접 띄운 프로세스는 pid로만 종료.
스크린샷(375px, deviceScaleFactor 2)을 `/mnt/project-files/upbit-card/`에 `review-375-card.png`, `review-375-dialog.png`로 저장(네트워크 마운트: 경로 끝 슬래시, 폴더 전체 검색 금지).

## 보고
요약, 고친 것, 남은 위험, npm test 결과, 스크린샷 경로를 한국어로 짧게.
