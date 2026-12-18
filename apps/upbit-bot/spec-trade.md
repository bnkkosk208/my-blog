# 매수가 입력 · 즉시 매수 · 추가 매수 계획 (upbit-bot v2.2.0)

> 작성 2026-12-18 · 상태: 승인됨(2026-12-18, 권장안 T1~T7 ★) · 기준: v2.1.0(main)

사용자 요청: "가격 입력도 가능하게, 가격입력시 매수하락폭과 연동 되게, 그리고 현재가격으로 바로 매수하기 기능도 추가해라, 추가 매수도 가능하게."

## 1. 개요와 바뀌는 점
| 기능 | 요약 |
|---|---|
| 매수가 입력(조정 매수) | "매수 하락폭(%)" 옆에 "매수가(원)" 칸. 둘 중 하나를 고치면 다른 칸이 바뀐다. 기준은 이미 받은 일봉의 전일 종가. **저장·판정은 하락폭(%)** 그대로(결정 T1) |
| 즉시 매수 | 봇 탭 "이 종목 보유" 영역과 종목 카드에 "매수" 버튼. 확인 대화상자에서 금액을 정하면 현재가 시장가로 매수. 정지·실행 중 모두 가능 |
| 추가 매수 | 보유 중이면 같은 버튼이 "추가 매수". 체결분을 기존 포지션에 합침(가중 평균가). 익절·손절선이 새 평균가 기준으로 바뀜. 카드·보유 표에 "n회 매수" |
| 그대로 두는 것 | 전략 자동 매수의 "보유 중이면 매수 안 함", 백테스트, 업비트 요청 수(새 공개 API 요청 0건), 서버 코드, 저장 형식 버전 |

```
[모바일 375px · 봇 탭]                      [종목 카드 375px]
┌ 종목 설정 · 비트코인 KRW-BTC ───┐        ┌ 비트코인 BTC          [▶] ┐ ← 기존 토글 44px
│ 전략 (●조정 ○돌파 ○이평 ○RSI)  │        │ 89,000,000원 ▼1.2%   [매수]│ ← 신규 44px(보유 시 "추가")
│ 매수 하락폭(%) (1~50)           │        │ 조정 · 정지 · 보유 · 감시 안 함│
│ [ 2.23        ]                 │        │ 익절 88,666,667  −0.4%      │
│ 매수가(원) · 전일 종가 90,000,000│        │ 보유 0.00225 BTC · 2회 매수  │
│ [ 87,993,000  ]                 │        │ −190 (−0.10%)               │
│ 내일은 전일 종가가 바뀌어        │        └────────────────────────┘
│ 매수가도 바뀝니다.              │
│ 익절 상승폭 / 손절 하락폭 ...    │        [매수 대화상자 375px, 한 열]
├ [▶ 이 종목 시작] [■ 정지] ───────┤        │ 비트코인 KRW-BTC 매수(모의)  │
├ 상태 · 지표 줄 ────────────────┤        │ 현재가 89,000,000원(실시간)   │
├ 이 종목 보유 (표: 수량·평단·      │        │ 주문금액 [ 100,000 ] 원       │
│  매수 횟수·평가손익…)           │        │ 예상 0.00112359 BTC · 수수료 50│
│ [지금 매수][보유분 시장가 매도]  │        │ 매수 후 평단·익절·손절(추가 시)│
└───────────────────────────────┘        │ 가능 KRW · 1회 최대 · 오늘 n/20회│
                                          │ ☑ 매수 후 이 종목 봇 시작      │
                                          │ [취소]          [매수]         │
```
- 버튼·입력·체크박스는 모두 44px 이상. 대화상자 폭은 `min(480px, 100vw − 24px)`, 가로 스크롤 없음.

