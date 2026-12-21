# Review 지침 — upbit-bot v2.9.0 (매수 하락 기준: 어제 종가 / 현재가)

## 대상
작업 트리의 커밋 안 된 변경(apps/upbit-bot/). 계획 `apps/upbit-bot/spec-dip-base.md`(권장안 승인됨). Build가 spec과 다르게 정한 점: 서버 package 1.3.0, "모두 정지"에서도 기준가 삭제(엔진이 start 후 정지 상태 감지), 재개 목록 밖 시작·재개 배너 닫기 시 기준가 삭제, "기준가 대기" 문구, engine-host 미변경, 백테스트 가정 문구를 main.js에서 붙임.

## 확인할 것
1. 동작: 'start' 기준에서 기준가가 ▶ 뒤 첫 가격으로 잡히는지, 모든 정지 경로(사용자 정지, 매도 후 자동 정지, 오류·한도 정지, 모두 정지, 전 종목 청산)에서 지워지는지, 새로고침·서버 재시작 재개와 날짜 변경에는 유지되는지. 하루 1회 규칙, 바로매수 무영향.
2. 호환: 기존 저장값(dropBase 없음, v1 슬롯)이 'prevClose'로 이전되고 동작이 그대로인지. 서버 engine.json 옛 상태 로드.
3. 화면: 390×844(iPhone 기기 에뮬레이션), 360×740, 1280×800, 라이트·다크. 세그먼트 터치 영역, 실행 중 잠금, 카드 문구, 가로 스크롤 0, 콘솔 오류 0. 서버 없는 화면은 127.0.0.2로 열 것.
4. 백테스트 'start' 계산과 가정 문구.
5. 코드: 버그, 경쟁 상태, 버전 일치(APP_VERSION·package.json·?v=·release 테스트), server/.env·server/data/ 미변경.

## 수정 범위
문제가 있으면 apps/upbit-bot/ 안에서 고친다(블로그 다른 파일 금지). git commit/push 금지. 실제 api.upbit.com·카카오 요청 금지.

## 산출
- `apps/upbit-bot/review-dip-base.md`(한국어): 확인 항목, 결과, 고친 것, 남은 위험.
- `npm test` 전부 통과.
- 스크린샷(deviceScaleFactor 1) 2~3장을 `/mnt/project-files/upbit-card/`에 `dip-390-select.png`, `dip-390-running.png` 이름으로 (네트워크 마운트: 경로 끝 슬래시, 폴더 전체 검색 금지, 쓴 뒤 10초 뒤 다시 확인).

## 보고
요약, 고친 것(파일별), 남은 위험, npm test 결과, 스크린샷 경로를 한국어로 짧게.
