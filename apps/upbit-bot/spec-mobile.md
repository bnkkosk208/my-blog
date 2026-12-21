# 모바일 기준 레이아웃 계획 (upbit-bot v2.7.0)

> 사용자 요청: "주로 모바일에서 설정하게 될거야. 화면 레이아웃을 모바일 기준으로 변경해줘."
> 흐름: "너무 복잡하다", "깔끔하게 롤업" → 단순·컴팩트 유지. v2.6.0(봇 탭 제거, 카드 ⚙ 설정 시트, 패널 롤업)의 연장.
> 브랜치: 규칙대로 미머지 PR #11(`claude/project-thread-4n6r13`)에 이어서 쌓는다. 버전 2.6.0 → **2.7.0**.

## 0. 한눈에 (권장안 요약)

1. **계좌 카드를 두 줄 요약으로 접는다.** 요약 줄 전체가 펼치기 버튼. 상세 수치·4개 버튼·안내문·백그라운드 설명은 펼쳤을 때만 보인다.
2. **휴대폰(599px 이하)에는 하단 고정 바를 둔다.** 하단 위험 고지 띠를 이 바에 합쳐 `[ⓘ 고지] [▶ 전체 시작 ↔ ■ 전체 정지] [모두 정지]` 한 줄로 만든다. 엄지로 누르기 쉽고, 지금처럼 고지 띠가 카드를 가리지도 않는다. **전 종목 청산은 바에 넣지 않고** 계좌 펼침 안에만 둔다(위험 동작 분리).
3. **헤더와 여백을 줄인다.** 빈 칩 줄은 숨긴다. "종목 (1/5)" 줄 위아래 여백을 줄인다.
4. **설정 시트를 손본다.** `viewport-fit=cover`를 넣어 safe-area가 실제로 적용되게 한다. 키보드가 올라오면 입력 칸을 화면 가운데로 끌어오고 아래 버튼 줄을 숨긴다. 숫자 칸에 `enterkeyhint="done"`을 단다. 터치 기기에서 시트를 열 때 마켓 선택칸에 포커스를 주지 않는다.
5. **PC(960px 이상)는 지금 여러 칸 배치를 유지한다**(②★). 계좌 접기만 PC에도 똑같이 적용한다(같은 DOM).

결과: 390×844에서 첫 종목 카드가 화면 위쪽 약 190px부터 통째로 보인다(지금은 591px에서 시작해 고지 띠에 가림).

---

## 1. 현재 상태 측정 (데모 서버, Playwright)

맨 위 노란 띠(94px)는 데모 전용이라 실제 화면에는 없다. 아래 값은 그 띠를 포함한 위치다.

| 폭×높이 | 헤더 | 계좌 카드 | "종목" 줄 | 첫 카드 | 하단 고지 띠 | 문서 높이 |
|---|---|---|---|---|---|---|
| 390×844 | 94–164 (70) | 172–525 (**353**) | 539 (44) | **591**–821 (230) | 799–844 (45, 카드 가림) | 1091 |
| 360×740 | 94–164 (70) | 172–567 (**395**) | 581 (44) | **633**–861 | 695–740 (카드 거의 안 보임) | 1130 |
| 1280×800 | 73–143 | 151–352 (201) | 366 | 418–644 (3열) | 755–800 | 848 |

문제점
- 계좌 카드가 화면 높이의 42~53%를 차지한다. 총자산 줄, 수치 두 줄, 안내 한 줄, 버튼 2×2, 안내문 두 줄, 백그라운드 설명이 다 들어 있다.
- 하단 고지 띠(sticky, 45px)가 첫 카드의 위쪽(이름·▶ 버튼)을 가린다.
- 헤더: 모의 모드에서는 칩 3개가 모두 숨겨지는데, 빈 `<p class="chips">`의 위 여백 8px이 그대로 남는다.
- `<meta viewport>`에 `viewport-fit=cover`가 없다. 그래서 iOS에서 설정 시트의 `env(safe-area-inset-bottom)` 값이 0이 되어 홈 표시줄과 버튼이 겹칠 수 있다.
- 설정 시트를 열면 `#market-select`에 포커스가 간다(파란 테두리가 보이고, 실수로 누르면 선택 목록이 열림).

