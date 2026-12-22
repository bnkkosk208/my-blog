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
import { validateParams, evaluate, dipBuyLine, PARAM_SPECS } from '../lib/strategies.js';
import { validateSlotDetailed, defaultSlot, defaultSettings2, safetyPctOk, addSlot, MAX_SLOTS_SERVER } from '../lib/slots.js';
import { dipPriceCheck, dipPriceBounds, dipDropFromPrice, dipPriceFromDrop, feeWarning, smallDropNote, pctCommaError } from '../ui/points.js';
import { notifyPlan } from '../ui/notify.js';
import { notifyId } from '../lib/notify-format.js';
import { createPublicClient, ORIGIN_INTERVAL_MS } from '../lib/upbit-public.js';
import { createCandleCache } from '../lib/candle-cache.js';
import { BotManager } from '../lib/bot-manager.js';
import { PaperBroker } from '../lib/brokers.js';
import { runBacktest } from '../lib/backtest.js';
import { createFileStorage } from '../server/file-storage.js';
import { createApp, loadConfig } from '../server/server.js';
import { RemoteManager } from '../ui/remote.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DAY = 86400000;
const PREV_CLOSE = 100000000;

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

// ---------- 1. 소수점 입력 경계 ----------
test('validateParams: dropPct 0.1·0.5·50 통과, 0.09·0·50.01·0.123 실패, risePct·stopPct 0.1 통과', () => {
  const base = { dropPct: 10, risePct: 5, stopPct: 30 };
  for (const v of [0.1, 0.5, 50, 1.25]) assert.equal(validateParams('dip', { ...base, dropPct: v }).ok, true, `drop ${v}`);
  for (const v of [0.09, 0, 50.01, 0.123, -1]) assert.equal(validateParams('dip', { ...base, dropPct: v }).ok, false, `drop ${v}`);
  for (const v of [0.1, 0.15, 100]) assert.equal(validateParams('dip', { ...base, risePct: v }).ok, true, `rise ${v}`);
  assert.equal(validateParams('dip', { ...base, risePct: 0.155 }).ok, false);
  assert.equal(validateParams('dip', { ...base, risePct: 100.01 }).ok, false);
  assert.equal(validateParams('dip', { ...base, stopPct: 0.1 }).ok, true);
  assert.equal(validateParams('dip', { ...base, stopPct: 0.05 }).ok, false);
  assert.match(validateParams('dip', { ...base, dropPct: 0.09 }).errors[0], /0\.1~50/);
  // 화면 범위 표시는 PARAM_SPECS를 읽는다
  assert.deepEqual(PARAM_SPECS.dip.map((s) => [s.min, s.max, s.decimals]), [[0.1, 50, 2], [0.1, 100, 2], [0.1, 50, 2]]);
});

test('기존 저장값(1·5·10·30 등)은 모두 유효 — 이전 작업 없음', () => {
  for (const dropPct of [1, 5, 10, 12.5, 50]) {
    for (const risePct of [1, 5, 10, 30]) {
      for (const stopPct of [1, 3, 30, 50]) assert.equal(validateParams('dip', { dropPct, risePct, stopPct }).ok, true);
    }
  }
  const slot = defaultSlot('s1');
  slot.safety.stopLoss = { on: true, pct: 3 };
  slot.safety.takeProfit = { on: true, pct: 5 };
  assert.deepEqual(validateSlotDetailed(slot, [slot]).safety, []);
});

test('validateSlotDetailed 안전장치 손절·익절 0.1~50 · 소수 둘째 자리', () => {
  const slot = defaultSlot('s1');
  const errs = (sl, tp) => {
    slot.safety.stopLoss = { on: true, pct: sl };
    slot.safety.takeProfit = { on: true, pct: tp };
    return validateSlotDetailed(slot, [slot]).safety;
  };
  assert.deepEqual(errs(0.1, 50), []);
  assert.deepEqual(errs(0.25, 0.15), []);
  assert.equal(errs(0.09, 5).length, 1);
  assert.match(errs(0.09, 5)[0], /손절 기준은 0\.1~50%\(소수 둘째 자리까지\)/);
  assert.equal(errs(3, 50.5).length, 1);
  assert.equal(errs(1.375, 5).length, 1);
  assert.equal(safetyPctOk(0), false);
  // 꺼져 있으면 검사하지 않는다
  slot.safety.stopLoss = { on: false, pct: 0 };
  slot.safety.takeProfit = { on: false, pct: 0 };
  assert.deepEqual(validateSlotDetailed(slot, [slot]).safety, []);
});

