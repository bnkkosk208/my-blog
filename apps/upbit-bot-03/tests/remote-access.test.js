// v2.8 휴대폰·외부 원격 접속(Tailscale serve) 테스트. 실제 Tailscale·업비트·카카오 요청 없음(가짜 헤더·가짜 응답)
// 실행: node --test tests/remote-access.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createApp, loadConfig, migrateRemotePin, htmlCsp, loadRemoteConfig } from '../server/server.js';
import { parseEnv } from '../server/env.js';
import { weakPin, hashPin, verifyPinHash, COOKIE_NAME } from '../server/devices.js';
import { raisesLimits, remoteGate } from '../server/engine-host.js';
import { defaultSettings2 } from '../lib/slots.js';
import { oneSlotSettings } from './helpers.js';
import { createEngineApi, RemoteManager } from '../ui/remote.js';
import { isServedRemotely, deviceLine, fmtLeft, remoteChipText } from '../ui/remote-access.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const RH = 'mypc.tail1234.ts.net';
const ORIGIN = `https://${RH}`;
const LOGIN = 'me@example.com';
const PIN = '482915';
const LOCAL_TOKEN = 'local-secret-token-xyz';
const SECRET_KEY = 'FAKE-SECRET-KEY-abc';
const DAY = 86400000;

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function fakeUpbit() {
  const json = (status, body) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => body });
  return async (url) => {
    const u = new URL(url);
    if (u.hostname !== 'api.upbit.com') throw new Error('업비트 외 호출 금지');
    if (u.pathname === '/v1/market/all') return json(200, [{ market: 'KRW-BTC', korean_name: '비트코인', english_name: 'Bitcoin' }]);
    if (u.pathname.startsWith('/v1/candles/days')) {
      const list = [];
      for (let i = 0; i < 30; i++) {
        const t = Date.now() - i * DAY;
        list.push({ candle_date_time_utc: new Date(t).toISOString().slice(0, 19), opening_price: 1e8, high_price: 1e8, low_price: 1e8, trade_price: 1e8, candle_acc_trade_volume: 1 });
      }
      return json(200, list);
    }
    if (u.pathname === '/v1/ticker') return json(200, [{ market: 'KRW-BTC', trade_price: 1e8, signed_change_rate: 0, acc_trade_price_24h: 1e9 }]);
    if (u.pathname === '/v1/orders/chance') return json(200, { bid_fee: '0.0005', ask_fee: '0.0005', market: { bid: { min_total: '5000' } } });
    if (u.pathname === '/v1/accounts') return json(200, [{ currency: 'KRW', balance: '1000000', locked: '0', avg_buy_price: '0' }]);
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

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'upbit-bot-remote-'));

