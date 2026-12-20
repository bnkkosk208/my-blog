# Review — upbit-bot v2.8.0 원격 접속(서버 1.3.0) · 보안 검증

검증자: Review 서브에이전트(Build와 분리). 지침 `.agents/upbit-bot/review-remote.md`. 실제 업비트·카카오·Tailscale 요청 없음(가짜 Host·신원 헤더, 가짜 응답).

## 결론
**통과(수정 2건 반영).** 원격 판정·인증·PIN·차단 목록·CSRF·보안 헤더가 계획(spec-remote §4)과 맞다. 심각도 높음(High) 이상 문제는 없었다.

## 확인 결과
| # | 항목 | 결과 |
|---|---|---|
| 1 | 바인드 | `start()`의 `server.listen(port, '127.0.0.1')`는 그대로. `REMOTE_ENABLED=false`면 원격 Host 403 `bad_host`, 기존 테스트 전부 통과 |
| 2 | 원격 판정 우회 | Host 대소문자·`:443` 허용. 후행 점·다른 포트·하위 도메인·`X-Forwarded-Host` 위조(Host가 외부)·쉼표 목록·로컬 Host+신원 헤더는 모두 403(테스트 추가). `X-Forwarded-Proto: http` 403. 신원 헤더 없음(Funnel) 403, 허용 로그인 불일치·헤더 중복(쉼표 결합) 403 |
| 2' | 로컬 프로세스의 헤더 위조 | 같은 PC의 프로세스는 Host·`Tailscale-User-Login`을 마음대로 붙일 수 있다. 하지만 원격 채널은 **기기 쿠키가 있어야** 하고 쿠키는 LOCAL_TOKEN이 필요한 로컬 등록 시작으로만 생긴다. 같은 PC 프로세스는 원래 `.env`를 읽을 수 있으므로 새로 생기는 위험은 없다고 판단(적절) |
| 3 | 인증 | 원격에서 `X-Local-Token`은 401(받지 않음). 등록: 로컬에서만 시작, 8자리·5분·1회, 코드당 5회 틀리면 폐기, 원격 10회/10분 → 15분 잠금(로컬과 따로). 쿠키 `__Host-ubdev; Secure; HttpOnly; SameSite=Strict; Path=/`(브라우저에서도 확인). 30일/7일 만료, 해제·로그아웃 쿠키 401. 서버에는 SHA-256 해시만, 비교는 `timingSafeEqual`. PIN은 scrypt + `timingSafeEqual` |
| 4 | PIN | 실거래 시작(문구+PIN)·모의→실거래 전환(문구+PIN)·실거래 수동 매수·실거래 전량 매도(문구+PIN)·실거래 금액/한도 증액에 PIN. 모두 정지는 PIN 없이. 5회 → 30분 잠금. PIN 미설정이면 그 동작은 원격에서 403 |
| 5 | 원격 차단 표 | 라우트를 직접 대조: `handleRemoteApi`는 허용 목록 방식(그 밖은 전부 403 `remote_forbidden`) — `/api/orders`·`/api/order`·`/api/chance`·`/api/orders/open`·`/api/notify/kakao/*`·`/api/notify/send`·`/api/remote/pair/start`·`revoke-all`·`/kakao/callback` 차단. `import`·`release`는 엔진에서 403. `.env`를 바꾸는 API는 원래 없음 |
| 6 | CSRF·헤더·비밀값 | 원격 쓰기 요청은 같은 출처 Origin + `X-Requested-With: upbit-bot` 필수, JSON 외 415, OPTIONS 403(CORS 없음). HSTS·X-Frame-Options DENY·nosniff·Referrer-Policy, HTML은 CSP(인라인 스크립트·이벤트 속성 해시, `frame-ancestors 'none'`). 응답·로그·감사 로그에 키·LOCAL_TOKEN·기기 토큰·PIN 없음(테스트) |
| 7 | 화면 | 375px(DPR 2, 가짜 헤더 주입): 등록 → 쿠키 발급, 모의 전체 시작·카드 정지·**모두 정지**(하단 바) 동작, 실거래 3단계 모달에 PIN 칸, 실거래 시작 시 PIN·문구 대화상자 → 시작 후 모두 정지 확인. 가로 스크롤 0. JS 오류 0(아래 참고). PC 화면(원격 켜짐: 상태·주소·기기 목록·등록 코드 표시 / 꺼짐) 콘솔 오류 0. 데모(서버 없음) 오류 0(수정 후) |
| 8 | README ⑬·버전 | 비개발자 순서(설치·Run unattended·HTTPS·`tailscale serve --bg 8787`·.env·등록·긴급 해제)와 Funnel 금지·PIN·해제 방법이 정확. 앱 2.8.0(main.js·importmap·package.json), 서버 1.3.0 |

