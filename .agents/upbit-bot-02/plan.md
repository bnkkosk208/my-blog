# Plan 서브에이전트 지침 — 업비트 봇 02호

## 사용자 요청 (원문)
> 현재까지를 업비트 봇 01호 로 하고, 업비트 봇 02 호를 만들건데, lightsail 인스턴스에 소스를 갈아끼울 수 있는가?
> 별도 폴더로 관리 하고 싶고, 1. 02호는 매매전략이 들어갈거야. 2. 함께 돌리진 않을거야.

## 역할
**코드는 작성하지 않는다.** 결과물은 `apps/upbit-bot-02/spec.md` 한 파일. 다른 파일은 읽기만 한다. 커밋·푸시·서버 접속도 하지 않는다. 한국어, 쉬운 말, 250줄 이내.

## 확정된 것
- 01호 = `apps/upbit-bot`(v2.17.0, 커밋 d2f88c2). 앞으로 동결하고 02호 작업에서 한 글자도 고치지 않는다.
- 02호 = `apps/upbit-bot-02`. 01호를 복사해 시작하고 자체 완결한다(01호 파일을 import하지 않음).
- 같은 Lightsail 서버에서 한 번에 하나만 켠다.

## 아직 모르는 것 (지어내지 말 것)
02호 매매전략의 규칙은 사용자가 아직 말하지 않았다. 특정 전략을 정하거나 추천 수익률을 쓰지 말고, "사용자가 정할 것" 목록(대상 종목, 매수 조건, 분할 매수, 매도 조건, 손절, 금액, 매도 뒤 재시작)으로 남긴다. 어떤 전략이든 들어갈 자리와 바꿀 파일만 설계한다.

## 읽을 것
루트 CLAUDE.md, `apps/upbit-bot/`의 lib/strategies.js, bot.js, slots.js, bot-manager.js, backtest.js, store.js, candles.js, main.js(strategyId·dip 사용처), ui/points.js, ui/manual-buy.js, index.html, manifest.webmanifest, server/(server.js, env.js, devices.js, engine-host.js, ledger.js, account-switch.js, README.md), tests/.

## 코드로 확인해 spec에 담을 것
1. 폴더 구성: 복사할 것과 뺄 것(옛 spec-*·review-* 문서 등), 이름·버전·앱 이름·화면 표시로 01호와 구분.
2. 충돌 점검: 두 봇이 같은 주소·같은 포트(8787)를 번갈아 쓸 때 localStorage(PREFIX `upbit-bot:v1:`), TAB_LOCK, sessionStorage 토큰, 기기 쿠키, 홈 화면 앱(manifest scope/id), 카카오 리다이렉트가 섞이는지. 각각 무엇을 바꿀지. 실제 코드 근거(파일:줄)를 적는다.
3. 서버 데이터: 01호의 server/.env와 server/data 중 02호로 가져갈 것과 새로 시작할 것(보유 장부·엔진 상태는 가져가지 않음, 기기 등록·PIN은 검토). 02호 첫 실행은 DRY_RUN=true.
4. 서버에서 바꿔 켜기: systemd 단위 2개(upbit-bot, upbit-bot-02)에 서로 Conflicts=, 부팅 때 하나만 자동 시작, 전환 명령, 확인 방법, 01호로 되돌리기. 둘 다 켜지지 않는다는 보장의 근거와 한계.
5. 01호 보유 코인(실거래 DOGE·ONT, 현재 상태는 재확인 필요): 전환 전 선택지와 위험. 02호가 01호가 산 수량을 팔지 못하는지 장부 코드로 확인.
6. 전략 구조: 새 전략을 넣을 때 바뀌는 파일, evaluate 인터페이스, 분할 매수·분할 매도·분봉이 필요할 때 지금 구조로 되는 것과 안 되는 것.
7. 단계: 복사·분리 → 전략 → 백테스트 → 모의 → DRY_RUN → 소액 실거래. 단계별 검증 항목.
8. 사용자 결정 항목(★ 권장 표시, 5개 이내) + 전략 질문.

## 마지막 보고
확인한 충돌, 지금 구조로 안 되는 전략 종류, 불확실한 점을 15줄 이내로 요약한다.