async function boot({ env = {}, clock = { t: Date.now() } } = {}) {
  const port = await freePort();
  const dir = tmpDir();
  const config = loadConfig({
    PORT: String(port), LOCAL_TOKEN, DRY_RUN: 'true', UPBIT_ACCESS_KEY: 'FAKE-ACCESS', UPBIT_SECRET_KEY: SECRET_KEY,
    MAX_ORDER_KRW: '50000', DAILY_MAX_ORDERS: '10', ALLOWED_MARKETS: 'KRW-BTC',
    REMOTE_ENABLED: 'true', REMOTE_HOSTS: RH, REMOTE_PIN: PIN,
    ...env
  });
  const logs = [];
  const kakao = { sent: [], configured: true, send: async (p) => { kakao.sent.push(p); return { ok: true }; } };
  const fetchImpl = fakeUpbit();
  const server = createApp(config, {
    fetchImpl,
    publicFetch: fetchImpl,
    WebSocketImpl: FakeWS,
    engineTickMs: 0,
    kakaoImpl: kakao,
    log: (m) => logs.push(String(m)),
    ledgerFile: path.join(dir, 'data', 'positions.json'),
    kakaoTokenFile: path.join(dir, 'data', 'kakao-token.json'),
    now: () => clock.t,
    pollMs: 1,
    pollMax: 3
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const texts = [];
  // 로컬(PC 화면) 요청
  const local = async (method, p, body, { token = LOCAL_TOKEN, headers = {} } = {}) => {
    const r = await raw(port, method, p, { Host: `127.0.0.1:${port}`, ...(token ? { 'X-Local-Token': token } : {}), ...headers }, body);
    texts.push(r.text);
    return r;
  };
  // 원격(휴대폰 → tailscale serve) 요청: Host·신원 헤더를 직접 넣는다
  const remote = async (method, p, body, { cookie = '', login = LOGIN, origin = ORIGIN, xrw = true, host = RH, headers = {} } = {}) => {
    const write = method !== 'GET' && method !== 'HEAD';
    const h = {
      Host: host,
      ...(login ? { 'Tailscale-User-Login': login } : {}),
      ...(write && origin ? { Origin: origin } : {}),
      ...(write && xrw ? { 'X-Requested-With': 'upbit-bot-03' } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...headers
    };
    const r = await raw(port, method, p, h, body);
    texts.push(r.text);
    return r;
  };
  const pair = async (name = '내 아이폰', login = LOGIN) => {
    const s = await local('POST', '/api/remote/pair/start');
    assert.equal(s.status, 200, s.text);
    const f = await remote('POST', '/api/remote/pair/finish', { code: s.body.code, name }, { login });
    assert.equal(f.status, 200, f.text);
    const sc = [].concat(f.headers['set-cookie'] || [])[0];
    return { cookie: sc.split(';')[0], setCookie: sc, device: f.body.device, code: s.body.code };
  };
  const importEngine = async (mode = 'paper') => {
    const r = await local('POST', '/api/engine/import', { mode, settings2: defaultSettings2() }, { headers: {} });
    assert.equal(r.status, 200, r.text);
  };
  const close = async () => {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { port, dir, server, config, logs, kakao, local, remote, pair, importEngine, close, texts, clock };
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

// ---------- 회귀: REMOTE_ENABLED=false ----------
test('REMOTE_ENABLED=false: 원격 Host 403 bad_host, /health에 remote 없음, 로컬은 지금처럼', async () => {
  const t = await boot({ env: { REMOTE_ENABLED: 'false' } });
  try {
    const r = await t.remote('GET', '/health');
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'bad_host');
    const r2 = await t.remote('GET', '/api/engine/state', undefined, { headers: { 'X-Local-Token': LOCAL_TOKEN } });
    assert.equal(r2.body.code, 'bad_host');
    const h = await t.local('GET', '/health', undefined, { token: '' });
    assert.equal(h.status, 200);
    assert.equal(h.body.remote, undefined);
    assert.equal(h.headers['strict-transport-security'], undefined, '로컬 응답에는 HSTS 없음');
    const s = await t.local('GET', '/api/engine/state');
    assert.equal(s.status, 200);
    // 원격 관리 API는 상태만(꺼짐)
    const st = await t.local('GET', '/api/remote/status');
    assert.equal(st.body.enabled, false);
    const ps = await t.local('POST', '/api/remote/pair/start');
    assert.equal(ps.body.code, 'remote_disabled');
    // 정적 파일도 그대로(원격 CSP 없음)
    const page = await t.local('GET', '/', undefined, { token: '' });
    assert.equal(page.status, 200);
    assert.equal(page.headers['content-security-policy'], undefined);
  } finally {
    await t.close();
  }
});

test('loadRemoteConfig: 기본 꺼짐, HOSTS 비면 꺼짐+경고, .ts.net 아님 경고, 약한 PIN 거부', () => {
  assert.equal(loadRemoteConfig({}).enabled, false);
  const a = loadRemoteConfig({ REMOTE_ENABLED: 'true' });
  assert.equal(a.enabled, false);
  assert.ok(a.warnings.some((w) => /REMOTE_HOSTS/.test(w)));
  const b = loadRemoteConfig({ REMOTE_ENABLED: 'true', REMOTE_HOSTS: 'Example.com, bad host' });
  assert.equal(b.enabled, true);
  assert.ok(b.hosts.has('example.com'));
  assert.ok(b.warnings.some((w) => /ts\.net/.test(w)));
  assert.ok(b.warnings.some((w) => /주소 형식/.test(w)));
  assert.equal(loadRemoteConfig({ REMOTE_PIN: '123456' }).pinHash, '');
  assert.equal(loadRemoteConfig({ REMOTE_PIN: '12ab' }).pinHash, '');
  assert.ok(loadRemoteConfig({ REMOTE_PIN: PIN }).pinHash.startsWith('scrypt$'));
  assert.equal(loadRemoteConfig({ REMOTE_DEVICE_DAYS: '500' }).deviceDays, 30);
  assert.equal(loadRemoteConfig({}).requireIdentity, true);
  for (const p of ['111111', '123456', '987654', '890123', '0123456789']) assert.equal(weakPin(p), true, p);
  for (const p of ['482915', '135790']) assert.equal(weakPin(p), false, p);
  const h = hashPin(PIN);
  assert.equal(verifyPinHash(PIN, h), true);
  assert.equal(verifyPinHash('482916', h), false);
  assert.ok(!h.includes(PIN));
});

test('.env REMOTE_PIN 평문 → 시작 때 REMOTE_PIN_HASH만 남음', () => {
  const dir = tmpDir();
  try {
    const f = path.join(dir, '.env');
    fs.writeFileSync(f, `PORT=8787\nREMOTE_PIN=${PIN}\nREMOTE_ENABLED=true\n`);
    const env = parseEnv(fs.readFileSync(f, 'utf8'));
    assert.equal(migrateRemotePin(f, env).changed, true);
    const text = fs.readFileSync(f, 'utf8');
    assert.ok(!text.includes(PIN), '평문 PIN이 남지 않음');
    assert.ok(!/^REMOTE_PIN=/m.test(text));
    assert.match(text, /^REMOTE_PIN_HASH=scrypt\$/m);
    assert.match(text, /^REMOTE_ENABLED=true$/m);
    const after = parseEnv(text);
    assert.equal(verifyPinHash(PIN, after.REMOTE_PIN_HASH), true);
    assert.equal(loadConfig(after).remote.pinHash, after.REMOTE_PIN_HASH);
    // 두 번째 실행: 바꿀 것 없음
    assert.equal(migrateRemotePin(f, after).changed, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 요청 분류(Host·X-Forwarded-Host) ----------
test('원격 Host: 대소문자·:443 허용, X-Forwarded-Host도 허용 목록만, 다른 Host·애매한 프록시 요청 거부', async () => {
  const t = await boot();
  try {
    for (const host of [RH, RH.toUpperCase(), `${RH}:443`]) {
      const r = await t.remote('GET', '/health', undefined, { host });
      assert.equal(r.status, 200, host);
      assert.deepEqual(r.body.remote, { channel: 'remote', paired: false });
    }
    // tailscale serve가 Host를 127.0.0.1로 바꾸고 X-Forwarded-Host를 붙이는 경우
    const xf = await t.remote('GET', '/health', undefined, { host: `127.0.0.1:${t.port}`, headers: { 'X-Forwarded-Host': RH } });
    assert.equal(xf.status, 200);
    assert.equal(xf.body.remote.channel, 'remote');
    const xfBad = await t.remote('GET', '/health', undefined, { host: `127.0.0.1:${t.port}`, headers: { 'X-Forwarded-Host': 'evil.tail9999.ts.net' } });
    assert.equal(xfBad.body.code, 'bad_host');
    const xfMulti = await t.remote('GET', '/health', undefined, { headers: { 'X-Forwarded-Host': `${RH}, evil.example` } });
    assert.equal(xfMulti.body.code, 'bad_host');
    const other = await t.remote('GET', '/health', undefined, { host: 'other.tail1234.ts.net' });
    assert.equal(other.body.code, 'bad_host');
    const otherPort = await t.remote('GET', '/health', undefined, { host: `${RH}:8443` });
    assert.equal(otherPort.body.code, 'bad_host');
    // 로컬 Host인데 Tailscale 신원 헤더가 붙은 요청(프록시가 Host를 바꿨는데 X-Forwarded-Host가 없음)은 로컬로 보지 않는다
    const amb = await t.remote('GET', '/api/engine/state', undefined, { host: `127.0.0.1:${t.port}`, headers: { 'X-Local-Token': LOCAL_TOKEN } });
    assert.equal(amb.body.code, 'bad_host');
    // 로컬 화면 /health에는 원격 켜짐만
    const lh = await t.local('GET', '/health', undefined, { token: '' });
    assert.deepEqual(lh.body.remote, { channel: 'local', enabled: true });
  } finally {
    await t.close();
  }
});

test('Tailscale 신원 헤더 없음(Funnel 가정) 403, 허용 로그인 불일치 403, http 프록시 403', async () => {
  const t = await boot({ env: { REMOTE_ALLOWED_LOGINS: 'Me@Example.com' } });
  try {
    const none = await t.remote('GET', '/health', undefined, { login: '' });
    assert.equal(none.status, 403);
    assert.equal(none.body.code, 'remote_identity');
    const idx = await t.remote('GET', '/', undefined, { login: '' });
    assert.equal(idx.status, 403, '정적 파일도 신원 필요');
    const other = await t.remote('GET', '/health', undefined, { login: 'someone@else.com' });
    assert.equal(other.body.code, 'remote_identity');
    const ok = await t.remote('GET', '/health');
    assert.equal(ok.status, 200);
    const proto = await t.remote('GET', '/health', undefined, { headers: { 'X-Forwarded-Proto': 'http' } });
    assert.equal(proto.body.code, 'remote_proto');
    const protoOk = await t.remote('GET', '/health', undefined, { headers: { 'X-Forwarded-Proto': 'https' } });
    assert.equal(protoOk.status, 200);
  } finally {
    await t.close();
  }
});

// ---------- 페어링·쿠키 ----------
test('페어링: 로컬에서 시작 → 원격 완료 → __Host- 쿠키(Secure·HttpOnly·SameSite=Strict), 서버엔 해시만', async () => {
  const t = await boot();
  try {
    await t.importEngine();
    const p = await t.pair('내 아이폰');
    assert.match(p.code, /^\d{8}$/);
    assert.ok(p.setCookie.startsWith(`${COOKIE_NAME}=`));
    for (const attr of ['Secure', 'HttpOnly', 'SameSite=Strict', 'Path=/', `Max-Age=${30 * 86400}`]) assert.ok(p.setCookie.includes(attr), attr);
    assert.ok(!/Domain=/i.test(p.setCookie));
    const token = p.cookie.split('=')[1];
    assert.ok(token.length >= 43);
    const saved = fs.readFileSync(path.join(t.dir, 'data', 'devices.json'), 'utf8');
    assert.ok(!saved.includes(token), '평문 토큰 저장 안 함');
    assert.ok(saved.includes(crypto.createHash('sha256').update(token).digest('hex')));
    assert.equal(p.device.name, '내 아이폰');
    assert.equal(p.device.login, LOGIN);
    // 등록 기기로 조회
    const st = await t.remote('GET', '/api/engine/state', undefined, { cookie: p.cookie });
    assert.equal(st.status, 200, st.text);
    assert.equal(st.body.owner, 'server');
    const h = await t.remote('GET', '/health', undefined, { cookie: p.cookie });
    assert.equal(h.body.remote.paired, true);
    const me = await t.remote('GET', '/api/remote/me', undefined, { cookie: p.cookie });
    assert.equal(me.body.device.name, '내 아이폰');
    assert.equal(me.body.pinConfigured, true);
    // 쿠키 없으면 401 device_auth
    const no = await t.remote('GET', '/api/engine/state');
    assert.equal(no.status, 401);
    assert.equal(no.body.code, 'device_auth');
    // 로컬 목록에 보임, 카톡 알림(알림 켰을 때만 — 기본 꺼짐)
    const list = await t.local('GET', '/api/remote/devices');
    assert.equal(list.body.devices.length, 1);
    assert.equal(list.body.devices[0].hash, undefined, '해시는 응답에 없음');
    assert.equal(t.kakao.sent.length, 0);
    assert.ok(t.logs.some((l) => l.includes('[원격:내 아이폰]')));
    // 감사 로그
    const audit = fs.readFileSync(path.join(t.dir, 'data', 'remote-audit.log'), 'utf8');
    assert.match(audit, /pair_finish/);
  } finally {
    await t.close();
  }
});

test('원격에서는 X-Local-Token(마스터 토큰)을 받지 않음 — 401, 로컬 잠금 카운터와도 분리', async () => {
  const t = await boot();
  try {
    await t.importEngine();
    for (let i = 0; i < 6; i++) {
      const r = await t.remote('GET', '/api/engine/state', undefined, { headers: { 'X-Local-Token': LOCAL_TOKEN } });
      assert.equal(r.status, 401);
      assert.equal(r.body.code, 'device_auth');
    }
    const r2 = await t.remote('GET', '/api/session', undefined, { headers: { 'X-Local-Token': LOCAL_TOKEN } });
    assert.equal(r2.status, 401);
    // 로컬은 잠기지 않음
    const l = await t.local('GET', '/api/engine/state');
    assert.equal(l.status, 200);
  } finally {
    await t.close();
  }
});

test('페어링 코드: 5분 만료, 1회용(재사용 불가), 5번 틀리면 폐기', async () => {
  const t = await boot();
  try {
    // 만료
    let s = await t.local('POST', '/api/remote/pair/start');
    t.clock.t += 5 * 60 * 1000 + 1;
    let f = await t.remote('POST', '/api/remote/pair/finish', { code: s.body.code, name: 'a' });
    assert.equal(f.body.code, 'pair_expired');
    // 1회용
    s = await t.local('POST', '/api/remote/pair/start');
    f = await t.remote('POST', '/api/remote/pair/finish', { code: s.body.code, name: 'a' });
    assert.equal(f.status, 200);
    f = await t.remote('POST', '/api/remote/pair/finish', { code: s.body.code, name: 'b' });
    assert.equal(f.body.code, 'pair_expired');
    // 5번 틀리면 폐기 → 맞는 코드도 실패
    s = await t.local('POST', '/api/remote/pair/start');
    const wrong = s.body.code === '00000000' ? '00000001' : '00000000';
    for (let i = 0; i < 5; i++) {
      f = await t.remote('POST', '/api/remote/pair/finish', { code: wrong, name: 'x' });
      assert.equal(f.status, 401);
      assert.equal(f.body.code, 'pair_wrong');
    }
    f = await t.remote('POST', '/api/remote/pair/finish', { code: s.body.code, name: 'x' });
    assert.equal(f.body.code, 'pair_expired');
    // 새 코드는 이전 코드를 대신한다(동시에 하나만)
    const s1 = await t.local('POST', '/api/remote/pair/start');
    const s2 = await t.local('POST', '/api/remote/pair/start');
    if (s1.body.code !== s2.body.code) {
      f = await t.remote('POST', '/api/remote/pair/finish', { code: s1.body.code, name: 'y' });
      assert.equal(f.status, 401);
    }
  } finally {
    await t.close();
  }
});

test('무차별 대입: 원격 실패 10회/10분 → 15분 잠금(원격만), 로컬은 계속 사용 가능, 잠금 풀림', async () => {
  const t = await boot();
  try {
    const p = await t.pair();
    for (let i = 0; i < 9; i++) await t.remote('GET', '/api/engine/state', undefined, { cookie: `${COOKIE_NAME}=bogus${i}` });
    const r = await t.remote('GET', '/api/engine/state', undefined, { cookie: `${COOKIE_NAME}=bogus-last` });
    assert.equal(r.status, 429);
    assert.equal(r.body.code, 'remote_locked');
    const s = await t.local('POST', '/api/remote/pair/start');
    const f = await t.remote('POST', '/api/remote/pair/finish', { code: s.body.code, name: 'z' });
    assert.equal(f.body.code, 'remote_locked', '잠금 중에는 맞는 코드도 거부');
    // 등록된 기기는 계속 쓸 수 있다(모두 정지가 늘 되도록)
    const own = await t.remote('GET', '/api/engine/state', undefined, { cookie: p.cookie });
    assert.equal(own.status, 200);
    // 로컬 채널은 잠기지 않음
    const l = await t.local('GET', '/api/engine/state');
    assert.equal(l.status, 200);
    t.clock.t += 15 * 60 * 1000 + 1;
    const s2 = await t.local('POST', '/api/remote/pair/start');
    const f2 = await t.remote('POST', '/api/remote/pair/finish', { code: s2.body.code, name: 'z' });
    assert.equal(f2.status, 200);
    assert.ok(t.logs.some((x) => x.includes('15분간 잠갔습니다')));
  } finally {
    await t.close();
  }
});

test('기기 만료: 30일 최대, 7일 미사용, 해제·로그아웃한 쿠키 401, 다른 Tailscale 로그인 401', async () => {
  const t = await boot();
  try {
    await t.importEngine();
    // 7일 미사용
    let p = await t.pair('a');
    t.clock.t += 7 * DAY + 1000;
    let r = await t.remote('GET', '/api/engine/state', undefined, { cookie: p.cookie });
    assert.equal(r.status, 401);
    assert.match(r.body.message, /만료/);
    // 30일 최대(6일마다 접속해도)
    p = await t.pair('b');
    for (let i = 0; i < 5; i++) {
      t.clock.t += 6 * DAY;
      r = await t.remote('GET', '/api/engine/state', undefined, { cookie: p.cookie });
      assert.equal(r.status, 200, `day ${(i + 1) * 6}`);
    }
    t.clock.t += 1 * DAY;
    r = await t.remote('GET', '/api/engine/state', undefined, { cookie: p.cookie });
    assert.equal(r.status, 401, '31일째');
    // PC에서 해제
    p = await t.pair('c');
    const del = await t.local('DELETE', `/api/remote/devices/${p.device.id}`);
    assert.equal(del.status, 200);
    r = await t.remote('GET', '/api/engine/state', undefined, { cookie: p.cookie });
    assert.equal(r.status, 401);
    // 모두 해제
    p = await t.pair('d');
    const all = await t.local('POST', '/api/remote/devices/revoke-all');
    assert.equal(all.body.removed, 1);
    r = await t.remote('GET', '/api/engine/state', undefined, { cookie: p.cookie });
    assert.equal(r.status, 401);
    // 휴대폰에서 로그아웃 → 쿠키 지움
    p = await t.pair('e');
    const out = await t.remote('POST', '/api/remote/logout', undefined, { cookie: p.cookie });
    assert.equal(out.status, 200);
    assert.match([].concat(out.headers['set-cookie'])[0], /Max-Age=0/);
    r = await t.remote('GET', '/api/engine/state', undefined, { cookie: p.cookie });
    assert.equal(r.status, 401);
    // 등록 로그인과 다른 로그인이 같은 쿠키를 쓰면 거부
    p = await t.pair('f', LOGIN);
    r = await t.remote('GET', '/api/engine/state', undefined, { cookie: p.cookie, login: 'thief@example.com' });
    assert.equal(r.status, 401);
    // 휴대폰은 다른 기기를 해제할 수 없다
    const q = await t.pair('g');
    r = await t.remote('DELETE', `/api/remote/devices/${p.device.id}`, undefined, { cookie: q.cookie });
    assert.equal(r.status, 403);
    const own = await t.remote('GET', '/api/remote/devices', undefined, { cookie: q.cookie });
    assert.ok(own.body.devices.some((d) => d.current && d.id === q.device.id));
  } finally {
    await t.close();
  }
});

// ---------- CSRF·차단 목록 ----------
test('CSRF: 원격 POST에 Origin 없음/다른 Origin/전용 헤더 없음/로컬 Origin → 403, text/plain → 415', async () => {
  const t = await boot();
  try {
    await t.importEngine();
    const p = await t.pair();
    const cases = [
      [{ origin: '' }, 'bad_origin'],
      [{ origin: 'https://evil.example' }, 'bad_origin'],
      [{ origin: `http://127.0.0.1:${t.port}` }, 'bad_origin'],
      [{ origin: `http://${RH}` }, 'bad_origin'],
      [{ xrw: false }, 'csrf']
    ];
    for (const [opt, code] of cases) {
      const r = await t.remote('POST', '/api/engine/halt', undefined, { cookie: p.cookie, ...opt });
      assert.equal(r.status, 403, JSON.stringify(opt));
      assert.equal(r.body.code, code, JSON.stringify(opt));
    }
    const plain = await t.remote('POST', '/api/engine/stop', 'all=1', { cookie: p.cookie, headers: { 'Content-Type': 'text/plain' } });
    assert.equal(plain.status, 415);
    // GET도 다른 출처 Origin이면 거부, 원격은 CORS 없음
    const g = await t.remote('GET', '/api/engine/state', undefined, { cookie: p.cookie, headers: { Origin: 'https://evil.example' } });
    assert.equal(g.status, 403);
    const opt = await t.remote('OPTIONS', '/api/engine/state', undefined, { headers: { Origin: ORIGIN } });
    assert.equal(opt.status, 403);
    assert.equal(opt.headers['access-control-allow-origin'], undefined);
    // 페어링 완료도 CSRF 검사 대상
    const s = await t.local('POST', '/api/remote/pair/start');
    const f = await t.remote('POST', '/api/remote/pair/finish', { code: s.body.code }, { xrw: false });
    assert.equal(f.body.code, 'csrf');
  } finally {
    await t.close();
  }
});

test('원격 차단: 실행 위치 옮기기·직접 주문·주문 취소·주문 가능·미체결·알림 전송·등록 시작·모두 해제', async () => {
  const t = await boot();
  try {
    await t.importEngine();
    const p = await t.pair();
    const blocked = [
      ['POST', '/api/engine/import', { mode: 'paper', settings2: defaultSettings2() }],
      ['POST', '/api/engine/release'],
      ['POST', '/api/orders', { market: 'KRW-BTC', side: 'bid', ord_type: 'price', price: '10000', identifier: 'x1' }],
      ['DELETE', '/api/order?uuid=00000000-0000-0000-0000-000000000001'],
      ['GET', '/api/order?uuid=00000000-0000-0000-0000-000000000001'],
      ['GET', '/api/chance?market=KRW-BTC'],
      ['GET', '/api/orders/open?market=KRW-BTC'],
      ['POST', '/api/notify/send', { id: 'abc', text: 'hi' }],
      ['POST', '/api/remote/pair/start'],
      ['POST', '/api/remote/devices/revoke-all'],
      ['GET', '/api/remote/status']
    ];
    for (const [m, u, b] of blocked) {
      const r = await t.remote(m, u, b, { cookie: p.cookie });
      assert.equal(r.status, 403, `${m} ${u}: ${r.text}`);
      assert.equal(r.body.code, 'remote_forbidden', `${m} ${u}`);
    }
    // v0.6 카카오 콜백은 원격에서도 열리지만 1회용 state가 없으면 거절
    const cb = await t.remote('GET', '/kakao/callback?code=a&state=b', undefined, { cookie: p.cookie });
    assert.equal(cb.status, 400);
    assert.equal(t.server.engine.owner, 'server', '옮기기 차단 후에도 서버 실행 유지');
    // 허용(조회): 장부·잔고·알림 상태·알림 테스트
    assert.equal((await t.remote('GET', '/api/positions', undefined, { cookie: p.cookie })).status, 200);
    assert.equal((await t.remote('GET', '/api/accounts', undefined, { cookie: p.cookie })).status, 200);
    assert.equal((await t.remote('GET', '/api/notify/status', undefined, { cookie: p.cookie })).status, 200);
  } finally {
    await t.close();
  }
});

// ---------- 원격 정책(모의·실거래) ----------
test('원격(모의): 모두 정지·정지·시작은 PIN 없이, 모의 초기화·전량 매도는 확인 문구', async () => {
  const t = await boot();
  try {
    await t.importEngine('paper');
    const p = await t.pair();
    const c = { cookie: p.cookie };
    assert.equal((await t.remote('POST', '/api/engine/start', { ids: ['s1'] }, c)).status, 200);
    assert.equal((await t.remote('POST', '/api/engine/stop', { all: true }, c)).status, 200);
    const halt = await t.remote('POST', '/api/engine/halt', undefined, c);
    assert.equal(halt.status, 200, halt.text);
    const reset = await t.remote('POST', '/api/engine/paper/reset', {}, c);
    assert.equal(reset.status, 403);
    assert.equal(reset.body.code, 'pin_required');
    assert.deepEqual(reset.body.need, { pin: false, phrase: '모의 계좌 초기화' });
    assert.equal((await t.remote('POST', '/api/engine/paper/reset', { confirmPhrase: '모의 계좌 초기화' }, c)).status, 200);
    const liq = await t.remote('POST', '/api/engine/liquidate', {}, c);
    assert.deepEqual(liq.body.need, { pin: false, phrase: '전량 매도' });
    assert.equal((await t.remote('POST', '/api/engine/liquidate', { confirmPhrase: '전량 매도' }, c)).status, 200);
    // 설정 변경(모의)은 PIN 없이
    const s2 = defaultSettings2();
    s2.account.dailyMaxOrders = 50;
    assert.equal((await t.remote('PUT', '/api/engine/settings', { settings2: s2 }, c)).status, 200);
  } finally {
    await t.close();
  }
});

test('원격(실거래) v2.15: 시작·매수·매도는 PIN(문구 없음), 전량 매도는 PIN+문구, 모두 정지·한도 줄이기는 PIN 없이', async () => {
  const t = await boot();
  try {
    await t.importEngine('live');
    const p = await t.pair();
    const c = { cookie: p.cookie };
    let r = await t.remote('POST', '/api/engine/start', { ids: ['s1'], confirmPhrase: '실거래 시작' }, c);
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'pin_required');
    assert.deepEqual(r.body.need, { pin: true, phrase: null }, '"실거래 시작" 문구는 묻지 않는다');
    r = await t.remote('POST', '/api/engine/start', { ids: ['s1'], confirmPhrase: '실거래 시작', pin: '000001' }, c);
    assert.equal(r.status, 401);
    assert.equal(t.server.engine.armed, false, '틀린 PIN이면 무장하지 않음');
    r = await t.remote('POST', '/api/engine/start', { ids: ['s1'], confirmPhrase: '실거래 시작', pin: PIN }, c);
    assert.equal(r.status, 200, r.text);
    assert.equal(t.server.engine.armed, true);
    r = await t.remote('POST', '/api/engine/start', { ids: ['s1'] }, c);
    assert.equal(r.body.code, 'pin_required', '원격 실거래 시작은 매번 PIN');
    assert.equal((await t.remote('POST', '/api/engine/halt', undefined, c)).status, 200);
    assert.equal((await t.remote('POST', '/api/engine/stop', { all: true }, c)).status, 200);
    // 수동 매수·매도: PIN
    r = await t.remote('POST', '/api/engine/buy', { id: 's1', krw: 10000 }, c);
    assert.equal(r.body.code, 'pin_required');
    r = await t.remote('POST', '/api/engine/buy', { id: 's1', krw: 10000, pin: PIN }, c);
    assert.notEqual(r.body.code, 'pin_required');
    r = await t.remote('POST', '/api/engine/sell', { id: 's1' }, c);
    assert.equal(r.body.code, 'pin_required');
    r = await t.remote('POST', '/api/engine/sell', { id: 's1', pin: PIN }, c);
    assert.notEqual(r.body.code, 'pin_required');
    // 전량 매도: PIN + 문구
    r = await t.remote('POST', '/api/engine/liquidate', {}, c);
    assert.deepEqual(r.body.need, { pin: true, phrase: '전량 매도' });
    r = await t.remote('POST', '/api/engine/liquidate', { confirmPhrase: '전량 매도', pin: PIN }, c);
    assert.equal(r.status, 200, r.text);
    // 설정: 늘리면 PIN, 줄이면 그냥
    const cur = (await t.remote('GET', '/api/engine/state', undefined, c)).body.settings2;
    const up = structuredClone(cur);
    up.account.dailyMaxOrders = cur.account.dailyMaxOrders + 5;
    r = await t.remote('PUT', '/api/engine/settings', { settings2: up }, c);
    assert.equal(r.body.code, 'pin_required');
    r = await t.remote('PUT', '/api/engine/settings', { settings2: up, pin: PIN }, c);
    assert.equal(r.status, 200, r.text);
    // 쓸 돈 방식: 직접 정하기 ↔ 총자산으로 자동은 PIN. 이 값을 모르는 예전 화면의 저장은 값을 바꾸지 않고 PIN도 묻지 않는다
    assert.equal(up.slots[0].budgetMode, 'total', '실거래 목록의 기본');
    const fixed = structuredClone(up);
    fixed.slots[0].budgetMode = 'fixed';
    assert.equal((await t.remote('PUT', '/api/engine/settings', { settings2: fixed }, c)).body.code, 'pin_required');
    assert.equal((await t.remote('PUT', '/api/engine/settings', { settings2: fixed, pin: PIN }, c)).status, 200);
    assert.equal((await t.remote('PUT', '/api/engine/settings', { settings2: up }, c)).body.code, 'pin_required');
    const old = structuredClone(fixed);
    delete old.slots[0].budgetMode;
    r = await t.remote('PUT', '/api/engine/settings', { settings2: old }, c);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.settings2.slots[0].budgetMode, 'fixed');
    assert.equal((await t.local('PUT', '/api/engine/settings', { settings2: up })).status, 200);
    const down = structuredClone(up);
    down.account.dailyMaxOrders = 3;
    assert.equal((await t.remote('PUT', '/api/engine/settings', { settings2: down }, c)).status, 200);
    // 로컬(PC 127.0.0.1)은 PIN 없이
    assert.equal((await t.local('PUT', '/api/engine/settings', { settings2: up })).status, 200);
    const audit = fs.readFileSync(path.join(t.dir, 'data', 'remote-audit.log'), 'utf8');
    assert.match(audit, /POST \/api\/engine\/start/);
    assert.ok(!audit.includes(PIN));
    assert.ok(!audit.includes(p.cookie.split('=')[1]));
  } finally {
    await t.close();
  }
});

test('v2.15 원격 모드 전환(모의→실거래)은 PIN만, 5번 틀리면 30분 잠금(+카톡), 전환 알림', async () => {
  const t = await boot();
  try {
    const s2 = defaultSettings2();
    s2.notify = { on: true, paper: true, alerts: false };
    assert.equal((await t.local('POST', '/api/engine/import', { mode: 'paper', settings2: s2 })).status, 200);
    const p = await t.pair('폰');
    const c = { cookie: p.cookie };
    await new Promise((r) => setTimeout(r, 5));
    assert.ok(t.kakao.sent.some((x) => /새 기기/.test(x.text)), '새 기기 등록 카톡');
    let r = await t.remote('POST', '/api/engine/mode', { mode: 'live', confirmPhrase: '실거래 시작' }, c);
    assert.equal(r.body.code, 'pin_required');
    assert.deepEqual(r.body.need, { pin: true, phrase: null });
    for (let i = 0; i < 4; i++) {
      r = await t.remote('POST', '/api/engine/mode', { mode: 'live', confirmPhrase: '실거래 시작', pin: '000002' }, c);
      assert.equal(r.status, 401);
    }
    r = await t.remote('POST', '/api/engine/mode', { mode: 'live', confirmPhrase: '실거래 시작', pin: '000002' }, c);
    assert.equal(r.status, 429);
    assert.equal(r.body.code, 'pin_locked');
    r = await t.remote('POST', '/api/engine/mode', { mode: 'live', confirmPhrase: '실거래 시작', pin: PIN }, c);
    assert.equal(r.body.code, 'pin_locked', '잠금 중에는 맞는 PIN도 거부');
    await new Promise((x) => setTimeout(x, 5));
    assert.ok(t.kakao.sent.some((x) => /PIN을 5번/.test(x.text)));
    assert.equal((await t.remote('POST', '/api/engine/halt', undefined, c)).status, 200);
    t.clock.t += 30 * 60 * 1000 + 1;
    r = await t.remote('POST', '/api/engine/mode', { mode: 'live', confirmPhrase: '실거래 시작', pin: PIN }, c);
    assert.equal(r.status, 200, r.text);
    assert.equal(t.server.engine.armed, true);
    await new Promise((x) => setTimeout(x, 5));
    assert.ok(t.kakao.sent.some((x) => /원격\(폰\)에서 실거래 모드로 전환/.test(x.text)));
  } finally {
    await t.close();
  }
});

test('PIN 미설정: 원격 실거래 시작·전환·매수·매도·전량 매도는 403 remote_pin_required, 조회·모의 전환·정지는 허용', async () => {
  const t = await boot({ env: { REMOTE_PIN: '' } });
  try {
    await t.importEngine('live');
    const p = await t.pair();
    const c = { cookie: p.cookie };
    for (const [u, b] of [
      ['/api/engine/start', { ids: ['s1'], confirmPhrase: '실거래 시작', pin: PIN }],
      ['/api/engine/buy', { id: 's1', krw: 10000, pin: PIN }],
      ['/api/engine/sell', { id: 's1', pin: PIN }],
      ['/api/engine/liquidate', { confirmPhrase: '전량 매도', pin: PIN }]
    ]) {
      const r = await t.remote('POST', u, b, c);
      assert.equal(r.status, 403, u);
      assert.equal(r.body.code, 'remote_pin_required', u);
    }
    assert.equal((await t.remote('POST', '/api/engine/halt', undefined, c)).status, 200);
    assert.equal((await t.remote('POST', '/api/engine/mode', { mode: 'paper' }, c)).status, 200);
    const back = await t.remote('POST', '/api/engine/mode', { mode: 'live', confirmPhrase: '실거래 시작', pin: PIN }, c);
    assert.equal(back.body.code, 'remote_pin_required');
    assert.equal((await t.remote('GET', '/api/engine/state', undefined, c)).status, 200);
  } finally {
    await t.close();
  }
});

test('서버 실행이 아닐 때(owner=none) 원격은 조회만', async () => {
  const t = await boot();
  try {
    const p = await t.pair();
    const st = await t.remote('GET', '/api/engine/state', undefined, { cookie: p.cookie });
    assert.equal(st.body.owner, 'none');
    const r = await t.remote('POST', '/api/engine/start', {}, { cookie: p.cookie });
    assert.equal(r.body.code, 'engine_not_running');
  } finally {
    await t.close();
  }
});

// ---------- 보안 헤더·CSP·정적 ----------
test('원격 응답 보안 헤더(HSTS·DENY·CSP frame-ancestors none), index.html 인라인 스크립트 해시가 CSP와 일치, server/·숨김 파일 404', async () => {
  const t = await boot();
  try {
    const page = await t.remote('GET', '/');
    assert.equal(page.status, 200);
    for (const r of [page, await t.remote('GET', '/health'), await t.remote('GET', '/api/engine/state')]) {
      assert.equal(r.headers['strict-transport-security'], 'max-age=31536000');
      assert.equal(r.headers['x-frame-options'], 'DENY');
      assert.equal(r.headers['referrer-policy'], 'no-referrer');
      assert.match(r.headers['content-security-policy'], /frame-ancestors 'none'/);
    }
    assert.equal(page.headers['cache-control'], 'no-store');
    const csp = page.headers['content-security-policy'];
    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    const inline = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter((m) => !/\bsrc\s*=/.test(m[1]));
    assert.equal(inline.length, 3, '테마·importmap·file:// 안내');
    for (const m of inline) {
      const h = crypto.createHash('sha256').update(m[2], 'utf8').digest('base64');
      assert.ok(csp.includes(`'sha256-${h}'`), '인라인 스크립트 해시 누락');
    }
    assert.ok(!csp.includes("'unsafe-inline' 'self'") && !/script-src[^;]*'unsafe-inline'/.test(csp), 'script-src에 unsafe-inline 없음');
    assert.match(csp, /connect-src 'self' https:\/\/api\.upbit\.com wss:\/\/api\.upbit\.com/);
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /base-uri 'none'/);
    // quickstart의 인쇄 버튼(onclick)은 unsafe-hashes로만
    const qs = await t.remote('GET', '/quickstart.html');
    assert.match(qs.headers['content-security-policy'], /'unsafe-hashes'/);
    assert.equal(htmlCsp('<p>x</p>').includes('unsafe-hashes'), false);
    for (const u of ['/server/.env', '/server/server.js', '/server/data/devices.json', '/.env', '/server/']) {
      const r = await t.remote('GET', u);
      assert.ok(r.status === 404 || r.status === 403, `${u} ${r.status}`);
    }
    const css = await t.remote('GET', '/style.css');
    assert.equal(css.status, 200);
    // v2.14 홈 화면 추가: 매니페스트·아이콘이 원격 주소에서도 열린다
    const mf = await t.remote('GET', '/manifest.webmanifest');
    assert.equal(mf.status, 200);
    assert.match(mf.headers['content-type'], /application\/manifest\+json/);
    const icon = await t.remote('GET', '/icons/icon-192.png');
    assert.equal(icon.status, 200);
  } finally {
    await t.close();
  }
});

test('비밀값 비노출: 응답·서버 로그·감사 로그에 API 키·LOCAL_TOKEN·기기 토큰·PIN 없음', async () => {
  const t = await boot();
  try {
    await t.importEngine('live');
    const p = await t.pair();
    const token = p.cookie.split('=')[1];
    const c = { cookie: p.cookie };
    await t.remote('GET', '/health', undefined, c);
    await t.remote('GET', '/api/remote/me', undefined, c);
    await t.remote('GET', '/api/remote/devices', undefined, c);
    await t.remote('GET', '/api/engine/state', undefined, c);
    await t.remote('GET', '/api/engine/export', undefined, c);
    await t.remote('POST', '/api/engine/start', { ids: ['s1'], confirmPhrase: '실거래 시작', pin: '999990' }, c);
    await t.remote('POST', '/api/engine/start', { ids: ['s1'], confirmPhrase: '실거래 시작', pin: PIN }, c);
    await t.local('GET', '/api/remote/status');
    await t.local('GET', '/api/remote/devices');
    const audit = fs.readFileSync(path.join(t.dir, 'data', 'remote-audit.log'), 'utf8');
    const devicesJson = fs.readFileSync(path.join(t.dir, 'data', 'devices.json'), 'utf8');
    const all = [...t.texts, ...t.logs, audit, devicesJson].join('\n');
    for (const secret of [SECRET_KEY, LOCAL_TOKEN, token, PIN, '999990', t.config.remote.pinHash]) {
      assert.ok(!all.includes(secret), `비밀값 노출: ${secret.slice(0, 6)}…`);
    }
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(t.dir, 'data', 'devices.json')).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.join(t.dir, 'data', 'remote-audit.log')).mode & 0o777, 0o600);
    }
  } finally {
    await t.close();
  }
});

// ---------- 순수 함수 ----------
test('raisesLimits: 하루 횟수·손실 한도·1회 최대·종목 한도·전체 손실 한도 증가만 true', () => {
  const a = oneSlotSettings();
  const b = () => structuredClone(a);
  assert.equal(raisesLimits(a, b()), false);
  let n = b(); n.account.dailyMaxOrders += 1; assert.equal(raisesLimits(a, n), true);
  n = b(); n.account.dailyMaxOrders -= 1; assert.equal(raisesLimits(a, n), false);
  const on = b(); on.account.dailyLossLimit = { on: true, pct: 5 };
  n = structuredClone(on); n.account.dailyLossLimit.on = false; assert.equal(raisesLimits(on, n), true);
  n = structuredClone(on); n.account.dailyLossLimit.pct = 10; assert.equal(raisesLimits(on, n), true);
  n = structuredClone(on); n.account.dailyLossLimit.pct = 3; assert.equal(raisesLimits(on, n), false);
  n = b(); n.account.maxLossPct = 21; assert.equal(raisesLimits(a, n), true, '전체 손실 한도 늘림');
  n = b(); n.account.maxLossPct = 5; assert.equal(raisesLimits(a, n), false);
  const p = (x) => x.slots[0].params.infinite;
  n = b(); p(n).budgetKrw += 10000; assert.equal(raisesLimits(a, n), true);
  n = b(); p(n).budgetKrw -= 10000; assert.equal(raisesLimits(a, n), false);
  n = b(); p(n).splits = 10; assert.equal(raisesLimits(a, n), true, '첫 매수가 커짐');
  assert.equal(raisesLimits(n, a), false, '1/10 → 1/40은 첫 매수가 작아짐');
  n = b(); p(n).takePct = 10; assert.equal(raisesLimits(a, n), false, '익절은 쓰는 돈과 상관없다');
  n = b(); n.slots[0].safety.maxOrderLive = 0; assert.equal(raisesLimits(a, n), true, '0 = 제한 없음');
  n = b(); n.slots[0].safety.maxOrderLive = 10000; assert.equal(raisesLimits(a, n), false);
  n = b(); n.slots.push({ ...structuredClone(a.slots[0]), id: 's2', market: 'KRW-ETH' }); assert.equal(raisesLimits(a, n), false, '새 종목은 시작 때 PIN');
  assert.equal(remoteGate(undefined, {}, { pin: true }), null, '로컬은 통과');
});

test('isServedRemotely·표시 도우미', () => {
  const loc = (protocol, hostname) => ({ protocol, hostname, port: '' });
  assert.equal(isServedRemotely(loc('https:', RH), { remote: { channel: 'remote' } }), true);
  assert.equal(isServedRemotely(loc('http:', RH), { remote: { channel: 'remote' } }), false);
  assert.equal(isServedRemotely(loc('https:', 'me.github.io'), { ok: true }), false);
  assert.equal(isServedRemotely(loc('https:', RH), { remote: { channel: 'local' } }), false);
  assert.equal(fmtLeft(125000), '2분 05초');
  assert.equal(fmtLeft(-1), '만료');
  const now = Date.UTC(2026, 11, 20);
  assert.match(deviceLine({ name: '폰', login: LOGIN, lastSeen: now - 3600000, expiresAt: now + 6 * DAY }, now), /폰 · me@example\.com · 1시간 전 접속 · 6일 뒤 만료/);
  assert.deepEqual(remoteChipText({ name: '폰' }, { reachable: true, dryRun: false }, 'live', 'server'), { text: '● 원격(폰) · 서버 실행 중(실주문)', cls: 'live' });
  assert.equal(remoteChipText({ name: '폰' }, { reachable: true, dryRun: true }, 'live', 'server').text, '● 원격(폰) · 서버 실행 중(DRY-RUN)');
  assert.equal(remoteChipText({ name: '폰' }, { reachable: true }, 'paper', 'server').text, '● 원격(폰) · 서버 실행 중(모의)');
  assert.equal(remoteChipText(null, { reachable: true }, 'paper', 'server').text, '○ 원격 · 기기 등록 필요');
  assert.equal(remoteChipText({ name: '폰' }, { reachable: false }, 'paper', 'server').cls, 'off');
});

test('앱: createEngineApi(device)는 X-Local-Token 대신 쿠키+X-Requested-With, 401 device_auth 알림', async () => {
  const calls = [];
  let lost = 0;
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: false, status: 401, json: async () => ({ ok: false, code: 'device_auth', message: 'x' }) };
  };
  const call = createEngineApi({ base: '', getToken: () => 'should-not-send', auth: 'device', fetchImpl, onDeviceAuth: () => { lost += 1; } });
  const r = await call('POST', '/api/engine/halt', { requestId: 'a' });
  assert.equal(r.code, 'device_auth');
  assert.equal(lost, 1);
  const h = calls[0].opts.headers;
  assert.equal(h['X-Local-Token'], undefined);
  assert.equal(h['X-Requested-With'], 'upbit-bot-03');
  assert.equal(calls[0].opts.credentials, 'same-origin');
  // 기본(로컬)은 그대로 토큰
  const call2 = createEngineApi({ base: '', getToken: () => 'tok', fetchImpl });
  await call2('GET', '/api/engine/state');
  assert.equal(calls[1].opts.headers['X-Local-Token'], 'tok');
  assert.equal(calls[1].opts.headers['X-Requested-With'], undefined);
});

