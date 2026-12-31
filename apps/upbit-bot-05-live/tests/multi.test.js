// v2 여러 종목 동시 매매(spec-multi 9.1) 테스트. 가짜 시계·가짜 fetch·가짜 웹소켓(실제 네트워크 없음)
// 실행: node --test tests/multi.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicClient, createPriceFeed, candleKey } from '../lib/upbit-public.js';
import { createStore } from '../lib/store.js';
import { LiveBroker } from '../lib/brokers.js';
import { AccountLimits, computeAccountSummary } from '../lib/bot-manager.js';
import { createCandleCache } from '../lib/candle-cache.js';
import { normalizeSettings2, SETTINGS_KEY, defaultSettings2, loadSlotsSettings } from '../lib/slots.js';
import { kstDateKey } from '../lib/candles.js';
import { bench, fakeLive, settle, BTC, ETH, TARGET, OPEN, T0 as NOON } from './helpers.js';

const H = 3600 * 1000;
const D = 24 * H;
const T0 = Date.UTC(2026, 10, 9); // 2026-11-09 00:00 UTC = KST 09:00
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const ok200 = (body) => ({ status: 200, ok: true, headers: { get: () => null }, json: async () => body });

// 가짜 시계 시세 클라이언트: 실제로 보낸 요청(fetch)의 시각·주소를 기록
function fakeClient({ onFetch } = {}) {
  let t = 0;
  const sent = [];
  const fetchImpl = async (url) => {
    sent.push({ t, url: decodeURIComponent(url) });
    if (onFetch) onFetch(url, sent.length);
    return ok200(url.includes('/ticker') ? [] : []);
  };
  const client = createPublicClient({ fetchImpl, minIntervalMs: 10500, now: () => t, sleep: async (ms) => { t += ms; } });
  return { client, sent, now: () => t };
}

// ---------- 1~3. 요청 큐 ----------
test('9.1-1 요청 간격(회귀): 우선순위가 섞인 요청 3건 + reserve() → 실제 전송·연결 시각 차가 모두 10,500ms 이상', async () => {
  const times = [];
  const { client, sent, now } = fakeClient();
  await Promise.all([
    client.getCandles('days', 'KRW-BTC', 200, undefined, { priority: 2 }),
    client.getCandles('minutes/60', 'KRW-ETH', 200, undefined, { priority: 1 }),
    client.reserve().then(() => times.push(now())),
    client.getTickers(['KRW-BTC', 'KRW-ETH'])
  ]);
  const all = [...sent.map((x) => x.t), ...times].sort((a, b) => a - b);
  assert.equal(all.length, 4);
  for (let i = 1; i < all.length; i++) assert.ok(all[i] - all[i - 1] >= 10500, `간격 ${all[i] - all[i - 1]}ms`);
});

test('9.1-2 우선순위: P2 2건 대기 중 P1 1건이 들어오면 P1이 먼저 나간다', async () => {
  const { client, sent } = fakeClient();
  await Promise.all([
    client.getCandles('days', 'KRW-XRP', 200, undefined, { priority: 1 }), // 이미 진행 중인 1건
    client.getCandles('days', 'KRW-BTC', 200, undefined, { priority: 2 }),
    client.getMarkets(),
    client.getCandles('minutes/60', 'KRW-ETH', 200, undefined, { priority: 1 })
  ]);
  const order = sent.map((x) => (x.url.includes('KRW-XRP') ? 'first' : x.url.includes('KRW-ETH') ? 'P1' : 'P2'));
  assert.deepEqual(order, ['first', 'P1', 'P2', 'P2']);
});

