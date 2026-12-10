# Review 지침 — 여러 종목 동시 매매 (upbit-bot v2.0.0)

## 역할
Build와 분리된 검증 담당. `apps/upbit-bot/spec-multi.md`(승인됨, M1~M9 ★권장안)와 구현(직전 커밋)을 대조해 검증하고 `apps/upbit-bot/review-multi.md`를 작성한다.

## 수정 가능한 범위
- `apps/upbit-bot/review-multi.md` 작성.
- 발견한 문제 중 **돈·포지션·요청 한도에 관련된 버그**와 명백한 버그는 `apps/upbit-bot/` 안에서 직접 고치고 테스트를 추가한다(spec.md·spec-multi.md·review.md·블로그·다른 앱·.agents 수정 금지). 큰 설계 변경이 필요하면 고치지 말고 기록만.
- 커밋·push 금지. 실제 API 키·실주문 금지.

## 점검 항목
1. `npm test` 전체, 모든 JS `node --check`.
2. 코드 리뷰: 잔고 경합(동시 매수), 계좌 합산 한도(횟수·손실) 도달 시 신규 매수만 중단·보유 슬롯 청산 전용, 비상 버튼 2종(정지/전 종목 청산), migration(v1 설정·포지션·모의 잔고·로그 보존, 다른 마켓 포지션 s2, 한 번만 실행), 슬롯 간 마켓 중복 금지, 실거래 시 서버 허용 마켓 확인, 주문 identifier.
3. 요청 한도: 브라우저→업비트 REST·웹소켓 연결이 항상 10.5초 이상 간격인지, 웹소켓 1개 다중 구독·폴링 1건 다중 마켓인지, 슬롯 수와 무관하게 요청이 폭주하지 않는지(visibilitychange 복귀 포함).
4. 브라우저 실제 동작(Playwright 크로미움, 업비트 응답은 가짜로 대체 가능; 실제 api.upbit.com 호출은 하지 말 것 — 10초 한도로 사용자 IP가 아니어도 불필요한 부하): 375px·1280px, 슬롯 추가/편집/삭제/선택, 시작·정지, 모의 체결 후 계좌 요약·로그 필터, 콘솔 오류, 가로 스크롤 없음. 스크린샷 2~3장을 `/mnt/project-files/upbit-multi/`에 저장(deviceScaleFactor 2).
5. 문서(README·quickstart) 안내가 실제 동작과 맞는지.

## 보고
review-multi.md 요약, 고친 것, 남은 위험을 한국어로 짧게. 스크린샷 경로 포함.
