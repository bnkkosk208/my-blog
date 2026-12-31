// v2.5 백테스트 이동 · 소수점 입력 · 백그라운드(서버 실행) 테스트. 업비트·카카오는 가짜(실제 네트워크 없음)
// 실행: node --test tests/bg.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { validateSlot, validateAccount, defaultSettings2 } from '../lib/slots.js';
import { notifyPlan } from '../ui/notify.js';
import { notifyId } from '../lib/notify-format.js';
import { createPublicClient, ORIGIN_INTERVAL_MS } from '../lib/upbit-public.js';
import { createCandleCache } from '../lib/candle-cache.js';
import { createPriceBook } from '../lib/price-book.js';
import { BotManager } from '../lib/bot-manager.js';
import { PaperBroker } from '../lib/brokers.js';
import { createFileStorage } from '../server/file-storage.js';
import { createApp, loadConfig } from '../server/server.js';
import { RemoteManager } from '../ui/remote.js';
import { dayBars, HOUR, DAY } from './helpers.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OPEN = 100000000;
const TARGET = 104000000;

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'upbit-bot-bg-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('시간 초과');
    await sleep(10);
  }
}

// ---------- 1. 입력 경계 ----------
test('종목·계좌 설정의 경계값', () => {
  const slot = (safety) => validateSlot({ ...defaultSettings2().slots[0], safety: { maxOrderPaper: 0, maxOrderLive: 500000, ...safety } }).length;
  assert.deepEqual([slot({}), slot({ maxOrderPaper: -1 }), slot({ maxOrderPaper: NaN }), slot({ maxOrderPaper: Infinity }), slot({ maxOrderLive: 5000 }), slot({ maxOrderLive: 4999 }), slot({ maxOrderLive: 0 }), slot({ maxOrderLive: NaN })], [0, 1, 1, 1, 0, 1, 1, 1]);
  const acc = (o, slippage = 0.05) => validateAccount({ account: { ...defaultSettings2().account, ...o }, slippage }).length;
  for (const [key, min, max] of [['dailyMaxOrders', 1, 30], ['maxLossPct', 1, 50]]) {
    assert.deepEqual([min, max, min - 1, max + 1, NaN, String(max)].map((v) => acc({ [key]: v })).slice(0, 5), [0, 0, 1, 1, 1], key);
  }
  assert.deepEqual([acc({ dailyMaxOrders: 1.5 }), acc({ dailyLossLimit: { on: true, pct: 0 } }), acc({ dailyLossLimit: { on: true, pct: 50 } }), acc({}, 0.5), acc({}, 0.6), acc({}, -0.1)], [1, 1, 0, 0, 1, 1]);
});