test('9.1-2 공정성: P0 폴링이 계속 들어와도 P1이 2칸마다 1번 이상 나간다', async () => {
  let polls = 0;
  let client;
  const sentKinds = [];
  ({ client } = fakeClient({
    onFetch: (url) => {
      const kind = url.includes('/ticker') ? 'P0' : 'P1';
      sentKinds.push(kind);
      // 폴링은 끝날 때마다 다음 폴링을 다시 줄에 넣는다(다른 키로)
      if (kind === 'P0' && polls < 6) {
        polls += 1;
        client.getTickers([`KRW-P${polls}`]);
      }
    }
  }));
  const done = Promise.all([
    client.getTickers(['KRW-P0']),
    client.getCandles('minutes/15', 'KRW-A', 200, undefined, { priority: 1 }),
    client.getCandles('minutes/15', 'KRW-B', 200, undefined, { priority: 1 }),
    client.getCandles('minutes/15', 'KRW-C', 200, undefined, { priority: 1 })
  ]);
  await done;
  await wait(5);
  const lastP1 = sentKinds.lastIndexOf('P1');
  // 첫 칸(P1이 들어오기 전에 나간 폴링) 다음부터 마지막 P1까지 P0가 두 번 연속 나가지 않는다
  for (let i = 2; i <= lastP1; i++) assert.ok(!(sentKinds[i] === 'P0' && sentKinds[i - 1] === 'P0'), sentKinds.join(','));
  assert.equal(sentKinds.filter((k) => k === 'P1').length, 3);
});

test('9.1-2 먼저 들어온 P0(연결 reserve)는 기존처럼 먼저 나간다 — 페이지 로드 순서: 캔들(P1) → 연결(P0) → 마켓 목록(P2)', async () => {
  const marks = [];
  const { client, sent, now } = fakeClient();
  await Promise.all([
    client.getCandles('days', 'KRW-BTC', 200, undefined, { priority: 1 }),
    client.reserve().then(() => marks.push({ t: now(), url: 'reserve' })),
    client.getMarkets()
  ]);
  const order = [...sent, ...marks].sort((a, b) => a.t - b.t).map((x) => (x.url === 'reserve' ? 'ws' : x.url.includes('/market/all') ? 'markets' : 'candles'));
  assert.deepEqual(order, ['candles', 'ws', 'markets']);
});

test('9.1-3 중복 제거: 같은 캔들 요청 2건 → fetch 1회, 두 호출 모두 같은 결과 · queueInfo 순번', async () => {
  let t = 0;
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return ok200([{ candle_date_time_utc: '2026-11-09T00:00:00', opening_price: 1, high_price: 1, low_price: 1, trade_price: 1 }]); };
  const client = createPublicClient({ fetchImpl, minIntervalMs: 10500, now: () => t, sleep: async (ms) => { t += ms; } });
  const a = client.getCandles('days', 'KRW-ETH', 200, undefined, { priority: 2 });
  const b = client.getCandles('days', 'KRW-BTC', 200, undefined, { priority: 2 });
  const c = client.getCandles('days', 'KRW-BTC', 200, undefined, { priority: 1 });
  const info = client.queueInfo(candleKey('days', 'KRW-BTC'));
  assert.equal(info.position, 1, '진행 중 1건 뒤 첫 번째');
  assert.ok(info.waiting >= 2);
  const [, rb, rc] = await Promise.all([a, b, c]);
  assert.equal(calls, 2);
  assert.deepEqual(rb, rc);
});

test('캔들 캐시: 진행 중 요청 공유, 신선하면 재요청 없음, 새 봉이 아직 없으면 15초 뒤 재요청', async () => {
  let now = T0 + D + 3 * H;
  let calls = 0;
  const list = [{ t: T0, c: 1 }, { t: T0 + D, c: 2 }];
  const cache = createCandleCache({ now: () => now, fetchCandles: async () => { calls += 1; return list; } });
  await Promise.all([cache.get('days', 'KRW-BTC'), cache.get('days', 'KRW-BTC')]);
  assert.equal(calls, 1);
  await cache.get('days', 'KRW-BTC');
  assert.equal(calls, 1, '다음 마감 전에는 캐시');
  now = T0 + 2 * D + 4000; // 새 일봉 마감 후: 다시 받는다
  await cache.get('days', 'KRW-BTC');
  assert.equal(calls, 2);
  // 업비트가 새 봉을 아직 안 만들었으면(응답 마지막이 어제 봉) 다음 마감까지 기다리지 않고 15초 뒤 다시 받는다
  now += 14000;
  await cache.get('days', 'KRW-BTC');
  assert.equal(calls, 2);
  now += 1000;
  await cache.get('days', 'KRW-BTC');
  assert.equal(calls, 3);
});

