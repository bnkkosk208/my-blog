# 매입·평가금액 표시 · 카카오톡 매매 알림 계획 (upbit-bot v2.4.0)

> 작성 2026-12-18 · 상태: **초안(사용자 승인 대기)** · 기준: v2.3.0(브랜치 작업 트리)

사용자 요청(원문):
> 전체 OR 종목별 총매입금액, 평가금액도 정갈하게 표시해줘
> 각 거래시 마다 카톡으로 매매매역을 보내주는 기능 추가.

해석:
- **매입·평가금액**: 종목 카드, 계좌 요약(전체 합계), 봇 탭 "이 종목 보유" 표 세 곳에 같은 정의로 매입금액·평가금액·평가손익을 보여 준다.
- **카톡 알림**: 매수·매도가 체결될 때마다(수동 포함) 카카오톡으로 체결 내역을 보낸다. 각자 PC의 로컬 서버(`server/`)가 카카오 API를 부른다.

> **먼저 알아 둘 점(조사 결과, 3.1)**: 개인이 쓸 수 있는 카카오 API는 "나에게 보내기"뿐이다. 이 메시지는 카카오톡 **"나와의 채팅"에 쌓이고 소리·푸시 알림이 울리지 않는다**(카카오 공식 답변). 즉시 알림(진동·소리)이 꼭 필요하면 결정 N1을 보세요.

---

## 1. 개요와 바뀌는 점

| 항목 | v2.3.0 (지금) | v2.4.0 (변경 후) |
|---|---|---|
| 종목 카드 보유 줄 | `보유 0.000698 BTC · 2회 매수` + `+1,234원 (+1.23%)` | 1줄째 `매입 100,050 · 평가 99,870` + 오른쪽 `−180원 −0.18%`, 2줄째 작게 `0.000698 BTC · 2회 매수` |
| 계좌 요약 | `총 평가`(KRW 포함 총자산)·`평가손익` / KRW·오늘·실현·실행 | `총자산` / **`총매입`·`총평가`·`평가손익`(금액·%)** / KRW·오늘·실현·실행 |
| 봇 탭 "이 종목 보유" | 수량·평균 매수가·매수 횟수·평가금액·평가손익·실현·계좌 보유 | **매입금액(수수료 포함)** 추가, 순서 정리 |
| 카톡 알림 | 없음 | 로컬 서버가 카카오 "나에게 보내기"로 체결 내역 전송. 설정 탭에 연결·켜기/끄기·테스트 |
| 서버 | 업비트 프록시만 | `/api/notify/*`, `/kakao/callback` 추가, `server/kakao.js` 신규 |
| 버전 | 2.3.0 (서버 1.0.0) | 2.4.0 (서버 1.1.0) |

```
[종목 카드 375px — 보유 중]
┌ 비트코인 BTC                      [■] ┐
│ 143,250,000원 ▼1.23%  RSI 38.2 [과매도]│
│ 보유              거래대금 1.2조   [추가│
│ 매수선 128,925,000  −10.0%          매수]│
│ 익절선 …                               │
├┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┤
│ 매입 100,050 · 평가 99,870   −180원 −0.18%│ ← 손익은 오른쪽 정렬, 좁으면 통째로 다음 줄 오른쪽
│ 0.000698 BTC · 2회 매수                 │ ← 작은 회색 글씨(모의 DRY-RUN이면 "(가상)")
└────────────────────────────────────┘

[계좌 요약 375px]
┌──────────────────────────────────┐
│ 총자산 1,012,345원 (+1.23%)            │ ← 기존 "총 평가" 이름만 바꿈(KRW 포함)
│ 총매입 300,150 · 총평가 299,870         │
│ 평가손익 −280원 (−0.09%)                │ ← 2줄째와 같은 줄에 들어가면 한 줄
│ KRW 712,475 · 오늘 3/20회 · 실현 +1,200 · 실행 2/3 │
└──────────────────────────────────┘
[넓은 화면(≥ 기존 분기점)] 총자산 | 총매입 | 총평가 | 평가손익 | KRW | 오늘 | 실현 | 실행 (가로 한 줄)
```

---

## 2. 매입·평가금액

### 2.1 정의와 계산식 (코드의 `position` 값 그대로 사용)
`lib/bot.js`의 포지션은 `{ qty, avgPrice, cost, buys, dryRun }`. `cost`는 "KRW 차감액(체결액 + 매수 수수료) 합계", `avgPrice`는 "수수료를 뺀 체결가 가중 평균"(bot.js 32행 주석). 부분 매도 시 `cost`는 남은 수량 비율로 줄어든다(561행).

| 용어 | 정의 | 계산식 |
|---|---|---|
| **매입금액** (종목) | 이 슬롯이 보유분을 사려고 쓴 원화(매수 수수료 포함) | `pos.cost` |
| **평가금액** (종목) | 지금 시장가로 계산한 보유분 가치(매도 수수료 차감 전) | `pos.qty × 현재가` |
| **평가손익** (종목) | | `평가금액 − 매입금액`, `% = 평가손익 / 매입금액` |
| **총매입** | 보유 중인 모든 슬롯 포지션의 매입금액 합 | `Σ pos.cost` |
| **총평가** | 같은 포지션들의 평가금액 합 | `Σ pos.qty × 현재가` |
| **평가손익(전체)** | | `총평가 − 총매입`, `% = 평가손익 / 총매입` |
| **총자산** | 기존 "총 평가" 그대로(KRW + 코인 평가, 4.5 spec-multi 규칙) | 변경 없음 |