## 2. 화면 순서와 첫 화면 (기준 폭 360~430px)

위에서부터 아래 순서로 배치하고, 순서 자체는 지금과 같다.

```
[실거래 띠]            (실거래일 때만, sticky top — 그대로)
[헤더 1줄] 업비트 자동매매 봇          [모의|실거래] [◐]
[칩 줄]                (보이는 칩이 있을 때만)
[배너들]               (전략·복원·엔진 — 그대로, 있을 때만)
[계좌 요약 2줄 ⌄]      ← 접힘이 기본
[종목 (1/5)       ● 실시간]
[종목 카드 …]
[+ 종목 추가]
[로그 | 설정 ⌄]        (v2.6 롤업 그대로)
[하단 고정 바] ⓘ 수익 보장 없음 | ▶ 전체 시작 | 모두 정지   (safe-area 포함)
```

목표 높이 (390×844, 데모 띠 제외)

| 구역 | 목표 | 위치 |
|---|---|---|
| 헤더 | 56px (h1 1.05rem, 위아래 여백 8px) | 0–56 |
| 계좌 요약(접힘) | 약 76px | 64–140 |
| "종목" 줄 | 44px (터치 크기 때문에 44 유지, 여백만 줄임) | 148–192 |
| 첫 카드 | 230px | 약 192–422 → **통째로 보임** |
| 둘째 카드 | | 432부터 |
| 하단 바 | 56px + safe-area | 화면 맨 아래 |

360×740에서도 첫 카드가 약 192–422로 들어오고, 하단 바(684 이하)와 겹치지 않는다. 데모 띠(94px)를 더해도 첫 카드 아래 끝이 516이라 다 보인다.

## 3. 헤더

- `.top` 위아래 여백을 12/4에서 8/4로 줄인다. `.title`은 ≤599px에서 1.05rem, 한 줄로 쓰고 길면 말줄임(`white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0`)한다. `.top-row`는 줄바꿈하지 않게(`flex-wrap: nowrap`) 한다.
- 칩 줄: 보이는 칩이 하나도 없으면 줄 전체를 숨긴다. CSS는 `.chips:not(:has(> .chip:not([hidden])))`로 처리하고, 모의 모드의 `#server-chip`처럼 `display:none` 규칙으로 숨겨지는 경우도 고려한다. `:has`를 못 쓰는 브라우저용 보조로, main.js의 칩 갱신 함수 끝에서 `chips.hidden = !anyVisible`을 설정한다.
- 모드 스위치와 테마 버튼은 44px 그대로 둔다.

## 4. 계좌 영역 압축 (한두 줄 요약 + 펼치기)

### 4.1 구조 (index.html)

```html
<section class="card account-card" aria-labelledby="acct-title">
  <p class="halt-band" id="halt-band" role="status" hidden></p>        <!-- 접혀도 항상 보임 -->
  <h2 class="card-title acct-h" id="acct-title">
    <button type="button" class="acct-toggle" id="acct-toggle"
            aria-expanded="false" aria-controls="acct-detail">
      <span class="acct-head">계좌 <span class="muted small" id="account-mode">(모의)</span>
        <span class="acct-total num" id="acct-total">1,000,000원 (0.00%)</span></span>
      <span class="acct-sub small muted" id="acct-sub">실행 0/1 · 오늘 0/20회 · 평가손익 -</span>
    </button>
  </h2>
  <p class="muted small" id="start-progress" role="status"></p>          <!-- 접혀도 보임 -->
  <div class="acct-detail" id="acct-detail" hidden>
    <div class="acct-body">
      <div id="account-summary"></div>                                   <!-- 상세 수치(기존 함수) -->
      <div class="bot-buttons all-buttons"> …기존 4개 버튼 그대로(id 유지)… </div>
    </div>
    <div class="bot-buttons" id="refresh-balance-row">…</div>
    <p class="muted small hint">…run-hint… · "모두 정지"는 매도하지 않아요</p>
    <details class="bg-help" id="bg-help">…</details>
    <p class="small"><a class="link-btn" href="./quickstart.html" …>실거래 빠른 시작</a></p>  <!-- 하단 띠에서 옮김 -->
  </div>
</section>
```

