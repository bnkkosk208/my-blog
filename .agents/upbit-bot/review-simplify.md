# Review 지침 — upbit-bot v2.3.0 (전략 간소화 · RSI 표시 · 로그 탭 · 매도 후 정지)

## 대상
- 작업 트리의 커밋 안 된 변경 전체(`git diff` + 새 파일). 계획: `apps/upbit-bot/spec-simplify.md`, 추가 요구: `.agents/upbit-bot/build-simplify-2.md`(로그 탭 카드 목록, 매도 체결 후 봇 정지). v2.2.1 카드 버튼 겹침 수정(`.card-top` 최소 높이)이 깨지지 않았는지도 본다.

## 수정 가능한 범위
- `apps/upbit-bot/review-simplify.md` 작성.
- 문제를 찾으면 `apps/upbit-bot/` 안의 앱 코드(`index.html`, `style.css`, `main.js`, `ui/*`, `lib/*`, `tests/*`, `package.json`, `DISCLAIMER.md`)를 고친다. 금지: `server/*`, `spec*.md`, 블로그 파일, `.agents/`. 커밋·push 금지.

## 확인할 것
1. 코드: 지운 전략(vb/ma/rsi)의 흔적·죽은 코드·깨진 import, 저장값 이전의 데이터 손실 위험(포지션·계좌·로그), 매도 후 정지가 모든 매도 경로(전략·안전장치·수동·전 종목 청산)에서 맞게 되는지, 부분 체결·보류·실패면 계속 실행되는지, 외부 데이터 textContent 사용, 업비트 요청 수 불변(RSI는 cache.peek만).
2. `npm test` 전부 통과.
3. 브라우저(Playwright, require('playwright'), chromium.launch(); 업비트는 가짜 응답, 실제 api.upbit.com 호출 금지): 375px·1280px, 라이트·다크. 전략 라디오 없음, 카드·봇 탭 RSI와 45 이하 과매도 배지, 정지 종목 RSI, v2.2 저장값(vb 실행 중·ma 보유) 이전 배너·로그·재개 배너 제외, 로그 탭 카드 목록(값 없는 항목 숨김, JSON 대신 문장, 실거래 배지), 매수→익절 매도→"매도 완료 — 봇 정지"·카드 상태 정지, 카드 매수/추가 버튼이 포인트 줄과 겹치지 않음(보유 상태, 작은 글꼴 강제 포함), 가로 스크롤 없음, 터치 대상 ≥44px, 콘솔 오류(로컬 /health 404 제외) 0.
4. 스크린샷(deviceScaleFactor 2): 375px 보드+봇 탭, 375px 로그 탭, 1280px 보드 → `/mnt/project-files/upbit-simplify/review-375-board.png`, `review-375-log.png`, `review-1280.png` (네트워크 마운트: 경로 끝 슬래시 규칙, 폴더 전체 검색 금지).

## 보고
review-simplify.md 요약, 고친 것, 남은 위험, 스크린샷 경로를 한국어로 짧게.
