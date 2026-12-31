// v2.17 업비트 계정 바꾸기(spec-account-switch.md 8장). 실제 업비트·카카오 요청 없음(가짜 응답), 임시 폴더만 씀
// 실행: node --test tests/account-switch.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createApp, loadConfig, FEATURES, VERSION } from '../server/server.js';
import { loadEnv, parseEnv } from '../server/env.js';
import { decodeJwtUnsigned } from '../server/upbit-auth.js';
import { dataFiles, finishAccountSwitch, hashAccessKey, readMarker, writeMarker, SWITCH_PHRASE } from '../server/account-switch.js';
import { defaultSettings2 } from '../lib/slots.js';
import { LiveBroker } from '../lib/brokers.js';
import { RemoteManager } from '../ui/remote.js';
import { createKeysPanel, keysButtonMode, holdingLines } from '../ui/keys.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const RH = 'mypc.tail1234.ts.net';
const PIN = '482915';
const TOKEN = 'local-secret-token-xyz';
const OLD_A = 'q7Zp2Xv9Lk4Wm8Rt6Yb3Nc1Hd5Fj0Gs2Uw4EiOo';
const OLD_S = 'Bm3Qx8Tz1Vr6Kp0Wn5Jc9Hy2Ld7Gf4Sa8Ue3IoPp';
const NEW_A = 'Xk7Hk2Lp9Qr4Ts6Uv8Wx0Yz1Ab3Cd5Ef7GhRr';
const NEW_S = 'Zj5Jk7Mn9Pq2Rs4Tu6Vw8Xy0Za1Bc3De5FgQq';
const OLD_MARK = '옛기록표시';
const MIN = 60 * 1000;
const STEPS = ['marker', 'clear-key', 'kakao', 'engine', 'ledger', 'devices', 'copies', 'verify', 'epoch', 'unmark', 'new-key'];

const ENV_TEXT = [
  '# 주석 줄 — 그대로 남아야 함',
  `UPBIT_ACCESS_KEY=${OLD_A}`,
  `UPBIT_SECRET_KEY=${OLD_S}`,
  '',
  'DRY_RUN=false',
  'MAX_ORDER_KRW=70000',
  'MAX_MARKET_KRW=500000',
  `LOCAL_TOKEN=${TOKEN}`,
  'ALLOWED_MARKETS=KRW-BTC,KRW-ETH',
  ''
].join('\n');

const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('시간 초과');
    await new Promise((r) => setTimeout(r, 5));
  }
};

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

class FakeWS {
  constructor() {
    this.readyState = 0;
    setTimeout(() => { if (this.readyState === 0) { this.readyState = 1; this.onopen?.(); } }, 0);
  }
  send() {}
  close() { this.readyState = 3; }
}

/** 가짜 업비트. up.verify: 'ok'|'net'|{status,name}, up.keys: 목록에 함께 보일 Access Key, up.hold(path): 응답 전에 기다릴 약속 */
function fakeUpbit(up, calls) {
  const json = (status, body) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => body });
  return async (url, opts = {}) => {
    const u = new URL(url);
    assert.equal(u.hostname, 'api.upbit.com', '업비트 외 호출 금지');
    const auth = opts.headers?.Authorization;
    const access = auth ? decodeJwtUnsigned(auth.slice(7)).payload.access_key : null;
    calls.push({ method: opts.method || 'GET', path: u.pathname, access });
    await up.hold?.(u.pathname, opts.method || 'GET');
    if (u.pathname === '/v1/api_keys') {
      if (up.verify === 'net') throw new Error('연결 실패');
      if (up.verify && up.verify !== 'ok') return json(up.verify.status, { error: { name: up.verify.name, message: 'x' } });
      return json(200, [access, ...(up.keys || [])].map((k) => ({ access_key: k, expire_at: '2099-06-30T00:00:00+09:00' })));
    }
    if (u.pathname === '/v1/accounts') return json(200, [{ currency: 'KRW', balance: '1000000', locked: '0', avg_buy_price: '0' }]);
    if (u.pathname === '/v1/market/all') return json(200, [{ market: 'KRW-BTC', korean_name: '비트코인', english_name: 'Bitcoin' }]);
    if (u.pathname === '/v1/ticker') return json(200, [{ market: 'KRW-BTC', trade_price: 1e8, signed_change_rate: 0, acc_trade_price_24h: 1e9 }]);
    if (u.pathname.startsWith('/v1/candles/minutes/15')) {
      return json(200, Array.from({ length: 60 }, (_, i) => ({ candle_date_time_utc: new Date((Math.floor(Date.now() / 900000) - i) * 900000).toISOString().slice(0, 19), opening_price: 1e8, high_price: 1e8, low_price: 1e8, trade_price: 1e8, candle_acc_trade_volume: 1 })));
    }
    if (u.pathname.startsWith('/v1/candles/days')) {
      return json(200, Array.from({ length: 30 }, (_, i) => ({ candle_date_time_utc: new Date(Date.now() - i * 86400000).toISOString().slice(0, 19), opening_price: 1e8, high_price: 1e8, low_price: 1e8, trade_price: 1e8, candle_acc_trade_volume: 1 })));
    }
    if (u.pathname === '/v1/orders' && opts.method === 'POST') return json(201, { uuid: '00000000-0000-0000-0000-000000000001', state: 'wait' });
    if (u.pathname === '/v1/order') return up.order ? json(200, up.order) : json(404, { error: { name: 'order_not_found' } });
    return json(404, { error: { name: 'not_found' } });
  };
}

function fakeKakao(kk) {
  const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
  return async (url, opts = {}) => {
    const form = new URLSearchParams(opts.body);
    if (String(url).includes('/oauth/token')) {
      kk.refresh += 1;
      await kk.hold;
      return json(200, { access_token: 'AT-LATE', expires_in: 21600 });
    }
    kk.sent.push(form.get('template_object') || '');
    await kk.sendHold;
    return json(200, { result_code: 0 });
  };
}

function raw(port, method, p, headers, body) {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? JSON.stringify(body) : undefined;
    const h = { ...headers, ...(data !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) };
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: h, setHost: false }, (r) => {
      let d = '';
      r.on('data', (c) => { d += c; });
      r.on('end', () => {
        let j = null;
        try { j = JSON.parse(d); } catch (e) { j = null; }
        resolve({ status: r.statusCode, headers: r.headers, body: j, text: d });
      });
    });
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

function tempDir({ envText = ENV_TEXT } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upbit-switch-'));
  fs.writeFileSync(path.join(dir, '.env'), envText, { mode: 0o600 });
  return dir;
}