- 버튼 안에 `<h2>`를 넣을 수 없으므로(HTML 규칙) 제목 안에 버튼을 넣는다. 요약 두 줄은 버튼 안의 span이다. `#account-mode`, `#acct-title` id는 유지한다. 펼침 표시(⌄/⌃)는 `.panel-toggle`과 같은 `::after` 화살표를 쓴다.
- 버튼의 접근 가능한 이름은 "계좌 (모의) 총자산 …원 (…%) 실행 …" 식으로 읽힌다. 상태 변화는 기존 `aria-live` 영역에만 알린다.
- `#acct-total`·`#acct-sub`는 `renderAccountSummary`가 같은 값으로 함께 채운다(4.3).

### 4.2 접힘/펼침 규칙

- 기본은 접힘이고 새로고침하면 다시 접힌다(결정 D3 ★). 모든 폭에 적용한다(PC 포함, 같은 DOM).
- 접혀 있어도 보이는 것:
  - `#halt-band`: 하루 한도 도달 같은 안전 상태
  - `#start-progress`: 시작 진행 상황
  - 요약 줄의 총자산·수익률
  - 요약 줄의 `실행 n/m`. 실행 중이면 초록 점 `●`을 앞에 붙인다.
- 아래 경우에는 자동으로 펼치지 않는다. 요약 줄 끝에 작은 경고 표시(`· ⚠ 잔고 확인`)만 붙인다.
  - 실거래에서 `refresh-balance-btn`이 필요한 경우
  - 계좌≠봇 차이가 있는 경우
- PC(≥960px)에서는 요약 줄 오른쪽에 4개 버튼을 계속 보여 준다. 즉 ≥960px에서 `.all-buttons`는 펼침과 상관없이 보인다. 구현할 때는 버튼 묶음을 `#acct-detail` 밖, 요약 바로 아래에 두고 ≤959px에서만 `#acct-detail`이 펼쳐졌을 때 보이게 한다(`.account-card:not(.open) .all-buttons { display:none }` at ≤959px). 이렇게 하면 PC의 한 줄 배치(지금 201px)를 유지하면서 높이를 더 줄일 수 있다.

### 4.3 수치 (ui/slots.js `renderAccountSummary`)

- 함수 이름과 입력은 그대로 둔다. 다만 상세 dl은 `#account-summary`에, 요약 두 값은 두 번째 인자의 `compact: { totalEl, subEl }`에 채운다. main.js에서 넘겨 주며, 이 인자가 없으면 지금처럼 동작한다(테스트 호환).
- 요약 1줄째: `총자산` 값과 수익률(색 클래스 `trendClass` 유지). `· 일부 가격 대기`는 요약에서는 `*` 하나로 줄인다.
- 요약 2줄째: `실행 n/m · 오늘 n/max회 · 평가손익 ±…`. 보유가 없으면 평가손익 대신 `실현 ±…`을 보여 준다.
- 상세(펼침): 지금의 세 줄(총매입·총평가·평가손익 / KRW·오늘·실현·실행)에서 총자산 줄은 빼고(요약에 있으니까) 나머지를 그대로 둔다. `acct-note` 안내문도 둔다.

### 4.4 전체 시작/정지·모두 정지·전 종목 청산

| 버튼 | 위치(≤599px) | 위치(600~959px) | 위치(≥960px) |
|---|---|---|---|
| ▶ 전체 시작 / ■ 전체 정지 | **하단 바(토글 1개)** + 계좌 펼침 안 | 계좌 펼침 안 | 요약 줄 오른쪽(지금처럼) |
| 모두 정지 (매도 안 함) | **하단 바(빨간 테두리)** + 계좌 펼침 안 | 계좌 펼침 안 | 요약 줄 오른쪽 |
| 전 종목 청산 | **계좌 펼침 안에만** (맨 아래 따로) | 계좌 펼침 안 | 요약 줄 오른쪽 |

