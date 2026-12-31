// v0.6 화면에서 카카오 키 넣기·원격 연결·아침 요약. 실제 카카오·업비트 요청 없음
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { createApp, loadConfig } from '../server/server.js';
import { parseEnv, setKakaoKeys } from '../server/env.js';
import { defaultSettings2 } from '../lib/slots.js';
import { formatDailyText, dailyWindow } from '../lib/notify-format.js';
import { SLOTS } from '../lib/slots.js';
import { buildReport } from '../server/report.js';

const RH = 'mypc.tail1234.ts.net';
const ORIGIN = `https://${RH}`;
const LOGIN = 'me@example.com';
const PIN = '482915';
const REST = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
const SECRET = 'ZyXwVuTsRqPoNmLkJiHgFeDcBa987654';
const NINE = Date.UTC(2026, 11, 24); // 2026-12-24 09:00 KST
const MIN = 60000;

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

function raw(port, method, p, headers, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const h = { ...headers, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) };
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: h, setHost: false }, (r) => {
      let text = '';
      r.on('data', (c) => { text += c; });
      r.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch (e) { json = null; }
        resolve({ status: r.statusCode, headers: r.headers, body: json, text });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

function fakeKakao() {
  const k = { token: [], memo: [], fail: null };
  k.fetch = async (url, opts) => {
    const form = Object.fromEntries(new URLSearchParams(opts.body));
    const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
    if (url.includes('/oauth/token')) {
      k.token.push(form);
      return json(200, { access_token: 'AT-1', expires_in: 21600, refresh_token: 'RT-1', refresh_token_expires_in: 5184000, scope: 'talk_message' });
    }
    if (k.fail) return json(k.fail, {});
    k.memo.push(JSON.parse(form.template_object));
    return json(200, { result_code: 0 });
  };
  return k;
}

async function boot({ extra = {}, env = {}, processEnv = {}, clock = { t: NINE - 60 * MIN }, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kakao-setup-')) } = {}) {
  const port = await freePort();
  const envFile = path.join(dir, '.env');
  if (!fs.existsSync(envFile)) fs.writeFileSync(envFile, '# 내 설정\nLOCAL_TOKEN=tok\nMAX_ORDER_KRW=70000\nKAKAO_REST_API_KEY=\nKAKAO_CLIENT_SECRET=\n');
  const config = loadConfig({
    ...parseEnv(fs.readFileSync(envFile, 'utf8')), PORT: String(port), DRY_RUN: 'true', REMOTE_ENABLED: 'true', REMOTE_HOSTS: RH, REMOTE_PIN: PIN, ...env
  }, { processEnv });
  const k = fakeKakao();
  const logs = [];
  const texts = [];
  const server = createApp(config, {
    fetchImpl: async () => { throw new Error('막음'); },
    kakaoFetch: k.fetch,
    WebSocketImpl: null,
    engineTickMs: 0,
    log: (m) => logs.push(String(m)),
    ledgerFile: path.join(dir, 'data', 'positions.json'),
    envFile,
    now: () => clock.t,
    ...extra
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const keep = async (p) => { const r = await p; texts.push(r.text); return r; };
  const local = (m, p, b, headers = {}) => keep(raw(port, m, p, { Host: `127.0.0.1:${port}`, 'X-Local-Token': 'tok', ...headers }, b));
  const remote = (m, p, b, { cookie = '', login = LOGIN } = {}) => keep(raw(port, m, p, {
    Host: RH, ...(login ? { 'Tailscale-User-Login': login } : {}), ...(m === 'GET' ? {} : { Origin: ORIGIN, 'X-Requested-With': 'upbit-bot-05-live' }), ...(cookie ? { Cookie: cookie } : {})
  }, b));
  const pair = async () => {
    const s = await local('POST', '/api/remote/pair/start');
    const f = await remote('POST', '/api/remote/pair/finish', { code: s.body.code, name: '내 폰' });
    return [].concat(f.headers['set-cookie'])[0].split(';')[0];
  };
  const close = async (rm = true) => {
    await new Promise((r) => server.close(r));
    if (rm) fs.rmSync(dir, { recursive: true, force: true });
  };
  return { dir, envFile, port, server, k, logs, texts, clock, local, remote, pair, close };
}

const settle = () => new Promise((r) => setTimeout(r, 30));

test('원격: 키 저장(PIN) → 연결 → 쿠키 없는 콜백 → 전송 → 해제(PIN). 키·토큰은 어디에도 안 나온다', async () => {
  const s = await boot();
  try {
    const cookie = await s.pair();
    const st = (await s.remote('GET', '/api/notify/status', undefined, { cookie })).body;
    assert.equal(st.configured, false);
    assert.deepEqual(st.setup, { redirectUri: `${ORIGIN}/kakao/callback`, webDomain: ORIGIN, canEditKeys: true, blockedReason: '', pinRequired: true });

    const keys = { restKey: REST, clientSecret: SECRET };
    assert.equal((await s.remote('POST', '/api/notify/kakao/keys', keys)).status, 401, '등록 안 된 기기');
    assert.equal((await s.remote('POST', '/api/notify/kakao/keys', keys, { cookie })).body.code, 'pin_required');
    assert.equal((await s.remote('POST', '/api/notify/kakao/keys', { ...keys, pin: '000111' }, { cookie })).body.code, 'pin_wrong');
    assert.equal(parseEnv(fs.readFileSync(s.envFile, 'utf8')).KAKAO_REST_API_KEY, '');
    assert.equal((await s.remote('POST', '/api/notify/kakao/keys', { ...keys, pin: PIN }, { cookie })).status, 200);
    const env = fs.readFileSync(s.envFile, 'utf8');
    assert.match(env, /^# 내 설정\nLOCAL_TOKEN=tok\nMAX_ORDER_KRW=70000\n/);
    assert.equal(parseEnv(env).KAKAO_REST_API_KEY, REST);
    assert.equal(parseEnv(env).KAKAO_CLIENT_SECRET, SECRET);

    // 재시작 없이 바로 연결
    const login = await s.remote('POST', '/api/notify/kakao/login', undefined, { cookie });
    const u = new URL(login.body.url);
    assert.equal(u.searchParams.get('redirect_uri'), `${ORIGIN}/kakao/callback`);
    const state = u.searchParams.get('state');
    // 신원 없는 요청·PC 채널로는 같은 state를 쓸 수 없다
    assert.equal((await s.remote('GET', `/kakao/callback?code=CODE9&state=${state}`, undefined, { login: '' })).status, 403);
    assert.equal((await s.local('GET', `/kakao/callback?code=CODE9&state=${state}`)).status, 400);
    const cb = await s.remote('GET', `/kakao/callback?code=CODE9&state=${state}`);
    assert.equal(cb.status, 200, cb.text);
    assert.equal(s.k.token[0].redirect_uri, `${ORIGIN}/kakao/callback`);
    assert.equal(s.k.token[0].client_id, REST);
    assert.equal((await s.remote('GET', `/kakao/callback?code=CODE9&state=${state}`)).status, 400, '1회용');

    assert.equal((await s.remote('POST', '/api/notify/test', undefined, { cookie })).status, 200);
    assert.equal(s.k.memo[0].link.web_url, `${ORIGIN}/`);
    assert.equal((await s.remote('POST', '/api/notify/kakao/login', undefined, { cookie })).body.code, 'already_connected');
    assert.equal((await s.remote('POST', '/api/notify/send', { id: 'x', text: 'y' }, { cookie })).body.code, 'remote_forbidden');
    assert.equal((await s.remote('POST', '/api/notify/kakao/disconnect', {}, { cookie })).body.code, 'pin_required');
    assert.equal((await s.remote('POST', '/api/notify/kakao/disconnect', { pin: PIN }, { cookie })).status, 200);
    assert.equal((await s.remote('GET', '/api/notify/status', undefined, { cookie })).body.connected, false);

    const audit = fs.readFileSync(path.join(s.dir, 'data', 'remote-audit.log'), 'utf8');
    assert.match(audit, /kakao_keys_set/);
    const seen = s.texts.filter((t) => !t.includes('kauth.kakao.com')).concat(s.logs, audit).join('\n');
    assert.ok(!new RegExp(`${REST}|${SECRET}|AT-1|RT-1|CODE9|${PIN}`).test(seen));
    assert.ok(!s.texts.some((t) => t.includes(SECRET)));
  } finally {
    await s.close();
  }
});

test('콜백: 동의 취소·10분 만료·새 키 저장 뒤에는 연결되지 않는다', async () => {
  const s = await boot({ env: { KAKAO_REST_API_KEY: REST, KAKAO_CLIENT_SECRET: SECRET } });
  try {
    const cookie = await s.pair();
    const state = async () => new URL((await s.remote('POST', '/api/notify/kakao/login', undefined, { cookie })).body.url).searchParams.get('state');
    const denied = await s.remote('GET', `/kakao/callback?error=access_denied&state=${await state()}`);
    assert.equal(denied.status, 400);
    assert.match(denied.text, /동의를 취소/);
    const old = await state();
    s.clock.t += 11 * MIN;
    assert.equal((await s.remote('GET', `/kakao/callback?code=C&state=${old}`)).status, 400);
    const before = await state();
    assert.equal((await s.remote('POST', '/api/notify/kakao/keys', { restKey: SECRET, clientSecret: REST, pin: PIN }, { cookie })).status, 200);
    assert.equal((await s.remote('GET', `/kakao/callback?code=C&state=${before}`)).status, 400);
    assert.equal(s.k.token.length, 0);
  } finally {
    await s.close();
  }
});

test('키 저장 거절: 형식·다른 출처·주소에 넣기·실행 환경 키·PIN 없는 원격·PIN 5번·시도 횟수', async () => {
  const s = await boot();
  try {
    const bad = (restKey, clientSecret) => s.local('POST', '/api/notify/kakao/keys', { restKey, clientSecret, pin: PIN });
    assert.equal((await bad(`${REST}\nDRY_RUN=false`, SECRET)).body.code, 'key_format');
    assert.equal((await bad(REST, REST)).body.code, 'key_format');
    assert.equal((await s.local('POST', '/api/notify/kakao/keys', {}, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await s.local('POST', '/api/notify/kakao/keys?restKey=1', {})).body.code, 'key_in_query');
    assert.throws(() => setKakaoKeys(s.envFile, 'x\ny', SECRET));
    assert.doesNotMatch(fs.readFileSync(s.envFile, 'utf8'), /DRY_RUN/);
    const cookie = await s.pair();
    const codes = [];
    for (let i = 0; i < 12; i++) codes.push((await s.remote('DELETE', '/api/notify/kakao/keys', { pin: '000111' }, { cookie })).body.code);
    assert.ok(codes.includes('pin_locked'), codes.join());
    assert.equal(codes.at(-1), 'key_rate_limited');
  } finally {
    await s.close();
  }
  const e = await boot({ processEnv: { KAKAO_REST_API_KEY: REST } });
  try {
    assert.equal((await e.local('POST', '/api/notify/kakao/keys', { restKey: REST, clientSecret: SECRET, pin: PIN })).body.code, 'kakao_keys_blocked');
  } finally {
    await e.close();
  }
  const n = await boot({ env: { REMOTE_PIN: '' } });
  try {
    const cookie = await n.pair();
    assert.equal((await n.remote('POST', '/api/notify/kakao/keys', { restKey: REST, clientSecret: SECRET }, { cookie })).body.code, 'kakao_keys_blocked');
    // PIN이 없는 PC 화면은 바로 저장·삭제
    assert.equal((await n.local('POST', '/api/notify/kakao/keys', { restKey: REST, clientSecret: SECRET })).status, 200);
    assert.equal((await n.local('DELETE', '/api/notify/kakao/keys')).body.configured, false);
    assert.equal(parseEnv(fs.readFileSync(n.envFile, 'utf8')).KAKAO_CLIENT_SECRET, '');
  } finally {
    await n.close();
  }
});

test('아침 요약: 9시 10분 뒤 하루 한 번, 실패하면 10분 뒤 다시, 서버를 다시 켜도 두 번 보내지 않는다', async () => {
  const keys = { KAKAO_REST_API_KEY: REST, KAKAO_CLIENT_SECRET: SECRET };
  const clock = { t: NINE };
  const s = await boot({ env: keys, clock });
  const daily = (k) => k.memo.filter((m) => /아침 요약/.test(m.text));
  const tick = async (x) => { x.server.engine.tick(); await settle(); };
  try {
    const set2 = { ...defaultSettings2(), notify: { on: true, paper: true, alerts: false } };
    assert.equal((await s.local('POST', '/api/engine/import', { mode: 'paper', settings2: set2 })).status, 200);
    clock.t = NINE + 11 * MIN;
    await tick(s);
    assert.equal(s.k.memo.length, 0, '연결 전에는 조용히 넘어간다');
    const u = new URL((await s.local('POST', '/api/notify/kakao/login')).body.url);
    assert.equal((await s.local('GET', `/kakao/callback?code=C&state=${u.searchParams.get('state')}`)).status, 200);
    clock.t = NINE + 9 * MIN;
    await tick(s);
    assert.equal(daily(s.k).length, 0);
    clock.t = NINE + 10 * MIN;
    s.k.fail = 500;
    await tick(s);
    s.k.fail = null;
    await tick(s);
    assert.equal(daily(s.k).length, 0, '바로 다시 보내지 않는다');
    clock.t += 10 * MIN;
    await tick(s);
    clock.t += 30 * MIN;
    await tick(s);
    assert.equal(daily(s.k).length, 1);
    assert.match(daily(s.k)[0].text, /^\[05호\] \[모의\] ☀ 아침 요약\n⚠ 봇이 모두 멈춰 있어요\n/);
  } finally {
    await s.close(false);
  }
  const again = await boot({ env: keys, clock, dir: s.dir });
  try {
    again.server.engine.boot();
    await tick(again);
    assert.equal(daily(again.k).length, 0);
    clock.t = NINE + 24 * 60 * MIN + 180 * MIN;
    await tick(again);
    assert.equal(daily(again.k).length, 0, '정오가 지나면 보내지 않는다');
    clock.t = NINE + 48 * 60 * MIN + 15 * MIN;
    await tick(again);
    assert.equal(daily(again.k).length, 1);
  } finally {
    await again.close();
  }
});

test('아침 요약 문구: 어제 결과·오늘 상태·정지·손실 한도, 종목이 많아도 200자 안', () => {
  const now = NINE + 10 * MIN;
  const row = (market, o = {}) => ({ market, running: true, holding: null, unrealized: 0, day: { status: 'checking', target: 0 }, ...o });
  const sell = (market, at, pnl, kind = 'stop') => ({ market, side: 'sell', at: `2026-${at}.000+09:00`, pnl, sell: kind });
  const report = {
    mode: 'live', dryRun: false, total: { realized: -73 },
    markets: [row('KRW-BTC', { day: { status: 'ready', target: 153400000 } }), row('KRW-ETH', { day: { status: 'rest', target: 5000000 } }), row('KRW-XRP', { running: false })],
    trades: [
      sell('KRW-ETH', '12-24T09:00:05', -5100, 'day'), // 어제 산 것을 오늘 9시에 판 것
      sell('KRW-BTC', '12-23T08:59:59', 99999), // 그제의 매매
      sell('KRW-BTC', '12-23T09:00:01', 1240),
      { market: 'KRW-XRP', side: 'buy', at: '2026-12-23T10:00:00.000+09:00' }
    ]
  };
  const t = formatDailyText(report, { korean: { 'KRW-BTC': '비트코인' }, now });
  assert.equal(t, '[실거래] ☀ 아침 요약\n⚠ 1종목이 멈춰 있어요\n비트코인 어제 +1,240원 · 목표가 153,400,000원\nETH 어제 −5,100원 · 오늘 쉬는 날\nXRP 어제 안 삼 · 정지\n실현 손익 −73원\n12/24 09:10:00 KST');
  assert.match(formatDailyText({ ...report, total: { realized: 0, stoppedByMaxLoss: true } }, { now }), /⛔ 손실 한도/);
  assert.match(formatDailyText({ ...report, markets: [row('KRW-SOL', { holding: { cost: 35000 }, day: { status: 'done' } })] }, { now }), /SOL 보유 중 · 오늘 끝/);
  assert.match(formatDailyText({ ...report, markets: [row('KRW-SOL', { day: { status: 'passed' } }), row('KRW-XLM')] }, { now }), /SOL 어제 안 삼 · 오늘 안 삼\(목표가 지나감\)\nXLM 어제 안 삼 · 오늘 확인 중/);
  const many = formatDailyText({ ...report, markets: Array.from({ length: 10 }, (_, i) => row(`KRW-LONGNAME${i}`, { day: { status: 'ready', target: 123456789 } })) }, { now });
  assert.ok([...many].length <= 190);
  assert.match(many, /외 \d종목/);
  assert.equal(dailyWindow(NINE + 9 * MIN), false);
  assert.equal(dailyWindow(NINE + 10 * MIN), true);
  assert.equal(dailyWindow(NINE + 180 * MIN), false);
});

// ---------- Review(2026-12-24) ----------
test('토큰 파일은 장부와 같은 폴더에 둔다(시험이 실제 server/data의 연결을 지우지 않게)', async () => {
  const s = await boot({ env: { KAKAO_REST_API_KEY: REST, KAKAO_CLIENT_SECRET: SECRET } });
  try {
    const u = new URL((await s.local('POST', '/api/notify/kakao/login')).body.url);
    assert.equal((await s.local('GET', `/kakao/callback?code=C&state=${u.searchParams.get('state')}`)).status, 200);
    assert.ok(fs.existsSync(path.join(s.dir, 'data', 'kakao-token.json')));
  } finally {
    await s.close();
  }
});

test('PC에서 연결한 뒤 .env의 KAKAO_LINK_URL을 바꿔 다시 켜면 새 주소가 쓰인다. 옛 토큰 파일도 그대로 쓴다', async () => {
  const keys = { KAKAO_REST_API_KEY: REST, KAKAO_CLIENT_SECRET: SECRET };
  const s = await boot({ env: keys });
  try {
    const u = new URL((await s.local('POST', '/api/notify/kakao/login')).body.url);
    assert.equal((await s.local('GET', `/kakao/callback?code=C&state=${u.searchParams.get('state')}`)).status, 200);
  } finally {
    await s.close(false);
  }
  const link = `${ORIGIN}/`;
  const b = await boot({ env: { ...keys, KAKAO_LINK_URL: link }, dir: s.dir });
  try {
    assert.equal((await b.local('POST', '/api/notify/test')).status, 200);
    assert.equal(b.k.memo[0].link.web_url, link);
  } finally {
    await b.close(false);
  }
  const file = path.join(s.dir, 'data', 'kakao-token.json');
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete old.linkUrl;
  old.accessExpiresAt = 0; // 갱신을 거쳐도 된다
  fs.writeFileSync(file, JSON.stringify(old));
  const c = await boot({ env: { ...keys, KAKAO_LINK_URL: link }, dir: s.dir });
  try {
    assert.equal((await c.local('POST', '/api/notify/test')).status, 200);
    assert.equal(c.k.token[0].grant_type, 'refresh_token');
    assert.equal(c.k.memo[0].link.web_url, link);
  } finally {
    await c.close();
  }
});

test('연결 요청을 만든 휴대폰을 PC에서 해제하면 그 요청으로는 연결되지 않는다', async () => {
  const s = await boot({ env: { KAKAO_REST_API_KEY: REST, KAKAO_CLIENT_SECRET: SECRET } });
  try {
    const cookie = await s.pair();
    const u = new URL((await s.remote('POST', '/api/notify/kakao/login', undefined, { cookie })).body.url);
    assert.equal((await s.local('POST', '/api/remote/devices/revoke-all')).status, 200);
    assert.equal((await s.remote('GET', `/kakao/callback?code=C&state=${u.searchParams.get('state')}`)).status, 400);
    assert.equal(s.k.token.length, 0);
  } finally {
    await s.close();
  }
});

test('카카오 상태 확인이 예외를 던져도 엔진 주기의 나머지 일은 그대로 한다', async () => {
  let markets = 0;
  const clock = { t: NINE };
  const s = await boot({
    clock,
    extra: {
      publicFetch: async (u) => { if (String(u).includes('/market/all')) markets += 1; throw new Error('막음'); },
      kakaoImpl: { configured: true, status() { throw new Error('고장'); }, send: async () => { throw new Error('고장'); } }
    }
  });
  try {
    const set2 = { ...defaultSettings2(), notify: { on: true, paper: true, alerts: false } };
    assert.equal((await s.local('POST', '/api/engine/import', { mode: 'paper', settings2: set2 })).status, 200);
    clock.t = NINE + 5 * MIN; // 요약 시간 전: 시세 목록을 다시 받는다
    await settle();
    let n = markets;
    s.server.engine.tick();
    await settle();
    assert.ok(markets > n, '시험 전제');
    clock.t = NINE + 20 * MIN;
    n = markets;
    s.server.engine.tick();
    await settle();
    assert.ok(markets > n);
  } finally {
    await s.close();
  }
});

test('아침 요약 네 줄: 단타 BTC·ETH, 추세 BTC·ETH. 추세는 오늘 9시 판단을 적고 두 몫의 매도를 섞지 않는다', () => {
  const now = Date.UTC(2026, 11, 24, 0, 10);
  const today = Date.UTC(2026, 11, 24);
  const day = (extra) => ({ ...{ day: today, act: 'hold', why: '', lock: false, close: 1, m10: 1, m50: 1, high10: 1 }, ...extra });
  const pos = { market: 'KRW-BTC', qty: 0.001, cost: 100000, avgPrice: 1e8, enteredAt: today - 4 * 86400000 };
  const states = (t1, t2) => ({ s1: { running: true, day: { day: today, status: 'ready', target: 153400000 } }, s2: { running: true, day: { day: today, status: 'rest' } }, t1: { running: true, ...t1 }, t2: { running: true, ...t2 } });
  const sale = (slotId, sell) => ({ kind: 'sell', slotId, market: 'KRW-BTC', at: today + 5000, sell, pnl: slotId === 's1' ? 1240 : -3000, pnlPct: 0.01, price: 1, qty: 1, krw: 1, fee: 0, msg: 'x' });
  const text = (t1, t2, logs = [], o = {}) => formatDailyText(buildReport({ mode: 'live', now, slots: SLOTS, states: states(t1, t2), price: () => 102650000, logs }), { now, korean: { 'KRW-BTC': '비트코인', 'KRW-ETH': '이더리움' }, ...o });
  const t = text({ position: pos, trend: day() }, { trend: day({ act: 'rest', why: 'high10' }) });
  assert.match(t, /\n단타 비트코인 어제 안 삼 · 목표가 153,400,000원\n단타 이더리움 어제 안 삼 · 오늘 쉬는 날\n추세 비트코인 5일째 \+2\.6%\n추세 이더리움 현금 · 오늘 안 삼\n/);
  assert.ok([...t].length <= 190);
  const sold = text({ trend: day({ act: 'sell', why: 'ma10' }) }, { trend: day({ day: today - 86400000 }) }, [sale('s1', 'day'), sale('t1', 'trend')]);
  assert.match(sold, /단타 (비트코인|BTC) 어제 \+1,240원 · /);
  assert.match(sold, /추세 (비트코인|BTC) 정리 −3,000원 · 오늘 안 삼\n추세 (이더리움|ETH) 현금 · 9시 판단 전\n/);
  // 넘치면 먼저 코인 기호로 줄여 네 줄을 지킨다
  const full = text({ position: pos, trend: day() }, { trend: day({ act: 'rest', why: 'late' }) }, [sale('s1', 'day')], { max: 140 });
  assert.match(full, /추세 BTC 5일째 \+2\.6%\n추세 ETH 현금 · 오늘 못 삼\n실현/);
  assert.ok([...full].length <= 140);
});

test('아침 요약의 어제 손익: 그제 산 것의 9시 매도와 오늘의 손절은 넣지 않는다', () => {
  const today = Date.UTC(2026, 11, 24);
  const H = 3600000;
  const sale = (at, sell, pnl) => ({ kind: 'sell', market: 'KRW-BTC', at, sell, pnl, pnlPct: 0.01, price: 1, qty: 1, krw: 1, fee: 0, msg: '매도 체결' });
  const text = (logs) => formatDailyText(buildReport({ mode: 'live', now: today + H, slots: [{ id: 's1', market: 'KRW-BTC' }], states: { s1: { running: true } }, logs }), { now: today + H });
  const old = sale(today - 24 * H + 1000, 'day', 5000);
  assert.match(text([old]), /BTC 어제 안 삼/);
  assert.match(text([old, sale(today + 1000, 'day', 1240)]), /BTC 어제 \+1,240원/);
  assert.match(text([old, sale(today - 20 * H, 'stop', -900), sale(today + 600000, 'stop', -5000)]), /BTC 어제 −900원/);
});