## 2. 매수가 입력 (조정 매수 dip 전용)
### 2.1 연동 계산식 (`ui/points.js`에 순수 함수 추가)
- 기준 `prevClose` = 실행 중이면 `engine.lastResult.indicators.prevClose`, 없으면 `dipPrevClose(slotCandles(slot), Date.now())`. 이미 받은 캐시(`cache.peek`)만 쓴다. **새 요청은 0건**.
- `dipPriceFromDrop(prevClose, dropPct)` = `roundToTick(dipBuyLine(prevClose, dropPct), 'floor')`. 체결가는 호가 단위로만 나오므로 `가격 ≤ 매수선`은 `가격 ≤ 호가 단위로 내림한 매수선`과 같다. 그래서 화면 값과 판정 값이 일치한다. (`roundToTick`이 없으면 `lib/market-rules.js`의 호가 단위 규칙으로 만든다.)
- `dipDropFromPrice(prevClose, price)` = `Math.ceil((1 − price/prevClose) × 100 × 100 − 1e-9) / 100`. 소수 둘째 자리 **올림**(결정 T5)이라 다시 계산한 매수선이 입력가보다 높아지지 않는다. `−1e-9`는 부동소수 오차 보정이다(정확히 10%일 때 10.01이 되지 않게).
  - 예: 전일 종가 90,000,000원에 88,000,000원 입력 → 2.2222… → **2.23%** → 매수선 87,993,000원(입력가 이하). 반올림했다면 2.22% → 88,002,000원(입력가보다 높음).
  - 매수가 칸은 사용자가 입력한 값을 그대로 둔다(포커스가 빠질 때 실제 매수선으로 바꿔 보여 줌). 그 아래 "실제 매수선 87,993,000원"을 표시한다.
- `dipPriceBounds(prevClose)` = `{ min: 하락폭 50%의 가격, max: 하락폭 1%의 가격 }`. 오류 문구에 쓴다.

### 2.2 입력 UI (`main.js` `renderStrategy`)
- `sid === 'dip'`이면 `param-dropPct` 바로 뒤에 `label.field#dip-price-field`를 만든다. 안에는 `input#param-buyPrice`(inputmode decimal, 쉼표 허용 → `parseNum`), 안내 `p#dip-price-hint`, 오류 `p#dip-price-error`(role=alert)를 둔다.
- 매수가 입력 → `dipDropFromPrice` → `p.dropPct`에 넣고 `param-dropPct.value`를 바꾼다(input 이벤트는 다시 보내지 않아 무한 연동이 없다) → `onSlotEdited()`, `renderIndicators()`.
- 하락폭 입력(기존 핸들러) → 끝에 `syncDipPriceField()`를 부른다(매수가 칸이 포커스 중이 아닐 때만 덮어씀).
- `syncDipPriceField()`는 `renderStrategy`·`renderIndicators`·캔들 도착 때(`pumpCandleLoads` 완료) 부른다. 09:00 KST에 일봉이 바뀌면 포커스가 없을 때 새 전일 종가로 다시 계산한다.
- 안내: "기준: 전일 종가 {X}원(업비트 일봉, KST 09:00). 내일은 전일 종가가 바뀌어 매수가도 바뀝니다. 저장되는 값은 하락폭(%)입니다."
- 상태별 처리:
  - 전일 종가 없음(로딩 중): `disabled`, placeholder "불러오는 중…".
  - 빈 캔들: "캔들 없음".
  - 하락폭이 잘못된 값: 매수가 칸 비움.
- 실행 중: 기존 규칙대로 `#bot-config` fieldset 전체가 `disabled`라 두 칸 모두 잠긴다. 매수가 칸은 오늘 매수선을 읽기 전용으로 계속 보여 준다. 보유 중이면 "보유 중 — 익절·손절 대기(매수선 미사용)"로 바꾼다.

### 2.3 검증 (`lib/strategies.js`)
- `PARAM_SPECS.dip`의 `dropPct`: `step 0.5 → 0.01`, `decimals: 2` 추가. 익절·손절은 그대로.
- `validateParams`: `s.decimals`가 있으면 `Math.abs(v·10^d − Math.round(v·10^d)) > 1e-6`일 때 "`{label}은(는) 소수 둘째 자리까지`". 기존 저장값(0.5 단위)은 모두 통과한다.
- 매수가 칸 오류(dropPct는 바꾸지 않고 마지막 유효값 유지, `aria-invalid=true`):
  - `price ≥ prevClose` → "매수가는 전일 종가(X원)보다 낮아야 합니다".
  - 계산한 하락폭이 1 미만이거나 50 초과 → "매수가는 {min}~{max}원 사이여야 합니다(하락폭 1~50%)".
  - 숫자가 아님 → "매수가를 숫자로 입력하세요".
- 저장 형식: **변경 없음**(`params.dip.dropPct`만 저장, 매수가는 파생값). migration 불필요.
- 백테스트는 같은 `dropPct`를 쓰므로 그대로.