// ---------- 2. 화면 정적 검사 ----------
test('탭 2개(로그·설정, v2.6 봇 탭 제거), 백테스트는 설정 패널 맨 위 접기 절(처음 닫힘), 버튼 id 유지', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const tabs = [...html.matchAll(/role="tab" id="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(tabs, ['tab-log', 'tab-settings']);
  assert.ok(!html.includes('panel-backtest'));
  const settings = html.slice(html.indexOf('id="panel-settings"'));
  // v2.10: 서버 화면에서만 보이는 "업비트 키"(처음엔 hidden)가 맨 위, 그다음 백테스트 접기
  const firstChild = settings.slice(settings.indexOf('>') + 1).replace(/^\s*<!--[\s\S]*?-->/, '').trim();
  assert.ok(firstChild.startsWith('<details class="set-sec" id="sec-keys" hidden>'), '설정 탭 맨 위가 업비트 키(숨김 시작)');
  const afterKeys = firstChild.slice(firstChild.indexOf('</details>') + '</details>'.length).trim();
  assert.ok(afterKeys.startsWith('<details class="bt-section" id="bt-section">'), '그다음이 백테스트 접기');
  assert.ok(!/<details[^>]*id="bt-section"[^>]*\bopen\b/.test(html), '처음엔 닫힘');
  for (const id of ['backtest-btn', 'backtest-error', 'backtest-result', 'bt-slot-name']) assert.ok(settings.includes(`id="${id}"`), id);
  assert.ok(settings.includes('id="run-where"'));
});

// ---------- 3. 파일 저장소 ----------
test('파일 storage: 저장·읽기·원자적 쓰기·묶음 쓰기·깨진 파일 보관', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'data', 'engine.json');
  const s = createFileStorage(file, { minIntervalMs: 50 });
  assert.equal(s.getItem('a'), null);
  s.setItem('a', '1');
  s.setItem('b', '{"x":2}');
  assert.equal(fs.existsSync(file), false, '바로 쓰지 않고 묶는다');
  s.flush();
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(raw, { version: 1, items: { a: '1', b: '{"x":2}' } });
  assert.equal(fs.existsSync(`${file}.tmp`), false, '임시 파일이 남지 않음');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  s.removeItem('a');
  await sleep(120);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).items.a, undefined, '묶음 쓰기가 나중에 반영');
  const again = createFileStorage(file);
  assert.equal(again.getItem('b'), '{"x":2}');
  assert.equal(again.length, 1);
  assert.equal(again.key(0), 'b');
  fs.writeFileSync(file, '{깨진');
  const logs = [];
  const broken = createFileStorage(file, { log: (m) => logs.push(m) });
  assert.equal(broken.broken, true);
  assert.equal(broken.length, 0);
  assert.ok(fs.readdirSync(path.dirname(file)).some((f) => f.startsWith('engine.json.bad-')));
  assert.equal(logs.length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Remaining-Req group=origin이면 서버 클라이언트 간격이 10.5초로 올라간다', async () => {
  let warned = 0;
  const mk = (group) => createPublicClient({
    fetchImpl: async () => ({ ok: true, status: 200, headers: { get: (h) => (h === 'Remaining-Req' ? `group=${group}; min=59; sec=9` : null) }, json: async () => [] }),
    minIntervalMs: 0,
    originGuard: true,
    onOriginLimit: () => { warned += 1; }
  });
  const c = mk('ticker');
  await c.getTickers(['KRW-BTC']);
  assert.equal(c.minIntervalMs, 0, 'Origin 한도가 아니면 그대로');
  const o = mk('origin');
  await o.getTickers(['KRW-BTC']);
  assert.equal(o.minIntervalMs, ORIGIN_INTERVAL_MS);
  assert.equal(warned, 1);
});

test('notifyPlan: 산 것과 직접 판 것·일부 매도는 체결 내역을, 다 판 손절과 9시 매도는 알림 하나를 보낸다. 모의 끄면 모의는 안 보냄, 오류는 설정 켰을 때만', () => {
  const e = { at: 1, mode: 'paper', kind: 'sell', sell: 'manual', market: 'KRW-BTC', slotId: 's1', price: 1, qty: 1, krw: 5000, fee: 2.5, msg: '매도 체결 (x)' };
  const buy = { ...e, kind: 'buy', sell: undefined };
  const on = { on: true, paper: true, alerts: false };
  assert.equal(notifyPlan(buy, on).id, notifyId(buy));
  assert.equal(notifyPlan(e, on).id, notifyId(e));
  assert.ok(notifyPlan({ ...e, kind: 'info', notice: 'keep', trade: 't', pnl: 1, pnlPct: 0.1 }, on), '하루 더');
  for (const sell of ['stop', 'day']) {
    assert.equal(notifyPlan({ ...e, sell }, on), null, `${sell}: 바로 뒤 알림 하나로`);
    assert.ok(notifyPlan({ ...e, sell, part: true }, on), `${sell}: 일부만 팔리면 체결 내역`);
    assert.ok(notifyPlan({ ...e, kind: 'info', notice: sell, trade: 't', pnl: 1, pnlPct: 0.1 }, on));
  }
  assert.equal(notifyPlan(e, { ...on, paper: false }), null);
  assert.equal(notifyPlan(e, { ...on, on: false }), null);
  assert.equal(notifyPlan({ ...e, kind: 'error' }, on), null);
  assert.ok(notifyPlan({ ...e, kind: 'error' }, { ...on, alerts: true }));
});

// ---------- 4. 서버 엔진 ----------
function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