/** server.js의 start()와 같은 순서: 멈춘 바꾸기 마무리 → .env 읽기 → 서버 → 엔진 복원 */
async function boot({ dir = tempDir(), up = {}, env = {}, pin = true, onSwitchStep } = {}) {
  const port = await freePort();
  const envFile = path.join(dir, '.env');
  const data = path.join(dir, 'data');
  const logs = [];
  const log = (m) => logs.push(String(m));
  const finished = finishAccountSwitch({ envFile, files: dataFiles(data), log });
  const config = loadConfig({
    ...loadEnv(envFile, {}),
    PORT: String(port), REMOTE_ENABLED: 'true', REMOTE_HOSTS: RH, REMOTE_PIN: pin ? PIN : '',
    KAKAO_REST_API_KEY: 'kakao-rest', KAKAO_CLIENT_SECRET: 'kakao-secret',
    ...env
  }, { processEnv: {} });
  const calls = [];
  const kk = { sent: [], refresh: 0, hold: null };
  const clock = { t: Date.now() };
  const fetchImpl = fakeUpbit(up, calls);
  const server = createApp(config, {
    fetchImpl, publicFetch: fetchImpl, kakaoFetch: fakeKakao(kk), WebSocketImpl: FakeWS, engineTickMs: 0, log,
    ledgerFile: path.join(data, 'positions.json'), kakaoTokenFile: path.join(data, 'kakao-token.json'),
    envFile, now: () => clock.t, pollMs: 1, pollMax: 2,
    ...(onSwitchStep ? { onSwitchStep } : {})
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const warned = server.checkAccountAtStart();
  await server.engine.boot();
  const texts = [];
  const keep = (r) => { texts.push(r.text); return r; };
  const local = async (method, p, body, headers = {}) => keep(await raw(port, method, p, { Host: `127.0.0.1:${port}`, 'X-Local-Token': TOKEN, ...headers }, body));
  const remote = async (method, p, body, cookie = '') => keep(await raw(port, method, p, {
    Host: RH, 'Tailscale-User-Login': 'me@example.com', ...(method !== 'GET' ? { Origin: `https://${RH}`, 'X-Requested-With': 'upbit-bot-05-live' } : {}), ...(cookie ? { Cookie: cookie } : {})
  }, body));
  const pair = async (name) => {
    const s = await local('POST', '/api/remote/pair/start');
    const f = await remote('POST', '/api/remote/pair/finish', { code: s.body.code, name });
    assert.equal(f.status, 200, f.text);
    return [].concat(f.headers['set-cookie'])[0].split(';')[0];
  };
  const preview = async () => (await local('GET', '/api/keys/switch')).body;
  /** 화면과 같은 요청: 미리보기에서 본 목록을 함께 보낸다 */
  const doSwitch = async (extra = {}, { via = local, args = [] } = {}) => {
    const pv = (await via('GET', '/api/keys/switch', undefined, ...args)).body;
    return via('POST', '/api/keys/switch', { accessKey: NEW_A, secretKey: NEW_S, confirmPhrase: SWITCH_PHRASE, holdingsSeen: pv.holdingsTag, ...(pin ? { pin: PIN } : {}), ...extra }, ...args);
  };
  const close = async ({ keep: k = false } = {}) => {
    server.engine.shutdown();
    await new Promise((r) => { server.close(r); server.closeAllConnections?.(); });
    if (!k) fs.rmSync(dir, { recursive: true, force: true });
  };
  return { dir, data, envFile, port, server, config, logs, calls, kk, clock, up, finished, warned, local, remote, pair, preview, doSwitch, close, texts, readEnv: () => fs.readFileSync(envFile, 'utf8') };
}

const writeJson = (f, o) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(o));
};

/** 옛 계정의 기록을 채운다: 장부·카카오 토큰·사본·.env 백업은 켜기 전에, 설정·보유·로그는 import로 */
function seedFiles(dir, { pending = {} } = {}) {
  const data = path.join(dir, 'data');
  writeJson(path.join(data, 'positions.json'), { version: 2, live: { s1: 120000 }, dry: { s2: 5 }, pending });
  writeJson(path.join(data, 'kakao-token.json'), { accessToken: 'AT-OLD', accessExpiresAt: Date.now() + 5 * 3600e3, refreshToken: 'RT-OLD', refreshExpiresAt: Date.now() + 40 * 86400e3, scope: 'talk_message', savedAt: Date.now() });
  for (const n of ['engine.json.bak-20261201', 'positions.json.bad-123', 'engine.json.tmp']) fs.writeFileSync(path.join(data, n), OLD_MARK);
  fs.writeFileSync(path.join(dir, '.env.bak-1'), ENV_TEXT);
}

const position = (market, qty) => ({ market, qty, avgPrice: 1e8, cost: qty * 1e8, buys: 1, at: 1, entryAt: 1 });

function importBody({ mode = 'paper', livePos = true } = {}) {
  const s2 = defaultSettings2();
  s2.notify = { on: true, paper: true, alerts: false };
  const acc = { dailyCount: { date: '', count: 0 }, dailyPnl: { date: '', pnl: 0, base: 0 }, buyHalt: null };
  const log = (m) => [{ at: 1, mode: m, kind: 'buy', market: 'KRW-BTC', msg: OLD_MARK }];
  return {
    mode, settings2: s2,
    bot2: {
      paper: { version: 2, slots: { s1: { realizedPnl: 100, position: null } }, account: acc, wasRunning: [] },
      live: { version: 2, slots: { s1: { realizedPnl: 0, position: livePos ? position('KRW-BTC', 0.0012) : null } }, account: acc, wasRunning: [] }
    },
    paper: { krw: 123, coins: {}, initialKrw: 200000, createdAt: 1 },
    logs: { paper: log('paper'), live: log('live') }
  };
}

async function seeded(opts = {}) {
  const dir = tempDir();
  seedFiles(dir, opts.files);
  const t = await boot({ dir, ...opts });
  if (opts.imported !== false) {
    const r = await t.local('POST', '/api/engine/import', importBody(opts.body));
    assert.equal(r.status, 200, r.text);
  }
  return t;
}

const list = (d) => (fs.existsSync(d) ? fs.readdirSync(d).sort() : []);
/** 폴더의 모든 파일 내용(감사 로그는 거부도 적으므로 비교에서 뺀다) */
function snapshot(dir) {
  const out = {};
  for (const [d, names] of [[dir, list(dir)], [path.join(dir, 'data'), list(path.join(dir, 'data'))]]) {
    for (const n of names) {
      const f = path.join(d, n);
      if (fs.statSync(f).isFile() && !n.startsWith('remote-audit')) out[path.relative(dir, f)] = fs.readFileSync(f, 'utf8');
    }
  }
  return out;
}