- 위험 동작은 분리한다. 계좌 펼침 안의 배치는 2×2를 그대로 쓰지 않고 다음처럼 바꾼다.
  - 1줄: `[▶ 전체 시작] [■ 전체 정지]`
  - 2줄: `[모두 정지]`
  - 구분선 뒤 3줄: `[전 종목 청산]`. 오른쪽 정렬, 폭은 절반, 위 여백 12px.
  - 이렇게 하면 청산 버튼이 시작 버튼 바로 옆이나 아래에 붙지 않는다. 청산 확인 대화상자는 지금 것을 그대로 쓴다.
- 하단 바 버튼은 **새 id**(`#bar-run-btn`, `#bar-halt-btn`)를 쓰는 대리 버튼이다. 누르면 원래 버튼의 `click()`을 부른다. 처리기를 하나로 유지하려는 것이고, 테스트가 확인하는 id도 유지된다.
- `#bar-run-btn`의 표시 규칙(renderStatus에서 원래 버튼 상태로 결정):
  - 실행 중인 종목이 하나라도 있으면 `■ 전체 정지`로 표시하고 누르면 `#stop-all-btn`을 누른 것과 같다. 부분 실행이면 라벨 아래에 작게 `실행 2/5`를 붙인다.
  - 아니면 `▶ 전체 시작`으로 표시하고 누르면 `#start-all-btn`을 누른 것과 같다.
  - `disabled`·`aria-disabled`는 대응하는 원래 버튼을 따라간다. 시작 중(`app.starting`)이면 `시작 중…`으로 표시하고 비활성화한다.
  - 부분 실행 상태에서 나머지만 시작하려면 카드의 ▶나 계좌 펼침 안의 `▶ 전체 시작`을 쓴다.
- `#bar-halt-btn`은 `#halt-btn`과 같은 disabled 상태를 따른다. 문구는 "모두 정지"이고, `aria-label`은 "모두 정지 (매도하지 않음)"이다.

## 5. 하단 고정 바 (위험 고지 띠 대체, ≤599px)

```html
<footer class="risk-bar" id="risk-bar">
  <button type="button" class="link-btn risk-more" id="risk-more"
          aria-label="투자 위험 고지 자세히 보기">
    <span class="risk-line" id="risk-line">모의투자 학습용<br>수익 보장 없음</span> ⓘ
  </button>
  <span class="bar-actions">                      <!-- ≤599px만 보임 -->
    <button type="button" class="btn primary bar-run" id="bar-run-btn">▶ 전체 시작</button>
    <button type="button" class="btn danger bar-halt" id="bar-halt-btn" aria-label="모두 정지 (매도하지 않음)">모두 정지</button>
  </span>
  <a class="link-btn wide-only" href="./quickstart.html" target="_blank" rel="noopener">실거래 빠른 시작</a>
  <span class="version wide-only" id="app-version"></span>
</footer>
```

- **고지 문구는 바 안에 항상 보인다.** 왼쪽에 0.72rem 두 줄로 쓰고, 버튼 전체(44px 이상)가 "자세히"를 연다(`#risk-more` id 유지). 지금의 "자세히" 밑줄 링크는 ⓘ로 바꾼다. 실거래 모드 문구는 `실거래 · 실제 주문<br>손실 책임 본인`이며, main.js가 is-live 전환 때 `#risk-line`을 바꾼다.
- 배치는 `display:flex; align-items:center; gap:8px`이다. 고지는 `flex:0 1 auto`, `.bar-run`은 `flex:1 1 auto; min-width:0`, `.bar-halt`는 `flex:none`이다. 모든 버튼은 높이 44px 이상이다. 360px 폭 예산: 고지 ≈104 + 시작 ≈150 + 모두 정지 ≈86 + 간격 = 약 356px로 들어간다. 320px이면 고지를 `수익 보장 없음 ⓘ` 한 줄로 줄인다(`@media (max-width: 359px)`).
- 높이와 safe-area: `padding: 6px max(8px, env(safe-area-inset-right)) calc(6px + env(safe-area-inset-bottom)) max(8px, env(safe-area-inset-left))`. 막대 높이는 약 56px에 safe-area를 더한 값이다.
- 가림 방지: `.layout`의 아래 여백을 `calc(72px + env(safe-area-inset-bottom))`로 키운다. 마지막 패널과 "+ 종목 추가"가 바 뒤에 숨지 않는다.
- 위치: 지금 쓰는 `position: sticky; bottom: 0`을 그대로 둔다(body의 마지막 흐름 요소라 iframe 안에서도 동작). `fixed`로 바꾸지 않는다.
- 설정 시트나 대화상자가 열리면 `::backdrop`이 바를 덮는다(모달이라 누를 수 없음). 따로 처리하지 않아도 된다.
- 600px 이상에서는 `.bar-actions`를 숨기고 지금의 한 줄 고지 띠(문구·자세히·빠른 시작·버전)를 그대로 쓴다. `.wide-only`는 ≤599px에서 숨긴다. 빠른 시작 링크는 계좌 펼침과 설정 > 로컬 서버 연결 구역에도 넣고, 버전은 설정 > 데이터에 이미 있다.
- 다크 모드는 기존 변수(`--bg-subtle`, `--border`, `--accent`, `--live`)만 쓴다. 실거래(`body.is-live`)에서는 바의 위 테두리를 `var(--live)` 2px로 바꾼다.