test('앱: RemoteManager는 pin_required면 PIN·문구를 물어 다시 보내고, 취소하면 보내지 않음, 한 번 쓴 PIN은 버림', async () => {
  const sent = [];
  const call = async (method, p, body) => {
    sent.push(body);
    if (p === '/api/engine/liquidate' && !(body.pin === PIN && body.confirmPhrase === '전량 매도')) return { ok: false, status: 403, code: 'pin_required', need: { pin: true, phrase: '전량 매도' }, message: 'PIN' };
    return { ok: true, results: [] };
  };
  const m = new RemoteManager({ call, getSettings: () => defaultSettings2(), setTimer: () => 0, clearTimer: () => {} });
  const asks = [];
  m.askAuth = async (info) => { asks.push(info); return { pin: PIN, phrase: info.need.phrase }; };
  m.confirmPhrase = '실거래 시작';
  const res = await m.liquidateAll();
  assert.deepEqual(res, []);
  assert.equal(asks.length, 1);
  assert.equal(sent.at(-1).confirmPhrase, '전량 매도', '서버가 요구한 문구가 우선');
  assert.notEqual(sent[0].requestId, sent[1].requestId, '다시 보낼 때 새 requestId');
  // 취소
  m.askAuth = async () => null;
  await assert.rejects(() => m.liquidateAll());
  // oncePin: 다음 한 번만
  m.oncePin = PIN;
  await m.stop('s1');
  assert.equal(sent.at(-1).pin, PIN);
  await m.stop('s1');
  assert.equal(sent.at(-1).pin, undefined);
  assert.equal(m.oncePin, '');
});

