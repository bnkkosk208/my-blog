# 03호 Build 지침 — 이탈 신호 자동 매도, 이더리움 한 종목 (v0.3.0)

`apps/upbit-bot-03/spec.md` 10장만 구현한다(앞 장과 다르면 10장 우선). 고칠 곳은 `apps/upbit-bot-03/` 안. spec·review.md는 고치지 않는다. 01·02호와 블로그 `index.html`은 건드리지 않는다.
- 볼 곳: `lib/strategies.js`(신호·판단), `lib/bot.js`(판단 순서·매도·주문 재확인·직접 매수·알림), `lib/bot-manager.js`(손실 한도), `lib/slots.js`(시작 종목), `lib/notify-format.js`, `ui/notify.js`, `ui/points.js`, `ui/slots.js`, `main.js`(확인 창·설정 창), `server/engine-host.js`·`server/server.js`·`server/.env.example`·`server/report.js`, `lib/backtest.js`, `quickstart.html`·`DISCLAIMER.md`·`server/README.md`. `grep`으로 "팔지 않"·"일째"·"직접 팔"을 찾아 남은 옛 문구가 없게 한다.
- 매도는 익절과 같은 경로를 쓴다. 새 주문 경로를 만들지 않는다.
- 옛 저장 상태(v0.1.0, v0.2.0)를 읽어도 깨지지 않고, 저장된 종목은 그대로 둔다.
- 버전 0.3.0(0.2.0 때 바꾼 곳 모두).
- 시험(새 규칙과 어긋나는 옛 시험은 새 규칙에 맞게 고치고, 이유를 보고에 적는다. 다른 시험은 빼거나 약하게 하지 않는다): 신호 확정 → 전량 매도 1건, 9시에 꺼져 있다 켜짐, 봉 지연·자료 없음이면 0건, "이탈 주의" 0건, 주문 실패 후 재시도, 응답 없는 주문 뒤 이중 매도 0건, 익절과 동시, 5,000원 미만, 정지 종목 0건, 손실 한도·횟수 한도 중에도 매도, 신호 중 직접 매수 거부(화면·서버 경로 모두), 매도 뒤 정지하지 않고 해제되면 새 사이클, 알림 한 번, 새 시작은 ETH 하나, 저장된 BTC·ETH 유지.
- 장기 검산: `/home/user/bt3/data/ETH_{A,B}.npy`와 봇의 판단 코드로 `/home/user/bt3/eth_only.py`와 견준다(전에 build-2에서 한 방식이 `.agents/upbit-bot-03/build-2.md`에 있으면 따른다). 목표 A +2229%(53), B +113%(35), 몇 % 안의 차이는 이유를 적는다.
- 실패한 시험만 다시 돌리고 마지막에 전체 한 번.
- 화면(375px, deviceScaleFactor 2, 가짜 시세): 이탈 매도가 끝난 ETH 카드를 `/mnt/project-files/upbit-bot-03/03호-이탈-자동매도-화면.png`로 저장.
- 하위 에이전트·커밋·사용자 메시지·실제 주문·알림 전송 금지. 보고 15줄 이내.