### 2.4 대안 "매수가 고정"(결정 T1)
`params.dip.buyMode: 'pct'|'fixed'`와 `buyPrice`를 추가하고, `evalDip`이 `fixed`면 `buyLine = buyPrice`를 쓴다.
- 장점: 원하는 가격 그대로, 날이 바뀌어도 같은 선.
- 단점: 전일 종가와 상관없는 지정가 대기라 전략 성격이 바뀜. 가격이 이미 그 아래면 시작 즉시 매수함. 백테스트가 무의미해짐(고정 모드는 백테스트 비활성 필요). 저장 형식 추가(`normalizeSlot` 기본값 `'pct'`)와 전략·포인트·카드 분기 추가.

## 3. 즉시 매수 (현재가 시장가)
### 3.1 버튼
- 봇 탭 `#buy-now-btn`("지금 매수" / 보유 시 "추가 매수")은 `#sell-all-btn` 옆, `#bot-config` **밖**에 둔다(실행 중에도 누를 수 있게).
- 카드 `.slot-buy`는 `ui/slots.js` `buildCard`에 추가한다. `position:absolute; top:56px; right:6px; 44×44`. `.card-price-row`에 `padding-right:48px`. 글자 "매수"/"추가", aria-label "{이름} 지금 매수/추가 매수". 누르면 그 종목을 선택한 뒤 대화상자를 연다.
- 비활성 조건(title로 이유 표시): 현재가 없음("현재가 대기"), 오늘 계좌 한도로 신규 매수 중단(`manager.limits.halted`), 실거래인데 서버 미허용 마켓·서버 연결 안 됨·토큰 없음, 매수 실행 중(`app.buying`).

### 3.2 흐름
1. `openBuyDialog(slotId)`(`main.js`)는 잔고를 읽는다(모의는 즉시, 실거래는 `refreshAccount(true)`로 로컬 서버 `/api/accounts` 1회). 업비트 공개 API 요청은 없다.
2. 기본 주문금액 = `defaultBuyKrw({ invest, availableKrw, maxOrderKrw })`. 고정이면 `invest.amount`, 비중이면 `floor(가능 KRW × ratio/100)`. 여기에 `min(…, 1회 최대)`(실거래는 서버 `maxOrderKrw`와 더 작은 값)를 적용한다.
3. 대화상자는 현재가를 실시간으로 갱신(`onTicker` → 열려 있으면 미리보기 다시 계산)하고, OK를 누를 때 `checkManualBuy`를 다시 확인한다.
4. OK → `app.buying = true`, OK 비활성 → `manager.manualBuy(id, { krw, expectAdd: !!pos, startAfter })` → 결과 문구 → 닫기, `refreshAccount(true)`.

### 3.3 대화상자 (`index.html` `<dialog id="buy-dialog">`, 로직 `ui/manual-buy.js` 신규)
- 제목: "{이름} {마켓} 지금 매수" 또는 "… 추가 매수", 뒤에 "(모의)", "(실거래)", "(실거래 · 서버 DRY-RUN)" 중 하나.
- 본문 순서:
  - 현재가 "{가격}원 · 시장가라 실제 체결가는 조금 다를 수 있습니다"
  - 주문금액 `input#buy-krw`
  - 미리보기 `#buy-preview`: 예상 수량 `floor8(krw/price)`, 수수료 `krw × feeRate`, 총 차감 `krw + 수수료`
  - (추가 매수) "보유 {qty} · 평단 {avg} → 매수 후 약 {newQty} · 평단 {newAvg}", "익절선 {…} · 손절선 {…}(새 평균가 기준)"
  - 한도 `#buy-limits`: "가능 KRW {…} · 1회 최대 {…|제한 없음} · 오늘 주문 {n}/{max}회(전 종목 합산)". 실거래면 "· 서버 하루 매수 {k}회".
  - 전략 영향 한 줄: 돌파 "다음 09:00 이후 매도", 이평·RSI "데드크로스/과매수 이탈 때 매도", dip "익절·손절선에서 매도".
  - 정지 슬롯이면 체크 `#buy-start-after` "매수 후 이 종목 봇 시작(익절·손절 감시)". 기본 켬(결정 T3). 설정 오류나 서버 미허용이면 해제·비활성과 함께 이유 표시.
  - 실거래면 체크 `#buy-live-confirm` "실제 자산으로 시장가 매수 주문이 나갑니다". 체크해야 OK가 켜진다(결정 T4). OK 버튼은 `btn danger`.
  - 오류 `#buy-error`(role=alert), 버튼: 취소(Esc) / 매수
