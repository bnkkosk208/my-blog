# 04호 v0.4.0 구현(Build) 지침: 목표가 60%
- 할 일: `apps/upbit-bot-04/spec.md` **11장**. 작은 변경이다. `lib/strategies.js`의 `targetPrice`, `checkDay`, `STRATEGY.desc`, `RULES`부터 본다.
- 범위: `apps/upbit-bot-04/` 안만. `spec.md`, `review.md`는 고치지 않는다. 다른 폴더, 커밋, 푸시, 실제 주문·알림, 하위 에이전트, 사용자 메시지 금지.
- 버전 0.4.0(표시하는 곳 전부). 옛 목표가 설명이 화면·README·quickstart·면책·시험 이름에 남지 않게 `grep`으로 본다. `preview.png`는 화면의 목표가 숫자가 달라지면 다시 찍는다.
- 장기 검산: `/home/user/w4/data/{BTC,ETH}.npy`를 임시 폴더에서 바꿔 `runBacktest`로 11장 표와 비교한다(기준 계산 `/home/user/w4/src/s5/h4.py`). 앱은 수수료 0.05%+체결 차이 0.05%라 본전 근처 거래 1~2번은 다를 수 있다. 다르면 까닭을 확인한다.
- 시험은 `ls tests/*.test.js | xargs -P 4 -n 4 node --test --test-reporter=tap`(실패한 것만 다시, 마지막에 전체 한 번).
- 보고 10줄 이내.