/** 디스크에 옛 기록이 남아 있는지 */
function oldRecordsOnDisk(dir) {
  const data = path.join(dir, 'data');
  const found = [];
  for (const n of list(data)) {
    const text = fs.readFileSync(path.join(data, n), 'utf8');
    if (text.includes(OLD_MARK) || text.includes('AT-OLD') || text.includes('0.0012')) found.push(n);
    if (n === 'positions.json') {
      const l = JSON.parse(text);
      if (Object.keys(l.live).length || Object.keys(l.dry).length || Object.keys(l.pending).length) found.push(n);
    }
  }
  return found;
}
const envKey = (dir) => parseEnv(fs.readFileSync(path.join(dir, '.env'), 'utf8')).UPBIT_ACCESS_KEY;
/** 이 기능의 핵심: 새 키가 있으면 옛 기록이 없다 */
const assertSafe = (dir, label) => { if (envKey(dir) === NEW_A) assert.deepEqual(oldRecordsOnDisk(dir), [], `${label}: 새 키 + 옛 기록`); };

const otherLines = (t) => t.split('\n').filter((l) => !/^UPBIT_(ACCESS|SECRET)_KEY=/.test(l));

function assertNoKeyText(label, text) {
  for (const k of [NEW_A, NEW_S, OLD_A, OLD_S]) {
    for (let i = 0; i + 5 <= k.length; i++) assert.ok(!String(text).includes(k.slice(i, i + 5)), `${label}에 키 조각이 있음`);
  }
}

// ---------- 성공 ----------
test('버전·기능 이름', () => {
  assert.equal(VERSION, '0.1.0');
  assert.ok(FEATURES.includes('account-switch'));
});

test('성공(PC): 지움은 파일·메모리에서 비고 남김은 그대로, .env는 키 두 줄만, 키 원문은 어디에도 없음, 다시 켜도 빈 상태', async () => {
  const t = await seeded();
  try {
    await t.pair('폰A');
    const pv = await t.preview();
    assert.deepEqual(pv.holdings, [{ market: 'KRW-BTC', qty: '0.0012' }], '모의·DRY-RUN은 빼고 실거래 보유만');
    assert.equal(pv.hasRecords, true);
    assert.equal(pv.canSwitch, true);
    const bootId = (await t.local('GET', '/api/engine/state')).body.bootId;
    const r = await t.doSwitch();
    assert.equal(r.status, 200, r.text);
    assert.ok(r.body.accountEpoch);
    assert.equal(r.body.owner, 'server');
    assert.deepEqual(r.body.warnings, []);

    // 파일
    assert.deepEqual(oldRecordsOnDisk(t.dir), []);
    assert.ok(!list(t.data).some((n) => /bak|bad|tmp|kakao|account-switch/.test(n)), list(t.data).join());
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(t.data, 'devices.json'), 'utf8')).devices, []);
    assert.deepEqual(otherLines(t.readEnv()), otherLines(ENV_TEXT), '.env의 다른 줄 그대로');
    assert.equal(t.readEnv(), ENV_TEXT.replace(OLD_A, NEW_A).replace(OLD_S, NEW_S));
    const bak = fs.readFileSync(path.join(t.dir, '.env.bak-1'), 'utf8');
    assert.deepEqual(otherLines(bak), otherLines(ENV_TEXT), '.env 백업은 키 두 줄만 비움');
    assert.ok(!bak.includes(OLD_A) && !bak.includes(OLD_S));
    assert.equal(JSON.parse(fs.readFileSync(path.join(t.data, 'account.json'), 'utf8')).keyHash, hashAccessKey(NEW_A));

    // 메모리
    const st = (await t.local('GET', '/api/engine/state')).body;
    assert.notEqual(st.bootId, bootId, '열린 화면이 전체를 다시 받는다');
    assert.equal(st.mode, 'paper');
    assert.equal(st.accountEpoch, r.body.accountEpoch);
    assert.deepEqual(st.settings2.slots.map((s) => s.market), ['KRW-BTC', 'KRW-ETH', 'KRW-BTC', 'KRW-ETH'], '새로 시작하면 두 몫의 비트코인과 이더리움');
    assert.equal(st.settings2.notify?.on || false, false);
    assert.ok(Object.values(st.slots).every((s) => !s.running && !s.state.position && !s.state.realizedPnl));
    assert.ok(!JSON.stringify(st).includes(OLD_MARK));
    assert.equal(st.balance.krw, 200000, '모의 계좌 20만 원으로 새로');
    assert.deepEqual((await t.local('GET', '/api/positions')).body.live, {});
    assert.equal((await t.local('GET', '/api/notify/status')).body.connected, false);
    assert.equal(t.server.remoteAuth.count, 0, 'PC에서 바꾸면 원격 기기 0대');
    // 남김: PIN
    assert.equal((await t.local('DELETE', '/api/keys', { pin: '000000' })).body.code, 'pin_wrong');
    // 새 키로 조회
    const n = t.calls.length;
    await t.local('POST', '/api/keys/check', {});
    assert.ok(t.calls.slice(n).filter((c) => c.access).every((c) => c.access === NEW_A));
    // 카톡은 지우기 전에 한 번
    assert.equal(t.kk.sent.filter((x) => x.includes('계정 바꾸기를 시작')).length, 1);

    await new Promise((res) => setTimeout(res, 20));
    assertNoKeyText('응답', t.texts.join('\n').replaceAll(NEW_A.slice(-4), ''));
    assertNoKeyText('로그', t.logs.join('\n'));
    assertNoKeyText('카톡', t.kk.sent.join('\n'));
    for (const f of list(t.data)) assertNoKeyText(f, fs.readFileSync(path.join(t.data, f), 'utf8'));

    await t.close({ keep: true });
    const t2 = await boot({ dir: t.dir });
    assert.equal(t2.finished, null);
    assert.equal(t2.warned, '');
    assert.equal(t2.server.engine.mode, 'paper');
    assert.deepEqual(oldRecordsOnDisk(t.dir), []);
    assert.equal((await t2.local('GET', '/health')).body.accountEpoch, r.body.accountEpoch);
    await t2.close();
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('원격에서 바꾸면 그 기기만 남고 서버 실행이 된다, 브라우저 실행이던 PC는 none 그대로', async () => {
  const t = await seeded({ imported: false });
  try {
    const a = await t.pair('폰A');
    const b = await t.pair('폰B');
    const r = await t.doSwitch({}, { via: t.remote, args: [b] });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.owner, 'server');
    assert.equal(t.server.remoteAuth.count, 1);
    assert.equal((await t.remote('GET', '/api/remote/me', undefined, b)).body.device.name, '폰B');
    assert.equal((await t.remote('GET', '/api/remote/me', undefined, a)).status, 401);
    assert.equal(t.server.engine.owner, 'server');
  } finally {
    await t.close();
  }
  const p = await seeded({ imported: false });
  try {
    const r = await p.doSwitch();
    assert.equal(r.body.owner, 'none');
    assert.equal(p.server.engine.owner, 'none');
  } finally {
    await p.close();
  }
});