- 검증 `checkManualBuy(o)`(순수 함수, 오류 배열):
  - `krw` 정수, `≥ MIN_ORDER_KRW` → "최소 주문금액 5,000원"
  - `≤ 1회 최대` → "1회 최대 주문금액 {…} 초과"(조용히 줄이지 않음)
  - `krw × (1+fee) ≤ 가능 KRW` → "잔고 부족(필요 {…}, 가능 {…})"
  - 계좌 한도 `limits.canBuy({ addTo })` 실패 사유
  - 현재가 없음
  - 실거래에서 `pos.dryRun !== 서버 dryRun` → "DRY-RUN 가상 포지션과 실주문은 합칠 수 없습니다"

### 3.4 엔진·매니저
- `lib/bot.js` `BotEngine.manualBuy({ krw, expectAdd = false })` = `this.orderLock(() => this.doManualBuy(...))`. 결과 `{ ok, error?, fill?, position? }`. `doManualBuy` 순서:
  1. `config` 없음 → 오류.
  2. `state.exitOnly || limits?.halted` → "오늘은 계좌 한도로 신규 매수 중단".
  3. `expectAdd && !state.position` → "그 사이 매도되어 추가 매수를 취소했습니다"(로그 info).
  4. `price = getPrice(market)`가 0 이하 → "현재가 없음".
  5. 한도: `limits.canBuy({ addTo: !!state.position })` 실패 → 로그 warn + 반환. `onHaltRequest`는 **부르지 않는다**(결정 T6). limits가 없는 v1 엔진은 같은 규칙이되 stop하지 않는다.
  6. 정지 슬롯이라 `getChance`를 안 거쳤으면(`!this.feeChecked`) 한 번 시도. 실패하면 기본 수수료.
  7. `bal = broker.getBalance()`, `limits.noteBase(bal.krw)`.
  8. `krw > safety.maxOrderKrw > 0`이면 거부. 그다음 `calcOrderKrw({ type:'fixed', amount:krw, availableKrw:bal.krw, maxOrderKrw, feeRate, allowPartial:false })`. `insufficient`면 잔고 부족, `!ok`면 최소 금액 미달로 거부.
  9. `broker.marketBuy(market, order.krw, price, { tag: slotId })`. 실패하면 기존 `onOrderError`.
  10. `state.dailyCount.count += 1`, `limits.recordOrder('buy')`.
  11. `state.position = mergeBuy(state.position, fill, now, market)`(4장).
  12. `log('buy', '[DRY-RUN] '? + ('수동 추가 매수 체결 (n회째)' | '수동 매수 체결'), { price, qty, krw, fee, manual: true, avgPrice, dryRun })`, `emit('fill')`, `setStatus()`.
  13. 정지 상태로 끝나면 `log('warn', '감시 안 함 — 이 종목을 시작해야 익절·손절이 동작합니다')`.
- 전략 자동 매수 `doBuy`는 그대로(보유 중이면 return). 수동 매수는 `memo.enteredDay`를 건드리지 않는다(결정 T7).
- `lib/bot-manager.js`:
  - `AccountLimits.canBuy({ addTo = false } = {})`: 필요 여유 = `addTo ? 1 : 2`. 조건은 `count + held + 여유 ≤ max`. 엔진의 기존 호출은 그대로 2.
  - `BotManager.manualBuy(id, { krw, expectAdd, startAfter })`: 엔진이 정지 중이면 `e.configure(slotConfig(slot, mode))` → `await e.manualBuy(...)` → `ok && startAfter && !e.running`이면 `await this.start(id)`(실패하면 `result.startError`, 포지션 유지·"감시 안 함") → `flush()`.
- 실행 중 슬롯: orderLock 줄에서 차례를 기다린다. 자동 매수 신호가 같은 줄에 있으면 나중 `doBuy`는 "보유 중"이라 매수하지 않는다.
- 로그: `msg`에 "수동", `entry.manual = true`. `renderRecentTrades`는 `l.manual`이면 "▲ 수동 매수". CSV 열은 그대로.

