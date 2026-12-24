# 03호 Build 2 지침 — 화면·알림·백테스트 (spec 8장의 3·4단계)

`apps/upbit-bot-03/spec.md`(승인됨)의 3·4·7장과 5장의 남은 행을 구현한다. Build 1이 규칙과 상태를 이미 넣어 두었다.

- 수정 범위: `apps/upbit-bot-03/`만(`spec.md`는 7장 표의 숫자만 고칠 수 있음). 01·02호와 블로그 파일은 고치지 않는다.
- 카드는 `/mnt/project-files/upbit-bot-03/03호-화면-시안.png`(사용자가 승인한 시안)와 같게: 신호 줄, `12/40회`와 40칸 막대, 쓴 돈/남은 돈, 평균 매입가/익절가, 다음 매수, 평가·손익, 신호 때 빨간 테두리와 강조된 [매도]. 색은 보라 계열(#6d3fc0 근처), 어두운 테마도 맞춘다. 시안의 원본은 `/home/user/mock/m.py`.
- 3장 상태표 10줄의 문구를 전부 구현하고 각각 시험한다. 375px에서 글자가 잘리거나 겹치지 않게 한다.
- 4장 카톡 알림: 하루 봉 하나에 신호 알림 한 번, 재시작해도 겹치지 않음. 자동 매수는 보내지 않는다. 아침 요약에 회차·신호 추가.
- 백테스트는 봇과 같은 판단 함수로 15분봉을 쓴다. 손으로 계산한 작은 예로 확인한다. 장기 검산: `/home/user/bt3/data/{BTC,ETH}_{A,B}.npy`(업비트 3분봉: 초,시,고,저,종)를 15분봉으로 묶어 봇 판단 함수로 돌리고 7장 첫 행(-8%/92%, +98%/61%)과 비교한다. 이 검산용 스크립트는 저장소에 넣지 않는다. 크게 다르면 원인을 찾아 보고한다.
- 설정 창·도움말(`quickstart.html`, `server/README.md`, `index.html`)의 02호 전략 설명을 03호로 바꾼다. "수익 보장 없음"과 "직접 팔지 않으면 손실을 막는 장치가 없음"을 설정 창에 보이게 한다.
- 브라우저 확인은 설치된 Playwright로(375px, 1280px, 밝은/어두운 테마). 사용자에게 보일 375px 화면 하나를 deviceScaleFactor 2로 `/mnt/project-files/upbit-bot-03/03호-실제-화면.png`에 저장한다.
- 시험을 건너뛰거나 약하게 만들지 않는다. 실패한 것만 다시 돌리고 마지막에 전체를 한 번 돌린다.
- 하위 에이전트 금지, 커밋 금지, 사용자에게 메시지 금지, 실제 주문·알림 전송 금지.

보고(20줄 이내): 시험 결과, 장기 검산 값, spec과 다르게 한 점, 남은 문제.

## Build 1에서 넘어온 것
- `slots[id].state.cycle` {no,budget,unit,splits,lastBar,doneNotified}, `.state.signal` {on,since,day,ma,close,maDays}, `.state.buyBlock`
- `slots[id].lastResult.indicators`: signal('on'|'caution'|'off'|null), signalSince, releasing, ma, maGap, cycleNo, round, splits, done, spent, left, unit, budget, wait('nodata'|'signal'|'poor'|'done'|'caution'|''), nextBuyAt, nextBuyKrw, avgPrice, takeLine, takeGap. 판단 시점 값이라 매수 직후 이전 회차가 남는다 → 화면에서는 매수 직후에도 맞게 보이게 한다.
- `account.guard.tripped` {at,reason}, 해제 `POST /api/engine/guard/release`
- 로그 항목 `notice` = signal-on | signal-off | take-profit | splits-done, 손실 한도는 `halt` 이벤트(`all:true`)
- 신호 중 직접 매수는 `needAck:true`로 거절되고 `ackSignal:true`면 산다(확인 창 필요, `main.js`는 임시)
- 남은 일: 카드·상태표, 확인 창, `notice`를 카톡으로, 아침 요약, 백테스트(`lib/backtest.js` 새로), 설정 창 경고, 안 쓰는 `buyHitNote` 정리