// ---------- 5~7. 피드 ----------
class RecWS {
  static all = [];
  constructor() { this.sent = []; this.readyState = 0; RecWS.all.push(this); setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 1); }
  send(m) { if (m !== 'PING') this.sent.push(JSON.parse(m)); }
  close() { this.readyState = 3; }
}
const codesOf = (msg) => msg.find((x) => x.type === 'ticker').codes;
const row = (m, p) => ({ market: m, trade_price: p, signed_change_rate: 0, signed_change_price: 0, change: 'EVEN', acc_trade_price_24h: 0 });

test('9.1-5 피드 다중 구독: 연결 1개, 코드 추가는 같은 소켓에 재전송 1회, 같은 집합은 전송 없음, 집합 밖 코드는 무시', async () => {
  RecWS.all = [];
  let reserves = 0;
  const client = { getTickers: async () => [], reserve: async () => { reserves += 1; } };
  const got = [];
  const feed = createPriceFeed({ client, WebSocketImpl: RecWS, onTicker: (t) => got.push(t.market), pollMs: 1000, resubscribeMs: 10 });
  feed.setMarkets(['KRW-ETH', 'KRW-BTC']);
  await wait(20);
  assert.equal(RecWS.all.length, 1);
  const ws = RecWS.all[0];
  assert.equal(ws.sent.length, 1);
  assert.deepEqual(codesOf(ws.sent[0]), ['KRW-BTC', 'KRW-ETH']);
  feed.setMarkets(['KRW-BTC', 'KRW-ETH', 'KRW-XRP']);
  await wait(30);
  assert.equal(RecWS.all.length, 1, '새 연결 없음');
  assert.equal(ws.sent.length, 2);
  assert.deepEqual(codesOf(ws.sent[1]), ['KRW-BTC', 'KRW-ETH', 'KRW-XRP']);
  feed.setMarkets(['KRW-XRP', 'KRW-ETH', 'KRW-BTC']);
  await wait(30);
  assert.equal(ws.sent.length, 2, '같은 집합이면 보내지 않음');
  ws.onmessage({ data: JSON.stringify({ type: 'ticker', code: 'KRW-DOGE', trade_price: 1 }) });
  ws.onmessage({ data: JSON.stringify({ type: 'ticker', code: 'KRW-ETH', trade_price: 2 }) });
  feed.close();
  assert.deepEqual(got, ['KRW-ETH']);
  assert.equal(reserves, 1, '연결은 1번만 줄을 섰다');
});

class ClosingWS {
  constructor() { this.readyState = 0; setTimeout(() => { this.readyState = 3; this.onclose?.({ code: 1006 }); }, 1); }
  send() {}
  close() {}
}

test('9.1-6 폴링 1건: 웹소켓 실패 시 /ticker?markets=KRW-BTC,KRW-ETH 1건으로 두 종목, 간격 10.5초 이상', async () => {
  let t = 0;
  const sent = [];
  const fetchImpl = async (url) => { sent.push({ t, url: decodeURIComponent(url) }); return ok200([row('KRW-BTC', 100), row('KRW-ETH', 50)]); };
  const client = createPublicClient({ fetchImpl, minIntervalMs: 10500, now: () => t, sleep: async (ms) => { t += ms; } });
  const got = [];
  const feed = createPriceFeed({ client, WebSocketImpl: ClosingWS, onTicker: (x) => got.push([x.market, x.price]), pollMs: 5 });
  feed.setMarkets(['KRW-BTC', 'KRW-ETH']);
  await wait(80);
  feed.close();
  const tick = sent.filter((x) => x.url.includes('/ticker'));
  assert.ok(tick.length >= 2);
  assert.ok(tick.every((x) => x.url.endsWith('/ticker?markets=KRW-BTC,KRW-ETH')), tick.map((x) => x.url).join(' '));
  assert.deepEqual(got.slice(0, 2), [['KRW-BTC', 100], ['KRW-ETH', 50]]);
  for (let i = 1; i < tick.length; i++) assert.ok(tick[i].t - tick[i - 1].t >= 10500);
});