## 4. 추가 매수 — 포지션 합산
`lib/bot.js`에 `export function mergeBuy(pos, fill, now, market)`(순수 함수):
- 새 포지션: `{ market, qty: fill.qty, avgPrice: fill.price, enteredAt: now, cost: fill.krw + fill.fee, dryRun: !!fill.dryRun, buys: 1 }`. 자동 매수 `doBuy`도 이 함수를 쓴다.
- 합산: `qty = floor8(pos.qty + fill.qty)`, `cost = pos.cost + fill.krw + fill.fee`, `avgPrice = (pos.qty·pos.avgPrice + fill.qty·fill.price)/(pos.qty + fill.qty)`(수수료 제외 — 기존 정의와 같음), `enteredAt = pos.enteredAt`, `buys = (pos.buys || 1) + 1`, `dryRun = pos.dryRun && fill.dryRun`(다르면 false + warn 로그 "DRY-RUN/실주문 섞임 — 업비트 잔고 확인").
- 예: 0.001 BTC @90,000,000(원가 90,045) + 100,000원 @80,000,000(0.00125, 수수료 50) → 수량 0.00225, 원가 190,095, 평단 84,444,444.44. dip 익절 5% 88,666,666.67, 손절 30% 59,111,111.11.
- 영향받는 곳:
  - `evalDip`·`checkRisk`·`tradePoints`: `pos.avgPrice` 사용 → 자동으로 새 평단(테스트만).
  - `doSell`·`realizedPnl`: 합산 cost·qty 비율로 계산 → 변경 없음. 부분 매도 뒤 `buys` 유지.
  - `computeAccountSummary`·`AccountLimits.positionsCost`·`PaperBroker.marketBuy`: 변경 없음.
  - `holdingInfo`(main.js): `buys ≥ 2`면 `qtyText` 끝에 " · {n}회 매수".
  - `renderSlotHolding`(ui/slots.js): "매수 횟수 {buys||1}회" 행.
  - `slotStatus`: 정지 + 보유면 `{ text: '보유 · 감시 안 함', cls: 'warn' }`.
  - 포인트 도달 알림 키(`app.hitAnnounced`): `${enteredAt}|${buys}`로 바꿔 평단이 바뀌면 다시 알린다.
- **실거래 장부**(`server/ledger.js`)는 마켓별 누적이라 여러 번 매수가 합산되고 매도 상한(`over_position`)도 합계 기준. → **서버 변경 없음**. 서버 `DAILY_MAX_ORDERS`·`MAX_ORDER_KRW`는 수동 매수에도 적용되므로 대화상자에 표시. 남는 위험: 서버가 체결을 장부에 넣기 전(최대 약 10초)에 매도하면 직전 매수분이 `over_position`으로 거부될 수 있음(기존과 같은 구조).
- 저장: `position.buys`는 선택 필드(없으면 1) → 저장 버전 그대로, migration 불필요.

## 5. 파일별 변경 목록
| 파일 | 변경 |
|---|---|
| `lib/strategies.js` | `dropPct` step 0.01·`decimals:2`, `validateParams` 소수 자릿수 검사 |
| `lib/bot.js` | `mergeBuy` export, `doBuy`가 `mergeBuy` 사용, `manualBuy`/`doManualBuy`, `feeChecked` |
| `lib/bot-manager.js` | `AccountLimits.canBuy({addTo})`, `BotManager.manualBuy` |
| `ui/points.js` | `dipPriceFromDrop`, `dipDropFromPrice`, `dipPriceBounds` |
| `ui/manual-buy.js`(신규) | `defaultBuyKrw`, `buyPreview`, `checkManualBuy`, `openBuyDialog` |
| `ui/slots.js` | 카드 `.slot-buy`(`onBuy`), `renderSlotHolding` 매수 횟수 행 |
| `main.js` | 매수가 칸·`syncDipPriceField`, 대화상자 연결, `#buy-now-btn`, `holdingInfo`·`slotStatus`·`renderRecentTrades`, `APP_VERSION = '2.2.0'` |
| `index.html` | `#buy-now-btn`, `<dialog id="buy-dialog">`, importmap, `?v=2.2.0` |
| `style.css` | `.slot-buy`, `#dip-price-field`, `.buy-dialog`(375px 한 열, 44px) |
| `package.json` | 2.2.0, `tests/trade.test.js` 추가 |
| `tests/trade.test.js`(신규) | 6장 자동 테스트 |
| 변경 없음 | `server/*`, `lib/backtest.js`, `lib/brokers.js`, `lib/upbit-public.js`, `lib/candle-cache.js`, `lib/slots.js` |