규칙:
- 대상은 **봇 슬롯 포지션만**. 실거래에서 원래 갖고 있던 코인, 모의에서 슬롯에 없는 코인은 총매입·총평가에 넣지 않는다(총자산에만 들어감 — 기존과 같음). 계좌 요약 note에 "총매입·총평가는 봇이 산 수량만" 한 줄.
- 현재가가 아직 없는 슬롯: 종목 카드는 `평가 -`·손익 `-`. 전체 합계는 그 포지션을 `avgPrice × qty`로 임시 계산하고 총평가 옆에 "· 일부 가격 대기"(기존 `priceWaiting`과 같은 방식).
- 보유 포지션이 하나도 없으면 2줄째를 `총매입 0 · 총평가 0 · 평가손익 -`로 둔다(줄이 사라졌다 생겼다 하며 높이가 흔들리지 않게).
- 기존 `unrealized`(가격 있는 행만 합산)는 새 `totalPnl`로 대체해 총평가와 어긋나지 않게 한다.
- 숫자 형식: 매입·평가는 `fmtKrw(n, false)`(원 생략, 천 단위 쉼표, 정수 반올림), 손익은 `fmtSignedKrw` + `fmtPct`(소수 둘째 자리, 부호 포함). 손익 색은 `trendClass`. 모든 숫자 칸 `font-variant-numeric: tabular-nums`(기존 `.num`).

### 2.2 업비트 앱 표기와의 차이 (화면 도움말·README에 적음)
- 봇의 매입금액은 **매수 수수료(기본 0.05%)를 포함**한다. 업비트 앱의 "매수금액"은 평균 매수가 × 수량으로 보이며 수수료 포함 여부가 앱 화면 기준으로 다를 수 있다 **[확인 필요: 업비트 앱의 매수금액·매수평균가 수수료 포함 여부]**. 따라서 같은 보유분이라도 앱과 약 0.05%(10만 원당 약 50원) 차이 날 수 있다.
- 평가금액은 업비트 앱처럼 매도 수수료를 빼지 않는다. 그래서 "평가손익 0원"이어도 바로 팔면 매도 수수료만큼 손해다.
- 실거래에서 앱은 계좌 전체(원래 보유 포함)를, 봇은 봇이 산 수량만 보여 준다.
- 봇 탭 "매입금액" 칸에 작은 도움말: "수수료 포함 · 업비트 앱과 수수료만큼 다를 수 있어요".

### 2.3 표시 위치와 문구

**(가) 종목 카드 `.card-hold`** (`main.js holdingInfo` → `ui/slots.js updateCard`)
- 데이터: `holding: { costText, valueText, pnlText, pnlCls, qtyText }`.
  - `costText` = `매입 100,050`, `valueText` = `평가 99,870`(가격 없으면 `평가 -`), `pnlText` = `−180원 −0.18%`(가격 없으면 `-`), `qtyText` = `0.000698 BTC · 2회 매수`(1회면 회수 생략, DRY-RUN이면 ` (가상)`).
- 마크업: `.card-hold` 안에 `.hold-main`(1줄: `.hold-amt` "매입 … · 평가 …" + `.hold-pnl`) + `.hold-qty`(2줄, 작게 회색).
- 375px 줄바꿈 규칙: `.hold-main`은 `display:flex; flex-wrap:wrap; justify-content:space-between`, `.hold-pnl`은 `margin-left:auto; white-space:nowrap`. "매입 …"과 "평가 …"는 각각 `white-space:nowrap`인 span이라 좁으면 "평가 …" 덩어리가 통째로 다음 줄로 간다(숫자가 쪼개지지 않음). 가로 스크롤 없음.
- 수량 줄 생략 여부: **결정 N7**(★ 둘째 줄에 작게 유지).
- 갱신: 기존처럼 서명(`sig`)이 바뀔 때만 다시 만든다(가격 틱마다 DOM 재생성 금지 — 기존 Review 지적 유지).
- 카드 `aria-label`의 `, 평가손익 x%`를 `, 매입 100,050원, 평가 99,870원, 평가손익 −0.18%`로 바꾼다.

**(나) 계좌 요약** (`lib/bot-manager.js computeAccountSummary` → `ui/slots.js renderAccountSummary`)
- `computeAccountSummary` 결과에 `totalCost`, `totalValue`, `totalPnl`, `totalPnlPct`(총매입 0이면 null), `holdingCount`, `valueEstimated`(가격 대기로 평균가 사용) 추가. 순수 함수라 테스트로 검증.
- 렌더: 1줄 `총자산`(기존 total·totalReturn), 2줄 `총매입`·`총평가`·`평가손익`, 3줄 기존 KRW·오늘·실현·실행. 넓은 화면은 기존 CSS처럼 `display:contents`로 가로 한 줄.
- 라벨 정리: "총 평가" → **"총자산"**, 새 "총평가"는 코인 평가 합만. 두 말이 헷갈리지 않게 `총자산` dt에 `title="KRW + 보유 코인 평가"`, `총평가` dt에 `title="봇이 산 코인의 현재 가치 합"`.

**(다) 봇 탭 "이 종목 보유"** (`ui/slots.js renderSlotHolding`)
- 순서: 봇 보유 수량 / 평균 매수가 / **매입금액(수수료 포함)** / 평가금액 / 평가손익 / 매수 횟수 / 이 종목 실현손익 / 계좌 보유(전체).
- 매입금액 = `fmtKrw(pos.cost)`, 보유 없으면 `-`.

---

## 3. 카카오톡 매매 알림

### 3.1 조사 결과 (공식 문서, 확인일 2026-12-18)

