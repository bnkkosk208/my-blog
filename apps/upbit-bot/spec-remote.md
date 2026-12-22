# spec-remote — 휴대폰·외부에서 로컬 서버에 안전하게 접속 (upbit-bot v2.8.0)

> 상태: **계획(승인 대기)**. 이 문서는 코드를 바꾸지 않았다. 승인 후 Build가 PR #11(미머지) 브랜치에 이어서 구현한다.
> 대상: 윈도우 PC(로컬 서버, 실거래 키 보관) + 휴대폰(아이폰/안드로이드)으로 설정·감시. 실매매를 서버 실행(탭 닫아도 동작)으로 돌린다.

## 0. 요청과 목표
> 실매매로 사용하고, 백그라운드에서 모니터링 할거야. 필요한게 뭐지?
> 휴대폰에서 동일한 기능을 실행하고 싶고, 외부에서도 접속할 수 있는 안전한 방법으로 코딩해줘.

- 휴대폰(집 밖 LTE 포함)에서 PC 서버 화면을 그대로 열어 **서버 실행 중인 봇**을 보고 조작한다(설정·시작·정지·수동 매수/매도·모두 정지).
- **인터넷에 포트를 열지 않는다.** API 키·카카오 토큰은 PC 밖으로 나가지 않는다.
- 원격 전용 인증(기기 등록)을 추가하고, 실거래·위험 동작은 원격에서도 재확인한다.

## 1. 현재 코드 상태(읽은 결과)
| 위치 | 지금 동작 | 원격 접속에 걸리는 점 |
|---|---|---|
| `server/server.js` `start()` | `server.listen(port, '127.0.0.1')` | 그대로 둔다(★ 아래 방식은 바인드 변경 불필요) |
| `createApp` `hosts` | Host가 `127.0.0.1:포트`·`localhost:포트`만 허용(DNS 리바인딩 방지) | 원격 Host(예: `내pc.tailXXXX.ts.net`)는 403 `bad_host` |
| `sameOrigins` / `corsHeaders` | Origin은 `http://127.0.0.1:포트`·`http://localhost:포트` + `ALLOWED_PAGES_ORIGIN`(CORS) | 원격 화면의 Origin `https://내pc….ts.net`은 403 |
| `handleEngine` | Origin이 sameOrigins가 아니면 403("이 PC의 http://localhost 화면에서만") | 원격 조작 불가 |
| `checkToken` | `X-Local-Token`=`.env LOCAL_TOKEN`(한 개, 영구). 5회 실패 → 1분 잠금(전역 카운터) | 휴대폰에서 긴 토큰 입력·보관이 불편, 원격 실패가 PC까지 잠금 |
| `engine-host.js` | 실거래 무장(armed)은 메모리, 재시작 시 `실거래 시작` 재입력. `/api/orders`는 엔진(X-Engine-Key) 루프백만 | 그대로 유지(장점) |
| `main.js` `serverBase()`·`liveEligibility()`·`servedByServer()` | `ui/live-gate.js isServedLocally()` = `http:` + `127.0.0.1/localhost` + 포트일 때만 "로컬 서버 화면" | `https://…ts.net`에서는 실거래·서버 실행 버튼이 막힘 |
| `lib/store.js tokenStore` | 토큰을 sessionStorage(탭 닫으면 사라짐) | 휴대폰에서 매번 토큰 입력 |
| `ui/remote.js` | 서버 엔진 폴링(보이면 1초, 숨김 10초), `X-Local-Token` 헤더 | 인증 헤더만 바꾸면 그대로 재사용 가능 |
| 카카오(`kakao.js`) | 리다이렉트 `http://localhost:포트/kakao/callback` | 휴대폰에서 카카오 연결 불가 → PC 전용 유지 |
| `index.html` | 인라인 `<script>` 2개(8행, 308행) + importmap | CSP는 해시 방식 필요 |