test('9.1-7 재연결: 끊겼다 다시 붙으면 onopen에서 슬롯 마켓 전부를 1회 구독(연결은 reserve 경유)', async () => {
  RecWS.all = [];
  let reserves = 0;
  const client = { getTickers: async () => [], reserve: async () => { reserves += 1; } };
  const feed = createPriceFeed({ client, WebSocketImpl: RecWS, onTicker: () => {}, pollMs: 1000, resubscribeMs: 10 });
  feed.setMarkets(['KRW-BTC', 'KRW-ETH', 'KRW-XRP']);
  await wait(15);
  RecWS.all[0].readyState = 3;
  RecWS.all[0].onclose({ code: 1006 });
  feed.reconnectNow();
  await wait(15);
  feed.close();
  assert.equal(RecWS.all.length, 2);
  assert.equal(RecWS.all[1].sent.length, 1);
  assert.deepEqual(codesOf(RecWS.all[1].sent[0]), ['KRW-BTC', 'KRW-ETH', 'KRW-XRP']);
  assert.ok(reserves >= 2);
});

test('9.1-7 재연결 reserve(P0)와 대기 중인 P1 캔들은 번갈아 나간다', async () => {
  const marks = [];
  const { client, sent, now } = fakeClient();
  await Promise.all([
    client.getCandles('minutes/15', 'KRW-A', 200, undefined, { priority: 1 }),
    client.getCandles('minutes/15', 'KRW-B', 200, undefined, { priority: 1 }),
    client.getCandles('minutes/15', 'KRW-C', 200, undefined, { priority: 1 }),
    client.reserve().then(() => marks.push({ t: now(), url: 'ws' }))
  ]);
  const order = [...sent, ...marks].sort((a, b) => a.t - b.t).map((x) => (x.url === 'ws' ? 'ws' : 'c'));
  assert.deepEqual(order, ['c', 'ws', 'c', 'c']);
});

// ---------- 매니저 ----------
const hold = (b, id, o = {}) => {
  b.st(id).position = { market: b.settings.slots.find((x) => x.id === id).market, qty: 1, avgPrice: OPEN, enteredAt: b.now, cost: 100050, dryRun: false, exit: null, sold: null, ...o };
  b.broker.account.coins[b.st(id).position.market.split('-')[1]] = { qty: 1, avgPrice: OPEN };
};

test('9.1-4 하루 봉 429: 그 종목만 30초 뒤 다시 받고 다른 종목은 계속 / 418(일시 차단): 5분 쉬고 다시, 보유 종목은 손절까지 한다', async () => {
  const b = bench();
  const real = b.bars;
  let calls = 0;
  let err = Object.assign(new Error('제한'), { status: 429 });
  b.bars = (day, market) => {
    if (market === BTC) { calls += 1; if (err) throw err; }
    return real(day, market);
  };
  await b.start();
  assert.deepEqual([b.m.runningCount, b.day('s1').status, b.day('s2').status], [2, 'checking', 'ready']);
  await b.tick(OPEN, ETH);
  await b.tick(TARGET, ETH);
  assert.ok(b.pos('s2'), '다른 종목은 산다');
  const n = calls;
  await b.beat(20000);
  assert.equal(calls, n, '30초 전에는 다시 묻지 않는다');
  await b.beat(11000);
  assert.equal(calls, n + 1);
  err = Object.assign(new Error('차단'), { status: 418 });
  await b.beat(20000);
  await b.beat(20000);
  const m = calls;
  await b.beat(20000);
  await b.beat(20000);
  assert.deepEqual([b.m.runningCount, calls, b.day('s1').status], [2, m, 'checking'], '멈추지 않고, 바로 다시 묻지도 않는다');
  await b.tick(TARGET * 0.94, ETH);
  assert.deepEqual([b.pos('s2'), b.st('s2').last.kind], [null, 'stop']);
});

test('9.1-8 두 종목이 함께 목표가에 닿아도 저마다의 몫만 쓰고, 원화가 음수가 되지 않는다', async () => {
  const b = bench({ krw: 150000 });
  await b.start();
  b.now += 1000;
  b.quote(BTC, TARGET);
  b.quote(ETH, TARGET);
  await settle(b.m);
  await settle(b.m);
  for (const id of ['s1', 's2']) assert.ok(b.pos(id).cost <= 75000 && b.pos(id).cost > 74998, String(b.pos(id).cost));
  const krw = b.cash();
  assert.ok(krw >= 0 && krw < 4, `잔고 ${krw}`);
});

