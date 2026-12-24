# 03호 Build 지침 — 이탈 신호 다음 날 판단 (v0.2.0)

`apps/upbit-bot-03/spec.md` 9장만 구현한다. `apps/upbit-bot-03/` 안에서만 고치고 spec은 고치지 않는다. 매매 규칙(매수·익절·매도 없음)은 바꾸지 않는다.
- 볼 곳: `lib/strategies.js:155-225`(신호), `lib/bot.js:455-480`(알림), `lib/notify-format.js:135-150`, `ui/points.js:35-60`(신호 줄), `ui/slots.js`(강조), `main.js:1700-1710`, 아침 요약, `quickstart.html`·`server/README.md`의 신호 설명. 필요한 부분만 읽는다.
- 예전 저장 상태(일째 정보 없음)를 읽어도 깨지지 않게 한다.
- 버전 0.2.0(`main.js` `APP_VERSION`, `index.html`의 `?v=`, `package.json` 두 곳, `tests/release.test.js` 기준).
- 시험: 1일째/2일째/3일째, 해제 뒤 다시 발생하면 1일째, 재시작·며칠 꺼짐, 미보유, 알림 한 번, 신호 중 매도 주문 0건, 375px 글자 잘림 없음(기존 화면 시험 방식). 실패한 것만 다시 돌리고 마지막에 전체 한 번.
- 2일째 화면(375px, deviceScaleFactor 2)을 `/mnt/project-files/upbit-bot-03/03호-다음날-판단-화면.png`로 저장.
- 하위 에이전트·커밋·사용자 메시지·실제 주문·알림 전송 금지. 보고는 10줄 이내.