## 6. 검증 체크리스트
### 6.1 자동 테스트
1. 연동 계산 경계값(전일 종가 90,000,000): 88,000,000 → 2.23%, 매수선 87,993,000 ≤ 입력가 / 10% → 81,000,000(10.01 아님) / 45,000,000 → 50.00 통과, 44,999,000 → 오류 / 89,100,000 → 1.00 통과 / 90,000,000 → "전일 종가보다 낮아야" / 저가 코인(0.5, 호가 0.0001): 0.45 → 10.00% / 하락폭→매수가는 호가 내림.
2. `validateParams`: 2.23 통과, 2.235 오류, 기존 0.5 단위 통과.
3. 정지 슬롯 수동 매수(모의): 포지션 생성(`buys:1`), `running` false 유지, 로그 `manual:true`, 감시 안 함 warn. `startAfter`면 매수 뒤 실행 중·보유.
4. 실행 중 dip 슬롯 수동 매수: 같은 틱의 자동 매수 신호는 주문하지 않음(브로커 매수 1건).
5. 추가 매수 평균가·원가: 4장 예시 값 일치, `enteredAt` 유지, `buys` 2, 익절·손절과 슬롯 안전장치가 새 평단 기준으로 발동, 전량 매도 실현손익 = 순수령액 − 190,095.
6. 한도(max 10, 보유 1): count 7 → 신규 허용·추가 허용 / 8 → 신규 거부·추가 허용 / 9 → 추가 거부. 거부 시 `haltBuys` 미호출. `exitOnly` 날 거부.
7. 잔고 부족(가능 50,000, 요청 100,000) 주문 0건 / 1회 최대 50,000에 60,000 거부 / 4,999 최소 금액 미달.
8. `expectAdd` 대기 중 매도 체결 → 추가 매수 취소.
9. 실거래(가짜 서버): 같은 마켓 매수 2회 → 장부 합계 = 체결 합, 합계 매도 허용, 초과는 `over_position`.
10. 저장: `buys` 없는 옛 포지션 → 1회, 추가 후 2, 새로고침 복원.
11. 매수가 연동·대화상자·수동 매수 동안 업비트 공개 API 요청 0건.

### 6.2 브라우저 (가짜 업비트 응답, 375·1280px)
- 매수가·하락폭 양방향 입력, 로딩 중 비활성, 실행 중 잠김.
- 카드 "매수"→"추가" 전환, "2회 매수"·"보유 · 감시 안 함", 보유 표 매수 횟수.
- 대화상자 금액 수정 시 미리보기 즉시 변경, 실거래 확인 체크 전 OK 비활성, Esc 취소 후 포커스 복귀.
- 375px: 가로 스크롤 없음, 44px 미만 터치 대상 0개, 카드 버튼이 가격을 가리지 않음, 콘솔 오류 0.

## 7. 범위 밖 · 사용자 결정 필요
### 7.1 범위 밖
지정가 매수·예약 주문, 수동 부분 매도, 자동 추가 매수(T2 "포함"이면 다음 버전), 백테스트에 수동 매수 반영, 서버 코드 변경, vb·ma·rsi의 가격 입력.

### 7.2 사용자 결정 필요 (★ = 권장안)
| # | 항목 | 선택지 |
|---|---|---|
| T1 | 매수가 저장 기준 | ★하락폭(%) 저장, 매수가는 매일 전일 종가로 다시 계산 / 입력 가격 고정 |
| T2 | 자동 추가 매수 | ★이번 버전 제외(수동 추가만) / 포함: "평균가 대비 −N%면 추가, 최대 M회"(기본 꺼짐, 손실 확대 위험) |
| T3 | 정지 종목 즉시 매수 후 봇 자동 시작 기본값 | ★켬 / 끔 |
| T4 | 실거래 수동 매수 확인 수준 | ★위험 표시 대화상자 + 확인 체크 1개 / 매번 문구 입력 / 매번 3단계 관문 |
| T5 | 매수가 → 하락폭 소수 둘째 자리 처리 | ★올림(매수선 ≤ 입력가) / 반올림 |
| T6 | 계좌 한도로 수동 매수 거부 시 | ★거부 문구만 / 계좌 전체 신규 매수 중단 처리 |
| T7 | 수동 매수를 "오늘 이미 진입"에 기록 | ★기록 안 함 / 기록함 |
