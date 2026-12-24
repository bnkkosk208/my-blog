// v2.10 화면에서 업비트 키 넣기(spec-key-input.md 10.1). 실제 업비트·카카오 요청 없음(가짜 응답)
// 실행: node --test tests/key-input.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createApp, loadConfig, FEATURES, VERSION } from '../server/server.js';
import { parseEnv, setUpbitKeys, clearUpbitKeys, setEnvValue, keysFromProcessEnv, loadEnv } from '../server/env.js';
import { decodeJwtUnsigned } from '../server/upbit-auth.js';
import { defaultSettings2 } from '../lib/slots.js';
import { keyStatusLine, keysVisible, keyErrorText } from '../ui/keys.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const RH = 'mypc.tail1234.ts.net';
const ORIGIN = `https://${RH}`;
const LOGIN = 'me@example.com';
const PIN = '482915';
const LOCAL_TOKEN = 'local-secret-token-xyz';
const OLD_A = 'q7Zp2Xv9Lk4Wm8Rt6Yb3Nc1Hd5Fj0Gs2Uw4EiOo';
const OLD_S = 'Bm3Qx8Tz1Vr6Kp0Wn5Jc9Hy2Ld7Gf4Sa8Ue3IoPp';
const NEW_A = 'Xk7Hk2Lp9Qr4Ts6Uv8Wx0Yz1Ab3Cd5Ef7GhRr';
const NEW_S = 'Zj5Jk7Mn9Pq2Rs4Tu6Vw8Xy0Za1Bc3De5FgQq';
const MIN = 60 * 1000;

const ENV_TEXT = [
  '# 주석 줄 — 그대로 남아야 함',
  `UPBIT_ACCESS_KEY=${OLD_A}`,
  `UPBIT_SECRET_KEY=${OLD_S}`,
  '',
  'PORT=8787',
  'DRY_RUN=true',
  `LOCAL_TOKEN=${LOCAL_TOKEN}`,
  'REMOTE_PIN_HASH=scrypt$abc$def',
  'ALLOWED_MARKETS=KRW-BTC',
  'MAX_ORDER_KRW=70000',
  'MAX_MARKET_KRW=500000',
  ''
].join('\n');

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

const DAY = 86400000;
/** 가짜 업비트. up.apiKeys / up.accounts: 'ok' | 'net' | { status, name } */
function fakeUpbit(up, calls) {
  const json = (status, body) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => body });
  return async (url, opts = {}) => {
    const u = new URL(url);
    if (u.hostname !== 'api.upbit.com') throw new Error('업비트 외 호출 금지');
    const auth = opts.headers?.Authorization;
    const access = auth ? decodeJwtUnsigned(auth.slice(7)).payload.access_key : null;
    calls.push({ path: u.pathname, access });
    const answer = (mode, okBody) => {
      if (mode === 'net') throw new Error('연결 실패');
      if (mode && typeof mode === 'object') return json(mode.status, { error: { name: mode.name, message: `원문 오류 ${access}` } });
      return json(200, okBody);
    };
    if (u.pathname === '/v1/api_keys') return answer(up.apiKeys, [{ access_key: access, expire_at: up.expireAt || '2027-06-30T00:00:00+09:00' }, { access_key: 'other', expire_at: '2020-01-01' }]);
    if (u.pathname === '/v1/accounts') return answer(up.accounts, [{ currency: 'KRW', balance: '1000000', locked: '0', avg_buy_price: '0' }]);
    if (u.pathname === '/v1/market/all') return json(200, [{ market: 'KRW-BTC', korean_name: '비트코인', english_name: 'Bitcoin' }]);
    if (u.pathname.startsWith('/v1/candles/minutes/15')) {
      return json(200, Array.from({ length: 60 }, (_, i) => ({ candle_date_time_utc: new Date((Math.floor(Date.now() / 900000) - i) * 900000).toISOString().slice(0, 19), opening_price: 1e8, high_price: 1e8, low_price: 1e8, trade_price: 1e8, candle_acc_trade_volume: 1 })));
    }
    if (u.pathname.startsWith('/v1/candles/days')) {
      const list = [];
      for (let i = 0; i < 30; i++) list.push({ candle_date_time_utc: new Date(Date.now() - i * DAY).toISOString().slice(0, 19), opening_price: 1e8, high_price: 1e8, low_price: 1e8, trade_price: 1e8, candle_acc_trade_volume: 1 });
      return json(200, list);
    }
    if (u.pathname === '/v1/ticker') return json(200, [{ market: 'KRW-BTC', trade_price: 1e8, signed_change_rate: 0, acc_trade_price_24h: 1e9 }]);
    if (u.pathname === '/v1/orders/chance') return json(200, { bid_fee: '0.0005', ask_fee: '0.0005', market: { bid: { min_total: '5000' } } });
    return json(404, { error: { name: 'not_found', message: '없음' } });
  };
}

class FakeWS {
  constructor() {
    this.readyState = 0;
    setTimeout(() => { if (this.readyState === 0) { this.readyState = 1; this.onopen?.(); } }, 0);
  }
  send() {}
  close() { this.readyState = 3; }
}

