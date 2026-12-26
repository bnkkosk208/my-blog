// 돈이 걸린 고장 상황(Review): 응답 없음·꺼짐·거부·부분 체결에서 봇 기록 = 서버 장부 = 업비트 잔고이고, 두 번 사거나 팔지 못한 채 멈추지 않는다
// 실제 서버 코드 + 가짜 업비트. 실제 네트워크는 쓰지 않는다
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createApp, loadConfig } from '../server/server.js';
import { parseEnv } from '../server/env.js';
import { LiveBroker } from '../lib/brokers.js';
import { defaultSettings2, defaultSlot } from '../lib/slots.js';
import { raisesLimits } from '../server/engine-host.js';
import { bench, makeDays, makeBars, BAR } from './helpers.js';

const TOKEN = 'safety-token';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ub03-safety-'));
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

/** 가짜 업비트. plans에 다음 주문의 결과를 넣는다: lost(체결됐지만 응답 없음) · gone(접수되지 않고 응답 없음) · status(오류) · part(체결 비율) */
function fakeUpbit() {
  const st = { krw: 1e6, btc: 0, price: 1e5, n: 0, orders: [], plans: [], writes: 0, bids: 0, asks: 0, onPost: null, down: false, now: () => Date.now() };
  const json = (status, body) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => body });
  st.fetch = async (url, opt = {}) => {
    const u = new URL(url);
    const q = u.searchParams;
    if ((opt.method || 'GET') !== 'GET') st.writes += 1;
    if (st.down) throw new Error('down');
    if (u.pathname === '/v1/ticker') return json(200, [{ market: 'KRW-BTC', trade_price: st.price, signed_change_rate: 0, acc_trade_price_24h: 1 }]);
    if (u.pathname === '/v1/market/all') return json(200, []);
    if (u.pathname.startsWith('/v1/candles/')) {
      const list = u.pathname.endsWith('/days') ? makeDays(st.now()) : makeBars(st.now(), { rise: true });
      return json(200, list.reverse().map((c) => ({ candle_date_time_utc: new Date(c.t).toISOString().slice(0, 19), opening_price: c.o, high_price: c.h, low_price: c.l, trade_price: c.c, candle_acc_trade_volume: 1 })));
    }
    if (u.pathname === '/v1/accounts') return json(200, [{ currency: 'KRW', balance: String(st.krw), locked: '0' }, { currency: 'BTC', balance: st.btc.toFixed(8), locked: '0' }]);
    if (u.pathname === '/v1/orders/chance') return json(200, { bid_fee: '0.0005', ask_fee: '0.0005', market: { bid: { min_total: '5000' } } });
    if (u.pathname === '/v1/orders/open') return json(200, [{ uuid: '00000000-0000-0000-0000-0000000000ff' }]);
    if (u.pathname === '/v1/orders' && opt.method === 'POST') {
      const b = JSON.parse(opt.body);
      const plan = st.plans.shift() || {};
      if (plan.gone) throw new Error('timeout');
      if (plan.status) return json(plan.status, { error: { name: `e${plan.status}` } });
      const vol = Number((((b.side === 'bid' ? Number(b.price) / st.price : Number(b.volume))) * (plan.part ?? 1)).toFixed(8));
      const funds = vol * st.price;
      if (b.side === 'bid') { st.krw -= funds * 1.0005; st.btc += vol; st.bids += 1; } else { st.krw += funds * 0.9995; st.btc -= vol; st.asks += 1; }
      st.btc = Number(st.btc.toFixed(8));
      const uuid = `00000000-0000-0000-0000-${String(++st.n).padStart(12, '0')}`;
      st.orders.push({ uuid, identifier: b.identifier, side: b.side, state: plan.part == null ? 'done' : 'cancel', executed_volume: vol.toFixed(8), paid_fee: String(funds * 0.0005), trades: [{ funds: String(funds), volume: vol.toFixed(8) }] });
      st.onPost?.();
      if (plan.lost) throw new Error('timeout');
      if (plan.lost5xx) return json(504, null);
      return json(201, { uuid, side: b.side, state: 'wait' });
    }
    if (u.pathname === '/v1/order') {
      const o = st.orders.find((x) => (q.get('uuid') ? x.uuid === q.get('uuid') : x.identifier === q.get('identifier')));
      return o ? json(200, o) : json(404, { error: { name: 'order_not_found' } });
    }
    return json(404, { error: { name: 'not_found' } });
  };
  return st;
}

