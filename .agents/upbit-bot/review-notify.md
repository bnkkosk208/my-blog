# Review 지침 — upbit-bot v2.4.0 (매입·평가금액 · 카카오톡 매매 알림)

## 대상
- 작업 트리의 커밋 안 된 변경 전체(`git diff` + 새 파일). 계획: `apps/upbit-bot/spec-notify.md`(승인된 권장안 N1~N10). 기존 v2.3.0 기능(RSI 표시, 로그 카드, 매도 후 정지, 바로매수/추가매수, 입력칸 격자, 대기 종목 삭제, 카드 버튼 겹침 방지)이 깨지지 않았는지도 본다.

## 수정 가능한 범위
- `apps/upbit-bot/review-notify.md` 작성.
- 문제를 찾으면 `apps/upbit-bot/` 안의 앱·서버 코드와 테스트를 고친다. 금지: `spec*.md`, 블로그 파일, `.agents/`, `server/.env`·`server/data/` 실제 값. 커밋·push 금지. 실제 api.upbit.com·kauth.kakao.com·kapi.kakao.com 호출 금지(가짜 서버만).

## 확인할 것
1. 보안: 카카오 키·토큰이 브라우저·응답·로그·저장소(localStorage)에 노출되지 않는지, `.gitignore`에 토큰 파일 포함, OAuth state(CSRF) 검사, 로컬 토큰 인증, 서버가 127.0.0.1만 듣는지, 외부 데이터 textContent.
2. 정확성: 매입(수수료 포함 cost)·평가·손익 계산과 합계, 추가매수·부분 매도 후 값, 메시지 200자 제한·내용, 중복 방지·재시도·하루 상한, 알림 실패가 매매를 막지 않음, 토큰 자동 갱신 흐름.
3. `npm test` 전부 통과.
4. 브라우저(Playwright require('playwright'), 가짜 업비트·가짜 카카오): 375·1280px, 라이트·다크. 카드 보유 2줄, 계좌 요약, 봇 탭 매입금액, 설정 탭 알림 절(상태 전환·테스트 메시지·켜기), 로컬 서버 없는 화면 안내, 가로 스크롤 없음, 터치 ≥44px, 콘솔 오류(로컬 /health 404 제외) 0.
5. 스크린샷(deviceScaleFactor 2): 375px 보드(보유 상태), 375px 설정 탭 알림 절, 1280px 보드 → `/mnt/project-files/upbit-notify/review-375-board.png`, `review-375-notify.png`, `review-1280.png` (네트워크 마운트: 경로 끝 슬래시, 폴더 전체 검색 금지).

## 보고
review-notify.md 요약, 고친 것, 남은 위험, 스크린샷 경로를 한국어로 짧게.