## 6. 종목 영역 여백

- ≤599px: `.layout`의 `gap`을 12에서 8로, `.board-head`의 `margin`을 `2px 2px 8px`에서 `0 2px 4px`로 줄인다. `#feed-chip`은 44px을 유지하되 테두리 없는 텍스트 칩 모양으로 바꿔 시각적인 높이를 줄인다.
- `.account-card` 여백은 ≤599px에서 `10px 12px`로 한다.
- 카드 안쪽 구성(이름·가격·RSI·매수선·⚙ 설정)은 이번 범위에서 바꾸지 않는다. 카드를 더 줄이는 일은 다음 단계에서 따로 요청을 받는다.

## 7. 설정 시트 입력 편의 (ui/slot-dialog.js · main.js · style.css)

1. **viewport**: `<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">`.
   - `viewport-fit=cover`를 넣어야 iOS에서 `env(safe-area-*)`가 실제 값을 갖는다.
   - `interactive-widget=resizes-content`는 Android Chrome에서 키보드가 뜰 때 레이아웃 뷰포트를 줄여 `90dvh` 시트가 키보드 위에 맞도록 한다. iOS는 이 값을 무시하므로 아래 3번으로 보완한다.
   - 확대 막기(`maximum-scale`)는 넣지 않는다(접근성).
2. **숫자 키패드**:
   - `inputmode="decimal"`은 이미 붙어 있다(매개변수, 매수가, 투자 금액, 비중, 1회 최대 주문, 손절·익절, 계좌 한도).
   - 여기에 `enterkeyhint="done"`, `autocomplete="off"`를 함께 붙인다. 정적인 것은 index.html에, 동적인 것은 main.js의 `V.el('input', …)` 두 곳(873·906행 부근)에 넣는다.
   - 금액 칸(`invest-amount`, `max-order-*`, 매수가)은 소수가 필요 없으면 `inputmode="numeric"`이 더 맞다. 다만 매수가에 소수가 필요한 마켓(소액 코인)이 있으므로 `decimal`을 유지한다.
   - 엔터(완료)를 누르면 `blur()`해서 키보드를 닫는다. 시트 본문에 위임 처리기 하나(`keydown` Enter → `e.target.blur()`)를 둔다.
   - 입력 글꼴은 16px 이상을 유지한다(iOS 자동 확대 방지). 지금 `.input { font: inherit }`라 본문 16px이 그대로 적용되는데, `.small` 안에 들어간 입력이 있으면 `.slot-dialog .input { font-size: max(16px, 1rem) }`로 고정한다.
3. **키보드가 올라올 때 (iOS 보완 포함)**:
   - 시트 본문 `focusin`에서 `requestAnimationFrame` 뒤에 `e.target.scrollIntoView({ block: 'center' })`를 부른다(`prefers-reduced-motion`이면 즉시).
   - `window.visualViewport`가 있으면 `resize` 때 시트에 `--vvh: ${visualViewport.height}px`를 설정한다. 시트 `max-height: min(90dvh, calc(var(--vvh, 100dvh) - 8px))`.
   - 키보드가 열렸다고 판단하면(`visualViewport.height < innerHeight * 0.75` 이고 포커스가 입력칸) 시트에 `.kb-open`을 붙이고, 아래 버튼 줄(삭제·시작·닫기)을 숨겨 입력 공간을 확보한다(결정 D4 ★). 헤더의 ✕는 남는다. 키보드가 닫히면 다시 보인다.
