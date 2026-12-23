# Plan 서브에이전트 지침 — 종목 검색 개선 (upbit-bot v2.16.0 후보)

## 역할과 범위
구현 계획서만 쓴다. `apps/upbit-bot/spec-market-search.md` **한 파일만** 새로 만들고 다른 파일은 읽기만 한다. commit/push 금지. 150줄 이내로 짧게.

## 사용자 요청(원문)
"종목 검색 콤보박스에 현재가, 전일대비 등락률 표시해주고, 돋보기 입력 방법 조금 개선하는데, 기존 선택 항목도 그대로 남아 있는것도 해결해줘."
사용자는 비개발자이고 주로 휴대폰에서 쓴다.

## 지금 상태(확인됨)
- 종목 설정 창(`#slot-dialog`) 안에 `<select id="market-select">`와 `<input type="search" id="market-search">`가 나란히 있다(index.html 약 427~433줄).
- 글자를 치면 닫혀 있는 select의 목록만 걸러져서 결과가 보이지 않고, 휴대폰 키보드의 돋보기(검색) 키를 눌러도 아무 일이 없다.
- `renderMarketOptions()`(main.js 약 320줄)가 검색어와 안 맞아도 현재 종목을 항상 목록 맨 앞에 끼워 넣고 선택 상태로 둔다 → "기존 선택 항목이 그대로 남는" 문제. 종목을 고른 뒤 검색어도 지워지지 않는다.
- `changeMarket()`이 변경 규칙·저장·동기화를 맡는다. 이 함수의 매매 관련 동작은 바꾸지 않는다.

## 정해진 방향
1. select+검색칸을 하나의 콤보박스(돋보기 아이콘 + 입력칸 + 바로 아래 펼쳐지는 결과 목록)로 합친다. 외부 라이브러리 없음. 접근성은 ARIA combobox/listbox 패턴. 한글 조합(isComposing) 처리, 초성 검색은 선택 사항으로 판단.
2. 결과 한 줄: 한글 이름 · 코드 · 현재가 · 전일 대비 등락률(상승 빨강/하락 파랑, 기존 `V.fmtPrice`, `V.fmtSignedPct`, `V.trendClass`). 유의 종목, 다른 슬롯이 쓰는 종목(고를 수 없음) 표시 유지.
3. 검색 중에는 검색어와 맞는 종목만 보인다(현재 종목도 안 맞으면 빠짐). 현재 종목은 전체 목록에서만 '선택됨'으로 표시. 고르거나 닫으면 검색어를 지운다. 결과 없음 문구.
4. 키보드 돋보기(Enter)는 첫 번째 고를 수 있는 결과를 고른다(아래 방향키로 옮겼으면 그 항목). Esc는 목록만 닫고 설정 창은 닫지 않는다(dialog의 cancel과 충돌 주의).
5. 시세: 브라우저는 업비트 Origin 한도(10초 1회) 때문에 종목마다 요청하면 안 된다. `GET /v1/ticker/all?quote_currencies=KRW` 1건으로 KRW 전체를 받는다(https://docs.upbit.com/kr/reference/list-quote-tickers). 목록을 열 때 요청하고 캐시하며, 열려 있는 동안의 새로 고침 간격과 큐 우선순위(전략 캔들·실시간 연결을 밀어내지 않게)를 정한다. 구독 중인 종목은 `app.tickers`의 실시간 값을 우선한다. 못 받으면 가격 자리에 '–'를 두고 검색·선택은 그대로 된다. 이 값은 표시 전용이며 엔진·매매 판단(app.prices/app.tickers/manager)에 절대 넣지 않는다.
6. 휴대폰: 줄 높이 44px 이상, 입력 글자 16px 이상, 키보드가 올라와도 목록이 보임(`initSheetKeyboard`, `--vvh`, `.slot-dialog-body` 스크롤과의 관계 확인), 390px·320px에서 가로 넘침 없음. 실행 중(fieldset disabled)·잠금일 때 열리지 않음.

## 읽을 것
index.html, style.css, main.js(마켓 목록·changeMarket·renderSelected·initBotButtons·포커스), ui/slot-dialog.js, ui/views.js, lib/upbit-public.js(큐·normalizeTicker), server/server.js의 CSP, tests/(cards, mobile, feed, release).

## 계획서에 담을 것
화면 동작, 시세 요청 방식과 근거(간격·우선순위), `market-select`/`market-search` id를 참조하는 모든 곳과 처리, 파일별 변경, 버전 표기 위치, 테스트 목록, 실기기 확인 항목. 결정이 필요한 것은 S1, S2… 번호와 ★권장안(최대 4개, 사소한 것은 스스로 정함). 쉬운 한국어.

## 보고
요약, S 항목, 지침과 다르게 본 점.