// 가짜 업비트(공개 시세 + 계정·주문). 시계는 오늘 낮 12시 30분(KST)에서 시작한다
function fakeUpbit() {
  const st = { calls: [], price: OPEN, clock: Math.floor(Date.now() / DAY) * DAY + 3.5 * HOUR };
  const json = (status, body, headers = {}) => ({ ok: status < 400, status, headers: { get: (h) => headers[h] ?? null }, json: async () => body });
  st.fetch = async (url, opt = {}) => {
    const u = new URL(url);
    st.calls.push(`${opt.method || 'GET'} ${u.pathname}`);
    if (u.hostname !== 'api.upbit.com') throw new Error('업비트 외 호출 금지');
    if (u.pathname === '/v1/market/all') return json(200, [{ market: 'KRW-BTC', korean_name: '비트코인', english_name: 'Bitcoin' }, { market: 'KRW-ETH', korean_name: '이더리움', english_name: 'Ethereum' }]);
    if (u.pathname.startsWith('/v1/candles/')) {
      const day = Math.floor(st.clock / DAY) * DAY;
      const list = dayBars(day).reverse().map((c) => ({
        candle_date_time_utc: new Date(c.t).toISOString().slice(0, 19), opening_price: c.o * 1000, high_price: c.h * 1000, low_price: c.l * 1000, trade_price: c.c * 1000, candle_acc_trade_volume: 1
      }));
      return json(200, list, { 'Remaining-Req': 'group=candles; min=599; sec=9' });
    }
    if (u.pathname === '/v1/ticker') return json(200, (u.searchParams.get('markets') || '').split(',').map((m) => ({ market: m, trade_price: st.price, timestamp: st.clock, signed_change_rate: -0.006, acc_trade_price_24h: 1e9 })));
    if (u.pathname === '/v1/orders/chance') return json(200, { bid_fee: '0.0005', ask_fee: '0.0005', market: { bid: { min_total: '5000' } } });
    if (u.pathname === '/v1/accounts') return json(200, [{ currency: 'KRW', balance: '1000000', locked: '0', avg_buy_price: '0' }]);
    return json(404, { error: { name: 'not_found', message: '없음' } });
  };
  return st;
}

// 가짜 WebSocket(Node 내장 WebSocket 대신). 열리면 바로 open, push()로 시세를 보낸다
class FakeWS {
  static all = [];
  static clock = 0;
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    FakeWS.all.push(this);
    setTimeout(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.onopen?.();
    }, 0);
  }
  send(m) { this.sent.push(m); }
  close() { this.readyState = 3; }
  static push(market, price) {
    for (const ws of FakeWS.all) {
      if (ws.readyState !== 1) continue;
      ws.onmessage?.({ data: JSON.stringify({ type: 'ticker', code: market, trade_price: price, signed_change_rate: -0.006, acc_trade_price_24h: 1e9, timestamp: FakeWS.clock }) });
    }
  }
}

function fakeKakao() {
  const sent = [];
  return { sent, configured: true, send: async (p) => { sent.push(p); return { ok: true }; } };
}

