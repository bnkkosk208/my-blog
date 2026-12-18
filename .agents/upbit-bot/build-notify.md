# Build 지침 — 매입·평가금액 표시 · 카카오톡 매매 알림 (upbit-bot v2.4.0)

## 기준
- 계획: `apps/upbit-bot/spec-notify.md` (사용자 승인 완료: 권장안 N1~N10 ★ 그대로, "나에게 보내기" 알림음 없음 수용). 이 문서대로 구현한다.
- 기준 코드: 현재 작업 트리(v2.3.0, 커밋됨). 최근 변경 유지: 카드 `.card-top`, 바로매수/추가매수 2줄 버튼, 조정 매수 입력 격자(`.params`), 대기 종목 삭제, 로그 카드 목록, 매도 후 정지.

## 수정 가능한 범위
`apps/upbit-bot/` 안의 `index.html`, `style.css`, `main.js`, `ui/*.js`, `lib/*.js`, `server/*`(새 파일 포함, `.env`는 만들지 말고 예시·README만), `tests/*`, `package.json`, `quickstart.html`·`DISCLAIMER.md`(알림 안내 필요 시).
금지: `spec*.md`, `review*.md`, 블로그 파일, 다른 앱, `.agents/`. 커밋·push 금지. 실제 api.upbit.com·kauth.kakao.com·kapi.kakao.com 호출 금지(가짜 서버로 테스트).

## 핵심 요구 (자세한 것은 spec-notify.md)
1. 매입·평가금액: 카드 보유 줄 2줄(매입·평가·손익 / 수량 작게), 계좌 요약 총자산·총매입·총평가·평가손익, 봇 탭 보유 표 매입금액. 수수료 포함 cost 기준. 375px 정갈하게.
2. 카톡 알림: 로컬 서버가 카카오 OAuth(인가 코드 → 토큰 파일 `server/data/kakao-token.json` 0600, 자동 갱신)와 "나에게 보내기" 호출. 브라우저는 체결마다 로컬 서버 `/api/notify/send`(로컬 토큰 인증)로 큐 전송, 실패해도 매매 영향 없음, 재시도 2회, 중복 방지, 하루 100건. 모의는 [모의] 표시. 설정 탭: 켜기/끄기, 연결 상태, 카카오 계정 연결, 테스트 메시지. 블로그·로컬 서버 없는 화면에서는 "로컬 서버에서만 가능" 안내.
3. 보안: 키·토큰은 서버 쪽에만, 응답·로그에 토큰 노출 금지, `.gitignore` 확인, CSRF(state) 검사.
4. 버전 2.4.0(index.html 쿼리·importmap·APP_VERSION·package.json·release.test). 서버 버전도 필요하면 올림.
5. 테스트: spec 검증 체크리스트의 자동 테스트(가짜 카카오 서버). 새 테스트 파일은 package.json test에 추가.
6. 업비트 요청 수 불변, 375px 가로 스크롤 없음, 터치 ≥44px, 외부 데이터 textContent.

## 확인
`npm test` 전부 통과, `node --check`. Playwright(require('playwright'))로 가짜 응답 콘솔 오류 확인. 서버는 가짜 카카오로 연결→테스트 메시지 흐름 한 번.

## 보고
바뀐 파일, 다르게 정한 점과 이유, 테스트 결과, 사용자가 직접 할 일 변경점을 한국어로 짧게.