test('9.1-9 주문 직렬화(실거래 가짜 서버): 두 종목 동시 매수 → 겹치지 않고 순서대로 2건, 저마다 새로 조회한 잔고로 계산, identifier에 종목 ID', async () => {
  let krw = 400000; // 단타 몫은 그 반
  let b = null;
  const calls = [];
  const orders = {};
  const coins = {};
  let n = 0;
  let open = 0;
  const fetchImpl = async (url, opt = {}) => {
    const path = url.replace(/^.*?\/api/, '/api');
    calls.push(`${opt.method} ${path.split('?')[0]}`);
    const json = (x) => ({ ok: true, status: 200, json: async () => x });
    if (path.startsWith('/api/accounts')) return json([{ currency: 'KRW', balance: String(krw), locked: '0' }, ...Object.entries(coins).map(([currency, q]) => ({ currency, balance: String(q), locked: '0', avg_buy_price: '0' }))]);
    if (path.startsWith('/api/chance')) return json({ bid_fee: '0.0005', ask_fee: '0.0005', market: { bid: { min_total: 5000 } } });
    if (path.startsWith('/api/positions')) return json({ live: {}, dry: {} });
    if (opt.method === 'POST') {
      open += 1;
      assert.equal(open, 1, '앞 주문이 끝난 뒤에 나간다');
      const body = JSON.parse(opt.body);
      n += 1;
      orders[`u${n}`] = body;
      return json({ uuid: `u${n}`, identifier: body.identifier });
    }
    const o = orders[new URL(url, 'http://x').searchParams.get('uuid')];
    const funds = Number(o.price);
    krw -= funds * 1.0005;
    coins[o.market.split('-')[1]] = funds / TARGET;
    open -= 1;
    return json({ state: 'done', side: 'bid', executed_volume: String(funds / TARGET), paid_fee: String(funds * 0.0005), trades: [{ funds: String(funds), volume: String(funds / TARGET) }] });
  };
  const broker = new LiveBroker({ baseUrl: 'http://127.0.0.1:8787', getToken: () => 't', fetchImpl, sleep: async () => {}, botId: 'upbitbot05' });
  b = bench({ mode: 'live', broker });
  await b.start();
  await b.beat();
  calls.length = 0;
  b.now += 1000;
  b.quote(BTC, TARGET);
  b.quote(ETH, TARGET);
  for (let i = 0; i < 5; i++) await settle(b.m);
  assert.deepEqual(b.logs.filter((l) => l.kind === 'error').map((l) => l.msg), []);
  assert.deepEqual(['s1', 's2'].map((id) => Math.round(b.pos(id).cost)), [100000, 100000]);
  assert.deepEqual(calls.filter((c) => /accounts|orders$/.test(c)), ['GET /api/accounts', 'POST /api/orders', 'GET /api/accounts', 'POST /api/orders']);
  assert.match(orders.u1.identifier, /^upbitbot05-s1-\d+-[a-z0-9]+$/);
  assert.match(orders.u2.identifier, /^upbitbot05-s2-\d+-[a-z0-9]+$/);
  assert.match(orders.u1.identifier, /^[A-Za-z0-9_.:-]{1,100}$/, '서버 IDENT_RE 통과');
});

// ---------- 10~11. 계좌 한도 ----------
test('9.1-10 계좌 합산 횟수: max 10·보유 1·7회 → 산다, 8회 → 사지 않고 전 종목 새 매수만 쉼(정지 안 함)·매도 계속, 자정 뒤 저절로 해제', async () => {
  const run = async (count) => {
    const b = bench({ krw: 400000, account: { dailyMaxOrders: 10 } });
    await b.start();
    hold(b, 's2');
    b.m.limits.state.dailyCount.count = count;
    await b.tick(TARGET);
    return b;
  };
  assert.ok((await run(7)).pos('s1'), '7+1+2=10');
  const b = await run(8);
  assert.equal(b.pos('s1'), null, '매수 거부');
  assert.ok(b.m.limits.halted, 'buyHalt 기록');
  assert.ok(['s1', 's2'].every((id) => b.e(id).running && b.st(id).exitOnly), '멈추지 않고 새 매수만 쉼');
  assert.ok(b.logs.some((l) => l.msg.includes('오늘은 새 매수를 하지 않아요')));
  assert.equal(b.day('s1').status, 'passed');
  b.m.limits.state.dailyCount.count = 10;
  await b.tick(OPEN * 0.95, ETH);
  assert.equal(b.pos('s2'), null, '한도와 무관하게 손절');
  assert.equal(b.e('s2').running, true, '다 판 뒤에도 계속 실행');
  b.m.stop('s1');
  await b.m.start('s1');
  assert.equal(b.st('s1').exitOnly, true, '한도에 닿은 날 시작해도 새 매수는 쉼');
  await b.go(NOON + 11.6 * H); // KST 자정 지남
  assert.deepEqual([b.m.limits.halted, b.m.limits.count], [null, 0]);
  assert.ok(['s1', 's2'].every((id) => b.e(id).running && !b.st(id).exitOnly), '저절로 풀림');
  assert.equal(b.fills('buy').length, 0, '풀려도 그날 뒤늦게 사지 않는다');
});