4. **처음 포커스**: `focusFirst`에서 `matchMedia('(pointer: coarse)').matches`이면 `#slot-dialog-x`(✕)에 포커스를 준다. 마켓 선택칸에는 주지 않는다. 키보드·마우스 사용자(정밀 포인터)는 지금처럼 `#market-select`부터 시작한다.
5. **시트 손잡이**: 시트 맨 위에 장식용 막대(36×4px, `aria-hidden`)만 둔다. 끌어서 닫기는 구현하지 않는다(오조작·복잡도). ✕, 닫기, 바깥 누르기, Esc로 닫는다(기존).
6. 시트 아래 버튼 줄은 `env(safe-area-inset-bottom)`가 이미 들어가 있다. 1번에서 `viewport-fit=cover`를 넣으면서 비로소 효과가 난다. 좌우 safe-area(가로 모드)도 `.slot-dialog-body`, `.slot-dialog-head`에 `padding-left/right: max(12px, env(safe-area-inset-left/right))`로 넣는다.

## 8. PC 화면 처리 (결정 D1)

- **② 넓으면 여러 칸 ★권장**
  - 지금처럼 ≥480px에서 카드 2열, ≥960px에서 3열을 쓰고, 계좌는 한 줄(요약 + 오른쪽 버튼 4개)로 둔다.
  - 모바일 변경은 ≤599px 미디어 쿼리와 공통 접기에만 넣는다. 이미 검증된 PC 화면이 회귀할 위험이 가장 적다.
  - 블로그 iframe은 블로그 카드 폭을 따르므로 휴대폰에서는 자동으로 모바일 배치가 된다.
- ① 모바일 레이아웃을 가운데 좁은 칼럼(최대 480px)으로 그대로
  - 코드 경로가 하나라 단순하다.
  - 대신 PC에서 종목 5~10개를 한눈에 못 보고 화면 좌우가 텅 빈다. 하단 바도 PC에 생긴다.

## 9. 회귀 방지

- 기능: 기존 id를 하나도 지우지 않는다. 버튼 처리기도 그대로 쓴다(하단 바는 대리 클릭만 함). `cards.test.js`의 id 목록 검사가 그대로 통과해야 한다.
- 접근성:
  - 펼치기 버튼에 `aria-expanded`와 `aria-controls`를 단다.
  - 하단 바 버튼은 44px 이상, 포커스 표시는 기존 `:focus-visible`을 쓴다.
  - 접힌 상세는 `hidden`이라 탭 순서에서 빠진다.
  - 화면 읽기 순서는 헤더 → 계좌 → 종목 → 패널 → 바(DOM 순서와 같음).
- 다크 모드: 새 색을 추가하지 않고 변수만 쓴다. 밝은 테마와 어두운 테마를 두 폭에서 스크린샷으로 확인한다.
- 로컬 서버 화면(`http://127.0.0.1:8787/`): 실거래 띠(sticky top)와 하단 바가 함께 보여도 첫 카드가 가려지지 않아야 한다. `잔고 새로고침`은 계좌 펼침 안에 있고, 접혀 있을 때는 요약 줄의 `⚠ 잔고 확인`으로 안내한다. 엔진 배너와 토큰 입력은 그대로 둔다.
- 블로그 iframe(높이 720): iframe 안에서도 sticky 바가 iframe 아래쪽에 붙는다. 720 높이에서 첫 카드와 하단 바가 겹치지 않는지 확인한다(데모 띠가 없다면 첫 카드 아래 끝이 약 422).
- 가로 스크롤 0, 320px에서도 깨지지 않을 것.

## 10. 파일별 변경