test('v0.5.0 설정 저장: 서버가 PIN을 요구하면 물어서 다시 보내고, 틀리면 또 묻고, 취소하면 저장하지 않는다', async () => {
  const sent = [];
  const call = async (method, p, body) => {
    sent.push(body);
    if (body.settings2.n < 10 || body.pin === PIN) return { ok: true };
    return { ok: false, status: 403, code: body.pin ? 'pin_wrong' : 'pin_required', need: { pin: true, phrase: null }, message: 'PIN' };
  };
  const m = new RemoteManager({ call, getSettings: () => defaultSettings2(), setTimer: () => 0, clearTimer: () => {} });
  const errors = [];
  m.addEventListener('settings-error', (e) => errors.push(e.detail.code));
  const asks = [];
  const pins = ['000000', PIN];
  m.askAuth = async (info) => {
    asks.push([info.code, info.path]);
    assert.equal(m.hasPendingSettings, true, '묻는 동안 서버 값으로 덮지 않는다');
    return { pin: pins.shift(), phrase: '' };
  };
  m.queueSettings({ n: 20 });
  assert.equal((await m.flushSettings()).ok, true);
  assert.deepEqual(asks, [['pin_required', '/api/engine/settings'], ['pin_wrong', '/api/engine/settings']]);
  assert.deepEqual(sent.map((b) => b.pin), [undefined, '000000', PIN]);
  assert.equal(m.hasPendingSettings, false);
  // PIN이 필요 없는 저장은 묻지 않고, PIN을 기억하지 않는다
  m.queueSettings({ n: 1 });
  await m.flushSettings();
  assert.equal(asks.length, 2);
  assert.equal(sent.at(-1).pin, undefined);
  // 취소
  m.askAuth = async () => null;
  m.queueSettings({ n: 30 });
  assert.equal((await m.flushSettings()).code, 'cancelled');
  assert.deepEqual(errors, ['cancelled']);
  assert.equal(m.hasPendingSettings, false);
  // 입력 중이면 끝날 때까지 기다렸다가 마지막 값으로 한 번만 묻는다
  let n = 0;
  m.askAuth = async () => { n += 1; return { pin: PIN, phrase: '' }; };
  m.whenSettled = async () => { if (!n && sent.at(-1).settings2.n === 40) m.queueSettings({ n: 400 }); };
  m.queueSettings({ n: 40 });
  assert.equal((await m.flushSettings()).ok, true);
  assert.equal(n, 1);
  assert.deepEqual([sent.at(-1).settings2.n, sent.at(-1).pin], [400, PIN]);
});