test('9.1-11 계좌 하루 손실 한도: 기준 1,000,000 · 5% → 두 종목의 손실을 더해 −50,000에 닿으면 새 매수만 쉰다', async () => {
  const b = bench({ krw: 400000, account: { dailyLossLimit: { on: true, pct: 5 }, maxLossPct: 50 } });
  await b.start();
  hold(b, 's1', { avgPrice: 101000, cost: 120050 });
  hold(b, 's2', { avgPrice: 101000, cost: 120050 });
  const lim = b.m.limits;
  lim.state.dailyPnl.base = 1000000;
  await b.tick(95000);
  assert.equal(lim.halted, null, '첫 손실만으로는 아직');
  assert.equal(Math.round(lim.state.dailyPnl.pnl), Math.round(95000 * 0.9995 - 120050));
  await b.tick(95000, ETH);
  assert.match(lim.halted.reason, /손실 한도/);
  assert.equal(b.m.runningCount, 2, '정지하지 않음');
  assert.ok(['s1', 's2'].every((id) => b.st(id).exitOnly), '새 매수만 쉼');
});

test('AccountLimits: 기준 금액 = 그날 첫 매수 직전 KRW + 봇 포지션 원가 합(한 번만)', () => {
  const now = T0;
  const lim = new AccountLimits({ getSettings: () => ({ dailyMaxOrders: 20 }), now: () => now, positionsCost: () => 200000 });
  lim.noteBase(800000);
  lim.noteBase(1);
  assert.equal(lim.state.dailyPnl.base, 1000000);
  assert.equal(lim.state.dailyPnl.date, kstDateKey(now));
});

test('9.1-12 종목별 1회 최대: 50,000원이면 그 금액까지만 사고, 다른 종목은 몫을 모두 쓴다', async () => {
  const b = bench();
  b.settings.slots[0].safety.maxOrderPaper = 50000;
  b.m.sync(b.settings.slots);
  await b.start();
  await b.tick(TARGET);
  await b.tick(TARGET, ETH);
  assert.deepEqual(b.fills('buy').map((l) => [l.slotId, l.krw]), [['s1', 50000], ['s2', 99950]]);
});

// ---------- 13. 저장값 ----------
const memStore = () => createStore({ storage: null });

test('9.1-13 저장 데이터 없음 → 비트코인·이더리움, 하루 18회 / 옛 이름(settings)의 저장값은 읽지 않음', () => {
  const st = memStore();
  st.set('settings', { market: 'KRW-XRP', strategyId: 'dip' });
  const s = loadSlotsSettings(st);
  assert.deepEqual(s.slots.map((x) => [x.id, x.market]), [['s1', BTC], ['s2', ETH], ['t1', BTC], ['t2', ETH]]);
  assert.deepEqual([s.account.dailyMaxOrders, s.account.maxLossPct, s.account.dailyLossLimit.on], [18, 20, false]);
});