// ---------- 거부: 아무것도 안 바뀜 ----------
test('업비트 거부·연결 실패·force·PIN·문구·형식·같은 계정·보유 불일치: 파일이 하나도 안 바뀜', async () => {
  const cases = [
    ['거부', { verify: { status: 401, name: 'invalid_access_key' } }, {}, 422, 'upbit_rejected'],
    ['연결 실패', { verify: 'net' }, {}, 502, 'upbit_unreachable'],
    ['연결 실패 + force', { verify: 'net' }, { force: true }, 502, 'upbit_unreachable'],
    ['PIN 틀림', {}, { pin: '000000' }, 401, 'pin_wrong'],
    ['PIN 없음', {}, { pin: undefined }, 403, 'pin_required'],
    ['문구 틀림', {}, { confirmPhrase: '초기화' }, 403, 'confirm_required'],
    ['형식', {}, { accessKey: 'short' }, 400, 'key_format'],
    ['같은 계정', { keys: [OLD_A] }, {}, 409, 'same_account'],
    ['같은 키', {}, { accessKey: OLD_A, secretKey: OLD_S }, 409, 'same_account'],
    ['보유 불일치', {}, { holdingsSeen: 'x' }, 409, 'holdings_changed']
  ];
  for (const [label, up, body, status, code] of cases) {
    const t = await seeded({ up });
    try {
      t.server.engine.storage.flush();
      const before = snapshot(t.dir);
      const r = await t.doSwitch(body);
      assert.equal(r.status, status, `${label}: ${r.text}`);
      assert.equal(r.body.code, code, label);
      t.server.engine.storage.flush();
      assert.deepEqual(snapshot(t.dir), before, `${label}: 파일 그대로`);
      assert.equal(t.config.accessKey, OLD_A);
      assert.equal((await t.local('POST', '/api/engine/stop', {})).status, 200, `${label}: 잠금이 풀려 있음`);
    } finally {
      await t.close();
    }
  }
});

test('같은 계정이어도 sameAccountOk면 진행', async () => {
  const t = await seeded({ up: { keys: [OLD_A] } });
  try {
    assert.equal((await t.doSwitch({ sameAccountOk: true })).status, 200);
    assert.deepEqual(oldRecordsOnDisk(t.dir), []);
  } finally {
    await t.close();
  }
});

test('모의·실거래 실행 중이면 거부, 확인하는 동안 시작돼도 거부', async () => {
  for (const mode of ['paper', 'live']) {
    const t = await seeded({ body: { mode } });
    try {
      const go = await t.local('POST', '/api/engine/start', { ids: ['s1'], confirmPhrase: '실거래 시작' });
      assert.equal(go.body.results?.[0]?.ok, true, go.text);
      const pv = await t.preview();
      assert.deepEqual(pv.running, ['KRW-BTC']);
      assert.equal(pv.canSwitch, false);
      assert.match(pv.blockedReason, /모두 정지/);
      const r = await t.doSwitch();
      assert.equal(r.status, 409);
      assert.equal(r.body.code, 'running');
      assert.equal(envKey(t.dir), OLD_A);
      assert.ok(oldRecordsOnDisk(t.dir).length);
    } finally {
      await t.close();
    }
  }
  const up = {};
  const t = await seeded({ up });
  try {
    let started = false;
    up.hold = async (p) => {
      if (p !== '/v1/api_keys' || started) return;
      started = true;
      const r = await t.local('POST', '/api/engine/start', { ids: ['s1'] });
      assert.equal(r.body.results[0].ok, true, r.text);
    };
    const r = await t.doSwitch();
    assert.equal(started, true);
    assert.equal(r.body.code, 'running');
    assert.equal(envKey(t.dir), OLD_A);
  } finally {
    await t.close();
  }
});

test('확인하는 동안 보유가 바뀌면 거부, 주문 전송 중·최근 미확인 주문이면 거부, 오래된 미확인 주문은 목록에 보이고 진행', async () => {
  const up = {};
  const t = await seeded({ up, imported: false });
  try {
    // 보유가 바뀜
    let once = false;
    up.hold = async (p) => {
      if (p !== '/v1/accounts' || once) return;
      once = true;
      up.order = { uuid: 'x', side: 'bid', state: 'done', executed_volume: '0.001' };
      const o = await t.local('POST', '/api/orders', { slot: 's1', market: 'KRW-BTC', side: 'bid', ord_type: 'price', price: '10000', identifier: 'o-1' });
      assert.equal(o.status, 200, o.text);
      await until(() => JSON.parse(fs.readFileSync(path.join(t.data, 'positions.json'), 'utf8')).live.s1 > 120000);
    };
    assert.equal((await t.doSwitch()).body.code, 'holdings_changed');
    // 주문 전송 중
    let release;
    const gate = new Promise((r) => { release = r; });
    up.hold = async (p, m) => { if (p === '/v1/orders' && m === 'POST') await gate; };
    const o2 = t.local('POST', '/api/orders', { slot: 's1', market: 'KRW-BTC', side: 'bid', ord_type: 'price', price: '10000', identifier: 'o-2' });
    await until(() => t.calls.filter((c) => c.path === '/v1/orders' && c.method === 'POST').length === 2);
    assert.equal((await t.doSwitch()).body.code, 'order_pending');
    release();
    await o2;
    assert.equal(envKey(t.dir), OLD_A);
  } finally {
    await t.close();
  }
  for (const [age, ok] of [[2 * MIN, false], [11 * MIN, true]]) {
    const p = await seeded({ imported: false, files: { pending: { 'u-1': { slot: 's1', market: 'KRW-BTC', side: 'bid', units: 0, at: Date.now() - age } } } });
    try {
      const pv = await p.preview();
      assert.equal(pv.unknownOrders, ok ? 1 : 0);
      assert.equal(pv.pending, ok ? 0 : 1);
      const r = await p.doSwitch();
      if (ok) assert.equal(r.status, 200, r.text);
      else assert.equal(r.body.code, 'order_pending');
    } finally {
      await p.close();
    }
  }
});