| 항목 | 내용 | 출처 |
|---|---|---|
| API | `POST https://kapi.kakao.com/v2/api/talk/memo/default/send` ("나에게 보내기", 기본 템플릿). 헤더 `Authorization: Bearer ${ACCESS_TOKEN}`, `Content-Type: application/x-www-form-urlencoded;charset=utf-8`, 바디 `template_object`(JSON). 성공 시 `{"result_code":0}` | [카카오톡 메시지 REST API](https://developers.kakao.com/docs/latest/ko/kakaotalk-message/rest-api) |
| 받는 사람 | "로그인한 사용자 본인에게만" 보낼 수 있음 → 내 카카오톡 **"나와의 채팅"** | 같은 문서 |
| 필요한 설정 | 제품 링크 관리(웹 도메인), 카카오 로그인 사용 설정, 리다이렉트 URI 등록, 동의항목 `talk_message` | 같은 문서 |
| 텍스트 템플릿 | `object_type:"text"`, `text` **최대 200자**, `link` **필수**(`web_url`/`mobile_web_url` 중 하나 이상, **앱에 등록한 웹 도메인과 일치해야 함**), `button_title` 선택 | [메시지 템플릿 · 기본 템플릿](https://developers.kakao.com/docs/latest/ko/message-template/default) |
| 사용 권한·한도 | 나에게 보내기는 심사 전후 모두 "발송 건수 제한 없음". 친구에게 보내기는 비즈 앱 전환·심사·추가 기능 신청 필요(심사 전 일 30건) | [카카오톡 메시지 이해하기](https://developers.kakao.com/docs/ko/kakaotalk-message/common) |
| 권한 신청 전 사용 | "나에게 보내기는 권한 신청전에도 제한 없이 사용 가능합니다." (카카오 담당자, 2026-11-30) | [데브톡 153102](https://devtalk.kakao.com/t/topic/153102) |
| **푸시 알림** | **"나에게 보내기는 메모 용도이므로 알림이 없습니다."**(2022-12), "나에게 메시지는 메모를 목적으로 알림 되지 않는 방식으로 기획"(2024-11), 2026-11에도 "알림이 발생하지 않습니다" | [데브톡 126646](https://devtalk.kakao.com/t/topic/126646), [데브톡 153102](https://devtalk.kakao.com/t/topic/153102) |
| 쿼터 | 카카오톡 메시지 앱 전체 일 30,000건(무료). 토큰 발급 사용자당 10분 20회, 갱신 60분 30회. "요청 수 제한 값은 추후 변경될 수 있습니다." | [쿼터](https://developers.kakao.com/docs/latest/ko/getting-started/quota) |
| 비용 | 위 쿼터 안에서는 유료 요금 표기 없음 → **무료** | 같은 문서 |
| 인가 코드 | `GET https://kauth.kakao.com/oauth/authorize?client_id={REST API 키}&redirect_uri=…&response_type=code`, 추가 동의는 `scope=talk_message` | [카카오 로그인 REST API](https://developers.kakao.com/docs/latest/ko/kakaologin/rest-api) |
| 토큰 받기·갱신 | `POST https://kauth.kakao.com/oauth/token`. 받기: `grant_type=authorization_code, client_id, redirect_uri, code`. 갱신: `grant_type=refresh_token, client_id, refresh_token`. **클라이언트 시크릿 기본 ON → `client_secret` 필수** | 같은 문서 |
| 토큰 유효기간 | 예시 응답 기준 액세스 토큰 `expires_in` 43199초(약 12시간), 리프레시 토큰 `refresh_token_expires_in` 5184000초(60일). 새 리프레시 토큰은 **남은 기간이 1개월 미만일 때만** 갱신 응답에 포함 → 서버가 최소 한 달에 한 번 갱신하면 다시 로그인할 필요 없음 | 같은 문서 |
| 리다이렉트 URI 규칙 | 최대 10개, HTTP·HTTPS 지원, 요청 값과 **완전히 일치**(프로토콜·도메인·경로·끝 슬래시). 튜토리얼 예시가 `http://localhost:4000/redirect` | [앱 설정](https://developers.kakao.com/docs/ko/app-setting/app), [로그인 튜토리얼](https://developers.kakao.com/docs/ko/tutorial/login) |
| 키 위치 | [앱] > [플랫폼 키] > [REST API 키] (리다이렉트 URI, 클라이언트 시크릿도 같은 곳) | 같은 문서 |
| 개인 사용 | 개인 개발자도 앱을 만들 수 있음. "개인 개발자 비즈 앱"은 본인인증 + 카카오비즈니스 통합 서비스 약관 동의로 전환 가능(사업자번호 불필요) | [앱 설정](https://developers.kakao.com/docs/ko/app-setting/app) |
| 오류 코드 | `-401`(HTTP 401, 앱 키·액세스 토큰 오류 → 재발급), `-402`(403, 동의 안 한 항목, `required_scopes` 확인), `-10`(400, 쿼터 초과), `-1`(400, 내부 오류 → 재시도), `-7`(400, 점검·내부 문제), `-9798`(503, 점검) | [REST API 에러 코드](https://developers.kakao.com/docs/latest/en/rest-api/error-code) |
| 대안: 알림톡 | 카카오톡 채널을 **비즈니스 채널로 전환** + **카카오 공식 딜러사 계약**(단가는 딜러사별) + 템플릿 심사. 개인용 매매 알림엔 부적합 | [카카오비즈니스 알림톡](https://kakaobusiness.gitbook.io/main/ad/infotalk) |

확인하지 못한 것(Build·사용자 테스트에서 확인):
- `talk_message` 동의항목을 **비즈 앱 전환 없이** 설정할 수 있는지(튜토리얼: "선택 동의 등 일부 설정에는 추가 기능 신청이 필요"). 설정 버튼이 막혀 있으면 "개인 개발자 비즈 앱" 전환(본인인증)이 필요할 수 있다 **[확인 필요]**.
- 웹 도메인에 `http://localhost:8787`을 등록할 수 있는지, 링크 도메인이 안 맞을 때 발송 자체가 실패하는지 **[확인 필요]**.
- 리다이렉트 URI에 `127.0.0.1`이 허용되는지(문서 예시는 `localhost`뿐) → 기본값을 `localhost`로 한다.
- 리프레시 토큰 만료·무효 시 오류 응답 형식(보통 `error: "invalid_grant"`, KOE 코드) **[확인 필요]** — 갱신 실패는 모두 "재연결 필요"로 처리하므로 동작엔 영향 없음.

비교:

| 방식 | 푸시 알림 | 조건 | 비용 | 판단 |
|---|---|---|---|---|
| **나에게 보내기** | **없음**(나와의 채팅에 쌓임) | 개인 앱 + 카카오 로그인 + `talk_message` | 무료 | ★ 기본안(유일하게 개인이 바로 쓸 수 있는 카톡 방식) |
| 친구에게 보내기(봇용 두 번째 카카오 계정 → 내 계정) | 있을 것으로 보임 **[확인 필요]** | 비즈 앱 전환·비즈니스 정보 심사·추가 기능 신청, 친구목록 동의, 심사 전 일 30건 | 무료 | 절차가 무겁고 심사 통과 불확실 |
| 알림톡 | 있음 | 비즈니스 채널 + 딜러사 계약 + 템플릿 심사 | 건당 유료 | 개인 부적합 |
| (참고) 텔레그램 봇 등 다른 메신저 | 있음 | 봇 토큰 1개 | 무료 | 카톡이 아님 — 요청 범위 밖, 결정 N1의 대안으로만 |

### 3.2 구조

```
[브라우저 앱 http://localhost:8787/]          [로컬 서버 server/]                     [카카오]
 엔진 체결 → manager 'log'(buy/sell)
   → ui/notify.js 큐 ──POST /api/notify/send──▶ 로컬 토큰 확인 → kakao.js
      (X-Local-Token, 비동기, 매매와 분리)         토큰 파일 읽기·필요 시 갱신 ──▶ kauth /oauth/token
                                                  memo/default/send ──────────▶ kapi (나와의 채팅)
 설정 탭 [카카오 계정 연결]
   → POST /api/notify/kakao/login ─────────────▶ state 생성 → 인가 URL 반환
   → 새 창으로 인가 URL 열기 ──────────────────────────────────────────────────▶ 카카오 로그인·동의
                                                GET /kakao/callback?code&state ◀── 리다이렉트
                                                  state 확인 → 토큰 받기 → data/kakao-token.json 저장
```

- 카카오 API는 **로컬 서버만** 부른다. 브라우저에서 직접 부르면 REST 키·시크릿·토큰이 노출되고 CORS로 막힌다.
- 모의투자도 **로컬 서버를 켜고 `http://localhost:8787/`(또는 127.0.0.1)로 앱을 연 경우에만** 알림. 업비트 키가 없어도(`keyConfigured=false`) 알림 API는 동작해야 한다(라우트를 키 검사보다 앞에 둠).
- 블로그(GitHub Pages) 화면·데모에서는 알림 불가. 설정 탭에 "카톡 알림은 내 PC에서 로컬 서버를 실행해야 쓸 수 있어요(설치: server/README)"만 보인다. (`ALLOWED_PAGES_ORIGIN` 고급 설정을 쓴 사람은 실거래와 같은 규칙으로 동작하지만 안내는 하지 않는다.)
- 서버 `/health`에 `features: ['notify']` 추가 → 옛 서버(1.0.0)면 "서버를 새 버전으로 업데이트하세요" 표시.

### 3.3 서버 API (`server/server.js` + 신규 `server/kakao.js`)

모든 `/api/notify/*`는 기존 `checkToken`(X-Local-Token, 5회 실패 1분 잠금)과 Host·Origin 검사를 그대로 거친다. **업비트 키 검사(`keyConfigured`) 앞**에서 분기한다.

| 메서드·경로 | 인증 | 요청 | 응답 |
|---|---|---|---|
| `GET /api/notify/status` | 로컬 토큰 | — | `{ ok, configured, connected, needsReconnect, refreshExpiresAt, lastSentAt, lastError, sentToday, dailyMax }` (**토큰 값은 절대 포함하지 않음**) |
| `POST /api/notify/kakao/login` | 로컬 토큰 | — | `{ ok, url }` 인가 URL(`client_id`, `redirect_uri`, `response_type=code`, `scope=talk_message`, `state`) |
| `GET /kakao/callback` | **state**(로컬 토큰 없음) | `?code=…&state=…` 또는 `?error=…` | 작은 HTML: "카카오 연결 완료. 이 창을 닫고 앱으로 돌아가세요." / 실패 문구. `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'`, `Cache-Control: no-store` |
| `POST /api/notify/send` | 로컬 토큰 | JSON `{ id, text }` — `id` 형식 `^[A-Za-z0-9_.:-]{1,100}$`, `text` 1~200자(제어문자 제거, 줄바꿈 허용) | `{ ok:true }` / `{ ok:false, code, message, retryable }` |
| `POST /api/notify/test` | 로컬 토큰 | — | send와 같음. 서버가 고정 문구 "[업비트 봇] 테스트 메시지입니다 · {KST 시각}" 전송 |
| `POST /api/notify/kakao/disconnect` | 로컬 토큰 | — | 토큰 파일 삭제 `{ ok:true }` (카카오 연결 끊기 API는 부르지 않음 — 카카오 계정 > 연결된 서비스에서 직접 해제 가능하다고 안내) |

서버 규칙:
- `state`: `crypto.randomBytes(16)` base64url, 메모리에 1개만, 10분 유효, 1회용. 불일치·만료면 400 HTML "연결 요청이 만료되었어요. 앱에서 다시 눌러 주세요."
- `/kakao/callback`은 정적 파일 서빙보다 먼저 처리. Host 검사(DNS 리바인딩 방지)는 그대로 적용(`localhost:PORT`·`127.0.0.1:PORT` 둘 다 이미 허용).
- 중복 방지: 최근 10분 내 같은 `id`면 보내지 않고 `{ok:true, duplicate:true}`(탭 2개, 재시도 중복 대비).
- 서버 일일 상한 `NOTIFY_DAILY_MAX`(기본 100, KST 자정 초기화, 테스트 포함). 넘으면 `{code:'daily_limit', retryable:false}` — 오작동 루프로 카톡이 도배되는 것 방지.
- 업스트림 타임아웃 10초(기존 `UPSTREAM_TIMEOUT_MS` 재사용). 동시에 1건씩 보내는 직렬 큐(토큰 갱신 경합 방지).
- 로그(`console`)에는 경로·상태 코드만. 토큰·인가 코드·`text` 본문을 찍지 않는다(`/kakao/callback?code=…`의 쿼리는 기존 로그가 `split('?')[0]`이라 이미 제외됨 — 테스트로 고정).
- `.env` 항목(`server/.env.example`에 한국어 설명 추가):
  ```
  # --- 카카오톡 매매 알림(선택) ---
  KAKAO_REST_API_KEY=
  KAKAO_CLIENT_SECRET=
  # 카카오 개발자 콘솔에 등록한 리다이렉트 URI와 글자 하나까지 같아야 합니다. 비우면 http://localhost:{PORT}/kakao/callback
  KAKAO_REDIRECT_URI=
  # 메시지를 눌렀을 때 열 주소(앱에 등록한 웹 도메인과 같아야 함). 비우면 http://localhost:{PORT}/
  KAKAO_LINK_URL=
  NOTIFY_DAILY_MAX=100
  ```
  `configured` = REST 키·시크릿이 비어 있지 않음(`여기에…` 자리표시자 제외, 기존 `isPlaceholder` 재사용).

### 3.4 토큰 흐름 (`server/kakao.js`, `fetchImpl`·`now`·파일 경로 주입 가능)

1. **연결**: 앱 → `/api/notify/kakao/login` → `window.open(url)`. 사용자가 카카오 로그인·`talk_message` 동의 → `/kakao/callback` → `POST kauth /oauth/token`(`grant_type=authorization_code`, `client_id`, `client_secret`, `redirect_uri`, `code`) → 저장.
2. **저장**: `server/data/kakao-token.json` = `{ accessToken, accessExpiresAt, refreshToken, refreshExpiresAt, scope, savedAt }`. 쓰기는 임시 파일 → rename, 권한 `0o600`(기존 `restrictFile`). `server/.gitignore`의 `data/`로 이미 커밋 제외(테스트로 확인). 브라우저 저장소(localStorage·sessionStorage)에는 **카카오 토큰을 절대 두지 않는다**.
3. **사용 전 갱신**: 보낼 때 `accessExpiresAt − 5분 < now`면 `grant_type=refresh_token`으로 갱신. 응답에 `refresh_token`이 **있을 때만** 리프레시 토큰·만료일 교체(없으면 기존 유지).
4. **401 재시도**: 전송이 HTTP 401/`-401`이면 1회 갱신 후 1회 재전송.
5. **갱신 실패**(400·401, `invalid_grant` 등) → 토큰 파일에 `needsReconnect:true` 표시, 이후 전송은 즉시 `{code:'reconnect', retryable:false}`. 설정 탭에 "⚠ 카카오 재연결 필요".
6. **만료 예고**: `refreshExpiresAt`이 7일 이내면 상태에 경고("○일 뒤 재연결 필요"). 평소엔 서버가 갱신할 때 자동 연장되므로 거의 보이지 않는다.
7. `-402`(동의 안 함) → "카카오톡 메시지 전송 동의가 필요합니다 — 다시 연결하세요"(`needsReconnect`).

### 3.5 보낼 시점

| 이벤트 | 출처 | 기본 |
|---|---|---|
| 매수 체결(자동·수동·추가) | `log` kind `buy` | 켬 |
| 매도 체결(익절·손절·수동·전 종목 청산) | `log` kind `sell` | 켬 |
| 봇 오류(`log` kind `error`) | 같은 슬롯·같은 문구는 30분에 1번 | 끔(선택) |
| 계좌 한도로 신규 매수 중단(`halted`) | `renderHaltBand` 상태 변화 | 끔(선택) |
| 모의투자 체결 | 모드 `paper` | 결정 N4(★ 켬, "[모의]" 표시) |

- 연결 지점: `main.js addLog(entry)`에서 **새로 생긴 로그만** `notifier.onLog(entry)`로 넘긴다(저장된 로그 복원 때는 부르지 않음).
- 알림용 로컬 토큰은 실거래와 같은 `tokenStore`(sessionStorage, 탭을 닫으면 지워짐) 값을 쓴다. 모의 모드에서 아직 토큰을 넣지 않았다면 알림 설정 칸의 "로컬 토큰" 입력에서 넣는다(기존 `verifyToken` 재사용).

### 3.6 메시지 형식 (`lib/notify-format.js`, 순수 함수, 200자 이내 보장)

```
[모의] ▲매수 체결 · 비트코인(BTC)
가격 143,250,000원
수량 0.00069800 BTC
금액 100,000원 (수수료 50원)
사유 조정 매수(전일 대비 −10.0%)
12/18 14:03:21 KST
```
```
[실거래] ▼매도 체결 · 비트코인(BTC)
가격 157,000,000원 · 수량 0.000698
금액 109,586원
손익 +9,481원 (+9.47%)
사유 익절
12/18 14:03:21 KST
```
- 모드 표시: `[모의]` / `[실거래]` / `[실거래·DRY-RUN]`(`fill.dryRun`). 수동이면 `▲수동 매수`, 추가 매수면 `▲추가 매수(2회째)`.
- 값은 로그 항목(`price, qty, krw, fee, pnl, pnlPct, manual, avgPrice, dryRun, at, market`)에서만 가져온다. 시각은 `formatKst`. 종목 한글명은 `marketInfo`(없으면 코드만).
- 200자 초과 시 `사유` 줄을 잘라 `…` → 그래도 넘으면 사유 줄 삭제. 계좌 잔고·총자산은 넣지 않는다(결정 N5).
- 오류: `[실거래] ⚠ 봇 오류 · 비트코인(BTC)\n{메시지 앞 120자}\n{시각}`. 한도 중단: `[모의] ⏸ 신규 매수 중단 · {사유}\n{시각}`.
- 링크: `link.web_url = mobile_web_url = KAKAO_LINK_URL`, `button_title: "앱 열기"`(서버가 템플릿을 조립: `{object_type:'text', text, link, button_title}`).

### 3.7 실패 처리 (매매에는 절대 영향 없음)

- 엔진은 알림을 기다리지 않는다. `notifier.onLog`는 큐에 넣고 바로 반환하며, 모든 예외를 잡는다(`addLog` 안에서 throw 금지).
- 브라우저 큐(`ui/notify.js`): 직렬 전송, 요청 타임아웃 12초. `retryable`(네트워크 실패, 서버 5xx, 카카오 `-1`·`-7`·`-9798`·타임아웃)일 때만 **최대 2회 재시도(5초, 30초 뒤)**. 같은 `id`를 쓰므로 서버 중복 방지로 이중 발송 없음.
- 큐 최대 50건, 넘치면 가장 오래된 것 버림. 탭을 닫으면 미전송 건은 사라진다(서버 꺼짐 동안의 체결은 보내지 않음 — 결정 N6).
- 최종 실패 시: 로그에 `warn` "카톡 알림 실패: {사유}"(이 warn은 알림 대상이 아님 → 재귀 없음). 같은 사유 연속 실패는 10분에 1줄만 로그.
- 상태 표시용 최근 결과 10건을 메모리에 보관(설정 탭에 최근 3건: 시각·성공/실패·사유).
- 로컬 토큰 401이면 기존 실거래와 같은 "로컬 토큰 인증 실패" 처리, 알림 큐는 멈추고 설정 탭에 안내.

### 3.8 설정 화면 (설정 탭, "로컬 서버 연결" 아래 새 절)

```
[카카오톡 매매 알림]                                 (375px 한 단)
상태  ● 연결됨 · 오늘 3/100건 · 마지막 14:03 성공
      (또는) ○ 로컬 서버 필요 — 블로그 화면에서는 쓸 수 없어요
      ○ .env에 카카오 키가 없어요(server/README ⑪)
      ○ 연결 안 됨   ⚠ 재연결 필요   ⚠ 서버 업데이트 필요
[ ] 알림 켜기               ← 연결됨일 때만 활성
    [✓] 매수·매도 체결      ← 항상 켜짐(표시용 비활성 체크)
    [✓] 모의투자도 보내기
    [ ] 봇 오류·신규 매수 중단도 보내기
로컬 토큰 [••••••] [확인]   ← tokenStore에 토큰이 없을 때만 보임
[카카오 계정 연결] [테스트 메시지 보내기] [연결 해제]
최근: 14:03 성공 · 13:58 실패(네트워크, 재시도 2회)
ⓘ 카카오톡 "나와의 채팅"으로 옵니다. 카카오 정책상 소리·푸시 알림은 울리지 않아요.
ⓘ 체결 내용(종목·가격·수량·금액·손익)이 카카오 서버를 거쳐 내 카톡에 저장됩니다.
```
- 설정값(`settings.notify = { on, paper, alerts }`)은 기존 설정 저장(localStorage)에 둔다. 비밀값 아님. 기본 `on:false`.
- [카카오 계정 연결] 뒤 새 창에서 돌아오면 `focus` 이벤트·3초 간격(최대 2분)으로 `/api/notify/status`를 다시 읽어 상태 갱신.
- 버튼 44px, 상태 문구 `role="status"`, 체크박스 라벨 연결.

### 3.9 사용자 준비 단계 (README에 그대로 옮길 내용, 메뉴 이름은 카카오 콘솔 개편으로 바뀔 수 있음)

1. https://developers.kakao.com 에 카카오 계정으로 로그인 → **앱 만들기**(이름 예: "내 업비트 알림"). 회사명은 개인 이름이어도 됨.
2. **[앱] > [플랫폼 키] > [REST API 키]** 에서
   - REST API 키 복사 → `server/.env`의 `KAKAO_REST_API_KEY=`
   - **클라이언트 시크릿** 값 복사 → `KAKAO_CLIENT_SECRET=` (기본 ON. 끄지 말 것)
   - **리다이렉트 URI**에 `http://localhost:8787/kakao/callback` 등록(포트를 바꿨다면 숫자도 같게, 끝 슬래시 없음).
3. **[카카오 로그인] > [일반]** → 카카오 로그인 **사용 설정 ON**.
4. **[카카오 로그인] > [동의항목] > [접근권한] "카카오톡 메시지 전송(talk_message)"** → [설정] → 선택 동의, 목적 "매매 알림을 본인 카카오톡으로 받기". 설정이 막혀 있으면 [앱] 설정에서 **개인 개발자 비즈 앱** 전환(본인인증·약관 동의)이 필요할 수 있다.
5. **[앱] > [제품 링크 관리] > [웹 도메인]** 에 `http://localhost:8787` 등록(메시지의 "앱 열기" 링크용).
6. `.env` 저장 → 서버 재시작 → `http://localhost:8787/` 로 앱 열기(127.0.0.1이 아닌 localhost 권장: 리다이렉트 주소와 맞춤).
7. 설정 탭 → 로컬 토큰 입력(처음이면) → **[카카오 계정 연결]** → 카카오 로그인·동의 → "연결 완료" 창 닫기.
8. **[테스트 메시지 보내기]** → 카카오톡 **"나와의 채팅"** 확인 → **알림 켜기**.
9. (정리) 그만 쓰려면 [연결 해제] + 카카오톡 설정 > 카카오계정 > 연결된 서비스 관리에서 앱 연결 끊기.

---

## 4. 파일별 변경 목록

| 파일 | 변경 |
|---|---|
| `lib/bot-manager.js` | `computeAccountSummary`에 `totalCost/totalValue/totalPnl/totalPnlPct/holdingCount/valueEstimated` 추가, `unrealized` 대체 |
| `ui/slots.js` | `.card-hold` 구조(`hold-main`·`hold-amt`·`hold-pnl`·`hold-qty`)와 서명 갱신, `renderAccountSummary` 3줄·라벨 정리, `renderSlotHolding`에 매입금액 행 |
| `ui/views.js` | 필요 시 `fmtKrw(n,false)` 활용만(새 함수는 꼭 필요할 때만) |
| `main.js` | `holdingInfo` 새 필드·aria-label, `refreshAccount` 전달값, `addLog` → `notifier.onLog`, 설정 탭 알림 절 이벤트, `/health` `features` 확인, `APP_VERSION='2.4.0'` |
| `lib/notify-format.js` (신규) | 순수 함수 `formatTradeText(entry, { modeLabel, korean })`, `formatAlertText`, `clampText(200)`, `notifyId(entry)` |
| `ui/notify.js` (신규) | `createNotifier({ getBase, getToken, getSettings, fetchImpl, now, setTimer, onResult })`: 큐·재시도·중복 방지·상태 조회·테스트·연결·해제 |
| `index.html` | 설정 탭 "카카오톡 매매 알림" 절, 모든 `?v=` 2.4.0, importmap에 신규 모듈 2개 |
| `style.css` | `.card-hold` 2줄 레이아웃, 계좌 요약 2·3줄, 알림 절 |
| `server/kakao.js` (신규) | 인가 URL·state, 토큰 받기·갱신·저장(0600, 원자적 쓰기), `sendMemo(text)`, 오류 분류(`retryable`/`reconnect`) |
| `server/server.js` | `loadConfig`에 카카오 항목, `/api/notify/*`(키 검사 앞), `/kakao/callback`, 일일 상한·중복 방지, `/health` `features`, `VERSION='1.1.0'` |
| `server/.env.example` | 3.3의 카카오 항목과 한국어 설명 |
| `server/README.md` | ⑪ "카카오톡 매매 알림(선택)" — 3.9 단계, 푸시 없음 안내, 토큰 위치(`server/data/kakao-token.json`), 업데이트 시 `data` 보존, 문제 해결 표(재연결 필요·KOE 오류·리다이렉트 불일치), 엔드포인트 목록 |
| `quickstart.html` | "카톡 알림은 server/README ⑪" 한 줄 |
| `package.json` | 버전 2.4.0, `test`에 `tests/notify.test.js` 추가 |
| `tests/notify.test.js` (신규) | 5.1 항목 |
| `tests/release.test.js` 등 | 버전 문자열 검사 갱신, 요약·카드 기대값 바뀐 기존 테스트만 수정 |

건드리지 않음: 매매 판정·주문·장부(`lib/bot.js` 로직, `server/ledger.js`, `upbit-auth.js`), 블로그의 다른 파일.

---

## 5. 검증 체크리스트

### 5.1 자동 테스트 (`node --test`, 네트워크 없음, 카카오는 가짜 `fetchImpl`/가짜 HTTP 서버)
- [ ] `computeAccountSummary`: 2슬롯 보유(가격 있음)·1슬롯 가격 없음(평균가 임시, `valueEstimated`)·보유 0개(`totalPnlPct=null`)·부분 매도 후 cost 비례 감소·실거래 원래 보유 코인 제외.
- [ ] 카드 `holding` 텍스트: 가격 없음 `평가 -`, DRY-RUN `(가상)`, 1회/2회 매수, 음수 부호 `−`.
- [ ] `formatTradeText`: 매수·매도·수동·추가·DRY-RUN·모의, 매우 긴 사유·긴 종목명에서도 ≤200자, KST 시각.
- [ ] 서버: `/api/notify/*` 로컬 토큰 없으면 401, 업비트 키 미설정이어도 동작, `/health`에 `features`.
- [ ] 인가 URL에 `client_id`·`redirect_uri`(정확히 같은 값)·`response_type=code`·`scope=talk_message`·`state`.
- [ ] 콜백: state 불일치·만료·재사용 400, `error=access_denied` 처리, 성공 시 토큰 요청 바디에 `client_secret` 포함, 파일 권한 0600, 응답 HTML·로그에 code·토큰 없음.
- [ ] 갱신: 만료 5분 전 자동 갱신, 응답에 `refresh_token` 없으면 기존 유지·있으면 교체, `-401` → 1회 갱신 후 재전송, 갱신 실패 → `needsReconnect`, `-402` → 재연결 필요.
- [ ] 전송 바디: form-urlencoded `template_object`의 `object_type:'text'`, `link.web_url`, `button_title`; `result_code:0` 성공.
- [ ] 중복 `id` 1회만 전송, `NOTIFY_DAILY_MAX` 초과 거부, 200자 초과·제어문자·잘못된 id 400.
- [ ] 브라우저 큐: 네트워크 실패 2회 재시도(가짜 타이머), `retryable:false`는 재시도 안 함, 실패해도 `addLog`가 throw하지 않고 엔진 상태 불변, warn 로그가 다시 알림을 만들지 않음, 저장 로그 복원 시 전송 0건.
- [ ] `/api/notify/status` 응답 어디에도 토큰 문자열 없음. `server/.gitignore`가 `data/kakao-token.json`을 덮는지(`git check-ignore`).
- [ ] 기존 테스트 전부 통과.

### 5.2 브라우저 (가짜 업비트 응답 + 가짜 카카오 서버, 375px·1280px)
- [ ] 375px 카드: 큰 금액(예: 12,345,678 / 손익 −1,234,567원 −10.00%)에서 줄바꿈이 덩어리 단위, 가로 스크롤 없음, 버튼과 안 겹침.
- [ ] 계좌 요약 3줄(375px)·한 줄(1280px), "총자산"과 "총평가" 값이 서로 다른 의미로 맞게 표시.
- [ ] 봇 탭 표에 매입금액, 보유 없을 때 `-`.
- [ ] 설정 탭 상태별 문구(서버 없음/키 없음/연결 안 됨/연결됨/재연결 필요/옛 서버), 연결 → 새 창 → 콜백 → 상태 자동 갱신, 테스트 버튼, 해제.
- [ ] 모의 체결 1건 → 가짜 카카오에 1건 도착, 같은 체결 두 탭에서도 1건.
- [ ] GitHub Pages 경로(로컬 서버 없음)에서 알림 절이 "로컬 서버 필요"만 보이고 오류 없음.
- [ ] 콘솔 오류 0, 키보드만으로 알림 절 조작 가능.

### 5.3 실제 카카오 1회 (사용자 PC, 승인 후)
- [ ] 3.9 단계대로 연결 → 테스트 메시지가 "나와의 채팅"에 도착, "앱 열기" 링크 동작(웹 도메인 확인).
- [ ] `talk_message` 설정에 비즈 앱 전환이 필요했는지, `localhost` 웹 도메인 등록이 되는지 기록해 README 수정.

---

## 6. 사용자 결정 필요 (★ = 권장안)

| # | 항목 | 선택지 |
|---|---|---|
| **N1** | 카톡 "나에게 보내기"는 **푸시·소리 알림이 없음** | ★그대로 진행(기록용, 카톡 "나와의 채팅"에 쌓임) / 친구에게 보내기(두 번째 카카오 계정 + 비즈 앱 전환·심사, 통과 불확실) / 알림톡(사업자·딜러사·유료) / 카톡 대신 푸시가 오는 다른 메신저(예: 텔레그램, 별도 계획) |
| N2 | 매입금액 기준 | ★수수료 포함(`cost`, 실제 나간 돈) / 업비트 앱식(평균가×수량, 수수료 제외) |
| N3 | 계좌 요약 용어 | ★총자산 / 총매입 / 총평가 / 평가손익 / 다른 이름 제안 |
| N4 | 모의투자 체결도 알림 | ★켬("[모의]" 표시, 설정에서 끌 수 있음) / 실거래만 |
| N5 | 메시지에 금액·손익 포함 | ★포함(가격·수량·금액·손익; 잔고·총자산은 제외) / 종목·매수/매도·가격만 |
| N6 | 서버 꺼짐·탭 닫힘 동안 못 보낸 알림 | ★버림(로그에만 기록) / 브라우저에 쌓아 두었다 다음에 보냄 |
| N7 | 카드 수량 줄 | ★둘째 줄에 작게 유지 / 생략(봇 탭에서만) |
| N8 | 봇 오류·신규 매수 중단 알림 기본값 | ★끔(선택) / 켬 |
| N9 | 서버 일일 알림 상한 | ★100건 / 직접 지정 / 없음 |
| N10 | 리다이렉트 주소 | ★`http://localhost:8787/kakao/callback`(카카오 문서 예시 형식) / `127.0.0.1`(허용 여부 미확인) |

## 7. 범위 밖
알림톡·친구에게 보내기 구현, 텔레그램 등 다른 메신저, 브라우저 데스크톱 알림(Notification API), 서버가 꺼진 동안의 체결 알림, 일일 요약 메시지, 매매 판정·주문 로직 변경.