test('dipPriceCheck·dipPriceBounds 0.1% 하한, 매수가 ↔ 하락폭 0.5% 왕복', () => {
  const pc = 90000000;
  assert.deepEqual(dipPriceBounds(pc), { min: 45000000, max: 89910000 });
  const a = dipPriceCheck(pc, dipPriceFromDrop(pc, 0.5));
  assert.equal(a.ok, true);
  assert.equal(a.dropPct, 0.5);
  assert.equal(dipDropFromPrice(pc, 89550000), 0.5);
  assert.equal(dipPriceCheck(pc, 89910000).dropPct, 0.1);
  assert.equal(dipPriceCheck(pc, 89950000).ok, false, '0.06% 하락은 하한 밑');
});

test('feeWarning: 0.1 → 손해 문구, 0.15 → 남는 폭 문구, 0.21 → 빈 문자열 · 작은 하락폭 안내 · 쉼표 오류', () => {
  assert.match(feeWarning(0.1), /같거나 작아 익절해도 손해/);
  assert.match(feeWarning(0.05), /손해/);
  const w = feeWarning(0.15);
  assert.match(w, /약 0\.05%만 남아요/);
  assert.match(w, /왕복 수수료\(약 0\.1%\)/);
  assert.match(feeWarning(0.2), /약 0\.1%만 남아요/);
  assert.equal(feeWarning(0.21), '');
  assert.equal(feeWarning(5), '');
  assert.equal(feeWarning(NaN), '');
  assert.match(smallDropNote(0.5), /거의 매일/);
  assert.equal(smallDropNote(1), '');
  assert.match(pctCommaError('0,5'), /소수점은 \. 으로/);
  assert.equal(pctCommaError('0.5'), '');
});

function dipCandles(now, prevClose = PREV_CLOSE, n = 30) {
  const day = Math.floor(now / DAY) * DAY;
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const t = day - i * DAY;
    const c = i === 0 ? prevClose : i === 1 ? prevClose : prevClose * (1 + ((i % 5) - 2) / 100);
    out.push({ t, o: c, h: c * 1.01, l: c * 0.99, c });
  }
  return out;
}

