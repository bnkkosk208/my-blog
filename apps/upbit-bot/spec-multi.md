# 업비트 자동매매 봇 v2 — 여러 종목 동시 매매 (spec-multi)

> 작성일 2026-12-10(2차 개정) · 상태: **초안(사용자 승인 대기)** · 기준 코드: v1.2.2(PR #5 브랜치 `claude/project-thread-aqqa90`, `APP_VERSION = '1.2.2'`)
> 표기: **[필수]** 이번 버전에 반드시 포함 / **[선택]** 기본 OFF / **[확인 필요]** 공식 문서·실측으로 재확인 / **[결정 M#]** 사용자 결정 필요(10장)
> 기존 `spec.md`의 전략·안전장치·서버 규칙은 그대로 유효하며, 이 문서는 **바뀌는 부분만** 정의한다.

## 1. 개요와 바뀌는 점

지금 앱은 **봇 1개 = 마켓 1개**다. v2는 사용자가 **종목 슬롯**을 최대 5개 만들고 슬롯마다 마켓·전략·파라미터·투자금을 따로 정해 **동시에** 돌린다. 계좌(모의 KRW 잔고, 실거래 업비트 계좌)는 하나를 공유한다.

| 구분 | v1.2.2 (현재) | v2 |
|---|---|---|
| 실행 단위 | `BotEngine` 1개 | 슬롯마다 `BotEngine` + 이를 묶는 `BotManager` |
| 설정 | `settings.market` 1개 | `slots[]`(최대 5) + 계좌 설정 |
| 1회 최대 주문금액·손절·익절 | 전역 | **슬롯마다** |
| 하루 주문 횟수·하루 손실 한도 | 엔진 1개 기준 | **계좌 전체 합산** |
| 실시간 가격 | 웹소켓 1개, 코드 1개 | 웹소켓 1개, **코드 여러 개** |
| 폴링 대체 | `/v1/ticker?markets=A`, 10.5초 간격(실패 시 최대 30초 백오프) | `/v1/ticker?markets=A,B,C` **1건**으로 전 종목, 간격·백오프 동일(캔들 대기 중에는 약 21초) |
| 브라우저 → 업비트 요청 | `ORIGIN_INTERVAL_MS`(10.5초) 한 줄 **FIFO** 큐(`minIntervalMs`), 429 공동 대기, 웹소켓 연결도 `reserve()`로 같은 줄 | 같은 큐를 **확장**: 우선순위(P0~P2)·중복 제거·대기 정보만 추가 |
| 화면 | 시세 카드(마켓 선택 + 매수·매도 포인트 + 현재가 + 최근 매매 3건) + 봇 패널 | 계좌 요약 + **슬롯 목록**(행마다 현재가·등락률·상태·다음 포인트까지 거리) → 고른 슬롯의 시세 카드(포인트·최근 3건)·상세·백테스트. 차트 없음(간결한 한 단 화면 유지) |

## 2. 단일 종목 가정 목록과 변경 방법

| # | 위치 | 단일 종목 가정 | 변경 |
|---|---|---|---|
| A1 | `main.js` `DEFAULT_SETTINGS`/`loadSettings` | `settings.market`, `strategyId`, `params`, `invest`, `safety` 한 벌 | `settings2 = { version:2, slots[], account, … }`(3장). `loadSettings`는 `lib/slots.js`의 `loadSlotsSettings()` 호출로 대체 |
| A2 | `main.js` `app.ticker`, `app.prices` | 시세 1개(`ticker`), `onTicker`가 `settings.market` 외 버림 | `app.tickers[market]` 맵. 슬롯 마켓 집합에 있는 것만 저장, 선택 슬롯이면 상단 시세 갱신, 모든 슬롯 행 갱신 |
| A3 | `main.js` `let engine` | 엔진 1개 | `let manager`(BotManager). 화면은 `manager.get(selectedId)` 사용 |
| A4 | `main.js` `changeMarket` | 마켓 바꾸면 피드·전략 캔들·포인트·백테스트 초기화, 보유 시 거부(M1) | 슬롯 편집의 마켓 변경으로 이동. 규칙 유지(정지 + 미보유일 때만) + **다른 슬롯과 중복 마켓 금지** |
| A5 | `main.js` `renderMarketOptions`/`market-select`·`market-search`(시세 카드 `.market-row`) | 시세 카드 맨 위 1개 | 슬롯 편집 폼 안으로 이동, 이미 쓰인 마켓은 `disabled` + "(슬롯 n 사용 중)". 시세 카드 `.market-row`에는 선택 슬롯 이름·유의 배지만 남김 |
| A6 | `lib/upbit-public.js` `createPriceFeed.setMarket(m)` | 구독 코드 1개, 수신 필터 `=== market` | `setMarkets(list)`: 정렬·중복 제거 후 집합이 바뀌었을 때만 같은 연결에 구독 메시지 재전송(1초 디바운스). 수신 필터는 `Set.has`. `setMarket(m)`은 `setMarkets([m])` 별칭으로 유지(기존 `feed.test.js` 호환) |
| A7 | `lib/upbit-public.js` `pollOnce` | `getTickers([market])`, `list[0]`만 전달 | `getTickers([...markets])` 1건으로 전 종목, 응답 배열 전체를 `onTicker`로. 간격·백오프(`pollMs`=10.5초, 최대 `POLL_BACKOFF_MAX_MS` 30초)는 그대로, 우선순위 P0(5장) |
| A8 | `lib/upbit-public.js` `createPublicClient`의 `chain`(FIFO)·`reserve()` | 10.5초 간격은 지키지만 순서가 들어온 순 | 같은 `acquire()`·`pauseUntil`·429 처리 유지, `chain`을 **우선순위 큐**로 교체 + 중복 제거 + `queueInfo()`(5.1). `reserve()`는 P0 |
| A9 | `lib/bot.js` `BotEngine` | `state.dailyCount`/`dailyPnl`, `checkDailyLimit`, 손실 한도에서 스스로 `stop` | 계좌 단위 한도는 생성자 옵션 `limits`(AccountLimits)로 주입. 없으면 지금처럼 자체 상태 사용(기존 테스트 유지) |
| A10 | `lib/bot.js` `executeBuy`/`executeSell` | 동시 주문 없음 가정, `LiveBroker.inFlight` 1개 | 주문 구간을 `orderLock`(매니저 제공 뮤텍스)으로 감싸 계좌 전체에서 직렬화 |
| A11 | `lib/bot.js` `start()` | `held.market !== config.market`이면 시작 거부 | 유지(슬롯 단위 보호). 마이그레이션에서 이 경우를 별도 슬롯으로 분리(3.4) |
| A12 | `lib/bot.js` `heartbeat` | 캔들 조회를 await(1종목이라 대기 최대 약 10초) | 종목이 늘면 큐 대기가 최대 약 1분 → 엔진에 `refreshing` 플래그, 진행 중이면 재요청 안 함 |
| A13 | `main.js` `tick()` | `await engine.heartbeat()` | `manager.heartbeat()`는 각 엔진을 **기다리지 않고** 발사(한 슬롯 대기가 다른 슬롯·UI를 막지 않게) |
| A14 | `main.js` `fetchCandles`, `app.strategyUnit`/`strategyCandles`/`strategyNext`, `loadStrategyCandles` | `settings.market` 한 마켓의 전략 캔들 | `lib/candle-cache.js`: 키 `market|unit`, 진행 중 요청 공유, 마감 시각 기준 신선도. 엔진 `getCandles`와 화면(포인트·지표) 모두 캐시에서 읽음 |
| A15 | `main.js` `tradePoints`/`dipPrevClose`/`renderPoints`/`renderRecentTrades`/`renderIndicators`/`previewResult` | `settings.*`, `engine`, `app.strategyCandles`, `app.prices[settings.market]` 전역 참조 | 순수 함수 `ui/points.js` `tradePoints({ slot, result, position, candles, now })`로 옮김(전역 참조 제거). 선택 슬롯은 시세 카드에 전체 목록, 슬롯 행에는 `nearestPoint()` 1개(6.1). 최근 매매 3건은 선택 슬롯 마켓 기준(이미 `l.market` 필터) |
| A16 | `main.js` `runBt` | `settings.market`, 전역 파라미터, 끝에 `chartUnit` 갱신 | 선택 슬롯의 마켓·전략·파라미터. 우선순위 P2, 대기 순번 표시. `chartUnit`·`loadChartCandles`·`updateChart` 호출 삭제 |
| A16b | `main.js` 차트 잔재: `chart` 빈 객체, `app.chartUnit`/`chartCandles`/`chartNext`, `loadChartCandles`, `renderChartUnits`, `updateChart`, `tick`·`visibilitychange`·`setMode`의 차트 호출 | v1.2.2에서 차트 제거 후 남은 빈 함수 | **모두 삭제**. `chart.setMessage` → `showDataNotice` 직접 호출. 차트용 캔들 요청 0건 |
| A17 | `main.js` `refreshAccount` | 코인 1개 평가, 다른 코인은 평균단가 | 모든 슬롯 마켓은 실시간 가격, 그 외 보유 코인은 평균단가. 슬롯별 행 + 계좌 합계 |
| A18 | `main.js` `renderStatus`/`updateButtons`/`renderNextEval` | 엔진 1개 상태 | 선택 슬롯 상세 + 슬롯 행 상태 + 전체 버튼(실행 중 슬롯 수 기준) |
| A19 | `main.js` `startBot`/`sellAll`/`halt-btn`/`stop-btn` | 단일 | 슬롯별 시작/정지/보유분 매도 + 전체 시작/전체 정지/모두 정지/전 종목 청산(4.6) |
| A20 | `main.js` `makeEngine` + `restore-banner` | `bot:{mode}` 1개, 실행 중이었으면 배너 | `bot2:{mode}`의 슬롯별 상태, 실행 중이던 슬롯 목록을 배너에 표시, "재개"는 그 슬롯들만 |
| A21 | `main.js` `addLog`/`renderLogs`, `ui/views.js` `renderLogs`/`logsToCsv` | 종류 필터만 | 로그에 `slotId` 추가, 종목 필터(전체/슬롯별) 추가. 옛 로그는 `market`으로 매칭 |
| A22 | `main.js` 저장 키 | `settings`, `bot:paper`, `bot:live` | `settings2`, `bot2:paper`, `bot2:live`, `migrated2`(3.3). `paper`, `logs:*`, `markets`는 그대로 |
| A23 | `main.js` `reset-settings-btn`/`reset-paper-btn` | 설정 1벌 삭제, 엔진 1개 초기화 | 3.5 참고(재마이그레이션 방지, 보유 중이면 설정 초기화 거부) |
| A24 | `main.js` `liveEligibility`/서버 칩 | 허용 마켓 표시만 | 슬롯 마켓 중 `/health.allowedMarkets`에 없는 것 표시, 그 슬롯 실거래 시작 차단(7장) |
| A25 | `lib/brokers.js` `LiveBroker.identifier()` | `botId` 1개 | `marketBuy/marketSell(..., { tag })`로 슬롯 ID를 받아 `upbitbot-s3-<ts>-<rand>` 형식(서버 `IDENT_RE` 통과) |
| A26 | `main.js` `visibilitychange` | 복귀 시 `feed.reconnectNow()` + `heartbeat({force:true})`(정지면 `strategyNext = 0`) | `reconnectNow()` 유지. 강제 재조회는 **중단 구간(GAP_MS 90초) 초과한 실행 슬롯 + 선택 슬롯만**. 무조건 전 슬롯 재조회 금지(큐 폭주) |
| A27 | `index.html` | 마켓 선택이 시세 카드 맨 위 | 계좌 요약·슬롯 목록 섹션 추가, 마켓 선택을 슬롯 편집 폼으로 이동, 시세 카드 `#points`·`#recent-trades`는 선택 슬롯용으로 유지, 로그 종목 필터, importmap에 새 모듈 |
| A28 | `server/` | `ALLOWED_MARKETS` 기본 `KRW-BTC`, 장부는 마켓별 | 코드 변경 없음. 문서만(7장). 장부가 마켓별이므로 **슬롯 간 마켓 중복 금지**가 필수 조건 |

## 3. 데이터 모델

### 3.1 슬롯
```js
// lib/slots.js
export const MAX_SLOTS = 5;
slot = {
  id: 's1',                    // 's' + 증가 번호. 삭제해도 재사용하지 않음(로그·장부 식별 안정)
  market: 'KRW-BTC',           // 슬롯 간 중복 금지
  strategyId: 'dip',
  params: { dip:{…}, vb:{…}, ma:{…}, rsi:{…} },   // 전략을 바꿔도 값 유지(지금 구조 그대로)
  invest: { type: 'fixed'|'ratio', amount: 100000, ratio: 50 },
  safety: { maxOrderPaper: 0, maxOrderLive: 50000, stopLoss:{on,pct}, takeProfit:{on,pct} }
}
```
검증 `validateSlot(slot, allSlots)`: 마켓 형식·중복, `validateParams`, 투자금(고정 ≥5,000원, 비중 1~100%), 손절·익절 %, 최대 주문금액 ≥0. 오류 배열 반환.

### 3.2 계좌 설정·상태
```js
settings2 = {
  version: 2, slots: [slot…], nextSlotNo: 2, selectedSlotId: 's1',
  account: { dailyMaxOrders: 10, dailyLossLimit: { on:false, pct:5 } },
  slippage: 0, serverBase: ''
}
bot2:{paper|live} = {
  version: 2,
  slots: { s1: { running, position, memo, lastCandleT, realizedPnl, lastBeat, error, exitOnly } },
  account: { dailyCount: { date, count }, dailyPnl: { date, pnl, base }, buyHalt: { date, reason } | null },
  wasRunning: ['s1', 's3']     // 새로고침 전 실행 중이던 슬롯(재개 배너용)
}
```
- 모의 계좌 `paper`(이미 코인 여러 개 지원)와 로그 `logs:paper`/`logs:live`(이미 `market` 필드 보유)는 **키·형식 그대로** 쓴다. 로그 항목에 `slotId`만 추가.
- 로그 보관 최대 500건(모드별, 전 슬롯 합산) 유지.

### 3.3 마이그레이션 (`lib/slots.js` `migrateV1(store)`, 순수 함수 + 저장 호출 분리)
실행 조건: `settings2` 없음 **그리고** `migrated2` 없음. 순서:
1. 옛 `settings`(없으면 기본값)를 `loadSettings`와 같은 규칙으로 정규화 → 슬롯 `s1` = `{ market, strategyId, params, invest, safety:{maxOrderPaper, maxOrderLive, stopLoss, takeProfit} }`.
2. 계좌 설정 = `{ dailyMaxOrders: safety.dailyMaxOrders, dailyLossLimit: safety.dailyLossLimit }`, `slippage`, `serverBase` 복사.
3. 모드별 옛 `bot:{mode}` → `bot2:{mode}`:
   - `slots.s1` = 옛 상태에서 `running, position, memo, lastCandleT, realizedPnl, lastBeat, error`.
   - `account.dailyCount`/`dailyPnl` = 옛 상태 값(오늘 날짜면 그대로 이어서 셈).
   - 옛 `running === true`면 `wasRunning = ['s1']`(재개 배너가 뜨게).
4. **포지션 보호**: 옛 `position.market`이 있고 `settings.market`과 다르면(M1 수정 전 데이터) 그 포지션은 `s1`에 두지 않고 **별도 슬롯 `s2`**(마켓=`position.market`, 전략·파라미터는 s1 복사, 정지 상태)를 만들어 옮긴다. 모의·실거래 두 모드 중 어느 쪽에서든 발생하면 같은 규칙. 두 모드의 포지션 마켓이 서로 달라 슬롯이 더 필요하면 계속 추가(최대 5 안에서 충분).
5. `settings2`, `bot2:paper`, `bot2:live`, `migrated2 = { at, from: '1.x' }` 저장. **옛 키는 지우지 않는다**(되돌리기용). 로그에 `info` "v2로 이전: 슬롯 n개, 보유 포지션 m개 유지" 1건.
6. 저장소 사용 불가(메모리 모드)면 메모리에서만 수행.
- 멱등: 두 번 실행해도 결과가 같아야 한다(`migrated2`가 있으면 건너뜀).
- 보유 포지션 수량·평단·원가·`enteredAt`·`dryRun`은 **값 그대로** 옮긴다(재계산 금지).

### 3.4 슬롯 추가·삭제·변경 규칙
- 추가: 5개 미만일 때. 기본값은 v1 기본(dip, 고정 100,000원) + 아직 안 쓰인 첫 마켓(KRW-BTC, KRW-ETH, KRW-XRP… 순, 없으면 사용자가 고르게 빈 값).
- 삭제: **정지 + 미보유**일 때만. 보유 중이면 "보유분을 매도한 뒤 삭제하세요". `bot2:*`의 해당 슬롯 상태도 두 모드 모두에서 지운다(두 모드 모두 미보유일 때만 삭제 허용).
- 마켓·전략·파라미터 변경: 그 슬롯이 정지일 때만(다른 슬롯 실행 여부와 무관). 마켓 변경은 두 모드 모두 미보유일 때만.
- "다른 슬롯 설정 복사": 대상 슬롯 선택 → 전략·params·invest·safety 복사(마켓 제외), 확인 대화상자.

### 3.5 초기화 버튼
- 설정 초기화: 어느 슬롯이든 보유 중이면 거부. 아니면 `settings2` 삭제 + `migrated2` 유지 + 옛 `settings` 삭제 → 새로고침 시 기본 슬롯 1개.
- 모의 계좌 초기화: 실행 중 슬롯이 있으면 거부. `paper` 초기화 + `bot2:paper`의 모든 슬롯 상태·계좌 상태 초기화.
- 저장 데이터 전체 삭제: 지금과 같음(`clearAll`).

## 4. 엔진/매니저 설계

### 4.1 `BotEngine` 변경(`lib/bot.js`, 내부 로직 최대 재사용)
생성자 옵션 추가: `slotId`, `limits`(선택), `orderLock`(선택, 기본은 즉시 실행), `onHaltRequest`(선택).
- `log()` 항목에 `slotId` 포함.
- `checkDailyLimit(reserve)` → `limits`가 있으면 `limits.canBuy()`로 판정. 거부 시 **스스로 stop하지 않고** 로그 "계좌 일일 한도로 매수 건너뜀" 후 `onHaltRequest(reason)` 호출.
- 매수/매도 체결 후 `limits.recordOrder(side)`, 매도 손익은 `limits.recordPnl(pnl)`. 손실 한도 도달 판정은 `limits`가 하고 매니저가 처리.
- `executeBuy`/`executeSell`(수동 매도 포함)의 "잔고 조회 → 주문액 계산 → 주문 → 포지션 기록" 구간 전체를 `await this.orderLock(() => …)`로 감싼다.
- `exitOnly`(상태 필드): 참이면 전략의 `buy` 결과를 무시(로그 1회 "청산 전용 — 신규 매수 안 함"), 매도·손절·익절은 그대로. 포지션이 없어지면 매니저가 그 슬롯을 정지.
- `refreshing` 플래그: `refreshCandles` 진행 중이면 `heartbeat`는 캔들 재조회를 건너뛰고 리스크 판정만.
- `limits`가 없으면 v1 동작 그대로(기존 테스트 54개 무수정 통과가 목표).

### 4.2 `BotManager`(`lib/bot-manager.js`, 신규, DOM 없음)
```js
new BotManager({ mode, broker, getCandles, getPrice, now, load, save, maxSlots = 5 })
  .sync(slots)              // 슬롯 목록 반영: 새 슬롯 엔진 생성, 삭제 슬롯 엔진 폐기(정지·미보유 확인)
  .get(id) / .engines        // 슬롯 엔진
  .start(id) / .startAll()   // startAll은 정지 슬롯을 슬롯 순서대로 start() — 동시에 호출해도 요청 큐가 직렬화
  .stop(id) / .stopAll(reason)
  .emergencyStop()           // 모두 정지: 전 슬롯 정지 + (실거래) 슬롯 마켓마다 미체결 취소, 순차
  .liquidateAll()            // 전 종목 청산: 전 슬롯 정지 후 보유 슬롯마다 sellPosition(), 순차, 결과 요약 반환
  .heartbeat()               // 각 엔진 heartbeat를 기다리지 않고 호출(엔진별 중복 방지는 엔진 플래그)
  .onPrice(market)           // 해당 마켓 슬롯 엔진의 onPrice()
  .summary(prices)           // 계좌 합계(4.5)
  events: 'log' | 'status'(slotId) | 'fill'(slotId) | 'halt'(reason) | 'evaluate'(slotId)
```
- 브로커는 **1개 공유**(모의 `PaperBroker` 1개 = 잔고 1개, 실거래 `LiveBroker` 1개).
- `orderLock`: 프라미스 체인 뮤텍스 1개. 모든 슬롯 주문이 한 줄로 처리된다. `LiveBroker.inFlight` 오류(`in_flight`)가 슬롯 간에 나지 않는다.
- 저장: 엔진 `saveState` → 매니저가 `bot2:{mode}.slots[id]`에 합쳐 저장(250ms 디바운스, `fill`·`status` 변경은 즉시).
- 모드 전환: 매니저를 새로 만든다(실행 중 슬롯이 있으면 전환 거부 — v1과 같음).

### 4.3 동시 신호·잔고 경합
- 처리 순서 = `orderLock` 획득 순서 = 신호 판정 순서. 같은 캔들 마감에 몰린 ma/rsi 슬롯은 캔들 응답 순서(5.3의 우선순위)대로 판정되므로 순서가 결정적이다.
- 매수 시 잠금 안에서 **잔고를 새로 조회**하므로 앞 슬롯 매수가 반영된다(모의는 즉시, 실거래는 `waitFilled` 완료 후 → 다음 슬롯은 최대 약 10초 대기).
- 잔고 부족 처리 **[결정 M2]**: 권장안 = **부분 매수 안 함**. 고정 금액이면 `min(설정액, 슬롯 1회 최대)`를 낼 수 없으면 주문하지 않고 `warn` "잔고 부족 — 다른 슬롯이 먼저 매수함(필요 n원, 가능 m원)". 비중 방식은 "그 시점 사용 가능 KRW × 비중"(v1과 같음)이라 항상 계산되며 5,000원 미만이면 "최소 주문금액 미달". 이를 위해 `calcOrderKrw`에 `allowPartial`(기본 true=v1 동작) 옵션을 추가하고 v2 매니저는 false로 넘긴다.
- dip/vb는 매수 신호 때 `memo.enteredDay`를 먼저 기록하므로 잔고 부족으로 못 산 날은 **재시도하지 않는다**(v1과 같은 안전한 동작). 로그 문구에 "오늘은 다시 시도하지 않음"을 덧붙인다.

### 4.4 계좌 단위 한도 (`AccountLimits`, `lib/bot-manager.js` 안)
- 날짜 키: `kstDateKey(now)`. 날짜가 바뀌면 `dailyCount`, `dailyPnl`, `buyHalt` 초기화.
- **하루 주문 횟수**(매수+매도, 전 슬롯 합산, 기본값 **[결정 M4]**: 권장 새 사용자 20·기존 사용자는 이전된 저장값): 매수 허용 조건 `count + 보유 슬롯 수 + 2 ≤ max` (이번 매수 1 + 이번 매수의 청산 1 + 이미 보유 중인 슬롯들의 청산 각 1을 남겨 둠. 보유 0일 때 v1의 `count + 1 < max`와 같다). **매도는 횟수로 막지 않는다.**
- **하루 손실 한도**(선택, 계좌 기준): `base` = 그날 첫 매수 직전 `KRW 잔고 + 봇 포지션 원가 합`. 실현손익 합계 ≤ `−base × pct%`이면 도달.
- **한도 도달 시 처리 [결정 M3]**: 지침 권장안은 "전체 정지"지만, 전체 정지하면 보유 슬롯의 손절·익절·청산 신호까지 멈춰 위험하다. 그래서 다음으로 고친다.
  1. `buyHalt` 기록, 로그 `warn` "계좌 일일 한도 도달 — 신규 매수 전면 중단".
  2. 미보유 실행 슬롯은 **정지**.
  3. 보유 실행 슬롯은 `exitOnly = true`로 계속 돌며 청산되면 정지.
  4. 상단 계좌 요약에 "오늘 신규 매수 중단(사유)" 띠. KST 날짜가 바뀌면(자정 00:00 KST, v1 `kstDateKey`와 같은 기준) `buyHalt`는 풀리지만 정지된 슬롯은 사용자가 다시 시작해야 한다.
- 슬롯 단위 1회 최대 주문금액·손절·익절은 `engine.config.safety`로 지금처럼 동작.

### 4.5 계좌 요약 계산
- 모의: 총 평가 = KRW + Σ(슬롯 마켓 보유 수량 × 실시간가) + Σ(그 외 보유 코인 × 평균단가). 총 손익 = 총 평가 − 초기 자금. 슬롯 행: 보유 수량, 평가손익(원·%) = 수량×현재가 − 포지션 원가.
- 실거래: 서버 잔고 기준 KRW(+locked) + 슬롯 마켓 코인 평가. "봇 포지션"은 슬롯별 `position` 값만(원래 보유 코인과 구분 표시, v1 문구 유지).
- 가격이 아직 없는 슬롯이 있으면 합계 옆에 "일부 가격 대기" 표시, 그 코인은 평균단가로 임시 계산.

### 4.6 시작/정지 버튼
| 버튼 | 동작 |
|---|---|
| 슬롯 ▶ / ■ | 그 슬롯만 시작(설정 요약 확인 대화상자) / 정지 |
| 전체 시작 | 정지 상태의 유효한 슬롯을 한 번에 확인(목록) 후 시작. 진행 표시 "3/5 시작 중(캔들 대기 약 n초)" |
| 전체 정지 | 전 슬롯 정지(보유 유지) |
| 모두 정지(긴급) | v1과 같은 의미: 전 슬롯 정지 + 실거래 미체결 취소. **자동 매도 없음** |
| 전 종목 청산 | 확인 대화상자(종목·수량 목록, 실거래면 경고) → 전 슬롯 정지 후 보유분 순차 시장가 매도 |
- 지침 권장안의 "비상 정지 = 전 종목 시장가 매도"는 v1의 "정지와 매도를 분리" 원칙(오작동 시 의도치 않은 대량 매도 방지)과 충돌하므로 **두 버튼으로 나눈다 [결정 M5]**.

## 5. 시세 피드·캔들 요청 스케줄

### 5.1 요청 큐 확장 (`lib/upbit-public.js`, 기존 구현 위에)
v1.2.2에 이미 있는 것(**유지, 다시 만들지 않음**):
- `ORIGIN_INTERVAL_MS = 10500`, `main.js`의 `createPublicClient({ minIntervalMs: ORIGIN_INTERVAL_MS })`. `acquire()`가 직전 전송 후 10.5초를 기다린다(토큰 버킷 `RATE_PER_SEC`도 남아 있으나 10.5초 간격이 항상 더 엄격하므로 그대로 둔다).
- 웹소켓 연결도 `client.reserve()`로 같은 줄을 기다린 뒤 연다(`connect()` → `openSocket()`), 감시(watchdog) 재연결·`reconnectNow()`도 마찬가지.
- 429: `pauseUntil`을 `max(10.5초, 2^(attempt+1)초)` 뒤로 밀어 **뒤에 줄 선 요청까지 함께 쉬고**, 1회만 재시도 후 `UpbitError(429)`. 418: 즉시 `UpbitError(418)`. 폴링 백오프(최대 `POLL_BACKOFF_MAX_MS` 30초), 웹소켓 재연결 백오프(1초→최대 `WS_BACKOFF_MAX_MS` 30초, 실제 연결은 `reserve()` 때문에 10.5초 이상 간격).

v2에서 추가하는 것(필요한 것만):
1. **우선순위**: `request(path, params, { priority })`, 기본 P1. `chain`(프라미스 체인 FIFO)을 우선순위 큐로 바꾸고, 큐 맨 앞 항목 하나만 `acquire()`를 기다린다. **P0** 웹소켓 연결(`reserve()`)·티커 폴링, **P1** 실행 중 슬롯의 전략 캔들, **P2** 백테스트·정지 슬롯 미리보기 캔들·마켓 목록. 같은 우선순위는 들어온 순서. `getTickers`=P0, `getMarkets`=P2, `getCandles(unit, market, count, to, { priority })`.
2. **공정성**: P0 항목이 나간 직후 P1/P2가 대기 중이면 다음 칸은 P1/P2에 준다(폴링이 칸을 독점하지 않음).
3. **중복 제거**: 같은 `path+params`가 큐에 있거나 진행 중이면 그 프라미스를 공유(더 높은 우선순위로 들어오면 순위를 올림).
4. **`queueInfo()`** → `{ waiting, etaMs, position(key) }`(화면 표시용). 백테스트·슬롯 선택 시 "요청 대기 중(앞에 n건, 약 m초)".
5. 418: 매니저가 **전 슬롯 정지**(v1.2.2 `onDataError`의 `engine.stop`을 `manager.stopAll`로). 429: 그 슬롯만 30초 뒤 재시도(v1.2.2 `onDataError`와 같은 대기), 큐 전체는 기존 `pauseUntil`로 이미 쉰다.
- 웹소켓 구독 메시지 재전송은 연결 요청이 아니므로 큐 밖. 단 1초 디바운스, 집합이 같으면 보내지 않음 **[확인 필요: 같은 연결의 재구독이 기존 구독을 대체하는지, 메시지 전송 한도]** — 대체가 아니라 추가여도 수신 필터가 슬롯 집합으로 거르므로 동작은 같다.
- 기존 `feed.test.js`의 `minIntervalMs`·`reserve`·429 테스트는 동작이 같으므로 그대로 통과해야 한다.

### 5.2 폴링 대체
- 웹소켓이 끊긴 동안 `/v1/ticker?markets=<슬롯 마켓 전부>` 1건을 P0로 반복(기존 `pollLoop`: 직전 폴링 끝난 뒤 `pollDelay()` 후 다시 큐에 넣음). 공정성 규칙 때문에 캔들 대기 중에는 약 21초, 한가할 때는 10.5초, 연속 실패 시 최대 30초.
- 칩 문구: "◐ 실시간 끊김 · 폴링 중(약 10~30초 간격 — 손절·가격 판정이 늦어질 수 있음)".

### 5.3 캔들 요청 스케줄과 최대 슬롯 수 근거 (차트 없음 기준)
- v1.2.2에서 차트가 빠져 **차트 캔들 요청은 0건**이다. 화면의 매수·매도 포인트(6.1)는 엔진·미리보기가 이미 받은 **전략 캔들 + 실시간 가격**만으로 계산하므로 요청이 늘지 않는다. 남는 요청은 슬롯마다 전략 캔들 1건(`count=200`)뿐이며, 슬롯 간 마켓 중복이 없어 공유할 캔들도 없다.
- **캔들 마감이 겹치는 시각**: KST 09:00(=UTC 00:00)에는 15분·60분·240분·일봉이 모두 동시에 마감된다. 최악은 실행 중 모든 슬롯이 같은 순간 큐에 들어가는 경우.
- P1 안의 순서: ① 보유 중인 ma/rsi 슬롯(청산 신호 우선) ② 미보유 ma/rsi 슬롯 ③ dip/vb 슬롯(가격 틱으로 판정하고, 일봉 갱신 전에는 전략이 "당일 일봉 대기"로 매수하지 않음 — `evalDip`/`evalVb`의 `today.t === day` 검사, 보유분의 익절·손절·vb 청산은 캔들 없이 동작) ④ 같은 그룹은 슬롯 순서.
- k번째(0부터) 요청 시작 시각 ≤ 마감 + 3초 + 10.5초(직전에 나간 요청 1건의 잔여 간격, P2 백테스트 포함) + k × 10.5초. 폴링 교대 시에는 P1 사이마다 P0 1칸이 끼어 k × 21초.

| 슬롯 수 N | 정상(웹소켓 연결): 마지막 슬롯 판정 | 웹소켓 끊김(폴링 교대): 마지막 슬롯 판정 |
|---|---|---|
| 1 | 13.5초 | 24초 |
| 3 | 34.5초 | 66초 |
| **5** | **55.5초** | **108초** |
| 6 | 66초 | 129초 |
| 8 | 87초 | 171초 |

- **최대 5개 권장 [결정 M1]**. 기준: 정상 상태에서 모든 슬롯의 전략 판정이 마감 후 **1분 안**(가장 짧은 실사용 단위 15분봉의 약 6%), 웹소켓이 끊긴 최악에도 **2분 안**. 6개부터 정상 상태 1분을 넘는다. 차트가 빠지면서 이전 안의 "차트 1칸"(정상 66초/5슬롯)이 사라져 5슬롯에서도 화면 갱신까지 모두 1분 안에 끝난다. 1분봉은 DEBUG 전용이라 기준에서 뺀다.
- 지연 처리: 지연된 판정도 그 캔들의 마감 값으로 정상 판정한다(소급 체결은 지금처럼 없음). `nextEvalAt`는 응답 받은 시각이 아니라 `nextCloseTime(now)`로 다시 계산. 선택 슬롯 상세에 "판정 대기(큐 n번째, 약 m초)", 슬롯 행 포인트 자리에 "판정 대기" 표시.
- 페이지 로드 시: 선택 슬롯 전략 캔들(P1, 포인트 표시용) → 웹소켓 연결(P0, 공정성 규칙으로 두 번째 칸) → 마켓 목록(하루 캐시 없을 때만, P2). v1.2.2의 "캔들 → 실시간 연결 → 마켓 목록" 순서와 같다. 다른 슬롯 캔들은 **시작할 때** 또는 **선택할 때**만 조회(정지 슬롯 미리 조회 금지 **[결정 M9]**).
- "전체 시작" 5개 = 캔들 5건 ≈ 최대 약 55초. 시작 진행 표시 필수.
- 로컬 서버(Node)가 업비트에 보내는 요청은 Origin이 없어 일반 한도이므로 큐와 무관. 실거래 모드에서 캔들을 서버로 대신 받는 방안은 범위 밖 **[결정 M7]**.

## 6. UI

### 6.1 화면 구성 (375px, 한 단 · 차트 없음)
```
┌───────────────────────────────────┐
│ 업비트 봇  [모의|실거래]  ◐       │ 헤더(기존)
│ ● 실시간  모의투자 중  서버 없음   │ 칩(기존)
├───────────────────────────────────┤
│ 계좌  총 1,024,300원  +2.43%      │ 계좌 요약 카드(신규)
│ KRW 512,000 · 실현 +8,100         │
│ 오늘 주문 4/10 · 실행 3/4 슬롯     │
│ [전체 시작][전체 정지]             │
│ [모두 정지] [전 종목 청산]         │
├───────────────────────────────────┤
│ 종목 (4/5)          [+ 종목 추가]  │ 슬롯 목록(신규)
│▌비트코인 BTC  98,120,000 ▲1.2%  ■ │ ← 선택됨(왼쪽 굵은 띠)
│ 조정 · 보유 · 익절까지 +1.9%       │   2줄째: 전략 · 상태 · 다음 포인트
│ 이더리움 ETH  4,812,000 ▼0.4%   ■ │
│ RSI 60분 · 대기 · 매수 신호 대기   │
│ 리플 XRP  812 ▲0.1%             ▶ │
│ 돌파 · 정지 · -                    │
├───────────────────────────────────┤
│ 비트코인 · 유의                    │ 선택 슬롯 시세 카드(기존 카드 재사용)
│ ┌ 익절 +3%   101,060,000원 +1.9% 남음│ #points: 매수·매도 포인트 전체
│ └ 손절 −2%    96,160,000원 −2.0% 남음│
│ 98,120,000원   ▲1.2%  +1,160,000   │ 현재가·등락
│ ▲매수 96,300,000 12-09 14:02 …(3건)│ #recent-trades: 최근 매매 3건
│ ● 실시간 · 거래대금 …              │
├───────────────────────────────────┤
│ [봇][백테스트][로그][설정]         │ 탭(기존)
│ 봇 탭: 슬롯 편집(마켓 검색·선택,   │
│  전략, 파라미터, 투자금, ▸슬롯     │
│  안전장치, 설정 복사, 슬롯 삭제)   │
│  상태·다음 판정·지표, 보유·평가손익,│
│  [보유분 시장가 매도]              │
│ 로그 탭: 종류 필터 + [종목 ▼]      │
│ 설정 탭: 계좌 한도(일 횟수·손실),  │
│  슬리피지, 모의 초기화, 서버 …     │
└───────────────────────────────────┘
```
- 슬롯 행 2줄 고정, 행 높이 ≥ 56px, ▶/■ 버튼 44×44px(행 오른쪽, 실행 중이면 ■, 정지면 ▶). 375px에서 가로 스크롤 없음(`scrollWidth === 375`). 긴 문구는 말줄임(`text-overflow: ellipsis`), 금액은 `tabular-nums`.
- 960px 이상: 계좌 요약과 슬롯 목록을 왼쪽 열(폭 360px), 선택 슬롯 시세 카드·탭을 오른쪽 열. 넓은 화면에서도 차트는 없다.
- 슬롯 행 1줄: 한글명 + 코인 코드, 현재가, 등락률(▲▼ + 색), ▶/■. 2줄: 전략 약칭(+ ma/rsi는 캔들 단위), 상태(정지/대기/보유/청산 전용/오류), **다음 포인트까지 거리**. 배지: 실거래에서 서버 허용 마켓이 아니면 "서버 미허용", 유의 종목이면 "유의"(2줄 끝, 거리 문구를 줄여 자리 확보).
- 평가손익은 슬롯 행에 넣지 않고(375px 폭) 선택 슬롯 상세·계좌 요약·행 `aria-label`에 둔다.
- 슬롯 행 갱신은 `requestAnimationFrame`으로 묶어 초당 최대 2회.

### 6.1.1 매수·매도 포인트 (`ui/points.js`, 신규, DOM 없음)
- v1.2.2 `main.js`의 `tradePoints`·`dipPrevClose`와 `renderPoints`의 거리·도달 계산을 **순수 함수로 옮긴다**(로직·문구 그대로, 전역 `settings`·`engine`·`app` 참조 제거).
  - `tradePoints({ strategyId, params, safety, result, position, candles, now })` → `[{ kind:'buy'|'sell-up'|'sell-down'|'note', label, price?, text? }]`. dip: 미보유면 매수선(전일 종가 기준), 보유면 익절·손절선. vb: 미보유면 목표가, 보유면 "내일 09:00에 매도". ma/rsi: 가격선 없이 `result.reason` 문구. 보유 중이면 슬롯 안전장치 손절·익절선 추가.
  - `pointGap(point, price, strategyId)` → `{ gap, hit }`(v1.2.2와 같은 방향 규칙: 조정 매수의 매수선·손절선은 내려가서, 돌파 매수선·익절선은 올라가서 닿음).
  - `nearestPoint(points, price, strategyId)` → 가격선 중 `|gap|`이 가장 작은 1개(없으면 첫 `note`). 슬롯 행 문구: "익절까지 +1.9%", "매수선까지 −0.8%", 도달 시 "매수선 도달", note면 짧게("매수 신호 대기", "09:00 매도").
- 데이터 출처: 실행 중 슬롯은 `engine.lastResult` + `candle-cache`의 전략 캔들 + `app.tickers[market].price`. 정지 슬롯은 캔들을 미리 받지 않으므로 행에 "-"(선택하면 P2로 캔들을 받아 시세 카드에 표시 **[결정 M9]**). 캔들 대기 중이면 "판정 대기".
- 선택 슬롯 시세 카드(`#points`)에는 전체 목록(라벨·가격·거리/도달), `#recent-trades`에는 그 슬롯 마켓의 최근 매매 3건(현재 모드 로그, v1.2.2와 같음).
- 슬롯 편집 중(정지 상태) 파라미터를 바꾸면 v1.2.2처럼 입력값을 바로 반영해 선택 슬롯 포인트를 다시 그린다.

### 6.2 접근성
- 슬롯 목록: `<ul role="list">`, 행의 선택 영역은 `<button aria-pressed="true|false">`(라벨 예: "비트코인 슬롯, 조정 매수, 보유 중, 평가손익 +3.1%, 익절선까지 +1.9%"), ▶/■는 별도 버튼(`aria-label="비트코인 슬롯 시작"`). 위아래 화살표로 행 이동.
- 색만으로 구분하지 않는다: 등락 ▲▼, 상태는 글자, 선택은 띠 + `aria-pressed`, 포인트 도달은 "도달" 글자(v1.2.2 `.point.hit`와 같음).
- `#points`는 기존 `aria-label="매수·매도 포인트"` 유지, 라벨에 선택 슬롯 이름을 넣는다("비트코인 매수·매도 포인트"). 포인트 도달은 슬롯마다 한 번만 `aria-live`로 알림(가격이 오갈 때 반복 알림 금지).
- 알림: 체결·한도 도달·슬롯 오류는 `aria-live="polite"` 영역에 1건씩("이더리움 슬롯 매수 체결"). 가격 읽기는 선택 슬롯만 5초 1회(v1 유지).
- 슬롯 추가·삭제 후 포커스: 새 슬롯 행 / 삭제된 행의 다음 행.
- 모션 줄이기 설정 시 깜빡임 없음(v1 유지). 다크 모드 색상 변수 재사용.

## 7. 실거래·서버

- **서버 코드 변경 없음**. `/health`가 이미 `allowedMarkets`, `maxOrderKrw`, `dailyMaxOrders`를 준다. 장부는 이미 마켓별이고 매도 한도도 마켓별로 검사한다.
- 화면 규칙:
  - 실거래 모드에서 슬롯 마켓이 `allowedMarkets`에 없으면 그 슬롯 ▶ 비활성 + "서버 미허용 — `server/.env`의 `ALLOWED_MARKETS`에 KRW-ETH 추가 후 서버 재시작" 안내.
  - "전체 시작"에 미허용 슬롯이 있으면 대화상자에 목록을 보여 주고 [허용된 슬롯만 시작] / [취소] **[결정 M6]**(지침 권장안은 "모두 있어야 시작 가능").
  - 슬롯 1회 최대 주문금액이 서버 `MAX_ORDER_KRW`보다 크면 경고 문구(서버가 최종 거부).
  - 계좌 일일 주문 횟수와 별개로 서버 `DAILY_MAX_ORDERS`(매수만, 전 마켓 합산)가 있음을 설정 탭에 표시.
- 주문 identifier에 슬롯 ID 포함(A25). 모두 정지 시 미체결 취소는 슬롯 마켓마다 순차 호출.
- 문서만 수정: `server/README.md`, `server/.env.example`, `quickstart.html`에 "여러 종목을 돌리려면 `ALLOWED_MARKETS=KRW-BTC,KRW-ETH`처럼 쉼표로" + "슬롯 간 같은 마켓 금지(장부가 마켓별)" 안내.

## 8. 파일별 변경 목록

| 파일 | 변경 |
|---|---|
| `lib/upbit-public.js` | 기존 10.5초 큐(`minIntervalMs`·`reserve`·429 공동 대기·백오프)는 유지. `chain` → 우선순위 큐(P0~P2)·공정성·중복 제거·`queueInfo`, `request(path, params, { priority })`, `createPriceFeed.setMarkets`, 다중 코드 구독·`Set` 필터, 폴링 1건으로 전 종목 |
| `lib/bot.js` | `slotId`, `limits`, `orderLock`, `onHaltRequest`, `exitOnly`, `refreshing` (4.1). 기본값이면 v1과 동일 |
| `lib/bot-manager.js` (신규) | `BotManager`, `AccountLimits`, `MAX_SLOTS` 재수출 |
| `lib/slots.js` (신규) | 슬롯 기본값·검증·추가/삭제/복사 순수 함수, `migrateV1`, `loadSlotsSettings` |
| `lib/candle-cache.js` (신규) | `market|unit` 캐시, 신선도(다음 마감 전까지, 새 봉 미생성 시 15초 뒤 재요청 — v1.2.2 규칙), 진행 중 요청 공유 |
| `lib/market-rules.js` | `calcOrderKrw`에 `allowPartial` 옵션(기본 true) |
| `lib/brokers.js` | `LiveBroker.marketBuy/marketSell`의 `{ tag }` → identifier |
| `lib/store.js`, `lib/strategies.js`, `lib/backtest.js`, `lib/candles.js`, `lib/indicators.js` | 변경 없음 |
| `main.js` | 슬롯·매니저 연결로 재구성(2장 A1~A27). 차트 잔재 삭제(A16b), 포인트 계산은 `ui/points.js` 호출. 슬롯 UI는 `ui/slots.js`로 분리. `APP_VERSION = '2.0.0'` |
| `ui/slots.js` (신규) | 슬롯 목록(행 2줄, 다음 포인트 거리)·계좌 요약 렌더, 키보드 이동 |
| `ui/points.js` (신규) | `tradePoints`·`pointGap`·`nearestPoint`·`slotPointText` 순수 함수(6.1.1) |
| `ui/views.js` | `renderLogs(…, { market })` 종목 필터, `logsToCsv`에 슬롯 열, 슬롯 행 포맷 함수 |
| `ui/live-gate.js` | 변경 없음 (`ui/chart.js`는 v1.2.2에서 이미 삭제 — 다시 만들지 않음) |
| `index.html` | 계좌 요약·슬롯 목록 섹션, 시세 카드 `.market-row`의 마켓 선택·검색을 슬롯 편집 폼으로 이동(`#points`·`#recent-trades`는 유지), 로그 종목 선택, 버튼 4종, importmap에 새 모듈(`ui/points.js`·`ui/slots.js`·`lib/*` 신규) + 버전 2.0.0 |
| `style.css` | 슬롯 행·선택 띠·배지·2열 레이아웃, 기존 `.point`·`.recent-trades` 재사용, 375px 검증 |
| `package.json` | 버전 2.0.0, `test` 스크립트에 `tests/multi.test.js` 추가 |
| `tests/multi.test.js` (신규), `tests/feed.test.js`, `tests/lib.test.js`, `tests/index.html` | 9장 케이스. 기존 테스트는 유지(가짜 시계로 요청 간격 주입) |
| `server/README.md`, `server/.env.example`, `quickstart.html`, `DISCLAIMER.md` | 7장 문서 안내만. 서버 JS 변경 없음 |

## 9. 검증 체크리스트

### 9.1 자동 테스트 (`node --test`, 가짜 시계·가짜 fetch·가짜 웹소켓)
1. **요청 간격(회귀)**: 우선순위가 섞인 요청 3건 + `reserve()` → 실제 `fetch`·연결 시각 차가 모두 ≥ 10,500ms(기존 `feed.test.js` `minIntervalMs` 테스트와 같은 방식).
2. **우선순위·공정성**: P2 2건 대기 중 P1 1건 추가 → P1 먼저. P0 폴링이 계속 들어와도 P1이 2칸마다 1번 이상 나간다.
3. **중복 제거**: 같은 캔들 요청 2건 → fetch 1회, 두 호출 모두 같은 결과.
4. **429/418**: 429 → 기존 동작 유지(뒤 요청까지 함께 쉬고 1회 재시도 후 실패), 그 슬롯만 30초 뒤 재시도·다른 슬롯은 계속. 418 → 매니저가 전 슬롯 정지 + 오류 로그.
5. **피드 다중 구독**: `setMarkets(['KRW-BTC','KRW-ETH'])` → 연결 1개, 보낸 구독 메시지의 `codes`가 두 개. `setMarkets`에 `KRW-XRP` 추가 → 새 연결 없이 같은 소켓에 재전송 1회. 같은 집합 재설정 → 전송 없음. 집합 밖 코드 메시지는 무시.
6. **폴링 1건**: 웹소켓 실패 시 `/ticker?markets=KRW-BTC,KRW-ETH` 1건으로 두 종목 `onTicker`(응답 배열 전부). 폴링 간격 ≥ 10.5초, 연속 실패 시 최대 30초(기존 백오프 테스트 유지).
7. **재연결**: 다중 구독 상태에서 연결이 끊겼다 다시 붙으면 `onopen`에서 슬롯 마켓 전부를 1회 구독. 재연결은 `reserve()`(P0)를 거치고, 대기 중인 P1 캔들이 있으면 공정성 규칙대로 번갈아 나간다.
7b. **매수·매도 포인트(`ui/points.js`)**: v1.2.2 화면과 같은 값 — dip 미보유(전일 종가·하락폭 → 매수선), dip 보유(익절·손절선), vb 미보유(목표가)·보유("09:00 매도" 문구), ma/rsi(문구), 안전장치 손절·익절 추가. `pointGap` 방향·도달 판정, `nearestPoint`가 가장 가까운 선 선택, 정지·캔들 없음이면 "-"/"판정 대기". 포인트 계산이 업비트 요청을 만들지 않음(가짜 fetch 호출 0).
8. **잔고 경합(모의)**: 잔고 150,000원, 슬롯 A·B 각각 고정 100,000원, 같은 틱에 둘 다 매수 신호 → A만 체결, B는 "잔고 부족" 로그 + 포지션 없음 + 잔고 음수 없음. 같은 날 B 재시도 없음(dip).
9. **주문 직렬화(실거래 가짜 브로커)**: 두 슬롯 동시 매수 → `in_flight` 오류 없이 순서대로 2건, 두 번째는 첫 체결 후 잔고로 계산.
10. **계좌 합산 횟수 한도**: max 10, 보유 슬롯 2개, count 6 → 매수 허용(6+2+2=10). count 7 → 매수 거부, 보유 슬롯 매도는 허용, 미보유 슬롯 정지, 보유 슬롯 `exitOnly` → 매도 후 정지. KST 자정이 지나면 `buyHalt` 해제.
11. **계좌 손실 한도**: base 1,000,000, 5% → 두 슬롯 손실 합 −50,000 도달 시 10과 같은 처리.
12. **슬롯별 안전장치**: A만 손절 −3% 켬 → A만 손절, B는 그대로. A 1회 최대 50,000원 적용, B는 제한 없음.
13. **마이그레이션**: (a) 옛 설정+보유 포지션 → 슬롯 s1에 같은 수량·평단·원가·enteredAt, 옛 키 유지, `migrated2` 기록. (b) 두 번 실행해도 결과 동일. (c) `position.market ≠ settings.market` → 포지션이 s2(해당 마켓)로 이동, s1 미보유. (d) 옛 `running:true` → `wasRunning:['s1']`, 실행은 안 됨. (e) 옛 `dailyCount`(오늘) 이어서 셈. (f) 저장 데이터 없음 → 기본 슬롯 1개. (g) 설정 초기화 후 새로고침해도 옛 `settings`로 재이전 안 됨.
14. **슬롯 규칙**: 6번째 추가 거부, 중복 마켓 거부, 보유 중 삭제·마켓 변경 거부, 설정 복사 시 마켓 제외.
15. **기존 테스트 61개**(lib 44·feed 8·server 7·release 2) 무수정 통과(엔진 `limits` 없을 때 v1 동작, `setMarket` 별칭), `tests/release.test.js`(새 모듈 importmap 포함) 통과.

### 9.2 브라우저 (가짜 업비트 응답 + 실제 업비트 1회, 1280px·375px)
- 슬롯 3개(BTC dip, ETH rsi 15분, XRP ma 60분) 추가 → 웹소켓 1개(DevTools 네트워크 WS 1건), 세 종목 가격 갱신.
- 네트워크 탭에서 api.upbit.com 요청 간격이 모두 ≥ 10.5초(페이지 로드·전체 시작·슬롯 선택·백테스트 연타 포함).
- 전체 시작 진행 표시, 슬롯 선택 시 시세 카드(매수·매도 포인트·최근 매매 3건)·상세·백테스트가 그 종목으로 바뀜, 로그 종목 필터 동작.
- 슬롯 행 2줄째의 "다음 포인트까지 거리"가 시세 카드의 같은 선 거리와 일치, 가격을 조작해 선을 넘기면 "도달" 표시. 네트워크 탭에 차트용·포인트용 추가 요청 없음.
- 모의 경합 시나리오(가짜 가격 조작)로 잔고 부족 로그, 계좌 한도 도달 시 띠·슬롯 상태 변화.
- 새로고침 → 재개 배너에 실행 중이던 슬롯 목록 → 재개 시 그 슬롯만 시작.
- v1.x(v1.2.2 포함) 저장값이 있는 브라우저에서 v2 열기 → 포지션·잔고·로그 유지(가장 중요).
- 실거래 DRY-RUN: `ALLOWED_MARKETS=KRW-BTC`에서 ETH 슬롯 ▶ 비활성 + 안내, 전체 시작 대화상자, 두 마켓 매수·매도 후 서버 dry 장부가 마켓별로 맞음.
- 375px: 슬롯 5개 상태에서 가로 스크롤 없음, 터치 대상 44px, 키보드만으로 슬롯 선택·시작·정지, 스크린리더 라벨.
- 콘솔 앱 오류 0건.

## 10. 범위 밖 · 사용자 결정 필요

### 10.1 범위 밖
- 한 슬롯 안 분할 매수·피라미딩, 같은 마켓 여러 슬롯(서버 장부가 마켓별이라 불가).
- 슬롯 간 자금 배분 자동화(포트폴리오 리밸런싱), 종목 자동 추천.
- 여러 종목 동시 백테스트·포트폴리오 백테스트(선택 슬롯 1개만, v1과 같음).
- 서버 쪽 봇 실행(탭을 닫으면 멈춤은 v1과 같음), 서버 캔들 프록시(M7).
- 블로그 `index.html` 카드 문구 수정(Embed 단계에서 별도).

### 10.2 사용자 결정 필요 (★ = 권장안)
| # | 결정 | 선택지 |
|---|---|---|
| M1 | 최대 슬롯 수 | ★5개(차트 요청 없음 기준 정상 55.5초·웹소켓 끊김 108초 안 판정) / 3개(정상 34.5초·최악 66초) |
| M2 | 잔고가 설정 금액보다 적을 때 | ★주문 안 함("잔고 부족" 기록) / 남은 잔고만큼 부분 매수(v1 동작, 5,000원 이상이면) |
| M3 | 계좌 한도(하루 횟수·손실) 도달 시 | ★신규 매수 중단 + 미보유 슬롯 정지 + 보유 슬롯은 청산 전용으로 계속 / 지침안: 전 슬롯 즉시 정지(보유분 손절·청산도 멈춤) |
| M4 | 계좌 하루 주문 횟수 기본값 | ★새 사용자 20회, 기존 사용자는 저장값 유지 / 모두 10회 유지 |
| M5 | 비상 버튼 구성 | ★"모두 정지(매도 없음)"와 "전 종목 청산"을 따로 / 지침안: 비상 정지 한 버튼이 전 종목 시장가 매도 |
| M6 | 실거래 전체 시작 시 서버 미허용 마켓이 섞였을 때 | ★목록을 보여 주고 "허용된 슬롯만 시작" 선택 가능 / 지침안: 하나라도 미허용이면 시작 불가 |
| M7 | 실거래 모드 캔들을 로컬 서버가 대신 조회(Origin 없음 → 10초 제약 회피) | ★이번 버전 제외(모의·실거래 같은 경로 유지) / 포함(서버에 `/api/candles` 추가, 서버 코드 변경 발생) |
| M8 | 비중(%) 투자 방식의 기준 | ★그 시점 사용 가능 KRW(v1과 같음, 먼저 산 슬롯이 많이 가져감 — 화면에 안내) / 계좌 총평가액 기준(슬롯 간 공평, 계산 복잡) |
| M9 | 정지 슬롯의 매수·매도 포인트 | ★선택할 때만 캔들을 받아 시세 카드에 표시, 슬롯 행은 "-"(요청 최소) / 페이지 로드 때 모든 슬롯 캔들을 받아 행마다 표시(최대 5건 ≈ 55초 큐 점유, 그동안 다른 요청 지연) |
