# 백테스트 탭 이동 · 소수점 입력 · 백그라운드 실행 계획 (upbit-bot v2.5.0)

> 작성 2026-12-19 · 상태: **초안(사용자 승인 대기)** · 기준: v2.4.0(main, `package.json` 2.4.0 / 서버 1.1.0)
> 표기: **[확인 필요]** 공식 문서·실측으로 다시 확인 / **[결정 B#]** 사용자 결정 필요(7장)
> 기존 `spec.md`·`spec-multi.md`·`spec-simplify.md`·`spec-notify.md`의 규칙은 그대로 유효하며, 이 문서는 바뀌는 부분만 정의한다.

사용자 요청(원문):
> 백테스트 탭은 설정 탭 안으로, 매수 시작을 소숫점까지, 백그라운드에서 계속 실행가능하도록 해줘.

해석:
1. **백테스트**: 패널 탭 4개(봇·백테스트·로그·설정) → 3개(봇·로그·설정). 백테스트는 설정 탭 안의 한 절로 옮긴다.
2. **"매수 시작을 소숫점까지"**: 조정 매수가 **매수를 시작하는 기준인 "매수 하락폭(%)"**을 1% 미만 소수(예: 0.5%)까지 넣을 수 있게 한다. 지금도 소수 둘째 자리(1.25)는 되지만 **최솟값이 1**이라 0.5를 넣으면 "1~50 사이" 오류가 난다. 이것이 사용자가 막힌 지점으로 본다. 익절·손절(%)도 같은 규칙으로 맞춘다. 다른 해석은 3.5.
3. **백그라운드 계속 실행**: 탭을 다른 탭 뒤로 보내거나 창을 최소화하거나, 나아가 **탭·브라우저를 닫아도** 봇이 돌게 한다. 브라우저만으로는 "닫아도 계속"이 불가능하므로(4.1), 사용자 PC의 로컬 서버가 엔진을 돌리는 방식(B안)을 권장한다.

---

## 1. 개요와 바뀌는 점

| 항목 | v2.4.0 (지금) | v2.5.0 (변경 후) |
|---|---|---|
| 패널 탭 | 봇 · 백테스트 · 로그 · 설정 | **봇 · 로그 · 설정** (설정 탭 맨 위에 "백테스트" 접기 절) |
| 매수 하락폭(%) | 1~50, 소수 둘째 자리 | **0.1~50**, 소수 둘째 자리 |
| 익절 상승폭(%) | 1~100, 자릿수 검사 없음(입력 단계 0.5) | **0.1~100**, 소수 둘째 자리 |
| 손절 하락폭(%) | 1~50, 자릿수 검사 없음 | **0.1~50**, 소수 둘째 자리 |
| 안전장치 손절·익절(%) | 0 초과~50, 자릿수 검사 없음 | **0.1~50**, 소수 둘째 자리(같은 규칙) |
| 수수료 경고 | 없음 | 익절 ≤ 0.2%면 "왕복 수수료 0.1%를 빼면 남는 게 거의 없거나 손해" 경고(저장은 됨) |
| 숨겨진 탭 | 판정은 가격 수신마다 되지만 1초 주기 작업은 최대 1분에 1번으로 늦어짐, 절전·탭 정리 시 멈춤 | (A) 탭이 정리(discard)됐다 다시 열리면 **이유를 알려 주는 배너**, 설정 안내 |
| 탭·브라우저를 닫으면 | 봇 멈춤 | (B) **로컬 서버에서 실행 중이면 계속**. PC가 켜져 있고 절전하지 않는 동안 |
| 카톡 알림 | 브라우저가 서버에 보내 달라고 요청 | 서버 실행 중엔 **서버가 직접** 보냄(브라우저 경로는 꺼서 중복 방지) |
| 블로그(GitHub Pages) 화면 | 브라우저 모의만 | 그대로(브라우저 모의만) + 배너 안내만 추가 |
| 버전 | 2.4.0 (서버 1.1.0) | 2.5.0 (서버 1.2.0) |

```
[패널 탭 375px]
┌──────────────────────────────────┐
│  봇   │  로그  │  설정                 │ ← 3개, 한 칸이 넓어져 글자 잘림 없음
├──────────────────────────────────┤

[설정 탭 375px — 맨 위]
│ ▸ 백테스트 · 비트코인 BTC            │ ← <details>, 처음엔 닫힘(결정 B1)
│ ─ 실행 위치 ───────────────────── │ ← (B안) 새 절, 서버로 열었을 때만
│ ● 이 PC 서버에서 실행 중 · 3종목    │
│   탭을 닫아도 계속돼요(PC 절전 X)   │
│   [브라우저로 되돌리기]               │
│ ─ 계좌 한도 (전 종목 합산) ───────── │ ← 이하 기존 순서 그대로
│ …                                  │

[설정 탭 — 백테스트 펼침]
│ ▾ 백테스트 · 비트코인 BTC            │
│ 선택한 종목의 지금 설정으로 최근 일봉 │
│ 200개를 시험해요. …                  │
│ [백테스트 실행]                      │
│ 수익률 … 승률 … 거래 …               │ ← 기존 renderBacktest 그대로
│ ▸ 백테스트 안 닫힘: 탭 이동해도 결과 유지│

[봇 탭 매개변수 375px]
│ 매수 하락(%) 0.1~50 │ 매수가(원)       │
│ [ 0.5        ]      │ [142,533,750 ] │
│ 익절(%) 0.1~100     │ 손절(%) 0.1~50  │
│ [ 0.15       ]      │ [ 3          ] │
│ ⚠ 익절 0.15%는 왕복 수수료(0.1%)를 빼면 │ ← .notice, 오류 아님(시작 가능)
│   약 0.05%만 남아요. 슬리피지가 있으면 손해│

[계좌 카드 힌트 375px]
지금: 탭을 닫으면 봇도 멈춰요 · "모두 정지"는 매도하지 않아요
브라우저 실행: 탭을 닫으면 멈춰요(백그라운드 탭은 계속 · 설명) · …
서버 실행:     서버에서 실행 중 · 탭을 닫아도 계속(PC 절전 X) · …
```

---

## 2. 백테스트 탭 → 설정 탭 안

### 2.1 현재 구조(확인)
- `index.html`: `.tabs` 안 `#tab-bot`/`#tab-backtest`/`#tab-log`/`#tab-settings`, 패널 `#panel-backtest`(`#bt-slot-name`, `#backtest-btn`, `#backtest-error`, `#backtest-result`).
- `main.js initTabs()`: `[role="tab"]` 전체를 모아 클릭·좌우 화살표로 전환. **선택 탭을 저장하거나 URL 해시로 여는 코드는 없다**(새로고침하면 항상 "봇"). 따라서 해시·저장값 이전은 필요 없다. 다만 예전 즐겨찾기 등으로 `#backtest`·`#panel-backtest` 해시가 붙어 와도 아무 일도 없게 둔다(지금도 무시됨).
- `#tab-settings` 클릭 시 `refreshNotifyStatus()` 호출(유지).

### 2.2 변경
- `#tab-backtest` 버튼과 `#panel-backtest` 패널 삭제. 내용(문구·버튼·오류·결과, id 그대로)은 `#panel-settings` **맨 위** `<details class="bt-section" id="bt-section"><summary>백테스트 · <span id="bt-slot-name">-</span></summary> … </details>`로 옮긴다. id를 유지하므로 `main.js`의 `runBt`·`V.renderBacktest`·`bt-slot-name` 갱신 코드는 그대로 동작.
- 접기 여부: **`<details>` 권장(결정 B1 ★)**. 설정 탭은 이미 길다(계좌 한도·모의 계좌·서버·카톡·데이터·고지). 백테스트를 펼친 채 맨 위에 두면 매번 스크롤이 길어지고, 닫아 두면 한 줄. 결과가 나온 뒤에는 사용자가 닫기 전까지 열린 상태 유지(같은 세션). 열림 상태는 저장하지 않는다.
- 백테스트 실행 중 사용자가 다른 탭으로 가도 실행·결과는 그대로(지금과 같음).
- 키보드: `initTabs()`가 DOM의 탭을 모으므로 3개로 자동 축소. 좌우 화살표 순환(봇→로그→설정→봇), Home/End 키 추가(WAI-ARIA 탭 패턴, 선택). `<summary>`는 기본으로 Enter/Space 토글 가능.
- CSS: `.tabs [role="tab"]`는 flex라 3개로 늘어남. `.bt-section summary`는 기존 `.slot-safety summary` 스타일 재사용.
- "봇 탭" 문구 정리: 설정 탭 계좌 한도 설명의 "봇 탭에서 정해요"는 그대로. 백테스트를 부르던 다른 문구 없음(검색 결과 `index.html`·`main.js`에 "백테스트 탭" 문구 없음).
- 테스트: `tests/release.test.js` 등에서 `tab-backtest`·`panel-backtest`를 찾는 곳 없음(확인). 새 테스트로 "탭 3개, 설정 패널 안에 `#backtest-btn`" 정적 검사 추가.

---

## 3. 소수점 입력 (매수 하락폭·익절·손절)

### 3.1 범위·자릿수 (`lib/strategies.js PARAM_SPECS.dip`, 결정 B2 ★)

| key | 라벨 | 지금 | 변경 |
|---|---|---|---|
| `dropPct` | 매수 하락폭(%) | min 1, max 50, step 0.01, decimals 2 | **min 0.1**, max 50, step 0.01, decimals 2 |
| `risePct` | 익절 상승폭(%) | min 1, max 100, step 0.5 | **min 0.1**, max 100, step 0.01, **decimals 2** |
| `stopPct` | 손절 하락폭(%) | min 1, max 50, step 0.5 | **min 0.1**, max 50, step 0.01, **decimals 2** |

- 최솟값 0.1인 이유: 0보다 크면 이론상 되지만, 0.01% 같은 값은 매수 직후 호가 한 칸 움직임에도 익절·손절이 나 수수료만 낸다. 0.1을 바닥으로 두고 아래 경고로 안내한다.
- 슬롯 안전장치(`lib/slots.js validateSlotDetailed`)의 손절·익절(%)도 `0.1~50`, 소수 둘째 자리로 맞춘다(지금은 `>0 && ≤50`, 자릿수 검사 없음). 오류 문구 "손절 기준은 0.1~50%(소수 둘째 자리까지)".
- 화면 범위 표시(`renderStrategy`의 `.range`)는 PARAM_SPECS를 읽으므로 자동으로 `0.1~50`이 된다.
- 입력 파싱: 기존 `parseNum`(쉼표 제거·`Number`) 그대로. `.5`처럼 앞의 0이 없는 값도 허용(지금도 `Number('.5')=0.5`). 쉼표 소수점(`0,5`)은 지금처럼 쉼표를 천 단위로 보고 5가 되므로 **[Build 확인]**: 쉼표 뒤 자릿수가 3자리가 아니면 소수점으로 볼지 → 권장: 바꾸지 않고(한국 사용자는 점 사용), 오류 없이 값이 크게 바뀌는 일을 막기 위해 "%" 칸만 쉼표가 들어오면 오류 "소수점은 . 으로" 표시.
- 매수가(원) 연동(`ui/points.js dipDropFromPrice`·`dipPriceCheck`·`dipPriceBounds`): `DROP_SPEC`를 PARAM_SPECS에서 읽으므로 하한이 자동으로 0.1%가 된다. 매수가 최댓값 = 전일 종가 × 99.9%를 호가 내림. 저가 코인(예: 호가 단위가 가격의 0.1%보다 큰 경우)에서는 0.1%와 0.2%가 같은 호가로 내려갈 수 있으므로 힌트에 "실제 매수선"이 이미 표시되는 것으로 충분(기존 동작).

### 3.2 수수료 경고 (오류 아님, 저장·시작 가능)
업비트 원화 마켓 기본 수수료는 매수·매도 각 0.05%(`lib/market-rules.js FEE_RATE`)라 왕복 약 0.1%다. 익절선은 수수료 빼기 전 가격 기준(`strategies.js` 주석)이므로:
- `risePct ≤ 0.1` → `.notice` "⚠ 익절 0.1%는 왕복 수수료(약 0.1%)와 같거나 작아 익절해도 손해예요."
- `0.1 < risePct ≤ 0.2` → "⚠ 익절 0.15%는 왕복 수수료(약 0.1%)를 빼면 약 0.05%만 남아요. 슬리피지가 있으면 손해일 수 있어요."
- 슬롯 안전장치 익절(`tp-on`이 켜졌을 때)도 같은 규칙으로 `#live-max-warning` 옆에 한 줄.
- 계산은 순수 함수 `ui/points.js feeWarning(risePct, feeRate = FEE_RATE)` → 문구 또는 `''`. 테스트 대상.
- 매수 하락폭이 작을 때(예 0.1~0.5%) 경고: "하락폭이 작으면 거의 매일 매수할 수 있어요(하루 1회)" — 정보성 한 줄(`dropPct < 1`일 때만).

### 3.3 저장값 호환
- 저장 형식(`settings2.slots[].params.dip`, `safety.stopLoss.pct` 등)은 숫자 그대로라 **이전 작업 없음**. 기존 값(1 이상)은 새 범위 안이라 모두 유효.
- 기존 익절·손절에 소수 셋째 자리 이상 값(예: 손으로 1.375를 넣었던 경우)이 있으면 새 자릿수 검사에 걸린다. 처리: 불러올 때 고치지 않고, 봇 탭에 기존 오류 표시(`param-error`)가 떠서 시작 전에 사용자가 고치게 한다(실행 중이던 슬롯은 어차피 정지 상태로 복원). 실제로 그런 값이 들어 있을 가능성은 낮다(기본값 5·30, 입력 칸 단계 0.5).
- 서버 실행(B안)도 같은 `validateParams`를 쓰므로 규칙이 한 곳에서 관리된다.
- 백테스트(`lib/backtest.js`)는 params를 그대로 쓰므로 변경 없음.

### 3.4 로그·알림 표시
- `paramsText`(bot.js)는 숫자를 그대로 붙이므로 `하락 0.5% · 익절 0.15%`처럼 나온다. 변경 없음.
- 카톡 메시지(`lib/notify-format.js`)의 사유 `목표 수익 도달 +0.15%`도 그대로.

### 3.5 다른 해석 (결정 B3)
| 해석 | 내용 | 판단 |
|---|---|---|
| ★ 매수 하락폭(%)을 1 미만 소수까지 | 위 3.1 | 가장 그럴듯함(지금 0.5를 넣으면 오류가 나는 유일한 칸) |
| 매수가(원)를 소수로 | 저가 코인(예: 1원 미만 호가)의 매수가 입력 | 이미 됨(`parseNum`·`fmtPrice`가 소수 지원, 호가 단위로 내림) — 확인만 |
| 투자 금액·바로매수 금액을 소수로 | 원 단위 소수 | 업비트 원화 주문은 원 단위라 의미 없음 |
| 바로매수를 수량(코인 개수, 소수)으로 | "0.001 BTC 사기" | 새 기능. 원하면 별도 계획 |

---

## 4. 백그라운드 계속 실행

### 4.1 조사 결과 (공식 자료, 확인일 2026-12-19)

| 항목 | 내용 | 출처 |
|---|---|---|
| 크롬 타이머 기본 제한 | 숨겨진 페이지의 타이머는 1초에 1번 확인(basic throttling) | [Heavy throttling of chained JS timers beginning in Chrome 88](https://developer.chrome.com/blog/timer-throttling-in-chrome-88) |
| 크롬 강한 제한(intensive throttling) | 페이지가 **5분 넘게 숨겨짐** + 연쇄 타이머(chain count ≥ 5, `setInterval` 포함) + **30초 이상 소리 없음** + WebRTC 미사용이면 타이머를 **1분에 1번**만 확인. 예외는 WebRTC뿐이고 **웹소켓은 예외로 적혀 있지 않음** | 같은 문서 |
| 크롬 메모리 절약(Memory Saver) | 한동안 안 본 백그라운드 탭을 **폐기(discard)**. 페이지가 메모리에서 사라지고, 다시 탭을 누르면 **자동 새로고침**. 폐기 때 `beforeunload`/`unload` 이벤트가 **안 옴**. 새로고침 후 `document.wasDiscarded === true` | [What developers need to know about Chrome's Memory and Energy Saver modes](https://developer.chrome.com/blog/memory-and-energy-saver-mode) |
| 메모리 절약 예외·설정 | 소리·영상 재생, 화면 공유, 알림, 다운로드, 입력 중인 폼, **고정(pinned) 탭**, USB·블루투스 연결 탭은 비활성화 안 함. 설정 > 성능 > **"항상 활성 상태로 유지할 사이트"**에 주소 추가 가능 | [Personalize Chrome performance (Chrome 고객센터)](https://support.google.com/chrome/answer/12929150?hl=en) |
| 크롬 에너지 절약 + 정지(freeze) | Chrome 133부터 에너지 절약 모드가 켜져 있으면, **5분 넘게 숨겨지고 조용하며 CPU를 많이 쓰는** 탭을 **정지(freeze)**: 타이머·네트워크 이벤트 처리·Promise가 멈춤(메모리엔 남고 다시 보면 이어서 실행). 에너지 절약은 **전원 연결 시 켜지지 않음**(배터리 분리·부족 시 자동) | [Freezing on Energy Saver](https://developer.chrome.com/blog/freezing-on-energy-saver), [Chrome 고객센터](https://support.google.com/chrome/answer/12929150?hl=en) |
| 엣지 절전 탭(Sleeping tabs) | **Edge 152부터 기본 15분**(이전 2시간) 안 본 탭을 재움: "탭 안에서 실행되는 모든 것을 멈춤". 소리 재생 중인 탭은 예외. 며칠 지나면 폐기(새로고침). 설정 > 시스템 및 성능 > 성능 > "항상 활성 상태로 유지할 사이트" | [Microsoft Edge Blog, 2026-12-16](https://blogs.windows.com/msedgedev/2026/12/16/edge-makes-the-most-of-your-memory-with-improved-sleeping-tabs/) |
| 화면 꺼짐 방지(Wake Lock) | 문서가 **숨겨지면 자동 해제**, 숨겨진 상태에서 요청하면 거부. 화면이 꺼지는 것만 막는 "권고" 수준 | [W3C Screen Wake Lock API](https://w3.org/TR/wake-lock/) |
| Node 내장 웹소켓 | Node 21에서 내장 WebSocket 클라이언트 도입, **22.4.0에서 안정(stable)** | [Node.js — WebSocket client](https://nodejs.org/en/learn/getting-started/websocket) |
| 업비트 Origin 한도 | Origin 헤더가 있는 시세 REST·웹소켓 시세는 **10초당 1회**. Origin을 넣지 않으면 해당 없음. 응답 `Remaining-Req`의 `group=origin`으로 확인 가능 | [업비트 변경 공지 origin_rate_limit](https://docs.upbit.com/kr/changelog/origin_rate_limit) |

정리:
- **보이는 탭이나 5분 미만 숨긴 탭**: 지금도 잘 돈다. 판정은 웹소켓 가격 수신(네트워크 이벤트)마다 일어나고, 1초 주기 작업은 1초에 1번.
- **5분 넘게 숨긴 탭(크롬)**: 1초 `tick`이 1분에 1번으로 늦어진다. 하지만 가격 판정(`onTicker → manager.onPrice`)은 타이머가 아니라 웹소켓 메시지로 일어나므로 계속된다. 늦어지는 것은 일봉 재조회(09:00:05 → 최대 약 1분 늦게), 다음 판정 표시, 웹소켓 끊김 감지·폴링 대체(폴링이 1분 간격으로 늦어짐)다. 조정 매수(일봉 기준)에는 큰 문제가 없다. **[확인 필요: 웹소켓 PING(30초)·감시(75초) 타이머가 1분으로 늦어질 때 업비트가 연결을 끊는지 — 실측]**
- **탭 폐기(크롬 메모리 절약, 엣지 며칠 후)**: 페이지가 사라져 **봇이 조용히 멈춘다**. 다시 열면 "정지 상태로 복원" 배너만 뜬다(기존 동작). 이번에 가장 흔한 "백그라운드에서 멈춤" 원인으로 보인다.
- **탭 정지(엣지 절전 탭 15분, 크롬 에너지 절약)**: 웹소켓 메시지 처리까지 멈춰 **판정 자체가 없다**. 다시 보면 이어서 돌지만 그 사이 신호는 놓친다(기존 "중단 구간" 경고).
- **탭·브라우저 닫기, PC 절전·종료**: 브라우저 방식으로는 막을 수 없다.

### 4.2 선택지 비교

| | A. 브라우저 유지형 | **B. 로컬 서버 실행형** ★ | C. 클라우드 24시간 서버 |
|---|---|---|---|
| 엔진 위치 | 브라우저 탭 | 내 PC의 Node 서버(`server/`) | 외부 서버(VPS 등) |
| 탭 숨김·최소화 | 판정 계속(타이머만 늦음) | 영향 없음 | 영향 없음 |
| 탭 정리·절전 탭 | 멈춤 → 설정 안내로 회피 | **영향 없음** | 영향 없음 |
| 탭·브라우저 닫기 | **멈춤** | **계속** | 계속 |
| PC 절전·종료 | 멈춤 | 멈춤(절전 끄기 안내) | 계속 |
| 모의투자 | 됨 | 됨(서버로 열었을 때) | 됨 |
| 블로그 화면 | 됨 | 안 됨(서버 주소로 열어야) | — |
| 업비트 한도 | Origin 10초 1회 | Origin 없음 → 일반 한도 **[확인 필요: Node 요청에 Origin이 붙지 않음 — `Remaining-Req` 실측]** | 일반 한도 |
| 키 보관 | 서버 `.env`(실거래) | 서버 `.env`(그대로) | **외부 서버에 키** — 유출 위험 |
| 비용 | 없음 | 없음(PC 전기) | 월 비용 |
| 작업량 | 작음 | 큼(서버 엔진·동기화·이전) | 큼 + 운영 |
| 판단 | 모든 사용자에게 기본 개선으로 **함께** 적용 | **권장**: "닫아도 계속"을 만족하는 유일한 무료·키 안전 방식 | 범위 밖 |

C를 넣지 않는 이유: API 키를 남의 서버에 두게 되고(이 프로젝트의 "키는 내 PC `.env`에만" 원칙과 충돌), 서버 비용·보안 업데이트·업비트 허용 IP 관리가 생긴다. 배포자가 운영하면 투자 대행처럼 보일 위험도 있다. 원하는 사용자는 B를 그대로 상시 켜 둔 PC나 미니 PC에서 돌리면 된다(README에 한 줄).

**권장: A의 작은 개선(4.3) + B(4.4)를 단계적으로(4.8).** 블로그(GitHub Pages) 화면은 서버가 없으므로 A만 적용된다.

### 4.3 A. 브라우저 유지형 개선 (모든 화면, 작게)
1. **폐기 감지 배너**: 시작 시 `document.wasDiscarded`가 true이고 이전 실행 슬롯(`manager.restored`)이 있으면 기존 복원 배너 문구를 바꾼다: "브라우저가 메모리를 아끼려고 이 탭을 정리해서 봇이 멈췄어요(그 사이 매매 없음). [재개] · 막으려면: 크롬/엣지 설정 > 성능 > '항상 활성 상태로 유지할 사이트'에 이 주소 추가 또는 탭 고정." 엣지인지 크롬인지는 구분하지 않는다(둘 다 같은 메뉴 이름).
2. **정지(freeze) 기록**: `document.addEventListener('freeze'|'resume')`(Page Lifecycle, 크롬·엣지만)로 resume 때 "브라우저가 탭을 멈췄다가 다시 깨움(hh:mm~hh:mm)" 로그를 남기고 실행 슬롯을 `heartbeat({force:true})`(기존 visibilitychange 처리와 같은 함수로 묶음). 지원 안 되는 브라우저는 기존 `GAP_MS` 경고가 같은 역할.
3. **상태 저장 시점**: 폐기 때 `beforeunload`가 오지 않으므로 `visibilitychange`(hidden)에서 `manager.flush()`·로그 저장을 즉시 실행(지금은 250ms 디바운스 저장이라 대부분 이미 저장됨 — 보강).
4. **힌트 문구**: 계좌 카드 힌트를 "탭을 닫으면 멈춰요(다른 탭으로 가도 계속 · [설명])"로. [설명]은 위 1의 설정 방법과 "PC 절전 시 멈춤"을 담은 작은 `<details>`나 확인 창.
5. **하지 않는 것**: 무음 오디오 재생(크롬 문서상 무음은 예외로 치지 않음, 사용자를 속이는 방식), Web Worker 타이머 이전(가격 판정은 이미 이벤트 기반이라 이득이 작고 정지·폐기는 못 막음 **[확인 필요: 워커 타이머의 강한 제한 적용 여부]**), Wake Lock(숨기면 풀려 이 문제와 무관 — 결정 B7에서 선택 기능으로만).

### 4.4 B. 로컬 서버 실행형 — 구조

```
[브라우저 http://localhost:8787/ (화면·조작만)]        [로컬 서버 server/ (엔진)]                     [업비트·카카오]
 시작 시 GET /api/engine/status ───────────────────▶  owner: 'server' | 'browser' | 'none'
   owner=server → 브라우저 엔진 만들지 않음(원격 보기)
 1~2초마다 GET /api/engine/state?since=<로그번호> ──▶  설정·슬롯 상태·계좌 요약·가격·새 로그
 버튼(시작·정지·바로매수·매도·설정 저장) ─POST────▶  같은 BotManager 메서드 호출
                                                     BotManager(lib/bot-manager.js 그대로)
                                                       ├ BotEngine×N(lib/bot.js 그대로)
                                                       ├ 가격: createPriceFeed(lib/upbit-public.js, Node WebSocket) ─▶ 업비트 WS/REST(Origin 없음)
                                                       ├ 캔들: createPublicClient + candle-cache ─▶ 업비트 REST
                                                       ├ 브로커: PaperBroker(파일 저장) 또는 LiveBroker(→ 같은 서버 /api/orders, 기존 검증 그대로)
                                                       ├ 저장: 파일 기반 storage(createStore 재사용) server/data/engine.json
                                                       └ 알림: 엔진 'log'(buy/sell) → kakao.send(서버 안에서 직접) ─▶ 카카오
```

핵심 원칙:
- **엔진 코드는 새로 쓰지 않는다.** `lib/bot.js`·`lib/bot-manager.js`·`lib/brokers.js`·`lib/strategies.js`·`lib/candle-cache.js`·`lib/upbit-public.js`는 이미 DOM을 쓰지 않는다(`upbit-public.js` 첫 주석, `BotManager extends EventTarget` — Node 전역에 있음). 서버는 이것들을 `import`해서 쓰는 얇은 호스트(`server/engine-host.js`)만 새로 만든다.
- **실행 주체는 한 곳뿐**(4.6 이중 실행 방지).
- **실거래 주문 경로 불변**: 서버 엔진의 LiveBroker는 지금처럼 `/api/orders`를 거친다(같은 서버로 루프백 요청, 로컬 토큰 포함). `ALLOWED_MARKETS`·`MAX_ORDER_KRW`·`DAILY_MAX_ORDERS`·`DRY_RUN`·보유 장부(`ledger.js`) 검사가 그대로 적용된다. 루프백 대신 함수 직접 호출로 바꾸는 최적화는 나중(결정 B8).

#### 4.4.1 실행 모드 전환 흐름
1. 사용자가 `http://localhost:8787/`로 연다(서버 실행 상태). 설정 탭 "실행 위치" 절에 "지금: 이 브라우저 탭에서 실행" + **[서버에서 실행으로 옮기기]** 버튼.
2. 누르면 확인 창: "봇을 이 PC의 서버로 옮깁니다. 탭·브라우저를 닫아도 계속 돌아요(PC가 켜져 있고 절전하지 않는 동안). 실행 중인 종목은 잠깐 멈췄다가 서버에서 다시 시작합니다." + 로컬 토큰 입력(이미 세션에 있으면 생략).
3. 브라우저: 실행 중 슬롯 목록을 기억 → 모든 브라우저 엔진 정지(매도 없음) → 저장 → `POST /api/engine/import`로 이전 데이터 전송(4.5.2) → 서버가 검증·저장 후 기억한 슬롯을 시작 → 브라우저는 "원격 보기"로 전환.
4. 되돌리기: **[브라우저로 되돌리기]** → 서버 엔진 전체 정지(매도 없음) → `GET /api/engine/export`로 받은 상태를 브라우저 저장소에 덮어씀 → 서버 owner=none → 브라우저 엔진 생성(정지 상태, 기존 "재개" 배너).
5. 서버를 다시 켰을 때(재부팅 등): 서버 엔진은 저장된 상태를 읽고, **직전에 실행 중이던 슬롯을 자동 재개할지**는 결정 B5(★ 모의는 자동 재개, 실거래는 정지 상태로 두고 화면·카톡으로 알림).

#### 4.4.2 원격 보기(브라우저)
- `main.js`에 "엔진 어댑터" 한 겹: `localEngineAdapter`(지금의 `manager`)와 `remoteEngineAdapter`(서버 API 호출). 화면 코드가 쓰는 것(`engineOf(id).state`, `running`, `lastResult`, `nextEvalAt`, 로그 이벤트, 계좌 요약)을 원격 어댑터가 폴링 결과로 채운다.
- 가격: 원격 보기에서도 화면 가격은 서버가 주는 값(state 응답의 `prices`)을 쓴다 → 브라우저의 Origin 10초 한도 요청이 거의 없어진다(백테스트·정지 종목 미리보기 캔들만 브라우저가 직접 받음, 결정 B9에서 서버 경유 선택 가능).
- 편집: 슬롯 설정은 **정지 슬롯만** 편집 가능(지금과 같음). 입력 변경은 300ms 디바운스로 `PUT /api/engine/settings`, 서버가 `normalizeSettings2`·`validateSlotDetailed`로 검증 후 저장·적용. 실패하면 화면에 오류, 서버 값으로 되돌림.
- 서버 연결이 끊기면: 상단 칩 "서버 응답 없음", 모든 조작 버튼 잠금, "서버가 꺼졌다면 봇도 멈춘 상태입니다" 안내. 브라우저가 대신 엔진을 켜지 않는다(이중 실행 방지).

### 4.5 B. API · 저장 · 이전 · 보안

#### 4.5.1 API (`server/server.js` 라우팅 + 신규 `server/engine-host.js`, 모두 `X-Local-Token` 필수, JSON)

| 메서드·경로 | 내용 |
|---|---|
| `GET /api/engine/status` | `{ owner:'server'|'none', mode:'paper'|'live', running:[slotId], startedAt, lastSave, version }` — 토큰 없이도 `owner`만은 `/health`에 포함(화면이 로그인 전에 원격 보기 여부를 알도록) |
| `POST /api/engine/import` | 바디 `{ mode, settings2, bot2, paper?, logs?, resume:[slotId], force? }`. owner=server이고 `force`가 없으면 409. 검증(`normalizeSettings2`, 슬롯 수 ≤ 5, 마켓 형식, 값 크기 ≤ 1MB). 저장 후 owner=server, `resume` 슬롯 시작 |
| `GET /api/engine/export` | 저장 키 전체(`settings2`, `bot2:<mode>`, `paper`, `logs:<mode>`) — 되돌리기용 |
| `POST /api/engine/release` | 전 엔진 정지(매도 없음) → owner=none |
| `GET /api/engine/state?since=N` | `{ settings2, slots:{id:{state,lastResult,nextEvalAt,running}}, summary(computeAccountSummary), prices, feed, logs:[seq>N], seq, halt }` |
| `PUT /api/engine/settings` | 정지 슬롯 설정·계좌 한도·슬리피지 저장(실행 중 슬롯 변경은 400) |
| `POST /api/engine/slots` / `DELETE /api/engine/slots/:id` | 종목 추가·삭제(기존 `addSlot`/`removeSlot` 규칙: 정지+미보유만 삭제) |
| `POST /api/engine/start` | `{ ids:[…] }` 시작(전체 시작 포함). 실거래는 4.5.4 |
| `POST /api/engine/stop` | `{ ids:[…] }` 또는 `{ all:true }` |
| `POST /api/engine/halt` / `POST /api/engine/liquidate` | 기존 "모두 정지"·"전 종목 청산"과 같은 매니저 메서드 |
| `POST /api/engine/buy` | 바로매수·추가매수 `{ id, krw, startAfter }` |
| `POST /api/engine/sell` | 보유분 시장가 매도 `{ id }` |
| `POST /api/engine/paper/reset` | 모의 계좌 초기화 |

- 동기화 방식: **짧은 폴링(결정 B11 ★ 화면이 보일 때 1초, 숨겨지면 10초)**. SSE(`EventSource`)는 헤더에 토큰을 못 넣어 토큰을 URL에 넣어야 하므로 피한다. 응답은 작게(로그는 `since` 이후만, 슬롯 5개).
- 같은 작업 중복 클릭: 서버는 매니저 `orderLock`을 그대로 쓰므로 주문은 직렬화된다. 조작 API에 `requestId`(브라우저 생성)를 받아 30초 동안 같은 id는 첫 결과를 돌려준다.

#### 4.5.2 저장 · 기존 localStorage 상태 이전
- 서버 저장소: `server/data/engine.json`(권한 0600, `ledger.js`와 같은 "임시 파일에 쓰고 rename" 방식). 내용은 **브라우저 localStorage와 같은 키·값**(`settings2`, `bot2:paper`, `bot2:live`, `paper`, `logs:paper`, `logs:live`, `notice:*`). `lib/store.js createStore({ storage })`에 `getItem/setItem/removeItem`을 가진 파일 storage를 넘겨 그대로 재사용 → 저장 형식 변환 코드가 필요 없다.
- 쓰기 빈도: 매니저가 이미 250ms 디바운스로 저장. 서버는 추가로 최소 1초 간격으로 묶어 파일 쓰기(디스크 부담 방지), 종료 신호(SIGINT/SIGTERM, Windows 콘솔 닫기)에서 즉시 저장.
- 이전(import) 내용: 브라우저 저장소에서 위 키들을 읽어 그대로 보냄. 로그는 최근 500건만. 토큰·테마·마켓 목록 캐시는 보내지 않음.
- 브라우저 쪽 원본은 지우지 않고 `engineOwner: 'server'` 표시만 저장(되돌리기·서버 고장 시 복구용). 원격 보기 동안 브라우저 저장 값은 읽기 전용 백업.
- 깨진 파일: `engine.json.bad-<시각>`으로 보관하고 빈 상태(owner=none)로 시작, 콘솔·화면 경고(ledger와 같은 정책).
- 모의 계좌는 브라우저 것과 서버 것이 **하나**가 된다(이전 시 브라우저 값이 서버로 이동). 블로그(Pages) 화면의 모의 계좌는 출처(origin)가 달라 원래부터 별개 — 바뀌지 않음.

#### 4.5.3 서버의 업비트 요청
- `createPublicClient({ minIntervalMs: 0 })` — Origin이 없으면 10초 간격이 필요 없다. 기본 토큰 버킷(초당 5회, `RATE_PER_SEC`)과 429·418 처리는 그대로. **[확인 필요: Node `fetch`·내장 `WebSocket`이 Origin 헤더를 보내지 않는지 — 첫 응답의 `Remaining-Req`가 `group=origin`이 아닌지 서버 로그로 확인. 만약 `origin`이면 자동으로 10.5초 간격으로 되돌리는 안전장치]**
- 실시간 가격: Node ≥ 22.4이면 내장 `WebSocket`(`createPriceFeed`의 `WebSocketImpl` 주입), 없으면 REST 티커 폴링 2초(`POLL_MS`). `package.json` engines는 `>=18` 유지하되 README에 "백그라운드 실행은 Node 22 이상 권장"(결정 B6).
- 일봉 재조회·heartbeat: 서버의 `setInterval(tick, 1000)` — 브라우저 제한 없음.

#### 4.5.4 보안
- 모든 엔진 API: 기존 `checkToken`(로컬 토큰, 실패 반복 시 1분 잠금), 기존 Origin 검사(같은 출처 또는 `ALLOWED_PAGES_ORIGIN`만), `127.0.0.1`에만 바인딩(기존).
- **블로그(Pages) 출처에서의 엔진 조작은 막는다**: `ALLOWED_PAGES_ORIGIN`이 설정돼 있어도 `/api/engine/*`는 같은 출처(localhost:8787)에서만 허용. 블로그 화면은 지금처럼 브라우저 모의만.
- 실거래 시작: 서버 엔진이 `mode:'live'`로 처음 슬롯을 시작할 때, 기존 3단계 진입 창(고지·체크·"실거래 시작" 문구)을 거친 요청만 받는다 — 요청 바디 `confirmPhrase:'실거래 시작'` + 토큰. 서버는 "실거래 무장(armed)" 상태를 메모리에만 두어 **서버를 재시작하면 다시 진입 창을 거쳐야** 한다(결정 B5와 연결).
- 로그·상태 응답에 API 키·카카오 토큰·로컬 토큰을 넣지 않는다(기존 원칙).
- 서버가 판단을 바꾸지 않는다: 매매 판정·주문 크기 계산은 같은 lib 코드라 브라우저 실행과 결과가 같다(테스트로 보장, 6장).

#### 4.5.5 카톡 알림을 서버에서 직접
- 엔진 `log` 이벤트(buy/sell, 설정에 따라 error·halt)를 `lib/notify-format.js formatTradeText`로 만들어 `kakao.send({ id: notifyId(entry), text })` 직접 호출. 중복 방지 id는 지금과 같은 `notifyId`.
- 알림 설정(`settings2.notify`: 켜기·모의 포함·경고 포함)은 서버 저장소의 값을 따른다. 설정 탭에서 바꾸면 `PUT /api/engine/settings`로 함께 저장.
- 원격 보기 중에는 브라우저 `createNotifier` 큐를 **끈다**(같은 체결을 두 번 보내지 않게). 서버 `kakao.send`의 id 중복 방지(spec-notify)가 이중 안전장치.
- 결과: 탭을 닫아도 체결 카톡이 온다(서버가 켜져 있는 동안). spec-notify N6("서버 꺼짐 동안 못 보낸 알림은 버림")은 그대로.

#### 4.5.6 Windows 시작 시 자동 실행 · 절전 (선택, 결정 B7)
- `server/start-windows.bat`은 그대로. 자동 실행은 **README 안내만**(코드로 레지스트리·작업 스케줄러를 건드리지 않음): ① `Win+R` → `shell:startup` → 시작 폴더에 `start-windows.bat` 바로 가기 넣기. ② 맥은 로그인 항목에 `start-mac.command` 추가.
- 절전: "설정 > 시스템 > 전원 > 화면 및 절전 > 전원 연결 시 절전 모드: 안 함"(노트북은 덮개 닫기 동작도) 안내. **[확인 필요: Windows 11 최신 메뉴 이름 — README 작성 때 Microsoft 지원 문서로 확인]**
- 서버 콘솔에 "PC가 절전에 들어가면 봇도 멈춥니다" 한 줄. 서버는 heartbeat 간격이 크게 벌어지면(기존 `GAP_MS` 90초) 이미 "중단 구간" 경고를 남기므로, 절전에서 깨어났을 때 로그·카톡(경고 알림 켠 경우)으로 알 수 있다.

### 4.6 이중 실행 방지 (가장 중요한 위험)
같은 계좌·같은 모의 잔고를 두 엔진이 동시에 돌리면 중복 매수·잔고 꼬임이 생긴다.
1. **서버가 owner의 유일한 기준**: `engine.json`의 `owner`. owner=server인 동안 `/api/orders`(브라우저 LiveBroker 경로)는 **서버 엔진에서 온 요청만** 받는다(루프백 요청에 서버 내부 비밀 헤더 `X-Engine-Key`, 서버 시작 때 무작위 생성·메모리에만). 브라우저가 옛 코드로 실거래 주문을 보내도 409 "서버 엔진 실행 중".
2. **브라우저는 시작 시 반드시 확인**: 서버로 열린 화면은 `/health`(owner 포함)를 먼저 읽고, owner=server면 브라우저 엔진을 만들지 않는다. 서버 응답이 없으면 브라우저 엔진을 만들되 **"재개" 버튼을 잠금** + "서버 상태를 확인할 수 없어요(서버가 엔진을 돌리고 있을 수 있음)" 안내 — 모의는 [그래도 브라우저에서 실행] 확인 창 후 허용, 실거래는 서버가 없으면 원래 불가.
3. **브라우저 탭 여러 개**: 지금도 같은 주소를 두 탭으로 열면 두 엔진이 생길 수 있다(기존 위험). 이번에 `BroadcastChannel('upbit-bot')`으로 "엔진 소유 탭" 한 개만 실행하도록 막는다(나중 탭은 "다른 탭에서 실행 중" 원격 보기 없이 잠금 표시). Web Locks API(`navigator.locks.request('upbit-bot-engine')`)를 쓰면 탭이 닫힐 때 잠금이 자동으로 풀려 더 단순 **[Build 선택: Web Locks 우선, 미지원 시 BroadcastChannel]**. 참고: 크롬 문서상 Web Lock을 잡은 탭은 에너지 절약 정지 예외 조건과 관련 있음 — 부수 효과일 뿐 이것에 기대지 않는다.
4. 이전(import)·되돌리기(release)는 "모두 정지 → 저장 → 넘김 → 시작" 순서로만, 중간 실패 시 양쪽 다 정지 상태로 남긴다(돈이 움직이는 쪽보다 멈추는 쪽으로 실패).

### 4.7 블로그(GitHub Pages) 화면
- 서버가 없으므로 B 관련 UI("실행 위치" 절)는 숨김. 4.3(폐기 배너·힌트·freeze 로그)만 적용.
- `ALLOWED_PAGES_ORIGIN`으로 블로그 화면에서 로컬 서버에 연결해 실거래를 쓰는 기존 경로도 유지하되, 이 경우 엔진은 브라우저에 있다(B로 옮기려면 localhost 화면에서 해야 한다는 안내).

### 4.8 단계적 도입 순서
| 단계 | 내용 | 효과 | 버전 |
|---|---|---|---|
| 1 | 2장(탭)·3장(소수점)·4.3(A 개선) | 요청 1·2 완료, 백그라운드 멈춤 원인 안내 | v2.5.0 |
| 2 | 4.4~4.6의 **모의투자** 서버 실행(import/export, 원격 보기, 폴링, 서버 카톡) | 닫아도 계속(모의) | v2.5.0 |
| 3 | 서버 실행 **실거래**(armed, `X-Engine-Key`, 자동 재개 정책) | 닫아도 계속(실거래) | v2.5.0 또는 v2.6.0(결정 B10) |
| 4 | (선택) 루프백 대신 직접 호출, 백테스트 서버 경유 | 정리 | 이후 |

단계 2와 3을 나누는 이유: 실거래는 이중 실행 시 실제 돈이 움직이므로 모의에서 동기화·이전을 먼저 검증한다.

---

## 5. 파일별 변경 목록

| 파일 | 변경 |
|---|---|
| `index.html` | `#tab-backtest`·`#panel-backtest` 삭제, `#panel-settings` 맨 위 `<details id="bt-section">`, "실행 위치" 절(`#run-where`), 계좌 힌트 문구, 버전 2.5.0 쿼리 |
| `style.css` | `.bt-section`, `.run-where`, 수수료 경고 `.notice` 재사용 |
| `main.js` | `initTabs` Home/End, `APP_VERSION` 2.5.0, 수수료·작은 하락폭 경고 렌더, 폐기 배너·freeze/resume·hidden 시 즉시 저장, 엔진 어댑터(로컬/원격), 이전·되돌리기 흐름, 원격 보기 시 notifier 끄기, 탭 하나만 실행(Web Locks) |
| `lib/strategies.js` | `PARAM_SPECS.dip` 최솟값 0.1, step 0.01, decimals 2(세 값) |
| `lib/slots.js` | 안전장치 손절·익절 0.1~50·소수 둘째 자리 |
| `ui/points.js` | `feeWarning()`, (DROP_SPEC 자동 반영 확인) |
| `ui/live-gate.js` | 서버 실행 실거래의 `confirmPhrase` 전달 |
| `ui/notify.js` | `enabled` 외부 끄기 스위치(원격 보기) |
| **`ui/remote.js`** (신규) | 서버 엔진 API 클라이언트 + 폴링 + 원격 어댑터 |
| `lib/store.js` | 변경 없음(storage 주입 이미 지원) — 확인만 |
| `lib/upbit-public.js` | `Remaining-Req` `group=origin` 감지 시 `minIntervalMs` 자동 상향 훅(서버용) |
| **`server/engine-host.js`** (신규) | 파일 storage, BotManager 생성, 가격 피드·캔들 캐시, tick, import/export/release, owner, 카톡 연결 |
| **`server/file-storage.js`** (신규) | `getItem/setItem/removeItem` + 묶음 쓰기 + 원자적 저장 |
| `server/server.js` | `/api/engine/*` 라우팅, `/health`에 `owner`, owner=server일 때 `/api/orders`에 `X-Engine-Key` 요구, 엔진 API는 같은 출처만, 종료 시 저장, 버전 1.2.0 |
| `server/package.json` | 1.2.0 |
| `server/README.md` | ⑫ "탭을 닫아도 계속 돌리기(서버 실행)", Node 22 권장, 자동 실행·절전 안내 |
| `quickstart.html` | 서버 실행 한 단락 |
| `package.json` | 2.5.0, 테스트 목록에 `bg.test.js` |
| **`tests/bg.test.js`** (신규) | 6.1 항목 |

블로그의 다른 파일(루트 `index.html` 등)은 건드리지 않는다.

---

## 6. 검증 체크리스트

### 6.1 자동 테스트 (`node --test`, 네트워크 없음)
- [ ] `validateParams`: dropPct 0.1·0.5·50 통과, 0.09·0·50.01 실패, 0.123 실패(자릿수); risePct 0.1·0.15·100 통과; stopPct 0.1 통과.
- [ ] `validateSlotDetailed` 안전장치 손절·익절 0.1~50·자릿수.
- [ ] 기존 저장값(1·5·10·30 등) 모두 유효 — 이전 없음 확인.
- [ ] `dipPriceCheck`·`dipPriceBounds`가 0.1% 하한 반영, 매수가 → 하락폭 0.5% 왕복.
- [ ] `feeWarning`: 0.1 → 손해 문구, 0.15 → 남는 폭 문구, 0.21 → 빈 문자열.
- [ ] 백테스트·`evaluate`가 dropPct 0.5에서 매수선 = 전일 종가 × 99.5%.
- [ ] 파일 storage: 저장·읽기·깨진 파일 보관·원자적 쓰기.
- [ ] engine-host(가짜 fetch·가짜 WebSocket·가짜 시계): import → 실행 → 가격 틱으로 매수 → 로그 seq 증가 → export 값이 브라우저 형식과 같음.
- [ ] owner=server일 때 `/api/orders`가 `X-Engine-Key` 없는 요청을 409로 거부, 있는 요청은 기존 검증(허용 마켓·최대 금액) 그대로.
- [ ] `/api/engine/*` 토큰 없음 401, 블로그 출처 403, 실행 중 import 409, 실행 중 슬롯 설정 변경 400.
- [ ] 서버 재시작 시 모의 자동 재개·실거래 정지 상태 유지(B5 ★ 기준), armed 초기화.
- [ ] 서버 카톡: 매수 1건 → `kakao.send` 1회, 같은 id 재전송 안 함.
- [ ] `Remaining-Req: group=origin` 응답을 받으면 서버 클라이언트 간격이 10.5초로 올라감.
- [ ] 같은 입력이면 브라우저 엔진과 서버 엔진의 주문 결과가 같음(같은 가짜 시세로 두 호스트 비교).

### 6.2 브라우저 (375px·1280px, 크롬·엣지)
- [ ] 탭 3개, 좌우·Home/End 키, 설정 탭의 백테스트 접기 열고 실행 → 결과, 다른 탭 갔다 와도 결과 유지.
- [ ] 매수 하락 0.5 입력 → 오류 없음, 매수가 칸 연동, 범위 표시 `0.1~50`.
- [ ] 익절 0.15 → 경고 한 줄, 시작 가능. 가로 스크롤 없음.
- [ ] `chrome://discards`에서 "Urgent Discard" → 탭 다시 누르면 폐기 배너·[재개] 동작.
- [ ] (크롬) 탭을 6분 이상 숨긴 뒤에도 가격 틱으로 익절·손절 판정이 되는지(가짜 시세 또는 모의 실측, 로그 시각 확인).
- [ ] 같은 주소 두 탭 → 두 번째 탭은 실행 잠금.
- [ ] 서버로 열고 [서버에서 실행으로 옮기기] → 탭 닫기 → 5분 뒤 다시 열면 원격 보기에서 실행 중, 그 사이 로그·카톡 도착.
- [ ] 서버 끄기 → 화면 "서버 응답 없음", 조작 잠금, 브라우저가 엔진을 대신 켜지 않음.
- [ ] [브라우저로 되돌리기] → 정지 상태 + 재개 배너, 모의 잔고 같음.
- [ ] 블로그 화면: "실행 위치" 절 없음, 폐기 배너만.

### 6.3 사용자 PC 실측 (승인 후)
- [ ] 첫 서버 시세 응답의 `Remaining-Req` group 값(Origin 한도 미적용 확인).
- [ ] 크롬 6분 이상 숨김 시 업비트 웹소켓 유지 여부.
- [ ] 실거래 DRY_RUN=true로 서버 실행 1회(매수·매도 기록, 장부, 카톡).

---

## 7. 사용자 결정 필요 (★ = 권장안)

| # | 항목 | 선택지 |
|---|---|---|
| **B1** | 백테스트 위치 | ★설정 탭 맨 위 접기(`<details>`, 처음 닫힘) / 설정 탭 맨 아래 / 펼친 채로 맨 위 |
| **B2** | 소수점 범위 | ★매수 하락·익절·손절 모두 최소 0.1, 소수 둘째 자리(안전장치 손절·익절도 같게) / 매수 하락폭만 0.1부터 / 최소 0.01 |
| B3 | "매수 시작을 소숫점까지" 해석 | ★매수 하락폭(%)을 1 미만까지 / 다른 뜻(예: 코인 수량으로 바로매수 — 별도 계획) |
| **B4** | 백그라운드 방식 | ★A 개선(모든 화면) + B 로컬 서버 실행(서버로 열었을 때) / A만(탭을 닫으면 여전히 멈춤) / B만 |
| B5 | 서버 재시작(PC 재부팅) 후 | ★모의는 자동 재개, 실거래는 정지 상태 + 화면·카톡 알림(실거래 진입 창 다시) / 둘 다 자동 재개 / 둘 다 정지 |
| B6 | Node 버전 | ★`>=18` 유지, 백그라운드 실행은 22 이상 권장(없으면 2초 폴링) / 22 이상 필수로 올림 |
| B7 | 자동 실행·화면 유지 | ★README 안내만(시작 폴더·절전 끄기), Wake Lock 안 넣음 / 설치 스크립트로 자동 실행 등록 / "화면 켜 두기" 체크(보이는 탭에서만 의미) 추가 |
| B8 | 서버 엔진의 실거래 주문 경로 | ★기존 `/api/orders` 루프백 재사용(검증 그대로) / 함수 직접 호출로 정리 |
| B9 | 서버 실행 중 백테스트·정지 종목 캔들 | ★브라우저가 직접(지금처럼) / 서버 경유(Origin 한도 없음, 더 빠름) |
| B10 | 실거래 서버 실행 포함 시점 | ★v2.5.0에 모의·실거래 함께(모의 검증 후 같은 PR 안 단계별 커밋) / 모의만 v2.5.0, 실거래는 v2.6.0 |
| B11 | 동기화 | ★짧은 폴링(보일 때 1초·숨김 10초) / SSE(토큰을 URL에 넣어야 함) |

## 8. 범위 밖
클라우드·VPS 24시간 실행, 서버 설치 자동화(서비스 등록·레지스트리), 모바일에서 서버 엔진 조작(같은 PC의 localhost에서만), 휴대폰 백그라운드 실행(모바일 브라우저는 숨기면 더 강하게 멈춤), 매매 판정·주문 크기 로직 변경, 무음 오디오 등 브라우저 정책 우회.
