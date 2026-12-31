# 04호 v0.5.0 구현(Build) 지침: 바로 매수
- 할 일: `apps/upbit-bot-04/spec.md` **12장**. 6·9·10·11장을 먼저 읽는다. 진짜 돈이 나가는 주문이다.
- 범위: `apps/upbit-bot-04/` 안만. `spec.md`, `review.md`는 고치지 않는다. 다른 폴더, 커밋, 푸시, 실제 주문·알림, 하위 에이전트, 사용자 메시지 금지.
- 볼 곳: `lib/bot.js`의 자동 매수 흐름과 `doSell('manual')`(922 근처), `lib/bot-manager.js:588`, `server/engine-host.js`·`server/server.js`의 직접 매도 요청과 원격 PIN 처리(바로 매수도 같은 보호를 받게 한다), `main.js`, `ui/points.js`, `ui/remote.js`, `lib/notify-format.js`, `ui/notify.js`. 03호의 `ui/manual-buy.js`는 참고만 하고, 필요한 것만 짧게 새로 쓴다.
- 살 수 있는지와 까닭은 순수 함수 하나로 두고 화면·엔진·서버가 같이 쓴다. 자동 매수의 주문 코드를 복사하지 말고 같이 쓰게 한다.
- 375px에서 [바로 매수]가 [정지]·[설정]과 헷갈리거나 잘못 눌리지 않게 놓는다. 버전 0.5.0(표시하는 곳 전부), README에 동작과 막는 때를 적는다. 화면이 달라졌으면 `preview.png`를 다시 찍는다.
- 시험은 `ls tests/*.test.js | xargs -P 4 -n 4 node --test --test-reporter=tap`(실패한 것만 다시, 마지막에 전체 한 번). 12장 필수 시험을 모두 더한다.
- 보고 12줄 이내: 시험 수, spec과 다른 점, 남은 위험.