function raw(port, method, p, headers, body) {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined;
    const h = { ...headers };
    if (data !== undefined) {
      if (!Object.keys(h).some((k) => k.toLowerCase() === 'content-type')) h['Content-Type'] = 'application/json';
      h['Content-Length'] = Buffer.byteLength(data);
    }
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: h, setHost: false }, (r) => {
      let d = '';
      r.on('data', (c) => { d += c; });
      r.on('end', () => {
        let json = null;
        try { json = JSON.parse(d); } catch (e) { json = null; }
        resolve({ status: r.statusCode, headers: r.headers, body: json, text: d });
      });
    });
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

async function boot({ env = {}, processEnv = {}, up = {}, envText = ENV_TEXT, ledger = null, envFile = null } = {}) {
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upbit-bot-keys-'));
  const file = envFile || path.join(dir, '.env');
  if (!envFile) fs.writeFileSync(file, envText, { mode: 0o600 });
  if (ledger) {
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'data', 'positions.json'), JSON.stringify({ version: 1, live: ledger, dry: {}, pending: {} }));
  }
  const clock = { t: Date.now() };
  const config = loadConfig({
    ...parseEnv(envText),
    PORT: String(port), LOCAL_TOKEN, DRY_RUN: 'true', ALLOWED_MARKETS: 'KRW-BTC',
    REMOTE_ENABLED: 'true', REMOTE_HOSTS: RH, REMOTE_PIN: PIN, REMOTE_PIN_HASH: '',
    ...env
  }, { processEnv });
  const logs = [];
  const calls = [];
  const kakao = { sent: [], configured: true, send: async (p) => { kakao.sent.push(p); return { ok: true }; } };
  const fetchImpl = fakeUpbit(up, calls);
  const server = createApp(config, {
    fetchImpl,
    publicFetch: fetchImpl,
    WebSocketImpl: FakeWS,
    engineTickMs: 0,
    kakaoImpl: kakao,
    log: (m) => logs.push(String(m)),
    ledgerFile: path.join(dir, 'data', 'positions.json'),
    kakaoTokenFile: path.join(dir, 'data', 'kakao-token.json'),
    envFile: file,
    now: () => clock.t,
    pollMs: 1,
    pollMax: 3
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const texts = [];
  const local = async (method, p, body, { token = LOCAL_TOKEN, headers = {} } = {}) => {
    const r = await raw(port, method, p, { Host: `127.0.0.1:${port}`, ...(token ? { 'X-Local-Token': token } : {}), ...headers }, body);
    texts.push(r.text);
    return r;
  };
  const remote = async (method, p, body, { cookie = '', origin = ORIGIN, xrw = true, headers = {} } = {}) => {
    const write = method !== 'GET' && method !== 'HEAD';
    const h = {
      Host: RH,
      'Tailscale-User-Login': LOGIN,
      ...(write && origin ? { Origin: origin } : {}),
      ...(write && xrw ? { 'X-Requested-With': 'upbit-bot-03' } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...headers
    };
    const r = await raw(port, method, p, h, body);
    texts.push(r.text);
    return r;
  };
  const pair = async (name = '내폰') => {
    const s = await local('POST', '/api/remote/pair/start');
    const f = await remote('POST', '/api/remote/pair/finish', { code: s.body.code, name });
    assert.equal(f.status, 200, f.text);
    return { cookie: [].concat(f.headers['set-cookie'] || [])[0].split(';')[0] };
  };
  const notifyOn = async (mode = 'paper') => {
    const s2 = defaultSettings2();
    s2.notify = { on: true, paper: true, alerts: false };
    const r = await local('POST', '/api/engine/import', { mode, settings2: s2 });
    assert.equal(r.status, 200, r.text);
  };
  const readEnv = () => fs.readFileSync(file, 'utf8');
  const close = async () => {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { port, dir, file, server, config, logs, calls, kakao, local, remote, pair, notifyOn, readEnv, close, texts, clock, up };
}

const otherLines = (text) => text.split('\n').filter((l) => !/^UPBIT_(ACCESS|SECRET)_KEY=/.test(l));

/** 키 원문의 5글자 조각이 하나라도 있는지(끝 4자리는 상태 API에만 허용) */
function assertNoLeak(label, text, keys = [NEW_A, NEW_S, OLD_A, OLD_S]) {
  const s = String(text);
  for (const k of keys) {
    for (let i = 0; i + 5 <= k.length; i++) {
      const piece = k.slice(i, i + 5);
      assert.ok(!s.includes(piece), `${label}에 키 조각 "${piece}"가 있음`);
    }
  }
}

// ---------- env.js ----------
test('setUpbitKeys: 두 줄만 바뀌고 다른 줄은 바이트까지 같음, 권한 600, 임시 파일·백업 없음, 형식 오류는 throw', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upbit-env-'));
  try {
    const f = path.join(dir, '.env');
    fs.writeFileSync(f, ENV_TEXT, { mode: 0o644 });
    setUpbitKeys(f, NEW_A, NEW_S);
    const after = fs.readFileSync(f, 'utf8');
    assert.deepEqual(otherLines(after), otherLines(ENV_TEXT));
    assert.ok(after.includes(`UPBIT_ACCESS_KEY=${NEW_A}\n`));
    assert.ok(after.includes(`UPBIT_SECRET_KEY=${NEW_S}\n`));
    assert.equal(after.length, ENV_TEXT.length + (NEW_A.length - OLD_A.length) + (NEW_S.length - OLD_S.length));
    if (process.platform !== 'win32') assert.equal(fs.statSync(f).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(dir), ['.env'], '임시 파일·백업 없음');
    for (const bad of ['short', `${NEW_A}\nDRY_RUN=false`, 'a'.repeat(101), `${NEW_A}=x`, `${NEW_A} x`, '한글키값'.repeat(6)]) {
      assert.throws(() => setUpbitKeys(f, bad, NEW_S));
      assert.throws(() => setUpbitKeys(f, NEW_A, bad));
    }
    assert.equal(fs.readFileSync(f, 'utf8'), after, '실패하면 그대로');
    clearUpbitKeys(f);
    const cleared = parseEnv(fs.readFileSync(f, 'utf8'));
    assert.equal(cleared.UPBIT_ACCESS_KEY, '여기에_액세스키');
    assert.equal(cleared.UPBIT_SECRET_KEY, '여기에_시크릿키');
    assert.deepEqual(otherLines(fs.readFileSync(f, 'utf8')), otherLines(ENV_TEXT));
    // 키 줄이 없는 .env면 끝에 추가
    fs.writeFileSync(f, 'PORT=1\n');
    setUpbitKeys(f, NEW_A, NEW_S);
    assert.equal(fs.readFileSync(f, 'utf8'), `PORT=1\nUPBIT_ACCESS_KEY=${NEW_A}\nUPBIT_SECRET_KEY=${NEW_S}\n`);
    // setEnvValue도 원자적 쓰기 + 값의 $ 패턴을 그대로 쓴다(scrypt 해시)
    setEnvValue(f, 'REMOTE_PIN_HASH', 'scrypt$1$&$x');
    assert.equal(parseEnv(fs.readFileSync(f, 'utf8')).REMOTE_PIN_HASH, 'scrypt$1$&$x');
    assert.deepEqual(fs.readdirSync(dir), ['.env']);
    // Review: 같은 이름 줄이 두 번 있으면(parseEnv는 마지막 줄을 씀) 모두 바뀌어야 재시작 때 옛 키가 되살아나지 않는다
    fs.writeFileSync(f, `UPBIT_ACCESS_KEY=${OLD_A}\nUPBIT_SECRET_KEY=${OLD_S}\nDRY_RUN=true\nUPBIT_ACCESS_KEY=${OLD_A}\nUPBIT_SECRET_KEY=${OLD_S}\n`);
    setUpbitKeys(f, NEW_A, NEW_S);
    const dup = fs.readFileSync(f, 'utf8');
    assert.equal(parseEnv(dup).UPBIT_ACCESS_KEY, NEW_A);
    assert.equal(parseEnv(dup).UPBIT_SECRET_KEY, NEW_S);
    assert.ok(!dup.includes(OLD_A) && !dup.includes(OLD_S));
    assert.equal(parseEnv(dup).DRY_RUN, 'true');
    clearUpbitKeys(f);
    assert.equal(parseEnv(fs.readFileSync(f, 'utf8')).UPBIT_ACCESS_KEY, '여기에_액세스키');
    assert.ok(!fs.readFileSync(f, 'utf8').includes(NEW_A), '지운 뒤 다른 줄에 새 키가 남지 않음');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('keysFromProcessEnv·loadEnv: 실행 환경의 키를 알아낸다(자리표시·빈 값은 아님)', () => {
  assert.equal(keysFromProcessEnv({}), false);
  assert.equal(keysFromProcessEnv({ UPBIT_ACCESS_KEY: '' }), false);
  assert.equal(keysFromProcessEnv({ UPBIT_ACCESS_KEY: '여기에_액세스키' }), false);
  assert.equal(keysFromProcessEnv({ UPBIT_SECRET_KEY: 'x' }), true);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upbit-env-'));
  try {
    const f = path.join(dir, '.env');
    fs.writeFileSync(f, 'PORT=1\nUPBIT_ACCESS_KEY=file\n');
    assert.equal(loadEnv(f, { UPBIT_ACCESS_KEY: 'proc' }).UPBIT_ACCESS_KEY, 'proc');
    assert.equal(loadConfig(loadEnv(f, {}), { processEnv: {} }).keySource, 'none');
    assert.equal(loadConfig({ UPBIT_ACCESS_KEY: 'a', UPBIT_SECRET_KEY: 'b' }, { processEnv: {} }).keySource, 'file');
    assert.equal(loadConfig({ UPBIT_ACCESS_KEY: 'a', UPBIT_SECRET_KEY: 'b' }, { processEnv: { UPBIT_ACCESS_KEY: 'a' } }).keySource, 'env');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 로컬(PC 화면) ----------
test('기능: features에 keys, /health에는 끝 4자리 없음', async () => {
  assert.ok(FEATURES.includes('keys'));
  const t = await boot();
  try {
    const h = await t.local('GET', '/health', undefined, { token: '' });
    assert.ok(h.body.features.includes('keys'));
    assert.equal(h.body.keyConfigured, true);
    assert.ok(!h.text.includes(OLD_A.slice(-4)));
  } finally {
    await t.close();
  }
});

test('로컬: 토큰 없음 401, 블로그 출처 403, 주소에 값 400, 상태는 끝 4자리·Secret 설정됨만', async () => {
  const t = await boot({ env: { REMOTE_PIN: '', ALLOWED_PAGES_ORIGIN: 'https://blog.example.io' } });
  try {
    assert.equal((await t.local('GET', '/api/keys/status', undefined, { token: '' })).status, 401);
    assert.equal((await t.local('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S }, { token: 'bad' })).status, 401);
    const pages = await t.local('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S }, { headers: { Origin: 'https://blog.example.io' } });
    assert.equal(pages.status, 403);
    assert.equal(pages.body.code, 'bad_origin');
    const pagesGet = await t.local('GET', '/api/keys/status', undefined, { headers: { Origin: 'https://blog.example.io' } });
    assert.equal(pagesGet.status, 403);
    const q = await t.local('POST', `/api/keys?accessKey=${NEW_A}&secretKey=${NEW_S}`, {});
    assert.equal(q.status, 400);
    assert.equal(q.body.code, 'key_in_query');
    assert.ok(!t.logs.some((l) => l.includes(NEW_A)), '로그에는 경로만');
    const st = await t.local('GET', '/api/keys/status');
    assert.equal(st.status, 200);
    assert.equal(st.body.configured, true);
    assert.equal(st.body.accessTail, OLD_A.slice(-4));
    assert.equal(st.body.source, 'file');
    assert.equal(st.body.canEdit, true);
    assert.equal(st.body.pinRequired, false);
    assertNoLeak('상태 응답', st.text);
    assert.equal(t.readEnv(), ENV_TEXT, '.env 그대로');
  } finally {
    await t.close();
  }
});

test('로컬 저장 성공: 업비트 확인(api_keys→accounts) 후 두 줄만 바뀜, 600, 재시작 없이 새 키로 서명, health·엔진 갱신, 다른 이름 무시', async () => {
  const t = await boot({ env: { REMOTE_PIN: '' } });
  try {
    await t.notifyOn('live');
    const port = t.port;
    const r = await t.local('POST', '/api/keys', { accessKey: `  ${NEW_A} `, secretKey: NEW_S, DRY_RUN: 'false', ALLOWED_MARKETS: 'KRW-ETH', name: 'DRY_RUN', requestId: 'r1' }, { headers: { Origin: `http://127.0.0.1:${port}` } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.configured, true);
    assert.equal(r.body.check.ok, true);
    assert.equal(r.body.expireAt, '2027-06-30T00:00:00+09:00');
    assert.deepEqual(r.body.warnings, []);
    assert.equal(r.body.accessTail, undefined, '끝 4자리는 상태 API에만');
    assert.deepEqual(t.calls.filter((c) => c.access === NEW_A).map((c) => c.path).slice(0, 2), ['/v1/api_keys', '/v1/accounts'], '새 키로 api_keys → accounts 확인');
    const after = t.readEnv();
    assert.deepEqual(otherLines(after), otherLines(ENV_TEXT), '다른 줄 그대로(DRY_RUN 등 끼워 넣기 무시)');
    assert.equal(parseEnv(after).UPBIT_ACCESS_KEY, NEW_A);
    assert.equal(parseEnv(after).UPBIT_SECRET_KEY, NEW_S);
    assert.equal(parseEnv(after).DRY_RUN, 'true');
    if (process.platform !== 'win32') assert.equal(fs.statSync(t.file).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(t.dir).filter((f) => f.startsWith('.env')), ['.env'], '백업·임시 파일 없음');
    // 재시작 없이 새 키
    const before = t.calls.length;
    const acc = await t.local('GET', '/api/accounts');
    assert.equal(acc.status, 200);
    assert.equal(t.calls[before].access, NEW_A);
    assert.equal(t.config.dryRun, true);
    assert.deepEqual(t.config.allowedMarkets, ['KRW-BTC']);
    assert.equal(t.server.serverInfo.keyConfigured, true);
    const st = await t.local('GET', '/api/keys/status');
    assert.equal(st.body.accessTail, NEW_A.slice(-4));
    assert.equal(st.body.changedBy, 'PC');
    assert.equal(st.body.lastCheck.ok, true);
    // 카톡 알림: 키 값·끝자리 없음
    await new Promise((res) => setTimeout(res, 5));
    const msg = t.kakao.sent.find((x) => /업비트 키가 바뀌었어요/.test(x.text));
    assert.ok(msg, '키 변경 카톡');
    assertNoLeak('카톡', msg.text);
    assert.ok(!msg.text.includes(NEW_A.slice(-4)));
    // 감사 로그·서버 로그·엔진 기록·내보내기·응답 전부 키 없음
    const audit = fs.readFileSync(path.join(t.dir, 'data', 'remote-audit.log'), 'utf8');
    assert.match(audit, /keys_set/);
    assertNoLeak('감사 로그', audit);
    assertNoLeak('서버 로그', t.logs.join('\n'));
    const exp = await t.local('GET', '/api/engine/export');
    assertNoLeak('엔진 내보내기', exp.text);
    t.server.engine.storage.flush();
    assertNoLeak('engine.json', fs.readFileSync(path.join(t.dir, 'data', 'engine.json'), 'utf8'));
    for (const [i, s] of t.texts.entries()) if (!/accessTail/.test(s)) assertNoLeak(`응답 ${i}`, s);
  } finally {
    await t.close();
  }
});

test('로컬: PIN이 설정돼 있으면 PIN 필요(K1) — 없음 403·틀림 401·맞음 200', async () => {
  const t = await boot();
  try {
    let r = await t.local('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'pin_required');
    r = await t.local('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S, pin: '000001' });
    assert.equal(r.status, 401);
    assert.equal(r.body.code, 'pin_wrong');
    assert.equal(t.readEnv(), ENV_TEXT);
    r = await t.local('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S, pin: PIN });
    assert.equal(r.status, 200, r.text);
    assert.equal((await t.local('GET', '/api/keys/status')).body.pinRequired, true);
    for (const s of t.texts) if (!/accessTail/.test(s)) assertNoLeak('응답', s);
  } finally {
    await t.close();
  }
});

test('형식 검사: 빈 칸·19자·101자·줄바꿈·=·공백·한글·같은 값 → 400(어느 칸인지만), 1KB 초과 413, .env 그대로', async () => {
  const t = await boot({ env: { REMOTE_PIN: '' } });
  try {
    const cases = [
      [{ accessKey: '', secretKey: NEW_S }, 'access'],
      [{ secretKey: NEW_S }, 'access'],
      [{ accessKey: NEW_A, secretKey: '' }, 'secret'],
      [{ accessKey: 'A'.repeat(19), secretKey: NEW_S }, 'access'],
      [{ accessKey: NEW_A, secretKey: 'B'.repeat(101) }, 'secret'],
      [{ accessKey: `${NEW_A}\nDRY_RUN=false`, secretKey: NEW_S }, 'access'],
      [{ accessKey: NEW_A, secretKey: `${NEW_S}\r\nALLOWED_MARKETS=KRW-ETH` }, 'secret'],
      [{ accessKey: `${NEW_A}=`, secretKey: NEW_S }, 'access'],
      [{ accessKey: 'abc def ghi jkl mno pqr', secretKey: NEW_S }, 'access'],
      [{ accessKey: '가나다라마바사아자차카타파하가나다라마바', secretKey: NEW_S }, 'access'],
      [{ accessKey: NEW_A, secretKey: NEW_A }, 'secret'],
      [{ accessKey: 12345678901234567890123, secretKey: NEW_S }, 'access']
    ];
    for (const [i, [body, field]] of cases.entries()) {
      if (i && i % 5 === 0) t.clock.t += 11 * MIN; // 시도 제한(10분 5번) 피하기
      const r = await t.local('POST', '/api/keys', body);
      assert.equal(r.status, 400, `${i}: ${r.text}`);
      assert.equal(r.body.code, 'key_format');
      assert.equal(r.body.field, field, String(i));
      assertNoLeak(`형식 오류 ${i}`, r.text);
    }
    t.clock.t += 11 * MIN;
    const big = await t.local('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S, pad: 'x'.repeat(1100) });
    assert.equal(big.status, 413);
    assertNoLeak('413', big.text);
    const notJson = await t.local('POST', '/api/keys', 'accessKey=x', { headers: { 'Content-Type': 'text/plain' } });
    assert.equal(notJson.status, 415);
    assert.equal(t.readEnv(), ENV_TEXT);
    assert.equal(t.calls.filter((c) => c.path === '/v1/api_keys').length, 0, '형식 오류면 업비트에 묻지 않음');
  } finally {
    await t.close();
  }
});

test('시도 제한: 10분에 6번째는 429, 10분 지나면 다시', async () => {
  const t = await boot({ env: { REMOTE_PIN: '' } });
  try {
    for (let i = 0; i < 5; i++) assert.equal((await t.local('POST', '/api/keys', { accessKey: 'x', secretKey: 'y' })).status, 400);
    const r = await t.local('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S });
    assert.equal(r.status, 429);
    assert.equal(r.body.code, 'key_rate_limited');
    assert.equal((await t.local('DELETE', '/api/keys')).status, 429, '지우기도 같은 제한');
    t.clock.t += 10 * MIN + 1;
    assert.equal((await t.local('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S })).status, 200);
  } finally {
    await t.close();
  }
});

test('업비트 거부(잘못된 키·IP·만료·권한 없음) → 422, .env·메모리 키 그대로, 원문 오류 문장은 옮기지 않음', async () => {
  const t = await boot({ env: { REMOTE_PIN: '' } });
  try {
    const cases = [
      [{ apiKeys: { status: 401, name: 'invalid_access_key' } }, 'invalid_key'],
      [{ apiKeys: { status: 401, name: 'jwt_verification' } }, 'invalid_key'],
      [{ apiKeys: { status: 401, name: 'no_authorization_ip' } }, 'ip_not_allowed'],
      [{ apiKeys: { status: 401, name: 'expired_access_key' } }, 'expired'],
      [{ apiKeys: 'ok', accounts: { status: 401, name: 'out_of_scope' } }, 'no_permission'],
      [{ apiKeys: 'ok', expireAt: '2020-01-01T00:00:00+09:00' }, 'expired'],
      [{ apiKeys: { status: 400, name: 'weird_error' } }, 'unknown']
    ];
    for (const [i, [up, reason]] of cases.entries()) {
      for (const k of ['apiKeys', 'accounts', 'expireAt']) delete t.up[k];
      Object.assign(t.up, up);
      t.clock.t += 11 * MIN;
      const r = await t.local('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S, force: true });
      assert.equal(r.status, 422, `${i}: ${r.text}`);
      assert.equal(r.body.code, 'upbit_rejected');
      assert.equal(r.body.reason, reason);
      assert.ok(!/원문 오류/.test(r.text));
      assertNoLeak('422', r.text);
      if (up.apiKeys?.name === 'jwt_verification') assert.match(r.body.message, /서버 시간/);
    }
    assert.equal(t.readEnv(), ENV_TEXT);
    assert.equal(t.config.accessKey, OLD_A);
    assert.equal(t.config.secretKey, OLD_S);
  } finally {
    await t.close();
  }
});

test('업비트 연결 실패 → 502(저장 안 함), force:true면 저장(확인 안 됨 표시)', async () => {
  const t = await boot({ env: { REMOTE_PIN: '' }, up: { apiKeys: 'net' } });
  try {
    let r = await t.local('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S });
    assert.equal(r.status, 502);
    assert.equal(r.body.code, 'upbit_unreachable');
    assert.equal(t.readEnv(), ENV_TEXT);
    r = await t.local('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S, force: 'yes' });
    assert.equal(r.status, 502, 'force는 true만');
    r = await t.local('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S, force: true });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.check.ok, false);
    assert.equal(r.body.check.code, 'unchecked');
    assert.equal(parseEnv(t.readEnv()).UPBIT_ACCESS_KEY, NEW_A);
    // [다시 확인]: 지금 저장된 키로 확인만
    t.up.apiKeys = 'ok';
    t.clock.t += 11 * MIN;
    const c = await t.local('POST', '/api/keys/check');
    assert.equal(c.status, 200, c.text);
    assert.equal(c.body.check.ok, true);
    assert.equal(t.calls.at(-1).access, NEW_A);
    const st = await t.local('GET', '/api/keys/status');
    assert.equal(st.body.lastCheck.ok, true);
    assert.equal(st.body.expireAt, '2027-06-30T00:00:00+09:00');
    t.up.apiKeys = { status: 401, name: 'no_authorization_ip' };
    const c2 = await t.local('POST', '/api/keys/check');
    assert.equal(c2.status, 422);
    assert.equal((await t.local('GET', '/api/keys/status')).body.lastCheck.code, 'ip_not_allowed');
  } finally {
    await t.close();
  }
});

test('실행 환경(process.env)에 키가 있으면 409 key_from_env, 상태 source=env·canEdit=false', async () => {
  const t = await boot({ env: { REMOTE_PIN: '' }, processEnv: { UPBIT_ACCESS_KEY: OLD_A } });
  try {
    const r = await t.local('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'key_from_env');
    assert.equal((await t.local('DELETE', '/api/keys')).body.code, 'key_from_env');
    const st = await t.local('GET', '/api/keys/status');
    assert.equal(st.body.source, 'env');
    assert.equal(st.body.canEdit, false);
    assert.match(st.body.blockedReason, /환경변수/);
    assert.equal(t.readEnv(), ENV_TEXT);
  } finally {
    await t.close();
  }
});

test('.env에 쓰지 못하면 500 env_write_failed, 메모리 키 그대로', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upbit-bot-keys-ro-'));
  const t = await boot({ env: { REMOTE_PIN: '' }, envFile: path.join(dir, 'no-such-dir', '.env') });
  try {
    const r = await t.local('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S });
    assert.equal(r.status, 500);
    assert.equal(r.body.code, 'env_write_failed');
    assert.equal(t.config.accessKey, OLD_A);
    assert.equal(t.server.serverInfo.keyConfigured, true);
    assertNoLeak('500', r.text);
    assertNoLeak('로그', t.logs.join('\n'));
  } finally {
    await t.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('지우기: 여기에_…로 되돌림, keyConfigured=false, 실거래 조회 503, 모의는 정상, 카톡 알림', async () => {
  const t = await boot({ env: { REMOTE_PIN: '' } });
  try {
    await t.notifyOn('paper');
    const r = await t.local('DELETE', '/api/keys');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.configured, false);
    const env = parseEnv(t.readEnv());
    assert.equal(env.UPBIT_ACCESS_KEY, '여기에_액세스키');
    assert.equal(env.UPBIT_SECRET_KEY, '여기에_시크릿키');
    assert.deepEqual(otherLines(t.readEnv()), otherLines(ENV_TEXT));
    assert.equal(t.server.serverInfo.keyConfigured, false);
    assert.equal((await t.local('GET', '/health', undefined, { token: '' })).body.keyConfigured, false);
    assert.equal((await t.local('GET', '/api/accounts')).status, 503);
    const st = await t.local('GET', '/api/keys/status');
    assert.equal(st.body.configured, false);
    assert.equal(st.body.accessTail, '');
    assert.equal(st.body.source, 'none');
    assert.equal((await t.local('GET', '/api/engine/state')).status, 200, '모의는 계속');
    await new Promise((res) => setTimeout(res, 5));
    assert.ok(t.kakao.sent.some((x) => /업비트 키를 지웠어요/.test(x.text)));
    // 지운 뒤 다시 넣기
    assert.equal((await t.local('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S })).status, 200);
    assert.equal(t.server.serverInfo.keyConfigured, true);
  } finally {
    await t.close();
  }
});

test('실거래 실행 중이면 저장·지우기 409 live_running, 정지 뒤 장부 보유면 200 + 경고, 키 바꾸면 무장 해제', async () => {
  const t = await boot({ env: { REMOTE_PIN: '' }, ledger: { 'KRW-BTC': 12345 } });
  try {
    const imp = await t.local('POST', '/api/engine/import', { mode: 'live', settings2: defaultSettings2() });
    assert.equal(imp.status, 200, imp.text);
    const s = await t.local('POST', '/api/engine/start', { ids: ['s1'], confirmPhrase: '실거래 시작' });
    assert.equal(s.status, 200, s.text);
    assert.equal(t.server.engine.runningLive, true);
    let r = await t.local('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'live_running');
    assert.equal((await t.local('DELETE', '/api/keys')).body.code, 'live_running');
    assert.equal((await t.local('GET', '/api/keys/status')).body.canEdit, false);
    assert.equal(t.readEnv(), ENV_TEXT);
    await t.local('POST', '/api/engine/halt');
    await t.local('POST', '/api/engine/stop', { all: true });
    assert.equal(t.server.engine.runningLive, false);
    assert.equal(t.server.engine.armed, true);
    // v2.17: 보유 기록이 있는데 같은 계정인지 모르면 먼저 묻는다(account_unsure) → 확인하면 저장 + 경고
    r = await t.local('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'account_unsure');
    assert.equal(t.readEnv(), ENV_TEXT);
    r = await t.local('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S, sameAccountConfirmed: true });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.warnings.length, 1);
    assert.match(r.body.warnings[0], /같은 업비트 계정/);
    assert.equal(t.server.engine.armed, false, '키를 바꾸면 실거래 진입 확인을 다시');
  } finally {
    await t.close();
  }
});

// ---------- 원격(휴대폰) ----------
test('원격: PIN 미설정이면 403 remote_pin_required(상태는 canEdit=false로 안내)', async () => {
  const t = await boot({ env: { REMOTE_PIN: '' } });
  try {
    const p = await t.pair();
    const st = await t.remote('GET', '/api/keys/status', undefined, { cookie: p.cookie });
    assert.equal(st.status, 200);
    assert.equal(st.body.canEdit, false);
    assert.match(st.body.blockedReason, /원격 PIN/);
    const r = await t.remote('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S, pin: PIN }, { cookie: p.cookie });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'remote_pin_required');
    assert.equal((await t.remote('DELETE', '/api/keys', { pin: PIN }, { cookie: p.cookie })).body.code, 'remote_pin_required');
    assert.equal(t.readEnv(), ENV_TEXT);
  } finally {
    await t.close();
  }
});

test('원격: 기기 쿠키 없음 401, Origin·X-Requested-With 없음 403, JSON 아님 415, 로컬 토큰으로는 안 됨', async () => {
  const t = await boot();
  try {
    const p = await t.pair();
    assert.equal((await t.remote('GET', '/api/keys/status')).status, 401);
    assert.equal((await t.remote('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S, pin: PIN }, { headers: { 'X-Local-Token': LOCAL_TOKEN } })).status, 401);
    const noOrigin = await t.remote('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S, pin: PIN }, { cookie: p.cookie, origin: '' });
    assert.equal(noOrigin.status, 403);
    assert.equal(noOrigin.body.code, 'bad_origin');
    const evil = await t.remote('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S, pin: PIN }, { cookie: p.cookie, origin: 'https://evil.example' });
    assert.equal(evil.body.code, 'bad_origin');
    const noXrw = await t.remote('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S, pin: PIN }, { cookie: p.cookie, xrw: false });
    assert.equal(noXrw.body.code, 'csrf');
    const text = await t.remote('POST', '/api/keys', 'x', { cookie: p.cookie, headers: { 'Content-Type': 'text/plain' } });
    assert.equal(text.status, 415);
    assert.equal(t.readEnv(), ENV_TEXT);
  } finally {
    await t.close();
  }
});

test('원격: PIN 없음 403·틀림 401·5번 틀림 429 잠금+카톡 경고·맞음 200(감사 로그·알림에 키 없음)', async () => {
  const t = await boot();
  try {
    await t.notifyOn('paper');
    const p = await t.pair('내폰');
    const c = { cookie: p.cookie };
    let r = await t.remote('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S }, c);
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'pin_required');
    for (let i = 0; i < 4; i++) {
      if (i === 3) t.clock.t += 11 * MIN; // 시도 제한과 따로 센다
      r = await t.remote('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S, pin: '000001' }, c);
      assert.equal(r.status, 401, r.text);
      assert.equal(r.body.code, 'pin_wrong');
    }
    r = await t.remote('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S, pin: '000001' }, c);
    assert.equal(r.status, 429);
    assert.equal(r.body.code, 'pin_locked');
    await new Promise((res) => setTimeout(res, 5));
    assert.ok(t.kakao.sent.some((x) => /PIN을 5번/.test(x.text)));
    t.clock.t += 11 * MIN;
    r = await t.remote('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S, pin: PIN }, c);
    assert.equal(r.body.code, 'pin_locked', '잠금 30분 동안은 맞는 PIN도 거부');
    t.clock.t += 31 * MIN;
    r = await t.remote('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S, pin: PIN }, c);
    assert.equal(r.status, 200, r.text);
    assert.equal(parseEnv(t.readEnv()).UPBIT_SECRET_KEY, NEW_S);
    const st = await t.remote('GET', '/api/keys/status', undefined, c);
    assert.equal(st.body.changedBy, 'remote:내폰');
    assert.equal(st.body.pinRequired, true);
    await new Promise((res) => setTimeout(res, 5));
    const msg = t.kakao.sent.find((x) => /업비트 키가 바뀌었어요\(📱 내폰\)/.test(x.text));
    assert.ok(msg, '원격 키 변경 카톡');
    for (const x of t.kakao.sent) assertNoLeak('카톡', x.text);
    const audit = fs.readFileSync(path.join(t.dir, 'data', 'remote-audit.log'), 'utf8');
    assert.match(audit, /"act":"POST \/api\/keys"|keys_set/);
    assertNoLeak('감사 로그', audit);
    assert.ok(!audit.includes(PIN), '감사 로그에 PIN 없음');
    assertNoLeak('서버 로그', t.logs.join('\n'));
    for (const s of t.texts) if (!/accessTail/.test(s)) assertNoLeak('응답', s);
    // 원격 지우기도 PIN
    t.clock.t += 11 * MIN;
    assert.equal((await t.remote('DELETE', '/api/keys', undefined, c)).body.code, 'pin_required');
    assert.equal((await t.remote('DELETE', '/api/keys', { pin: PIN }, c)).status, 200);
  } finally {
    await t.close();
  }
});

test('원격: 키 말고 다른 .env 변경 경로는 여전히 403 remote_forbidden', async () => {
  const t = await boot();
  try {
    const p = await t.pair();
    for (const [m, u] of [['POST', '/api/env'], ['POST', '/api/keys/env'], ['PUT', '/api/keys'], ['POST', '/api/config'], ['POST', '/api/orders']]) {
      const r = await t.remote(m, u, { DRY_RUN: 'false', pin: PIN }, { cookie: p.cookie });
      assert.ok(r.status === 403 || r.status === 404, `${m} ${u}: ${r.status}`);
    }
    assert.equal(t.readEnv(), ENV_TEXT);
  } finally {
    await t.close();
  }
});

// ---------- 화면 ----------
test('ui/keys.js: 상태 줄·보이는 조건·오류 문구', () => {
  assert.equal(keysVisible({ served: true, features: ['engine', 'keys'] }), true);
  assert.equal(keysVisible({ served: true, features: ['engine'] }), false, '옛 서버면 숨김');
  assert.equal(keysVisible({ served: false, features: ['keys'] }), false, '브라우저만 쓸 때 숨김');
  assert.match(keyStatusLine({ configured: false, canEdit: true }).text, /키 없음/);
  const ok = keyStatusLine({ configured: true, accessTail: 'AB12', expireAt: '2027-06-30T00:00:00+09:00', lastCheck: { ok: true }, canEdit: true });
  assert.match(ok.text, /설정됨 · Access 끝 AB12 · 만료 2027-06-30/);
  assert.equal(ok.cls, 'ok');
  assert.match(keyStatusLine({ configured: true, accessTail: 'AB12', lastCheck: { ok: false, code: 'ip_not_allowed' }, canEdit: true }).text, /확인 실패\(허용 IP\)/);
  assert.match(keyStatusLine({ configured: true, accessTail: 'AB12', canEdit: false, blockedReason: '실거래 봇이 돌고 있어요' }).text, /🔒/);
  assert.match(keyErrorText({ code: 'key_rate_limited', message: 'x' }), /x/);
});

test('화면: 키 구역 마크업(입력칸 password·autocomplete off·form 아님), 안내 문구', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const sec = html.match(/<details class="set-sec" id="sec-keys"[\s\S]*?<\/details>/);
  assert.ok(sec, 'sec-keys 없음');
  assert.ok(!/<form/i.test(sec[0]), 'form으로 감싸지 않음');
  for (const id of ['key-access', 'key-secret']) {
    const m = sec[0].match(new RegExp(`<input[^>]*id="${id}"[^>]*>`));
    assert.ok(m, id);
    for (const a of ['type="password"', 'autocomplete="off"', 'autocapitalize="off"', 'spellcheck="false"']) assert.ok(m[0].includes(a), `${id} ${a}`);
  }
  assert.match(sec[0], /출금은 절대/);
  assert.match(sec[0], /다시 볼 수 없어요/);
  // 설정 탭 맨 위
  const settingsStart = html.indexOf('id="sec-keys"');
  assert.ok(settingsStart > 0 && settingsStart < html.indexOf('id="sec-remote"'));
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  assert.ok(!/server\/\.env에 키를 넣고 서버를 다시 시작/.test(main), '옛 안내 문구 바뀜');
  const keysSrc = fs.readFileSync(path.join(root, 'ui', 'keys.js'), 'utf8');
  assert.ok(!/localStorage|store\.set|sessionStorage/.test(keysSrc), '키 입력은 저장소에 안 들어감');
});