async function bootServer({ dir = tmpDir(), keys = false, dryRun = true, pagesOrigin = '', upbit = fakeUpbit(), kakao = fakeKakao() } = {}) {
  const port = await freePort();
  const config = loadConfig({
    PORT: String(port), LOCAL_TOKEN: 'tok', DRY_RUN: String(dryRun),
    UPBIT_ACCESS_KEY: keys ? 'FAKE-A' : '', UPBIT_SECRET_KEY: keys ? 'FAKE-S' : '',
    MAX_ORDER_KRW: '50000', DAILY_MAX_ORDERS: '200', ALLOWED_MARKETS: 'KRW-BTC', ALLOWED_PAGES_ORIGIN: pagesOrigin
  });
  const logs = [];
  const server = createApp(config, {
    fetchImpl: upbit.fetch,
    publicFetch: upbit.fetch,
    WebSocketImpl: FakeWS,
    engineTickMs: 0,
    now: () => upbit.clock,
    kakaoImpl: kakao,
    log: (m) => logs.push(m),
    ledgerFile: path.join(dir, 'data', 'positions.json'),
    kakaoTokenFile: path.join(dir, 'data', 'kakao-token.json'),
    pollMs: 1,
    pollMax: 5
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, p, body, { token = 'tok', headers = {} } = {}) => {
    const r = await fetch(base + p, {
      method,
      headers: { ...(token ? { 'X-Local-Token': token } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { json = null; }
    return { status: r.status, body: json };
  };
  const close = async ({ keep = false } = {}) => {
    await new Promise((r) => server.close(r));
    if (!keep) fs.rmSync(dir, { recursive: true, force: true });
  };
  return { server, engine: server.engine, port, base, call, close, dir, upbit, kakao, logs, config };
}

function browserSettings({ notify = { on: true, paper: true, alerts: false } } = {}) {
  const s = defaultSettings2();
  s.notify = notify;
  return s;
}
/** ms 뒤의 시세를 보내고 서버 엔진의 1초 주기 일을 한 번 한다 */
function push(t, price, ms = 1000) {
  t.upbit.clock += ms;
  FakeWS.clock = t.upbit.clock;
  FakeWS.push('KRW-BTC', price);
  t.engine.tick();
}
/** 서버 엔진이 오늘 목표가를 확인할 때까지 */
async function ready(t) {
  await until(() => FakeWS.all.some((w) => w.readyState === 1 && w.sent.length));
  await until(() => { push(t, OPEN); return t.engine.manager.get('s1').state.day.status === 'ready'; });
}
/** 확인을 마치고 목표가에 닿게 한다 */
async function touch(t) {
  await ready(t);
  push(t, TARGET);
}

// 헤더에 Origin을 직접 넣어 보낸다(fetch는 Origin을 바꾸지 못할 수 있어 http.request 사용)
function rawRequest(port, method, p, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (r) => {
      let d = '';
      r.on('data', (c) => { d += c; });
      r.on('end', () => resolve({ status: r.statusCode, body: d ? JSON.parse(d) : null }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('서버 엔진(모의): import → 실행 → 목표가에서 매수 → 로그 seq 증가 → 매수와 손절 카톡 1회씩 → export가 브라우저 형식', async () => {
  FakeWS.all = [];
  const t = await bootServer();
  try {
    const h0 = await t.call('GET', '/health', undefined, { token: '' });
    assert.deepEqual(h0.body.engine, { owner: 'none', mode: 'paper' });
    assert.ok(h0.body.features.includes('engine'));
    const s0 = await t.call('GET', '/api/engine/state');
    assert.equal(s0.body.owner, 'none');

    // 아침 요약은 꺼 둔다: 오전 9:10~12:00에 시험을 돌리면 요약 카톡이 섞인다
    const settings2 = browserSettings({ notify: { on: true, paper: true, alerts: false, daily: false } });
    const imp = await t.call('POST', '/api/engine/import', {
      mode: 'paper',
      settings2,
      bot2: { paper: { version: 2, slots: {}, account: { dailyCount: { date: '', count: 0 }, dailyPnl: { date: '', pnl: 0, base: 0 }, buyHalt: null }, wasRunning: [] }, live: null },
      paper: { krw: 1000000, coins: {}, initialKrw: 1000000, createdAt: 1 },
      logs: { paper: [{ at: 1, mode: 'paper', kind: 'info', market: '', msg: '브라우저 로그' }], live: [] },
      resume: ['s1']
    });
    assert.equal(imp.status, 200, JSON.stringify(imp.body));
    assert.deepEqual(imp.body.results, [{ id: 's1', ok: true }]);
    assert.equal(t.engine.owner, 'server');
    const h1 = await t.call('GET', '/health', undefined, { token: '' });
    assert.equal(h1.body.engine.owner, 'server');

    // 처음 상태: since 없음 → 저장된 로그 전체(브라우저 로그 포함)
    const first = await t.call('GET', '/api/engine/state');
    assert.ok(first.body.logsAll.paper.some((l) => l.msg === '브라우저 로그'));
    assert.equal(first.body.slots.s1.running, true);
    const seq0 = first.body.seq;

    await touch(t);
    await until(() => t.engine.manager.get('s1').state.position);
    const st = await t.call('GET', `/api/engine/state?since=${seq0}`);
    assert.ok(st.body.seq > seq0, 'seq 증가');
    assert.ok(st.body.logs.some((l) => l.kind === 'buy' && l.seq > seq0));
    assert.equal(st.body.logsAll, undefined);
    assert.equal(st.body.tickers['KRW-BTC'].price, TARGET);
    assert.ok(Math.abs(st.body.balance.krw - 750000) < 2, '단타 몫(100만 원의 반)의 반만 쓴다');
    assert.ok(Math.abs(st.body.slots.s1.state.position.cost - 250000) < 2);
    assert.ok(st.body.account.dailyCount.count >= 1);
    // 다음 화면이 쓰는 값: 그날의 상태는 state에, 예상 금액은 plan에
    const { day } = st.body.slots.s1.state;
    assert.deepEqual([day.status, day.why, day.open, day.target], ['done', 'bought', OPEN, TARGET]);
    assert.deepEqual([st.body.slots.s1.plan.total, st.body.slots.s1.plan.share, st.body.account.share.swing.krw], [500000, 250000, 250000]);

    await until(() => t.kakao.sent.length === 1);
    await sleep(50);
    assert.equal(t.kakao.sent.length, 1);
    assert.match(t.kakao.sent[0].text, /\[모의\] 매수\(목표가 도달\) · 단타 비트코인\(BTC\)[\s\S]*손절가 98,8[\d,]+원 · 내일 오전 9시에 팔지 정해요/);

    // export: 브라우저 localStorage와 같은 키·형식
    const ex = await t.call('GET', '/api/engine/export');
    const d = ex.body.data;
    assert.equal(d.settings2.version, 2);
    assert.equal(d.bot2.paper.version, 2);
    assert.ok(d.bot2.paper.slots.s1.position.qty > 0);
    assert.ok(d.paper.krw < 1000000);
    assert.ok(Array.isArray(d.logs.paper) && d.logs.paper[0].mode === 'paper');

    // 실행 중 다시 import → 409, 실행 중 종목의 설정 변경 → 400, 종목 추가·삭제와 직접 매수는 없다
    const again = await t.call('POST', '/api/engine/import', { mode: 'paper', settings2 });
    assert.equal(again.status, 409);
    const changed = structuredClone(st.body.settings2);
    changed.slots[0].safety.maxOrderPaper = 7000;
    const put = await t.call('PUT', '/api/engine/settings', { settings2: changed });
    assert.equal(put.status, 400);
    assert.equal(put.body.code, 'running_slot');
    for (const [method, p] of [['POST', '/api/engine/slots'], ['DELETE', '/api/engine/slots/s1']]) {
      assert.equal((await t.call(method, p, { id: 's1', krw: 6000 })).status, 404, p);
    }

    // 손절: 서버가 직접 카톡 1회
    push(t, OPEN * 0.98);
    await until(() => !t.engine.manager.get('s1').state.position);
    await until(() => t.kakao.sent.length === 2);
    const sellLog = (await t.call('GET', `/api/engine/state?since=${seq0}`)).body.logs.find((l) => l.kind === 'sell');
    assert.equal(sellLog.sell, 'stop');
    assert.match(t.kakao.sent[1].id, /^paper:s1:KRW-BTC:stop:/);
    assert.match(t.kakao.sent[1].text, /\[모의\] 손절 · 단타 비트코인\(BTC\)\n−[\d,]+원\(−\d\.\d%\)\n오늘은 다시 사지 않아요/);
    await sleep(50);
    assert.equal(t.kakao.sent.length, 2);

    // requestId: 같은 조작을 두 번 보내도 한 번만
    const r1 = t.call('POST', '/api/engine/stop', { ids: ['s1'], requestId: 'r-1' });
    const r2 = t.call('POST', '/api/engine/stop', { ids: ['s1'], requestId: 'r-1' });
    assert.equal((await r1).status, 200);
    assert.equal((await r2).status, 200);
    assert.equal(t.engine.manager.get('s1').running, false);

    // 되돌리기: 정지 + 전체 데이터 + owner none
    await t.call('POST', '/api/engine/start', { ids: ['s1'] });
    const rel = await t.call('POST', '/api/engine/release');
    assert.equal(rel.status, 200);
    assert.equal(rel.body.owner, 'none');
    assert.deepEqual(rel.body.data.bot2.paper.wasRunning, ['s1'], '브라우저 재개 배너용');
    assert.equal(rel.body.data.bot2.paper.slots.s1.running, false);
    assert.equal(t.engine.owner, 'none');
    assert.equal((await t.call('POST', '/api/engine/start', { ids: ['s1'] })).status, 409);
  } finally {
    await t.close();
  }
});

test('보안: /api/engine/* 토큰 없음 401, 블로그 출처 403, 서버 실행 중 /api/orders는 X-Engine-Key만', async () => {
  FakeWS.all = [];
  const t = await bootServer({ keys: true, pagesOrigin: 'https://me.github.io' });
  try {
    assert.equal((await t.call('GET', '/api/engine/state', undefined, { token: '' })).status, 401);
    const pages = await rawRequest(t.port, 'GET', '/api/engine/state', { 'X-Local-Token': 'tok', Origin: 'https://me.github.io', Host: `127.0.0.1:${t.port}` });
    assert.equal(pages.status, 403, '블로그 출처는 엔진 조작 불가');
    const same = await rawRequest(t.port, 'GET', '/api/engine/state', { 'X-Local-Token': 'tok', Origin: `http://127.0.0.1:${t.port}`, Host: `127.0.0.1:${t.port}` });
    assert.equal(same.status, 200);

    const order = { slot: 's1', market: 'KRW-BTC', side: 'bid', ord_type: 'price', price: '10000', identifier: 'b-1' };
    // owner none: 브라우저 주문은 기존대로(DRY-RUN)
    assert.equal((await t.call('POST', '/api/orders', order)).status, 200);
    const imp = await t.call('POST', '/api/engine/import', { mode: 'paper', settings2: browserSettings() });
    assert.equal(imp.status, 200);
    const blocked = await t.call('POST', '/api/orders', { ...order, identifier: 'b-2' });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.code, 'engine_owner');
    // 서버 엔진 키가 있으면 기존 검증 그대로(허용 마켓)
    const viaEngine = await t.call('POST', '/api/orders', { ...order, slot: 's2', market: 'KRW-ETH', identifier: 'b-3' }, { headers: { 'X-Engine-Key': t.engine.engineKey } });
    assert.equal(viaEngine.status, 400);
    assert.equal(viaEngine.body.code, 'market_not_allowed');
    const okEngine = await t.call('POST', '/api/orders', { ...order, identifier: 'b-4' }, { headers: { 'X-Engine-Key': t.engine.engineKey } });
    assert.equal(okEngine.status, 200);
    assert.equal(okEngine.body.dryRun, true);
    // 응답에 키·토큰이 없다
    const st = await t.call('GET', '/api/engine/state');
    const text = JSON.stringify(st.body);
    for (const secret of ['FAKE-S', 'FAKE-A', t.engine.engineKey]) assert.ok(!text.includes(secret));
  } finally {
    await t.close();
  }
});

test('서버 재시작: 모의는 자동 재개, 저장 파일에서 상태 복원', async () => {
  FakeWS.all = [];
  const dir = tmpDir();
  const a = await bootServer({ dir });
  await a.call('POST', '/api/engine/import', { mode: 'paper', settings2: browserSettings(), resume: ['s1'] });
  assert.equal(a.engine.manager.get('s1').running, true);
  await a.close({ keep: true });
  assert.ok(fs.existsSync(path.join(dir, 'data', 'engine.json')));

  FakeWS.all = [];
  const b = await bootServer({ dir });
  try {
    assert.equal(b.engine.owner, 'server');
    const r = await b.engine.boot();
    assert.deepEqual(r.resumed, ['s1']);
    assert.equal(b.engine.manager.get('s1').running, true);
    const st = await b.call('GET', '/api/engine/state');
    assert.ok(st.body.logsAll.paper.some((l) => /서버 재시작/.test(l.msg)));
  } finally {
    await b.close();
  }
});

test('실거래 서버 실행: 진입 확인(armed) 필요 · DRY-RUN 매수는 기존 /api/orders 경로 · 재시작하면 파는 것만 이어 가고 armed 초기화', async () => {
  FakeWS.all = [];
  const dir = tmpDir();
  const a = await bootServer({ dir, keys: true, dryRun: true });
  const s2 = browserSettings();
  // 진입 확인 문구 없이 실거래 시작 요청 → 거부
  const noPhrase = await a.call('POST', '/api/engine/import', { mode: 'live', settings2: s2, resume: ['s1'] });
  assert.equal(noPhrase.status, 403);
  assert.equal(noPhrase.body.code, 'not_armed');
  assert.equal(a.engine.owner, 'none');
  const imp = await a.call('POST', '/api/engine/import', { mode: 'live', settings2: s2, resume: ['s1'], confirmPhrase: '실거래 시작' });
  assert.equal(imp.status, 200, JSON.stringify(imp.body));
  assert.deepEqual(imp.body.results, [{ id: 's1', ok: true }]);
  assert.equal(a.engine.armed, true);
  await touch(a);
  await until(() => a.engine.manager.get('s1').state.position, 5000);
  const pos = a.engine.manager.get('s1').state.position;
  assert.equal(pos.dryRun, true);
  const ledger = await a.call('GET', '/api/positions');
  assert.ok(Number(ledger.body.dry.s1) > 0, '서버 장부(DRY-RUN)에 기록 — 기존 검사 경로');
  assert.ok(a.upbit.calls.every((c) => c !== 'POST /v1/orders'), 'DRY-RUN이라 업비트 주문 없음');
  await a.close({ keep: true });

  FakeWS.all = [];
  const b = await bootServer({ dir, keys: true, dryRun: true });
  try {
    await b.engine.boot();
    assert.equal(b.engine.owner, 'server');
    assert.equal(b.engine.mode, 'live');
    assert.deepEqual([b.engine.manager.get('s1').running, b.engine.manager.get('s1').state.sellOnly], [true, 'check'], '파는 것만 이어 간다(확인 전)');
    assert.equal(b.engine.armed, false);
    assert.ok(b.engine.manager.get('s1').state.position, '보유분은 그대로');
    const st = await b.call('GET', '/api/engine/state');
    assert.equal(st.body.slots.s1.state.sellOnly, 'check', '화면도 같은 상태를 받는다');
    const no = await b.call('POST', '/api/engine/start', { ids: ['s1'] });
    assert.equal(no.status, 403);
    const yes = await b.call('POST', '/api/engine/start', { ids: ['s1'], confirmPhrase: '실거래 시작' });
    assert.equal(yes.status, 200);
    assert.deepEqual([b.engine.manager.get('s1').running, b.engine.manager.get('s1').state.sellOnly], [true, '']);
    // 실거래 매도는 무장 없이도 가능(위험을 줄이는 방향)
    const halt = await b.call('POST', '/api/engine/halt');
    assert.equal(halt.status, 200);
    assert.equal(b.engine.manager.get('s1').running, false);
  } finally {
    await b.close();
  }
});

test('같은 가짜 시세면 브라우저 엔진과 서버 엔진의 주문 결과가 같다', async () => {
  FakeWS.all = [];
  const upbit = fakeUpbit();
  // 브라우저 방식: 같은 lib로 매니저를 만든다(localStorage 대신 메모리)
  const now = () => upbit.clock;
  const at0 = upbit.clock;
  const client = createPublicClient({ fetchImpl: upbit.fetch, minIntervalMs: 0 });
  const cache = createCandleCache({ fetchCandles: (unit, market, opts) => client.getCandles(unit, market, 200, undefined, opts), now });
  const settings = browserSettings();
  const quotes = createPriceBook({ now });
  const broker = new PaperBroker({ load: () => null, save: () => {}, getPrice: (m) => quotes.freshPrice(m), slippage: settings.slippage / 100, initialKrw: 1000000, now });
  const bm = new BotManager({ mode: 'paper', broker, getCandles: (u, m, o) => cache.get(u, m, o), quotes, load: () => null, save: () => {}, getAccountSettings: () => settings.account });
  bm.sync(settings.slots);
  await bm.start('s1');
  const tick = (price) => {
    upbit.clock += 1000;
    quotes.note({ market: 'KRW-BTC', price, sentAt: upbit.clock });
    bm.onPrice('KRW-BTC');
    bm.heartbeat();
  };
  await until(() => { tick(OPEN); return bm.get('s1').state.day.status === 'ready'; });
  tick(TARGET);
  await until(() => bm.get('s1').state.position);
  const local = bm.get('s1').state.position;

  upbit.clock = at0;
  const t = await bootServer({ upbit });
  try {
    await t.call('POST', '/api/engine/import', { mode: 'paper', settings2: browserSettings(), paper: { krw: 1000000, coins: {}, initialKrw: 1000000, createdAt: 1 }, resume: ['s1'] });
    await touch(t);
    await until(() => t.engine.manager.get('s1').state.position);
    const remote = t.engine.manager.get('s1').state.position;
    for (const k of ['qty', 'avgPrice', 'cost', 'market']) assert.equal(remote[k], local[k], k);
    assert.equal((await broker.getBalance()).krw, (await t.engine.manager.broker.getBalance()).krw);
  } finally {
    await t.close();
  }
});

test('Review: 원격 보기 탭이 기억한 실거래 확인 문구는 서버가 다시 켜지면(bootId 변경) 버린다', () => {
  const m = new RemoteManager({ call: async () => ({ ok: false }), getSettings: () => defaultSettings2(), setTimer: () => 0, clearTimer: () => {} });
  const st = (bootId) => ({ owner: 'server', mode: 'live', bootId, seq: 1, slots: {}, armed: false });
  m.apply(st('a'));
  m.confirmPhrase = '실거래 시작';
  m.apply({ ...st('a'), armed: true });
  assert.equal(m.confirmPhrase, '실거래 시작');
  m.apply(st('b'));
  assert.equal(m.confirmPhrase, '');
});

test('봇은 늘 정해진 넷: 종목을 더 넣거나 바꾸거나 다른 규칙을 적어 보내도 네 봇과 1회 최대만 남는다', async () => {
  FakeWS.all = [];
  const t = await bootServer();
  try {
    const odd = browserSettings();
    odd.slots[1] = { ...odd.slots[1], market: 'KRW-XRP', strategyId: 'dip', params: { stopPct: 50 } };
    odd.slots.push({ ...odd.slots[0], id: 's9', market: 'KRW-DOGE' });
    odd.slots[0].safety.maxOrderPaper = 30000;
    const imp = await t.call('POST', '/api/engine/import', { mode: 'paper', settings2: odd, resume: ['s1', 's9'] });
    assert.deepEqual(imp.body.results, [{ id: 's1', ok: true }]);
    const want = [{ id: 's1', market: 'KRW-BTC', safety: { maxOrderPaper: 30000, maxOrderLive: 500000 } }, { id: 's2', market: 'KRW-ETH', safety: { maxOrderPaper: 0, maxOrderLive: 500000 } },
      { id: 't1', market: 'KRW-BTC', safety: { maxOrderPaper: 0, maxOrderLive: 500000 } }, { id: 't2', market: 'KRW-ETH', safety: { maxOrderPaper: 0, maxOrderLive: 500000 } }];
    assert.deepEqual((await t.call('GET', '/api/engine/state')).body.settings2.slots, want);
    const put = await t.call('PUT', '/api/engine/settings', { settings2: { ...odd, slots: odd.slots.slice(0, 1) } });
    assert.deepEqual([put.status, put.body.settings2.slots], [200, want]);
    assert.equal((await t.call('POST', '/api/engine/release')).status, 200);
  } finally {
    await t.close();
  }
});

test('모드 전환(서버): 모의와 실거래의 보유는 따로 두고, 돌아오면 그대로다. 실거래로 바꾸려면 확인이 필요하다', async () => {
  FakeWS.all = [];
  const t = await bootServer({ keys: true, dryRun: true });
  try {
    await t.call('POST', '/api/engine/import', { mode: 'paper', settings2: browserSettings(), resume: ['s1'] });
    await touch(t);
    await until(() => t.engine.manager.get('s1').state.position);
    const pos = structuredClone(t.engine.manager.get('s1').state.position);
    await t.call('POST', '/api/engine/stop', { all: true });
    assert.equal((await t.call('POST', '/api/engine/mode', { mode: 'live' })).status, 403);
    assert.equal((await t.call('POST', '/api/engine/mode', { mode: 'live', confirmPhrase: '실거래 시작' })).status, 200);
    let st = (await t.call('GET', '/api/engine/state')).body;
    assert.deepEqual([st.mode, st.slots.s1.state.position, st.slots.s1.running, st.account.share.swing], ['live', null, false, null]);
    assert.equal((await t.call('POST', '/api/engine/mode', { mode: 'paper' })).status, 200);
    st = (await t.call('GET', '/api/engine/state')).body;
    assert.deepEqual([st.mode, st.slots.s1.state.position, st.slots.s1.running], ['paper', pos, false]);
  } finally {
    await t.close();
  }
});

test('손실 한도 해제(서버): 옮겨 와도 한도 상태가 이어지고 시작은 되지만 사지 않는다. 풀면 다음 날부터 산다', async () => {
  FakeWS.all = [];
  const t = await bootServer({ keys: true });
  try {
    const live = { version: 2, slots: {}, account: { guard: { realized: -100000, base: 0, joined: ['s1'], basis: { s1: 100000 }, tripped: { at: 1, reason: '전체 손실 한도 −20%' } } }, wasRunning: [] };
    const imp = await t.call('POST', '/api/engine/import', { mode: 'live', settings2: browserSettings(), bot2: { paper: null, live }, confirmPhrase: '실거래 시작' });
    assert.equal(imp.status, 200, JSON.stringify(imp.body));
    assert.ok((await t.call('GET', '/api/engine/state')).body.account.guard.tripped, '화면이 받는 상태에 남는다');
    const start = await t.call('POST', '/api/engine/start', { ids: ['s1'], confirmPhrase: '실거래 시작' });
    assert.equal(start.body.results[0].ok, true, '파는 일은 해야 하므로 시작은 된다');
    const s1 = () => t.engine.manager.get('s1').state;
    await touch(t);
    await until(() => s1().day.status === 'passed');
    assert.deepEqual([s1().day.why, s1().position], ['blocked', null]);
    assert.equal((await t.call('POST', '/api/engine/guard/release')).status, 200);
    assert.equal((await t.call('GET', '/api/engine/state')).body.account.guard.tripped, null);
    assert.equal((await t.call('POST', '/api/engine/guard/release')).status, 409);
    push(t, TARGET);
    await sleep(30);
    assert.equal(s1().position, null, '푼 날에 늦게 따라 사지 않는다');
    push(t, OPEN, DAY);
    await touch(t);
    await until(() => s1().position);
    assert.ok(t.upbit.calls.every((c) => c !== 'POST /v1/orders'));
  } finally {
    await t.close();
  }
});