test('evaluate·백테스트: dropPct 0.5에서 매수선 = 전일 종가 × 99.5%', () => {
  const now = Math.floor(Date.now() / DAY) * DAY + 3600000;
  const candles = dipCandles(now);
  const params = { dropPct: 0.5, risePct: 0.15, stopPct: 3 };
  const r = evaluate('dip', { candles, price: PREV_CLOSE * 0.995, now, params });
  assert.equal(r.action, 'buy');
  assert.equal(r.indicators.buyLine, dipBuyLine(PREV_CLOSE, 0.5));
  assert.equal(r.indicators.buyLine, 99500000);
  assert.equal(evaluate('dip', { candles, price: 99500001, now, params }).action, 'hold');
  const bt = runBacktest(candles.slice(0, -1), 'dip', params, { initialKrw: 1000000, feeRate: 0.0005, slippage: 0 });
  assert.ok(bt && typeof bt === 'object');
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

test('notifyPlan: 매매는 보내고, 모의 끄면 모의는 안 보냄, 경고는 설정 켰을 때만', () => {
  const e = { at: 1, mode: 'paper', kind: 'buy', market: 'KRW-BTC', slotId: 's1', price: 1, qty: 1, krw: 5000, fee: 2.5, msg: '매수 체결 (x)' };
  assert.equal(notifyPlan(e, { on: true, paper: true, alerts: false }).id, notifyId(e));
  assert.equal(notifyPlan(e, { on: true, paper: false, alerts: false }), null);
  assert.equal(notifyPlan(e, { on: false, paper: true }), null);
  assert.equal(notifyPlan({ ...e, kind: 'error' }, { on: true, paper: true, alerts: false }), null);
  assert.ok(notifyPlan({ ...e, kind: 'error' }, { on: true, paper: true, alerts: true }));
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

// 가짜 업비트(공개 시세 + 계정·주문). 캔들은 지금 시각 기준
function fakeUpbit() {
  const st = { calls: [], price: 99400000 };
  const json = (status, body, headers = {}) => ({ ok: status < 400, status, headers: { get: (h) => headers[h] ?? null }, json: async () => body });
  st.fetch = async (url, opt = {}) => {
    const u = new URL(url);
    st.calls.push(`${opt.method || 'GET'} ${u.pathname}`);
    if (u.hostname !== 'api.upbit.com') throw new Error('업비트 외 호출 금지');
    if (u.pathname === '/v1/market/all') return json(200, [{ market: 'KRW-BTC', korean_name: '비트코인', english_name: 'Bitcoin' }, { market: 'KRW-ETH', korean_name: '이더리움', english_name: 'Ethereum' }]);
    if (u.pathname.startsWith('/v1/candles/days')) {
      const now = Date.now();
      const list = dipCandles(now).reverse().map((c) => ({
        candle_date_time_utc: new Date(c.t).toISOString().slice(0, 19), opening_price: c.o, high_price: c.h, low_price: c.l, trade_price: c.c, candle_acc_trade_volume: 1
      }));
      return json(200, list, { 'Remaining-Req': 'group=candles; min=599; sec=9' });
    }
    if (u.pathname === '/v1/ticker') return json(200, (u.searchParams.get('markets') || '').split(',').map((m) => ({ market: m, trade_price: st.price, signed_change_rate: -0.006, acc_trade_price_24h: 1e9 })));
    if (u.pathname === '/v1/orders/chance') return json(200, { bid_fee: '0.0005', ask_fee: '0.0005', market: { bid: { min_total: '5000' } } });
    if (u.pathname === '/v1/accounts') return json(200, [{ currency: 'KRW', balance: '1000000', locked: '0', avg_buy_price: '0' }]);
    return json(404, { error: { name: 'not_found', message: '없음' } });
  };
  return st;
}

// 가짜 WebSocket(Node 내장 WebSocket 대신). 열리면 바로 open, push()로 시세를 보낸다
class FakeWS {
  static all = [];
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
      ws.onmessage?.({ data: JSON.stringify({ type: 'ticker', code: market, trade_price: price, signed_change_rate: -0.006, acc_trade_price_24h: 1e9, timestamp: Date.now() }) });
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
    MAX_ORDER_KRW: '50000', DAILY_MAX_ORDERS: '10', ALLOWED_MARKETS: 'KRW-BTC', ALLOWED_PAGES_ORIGIN: pagesOrigin
  });
  const logs = [];
  const server = createApp(config, {
    fetchImpl: upbit.fetch,
    publicFetch: upbit.fetch,
    WebSocketImpl: FakeWS,
    engineTickMs: 0,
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

function browserSettings({ dropPct = 0.5, notify = { on: true, paper: true, alerts: false } } = {}) {
  const s = defaultSettings2();
  s.slots[0].params.dip = { dropPct, risePct: 5, stopPct: 30 };
  s.notify = notify;
  return s;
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

test('서버 엔진(모의): import → 실행 → 가격 틱으로 매수 → 로그 seq 증가 → 카톡 1회 → export가 브라우저 형식', async () => {
  FakeWS.all = [];
  const t = await bootServer();
  try {
    const h0 = await t.call('GET', '/health', undefined, { token: '' });
    assert.deepEqual(h0.body.engine, { owner: 'none', mode: 'paper' });
    assert.ok(h0.body.features.includes('engine'));
    const s0 = await t.call('GET', '/api/engine/state');
    assert.equal(s0.body.owner, 'none');

    const settings2 = browserSettings();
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

    await until(() => FakeWS.all.some((w) => w.readyState === 1 && w.sent.length));
    FakeWS.push('KRW-BTC', 99400000); // −0.6% < −0.5% 매수선
    await until(() => t.engine.manager.get('s1').state.position);
    const st = await t.call('GET', `/api/engine/state?since=${seq0}`);
    assert.ok(st.body.seq > seq0, 'seq 증가');
    assert.ok(st.body.logs.some((l) => l.kind === 'buy' && l.seq > seq0));
    assert.equal(st.body.logsAll, undefined);
    assert.equal(st.body.tickers['KRW-BTC'].price, 99400000);
    assert.ok(st.body.balance.krw < 1000000000, "예전 100만 원 계좌는 10억으로 채워진 뒤 매수");
    assert.equal(st.body.slots.s1.state.position.buys, 1);
    // 계좌 요약에 쓰는 값(브라우저와 같은 계산) — 매입금액 = 원가
    assert.ok(st.body.account.dailyCount.count >= 1);

    // 서버가 직접 카톡 1회, 같은 체결은 다시 안 보냄
    await until(() => t.kakao.sent.length === 1);
    const buyLog = st.body.logs.find((l) => l.kind === 'buy');
    const { seq: _s, ...entry } = buyLog;
    assert.equal(t.kakao.sent[0].id, notifyId(entry));
    assert.match(t.kakao.sent[0].text, /\[모의\] ▲매수 체결 · 비트코인\(BTC\)/);
    FakeWS.push('KRW-BTC', 99300000);
    await sleep(1100);
    FakeWS.push('KRW-BTC', 99200000);
    await sleep(50);
    assert.equal(t.kakao.sent.length, 1, '보유 중 추가 신호 없음 → 추가 알림 없음');

    // export: 브라우저 localStorage와 같은 키·형식
    const ex = await t.call('GET', '/api/engine/export');
    const d = ex.body.data;
    assert.equal(d.settings2.version, 2);
    assert.equal(d.bot2.paper.version, 2);
    assert.ok(d.bot2.paper.slots.s1.position.qty > 0);
    assert.ok(d.paper.krw < 1000000000);
    assert.ok(Array.isArray(d.logs.paper) && d.logs.paper[0].mode === 'paper');

    // 실행 중 다시 import → 409, 실행 중 슬롯 설정 변경 → 400, 정지 슬롯 추가는 OK
    const again = await t.call('POST', '/api/engine/import', { mode: 'paper', settings2 });
    assert.equal(again.status, 409);
    const changed = structuredClone(st.body.settings2);
    changed.slots[0].params.dip.risePct = 7;
    const put = await t.call('PUT', '/api/engine/settings', { settings2: changed });
    assert.equal(put.status, 400);
    assert.equal(put.body.code, 'running_slot');
    const add = await t.call('POST', '/api/engine/slots', {});
    assert.equal(add.status, 200);
    assert.equal(add.body.slot.market, 'KRW-ETH');
    const del = await t.call('DELETE', `/api/engine/slots/${add.body.slot.id}`);
    assert.equal(del.status, 200);
    const delHeld = await t.call('DELETE', '/api/engine/slots/s1');
    assert.equal(delHeld.status, 400);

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

    const order = { market: 'KRW-BTC', side: 'bid', ord_type: 'price', price: '10000', identifier: 'b-1' };
    // owner none: 브라우저 주문은 기존대로(DRY-RUN)
    assert.equal((await t.call('POST', '/api/orders', order)).status, 200);
    const imp = await t.call('POST', '/api/engine/import', { mode: 'paper', settings2: browserSettings() });
    assert.equal(imp.status, 200);
    const blocked = await t.call('POST', '/api/orders', { ...order, identifier: 'b-2' });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.code, 'engine_owner');
    // 서버 엔진 키가 있으면 기존 검증 그대로(허용 마켓)
    const viaEngine = await t.call('POST', '/api/orders', { ...order, market: 'KRW-ETH', identifier: 'b-3' }, { headers: { 'X-Engine-Key': t.engine.engineKey } });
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
  await a.call('POST', '/api/engine/import', { mode: 'paper', settings2: browserSettings({ dropPct: 2 }), resume: ['s1'] });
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

test('실거래 서버 실행: 진입 확인(armed) 필요 · DRY-RUN 매수는 기존 /api/orders 경로 · 재시작하면 정지+armed 초기화', async () => {
  FakeWS.all = [];
  const dir = tmpDir();
  const a = await bootServer({ dir, keys: true, dryRun: true });
  const s2 = browserSettings();
  s2.slots[0].invest = { type: 'fixed', amount: 10000, ratio: 50 };
  // 진입 확인 문구 없이 실거래 시작 요청 → 거부
  const noPhrase = await a.call('POST', '/api/engine/import', { mode: 'live', settings2: s2, resume: ['s1'] });
  assert.equal(noPhrase.status, 403);
  assert.equal(noPhrase.body.code, 'not_armed');
  assert.equal(a.engine.owner, 'none');
  const imp = await a.call('POST', '/api/engine/import', { mode: 'live', settings2: s2, resume: ['s1'], confirmPhrase: '실거래 시작' });
  assert.equal(imp.status, 200, JSON.stringify(imp.body));
  assert.deepEqual(imp.body.results, [{ id: 's1', ok: true }]);
  assert.equal(a.engine.armed, true);
  await until(() => FakeWS.all.some((w) => w.readyState === 1 && w.sent.length));
  FakeWS.push('KRW-BTC', 99400000);
  await until(() => a.engine.manager.get('s1').state.position, 5000);
  const pos = a.engine.manager.get('s1').state.position;
  assert.equal(pos.dryRun, true);
  const ledger = await a.call('GET', '/api/positions');
  assert.ok(Number(ledger.body.dry['KRW-BTC']) > 0, '서버 장부(DRY-RUN)에 기록 — 기존 검사 경로');
  assert.ok(a.upbit.calls.every((c) => c !== 'POST /v1/orders'), 'DRY-RUN이라 업비트 주문 없음');
  await a.close({ keep: true });

  FakeWS.all = [];
  const b = await bootServer({ dir, keys: true, dryRun: true });
  try {
    await b.engine.boot();
    assert.equal(b.engine.owner, 'server');
    assert.equal(b.engine.mode, 'live');
    assert.equal(b.engine.manager.get('s1').running, false, '실거래는 자동 재개 안 함');
    assert.equal(b.engine.armed, false);
    assert.deepEqual(b.engine.restored, ['s1']);
    assert.ok(b.engine.manager.get('s1').state.position, '보유분은 그대로');
    const st = await b.call('GET', '/api/engine/state');
    assert.deepEqual(st.body.restored, ['s1']);
    assert.match(st.body.restoredWhy, /실거래 진입 확인/);
    const no = await b.call('POST', '/api/engine/start', { ids: ['s1'] });
    assert.equal(no.status, 403);
    const yes = await b.call('POST', '/api/engine/start', { ids: ['s1'], confirmPhrase: '실거래 시작' });
    assert.equal(yes.status, 200);
    assert.equal(b.engine.manager.get('s1').running, true);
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
  const prices = {};
  const client = createPublicClient({ fetchImpl: upbit.fetch, minIntervalMs: 0 });
  const cache = createCandleCache({ fetchCandles: (unit, market, opts) => client.getCandles(unit, market, 200, undefined, opts) });
  const settings = browserSettings();
  const mem = {};
  const broker = new PaperBroker({ load: () => null, save: (a) => { mem.paper = a; }, getPrice: (m) => prices[m], slippage: 0, initialKrw: 1000000000 });
  const bm = new BotManager({ mode: 'paper', broker, getCandles: (u, m, o) => cache.get(u, m, o), getPrice: (m) => prices[m], load: () => null, save: () => {}, getAccountSettings: () => settings.account, allowPartial: false });
  bm.sync(settings.slots);
  await bm.start('s1');
  prices['KRW-BTC'] = 99400000;
  bm.onPrice('KRW-BTC');
  await until(() => bm.get('s1').state.position);
  const local = bm.get('s1').state.position;

  const t = await bootServer({ upbit });
  try {
    await t.call('POST', '/api/engine/import', { mode: 'paper', settings2: browserSettings(), resume: ['s1'] });
    await until(() => FakeWS.all.some((w) => w.readyState === 1 && w.sent.length));
    FakeWS.push('KRW-BTC', 99400000);
    await until(() => t.engine.manager.get('s1').state.position);
    const remote = t.engine.manager.get('s1').state.position;
    for (const k of ['qty', 'avgPrice', 'cost', 'buys', 'market']) assert.equal(remote[k], local[k], k);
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

test('서버 실행 종목 수: API로 10개까지 추가·11번째 거부, import·PUT 11개 거부, 10개 import 통과', async () => {
  FakeWS.all = [];
  const t = await bootServer();
  try {
    const imp = await t.call('POST', '/api/engine/import', { mode: 'paper', settings2: browserSettings() });
    assert.equal(imp.status, 200);
    for (let i = 2; i <= 10; i++) {
      const a = await t.call('POST', '/api/engine/slots', {});
      assert.equal(a.status, 200, `${i}번째 추가`);
    }
    const st = await t.call('GET', '/api/engine/state');
    assert.equal(st.body.settings2.slots.length, 10);
    const a11 = await t.call('POST', '/api/engine/slots', {});
    assert.equal(a11.status, 400);
    assert.match(a11.body.message || a11.body.error || JSON.stringify(a11.body), /최대 10개/);

    const eleven = structuredClone(st.body.settings2);
    eleven.slots.push(defaultSlot('s99', 'KRW-ETC'));
    const put = await t.call('PUT', '/api/engine/settings', { settings2: eleven });
    assert.equal(put.status, 400);
    assert.match(JSON.stringify(put.body), /1~10개/);
    const ok10 = await t.call('PUT', '/api/engine/settings', { settings2: st.body.settings2 });
    assert.equal(ok10.status, 200);
    assert.equal(ok10.body.settings2.slots.length, 10);

    const imp11 = await t.call('POST', '/api/engine/import', { mode: 'paper', settings2: eleven, force: true });
    assert.equal(imp11.status, 400);
    const ten = defaultSettings2();
    for (let i = 1; i < MAX_SLOTS_SERVER; i++) addSlot(ten, { max: MAX_SLOTS_SERVER });
    const imp10 = await t.call('POST', '/api/engine/import', { mode: 'paper', settings2: ten, force: true });
    assert.equal(imp10.status, 200);
    assert.equal((await t.call('GET', '/api/engine/state')).body.settings2.slots.length, 10);

    // v2.7: 브라우저도 10개까지라 10개면 브라우저로 되돌리기 허용
    const rel = await t.call('POST', '/api/engine/release');
    assert.equal(rel.status, 200, JSON.stringify(rel.body));
  } finally {
    await t.close();
  }
});

test('v2.12 모드별 종목 목록(서버): 실거래로 바꾸면 새 목록, 모의로 돌아오면 원래 목록 · 옛 모드 목록 PUT은 409', async () => {
  FakeWS.all = [];
  const t = await bootServer({ keys: true, dryRun: true });
  try {
    const s2 = browserSettings();
    addSlot(s2, { market: 'KRW-ETH', max: 10 });
    const imp = await t.call('POST', '/api/engine/import', { mode: 'paper', settings2: s2, resume: [] });
    assert.equal(imp.status, 200, JSON.stringify(imp.body));
    let st = await t.call('GET', '/api/engine/state');
    assert.deepEqual(st.body.settings2.slots.map((s) => s.market), ['KRW-BTC', 'KRW-ETH']);
    assert.equal(st.body.settings2.slotsMode, 'paper');
    const paperIds = st.body.settings2.slots.map((s) => s.id);
    const stale = structuredClone(st.body.settings2);
    let r = await t.call('POST', '/api/engine/mode', { mode: 'live', confirmPhrase: '실거래 시작' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    st = await t.call('GET', '/api/engine/state');
    assert.equal(st.body.settings2.slotsMode, 'live');
    assert.equal(st.body.settings2.slots.length, 1, '실거래는 기본 종목 하나로 시작');
    assert.ok(!paperIds.includes(st.body.settings2.slots[0].id), '새 ID');
    assert.deepEqual(st.body.settings2.parked.slots.map((s) => s.id), paperIds);
    r = await t.call('PUT', '/api/engine/settings', { settings2: stale });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'mode_changed');
    r = await t.call('POST', '/api/engine/mode', { mode: 'paper' });
    assert.equal(r.status, 200);
    st = await t.call('GET', '/api/engine/state');
    assert.deepEqual(st.body.settings2.slots.map((s) => s.id), paperIds, '모의 목록 복원');
    assert.equal(st.body.settings2.parked.mode, 'live');
  } finally {
    await t.close();
  }
});