## 2. 접속 방식 비교(조사, 2026-12 기준)
| | ★ A. Tailscale + `tailscale serve`(테일넷 전용) | B. Cloudflare Tunnel + Access | C. 공유기 포트포워딩 + HTTPS |
|---|---|---|---|
| 인터넷 공개 | **아니오.** 내 테일넷 기기만 접속 | 예(공개 주소). Access 로그인 뒤에 숨김 | 예(포트가 인터넷에 열림) |
| 비용 | 무료(Personal: 사용자 6명, 기기 무제한) | 무료(Zero Trust Free: 50명) + **내 도메인 필요**(유료일 수 있음) | 무료(도메인·DDNS 별도) |
| HTTPS 인증서 | 자동(`기기이름.테일넷이름.ts.net`) | 자동(Cloudflare) | 직접(Let's Encrypt+도메인+갱신) |
| 설치 난이도(비개발자) | 쉬움: PC·폰에 앱 설치, 같은 계정 로그인, 명령 1줄 | 중간: 도메인 Cloudflare 연결, 터널·Access 정책·IdP 설정 | 어려움: 공유기 설정, 인증서, 공인 IP 변동 |
| 윈도우 상시 실행 | "Run unattended"(로그아웃 상태에서도 동작), `serve --bg`는 재부팅 후 자동 재개 | `cloudflared` 윈도우 서비스 | 서버 자체를 인터넷에 노출 |
| 폰 앱 | 아이폰·안드로이드 Tailscale 앱(VPN 켜기) | 없음(브라우저 로그인) | 없음 |
| 주요 위험 | 테일넷 계정 탈취 → 기기 등록 + PIN으로 2차 방어 | Access 정책 실수(앱을 터널보다 먼저 만들지 않으면 잠시 공개), 공개 주소 스캔 | 스캔·무차별 대입·서버 취약점 직격. 이 서버는 인터넷 노출용으로 설계되지 않음 → **비권장** |

- **권장: A(Tailscale serve, Funnel은 사용하지 않음).** 포트를 열지 않고, 서버는 계속 `127.0.0.1`만 열며, HTTPS가 자동이다. `tailscale serve`는 `http://127.0.0.1:포트`로 프록시하고 원래 Host(`…ts.net`)를 유지하며, `Tailscale-User-Login` 신원 헤더를 붙이고 클라이언트가 보낸 같은 헤더는 지운다.
- `trycloudflare.com` 빠른 터널은 "테스트·개발 전용", 무작위 공개 주소, 인증 없음 → 사용 금지.
- Tailscale **Funnel**(공개 공유)은 쓰지 않는다. 서버는 Funnel 경유 요청(신원 헤더 없음)을 원격으로 받지 않는다(§4.1).

출처
- [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve) · [tailscale serve 명령(--bg, reset, status)](https://tailscale.com/docs/reference/tailscale-cli/serve) · [Run unattended(윈도우)](https://tailscale.com/docs/how-to/run-unattended) · [가격(Personal 무료)](https://tailscale.com/pricing?plan=personal) · [무료 플랜](https://tailscale.com/kb/1154/free-plans)
- Host 유지 사례: [Open your Mac's dev server on your phone over Tailscale](https://flaviocopes.com/tailscale-dev-server-phone/) ("tailscale serve keeps the original Host header") — 구현 시 테스트로 재확인
- [Cloudflare Access: self-hosted public app](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) · [Zero Trust 요금(Free 50명)](https://www.cloudflare.com/plans/sase-zero-trust/) · [Quick Tunnels(테스트 전용)](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/)

## 3. 전체 구조(권장안)
```
휴대폰(Tailscale 앱 ON) ──HTTPS──> 내pc.tailXXXX.ts.net:443 (tailscaled, 인증서 자동)
                                     └─ http://127.0.0.1:8787 (upbit-bot 서버, 지금처럼 루프백만)
                                         ├─ Host=…ts.net → "원격" 요청으로 분류 → 기기 인증 + 원격 정책
                                         └─ Host=127.0.0.1/localhost → "로컬" 요청(지금과 동일, LOCAL_TOKEN)
```
- 원격/로컬 구분은 **Host 헤더**로 한다. 서버가 루프백에만 열려 있으므로 Host·신원 헤더를 붙일 수 있는 것은 같은 PC의 프로세스(tailscaled 포함)뿐이다.
- 업비트 주문은 지금처럼 PC에서 나간다 → 업비트 허용 IP(PC 공인 IP) 설정은 바뀌지 않는다.
- 휴대폰은 **서버 실행(owner=server) 화면의 원격 조작자**다. 휴대폰 브라우저가 엔진을 돌리지 않는다.

## 4. 서버 변경 (`server/`)
### 4.1 설정(.env, `.env.example`에 한국어 설명 추가)
| 키 | 기본 | 뜻 |
|---|---|---|
| `REMOTE_ENABLED` | `false` | 원격 접속 전체 스위치. false면 지금과 100% 같다 |
| `REMOTE_HOSTS` | (비움) | 허용할 원격 주소(Host) 목록, 쉼표. 예 `내pc.tail1234.ts.net`. 포트 없는 이름 또는 `이름:포트`. `.ts.net`이 아닌 값은 시작 시 경고(허용은 함: B안 대비) |
| `REMOTE_REQUIRE_TS_IDENTITY` | `true` | 원격 요청에 `Tailscale-User-Login` 헤더가 없으면 거부(Funnel·잘못된 프록시 차단) |
| `REMOTE_ALLOWED_LOGINS` | (비움) | 비우지 않으면 이 로그인(이메일)만 허용. 비우면 헤더 존재만 확인 |
| `REMOTE_PIN` | (비움) | 원격 실거래·위험 동작 PIN(6~12자리 숫자). 첫 실행 때 서버가 해시(scrypt)로 바꿔 `REMOTE_PIN_HASH`로 저장하고 평문 줄은 지운다 |
| `REMOTE_DEVICE_DAYS` | `30` | 등록 기기 세션 최대 일수(1~90) |
| `REMOTE_IDLE_DAYS` | `7` | 이 기간 접속이 없으면 기기 세션 만료 |

- 바인드 주소는 **바꾸지 않는다**(`127.0.0.1` 고정). `0.0.0.0`/LAN 바인드 옵션은 만들지 않는다.
- `loadConfig`: `remote = { enabled, hosts:Set(소문자), requireIdentity, allowedLogins:Set, pinHash, deviceDays, idleDays }`. `REMOTE_ENABLED=true`인데 `REMOTE_HOSTS`가 비면 원격 꺼짐 + 시작 경고.

### 4.2 요청 분류·Host/Origin 검사 (`server.js` 최상위 핸들러)
1. Host가 로컬 hosts면 `req.channel='local'`(지금과 동일).
2. 원격 켜짐 + Host가 `REMOTE_HOSTS`(포트 생략형은 `이름`·`이름:443` 모두)면 `req.channel='remote'`. 아니면 403 `bad_host`(지금과 동일).
3. 원격이면: `REMOTE_REQUIRE_TS_IDENTITY` 시 `tailscale-user-login` 필수, `REMOTE_ALLOWED_LOGINS` 검사 → 실패 403 `remote_identity`. `X-Forwarded-Proto`가 있으면 `https`만.
4. Origin: 원격은 `https://<REMOTE_HOST>`만 같은 출처로 인정. **원격 채널에는 CORS(`ALLOWED_PAGES_ORIGIN`)를 적용하지 않는다.** 상태 변경 요청(POST/PUT/DELETE)은 원격에서 **Origin 필수**(없으면 403) + `Content-Type: application/json` 또는 빈 본문 + 커스텀 헤더 `X-Requested-With: upbit-bot` 필수(CSRF 이중 방어).
5. `handleEngine`의 Origin 검사를 `sameOrigins ∪ remoteOrigins`로 확장(채널 일치 확인: 원격 Host로 온 요청의 Origin은 원격 출처여야 함).

### 4.3 원격 인증: 기기 등록(페어링) — 새 파일 `server/devices.js`
- **등록 시작은 PC(로컬 채널)에서만**: 설정 > 원격 접속 > [휴대폰 등록] → `POST /api/remote/pair/start`(LOCAL_TOKEN 필요, 로컬 채널 전용) → 8자리 숫자 코드 + 만료 5분 + QR(주소 `https://<REMOTE_HOST>/#pair`, **코드는 QR에 넣지 않고 화면에만**) 표시. 동시에 하나만 유효.
- 휴대폰: `https://<REMOTE_HOST>/` 열기 → "이 기기 등록" → 기기 이름 + 코드 입력 → `POST /api/remote/pair/finish`.
  - 코드 5회 틀리면 그 코드 폐기(다시 PC에서 발급). 원격 채널 전체 실패 카운터: 10회/10분 → 15분 잠금(로컬 채널 잠금과 **분리**).
  - 성공 시 서버가 32바이트 무작위 기기 토큰 발급 → 응답 `Set-Cookie: __Host-ubdev=<토큰>; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=<deviceDays>`. 토큰은 JS가 읽을 수 없다(XSS로 탈취 불가).
  - 서버는 `server/data/devices.json`(권한 600)에 **SHA-256 해시**, 이름, 로그인(Tailscale), 등록·마지막 접속 시각, 만료만 저장. 평문 토큰은 저장·로그하지 않는다.
- 원격 API 인증: 쿠키 해시 일치 + 만료/유휴 확인 + 그 기기의 등록 로그인 = 현재 `Tailscale-User-Login`(설정 시). 실패 401 `device_auth`.
- **원격 채널에서는 `X-Local-Token`(LOCAL_TOKEN)을 받지 않는다.** 마스터 토큰이 새도 원격에서 쓸 수 없고, 원격 무차별 대입 대상이 줄어든다.
- 기기 관리: `GET /api/remote/devices`(양쪽), `DELETE /api/remote/devices/:id`(양쪽; 원격은 자기 기기만, 로컬은 전부), `POST /api/remote/devices/revoke-all`(로컬 전용, 긴급).
- 원격 로그아웃: `POST /api/remote/logout` → 해당 기기 삭제 + 쿠키 만료.

### 4.4 원격 위험 동작 재확인(PIN) — `server.js` 원격 정책 표
`REMOTE_PIN_HASH`가 설정돼 있으면 아래 동작은 본문 `pin` 필수(scrypt 검증, 5회 실패 → 원격 위험 동작 30분 잠금 + 카톡 경고). PIN 미설정이면 해당 동작을 **원격에서 막는다**(조회·모의·정지는 허용).

| 엔드포인트(서버 엔진) | 로컬 | 원격 |
|---|---|---|
| `GET /health`, `GET /api/engine/status·state`, `GET /api/notify/status`, `GET /api/positions`, `GET /api/accounts` | 허용 | 허용(조회) |
| `PUT /api/engine/settings`, `POST/DELETE /api/engine/slots` | 허용 | 허용. 단 실거래 모드에서 금액·한도를 **늘리는** 변경은 PIN |
| `POST /api/engine/start`·`stop`(모의) | 허용 | 허용 |
| `POST /api/engine/start`(실거래) | 확인 문구 | 확인 문구 `실거래 시작` **+ PIN** |
| `POST /api/engine/mode`(paper→live) | 확인 문구 | 확인 문구 + PIN |
| `POST /api/engine/buy`(실거래 수동 매수) | 허용 | PIN |
| `POST /api/engine/sell`(개별 매도) | 허용 | 허용(청산 쪽은 막지 않음, 확인 대화상자) |
| `POST /api/engine/liquidate`(전량 매도) | 허용 | PIN + 확인 문구 `전량 매도` |
| `POST /api/engine/halt`(모두 정지) | 허용 | **항상 허용**(PIN 없음, 1회 확인 탭) |
| `POST /api/engine/paper/reset` | 허용 | 확인 문구 |
| `POST /api/engine/import`·`release`(실행 위치 이동) | 허용 | **차단** 403 `remote_forbidden`(휴대폰 브라우저가 실행 주체가 되면 안 됨) |
| `POST /api/orders`, `DELETE /api/order`, `GET /api/chance`·`/api/orders/open` 직접 호출 | 허용 | **차단**(주문은 서버 엔진만) |
| `/api/notify/kakao/login`·`disconnect`, `/kakao/callback` | 허용 | **차단**(카카오 연결은 PC에서) |
| `POST /api/notify/test` | 허용 | 허용(하루 상한 동일) |
| `/api/remote/pair/start`, `revoke-all` | 허용 | 차단 |
| `.env` 변경 | API 없음(유지) | API 없음 — **원격에서 .env·DRY_RUN·키·허용 마켓·서버 한도는 절대 못 바꾼다** |
| 업비트 키 두 줄(v2.10 예외, spec-key-input §7) | `/api/keys*` 로컬 토큰(+PIN 설정 시 PIN) | `/api/keys*` 네 경로만, 등록 기기 + **PIN 필수**. 키 이름 고정·영문숫자만이라 다른 `.env` 줄은 못 바꿈. DRY_RUN·허용 마켓·서버 한도는 여전히 PC/터미널 전용 |

- 서버 최종 한도(`MAX_ORDER_KRW`, `DAILY_MAX_ORDERS`, `ALLOWED_MARKETS`, 장부 초과 매도 금지, DRY_RUN)는 그대로 마지막 방어선.
- 원격이 owner=browser 상태를 만나면: 조회만 가능, 화면에 "PC에서 [서버에서 실행으로 옮기기]를 먼저 하세요".

### 4.5 응답 보안 헤더(원격 채널 전체, 정적 파일 포함)
- `Strict-Transport-Security: max-age=31536000`(원격만), `X-Frame-Options: DENY` + CSP `frame-ancestors 'none'`(클릭재킹), `Referrer-Policy: no-referrer`, `Cache-Control: no-store`(API·HTML).
- CSP: `default-src 'self'; connect-src 'self' https://api.upbit.com wss://api.upbit.com; script-src 'self' 'sha256-…'(인라인 2개·importmap 해시를 서버 시작 시 index.html에서 계산); style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'`. (CDN을 쓰는 경우 Build가 index.html을 확인해 추가.)
- 키·토큰·PIN·쿠키 값은 응답·로그·오류에 절대 넣지 않는다. `/health`는 원격에 `remote:{channel:'remote', paired:bool}`만 추가 노출(로그인 이메일·기기 목록은 인증 후).

### 4.6 로그·알림
- 감사 로그 `server/data/remote-audit.log`(권한 600, 1MB 넘으면 1개 회전): 시각, 채널, 기기 이름, Tailscale 로그인, 동작, 결과 코드. 토큰·PIN·본문 값 없음.
- 콘솔: 원격 요청 줄에 `[원격:기기이름]` 접두.
- 카톡(켜져 있으면): 새 기기 등록, 원격 실거래 시작/전환, 원격 전량 매도, 원격 PIN 잠금, 원격 인증 잠금.

### 4.7 시작 안내(`start()`)
- `REMOTE_ENABLED=true`면: `원격 접속: https://<host>/ (Tailscale serve 필요)`, PIN 설정 여부, 등록 기기 수 출력.
- `tailscale serve`를 서버가 대신 실행하지 않는다(사용자가 1회 설정, §6).

## 5. 앱 변경 (`main.js`, `ui/`)
- `ui/live-gate.js`: `isServedLocally()` 유지 + 새 `isServedRemotely(loc, health)` = `https:` 이고 같은 출처 `/health`가 `remote.channel==='remote'`. `servedByServer()` = 로컬 또는 원격(top window일 때).
- `serverBase()`: 원격 화면이면 `''`(같은 출처). 원격 화면에서는 `settings.serverBase` 입력칸 숨김.
- `liveEligibility()`·서버 실행 UI: 원격 화면도 "서버 화면"으로 인정. 단 원격은 owner=server일 때만 조작, `[브라우저로 되돌리기]`·`[서버로 옮기기]` 버튼 숨김.
- 인증: 원격이면 `X-Local-Token` 대신 쿠키(자동) + `X-Requested-With: upbit-bot`. `ui/remote.js createEngineApi`에 `auth: 'token'|'device'` 옵션, `credentials: 'same-origin'`. 401 `device_auth` → 기기 등록 화면.
- 새 `ui/remote-access.js`:
  - (PC) 설정 > **원격 접속** 구역: 상태(켜짐/주소/PIN 설정 여부), [휴대폰 등록] → 코드·QR·남은 시간, 등록 기기 목록·[해제]·[모두 해제].
  - (휴대폰) 등록 화면: 기기 이름, 8자리 코드(숫자 키패드 `inputmode="numeric"`), 결과 안내.
  - (휴대폰) PIN 대화상자: 위험 동작 때마다 입력(저장 안 함), 실거래 진입은 기존 3단계 모달에서 "로컬 토큰" 칸 대신 "PIN" 칸.
- 상단 칩: `● 원격(기기이름) · 서버 실행 중(실주문)`. 하단 바(599px 이하)에 **모두 정지** 버튼 고정(원격에서 항상 보이게).
- 카카오 연결 버튼: 원격 화면에서는 비활성 + "카카오 연결은 PC에서 해 주세요".
- QR 생성: 외부 라이브러리 없이 작은 QR 인코더를 `lib/qr.js`로 넣거나(권장 아님, 코드 큼) **QR 없이 주소 표시 + 복사 버튼**(권장). → 결정 항목 아님, Build는 주소 표시만 구현.
- 버전: `APP_VERSION='2.8.0'`, importmap·`package.json` 2.8.0, 서버 `VERSION='1.3.0'`, `FEATURES`에 `'remote'` 추가.

## 6. 사용자(오라버니)가 직접 할 일 — 비개발자용
1. **PC 준비(이미 했으면 생략)**: 서버 실행이 되고, 절전 끄기·시작 프로그램 등록(README ⑫).
2. **Tailscale 설치(PC)**: tailscale.com에서 Windows 앱 설치 → 구글/애플 등 계정으로 로그인 → 트레이 아이콘 우클릭 > Preferences > **Run unattended** 체크(로그아웃·재부팅 후에도 동작).
3. **Tailscale 설치(휴대폰)**: 앱스토어/플레이스토어에서 Tailscale 설치 → **PC와 같은 계정**으로 로그인 → VPN 허용.
4. **관리 화면에서 HTTPS 켜기**: tailscale.com 관리 콘솔 > DNS > MagicDNS와 HTTPS Certificates 켜기(첫 `serve` 실행 때 안내가 나오면 그대로 따라도 됨).
5. **PC에서 명령 1줄**(관리자 명령 프롬프트): `tailscale serve --bg 8787` → 표시되는 주소(`https://내pc이름.tailXXXX.ts.net`)를 적어 둔다. 끄기: `tailscale serve reset`, 확인: `tailscale serve status`.
   - **Funnel은 켜지 않는다**(`tailscale funnel` 명령 쓰지 않기).
6. **`server/.env` 수정**: `REMOTE_ENABLED=true`, `REMOTE_HOSTS=내pc이름.tailXXXX.ts.net`, `REMOTE_PIN=` 6자리 이상 숫자(생일·연속 숫자 금지), (선택) `REMOTE_ALLOWED_LOGINS=내 Tailscale 로그인 이메일` → 서버 다시 켜기.
7. **휴대폰 등록**: PC 화면 `http://localhost:8787` > 설정 > 원격 접속 > [휴대폰 등록] → 휴대폰에서 주소 열고 코드 입력. 휴대폰 홈 화면에 바로가기 추가 권장.
8. **(선택) 카톡 "앱 열기"를 휴대폰 주소로**: `.env KAKAO_LINK_URL=https://내pc….ts.net/` + 카카오 콘솔 웹 도메인에 같은 주소 추가.
9. **긴급 시**: 휴대폰에서 [모두 정지] / 휴대폰 분실: PC에서 [모두 해제] 또는 Tailscale 관리 콘솔에서 휴대폰 기기 삭제 / 원격 전체 차단: PC에서 `tailscale serve reset` 또는 `.env REMOTE_ENABLED=false`.

- 주의: 업비트 허용 IP는 **PC 공인 IP 그대로** 둔다(주문은 PC에서 나감). 휴대폰 IP를 등록할 필요 없다.
- 휴대폰에서 Tailscale VPN이 꺼져 있으면 접속이 안 된다(정상).

## 7. 파일별 변경
| 파일 | 변경 |
|---|---|
| `server/server.js` | `loadConfig` 원격 설정, Host 채널 분류·신원 헤더·Origin/CSRF 검사, 원격 정책 표(§4.4) 미들웨어, 원격 보안 헤더·CSP, `/api/remote/*` 라우트, 로컬/원격 실패 카운터 분리, `/health`에 `remote` 필드, 시작 안내, PIN 해시 이전, `VERSION 1.3.0`, `FEATURES += 'remote'` |
| `server/devices.js`(신규) | 페어링 코드(발급·만료·시도 제한), 기기 토큰 발급·해시 저장·검증·만료·해제, scrypt PIN 해시/검증, 감사 로그 |
| `server/engine-host.js` | `handle()`에 `ctx {channel, device, pinOk}` 인자 추가 — 실거래 start/mode/buy/liquidate/설정 증액에서 원격 PIN 요구, import/release 원격 차단. 카톡 알림 문구 |
| `server/env.js` | `setEnvValue` 재사용(REMOTE_PIN → REMOTE_PIN_HASH 이전 시 평문 줄 삭제 함수 `removeEnvKey` 추가) |
| `server/.env.example`, `server/README.md` | §4.1 항목 설명, 새 장 "⑬ 휴대폰·외부에서 접속(Tailscale)" + 문제 해결 표 |
| `ui/live-gate.js` | `isServedRemotely`, 칩 문구, 실거래 모달 원격 모드(PIN 칸) |
| `ui/remote.js` | `createEngineApi` 인증 모드(device), `X-Requested-With`, 401 처리 |
| `ui/remote-access.js`(신규) | PC 원격 접속 구역, 휴대폰 등록 화면, PIN 대화상자 |
| `main.js` | `serverBase/servedByServer/liveEligibility` 원격 인식, 원격에서 옮기기/되돌리기·카카오 연결 숨김, 하단 바 모두 정지, `APP_VERSION 2.8.0` |
| `index.html`, `style.css` | 원격 접속 구역·등록 화면·PIN 대화상자 마크업/스타일(모바일 우선), importmap 2.8.0 |
| `package.json` | 2.8.0, test 목록에 `tests/remote-access.test.js` |
| `tests/remote-access.test.js`(신규) | §8 |
| `quickstart.html` | 원격 접속 요약 3줄 |

## 8. 테스트(가짜 요청, 네트워크·실제 Tailscale 없음)
기능
- `REMOTE_ENABLED=false`: 원격 Host → 403 `bad_host`, 기존 테스트 전부 통과(회귀 없음).
- 원격 Host + 신원 헤더 + 등록 쿠키 → `/api/engine/state` 200. Host 대소문자·`:443` 붙은 형태 허용.
- 페어링: 로컬에서 start → 원격 finish(맞는 코드) → Set-Cookie 속성(`__Host-`, Secure, HttpOnly, SameSite=Strict) 확인, devices.json에 평문 토큰 없음.
- 원격 실거래 start: PIN 없음 403, 틀린 PIN 401, 맞는 PIN+문구 200. PIN 미설정이면 403 `remote_pin_required`.
- 원격 halt: PIN 없이 200. 원격 sell 허용, liquidate PIN 필요.
보안
- 원격 채널에서 `X-Local-Token`만으로 접근 → 401(마스터 토큰 거부).
- 신원 헤더 없는 원격 요청(Funnel 가정) → 403. `REMOTE_ALLOWED_LOGINS` 불일치 → 403. 등록 로그인과 다른 로그인으로 같은 쿠키 → 401.
- CSRF: 원격 POST에 Origin 없음/다른 Origin/`X-Requested-With` 없음 → 403. 로컬 Origin으로 원격 Host 요청 → 403.
- 원격 import/release/orders/order DELETE/kakao login/pair start/revoke-all → 403.
- 무차별 대입: 페어링 코드 5회 틀리면 코드 폐기, 원격 10회/10분 → 15분 잠금, **이때 로컬 채널은 잠기지 않음**. PIN 5회 → 30분 잠금.
- 만료: 기기 30일·유휴 7일 지나면 401(가짜 시계). 해제한 기기 쿠키 401.
- 응답·로그·감사 로그·오류에 토큰/PIN/키 문자열이 없음(문자열 검사).
- 원격 응답 헤더: HSTS, X-Frame-Options DENY, CSP(frame-ancestors none, 인라인 스크립트 해시가 index.html 실제 내용과 일치).
- `.env`에 `REMOTE_PIN` 평문 → 시작 후 `REMOTE_PIN_HASH`만 남음.
- 정적 서빙: 원격에서도 `server/`·숨김 파일 404 유지.
앱
- `isServedRemotely` 판정, 원격일 때 serverBase=''·토큰 칸 대신 PIN 칸·옮기기 버튼 숨김(`tests/remote-access.test.js` 단위 + 기존 `mobile.test.js`·`release.test.js` 2.8.0).

## 9. 검증 체크리스트(Review용)
- [ ] `npm test` 전부 통과, 새 테스트 포함
- [ ] 서버 `listen`이 여전히 `127.0.0.1`
- [ ] `REMOTE_ENABLED=false` 기본값에서 동작이 v2.7.0과 같음
- [ ] 원격 정책 표(§4.4)와 코드가 1:1(특히 halt 항상 허용, import/release·직접 주문 차단)
- [ ] 키·카카오 토큰·기기 토큰·PIN이 어떤 응답/로그에도 없음
- [ ] 휴대폰 폭(375px)에서 등록 화면·PIN 대화상자·모두 정지 버튼 사용 가능
- [ ] README ⑬ 단계가 실제 화면·명령과 맞음(Funnel 금지 문구 포함)
- [ ] (사용자 실기기) PC `tailscale serve --bg 8787` → 휴대폰 LTE에서 주소 접속·등록·모의 시작/정지·모두 정지 확인 후 실거래

## 10. 사용자 결정 필요 항목
1. **접속 방식** — ★ A. Tailscale serve(테일넷 전용, 무료, 포트 안 엶) / B. Cloudflare Tunnel+Access(내 도메인 필요, 공개 주소) / C. 포트포워딩(비권장)
2. **원격 실거래 위험 동작에 PIN** — ★ 사용(실거래 시작·전환·수동 매수·전량 매도·한도 증액에 PIN, 모두 정지는 PIN 없이) / 미사용(확인 문구만; 이 경우 해당 동작은 원격에서 막힘)
3. **원격에서 허용 범위** — ★ 서버 실행 조작 전부(위 표대로, 실행 위치 옮기기·카카오 연결·.env는 PC 전용) / 보기 + 모두 정지만(가장 보수적)
4. **기기 세션 기간** — ★ 최대 30일 + 7일 미사용 시 만료 / 7일 / 매번 PIN 로그인(세션 1일)

## 11. 진행 규칙
- 버전 v2.8.0(앱), 서버 1.3.0. 브랜치 규칙에 따라 **PR #11(미머지)에 이어서** 커밋한다.
- Build·Review 서브에이전트 분리, 각자 지침 파일 사용. 실제 업비트·카카오·Tailscale 호출 없이 가짜 응답으로 테스트.