// ---------- 화면 구조(모바일) ----------
test('화면: 등록 대화상자·PIN 대화상자·원격 접속 구역(숫자 키패드, 붙여넣기 가능, 모두 정지 하단 바)', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(html, /<dialog id="pair-dialog"/);
  assert.match(html, /id="pair-code"[^>]*inputmode="numeric"/);
  assert.match(html, /id="pair-code"[^>]*autocomplete="one-time-code"/);
  assert.match(html, /<dialog id="auth-dialog"/);
  assert.match(html, /id="auth-pin"[^>]*type="password"[^>]*inputmode="numeric"/);
  assert.match(html, /id="sec-remote"/);
  assert.match(html, /id="remote-pair-btn"/);
  assert.match(html, /id="remote-revoke-all-btn"/);
  assert.match(html, /id="remote-logout-btn"/);
  assert.match(html, /id="bar-halt-btn"/);
  const css = fs.readFileSync(path.join(root, 'style.css'), 'utf8');
  assert.match(css, /body\.is-remote \.pc-only/);
  assert.match(css, /\.pair-code/);
});

// ---------- Review(보안 검증) 추가 ----------
test('Review: 해제된 쿠키로 /health를 반복 호출해도 원격 잠금이 걸리지 않음(등록 화면 DoS 방지), 쿠키는 지움', async () => {
  const t = await boot();
  try {
    const p = await t.pair();
    assert.equal((await t.local('POST', '/api/remote/devices/revoke-all')).status, 200);
    let last;
    for (let i = 0; i < 15; i++) last = await t.remote('GET', '/health', undefined, { cookie: p.cookie });
    assert.equal(last.status, 200);
    assert.equal(last.body.remote.paired, false);
    assert.match(String([].concat(last.headers['set-cookie'] || [])[0] || ''), /Max-Age=0/);
    // 다시 등록할 수 있어야 한다(잠기지 않음)
    const again = await t.pair('새 폰');
    assert.ok(again.cookie);
  } finally {
    await t.close();
  }
});