## 발견·수정한 문제
1. **[중간] 해제된 기기의 `/health` 폴링이 원격 접속을 잠금** — 원격 `/health`가 쿠키 확인 실패를 무차별 대입 카운터에 셌다. 해제·만료된 휴대폰이 화면을 열어 두면(주기적 `/health`) 10번 만에 15분 잠금 → 다시 등록하려 해도 `remote_locked`. 고침: `/health`의 쿠키 확인은 잠금 카운터에 세지 않고(`authenticate(..., { count:false })`), 무효 쿠키는 `Set-Cookie`로 지운다. 실제 API(`/api/*`)의 실패 카운트·잠금은 그대로. (`server/devices.js`, `server/server.js`)
2. **[낮음] 데모(블로그 https) 회귀: 쓸데없는 `/health` 404** — `detectRemote()`가 https면 어디서나 같은 출처 `/health`를 물어 GitHub Pages에서 404 콘솔 오류가 1개 생겼다(v2.7엔 없음). 고침: PC 서버는 앱을 주소 맨 앞(`/`)에서 보여 주므로 경로가 `/`·`/index.html`일 때만 묻는다. (`ui/remote-access.js`)

추가 테스트(`tests/remote-access.test.js`, "Review:" 4개): /health 잠금 방지·쿠키 삭제, Host 우회 시도 모음, 허용 로그인 헤더 중복·대소문자, detectRemote 경로 조건.

## 남은 위험·참고
- `/health`는 신원 헤더가 있는 테일넷 사용자에게 인증 전에도 버전·DRY_RUN·키 설정 여부·서버 한도를 보여 준다(로컬과 같은 정보, 비밀값 아님). 낮음.
- `/health`에서 쿠키 추측은 잠금에 걸리지 않지만 토큰이 256비트 무작위라 현실적 위험 없음.
- PIN 잠금(5회 → 30분)은 전역이라, 쿠키를 훔친 사람이 일부러 틀려 주인의 원격 위험 동작을 30분 막을 수 있다(모두 정지·PC 조작은 영향 없음). 낮음.
- 테일넷을 다른 사람과 공유하면 그 사람도 신원 헤더를 가진다 → 등록 코드가 없으면 못 들어오지만 `REMOTE_ALLOWED_LOGINS` 설정을 권장(README에 "선택, 권장"으로 있음).
- PC에서 tailscale 말고 다른 리버스 프록시가 같은 포트로 헤더를 그대로 넘기면 신원 헤더 확인이 무력해진다. README대로 `tailscale serve`만 쓰고 `REMOTE_REQUIRE_TS_IDENTITY=true` 유지.
- 휴대폰에서 PIN이 필요한 동작은 서버가 먼저 403 `pin_required`로 답한 뒤 대화상자를 띄우는 흐름이라, 브라우저 콘솔에 "Failed to load resource 403" 네트워크 줄이 남는다(JS 오류 아님, 의도된 응답).
- 모의 모드 휴대폰 화면에서는 상단 "● 원격(기기이름)" 칩이 보이지 않는다(실거래 모드에서만 칩 줄 표시). 기능 문제는 아님.
- 실제 Tailscale이 Host·`X-Forwarded-Host`·`Tailscale-User-Login`을 어떻게 붙이는지는 사용자 실기기 확인 필요(spec §9 마지막 항목). 두 경우(Host 유지 / X-Forwarded-Host) 모두 코드가 처리한다.

## npm test
`npm test` — tests 219 · pass 219 · fail 0.

## 스크린샷(375px, deviceScaleFactor 2)
- `/mnt/project-files/upbit-remote/remote-pair.png` — 휴대폰 기기 등록 대화상자(코드 입력)
- `/mnt/project-files/upbit-remote/remote-main.png` — 등록 후 원격 화면, 모의 실행 중·하단 모두 정지
- (추가) `/mnt/project-files/upbit-remote/remote-live-pin.png` — 실거래 3단계 모달의 PIN 칸
- (추가) `/mnt/project-files/upbit-remote/remote-pin.png` — 실거래 시작 PIN·확인 문구 대화상자