| 파일 | 변경 |
|---|---|
| `index.html` | viewport 메타; 계좌 카드 구조(4.1: `#acct-toggle`, `#acct-total`, `#acct-sub`, `#acct-detail`, 청산 분리 배치, 빠른 시작 링크); 하단 바(5: `#risk-line`, `#bar-run-btn`, `#bar-halt-btn`, `.wide-only`); 시트 손잡이; 정적 숫자 칸에 `enterkeyhint="done"`; 설정 > 로컬 서버 연결에 빠른 시작 링크; 버전 쿼리 전부 `?v=2.7.0` |
| `style.css` | 헤더 축소, 빈 칩 줄 숨김, `.acct-toggle`·요약·펼침·청산 분리, ≤959px 버튼 숨김 규칙, ≤599px 하단 바, `.layout` 아래 여백(safe-area), 종목 줄 여백, 시트 safe-area 좌우·`--vvh`·`.kb-open`·손잡이, 320px 대비 |
| `main.js` | 계좌 펼치기 토글; `renderAccountSummary`에 compact 대상 전달; `renderStatus`에서 하단 바 라벨·disabled 동기화와 대리 클릭; `#risk-line` 모드별 문구; 칩 줄 숨김 보조; 동적 숫자 칸 `enterkeyhint`; 시트 focusin 스크롤·visualViewport·Enter blur; `APP_VERSION = '2.7.0'` |
| `ui/slots.js` | `renderAccountSummary(container, s, compact?)`: 요약 두 값 채우기, 상세에서 총자산 줄 제외(compact가 있을 때만) |
| `ui/slot-dialog.js` | `focusFirst`: 터치(coarse)면 ✕에 포커스 |
| `package.json` | `version: 2.7.0`, test 스크립트에 `tests/mobile.test.js` 추가 |
| `tests/mobile.test.js` (새로) | 아래 11장 |
| `DISCLAIMER.md`, `server/*`, `lib/*` | 변경 없음 |

블로그 `index.html`(앱 카드)은 바꾸지 않는다. 카드 설명 문구도 그대로 둔다.

## 11. 테스트 (`tests/mobile.test.js`, node --test, 정적·순수 함수)

1. index.html의 viewport 메타에 `viewport-fit=cover`가 있고 `maximum-scale`, `user-scalable=no`는 없다.
2. `#acct-toggle`에 `aria-expanded="false"`, `aria-controls="acct-detail"`가 있고 `#acct-detail`에 `hidden`이 있다. `#halt-band`, `#start-progress`는 `#acct-detail` 밖에 있다.
3. `#liquidate-btn`이 `#start-all-btn`과 같은 줄 묶음에 있지 않다(분리 묶음 클래스 확인). 하단 바 안에 `liquidate`가 없다.
4. 하단 바에 `#risk-more`, `#risk-line`(문구 "수익 보장 없음" 포함), `#bar-run-btn`, `#bar-halt-btn`가 있다. 기존 id(`start-all-btn`, `stop-all-btn`, `halt-btn`, `liquidate-btn`, `app-version`)가 모두 남아 있다.
5. style.css에 `@media (max-width: 599px)` 안의 `.bar-actions` 표시 규칙, `env(safe-area-inset-bottom)`가 들어간 `.layout` 아래 여백, `.risk-bar`의 safe-area padding이 있다. 600px 이상에서 `.bar-actions`가 숨겨진다.
6. `renderAccountSummary`를 가짜 DOM(기존 테스트에서 쓰는 방식)으로 호출했을 때 compact 대상에 총자산·`실행 n/m`·`오늘 n/max회`가 들어간다. compact가 없으면 기존 출력(총자산 줄 포함)과 같다.
7. 하단 바 라벨 결정 함수(`barRunView({ anyRunning, running, slotCount, starting, startDisabled, stopDisabled })`, ui/slots.js에 순수 함수로 둠)는 다음 네 경우를 처리한다.
   - 정지 상태: `▶ 전체 시작`
   - 부분 실행: `■ 전체 정지` + `실행 2/5`
   - 시작 중: `시작 중…`, 비활성
   - 잠금: 비활성
8. index.html의 정적 `inputmode="decimal"` 입력에 모두 `enterkeyhint="done"`가 있다.
9. `release.test.js`는 APP_VERSION을 읽어 버전 쿼리, `package.json`과 일치하는지 그대로 검사한다(2.7.0).

전체 `npm test`가 통과해야 한다.

## 12. 검증 체크리스트 (Review, Playwright · 데모 서버 http://127.0.0.2:8899/)

