// v2 여러 종목 동시 매매(spec-multi 9.1) 테스트. 가짜 시계·가짜 fetch·가짜 웹소켓(실제 네트워크 없음)
// 실행: node --test tests/multi.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicClient, createPriceFeed, candleKey } from '../lib/upbit-public.js';
import { createStore } from '../lib/store.js';
import { PaperBroker, LiveBroker } from '../lib/brokers.js';
import { BotManager, AccountLimits, computeAccountSummary } from '../lib/bot-manager.js';
import { createCandleCache } from '../lib/candle-cache.js';
import {
  MAX_SLOTS_BROWSER, MAX_SLOTS_SERVER, maxSlotsFor, canReturnToBrowser, normalizeSettings2, SETTINGS_KEY, MIGRATED_KEY, botKey, defaultSettings2, defaultSlot, addSlot, removeSlot, canChangeMarket,
  copySlotSettings, validateSlot, loadSlotsSettings, migrateV1
} from '../lib/slots.js';
import { kstDateKey } from '../lib/candles.js';
import { calcOrderKrw } from '../lib/market-rules.js';
import { tradePoints, pointGap, nearestPoint, slotPointText } from '../ui/points.js';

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

// ---------- 7b. 매수·매도 포인트 ----------
test('9.1-7b 매수·매도 포인트: v1.2.2와 같은 값·방향 규칙, 가장 가까운 선, 요청 0건', () => {
  const realFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => { fetches += 1; throw new Error('no'); };
  try {
    const now = T0 + D + 3 * H;
    const candles = [{ t: T0, o: 1, h: 1, l: 1, c: 100000000 }, { t: T0 + D, o: 99000000, h: 1, l: 1, c: 99000000 }];
    const dip = { dropPct: 10, risePct: 5, stopPct: 30 };
    const buy = tradePoints({ strategyId: 'dip', params: dip, safety: {}, result: null, position: null, candles, now });
    assert.deepEqual(buy, [{ kind: 'buy', label: '매수 −10%', price: 90000000 }]);
    assert.equal(pointGap(buy[0], 90000000, 'dip').hit, true);
    assert.equal(pointGap(buy[0], 91000000, 'dip').hit, false);
    assert.equal(slotPointText({ points: buy, price: 91000000, strategyId: 'dip' }), '매수선까지 −1.1%');
    assert.equal(slotPointText({ points: buy, price: 89000000, strategyId: 'dip' }), '매수선 도달');

    const pos = { market: 'KRW-BTC', qty: 0.001, avgPrice: 90000000, cost: 90045 };
    const held = tradePoints({ strategyId: 'dip', params: dip, safety: { stopLoss: { on: true, pct: 3 }, takeProfit: { on: false, pct: 5 } }, position: pos, candles, now });
    assert.deepEqual(held.map((p) => [p.kind, p.price]), [['sell-up', 94500000], ['sell-down', 63000000], ['sell-down', 87300000]]);
    const near = nearestPoint(held, 92000000, 'dip');
    assert.equal(near.label, '익절 +5%');
    assert.equal(slotPointText({ points: held, price: 92000000, strategyId: 'dip', holding: true }), '익절까지 +2.7%');
    assert.equal(slotPointText({ points: held, price: 87000000, strategyId: 'dip', holding: true }), '손절선 도달');

    assert.equal(slotPointText({ points: [], price: 1, hasData: false }), '-');
    assert.equal(slotPointText({ points: [], price: 1, waiting: true }), '판정 대기');
    // slot 인자로도 같은 결과
    const slot = defaultSlot('s1', 'KRW-BTC');
    assert.deepEqual(tradePoints({ slot, candles, now }), [{ kind: 'buy', label: '매수 −10%', price: 90000000 }]);
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---------- 매니저 픽스처 ----------
function dipCandles(prevClose, now) {
  const day = Math.floor(now / D) * D;
  return [{ t: day - D, o: prevClose, h: prevClose, l: prevClose, c: prevClose, v: 1 }, { t: day, o: prevClose, h: prevClose, l: prevClose, c: prevClose, v: 1 }];
}

function managerFixture({ krw = 1000000, coins = {}, markets = ['KRW-BTC', 'KRW-ETH'], account = {}, prevClose = 100000000, broker, mode = 'paper' } = {}) {
  let now = T0 + D + 3 * H;
  const prices = Object.fromEntries(markets.map((m) => [m, prevClose]));
  const candleErr = {};
  const acc = { krw, coins: structuredClone(coins), initialKrw: 1000000, createdAt: T0 };
  const b = broker || new PaperBroker({ load: () => acc, getPrice: (m) => prices[m], now: () => now });
  const settings = defaultSettings2();
  settings.slots = markets.map((m, i) => defaultSlot(`s${i + 1}`, m));
  Object.assign(settings.account, account);
  let saved = null;
  const logs = [];
  const getCandles = async (unit, market) => {
    if (candleErr[market]) throw candleErr[market];
    return dipCandles(prevClose, now);
  };
  const manager = new BotManager({
    mode, broker: b, getCandles, getPrice: (m) => prices[m], now: () => now,
    load: () => saved, save: (d) => { saved = d; }, getAccountSettings: () => settings.account, saveDebounceMs: 0
  });
  manager.addEventListener('log', (e) => logs.push(e.detail));
  manager.sync(settings.slots);
  return {
    manager, settings, logs, acc, broker: b, prices, candleErr,
    get saved() { return saved; },
    e: (id) => manager.get(id),
    advance: (ms) => { now += ms; },
    now: () => now
  };
}

// ---------- 4. 429/418 ----------
test('9.1-4 429: 그 슬롯만 30초 뒤 재시도·다른 슬롯은 계속 / 418: 매니저가 전 슬롯 정지 + 오류 로그', async () => {
  const fx = managerFixture();
  await fx.manager.startAll(['s1', 's2']);
  assert.equal(fx.manager.runningCount, 2);
  const err429 = Object.assign(new Error('제한'), { status: 429 });
  fx.candleErr['KRW-BTC'] = err429;
  fx.advance(D); // 다음 일봉 갱신 시각 지남
  await fx.e('s1').heartbeat();
  await fx.e('s2').heartbeat();
  assert.equal(fx.e('s1').running, true);
  assert.equal(fx.e('s1').nextEvalAt, fx.now() + 30000, '429 슬롯은 30초 뒤');
  assert.ok(fx.e('s2').nextEvalAt > fx.now() + 60000, '다른 슬롯은 정상 판정 후 다음 일봉');
  assert.ok(fx.logs.some((l) => l.slotId === 's1' && l.msg.includes('30초 후 재시도')));
  fx.candleErr['KRW-BTC'] = Object.assign(new Error('차단'), { status: 418 });
  fx.advance(31000);
  await fx.e('s1').heartbeat();
  assert.equal(fx.manager.runningCount, 0, '418이면 전 슬롯 정지');
  assert.ok(fx.logs.some((l) => l.kind === 'error' && l.msg.includes('418')));
});

// ---------- 8. 잔고 경합(모의) ----------
test('9.1-8 잔고 경합: 잔고 150,000원, A·B 고정 100,000원 동시 매수 신호 → A만 체결, B는 잔고 부족 로그·재시도 없음', async () => {
  const fx = managerFixture({ krw: 150000 });
  await fx.manager.startAll(['s1', 's2']);
  assert.equal(fx.e('s1').state.position, null, '시작 때는 매수선 위');
  fx.prices['KRW-BTC'] = 89000000;
  fx.prices['KRW-ETH'] = 89000000;
  fx.advance(2000);
  await Promise.all([fx.e('s1').evaluate('price'), fx.e('s2').evaluate('price')]);
  assert.ok(fx.e('s1').state.position, 'A 체결');
  assert.equal(fx.e('s2').state.position, null, 'B 포지션 없음');
  assert.ok(fx.acc.krw >= 0 && fx.acc.krw < 50000, `잔고 ${fx.acc.krw}`);
  const warn = fx.logs.filter((l) => l.slotId === 's2' && l.msg.includes('잔고 부족'));
  assert.equal(warn.length, 1);
  assert.match(warn[0].msg, /오늘은 다시 시도하지 않음/);
  fx.advance(2000);
  await fx.e('s2').evaluate('price');
  assert.equal(fx.logs.filter((l) => l.slotId === 's2' && l.msg.includes('잔고 부족')).length, 1, '같은 날 재시도 없음');
  assert.equal(fx.e('s2').state.position, null);
});

test('calcOrderKrw allowPartial: 기본(v1)은 남은 만큼, false면 고정 금액을 못 내면 거부(비중 방식은 그대로)', () => {
  assert.equal(calcOrderKrw({ type: 'fixed', amount: 100000, availableKrw: 60000 }).ok, true);
  const r = calcOrderKrw({ type: 'fixed', amount: 100000, availableKrw: 60000, allowPartial: false });
  assert.equal(r.ok, false);
  assert.equal(r.insufficient, true);
  assert.equal(r.need, 100000);
  assert.equal(calcOrderKrw({ type: 'fixed', amount: 100000, maxOrderKrw: 50000, availableKrw: 60000, allowPartial: false }).krw, 50000, '1회 최대 이하면 가능');
  assert.equal(calcOrderKrw({ type: 'ratio', ratio: 50, availableKrw: 60000, allowPartial: false }).krw, 30000);
});

// ---------- 9. 주문 직렬화(실거래 가짜 서버) ----------
test('9.1-9 주문 직렬화: 두 슬롯 동시 매수 → in_flight 없이 순서대로 2건, 두 번째는 첫 체결 후 잔고로 계산, identifier에 슬롯 ID', async () => {
  let krw = 150000;
  const calls = [];
  const orders = {};
  let n = 0;
  const fetchImpl = async (url, opt = {}) => {
    const path = url.replace(/^.*?\/api/, '/api');
    calls.push(`${opt.method} ${path.split('?')[0]}`);
    const json = (b) => ({ ok: true, status: 200, json: async () => b });
    if (path.startsWith('/api/accounts')) return json([{ currency: 'KRW', balance: String(krw), locked: '0' }]);
    if (path.startsWith('/api/chance')) return json({ bid_fee: '0.0005', ask_fee: '0.0005', market: { bid: { min_total: 5000 } } });
    if (opt.method === 'POST') {
      const body = JSON.parse(opt.body);
      n += 1;
      const uuid = `u${n}`;
      orders[uuid] = body;
      return json({ uuid, identifier: body.identifier });
    }
    const uuid = new URL(url, 'http://x').searchParams.get('uuid');
    const o = orders[uuid];
    const funds = Number(o.price);
    krw -= funds * 1.0005;
    return json({ state: 'done', side: 'bid', executed_volume: String(funds / 100000000), paid_fee: String(funds * 0.0005), trades: [{ funds: String(funds), volume: String(funds / 100000000) }] });
  };
  const broker = new LiveBroker({ baseUrl: 'http://127.0.0.1:8787', getToken: () => 't', fetchImpl, sleep: async () => {}, botId: 'upbitbot' });
  const fx = managerFixture({ broker, mode: 'live' });
  for (const s of fx.settings.slots) s.safety.maxOrderLive = 100000;
  fx.manager.sync(fx.settings.slots);
  for (const id of ['s1', 's2']) {
    fx.e(id).state.running = true;
    fx.e(id).candles = dipCandles(100000000, fx.now());
  }
  const errors = [];
  fx.manager.addEventListener('log', (e) => { if (e.detail.kind === 'error') errors.push(e.detail.msg); });
  await Promise.all([fx.e('s1').executeBuy('A', 100000000), fx.e('s2').executeBuy('B', 100000000)]);
  assert.deepEqual(errors, []);
  assert.ok(fx.e('s1').state.position);
  assert.equal(fx.e('s2').state.position, null, '두 번째는 첫 체결 뒤 잔고(약 49,950원)로 계산 → 고정 100,000원 거부');
  assert.deepEqual(calls.slice(0, 4), ['GET /api/accounts', 'POST /api/orders', 'GET /api/order', 'GET /api/accounts']);
  const ident = orders.u1.identifier;
  assert.match(ident, /^upbitbot-s1-\d+-[a-z0-9]+$/);
  assert.match(ident, /^[A-Za-z0-9_.:-]{1,100}$/, '서버 IDENT_RE 통과');
  // 잔고가 충분하면 두 건 모두 순서대로 체결
  krw = 1000000;
  const fx2 = managerFixture({ broker, mode: 'live' });
  for (const s of fx2.settings.slots) s.safety.maxOrderLive = 100000;
  fx2.manager.sync(fx2.settings.slots);
  for (const id of ['s1', 's2']) { fx2.e(id).state.running = true; }
  calls.length = 0;
  await Promise.all([fx2.e('s1').executeBuy('A', 100000000), fx2.e('s2').executeBuy('B', 100000000)]);
  assert.ok(fx2.e('s1').state.position && fx2.e('s2').state.position);
  assert.deepEqual(calls, ['GET /api/accounts', 'POST /api/orders', 'GET /api/order', 'GET /api/accounts', 'POST /api/orders', 'GET /api/order']);
});

// ---------- 10~11. 계좌 한도 ----------
test('9.1-10 계좌 합산 횟수: max 10·보유 2·count 6 → 허용, count 7 → 매수 거부·미보유 정지·보유 청산 전용 → 매도 후 정지, 자정 후 해제', async () => {
  const fx = managerFixture({ markets: ['KRW-BTC', 'KRW-ETH', 'KRW-XRP'], account: { dailyMaxOrders: 10 }, coins: { BTC: { qty: 0.001, avgPrice: 100000000 }, ETH: { qty: 0.001, avgPrice: 100000000 } } });
  const pos = (m) => ({ market: m, qty: 0.001, avgPrice: 100000000, enteredAt: fx.now(), cost: 100050 });
  for (const id of ['s1', 's2', 's3']) {
    fx.e(id).state.running = true;
    fx.e(id).candles = dipCandles(100000000, fx.now());
  }
  fx.e('s1').state.position = pos('KRW-BTC');
  fx.e('s2').state.position = pos('KRW-ETH');
  const lim = fx.manager.limits;
  lim.roll();
  lim.state.dailyCount.count = 6;
  assert.equal(lim.canBuy().ok, true, '6+2+2=10');
  lim.state.dailyCount.count = 7;
  await fx.e('s3').executeBuy('신호', 100000000);
  assert.equal(fx.e('s3').state.position, null, '매수 거부');
  assert.equal(fx.e('s3').running, false, '미보유 슬롯 정지');
  assert.ok(lim.halted, 'buyHalt 기록');
  assert.equal(fx.e('s1').running && fx.e('s1').state.exitOnly, true, '보유 슬롯은 청산 전용으로 계속');
  assert.equal(fx.e('s2').state.exitOnly, true);
  assert.ok(fx.logs.some((l) => l.msg.includes('신규 매수 전면 중단')));
  lim.state.dailyCount.count = 10;
  await fx.e('s1').executeSell('익절', 101000000);
  assert.equal(fx.e('s1').state.position, null, '한도와 무관하게 매도 허용');
  assert.equal(fx.e('s1').running, false, '청산 후 정지');
  assert.equal(fx.e('s2').running, true);
  await assert.rejects(fx.manager.start('s3'), /계좌 한도/);
  fx.advance(D); // KST 자정 지남
  assert.equal(lim.halted, null, '날짜가 바뀌면 buyHalt 해제');
  assert.equal(lim.count, 0);
  assert.equal(fx.e('s3').running, false, '정지된 슬롯은 사용자가 다시 시작');
});

test('9.1-11 계좌 손실 한도: base 1,000,000 · 5% → 두 슬롯 손실 합 −50,000 도달 시 10과 같은 처리', async () => {
  const fx = managerFixture({
    markets: ['KRW-BTC', 'KRW-ETH', 'KRW-XRP'],
    account: { dailyMaxOrders: 50, dailyLossLimit: { on: true, pct: 5 } },
    coins: { BTC: { qty: 0.01, avgPrice: 52475000 }, ETH: { qty: 0.01, avgPrice: 52475000 } }
  });
  for (const id of ['s1', 's2', 's3']) fx.e(id).state.running = true;
  const pos = (m) => ({ market: m, qty: 0.01, avgPrice: 52475000, enteredAt: fx.now(), cost: 524750 });
  fx.e('s1').state.position = pos('KRW-BTC');
  fx.e('s2').state.position = pos('KRW-ETH');
  const lim = fx.manager.limits;
  lim.roll();
  lim.state.dailyPnl.base = 1000000;
  fx.prices['KRW-BTC'] = 50000000;
  fx.prices['KRW-ETH'] = 50000000;
  await fx.e('s1').executeSell('손절', 50000000);
  assert.equal(lim.halted, null, '−25,000은 아직');
  assert.equal(Math.round(lim.state.dailyPnl.pnl), -25000);
  await fx.e('s2').executeSell('손절', 50000000);
  assert.ok(lim.halted, '−50,000 도달');
  assert.match(lim.halted.reason, /손실 한도/);
  assert.equal(fx.manager.runningCount, 0, '미보유 실행 슬롯은 모두 정지');
});

test('AccountLimits: 기준 금액 = 그날 첫 매수 직전 KRW + 봇 포지션 원가 합(한 번만)', () => {
  let now = T0;
  const lim = new AccountLimits({ getSettings: () => ({ dailyMaxOrders: 20 }), now: () => now, positionsCost: () => 200000 });
  lim.noteBase(800000);
  lim.noteBase(1);
  assert.equal(lim.state.dailyPnl.base, 1000000);
  assert.equal(lim.state.dailyPnl.date, kstDateKey(now));
});

// ---------- 12. 슬롯별 안전장치 ----------
test('9.1-12 슬롯별 안전장치: A만 손절 −3% → A만 매도 / A 1회 최대 50,000원, B는 제한 없음', async () => {
  const fx = managerFixture({ coins: { BTC: { qty: 0.001, avgPrice: 100000000 }, ETH: { qty: 0.001, avgPrice: 100000000 } } });
  fx.settings.slots[0].safety.stopLoss = { on: true, pct: 3 };
  fx.settings.slots[0].safety.maxOrderPaper = 50000;
  fx.manager.sync(fx.settings.slots);
  await fx.manager.startAll(['s1', 's2']);
  const pos = (m) => ({ market: m, qty: 0.001, avgPrice: 100000000, enteredAt: fx.now(), cost: 100050 });
  fx.e('s1').state.position = pos('KRW-BTC');
  fx.e('s2').state.position = pos('KRW-ETH');
  fx.prices['KRW-BTC'] = 95000000;
  fx.prices['KRW-ETH'] = 95000000;
  fx.advance(2000);
  await fx.e('s1').evaluate('price');
  await fx.e('s2').evaluate('price');
  assert.equal(fx.e('s1').state.position, null, 'A 손절');
  assert.ok(fx.e('s2').state.position, 'B 유지');
  // v2.3: 매도 체결 후 A는 정지, B는 계속 실행
  assert.equal(fx.e('s1').running, false, 'A 매도 후 정지');
  assert.equal(fx.e('s2').running, true, 'B 계속 실행');
  // 1회 최대 주문금액(사용자가 A를 다시 시작한 것으로 본다)
  fx.e('s1').state.running = true;
  fx.e('s1').state.memo = {};
  fx.prices['KRW-BTC'] = 89000000;
  await fx.e('s1').executeBuy('A', 89000000);
  fx.e('s2').state.position = null;
  fx.prices['KRW-ETH'] = 89000000;
  await fx.e('s2').executeBuy('B', 89000000);
  const buys = fx.logs.filter((l) => l.kind === 'buy');
  assert.deepEqual(buys.map((l) => [l.slotId, l.krw]), [['s1', 50000], ['s2', 100000]]);
});

// ---------- 13. 마이그레이션 ----------
const memStore = () => createStore({ storage: null });
const v1pos = { market: 'KRW-BTC', qty: 0.002, avgPrice: 50000000, enteredAt: 1234567, cost: 100050, dryRun: false };

test('9.1-13 마이그레이션 (a) 포지션 그대로·옛 키 유지·migrated2 (b) 두 번 실행해도 같음 (e) 오늘 횟수 이어서', () => {
  const st = memStore();
  const today = kstDateKey(Date.now());
  const oldSettings = { market: 'KRW-BTC', strategyId: 'ma', params: { ma: { short: 3, long: 9, unit: 'minutes/15' } }, safety: { dailyMaxOrders: 7, stopLoss: { on: true, pct: 4 }, maxOrderPaper: 0, maxOrderLive: 30000 }, slippage: 0.1 };
  st.set('settings', oldSettings);
  st.set('bot:paper', { running: false, position: v1pos, memo: { lastT: 5 }, realizedPnl: 1200, dailyCount: { date: today, count: 3 }, dailyPnl: { date: today, pnl: -10 } });
  st.set('logs:paper', [{ at: 1, mode: 'paper', kind: 'buy', market: 'KRW-BTC', msg: 'x' }]);
  const s = loadSlotsSettings(st);
  assert.equal(s.slots.length, 1);
  assert.equal(s.slots[0].id, 's1');
  // v2.3: v1의 이동평균 슬롯은 같은 로드에서 조정 매수(기본값, 정지)로 정리된다
  assert.equal(s.slots[0].strategyId, 'dip');
  assert.deepEqual(s.slots[0].params, { dip: { dropPct: 10, risePct: 5, stopPct: 30, dropBase: 'prevClose' } }, 'v2.9: 기준 없는 저장값 → 어제 종가');
  assert.equal(s.slots[0].safety.maxOrderLive, 30000);
  assert.deepEqual(s.slots[0].safety.stopLoss, { on: true, pct: 4 });
  assert.equal(s.account.dailyMaxOrders, 7, '기존 사용자는 저장값 유지(M4)');
  assert.equal(s.slippage, 0.1);
  const b = st.get(botKey('paper'));
  assert.deepEqual(b.slots.s1.position, v1pos);
  assert.equal(b.slots.s1.realizedPnl, 1200);
  assert.deepEqual(b.account.dailyCount, { date: today, count: 3 });
  assert.ok(st.get('settings') && st.get('bot:paper'), '옛 키 유지');
  assert.equal(st.get(MIGRATED_KEY).from, '1.x');
  assert.match(st.get('logs:paper')[1].msg, /v2로 이전: 슬롯 1개, 보유 포지션 1개 유지/);
  assert.match(st.get('logs:paper')[0].msg, /^전략 정리\(v2\.3\): KRW-BTC 슬롯의 이동평균 교차 전략을 조정 매수/);
  assert.deepEqual(b.slots.s1.memo, {}, 'ma memo(lastT)는 버림');
  assert.equal(st.get('logs:paper').length, 3, '옛 로그 유지');
  const before = JSON.stringify([st.get(SETTINGS_KEY), st.get(botKey('paper')), st.get(botKey('live'))]);
  assert.equal(migrateV1(st).migrated, false);
  loadSlotsSettings(st);
  assert.equal(JSON.stringify([st.get(SETTINGS_KEY), st.get(botKey('paper')), st.get(botKey('live'))]), before, '멱등');
  // (e) 매니저가 오늘 횟수를 이어서 센다
  const m = new BotManager({ mode: 'paper', broker: new PaperBroker({ getPrice: () => 1 }), getCandles: async () => [], getPrice: () => 1, load: () => st.get(botKey('paper')), save: () => {}, getAccountSettings: () => s.account, saveDebounceMs: 0 });
  m.sync(s.slots);
  assert.equal(m.limits.count, 3);
  assert.deepEqual(m.get('s1').state.position, v1pos);
});

test('9.1-13 (c) position.market ≠ settings.market → s2(해당 마켓)로 이동, s1 미보유 (d) running:true → wasRunning, 실행 안 됨', () => {
  const st = memStore();
  st.set('settings', { market: 'KRW-ETH' });
  st.set('bot:paper', { running: true, position: v1pos, realizedPnl: 0 });
  st.set('bot:live', { running: false, position: { ...v1pos, market: 'KRW-XRP', dryRun: true } });
  const s = loadSlotsSettings(st);
  assert.deepEqual(s.slots.map((x) => [x.id, x.market]), [['s1', 'KRW-ETH'], ['s2', 'KRW-BTC'], ['s3', 'KRW-XRP']]);
  const bp = st.get(botKey('paper'));
  const bl = st.get(botKey('live'));
  assert.equal(bp.slots.s1.position, null);
  assert.deepEqual(bp.slots.s2.position, v1pos);
  assert.equal(bp.slots.s2.running, false);
  assert.deepEqual(bl.slots.s3.position, { ...v1pos, market: 'KRW-XRP', dryRun: true });
  assert.deepEqual(bp.wasRunning, ['s1']);
  assert.equal(bp.slots.s1.running, false);
  const m = new BotManager({ mode: 'paper', broker: new PaperBroker({ getPrice: () => 1 }), getCandles: async () => [], getPrice: () => 1, load: () => bp, save: () => {}, saveDebounceMs: 0 });
  m.sync(s.slots);
  assert.deepEqual(m.restored, ['s1'], '재개 배너용');
  assert.equal(m.runningCount, 0);
});

test('9.1-13 (f) 저장 데이터 없음 → 기본 슬롯 1개·새 사용자 하루 20회 (g) 설정 초기화 후 새로고침해도 옛 settings로 재이전 안 됨', () => {
  const st = memStore();
  const s = loadSlotsSettings(st);
  assert.equal(s.slots.length, 1);
  assert.equal(s.slots[0].market, 'KRW-BTC');
  assert.equal(s.slots[0].strategyId, 'dip');
  assert.equal(s.account.dailyMaxOrders, 20);
  const st2 = memStore();
  st2.set('settings', { market: 'KRW-ETH', strategyId: 'rsi' });
  loadSlotsSettings(st2);
  st2.remove(SETTINGS_KEY); // 설정 초기화(옛 settings는 남아 있어도)
  const again = loadSlotsSettings(st2);
  assert.equal(again.slots[0].market, 'KRW-BTC', '재이전 안 됨');
  assert.equal(again.slots[0].strategyId, 'dip');
});

// ---------- 14. 슬롯 규칙 ----------
test('9.1-14 슬롯 규칙: 11번째 추가 거부, 중복 마켓 거부, 보유 중 삭제·마켓 변경 거부, 설정 복사 시 마켓 제외', () => {
  const s = defaultSettings2();
  for (let i = 0; i < 9; i++) assert.equal(addSlot(s).ok, true);
  assert.equal(s.slots.length, MAX_SLOTS_BROWSER);
  assert.deepEqual(s.slots.slice(0, 5).map((x) => x.market), ['KRW-BTC', 'KRW-ETH', 'KRW-XRP', 'KRW-SOL', 'KRW-DOGE']);
  assert.equal(addSlot(s).ok, false);
  assert.equal(new Set(s.slots.map((x) => x.id)).size, 10);
  s.slots.splice(5);
  assert.equal(canChangeMarket(s, 's2', 'KRW-BTC').ok, false, '중복 마켓');
  s.slots[1].market = 'KRW-BTC';
  assert.ok(validateSlot(s.slots[1], s.slots).some((e) => e.includes('다른 슬롯')));
  s.slots[1].market = 'KRW-ETH';
  const states = { paper: { s2: { position: { market: 'KRW-ETH', qty: 1 } } }, live: {} };
  assert.equal(removeSlot(s, 's2', states).ok, false);
  assert.equal(canChangeMarket(s, 's2', 'KRW-ADA', states).ok, false);
  assert.equal(canChangeMarket(s, 's2', 'KRW-ADA', { live: { s2: { position: { qty: 1 } } } }).ok, false, '다른 모드 보유도 확인');
  assert.equal(canChangeMarket(s, 's3', 'KRW-ADA', states).ok, true);
  assert.equal(removeSlot({ ...s, slots: [...s.slots] }, 's3', { paper: { s3: { running: true, position: null } }, live: {} }).ok, true, '실행 중이어도 대기(미보유)면 삭제 가능');
  const r = removeSlot(s, 's3', states);
  assert.equal(r.ok, true);
  const added = addSlot(s);
  assert.equal(added.slot.id, 's11', '삭제한 ID는 재사용하지 않음');
  s.slots[0].params.dip.dropPct = 12.5;
  s.slots[0].invest = { type: 'ratio', amount: 1, ratio: 30 };
  copySlotSettings(s.slots[0], s.slots[1]);
  assert.equal(s.slots[1].market, 'KRW-ETH');
  assert.equal(s.slots[1].strategyId, 'dip');
  assert.equal(s.slots[1].params.dip.dropPct, 12.5);
  assert.equal(s.slots[1].invest.ratio, 30);
  s.slots[1].params.dip.dropPct = 15;
  assert.equal(s.slots[0].params.dip.dropPct, 12.5, '깊은 복사');
});

test('계좌 요약: 슬롯 마켓은 실시간 가격, 그 외 코인은 평균단가, 가격 없으면 "일부 가격 대기"', () => {
  const slots = [defaultSlot('s1', 'KRW-BTC'), defaultSlot('s2', 'KRW-ETH')];
  const balance = { krw: 500000, coins: { BTC: { qty: 0.01, avgPrice: 40000000 }, ETH: { qty: 1, avgPrice: 3000000 }, DOGE: { qty: 100, avgPrice: 100 } }, initialKrw: 1000000 };
  const states = { s1: { position: { qty: 0.01, cost: 400200 }, realizedPnl: 1000 }, s2: { position: null, realizedPnl: -500 } };
  const a = computeAccountSummary({ mode: 'paper', balance, prices: { 'KRW-BTC': 50000000 }, slots, states });
  assert.equal(a.total, 500000 + 500000 + 3000000 + 10000);
  assert.equal(a.priceWaiting, true);
  assert.equal(a.othersAtAvg, true);
  assert.equal(a.realized, 500);
  assert.equal(Math.round(a.rows[0].unrealized), 99800);
});

test('엔진 로그에 slotId, limits 없는 엔진은 v1 동작(엔진 자체 한도) 유지', async () => {
  const fx = managerFixture();
  await fx.manager.start('s1');
  assert.ok(fx.logs.some((l) => l.slotId === 's1' && l.msg.startsWith('봇 시작')));
});

// ---------- Review(review-multi.md)에서 추가 ----------
test('Review: 주문 줄에서 기다리던 매수는 그 사이 모두 정지·전체 정지가 눌리면 취소된다(정지 뒤 매수 금지)', async () => {
  const fx = managerFixture();
  for (const id of ['s1', 's2']) fx.e(id).state.running = true;
  // 다른 주문이 줄을 잡고 있는 상황을 흉내: 잠금을 잡아 두고 그 뒤에 s1 매수를 세운다
  let release;
  const held = fx.manager.lock(() => new Promise((r) => { release = r; }));
  const buy = fx.e('s1').executeBuy('신호', 100000000);
  await fx.manager.emergencyStop();
  release();
  await held;
  await buy;
  assert.equal(fx.e('s1').state.position, null, '정지 뒤에는 매수하지 않음');
  assert.equal(fx.acc.krw, 1000000, '잔고 그대로');
  assert.ok(fx.logs.some((l) => l.slotId === 's1' && l.msg.includes('대기 중이던 매수를 취소')));
});

test('Review: 전 종목 청산은 판정 중(busy)인 슬롯도 주문 줄을 거쳐 매도한다', async () => {
  const fx = managerFixture({ coins: { BTC: { qty: 0.001, avgPrice: 100000000 } } });
  const e = fx.e('s1');
  e.state.running = true;
  e.state.position = { market: 'KRW-BTC', qty: 0.001, avgPrice: 100000000, enteredAt: fx.now(), cost: 100050 };
  e.busy = true; // 가격 틱 판정이 주문 줄을 기다리는 중
  const results = await fx.manager.liquidateAll();
  e.busy = false;
  assert.deepEqual(results.map((r) => [r.id, r.ok]), [['s1', true]]);
  assert.equal(e.state.position, null);
  assert.equal(fx.manager.runningCount, 0);
});

test('Review: 오늘 매수가 없어 기준 금액이 0이어도 보유분 손실 매도로 계좌 손실 한도가 걸린다(v1처럼 매도 원가 기준)', async () => {
  const fx = managerFixture({
    account: { dailyMaxOrders: 50, dailyLossLimit: { on: true, pct: 5 } },
    coins: { BTC: { qty: 0.001, avgPrice: 100000000 } }
  });
  for (const id of ['s1', 's2']) fx.e(id).state.running = true;
  fx.e('s1').state.position = { market: 'KRW-BTC', qty: 0.001, avgPrice: 100000000, enteredAt: fx.now() - D, cost: 100050 };
  const lim = fx.manager.limits;
  lim.roll();
  assert.equal(lim.state.dailyPnl.base, 0);
  fx.prices['KRW-BTC'] = 90000000;
  await fx.e('s1').executeSell('손절', 90000000);
  assert.ok(lim.halted, '−10% 손실 → 5% 한도 도달');
  assert.equal(fx.e('s2').running, false, '미보유 실행 슬롯 정지');
});

// ---------- v2.5.1 종목 수: 서버 실행 10개, 브라우저 실행 5개 ----------
test('종목 수(v2.7): maxSlotsFor 서버·브라우저 모두 10, 10개 추가·11번째 거부', () => {
  assert.equal(maxSlotsFor('server'), 10);
  assert.equal(maxSlotsFor('browser'), 10);
  assert.equal(maxSlotsFor(undefined), 10, '모르면 브라우저 한도');
  const srv = defaultSettings2();
  for (let i = 0; i < 9; i++) assert.equal(addSlot(srv, { max: MAX_SLOTS_SERVER }).ok, true, `${i + 2}번째`);
  assert.equal(srv.slots.length, 10);
  assert.equal(new Set(srv.slots.map((x) => x.market)).size, 10, '기본 마켓이 겹치지 않음');
  assert.ok(srv.slots.every((x) => /^KRW-[A-Z]+$/.test(x.market)), '빈 마켓 없음');
  const r11 = addSlot(srv, { max: MAX_SLOTS_SERVER });
  assert.equal(r11.ok, false);
  assert.match(r11.error, /최대 10개/);
  const br = defaultSettings2();
  for (let i = 0; i < 9; i++) assert.equal(addSlot(br).ok, true, `브라우저 ${i + 2}번째`);
  const r11b = addSlot(br);
  assert.equal(r11b.ok, false, '기본값(브라우저)도 11번째 거부');
  assert.match(r11b.error, /최대 10개/);
});

test('종목 수: 6~10개 저장값은 정규화·불러오기에서 잘리지 않음(11개째부터만 버림)', () => {
  for (const n of [6, 8, 10]) {
    const s = defaultSettings2();
    for (let i = 1; i < n; i++) addSlot(s, { max: MAX_SLOTS_SERVER });
    const out = normalizeSettings2(structuredClone(s));
    assert.equal(out.slots.length, n, `${n}개 유지`);
    const st = memStore();
    st.set(SETTINGS_KEY, structuredClone(s));
    assert.equal(loadSlotsSettings(st).slots.length, n, `브라우저 저장값 ${n}개 유지`);
  }
  const s = defaultSettings2();
  for (let i = 1; i < 10; i++) addSlot(s, { max: MAX_SLOTS_SERVER });
  s.slots.push(defaultSlot('s99', 'KRW-ETC'));
  assert.equal(normalizeSettings2(s).slots.length, MAX_SLOTS_SERVER);
});

test('종목 수(v2.7): 10개까지는 브라우저로 되돌리기 허용, 넘으면 거부', () => {
  const s = defaultSettings2();
  for (let i = 1; i < 10; i++) addSlot(s, { max: MAX_SLOTS_SERVER });
  assert.equal(canReturnToBrowser(s).ok, true, '10개 허용');
  s.slots.push(defaultSlot('s99', 'KRW-ETC'));
  const r = canReturnToBrowser(s);
  assert.equal(r.ok, false);
  assert.match(r.error, /10개 이하로 줄인 뒤 되돌리세요/);
});