test('저장된 설정: 고친 값은 그대로 읽고, 종목이 없거나 많거나 순서가 달라도 정해진 두 개가 된다', () => {
  const st = memStore();
  const old = defaultSettings2();
  old.slots[1].safety.maxOrderLive = 30000;
  old.account.maxLossPct = 15;
  old.selectedSlotId = 's2';
  st.set(SETTINGS_KEY, structuredClone(old));
  assert.deepEqual(loadSlotsSettings(st), old);
  assert.deepEqual(normalizeSettings2({ ...structuredClone(old), slots: [...structuredClone(old.slots)].reverse() }).slots, old.slots);
  const none = normalizeSettings2({ version: 2, slots: [], account: { maxLossPct: 15 }, selectedSlotId: 's7' });
  assert.deepEqual([none.slots, none.account.maxLossPct, none.selectedSlotId], [defaultSettings2().slots, 15, 's1']);
  const many = normalizeSettings2({ version: 2, slots: [...old.slots, { id: 's3', market: 'KRW-XRP' }] });
  assert.deepEqual(many.slots, old.slots);
  for (const bad of [null, {}, { version: 1 }, 'x']) assert.equal(normalizeSettings2(bad), null);
});

test('계좌 요약: 봇 종목은 실시간 가격, 그 외 코인은 평균단가, 가격 없으면 "일부 가격 대기"', () => {
  const { slots } = defaultSettings2();
  const balance = { krw: 500000, coins: { BTC: { qty: 0.01, avgPrice: 40000000 }, ETH: { qty: 1, avgPrice: 3000000 }, DOGE: { qty: 100, avgPrice: 100 } }, initialKrw: 1000000 };
  const states = { s1: { position: { qty: 0.01, cost: 400200 }, realizedPnl: 1000 }, s2: { position: null, realizedPnl: -500 } };
  const a = computeAccountSummary({ mode: 'paper', balance, prices: { 'KRW-BTC': 50000000 }, slots, states });
  assert.equal(a.total, 500000 + 500000 + 3000000 + 10000);
  assert.equal(a.priceWaiting, true);
  assert.equal(a.othersAtAvg, true);
  assert.equal(a.realized, 500);
  assert.equal(Math.round(a.rows[0].unrealized), 99800);
});

// ---------- Review에서 추가 ----------
test('Review: 주문 줄에서 기다리던 매수는 그 사이 모두 정지가 눌리면 나가지 않는다(정지 뒤 매수 금지)', async () => {
  const b = bench();
  await b.start();
  // 다른 주문이 줄을 잡고 있는 상황을 흉내: 잠금을 잡아 두고 그 뒤에 매수를 세운다
  let release;
  const held = b.m.lock(() => new Promise((r) => { release = r; }));
  await b.tick(TARGET);
  await b.m.emergencyStop();
  release();
  await held;
  await settle(b.m);
  assert.deepEqual([b.pos('s1'), b.fills('buy').length, (await b.broker.getBalance()).krw], [null, 0, 400000]);
});

test('Review: 전 종목 청산은 판단 중인 종목도 주문 줄을 거쳐 판다', async () => {
  const b = bench();
  await b.start();
  await b.tick(TARGET);
  let release;
  const held = b.m.lock(() => new Promise((r) => { release = r; }));
  await b.tick(98000); // 손절 판단이 주문 줄을 기다린다
  const all = b.m.liquidateAll();
  release();
  await held;
  assert.deepEqual((await all).map((r) => [r.id, r.ok]), [['s1', true]]);
  await settle(b.m);
  assert.deepEqual([b.pos('s1'), b.m.runningCount, b.fills('sell').length], [null, 0, 1]);
});

test('Review: 오늘 매수가 없어 기준 금액이 0이어도 보유분 손실 매도로 하루 손실 한도가 걸린다(매도 원가 기준)', async () => {
  const b = bench({ account: { dailyLossLimit: { on: true, pct: 4 } } });
  await b.start();
  hold(b, 's1');
  assert.equal(b.m.limits.state.dailyPnl.base, 0);
  await b.tick(94000);
  assert.ok(b.m.limits.halted, '−6% 손실 → 4% 한도 도달');
  assert.equal(b.st('s2').exitOnly, true, '다른 종목도 새 매수를 쉼');
});

test('Review: 실거래 모두 정지는 두 종목의 미체결 주문을 취소하고, 보유분은 그대로 둔다', async () => {
  const broker = fakeLive();
  const cancelled = [];
  broker.cancelAll = async (m) => { cancelled.push(m); return 0; };
  const b = bench({ mode: 'live', broker });
  await b.start();
  await b.tick(TARGET);
  await b.m.emergencyStop();
  assert.deepEqual([cancelled, b.m.runningCount, !!b.pos('s1'), broker.count('sell')], [[BTC, ETH], 0, true, 0]);
});