async function serve({ dir = tmp(), upbit = fakeUpbit(), env = {}, now } = {}) {
  const port = await freePort();
  const config = loadConfig({
    PORT: String(port), DRY_RUN: 'false', UPBIT_ACCESS_KEY: 'FAKE-A', UPBIT_SECRET_KEY: 'FAKE-S', LOCAL_TOKEN: TOKEN,
    MAX_ORDER_KRW: '70000', MAX_MARKET_KRW: '100000', DAILY_MAX_ORDERS: '1000', ALLOWED_MARKETS: 'KRW-BTC', ...env
  }, { processEnv: {} });
  const server = createApp(config, {
    fetchImpl: upbit.fetch, publicFetch: upbit.fetch, WebSocketImpl: null, engineTickMs: 0, enginePollMs: 20, log: () => {},
    ledgerFile: path.join(dir, 'positions.json'), envFile: path.join(dir, '.env'), pollMs: 1, pollMax: 5, ...(now ? { now } : {})
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { 'X-Local-Token': TOKEN, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  let n = 0;
  return {
    server, upbit, dir, base, call,
    buy: (krw) => call('POST', '/api/orders', { market: 'KRW-BTC', side: 'bid', ord_type: 'price', price: String(krw), identifier: `b-${n += 1}` }),
    sell: (v) => call('POST', '/api/orders', { market: 'KRW-BTC', side: 'ask', ord_type: 'market', volume: String(v), identifier: `s-${n += 1}` }),
    ledger: async () => { const r = (await call('GET', '/api/positions')).body; return { qty: Number(r.live['KRW-BTC'] || 0), pending: r.pending }; },
    close: async () => { await sleep(30); await new Promise((r) => server.close(r)); }
  };
}

/** 실거래 봇 한 종목 + 실제 서버. old(기본)면 v0.5 보유분(2배 물타기, 1만 → 2만 → 6만 → 1만 원)을, 'breakout'이면 v0.6 보유분(신고가 돌파)을 다루고, 아니면 눌림목으로 사고판다. bar(가격)은 15분봉을 하나 마감시키고, buy(가격)은 보유 중이면 3% 낮게 마감시켜 추가 매수까지 하게 하고, step(가격)은 시간만 보낸다 */
async function rig({ old = true, ...o } = {}) {
  let b = null;
  const s = await serve({ env: { MAX_ORDER_KRW: '100000' }, ...o, now: () => b?.now ?? Date.now() });
  const broker = new LiveBroker({ baseUrl: s.base, getToken: () => TOKEN, pollMs: 1, pollMax: 5, botId: 'upbitbot03' });
  b = bench({ old, mode: 'live', broker, saved: o.saved || null, params: { budgetKrw: 100000, ...(o.params || {}) }, reinvest: !!o.reinvest, getCaps: () => ({ maxOrderKrw: Number(o.env?.MAX_ORDER_KRW || 100000), maxMarketKrw: Number(o.env?.MAX_MARKET_KRW || 100000) }), account: { dailyMaxOrders: 1000, ...(o.account || {}) }, slots: [{ ...defaultSlot('s1'), safety: { maxOrderPaper: 0, maxOrderLive: 100000 } }] });
  const idle = async () => {
    for (let i = 0, calm = 0; i < 400 && calm < 4; i++) {
      await sleep(2);
      calm = [...b.m.engines.values()].some((e) => e.busy || e.refreshing) ? 0 : calm + 1;
    }
    await sleep(8);
  };
  const step = async (price, ms = 61000) => { b.now += ms; b.prices['KRW-BTC'] = price; s.upbit.price = price; b.m.heartbeat(); await idle(); b.now += 2000; b.m.onPrice('KRW-BTC'); await idle(); };
  const bar = async (price, n = 1) => {
    await step(price, (Math.floor(b.now / BAR) + n) * BAR + 6000 - b.now);
    if (old) { await b.openIdle(); await idle(); }
  };
  return {
    old, b, s, up: s.upbit, step, idle, bar,
    buy: async (price) => { b.dip = true; await bar(price); b.dip = false; },
    start: () => b.m.start('s1').then(idle),
    /** 봇 기록 = 서버 장부 = 업비트 */
    same: async (msg = '') => {
      const p = b.pos();
      const l = await s.ledger();
      assert.equal(l.pending, 0, `${msg} 확인 중인 주문 없음`);
      assert.ok(Math.abs(l.qty - (p?.qty || 0)) < 2e-8, `${msg} 장부 ${l.qty} = 봇 ${p?.qty || 0}`);
      assert.ok(Math.abs(s.upbit.btc - (p?.qty || 0)) < 2e-8, `${msg} 업비트 ${s.upbit.btc} = 봇 ${p?.qty || 0}`);
    }
  };
}
const TAKE = 106000; // 평균 매입가 100,000원 + 5% 위
/** 보유분을 다루는 세 규칙과, 봇이 모두 파는 가격 */
const RULES = [['옛 물타기', true, TAKE], ['신고가 돌파', 'breakout', 94000], ['눌림목', false, 94000]];

for (const [name, old, OUT] of RULES) for (const lost of ['lost', 'lost5xx']) {
  test(`${name} 매수 응답 없음(${lost}, 실제로는 체결): 두 번 사지 않고, 단계와 서버 장부에 한 번 들어가 나중에 팔 수 있다`, async () => {
    const r = await rig({ old });
    try {
      await r.start();
      r.up.plans.push({ [lost]: true });
      await r.bar(1e5);
      assert.equal(r.b.pos(), null);
      assert.equal(r.b.e().running, true);
      await r.step(1e5, 31000);
      assert.deepEqual([r.b.pos()?.buys, r.b.ind().round, r.up.bids], [1, 1, 1], '산 것을 찾아 넣음');
      await r.same('찾은 뒤');
      await r.buy(1e5);
      if (old === true) assert.deepEqual([r.b.logs.filter((l) => l.kind === 'buy').at(-1).round, r.up.bids], [2, 2]);
      else assert.equal(r.up.bids, 1, '한 번에 산 것은 더 사지 않는다');
      await r.step(OUT);
      assert.equal(r.b.pos(), null, '팔림');
      await r.same('판 뒤');
    } finally { await r.s.close(); }
  });
}

test('매수 응답 없음: 결과를 모르는 동안에는 그 돈도 종목 한도에 넣는다. 접수되지 않은 것으로 확인되면 푼다', async () => {
  const s = await serve();
  try {
    s.upbit.plans.push({ lost: true });
    assert.equal((await s.buy(60000)).status, 502);
    assert.equal((await s.buy(60000)).body.code, 'over_market_budget');
    await sleep(40);
    assert.equal((await s.buy(60000)).body.code, 'over_market_budget');
    assert.equal((await s.ledger()).qty, 0.6);
    await s.sell(0.6);
    await sleep(40);
    s.upbit.plans.push({ gone: true });
    await s.buy(60000);
    await sleep(40);
    assert.equal((await s.buy(60000)).status, 200);
  } finally { await s.close(); }
});

for (const [name, old, OUT] of RULES) for (const plan of ['gone', 'lost', 'lost5xx']) {
  test(`${name} 매도 응답 없음(${plan}): 멈추지 않고 결과를 확인해, 안 팔렸으면 다시 판다`, async () => {
    const r = await rig({ old });
    try {
      await r.start();
      await r.bar(1e5);
      await r.buy(1e5);
      assert.equal(r.b.pos().buys, old === true ? 2 : 1);
      r.up.plans.push({ [plan]: true });
      await r.step(OUT);
      assert.equal(r.b.e().running, true);
      for (let i = 0; i < 3; i++) await r.step(OUT);
      assert.equal(r.b.pos(), null);
      assert.equal(r.b.e().state.pendingOrder, null);
      assert.equal(r.up.asks, 1);
      assert.equal(r.b.e().state.cycle.no, 2);
      await r.same();
    } finally { await r.s.close(); }
  });
}

for (const [name, old, OUT] of RULES) {
test(`${name} · 업비트가 매도를 계속 거부하거나 연결이 끊겨도 봇은 멈추지 않고, 풀리면 판다`, async () => {
  const r = await rig({ old });
  try {
    await r.start();
    await r.bar(1e5);
    for (let i = 0; i < 5; i++) r.up.plans.push({ status: 400 });
    for (let i = 0; i < 4; i++) await r.step(OUT);
    assert.ok(r.b.pos());
    assert.equal(r.b.e().running, true);
    r.up.down = true;
    for (let i = 0; i < 4; i++) await r.step(OUT);
    assert.equal(r.b.e().running, true);
    r.up.down = false;
    r.up.plans = [];
    for (let i = 0; i < 2; i++) await r.step(OUT);
    assert.equal(r.b.pos(), null);
    await r.same();
  } finally { await r.s.close(); }
});
}

test('보유 중에 추가 매수가 계속 실패해도 멈추지 않는다(익절해야 하므로)', async () => {
  const r = await rig();
  try {
    await r.start();
    await r.bar(1e5);
    for (let i = 0; i < 4; i++) r.up.plans.push({ status: 400 });
    for (let i = 0; i < 4; i++) await r.buy(1e5);
    assert.equal(r.b.e().running, true);
    assert.ok(r.up.plans.length < 4, '추가 매수를 시도했다');
    assert.equal(r.b.pos().buys, 1);
    r.up.plans = [];
    await r.step(TAKE);
    assert.equal(r.b.pos(), null);
    await r.same();
  } finally { await r.s.close(); }
});

for (const [name, old, OUT] of RULES) {
test(`${name} · 주문 직후 꺼짐(봇과 서버 함께): 다시 켜면 장부와 봇 기록에 한 번만 들어가고 팔 수 있다`, async () => {
  for (const side of ['buy', 'sell']) {
    const r = await rig({ old });
    const dir = tmp();
    let saved = null;
    await r.start();
    if (side === 'sell') await r.bar(1e5);
    r.up.onPost = () => {
      fs.copyFileSync(path.join(r.s.dir, 'positions.json'), path.join(dir, 'positions.json'));
      saved = structuredClone(r.b.saved);
      r.up.onPost = null;
    };
    if (side === 'buy') await r.bar(1e5);
    else await r.step(OUT);
    await r.s.close();
    const again = await rig({ old, dir, upbit: r.up, saved });
    try {
      again.b.now = r.b.now + 31000;
      await again.s.server.confirmPending();
      await again.start();
      assert.equal(again.up.bids, 1, side);
      assert.equal(!!again.b.pos(), side === 'buy');
      await again.same(side);
      if (side === 'buy') {
        await again.step(OUT);
        assert.equal(again.b.pos(), null);
        await again.same('판 뒤');
      }
    } finally { await again.s.close(); }
  }
});
}

test('손실 한도는 팔지 않고, 이탈 신호는 손실 한도 중에도 업비트로 매도 1건을 보낸다(실제 서버)', async () => {
  const r = await rig();
  try {
    await r.start();
    for (let i = 0; i < 3; i++) await r.buy(1e5);
    const bids = r.up.bids;
    await r.step(50000);
    await r.bar(50000); // 간격 아래로 마감해도 손실 한도 중에는 더 사지 않는다
    assert.ok(r.b.m.guard.tripped);
    assert.deepEqual([r.up.asks, r.up.bids, r.b.pos().buys], [0, 3, 3], '손실 한도만으로는 팔지 않는다');
    r.b.up = false;
    r.b.now = (Math.floor(r.b.now / 86400000) + 1) * 86400000;
    await r.step(50000, 6000);
    assert.deepEqual([r.b.ind().signal, r.up.asks, r.b.pos(), r.b.e().running], ['on', 1, null, true]);
    await r.same();
    for (const p of [90000, 1e5]) await r.bar(p);
    assert.deepEqual([r.up.asks, r.up.bids], [1, bids]);
  } finally { await r.s.close(); }
});

for (const plan of ['gone', 'lost', 'lost5xx']) {
  test(`이탈 매도 응답 없음(${plan}): 확인한 뒤에만 다시 내고 두 번 팔지 않는다`, async () => {
    const r = await rig();
    try {
      await r.start();
      await r.bar(1e5);
      await r.buy(1e5);
      r.up.plans.push({ [plan]: true });
      r.b.up = false;
      r.b.now = (Math.floor(r.b.now / 86400000) + 1) * 86400000;
      await r.step(95000, 6000);
      for (let i = 0; i < 4; i++) await r.step(95000);
      assert.deepEqual([r.up.asks, r.b.pos(), r.b.e().state.pendingOrder, r.b.e().running, r.b.e().state.cycle.no], [1, null, null, true, 2]);
      assert.deepEqual([r.b.notices('exit').length, r.b.notices('exit-fail').length], [1, 0]);
      await r.same();
    } finally { await r.s.close(); }
  });
}

/** 무작위 한 걸음: 가격·부분 체결·거부·응답 없음·신호 바뀜·추가 매수 봉. 가격은 평균 아래부터 익절선 위까지 오간다 */
async function shake(r, rnd) {
  let price = 0;
  if (r.old === true) price = Math.round(1e5 * (rnd() < 0.12 ? 1.08 + rnd() * 0.03 : 0.965 + rnd() * 0.06));
  else {
    // 한 번에 사는 규칙은 오르내림이 이어져야 벌기도 한다: 95,000~125,000원 사이를 걷는다
    // 눌림목은 고점에서 내려와도 팔지 않으므로 산 가격 아래까지 더 자주 오가게 한다
    r.px = Math.min(125000, Math.max(r.old ? 95000 : 92000, (r.px || 1e5) * (1 + (rnd() - (r.old ? 0.48 : 0.5)) * (r.old ? 0.09 : 0.12))));
    price = Math.round(r.px);
  }
  const x = rnd();
  r.up.plans = x < 0.12 ? [{ part: 0.6 }] : x < 0.18 ? [{ status: 400 }] : x < 0.24 ? [{ lost: true }] : x < 0.3 ? [{ gone: true }] : [];
  if (rnd() < (r.b.up ? (r.old === true ? 0.06 : r.old ? 0.02 : 0.05) : 0.5)) r.b.up = !r.b.up;
  r.b.dip = rnd() < 0.9;
  await r.bar(price, rnd() < 0.15 ? 96 : 1);
  r.b.dip = false;
  r.up.plans = [];
  return price;
}
const settleOrders = async (r, price) => {
  if (!r.b.e().running) { r.b.now += 31000; await r.start(); }
  for (let i = 0; i < 3 && r.b.e().state.pendingOrder; i++) await r.step(price);
};

for (const [name, old] of RULES) {
test(`${name} · 무작위 가격·부분 체결·거부·응답 없음에서도 기록이 맞고 종목 한도를 넘지 않으며, 매도는 산 때의 규칙대로만 한다`, async () => {
  const r = await rig({ old, ...(old === true ? {} : { account: { maxLossPct: 90 } }) }); // 손실 한도에 닿아 매수가 그치지 않게
  let seed = 10;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  try {
    await r.start();
    for (let i = 0; i < (old === false ? 400 : 160); i++) {
      const price = await shake(r, rnd);
      await settleOrders(r, price);
      assert.equal(r.b.e().state.buyBlock, '', `${i}`);
      await r.same(`${i}번째`);
      assert.ok((r.b.pos()?.cost || 0) <= 100000 + 1);
    }
    assert.ok(r.up.bids > (old === true ? 40 : 15) && r.up.asks > 5, `매수 ${r.up.bids}건 · 매도 ${r.up.asks}건`);
    const sold = r.b.logs.filter((l) => l.kind === 'sell');
    assert.equal(sold.length, r.up.asks);
    if (old !== true) {
      assert.ok(sold.every((l) => (old ? l.trail && !l.stop && !l.exit : (l.stop || l.exit) && !l.trail) && !l.take && !l.cut));
      if (!old) assert.ok(sold.some((l) => l.stop) && sold.some((l) => l.exit) && sold.filter((l) => l.stop).every((l) => l.pnl < 0));
      assert.ok(sold.some((l) => l.pnl > 0) && sold.some((l) => l.pnl < 0));
      return;
    }
    assert.ok(sold.every((l) => (l.take ? l.pnl > 0 : l.exit || l.cut)));
    assert.ok(sold.some((l) => l.take) && sold.some((l) => l.exit && l.pnl < 0) && sold.some((l) => l.cut));
    for (const l of sold.filter((x) => x.cut)) {
      const last = r.b.logs.filter((x) => x.kind === 'buy' && x.at < l.at).at(-1);
      // 응답을 놓친 매수는 1분쯤 뒤에 찾는다. 시간은 주문을 보낸 때부터 센다
      assert.ok(l.at - last.at >= (/지난 매수/.test(last.msg) ? 57 : 60) * 60000, `다 산 지 ${(l.at - last.at) / 60000}분 뒤`);
    }
  } finally { await r.s.close(); }
});

test(`${name} · 번 돈 다시 투자: 고장과 다시 켜기가 섞여도 센 손익 = 업비트에서 실제로 늘고 준 돈, 서버 한도에 걸리는 주문은 보내지 않는다`, async () => {
  const r = await rig({ old, ...(old === true ? {} : { account: { maxLossPct: 90 } }), reinvest: true, params: { budgetKrw: 60000 }, env: { MAX_ORDER_KRW: '61000', MAX_MARKET_KRW: '62000' } });
  let seed = 10;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  let flat = 0;
  let most = 0;
  let least = Infinity;
  try {
    await r.start();
    for (let i = 0; i < 200; i++) {
      const price = await shake(r, rnd);
      if (rnd() < 0.1) { r.b.m.flush(); r.b.make(); r.b.now += 31000; await r.start(); }
      await settleOrders(r, price);
      // 사용자가 물린 채 직접 팔 때도 있다(앞쪽에서는 자주)
      if (r.b.pos() && price < 99000 && rnd() < (i < 40 ? 0.5 : 0.05)) { await r.b.e().sellPosition(); await r.idle(); await settleOrders(r, price); }
      await r.same(`${i}번째`);
      const st = r.b.e().state;
      assert.ok(Math.abs(st.reinvest.gain - st.realizedPnl) < 1e-3, `${i}번째 ${st.reinvest.gain} = ${st.realizedPnl}`);
      most = Math.max(most, r.b.e().params.budgetKrw);
      least = Math.min(least, r.b.e().params.budgetKrw);
      assert.ok((r.b.pos()?.cost || 0) <= 62001);
      if (!r.b.pos()) {
        flat += 1;
        assert.ok(Math.abs(r.up.krw - 1e6 - st.reinvest.gain) < 20, `${i}번째 업비트 ${r.up.krw - 1e6} = 기록 ${st.reinvest.gain}`);
      }
    }
    assert.ok(flat > 5);
    assert.ok(most > 60000 && least < 60000, `쓸 돈 ${least}~${most}`);
    assert.deepEqual(r.b.logs.filter((l) => /초과|한도 .*넘/.test(l.msg)).map((l) => l.msg), []);
  } finally { await r.s.close(); }
});
}

test('새 .env.example 그대로 켜면: 서버 엔진의 실거래 모드에서 사고팔고 모두 정지해도 업비트에 주문·취소 요청이 0건', async () => {
  const env = parseEnv(fs.readFileSync(new URL('../server/.env.example', import.meta.url), 'utf8'));
  const { PORT, LOCAL_TOKEN, UPBIT_ACCESS_KEY, UPBIT_SECRET_KEY, ...rest } = env;
  let clock = Math.floor(Date.now() / BAR) * BAR + 60000;
  const s = await serve({ env: { DRY_RUN: undefined, ...rest }, now: () => clock });
  s.upbit.now = () => clock;
  try {
    const st = defaultSettings2();
    st.slots = st.slots.slice(0, 1);
    for (const mode of ['paper', 'live']) {
      const r = await s.call('POST', '/api/engine/import', { mode, settings2: st, force: true });
      assert.equal(r.status, 200, r.body.message);
      for (let i = 0; i < 100 && !(s.server.engine.manager.getPrice('KRW-BTC') > 0); i++) await sleep(10);
      const x = await s.call('POST', '/api/engine/start', { ids: ['s1'], confirmPhrase: '실거래 시작' });
      assert.equal(x.body.results[0].ok, true, x.body.results[0].error);
      const e = s.server.engine.manager.get('s1');
      clock = (Math.floor(clock / BAR) + 1) * BAR + 6000;
      for (let i = 0; i < 100 && !e.state.position; i++) { s.server.engine.tick(); await sleep(10); }
      assert.equal(e.state.position?.buys, 1, mode);
      assert.equal(e.state.position.dryRun, mode === 'live');
      await s.call('POST', '/api/engine/sell', { id: 's1' });
      assert.equal(e.state.position, null);
      await s.call('POST', '/api/engine/halt');
    }
    assert.equal(s.upbit.writes, 0);
  } finally { await s.close(); }
});

test('화면을 거치지 않고 한도를 끄는 값(0·음수·글자)을 넣으면 서버가 거부한다', async () => {
  const s = await serve();
  try {
    const st = defaultSettings2();
    await s.call('POST', '/api/engine/import', { mode: 'paper', settings2: st });
    for (const account of [{ maxLossPct: -5 }, { maxLossPct: 1000 }, { maxLossPct: 'x' }, { maxLossPct: 0 }, { dailyMaxOrders: 0 }, { dailyMaxOrders: -1 }, { dailyLossLimit: { on: true, pct: -5 } }]) {
      const n = structuredClone(st);
      Object.assign(n.account, account);
      assert.equal((await s.call('PUT', '/api/engine/settings', { settings2: n })).status, 400, JSON.stringify(account));
    }
    assert.equal((await s.call('PUT', '/api/engine/settings', { settings2: st })).status, 200);
  } finally { await s.close(); }
  const a = defaultSettings2();
  const b = structuredClone(a);
  b.account.dailyMaxOrders = 0;
  assert.equal(raisesLimits(a, b), true, '0은 제한 없음이라 늘리는 것이다');
});

test('전체 손실 한도는 시작한 종목의 한도만 더한다. 쉬는 종목을 추가해도 늘거나 꺼지지 않는다', async () => {
  const b = bench({ old: true, slots: [defaultSlot('s1'), defaultSlot('s2', 'KRW-ETH')] });
  for (const v of [1e9, -1e9, NaN]) {
    b.settings.slots[1].params.infinite.budgetKrw = v;
    if (!b.e().running) await b.m.start('s1');
    assert.equal(b.m.lossView().limit, 20000, String(v));
  }
  await b.buy(3);
  await b.tick(70000);
  assert.ok(b.m.guard.tripped);
  assert.deepEqual([!!b.pos(), b.e().running, b.count('sell')], [true, true, 0]);
  // 다른 종목을 멈춰도 함께 센 손실만큼 한도에 남는다
  const c = bench({ slots: [defaultSlot('s1'), defaultSlot('s2', 'KRW-ETH')] });
  await c.m.startAll();
  await c.bar();
  c.m.stop('s2');
  await c.m.get('s2').sellPosition();
  assert.equal(c.m.lossView().limit, 40000);
});

test('09:00 직후: 오늘 일봉이 아직 없으면 어제 종가가 확정 전일 수 있어 기다린다(시계가 빠른 경우 포함)', async () => {
  const at = () => bench({ now: Date.UTC(2026, 11, 1, 23, 59, 0) });
  const b = at();
  await b.m.start('s1');
  b.noToday = true;
  await b.bar();
  assert.equal(b.pos(), null);
  b.noToday = false;
  await b.beat(16000);
  assert.equal(b.pos()?.buys, 1, '새 일봉이 보이면 판단');
  const c = at();
  await c.m.start('s1');
  c.noToday = true;
  await c.bar();
  for (let i = 0; i < 5; i++) await c.beat(29000);
  assert.equal(c.pos(), null);
  for (let i = 0; i < 4; i++) await c.beat(29000);
  assert.equal(c.pos()?.buys, 1, '거래가 뜸한 종목은 3분 뒤 어제 일봉으로 판단');
});