test('Review: Host 우회 시도 — 후행 점·다른 포트·하위 도메인·X-Forwarded-Host 위조(Host가 외부)·쉼표 목록 거부', async () => {
  const t = await boot();
  try {
    for (const host of [`${RH}.`, `${RH}:8443`, `evil.${RH}`, `${RH}.evil.com`, 'evil.com']) {
      const r = await t.remote('GET', '/api/engine/status', undefined, { host });
      assert.equal(r.status, 403, host);
      assert.equal(r.body.code, 'bad_host', host);
    }
    let r = await t.remote('GET', '/api/engine/status', undefined, { host: 'evil.com', headers: { 'X-Forwarded-Host': RH } });
    assert.equal(r.body.code, 'bad_host');
    r = await t.remote('GET', '/api/engine/status', undefined, { host: `127.0.0.1:${t.port}`, headers: { 'X-Forwarded-Host': `${RH}, evil.com` } });
    assert.equal(r.body.code, 'bad_host');
    // 로컬 Host에 신원 헤더만 붙인 요청(프록시가 Host를 바꾼 경우 등)은 로컬로 취급하지 않는다
    r = await t.local('GET', '/api/engine/status', undefined, { headers: { 'Tailscale-User-Login': LOGIN } });
    assert.equal(r.body.code, 'bad_host');
  } finally {
    await t.close();
  }
});

