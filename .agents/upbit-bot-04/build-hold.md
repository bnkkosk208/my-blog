# 04호 v0.3.0 구현(Build) 지침: 이익이면 하루 더
- 할 일: `apps/upbit-bot-04/spec.md` **10장**. 6·9장과 `review.md`의 v0.2.0 절을 먼저 읽는다.
- 범위: `apps/upbit-bot-04/` 안만. `spec.md`는 고치지 않는다. 다른 봇 폴더, 커밋, 푸시, 실제 주문·알림, 하위 에이전트, 사용자 메시지 금지.
- 지금 실거래로 돌고 있는 봇의 파는 규칙이다. 판단은 `lib/strategies.js`의 순수 함수 하나로 두고 엔진·화면·알림·백테스트가 같이 쓴다. 볼 곳: `dayOver`, `daySellAt`, `sellKind`, `decide`, `dayView`, `lib/bot.js`, `lib/bot-manager.js`(`dayOver` 쓰는 곳, 몫 정하기), `lib/backtest.js:113`, `lib/candle-cache.js`, `ui/points.js`, `lib/notify-format.js`, `server/report.js`.
- "산 날보다 뒤면 판다"를 전제로 한 곳을 모두 찾는다(몫 정하기가 보유 매도를 기다리다 막히지 않는지, 재시작 확인, 저장 값 검사, 화면의 남은 시간 등).
- 버전 0.3.0(표시하는 곳 전부). 옛 규칙 문구가 남지 않았는지 `grep`으로 확인한다. `preview.png`는 카드 글자가 달라졌으면 다시 찍는다.
- 장기 검산: 시세 `/home/user/w4/data/{BTC,ETH}.npy`(읽는 법 `/home/user/w4/src/s5/g3.py`, 기준 계산 `/home/user/w4/src/s5/h3.py`)를 임시 폴더에서 JSON으로 바꿔 앱의 `runBacktest`로 10장 표와 비교한다. 저장소에는 시세를 넣지 않는다.
- 10장 필수 시험을 모두 더한다. 옛 규칙을 전제한 시험은 새 규칙에 맞게 고치되, 까닭 없이 지우지 않는다.
- 시험: `ls tests/*.test.js | xargs -P 4 -n 4 node --test --test-reporter=tap`(실패한 것만 다시, 마지막에 전체 한 번).
- 보고 15줄 이내: 시험 수, 검산 결과, spec과 다른 점, 남은 위험.
