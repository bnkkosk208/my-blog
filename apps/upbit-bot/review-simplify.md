# Review — upbit-bot v2.3.0 (전략 간소화 · RSI 표시 · 로그 탭 · 매도 후 정지)

> 2026-12-18 · 대상: 작업 트리의 커밋 안 된 변경 전체 (spec-simplify.md + build-simplify-2.md 추가 요구)
> 결론: **통과. 고친 코드 없음.** 남은 위험은 아래 4장에 적었다.

## 1. 코드 검토
| 항목 | 결과 |
|---|---|
| 지운 전략(vb/ma/rsi) 흔적 | `isPriceBased`·`candleUnitOf`·`STRATEGY_UNITS`·`sma`·`maCross`·`rsiCross`·`vbTarget`·`STRATEGY_SHORT`·전략 라디오 리스너 모두 없음. 남은 `'vb'/'ma'/'rsi'`는 이전 알림 이름표(`REMOVED_STRATEGY_NAMES`)뿐. 모든 JS `node --check` 통과, 깨진 import 없음 (`CANDLE_UNITS`·`closedOnly`·`DEBUG`는 미리보기 백오프·백테스트·디버그에 아직 쓰임) |
| 저장값 이전 | `planStrategyMigration`이 설정·봇 상태를 복제해 바꾼다. 포지션·실현손익·계좌 상태는 그대로 두고 `running=false`로 바꾸며, `wasRunning`에서 빼고 memo에는 `enteredDay`만 남긴다. 로그는 앞에 추가하고 `maxLogs`로 자른다(기존 규칙과 같음). 멱등. 데이터 손실 경로 없음 |
| 매도 후 정지 | `doSell`이 체결 뒤 포지션이 `null`이 되고 실행 중이면 `stop('매도 완료 — 봇 정지','info')`를 부른다. 전략 익절·손절, 안전장치(`checkRisk`), 실행 중 수동 매도(`sellPosition`)가 모두 이 경로를 지난다. 전 종목 청산은 먼저 `stopAll`로 정지하므로 정지 로그가 겹치지 않는다. 현재가 없음(보류), 주문 실패(`onOrderError`), 일부만 체결되어 포지션이 남은 경우는 정지하지 않는다. `stop` → `setStatus` → 매니저 flush 순서로 `wasRunning`에서도 빠진다. 청산 전용(exitOnly) 슬롯도 같은 정지 로그 1건만 남는다 |
| 외부 데이터 | 로그 카드·배너·RSI 모두 `el(..., {text})`/`textContent`를 쓴다. 브라우저에서 `<img onerror>` 문자열이 글자로만 표시되는 것을 확인했다 |
| 업비트 요청 수 | RSI는 `cache.peek(STRATEGY_UNIT)`과 실시간 가격만 쓴다. 브라우저에서 잰 요청은 일봉 마켓당 1회와 market/all 1회뿐이고, RSI 때문에 늘어난 요청은 없다 |
| v2.2.1 `.card-top` 최소 높이 | `min-height: 86px` 유지. 보유 카드와 작은 글꼴(9px) 강제 상태 모두에서 버튼과 포인트·보유 줄이 겹치지 않는다 |

## 2. 자동 테스트
`npm test`: **125/125 통과** (simplify·log-stop 포함).

## 3. 브라우저 (Playwright · 가짜 업비트 REST/WebSocket · 실제 api.upbit.com 호출 0건)
375·1280px × 라이트·다크 4가지 조합에서 112개 확인 항목이 모두 통과했다.
- 전략 라디오 0개, "전략 · 조정 매수" 표시.
- v2.2 저장값(BTC vb 실행 중, ETH ma 보유, XRP dip) → 이전 배너에 "비트코인(KRW-BTC) 변동성 돌파, 이더리움(KRW-ETH) 이동평균 교차"가 나온다. 경고 로그는 2건이고 ETH 로그에는 보유분 문구가 붙는다. 재개 배너에는 나오지 않고 모든 카드가 정지 상태다.
- RSI: BTC는 "RSI 7.5"와 과매도 배지, ETH는 76.7로 배지가 없다. 정지 종목 XRP도 50.0이 표시된다. 봇 탭 `#bot-rsi`도 같은 값과 배지를 보인다. 상태 줄에 "조정 ·"가 없다.
- 이전된 ETH(+33.7%)를 시작하면 확인 창에 "⚠ 시작하면 바로 시장가 매도됩니다"가 나온다. 이어서 익절 매도 → "매도 완료 — 봇 정지" 순으로 진행되고 카드는 정지로, `wasRunning`은 빈 목록이 된다.
- XRP 카드에서 매수하고 "매수 후 시작"을 고른 뒤 가격을 +10%로 올리면 익절 매도 → 정지가 된다. 그 뒤 매수선 아래로 내려도 다시 사지 않는다.
- 로그 탭: 표 대신 목록이다. 값이 없는 칸의 "-"와 JSON이 나오지 않고 옛 JSON 로그도 문장으로 바뀐다. 실거래 배지는 "실거래·DRY"로 나온다. 카드 최대 높이는 375px에서 141px, 1280px에서 78px이다.
- 가로 스크롤 없음, 터치 대상 44px 미만 0개, 콘솔 오류 0건(/health 404 제외).
- 테스트 도구 메모: 실패하는 가짜 WebSocket을 쓰면 재연결이 요청 줄 차례를 계속 차지해 정지 종목의 일봉 로드가 늦어진다. 그래서 정상 동작하는 가짜 WebSocket으로 검증했다. 앱 문제가 아니다(기존 설계대로 연결도 요청 한도에 포함된다).

스크린샷(deviceScaleFactor 2): `/mnt/project-files/upbit-simplify/review-375-board.png`, `review-375-log.png`, `review-1280.png`

## 4. 남은 위험 (수정 안 함)
1. **잔량 소액(먼지) 처리**는 체결이 아니어서 포지션만 지우고 봇을 정지하지 않는다. 실거래에서 업비트 잔고가 0이라 먼지로 처리되면(사용자가 업비트에서 직접 판 경우 등) 봇이 계속 실행되어 다음 매수선에서 다시 살 수 있다. 스펙("체결되면 정지")과는 맞지만, 사용자가 이 경우에도 정지를 원하는지 확인하면 좋다.
2. `logMsgText`는 메시지 안의 평평한 `{...}` JSON을 모두 "키 값" 문장으로 바꾼다. 화면 표시만 바뀌고 저장값과 CSV는 그대로다. 옛 ma 로그는 "short 5 · long 20 · unit minutes/60"처럼 영문 키가 그대로 나온다.
3. `ui/views.js`가 `paramsText` 때문에 `lib/bot.js`를 import한다(UI가 엔진 모듈에 의존). 지금 동작에는 문제가 없다.
4. 375px 전체 페이지 스크린샷 중간에 고정 하단 바가 찍혀 있다. 전체 페이지 캡처 때문에 생긴 것이고 실제 화면 문제가 아니다.