test('동시에 두 번 누르면 하나는 switching, 초기화 중에는 주문·엔진 조작 거부', { timeout: 20000 }, async () => {
  const up = {};
  const t = await seeded({ up });
  try {
    let release;
    const gate = new Promise((r) => { release = r; });
    up.hold = async (p) => { if (p === '/v1/api_keys') await gate; };
    const first = t.doSwitch();
    await until(() => t.calls.some((c) => c.path === '/v1/api_keys' && c.access === NEW_A));
    const second = await t.local('POST', '/api/keys/switch', { accessKey: NEW_A, secretKey: NEW_S, pin: PIN, confirmPhrase: SWITCH_PHRASE });
    assert.equal(second.body.code, 'switching');
    // 카톡을 보내는 동안(잠근 뒤, 지우기 전) 주문·조작이 오면
    let sent;
    t.kk.sendHold = new Promise((r) => { sent = r; });
    release();
    await until(() => t.kk.sent.length === 1);
    assert.equal(envKey(t.dir), '여기에_액세스키');
    const engineHeaders = { 'X-Engine-Key': t.server.engine.engineKey };
    const o = await t.local('POST', '/api/orders', { slot: 's1', market: 'KRW-BTC', side: 'bid', ord_type: 'price', price: '10000', identifier: 'z-1' }, engineHeaders);
    assert.equal(o.body.code, 'key_not_configured', '옛 키를 먼저 비워 주문이 나갈 수 없음');
    assert.equal((await t.local('POST', '/api/engine/start', { ids: ['s1'] })).body.code, 'switching');
    sent();
    assert.equal((await first).status, 200);
  } finally {
    await t.close();
  }
});