공통: 밝은 테마와 어두운 테마, 가로 스크롤 0(`scrollWidth <= innerWidth`), 콘솔 오류 0.

**390×844 (iPhone 13, isMobile·hasTouch)**
- [ ] 계좌가 접힌 상태로 시작하고, 높이 ≤ 90px.
- [ ] 데모 띠를 뺀 기준으로 첫 카드 top ≤ 200, bottom ≤ (viewport − 하단 바 높이).
- [ ] 하단 바가 보이고 고지 문구 "수익 보장 없음"이 보인다. ⓘ를 누르면 위험 고지 창이 열린다.
- [ ] 하단 바 `▶ 전체 시작`을 누르면 시작되고 라벨이 `■ 전체 정지`로 바뀐다. 다시 누르면 정지(보유 유지)된다.
- [ ] `모두 정지`는 `#halt-btn`과 같은 동작을 하고 매도하지 않는다.
- [ ] 계좌를 펼치면 상세 수치, 2+1+청산 분리 배치, 안내문, 백그라운드 설명, 빠른 시작이 보인다. 청산을 누르면 기존 확인 창이 뜬다.
- [ ] 마지막 요소(로그·설정 패널)를 끝까지 스크롤했을 때 하단 바에 가리지 않는다.
- [ ] 카드 ⚙ 설정 시트: 열 때 ✕에 포커스가 가고 마켓 칸 테두리가 없다. 숫자 칸을 누르면 `inputmode=decimal`, 엔터 → blur. 포커스한 칸이 보이는 영역 안에 있다(`visualViewport` 기준). `.kb-open`이면 아래 버튼 줄이 숨겨진다(에뮬레이션에서는 `visualViewport` 크기 조작이 제한적이니 클래스 토글 함수를 직접 불러 확인한다).
- [ ] 모든 버튼, 펼치기, 바 버튼의 터치 크기 ≥ 44×44.

**360×740**
- [ ] 첫 카드가 통째로 보인다. 하단 바 버튼이 한 줄이고 글자가 잘리지 않는다(`scrollWidth <= clientWidth`).
- [ ] 320×640 보너스: 고지가 한 줄로 줄고 버튼이 겹치지 않는다.

**1280×800**
- [ ] 카드 3열을 유지하고 하단 바 버튼은 숨겨진다. 고지 띠는 지금처럼 문구·자세히·빠른 시작·버전 한 줄이다.
- [ ] 계좌는 접혀 있어도 요약 줄 오른쪽에 4개 버튼이 보인다. 펼치면 상세 수치와 안내문이 보인다.

**기타**
- [ ] 블로그 `index.html`의 iframe(720 높이)을 390 폭으로 열었을 때 바가 iframe 아래에 붙고 첫 카드가 보인다.
- [ ] 실거래 흉내: `body.is-live`를 붙였을 때 바 위 테두리가 빨간색, `#risk-line` 문구가 실거래 문구로 바뀐다. 실거래 띠와 바 사이에서 첫 카드가 보인다. 실제 업비트·카카오 요청은 하지 않는다.
- [ ] `npm test` 전부 통과.

## 13. 사용자 결정 필요 (★ 권장)

- **D1. PC 화면**: ② 넓으면 지금처럼 여러 칸 ★ / ① 모바일과 같은 좁은 한 칼럼
- **D2. 하단 고정 바 구성(휴대폰)**:
  - A ★ 고지 + `전체 시작↔정지` 토글 + `모두 정지`. 청산은 계좌 펼침 안에만 둔다.
  - B 지금처럼 고지만 고정. 시작 버튼은 계좌 요약 줄 오른쪽에 둔다.
  - C 고정 바 없이 고지를 페이지 맨 끝으로 옮긴다. "고지 항상 보임" 원칙에서 벗어나므로 비권장.
- **D3. 계좌 펼침 기억**: 기억하지 않고 매번 접힘으로 시작 ★ / 마지막 상태 기억(localStorage)
- **D4. 설정 시트에서 키보드가 열렸을 때**: 아래 버튼 줄(삭제·시작·닫기) 숨김, ✕만 남김 ★ / 버튼 줄 유지(입력 공간이 좁아짐)