test('Review: 허용 로그인 — 같은 헤더 두 번(쉼표로 합쳐짐)·대소문자 차이 처리', async () => {
  const t = await boot({ env: { REMOTE_ALLOWED_LOGINS: LOGIN } });
  try {
    let r = await t.remote('GET', '/health', undefined, { login: LOGIN.toUpperCase() });
    assert.equal(r.status, 200);
    r = await t.remote('GET', '/health', undefined, { login: `${LOGIN}, other@example.com` });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'remote_identity');
  } finally {
    await t.close();
  }
});

test('Review: detectRemote는 블로그(하위 경로)·http에서는 /health를 묻지 않고, https 루트에서만 묻는다', async () => {
  const { detectRemote } = await import('../ui/remote-access.js');
  const calls = [];
  const fetchImpl = async (u) => { calls.push(u); return { ok: true, json: async () => ({ ok: true, remote: { channel: 'remote', paired: true } }) }; };
  assert.equal(await detectRemote({ loc: { protocol: 'https:', pathname: '/apps/upbit-bot-03/' }, fetchImpl }), null);
  assert.equal(await detectRemote({ loc: { protocol: 'http:', pathname: '/' }, fetchImpl }), null);
  assert.equal(calls.length, 0);
  const r = await detectRemote({ loc: { protocol: 'https:', pathname: '/' }, fetchImpl });
  assert.equal(r.paired, true);
  assert.ok(await detectRemote({ loc: { protocol: 'https:', pathname: '/index.html' }, fetchImpl }));
  assert.equal(calls.length, 2);
});
