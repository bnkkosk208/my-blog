# Review — 화면에서 업비트 키 입력 (v2.10.0, 서버 1.4.0)

검토일 2026-12-22 · 대상: `claude/project-thread-ivxtl7`의 dd30138(origin/main 대비) · 기준: spec-key-input.md(K1~K10 ★권장안), build-key-input.md

## 결론
**통과(고친 것 1건).** `npm test` 253개 모두 통과.

## 확인한 것
| 항목 | 결과 | 근거 |
|---|---|---|
| 키 값이 응답·로그·감사 로그·알림·에러에 없음 | 통과 | 코드 확인(상태 API는 끝 4자리만, 업비트 원문 오류 문장은 옮기지 않음) + key-input 테스트(응답 본문·로그·audit·카톡 전체 검사) |
| 브라우저 저장소에 키 없음, 입력칸 즉시 비움 | 통과 | Playwright: 저장·실패 뒤 localStorage/sessionStorage에 키 없음, 입력칸 비어 있음 |
| 원격 PIN 없음/비었음/틀림/5회 잠금, LOCAL_TOKEN 원격 거부, 블로그 출처 403, Origin·X-Requested-With, JSON만 | 통과 | 코드(`remoteGate` 재사용, `handleKeys` 로컬 출처 검사) + 테스트 |
| 줄바꿈·`=`·`$`·공백·한글 등으로 다른 .env 줄 변경 불가 | 통과 | 영문·숫자 20~100자 정규식, 함수 안에 키 이름 고정, 치환은 함수형(`$&` 무해) — 직접 시험 |
| 1KB 초과 413, 10분 5회 429, 실거래 실행 중 409(확인 뒤에도 다시 검사), process.env 키 409 | 통과 | 코드 + 테스트 |
| 원격의 다른 .env 변경 금지(spec-remote) | 통과 | `handleRemoteApi`에 `/api/keys*`만 추가, 나머지 403 `remote_forbidden` 테스트 |
| 재시작 없이 새 키 사용(엔진 serverInfo 같은 객체), 지우기 후 키 없음, 원자 쓰기·600 | 통과 | 테스트 + Playwright 실제 서버에서 저장 후 .env 두 줄만 바뀌고 권한 600 |
| REMOTE_ENABLED=false, 브라우저만(서버 없음)이면 키 칸 숨김, 설정 탭·백테스트 | 통과 | Playwright: REMOTE_ENABLED=false 서버에서 정상, 블로그 경로(정적)에서 `#sec-keys` 숨김·백테스트 구역 있음 |
| 화면 390px·1280px(미설정·설정됨·오류) | 통과 | 가로 넘침 0, 콘솔 오류는 422 응답 기록(의도된 실패 응답)뿐. 스크린샷 `/tmp/review-keys/` |
| 버전 표기 | 통과 | APP_VERSION·`?v=` 전부·package.json 2.10.0, 서버 VERSION·package.json 1.4.0, FEATURES에 `keys` |

## 고친 것
1. **`.env`에 같은 키 이름 줄이 두 번 있으면 첫 줄만 바뀌던 문제** (`server/env.js` `replaceLines`).
   `parseEnv`는 마지막 줄 값을 쓰므로, 화면에서 키를 **지워도** 서버를 다시 켜면 아래쪽 줄의 옛 키가 되살아났음(바꾸기도 재시작 뒤 옛 키로 돌아감). 같은 이름 줄을 모두 바꾸게 고침. `setEnvValue`도 같은 함수를 쓰므로 함께 적용(동작은 더 안전해짐).
   테스트 추가: `tests/key-input.test.js` 첫 env 테스트에 중복 줄 경우.

## 남은 위험(설계상 한계 · 정보)
- 서버 관리자(SSH·AWS 콘솔)는 키를 볼 수 있음 — 계획서 1.3대로 막을 수 없음.
- 화면에 XSS가 생기면 **입력하는 순간**의 키는 가로챌 수 있음(CSP로 줄임).
- 로컬 PIN 잠금은 원격과 같은 카운터라, PC에서 PIN을 5번 틀리면 휴대폰 위험 동작도 30분 잠김(계획의 "기존 잠금 재사용"과 일치, 정보로만 남김).
- `[확인 없이 저장]`(force)은 원격에서도 PIN만 있으면 가능 — K2 권장안대로.
- 원격 화면(https·Tailscale)은 Playwright로 띄우지 않았고 서버 테스트로만 확인.
- 업비트 오류 이름·`/v1/api_keys` 응답 형식은 계획서대로 "공식 문서 확인 필요" 상태.
