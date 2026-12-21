# Build 지침 — 매수 하락 기준 선택(어제 종가 / 현재가) (upbit-bot v2.9.0)

## 기준
- 계획: `apps/upbit-bot/spec-dip-base.md` — 권장안(D1 시작 시 가격 고정, D2 하루 1회 유지, D3 가정 표시 후 대략 백테스트) 사용자 승인됨. spec대로 구현.
- 사용자: 한국어, 호칭 "해둣 오라버니". 주로 휴대폰에서 설정.

## 수정 범위 (이 밖은 건드리지 않음)
- `apps/upbit-bot/` 안: lib/strategies.js, lib/bot.js, lib/slots.js, lib/backtest.js, ui/points.js, main.js, style.css, index.html, package.json, 새 tests/dip-base.test.js, 필요 시 기존 테스트 수정(버전·호환)과 README의 짧은 설명.
- `apps/upbit-bot/server/package.json` 버전을 1.3.0으로 맞춤(직전 커밋과 불일치 수정). server/engine-host.js는 테스트로 문제 확인될 때만.
- 블로그 다른 파일, server/.env, server/data/는 절대 건드리지 않음.

## 요점
- `slot.params.dip.dropBase` = 'prevClose'(기본·기존 저장값 이전) | 'start'.
- 'start'면 엔진 `memo.anchor` = 시작 후 처음 받은 가격. 모든 stop 경로에서 지우고, 재개(새로고침·서버 재시작)·날짜 변경에는 유지.
- 하루 1회(enteredDay) 유지, 바로매수는 영향 없음.
- 설정 창 [어제 종가][현재가] 세그먼트(실행 중 잠금, 44px 이상 터치 영역), 정지 중 현재가 선택 시 매수가(원) 칸을 실시간 가격으로 미리 계산 + 안내 줄.
- 카드: 실행 중 "매수선(시작가)", 정지 중 현재가 기준이면 "시작하면 현재가 −N%".
- paramsText/로그에서 dropBase를 "기준 시작가/어제 종가"처럼 읽히게.
- 백테스트: 'start'면 "매도 다음 날 09:00 재시작" 가정으로 계산, 결과 위에 가정 문구.
- APP_VERSION·package.json·importmap ?v=·release 테스트를 2.9.0으로 일치.

## 금지
git commit/push, 실제 api.upbit.com·카카오 요청.

## 확인
`npm test` 전부 통과, 바뀐 js `node --check`. Playwright(require('playwright'), 미리 설치됨)로 가짜 응답 화면을 127.0.0.2로 띄워(127.0.0.1은 로컬 서버 취급) 현재가 기준 선택→▶→매수선 표시 확인, 390px 가로 스크롤 0, 콘솔 오류 0. 스크린샷(deviceScaleFactor 1) `/tmp/build-dip/`.

## 보고
바뀐 파일, spec과 다르게 정한 점과 이유, 테스트 결과를 한국어로 짧게.