// ---------- 중단·실패 ----------
test('모든 단계에서 강제로 끊고(그 순간의 디스크를 복사) 다시 켜기: "새 키 + 옛 기록"이 한 번도 없음', async () => {
  const shots = [];
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'upbit-shots-'));
  let t;
  try {
    t = await seeded({
      onSwitchStep: (step) => {
        const to = path.join(base, step);
        fs.cpSync(t.dir, to, { recursive: true });
        shots.push([step, to]);
      }
    });
    await t.pair('폰A');
    assert.equal((await t.doSwitch()).status, 200);
    fs.cpSync(t.dir, path.join(base, 'end'), { recursive: true });
    shots.push(['end', path.join(base, 'end')]);
    assert.deepEqual(shots.map((s) => s[0]), [...STEPS, 'end']);
    // 단계가 끝난 직후도 다음 단계 직전의 사진으로 확인된다
    for (const [step, dir] of shots) {
      assertSafe(dir, `${step} 직전`);
      assert.ok(!fs.readFileSync(path.join(dir, '.env'), 'utf8').includes(NEW_A) || step === 'end', `${step}: 새 키는 맨 마지막에만`);
      const marker = path.join(dir, 'data', 'account-switch.json');
      if (fs.existsSync(marker)) assertNoKeyText('표시 파일', fs.readFileSync(marker, 'utf8'));
      const r = await boot({ dir });
      try {
        assertSafe(dir, `${step} 다시 켠 뒤`);
        assert.equal(readMarker(path.join(dir, 'data')), null, `${step}: 표시 정리`);
        const old = oldRecordsOnDisk(dir);
        if (step === 'marker' || step === 'clear-key') {
          assert.equal(r.finished, step === 'marker' ? null : 'cancelled');
          assert.equal(envKey(dir), OLD_A);
          assert.ok(old.includes('positions.json') && old.includes('engine.json'), `${step}: 취소되면 기록 그대로`);
        } else {
          assert.deepEqual(old, [], `${step}: 기록이 비어 있음`);
          assert.equal(r.finished, step === 'new-key' || step === 'end' ? null : 'finished', step);
          assert.equal(r.config.keyConfigured, step === 'end');
          assert.ok((await r.local('GET', '/health')).body.accountEpoch);
          assert.equal((await r.local('GET', '/api/engine/state')).body.mode, 'paper');
          if (step !== 'end') {
            // 키만 다시 넣으면 끝(기록이 없어 같은 계정인지 묻지 않음)
            const k = await r.local('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S, pin: PIN });
            assert.equal(k.status, 200, k.text);
          }
        }
      } finally {
        await r.close();
      }
    }
  } finally {
    await t?.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('각 단계의 쓰기 실패: 시작 전이면 그대로, 지우는 중이면 키 없음·잠금 → 다시 누르거나 다시 켜면 마무리', async () => {
  for (const step of STEPS) {
    for (const how of ['retry', 'restart']) {
      let fail = true;
      const t = await seeded({ onSwitchStep: (s) => { if (fail && s === step) throw Object.assign(new Error('x'), { code: 'EACCES' }); } });
      try {
        const r = await t.doSwitch();
        assert.equal(r.status, 500, step);
        assertSafe(t.dir, `${step} 실패`);
        if (step === 'marker' || step === 'clear-key') {
          assert.equal(r.body.code, 'env_write_failed');
          assert.equal(t.readEnv(), ENV_TEXT);
          assert.equal(readMarker(t.data), null);
          assert.ok(oldRecordsOnDisk(t.dir).includes('positions.json'));
          assert.equal((await t.local('POST', '/api/engine/stop', {})).status, 200, '잠금 풀림');
        } else if (step === 'new-key') {
          assert.equal(r.body.code, 'key_save_failed');
          assert.ok(r.body.accountEpoch);
          assert.deepEqual(oldRecordsOnDisk(t.dir), []);
          fail = false;
          assert.equal((await t.local('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S, pin: PIN })).status, 200);
        } else {
          assert.equal(r.body.code, 'switch_incomplete', step);
          assert.equal(t.config.keyConfigured, false);
          assert.ok(!t.readEnv().includes(OLD_A) && !t.readEnv().includes(NEW_A), '키 없음');
          assert.equal((await t.local('POST', '/api/engine/start', { ids: ['s1'] })).body.code, 'switching', '봇 잠김');
          assert.equal((await t.local('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S, pin: PIN })).body.code, 'switch_incomplete', '키만 넣기로는 못 빠져나감');
          assert.equal((await t.local('GET', '/api/keys/status')).body.incomplete, true);
          if (how === 'retry') {
            fail = false;
            const again = await t.doSwitch();
            assert.equal(again.status, 200, `${step}: ${again.text}`);
            assert.equal(envKey(t.dir), NEW_A);
          }
        }
        if (how === 'restart') {
          await t.close({ keep: true });
          const t2 = await boot({ dir: t.dir });
          assertSafe(t.dir, `${step} 실패 뒤 다시 켬`);
          if (!['marker', 'clear-key'].includes(step)) assert.deepEqual(oldRecordsOnDisk(t.dir), [], step);
          await t2.close({ keep: true });
        } else {
          assertSafe(t.dir, `${step} 다시 누름`);
        }
      } finally {
        if (how === 'retry') await t.close();
        else fs.rmSync(t.dir, { recursive: true, force: true });
      }
    }
  }
});

test('깨진 표시 파일: 키도 비우고 지우기를 마무리, 마무리를 못 하면 throw(서버를 시작하지 않음)', async () => {
  const dir = tempDir();
  try {
    seedFiles(dir);
    fs.writeFileSync(path.join(dir, 'data', 'account-switch.json'), '{"version":1,"epo');
    const files = dataFiles(path.join(dir, 'data'));
    assert.equal(finishAccountSwitch({ envFile: path.join(dir, '.env'), files }), 'finished');
    assert.ok(!fs.readFileSync(path.join(dir, '.env'), 'utf8').includes(OLD_A));
    assert.deepEqual(oldRecordsOnDisk(dir), []);
    // 장부 자리에 폴더가 있으면 지울 수 없다
    seedFiles(dir);
    fs.rmSync(files.ledgerFile);
    fs.mkdirSync(path.join(files.ledgerFile, 'x'), { recursive: true });
    writeMarker(files.dir, { epoch: 'abcdefgh1234', oldKeyHash: '', keepDeviceId: '', owner: 'none', phase: 'wiping' });
    assert.throws(() => finishAccountSwitch({ envFile: path.join(dir, '.env'), files }));
    assert.ok(readMarker(files.dir), '표시가 남아 다음에 다시 마무리');
    const src = fs.readFileSync(path.join(root, 'server', 'server.js'), 'utf8');
    const start = src.slice(src.indexOf('export function start()'));
    assert.ok(start.indexOf('finishAccountSwitch(') > 0 && start.indexOf('finishAccountSwitch(') < start.indexOf('loadEnv(envFile)'), '.env·장부를 읽기 전에');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Review: data 안의 .bak 폴더·심볼릭 링크가 있어도 끝나고(실행 중·켤 때 모두), 링크가 가리키는 바깥 파일은 그대로, .env.bak 링크는 못 지웠다고 알림', async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'upbit-outside-'));
  const kept = path.join(outside, 'keep.txt');
  const plant = (dir) => {
    const data = path.join(dir, 'data');
    fs.mkdirSync(path.join(data, 'old.bak-1'));
    fs.writeFileSync(path.join(data, 'old.bak-1', 'positions.json'), OLD_MARK);
    fs.symlinkSync(outside, path.join(data, 'old.bak-1', 'link'));
    fs.symlinkSync(outside, path.join(data, 'dir.bak'));
    fs.symlinkSync(kept, path.join(data, 'file.bak'));
    fs.symlinkSync(kept, path.join(dir, '.env.bak-link'));
  };
  const clean = (dir) => {
    assert.ok(!list(path.join(dir, 'data')).some((n) => /bak/.test(n)), list(path.join(dir, 'data')).join());
    assert.equal(fs.readFileSync(kept, 'utf8'), 'KEEP', '바깥은 그대로');
  };
  fs.writeFileSync(kept, 'KEEP');
  const t = await seeded();
  const dir = tempDir();
  try {
    plant(t.dir);
    const r = await t.doSwitch();
    assert.equal(r.status, 200, r.text);
    assert.match(r.body.warnings.join(), /\.env 백업 1개/);
    clean(t.dir);
    seedFiles(dir);
    plant(dir);
    writeMarker(path.join(dir, 'data'), { epoch: 'abcdefgh1234', oldKeyHash: '', keepDeviceId: '', owner: 'none', phase: 'wiping' });
    assert.equal(finishAccountSwitch({ envFile: path.join(dir, '.env'), files: dataFiles(path.join(dir, 'data')) }), 'finished');
    clean(dir);
  } finally {
    await t.close();
    for (const d of [dir, outside]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('Review: 지우다 멈춘 서버를 켜 둔 채 두 번째로 켜서 마무리한 뒤, 첫 서버를 꺼도 옛 기록이 되살아나지 않음', async () => {
  const t = await seeded({ onSwitchStep: (s) => { if (s === 'kakao') throw new Error('x'); } });
  try {
    assert.equal((await t.doSwitch()).body.code, 'switch_incomplete');
    assert.equal(finishAccountSwitch({ envFile: t.envFile, files: dataFiles(t.data) }), 'finished');
    assert.deepEqual(oldRecordsOnDisk(t.dir), []);
    await t.close({ keep: true });
    assert.deepEqual(oldRecordsOnDisk(t.dir), []);
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('취소된 표시가 남은 채 키를 바꾸거나 지워도 다음에 켤 때 기록을 지우지 않음', async () => {
  const t = await seeded();
  try {
    writeMarker(t.data, { epoch: 'abcdefgh1234', oldKeyHash: hashAccessKey(OLD_A), keepDeviceId: '', owner: 'none', phase: 'prepared' });
    assert.equal((await t.local('DELETE', '/api/keys', { pin: PIN })).status, 200);
    assert.equal(readMarker(t.data), null);
    await t.close({ keep: true });
    const t2 = await boot({ dir: t.dir });
    assert.ok(oldRecordsOnDisk(t.dir).includes('positions.json'));
    await t2.close();
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('초기화 뒤 늦게 끝난 옛 작업(카카오 토큰 갱신·엔진 저장)이 기록을 되살리지 않음', async () => {
  const dir = tempDir();
  seedFiles(dir);
  const tk = path.join(dir, 'data', 'kakao-token.json');
  writeJson(tk, { ...JSON.parse(fs.readFileSync(tk, 'utf8')), accessExpiresAt: Date.now() - 1000 });
  const t = await boot({ dir });
  try {
    const body = importBody();
    body.settings2.notify.on = false; // 바꾸기 알림이 갱신을 기다리지 않게
    assert.equal((await t.local('POST', '/api/engine/import', body)).status, 200);
    let release;
    t.kk.hold = new Promise((r) => { release = r; });
    const late = t.local('POST', '/api/notify/test', {});
    await until(() => t.kk.refresh === 1);
    const oldManager = t.server.engine.manager;
    assert.equal((await t.doSwitch()).status, 200);
    release();
    await late;
    oldManager.flush();
    t.server.engine.storage.flush();
    assert.equal(fs.existsSync(tk), false, '카카오 토큰 파일이 되살아나지 않음');
    assert.deepEqual(oldRecordsOnDisk(dir), []);
    assert.equal((await t.local('GET', '/api/notify/status')).body.connected, false);
  } finally {
    await t.close();
  }
});

// ---------- 계정 표시값 ----------
test('epoch: 옛 화면의 import·설정 저장·브라우저 주문은 409, 새 값이면 통과, 서버 엔진 주문은 통과, 바꾼 적 없으면 지금과 같음', async () => {
  const t = await seeded({ imported: false, env: { DRY_RUN: 'true' } });
  try {
    const order = (id) => ({ slot: 's1', market: 'KRW-BTC', side: 'bid', ord_type: 'price', price: '10000', identifier: id });
    assert.equal((await t.local('GET', '/health')).body.accountEpoch, '');
    assert.equal((await t.local('POST', '/api/orders', order('a-1'))).status, 200, '바꾼 적 없는 사용자는 그대로');
    const sw = await t.doSwitch();
    assert.equal(sw.status, 200, sw.text);
    const epoch = sw.body.accountEpoch;
    assert.equal((await t.local('POST', '/api/orders', order('a-2'))).body.code, 'account_changed');
    assert.equal((await t.local('POST', '/api/orders', order('a-3'), { 'X-Account-Epoch': 'other' })).body.code, 'account_changed');
    assert.equal((await t.local('POST', '/api/orders', order('a-4'), { 'X-Account-Epoch': epoch })).status, 200);
    assert.equal((await t.local('POST', '/api/orders', order('a-5'), { 'X-Engine-Key': t.server.engine.engineKey })).status, 200);
    const imp = await t.local('POST', '/api/engine/import', importBody());
    assert.equal(imp.status, 409);
    assert.equal(imp.body.code, 'account_changed');
    assert.deepEqual(oldRecordsOnDisk(t.dir).filter((f) => f === 'engine.json'), []);
    assert.equal((await t.local('POST', '/api/engine/import', { ...importBody(), accountEpoch: epoch })).status, 200);
    const s2 = (await t.local('GET', '/api/engine/state')).body.settings2;
    assert.equal((await t.local('PUT', '/api/engine/settings', { settings2: s2 })).body.code, 'account_changed');
    assert.equal((await t.local('PUT', '/api/engine/settings', { settings2: s2, accountEpoch: epoch })).status, 200);
  } finally {
    await t.close();
  }
});

test('화면 쪽: LiveBroker는 표시값이 있을 때만 헤더, RemoteManager는 계정이 바뀌면 저장 대기 중인 옛 설정을 버림', async () => {
  const seen = [];
  const fetchImpl = async (u, o) => { seen.push(o.headers); return { ok: true, status: 200, json: async () => ({ ok: true }) }; };
  await new LiveBroker({ getToken: () => 't', fetchImpl }).api('GET', '/api/x');
  await new LiveBroker({ getToken: () => 't', fetchImpl, getEpoch: () => 'E1' }).api('GET', '/api/x');
  assert.equal('X-Account-Epoch' in seen[0], false);
  assert.equal(seen[1]['X-Account-Epoch'], 'E1');
  const m = new RemoteManager({ call: async () => ({ ok: true }), getSettings: () => null, onState: () => {}, setTimer: () => 1, clearTimer: () => {} });
  m.loaded = true;
  m.accountEpoch = 'E1';
  m.queueSettings({ a: 1 });
  assert.equal(m.hasPendingSettings, true);
  m.apply({ owner: 'none', accountEpoch: 'E2' });
  assert.equal(m.hasPendingSettings, false);
});

// ---------- 같은 계정 키 재발급 ----------
test('재발급: 목록에 옛 키가 보이면 바로 저장하고 기록 유지, 모르면 account_unsure → 확인하면 저장', async () => {
  const t = await seeded({ up: { keys: [OLD_A] } });
  try {
    const r = await t.local('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S, pin: PIN });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.body.warnings, []);
    assert.ok(oldRecordsOnDisk(t.dir).includes('positions.json'), '기록 그대로');
  } finally {
    await t.close();
  }
  const u = await seeded();
  try {
    const save = (x = {}) => u.local('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S, pin: PIN, ...x });
    assert.equal((await save()).body.code, 'account_unsure');
    assert.equal(envKey(u.dir), OLD_A);
    // [키 지우기] 뒤에 다른 키를 넣어도 똑같이 묻는다(다시 켠 뒤에도)
    assert.equal((await u.local('DELETE', '/api/keys', { pin: PIN })).status, 200);
    assert.equal((await save()).body.code, 'account_unsure');
    await u.close({ keep: true });
    const u2 = await boot({ dir: u.dir });
    const again = (x) => u2.local('POST', '/api/keys', { accessKey: NEW_A, secretKey: NEW_S, pin: PIN, ...x });
    assert.equal((await again()).body.code, 'account_unsure');
    // 원래 키를 다시 넣는 것은 묻지 않음
    assert.equal((await u2.local('POST', '/api/keys', { accessKey: OLD_A, secretKey: OLD_S, pin: PIN })).status, 200);
    assert.equal((await again({ sameAccountConfirmed: true })).status, 200);
    await u2.close();
  } finally {
    fs.rmSync(u.dir, { recursive: true, force: true });
  }
});

test('.env의 키를 직접 바꾼 뒤 켜면 경고만(기록은 그대로)', async () => {
  const t = await seeded();
  try {
    assert.equal((await t.local('POST', '/api/keys', { accessKey: OLD_A, secretKey: OLD_S, pin: PIN })).status, 200);
    await t.close({ keep: true });
    fs.writeFileSync(t.envFile, ENV_TEXT.replace(OLD_A, NEW_A).replace(OLD_S, NEW_S));
    const t2 = await boot({ dir: t.dir });
    assert.match(t2.warned, /다른 계정으로 새로 시작/);
    assert.match((await t2.local('GET', '/api/keys/status')).body.accountWarning, /다른 계정/);
    assert.ok(oldRecordsOnDisk(t.dir).includes('positions.json'));
    await t2.close();
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

// ---------- 화면(가짜 DOM) ----------
function fakeDom() {
  const els = new Map();
  const make = () => {
    const on = {};
    return {
      value: '', textContent: '', className: '', hidden: false, disabled: false, type: '', children: [],
      addEventListener: (e, f) => { on[e] = f; }, append(...x) { this.children.push(...x); }, replaceChildren(...x) { this.children = x; }, focus() {}, fire: (e, a = {}) => on[e]?.(a)
    };
  };
  globalThis.document = { createElement: make };
  return (id) => { if (!els.has(id)) els.set(id, make()); return els.get(id); };
}

function panel({ status = {}, preview = {}, answers = [], opts = {} } = {}) {
  const $ = fakeDom();
  const posts = [];
  const asked = [];
  const done = [];
  const st = { ok: true, configured: true, canEdit: true, switchSupported: true, hasRecords: true, incomplete: false, pinRequired: false, accountWarning: '', ...status };
  const pv = { ok: true, holdings: [{ market: 'KRW-BTC', qty: '0.0012' }], unknownOrders: 0, holdingsTag: 'T1', canSwitch: true, blockedReason: '', phrase: SWITCH_PHRASE, pinRequired: true, ...preview };
  const p = createKeysPanel({
    $, phone: false,
    call: async (m, url, body) => {
      if (url === '/api/keys/status') return st;
      if (m === 'GET') return pv;
      posts.push({ m, url, body });
      return answers.shift();
    },
    askPin: async () => ({ pin: '1' }),
    askSwitch: async (o) => { asked.push(o); return { pin: PIN, phrase: SWITCH_PHRASE }; },
    confirm: async (title) => { asked.push({ title }); return true; },
    serverEpoch: async () => 'E0',
    onSwitched: async (o) => { done.push(o); },
    ...opts
  });
  const fill = () => { $('key-access').value = NEW_A; $('key-secret').value = NEW_S; };
  const press = async (id) => { await $(id).fire('click'); };
  return { $, p, posts, asked, done, fill, press, pv };
}

test('화면: 첫 설치는 [키 넣기]만, 키나 기록이 있으면 버튼 두 개, 옛 서버는 지금처럼', async () => {
  assert.equal(keysButtonMode({ switchSupported: true }), 'first');
  assert.equal(keysButtonMode({ switchSupported: true, hasRecords: true }), 'choice');
  assert.equal(keysButtonMode({ switchSupported: true, incomplete: true }), 'choice');
  assert.equal(keysButtonMode({ configured: true }), 'old');
  const first = panel({ status: { configured: false, hasRecords: false } });
  await first.p.refresh();
  assert.equal(first.$('keys-switch-item').hidden, true);
  assert.equal(first.$('keys-form').hidden, false);
  assert.equal(first.$('keys-open-btn').textContent, '키 넣기');
  const c = panel();
  await c.p.refresh();
  assert.equal(c.$('keys-switch-item').hidden, false);
  assert.equal(c.$('keys-open-btn').textContent, '같은 계정 키 재발급');
  assert.equal(c.$('keys-form').hidden, true);
  assert.deepEqual(holdingLines({ holdings: [{ market: 'KRW-BTC', qty: '0.0012' }], unknownOrders: 2 }), ['BTC 0.0012 · 옛 계정에 남아요', '확인되지 않은 주문 2건 · 업비트 앱에서 확인하세요']);
});

test('화면: 안내 → 입력(누르는 즉시 비움) → 문구·PIN → 성공, 같은 계정이면 한 번 묻고 이어서', async () => {
  const t = panel({ answers: [{ ok: false, code: 'pin_wrong', message: 'PIN이 맞지 않아요' }, { ok: false, code: 'same_account' }, { ok: true, accountEpoch: 'E1', warnings: [] }] });
  await t.p.refresh();
  await t.press('keys-switch-btn');
  assert.equal(t.$('keys-guide').hidden, false);
  assert.equal(t.$('keys-form').hidden, false);
  assert.equal(t.$('keys-save-btn').textContent, '전부 초기화하고 시작');
  assert.equal(t.$('keys-guide-hold').children[1].children[0].textContent, 'BTC 0.0012 · 옛 계정에 남아요');
  t.fill();
  const running = t.press('keys-save-btn');
  assert.equal(t.$('key-access').value + t.$('key-secret').value, '', '즉시 비움');
  await running;
  assert.equal(t.posts.length, 3);
  assert.ok(t.posts.every((x) => x.url === '/api/keys/switch' && x.body.holdingsSeen === 'T1' && x.body.confirmPhrase === SWITCH_PHRASE && !('force' in x.body)));
  assert.equal(t.posts[2].body.sameAccountOk, true);
  assert.equal(t.asked[1].message, 'PIN이 맞지 않아요');
  assert.deepEqual(t.asked[0].need, { pin: true, phrase: SWITCH_PHRASE });
  assert.deepEqual(t.done, [{ before: 'E0', epoch: 'E1', lines: ['새 계정으로 시작했어요. 지금은 모의 모드예요.'] }]);
});

test('화면: 실행 중이면 입력칸을 막음(서버·이 브라우저), 거부되면 기록 정리를 부르지 않음, 응답이 끊기면 표시값으로 확인', async () => {
  const run = panel({ preview: { canSwitch: false, blockedReason: '먼저 [모두 정지] 하세요' } });
  await run.p.refresh();
  await run.press('keys-switch-btn');
  assert.equal(run.$('keys-form').hidden, true);
  assert.match(run.$('keys-guide-reason').textContent, /모두 정지/);
  const here = panel({ opts: { switchBlocked: () => '이 브라우저에서 봇이 돌고 있어요' } });
  await here.press('keys-switch-btn');
  here.fill();
  await here.press('keys-save-btn');
  assert.equal(here.posts.length, 0);
  const no = panel({ answers: [{ ok: false, code: 'upbit_rejected', message: '키 불일치' }] });
  await no.p.refresh();
  await no.press('keys-switch-btn');
  no.fill();
  await no.press('keys-save-btn');
  assert.equal(no.done.length, 0);
  assert.equal(no.$('keys-msg').textContent, '키 불일치');
  let n = 0;
  const net2 = panel({ answers: [{ ok: false, code: 'network' }], opts: { serverEpoch: async () => (n++ ? 'E9' : 'E0') } });
  await net2.press('keys-switch-btn');
  net2.fill();
  await net2.press('keys-save-btn');
  assert.equal(net2.done[0].epoch, 'E9');
});

test('main.js·index.html: 다른 계정 기록은 실거래·옮기기를 막고 자동으로 지우지 않음, 지운 뒤에는 저장하지 않음', () => {
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  assert.match(main, /app\.accountMismatch && app\.mode === 'live'/);
  const check = main.slice(main.indexOf('function checkAccountEpoch'), main.indexOf('/** 이 브라우저의 봇 기록('));
  assert.ok(!/clearLocalRecords\(/.test(check), '자동 삭제 없음');
  assert.match(main, /return !app\.remote && app\.tabRole === 'primary' && !app\.wiped;/);
  assert.match(main, /getEpoch: \(\) => app\.accountEpoch/);
  assert.match(main, /accountEpoch: app\.accountEpoch,/);
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  for (const id of ['keys-switch-btn', 'keys-guide', 'keys-guide-hold', 'keys-guide-reason', 'keys-account-warn']) assert.ok(html.includes(`id="${id}"`), id);
});
