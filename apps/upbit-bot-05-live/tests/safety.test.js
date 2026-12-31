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
import { dayOf } from '../lib/strategies.js';
import { defaultSettings2 } from '../lib/slots.js';
import { raisesLimits } from '../server/engine-host.js';
import { bench, dayBars, BTC, ETH, DAY, HOUR, MIN, OPEN, TARGET } from './helpers.js';

const TOKEN = 'safety-token';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ub05-safety-'));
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
    if (u.pathname === '/v1/ticker') return json(200, [{ market: 'KRW-BTC', trade_price: st.price, signed_change_rate: 0, acc_trade_price_24h: 1, timestamp: st.now() }]);
    if (u.pathname === '/v1/market/all') return json(200, []);
    if (u.pathname.startsWith('/v1/candles/')) {
      return json(200, dayBars(dayOf(st.now())).reverse().map((c) => ({ candle_date_time_utc: new Date(c.t).toISOString().slice(0, 19), opening_price: c.o, high_price: c.h, low_price: c.l, trade_price: c.c, candle_acc_trade_volume: 1 })));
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
    buy: (krw) => call('POST', '/api/orders', { slot: 's1', market: 'KRW-BTC', side: 'bid', ord_type: 'price', price: String(krw), identifier: `b-${n += 1}` }),
    sell: (v) => call('POST', '/api/orders', { slot: 's1', market: 'KRW-BTC', side: 'ask', ord_type: 'market', volume: String(v), identifier: `s-${n += 1}` }),
    ledger: async () => { const r = (await call('GET', '/api/positions')).body; return { qty: Number(r.live.s1 || 0), pending: r.pending }; },
    close: async () => { await sleep(30); await new Promise((r) => server.close(r)); }
  };
}

/** 실거래 봇 한 종목 + 실제 서버. step(가격)은 시간을 보내고 그 가격의 시세를 준다. nextDay(가격)는 다음 날 오전 9시로 간다 */
async function rig({ upbit = fakeUpbit(), account = {}, saved = null, ...o } = {}) {
  let b = null;
  const s = await serve({ env: { MAX_ORDER_KRW: '100000' }, upbit, ...o, now: () => b?.now ?? Date.now() });
  const broker = new LiveBroker({ baseUrl: s.base, getToken: () => TOKEN, pollMs: 1, pollMax: 5, botId: 'upbitbot05' });
  b = bench({ mode: 'live', broker, saved, markets: [BTC], getCaps: () => ({ maxOrderKrw: 100000, maxMarketKrw: 100000 }), account: { dailyMaxOrders: 1000, ...account } });
  const idle = async () => {
    for (let i = 0, calm = 0; i < 400 && calm < 4; i++) {
      await sleep(2);
      calm = b.e().busy || b.e().refreshing ? 0 : calm + 1;
    }
    await sleep(8);
  };
  const step = async (price, ms = MIN) => {
    b.now += ms;
    upbit.price = price;
    b.quote(BTC, price);
    b.m.heartbeat();
    await idle();
  };
  return {
    b, s, up: upbit, step, idle,
    nextDay: (price) => step(price, dayOf(b.now) + DAY + 10000 - b.now),
    /** 켜서 오늘 목표가까지 확인 */
    ready: async (price = OPEN) => {
      upbit.price = price;
      b.quote(BTC, price);
      await b.m.start('s1');
      await step(price, 1000);
    },
    /** 봇 기록(자투리 포함) = 서버 장부 = 업비트 */
    same: async (msg = '') => {
      const { botQty } = b.e();
      const l = await s.ledger();
      assert.equal(l.pending, 0, `${msg} 확인 중인 주문 없음`);
      assert.ok(Math.abs(l.qty - botQty) < 2e-8, `${msg} 장부 ${l.qty} = 봇 ${botQty}`);
      assert.ok(Math.abs(upbit.btc - botQty) < 2e-8, `${msg} 업비트 ${upbit.btc} = 봇 ${botQty}`);
    }
  };
}
/** 봇이 스스로 파는 두 가지. 되풀이해 불러도 팔 때가 유지된다 */
const SELLS = [['손절', 'stop', (r) => r.step(98000)], ['9시 매도', 'day', (r) => (dayOf(r.b.now) > dayOf(r.b.pos()?.enteredAt ?? 0) ? r.step(OPEN) : r.nextDay(OPEN))]];

for (const [name, kind, out] of SELLS) for (const lost of ['lost', 'lost5xx']) {
  test(`매수 응답 없음(${lost}, 실제로는 체결): 두 번 사지 않고, 기록과 서버 장부에 한 번 들어가 나중에 ${name}할 수 있다`, async () => {
    const r = await rig();
    try {
      await r.ready();
      r.up.plans.push({ [lost]: true });
      await r.step(TARGET);
      assert.equal(r.b.pos(), null);
      assert.equal(r.b.e().running, true);
      await r.step(TARGET, 31000);
      assert.ok(r.b.pos(), '산 것을 찾아 넣음');
      await r.same('찾은 뒤');
      for (const p of [OPEN, TARGET]) await r.step(p);
      assert.equal(r.up.bids, 1, '같은 날 더 사지 않는다');
      await out(r);
      assert.equal(r.b.pos(), null, '팔림');
      assert.equal(r.b.fills('sell')[0].sell, kind);
      await r.same('판 뒤');
    } finally { await r.s.close(); }
  });
}

test('매수 응답 없음(gone, 접수되지 않음): 확인한 뒤에도 그날은 다시 사지 않고, 다음 날에는 산다', async () => {
  const r = await rig();
  try {
    await r.ready();
    r.up.plans.push({ gone: true });
    await r.step(TARGET);
    for (const p of [TARGET, OPEN, TARGET]) await r.step(p, 31000);
    assert.deepEqual([r.b.pos(), r.b.st().pendingOrder, r.up.bids, r.b.day().status], [null, null, 0, 'done']);
    await r.same();
    await r.nextDay(OPEN);
    await r.step(TARGET);
    assert.equal(r.up.bids, 1);
    await r.same('다음 날');
  } finally { await r.s.close(); }
});

test('매수 응답 없음: 결과를 모르는 동안에는 그 돈도 종목 한도에 넣는다. 접수되지 않은 것으로 확인되면 푼다', async () => {
  let clock = Date.now();
  const s = await serve({ now: () => clock });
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
    const sent = 'b-5'; // 방금 보낸 것(b-1·2·3, s-4 다음)
    // 05호: 업비트에 없다고 해도 보낸 지 60초까지는 늦게 접수될 수 있어 그 돈을 묶어 둔다
    assert.equal((await s.call('GET', `/api/order?identifier=${sent}`)).body.code, 'order_not_found');
    assert.equal((await s.buy(60000)).body.code, 'over_market_budget');
    clock += 61000;
    assert.equal((await s.call('GET', `/api/order?identifier=${sent}`)).body.code, 'order_not_found');
    assert.equal((await s.buy(60000)).status, 200);
  } finally { await s.close(); }
});

for (const [name, kind, out] of SELLS) for (const plan of ['gone', 'lost', 'lost5xx']) {
  test(`${name} 응답 없음(${plan}): 멈추지 않고 결과를 확인한 뒤에만 다시 내며, 두 번 팔지 않는다`, async () => {
    const r = await rig();
    try {
      await r.ready();
      await r.step(TARGET);
      r.up.plans.push({ [plan]: true });
      await out(r);
      assert.equal(r.b.e().running, true);
      for (let i = 0; i < 3; i++) await out(r);
      assert.deepEqual([r.up.asks, r.b.pos(), r.b.st().pendingOrder, r.b.e().running], [1, null, null, true]);
      assert.deepEqual([r.b.notices(kind).length, r.b.notices('sell-fail').length], [1, 0]);
      await r.same();
    } finally { await r.s.close(); }
  });
}

for (const [name, , out] of SELLS) {
  test(`${name} · 업비트가 매도를 계속 거부하거나 연결이 끊겨도 봇은 멈추지 않고, 풀리면 판다`, async () => {
    const r = await rig();
    try {
      await r.ready();
      await r.step(TARGET);
      for (let i = 0; i < 5; i++) r.up.plans.push({ status: 400 });
      for (let i = 0; i < 4; i++) await out(r);
      assert.ok(r.b.pos());
      assert.ok(r.up.plans.length < 4, '다시 시도했다');
      assert.equal(r.b.e().running, true);
      r.up.down = true;
      for (let i = 0; i < 4; i++) await out(r);
      assert.equal(r.b.e().running, true);
      r.up.down = false;
      r.up.plans = [];
      for (let i = 0; i < 2; i++) await out(r);
      assert.equal(r.b.pos(), null);
      assert.equal(r.b.notices('sell-fail').length, 1);
      await r.same();
    } finally { await r.s.close(); }
  });

  test(`${name} · 주문 직후 꺼짐(봇과 서버 함께): 다시 켜면 장부와 봇 기록에 한 번만 들어가고 팔 수 있다`, async () => {
    for (const side of ['buy', 'sell']) {
      const r = await rig();
      const dir = tmp();
      let saved = null;
      await r.ready();
      if (side === 'sell') await r.step(TARGET);
      r.up.onPost = () => {
        fs.copyFileSync(path.join(r.s.dir, 'positions.json'), path.join(dir, 'positions.json'));
        saved = structuredClone(r.b.saved);
        r.up.onPost = null;
      };
      if (side === 'buy') await r.step(TARGET);
      else await out(r);
      assert.ok(saved.slots.s1.pendingOrder, '보내기 전에 저장했다');
      await r.s.close();
      const again = await rig({ dir, upbit: r.up, saved });
      try {
        again.b.now = r.b.now + 31000;
        await again.s.server.confirmPending();
        await again.ready(side === 'buy' ? TARGET : OPEN);
        assert.equal(!!again.b.pos(), side === 'buy');
        await again.same(side);
        await again.step(TARGET);
        assert.equal(again.up.bids, side === 'sell' && dayOf(again.b.now) > dayOf(r.b.fills('buy')[0].at) ? 2 : 1, `${side}: 산 날에는 다시 사지 않는다`);
        if (side === 'buy') {
          await out(again);
          assert.equal(again.b.pos(), null);
          await again.same('판 뒤');
        }
      } finally { await again.s.close(); }
    }
  });
}

test('손실 한도는 팔지 않고, 손절은 손실 한도 중에도 업비트로 매도 1건을 보낸다(실제 서버)', async () => {
  const r = await rig({ account: { maxLossPct: 3 } });
  try {
    await r.ready();
    await r.step(TARGET);
    await r.step(99500);
    assert.ok(r.b.m.guard.tripped);
    assert.deepEqual([r.up.asks, !!r.b.pos()], [0, true], '손실 한도만으로는 팔지 않는다');
    await r.step(98000);
    assert.deepEqual([r.up.asks, r.b.pos(), r.b.e().running], [1, null, true]);
    await r.same();
    await r.nextDay(OPEN);
    await r.step(TARGET);
    assert.deepEqual([r.up.asks, r.up.bids], [1, 1], '해제할 때까지 새로 사지 않는다');
  } finally { await r.s.close(); }
});

test('무작위 가격·부분 체결·거부·응답 없음·날 바뀜에서도 기록이 맞고, 하루 한 번만 사며, 매도는 손절과 9시 매도뿐이다', async () => {
  const r = await rig({ account: { maxLossPct: 90 } });
  r.up.krw = 100000;
  let seed = 10;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const bidDays = new Map();
  try {
    await r.ready();
    let px = OPEN;
    for (let i = 0; i < 400; i++) {
      const x = rnd();
      r.up.plans = x < 0.12 ? [{ part: 0.6 }] : x < 0.18 ? [{ status: 400 }] : x < 0.24 ? [{ lost: true }] : x < 0.3 ? [{ gone: true }] : x < 0.34 ? [{ status: 429 }] : [];
      const bids = r.up.bids;
      const next = rnd() < 0.2;
      px = Math.round(next ? (rnd() < 0.6 ? OPEN : px) : Math.min(112000, Math.max(94000, px * (1 + (rnd() - 0.38) * 0.08))));
      await (next ? r.nextDay(px) : r.step(px));
      r.up.plans = [];
      for (let k = 0; k < 3 && (k === 0 || r.b.st().pendingOrder); k++) await r.step(px);
      const day = dayOf(r.b.now);
      if (r.up.bids > bids) bidDays.set(day, (bidDays.get(day) || 0) + r.up.bids - bids);
      assert.equal(r.b.st().buyBlock, '', `${i}`);
      await r.same(`${i}번째`);
      const pos = r.b.pos();
      if (pos) {
        assert.equal(dayOf(pos.enteredAt), day, `${i}: 9시를 넘겨 들고 있지 않는다`);
        assert.ok(px > pos.avgPrice * 0.95 && !pos.exit, `${i}: 손절할 것을 들고 있지 않는다`);
        assert.ok(pos.cost <= 100001);
      }
    }
    assert.ok([...bidDays.values()].every((n) => n === 1), '하루 한 번만 산다');
    assert.ok(r.up.bids > 15 && r.up.asks > 15, `매수 ${r.up.bids}건 · 매도 ${r.up.asks}건`);
    const sold = r.b.fills('sell');
    assert.equal(sold.length, r.up.asks);
    assert.ok(sold.every((l) => ['stop', 'day'].includes(l.sell)));
    assert.ok(sold.some((l) => l.sell === 'stop') && sold.some((l) => l.sell === 'day' && l.pnl > 0) && sold.some((l) => l.sell === 'day' && l.pnl < 0));
  } finally { await r.s.close(); }
});

test('새 .env.example 그대로 켜면: 서버 엔진의 실거래 모드에서 사고팔고 모두 정지해도 업비트에 주문·취소 요청이 0건', async () => {
  const env = parseEnv(fs.readFileSync(new URL('../server/.env.example', import.meta.url), 'utf8'));
  const { PORT, LOCAL_TOKEN, UPBIT_ACCESS_KEY, UPBIT_SECRET_KEY, ...rest } = env;
  let clock = dayOf(Date.now()) + 3 * HOUR;
  const s = await serve({ env: { DRY_RUN: undefined, ...rest }, now: () => clock });
  s.upbit.now = () => clock;
  try {
    const st = defaultSettings2();
    const until = async (fn, msg) => {
      for (let i = 0; i < 300; i++) {
        if (fn()) return;
        clock += 100;
        s.server.engine.tick();
        await sleep(10);
      }
      assert.fail(msg);
    };
    for (const mode of ['paper', 'live']) {
      const r = await s.call('POST', '/api/engine/import', { mode, settings2: st, force: true });
      assert.equal(r.status, 200, r.body.message);
      s.upbit.price = OPEN;
      await until(() => s.server.engine.manager.quotes.fresh(BTC)?.price === OPEN, '시세');
      const x = await s.call('POST', '/api/engine/start', { ids: ['s1'], confirmPhrase: '실거래 시작' });
      assert.equal(x.body.results[0].ok, true, x.body.results[0].error);
      const e = s.server.engine.manager.get('s1');
      await until(() => e.state.day.status === 'ready', '목표가 확인');
      s.upbit.price = TARGET;
      await until(() => e.state.position, `${mode} 매수`);
      assert.equal(e.state.position.dryRun, mode === 'live');
      await s.call('POST', '/api/engine/sell', { id: 's1', mode, tradeNo: e.state.tradeNo }); // 05호는 확인 창에서 본 모드와 매매 번호가 있어야 판다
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

test('전체 손실 한도의 기준은 켠 종목이 처음 받은 몫의 합이다. 멈추거나 다시 켜도 늘거나 꺼지지 않는다', async () => {
  const b = bench();
  await b.start(['s1']);
  assert.equal(b.m.lossView().limit, 20000);
  await b.start(['s2']);
  assert.equal(b.m.lossView().limit, 40000);
  await b.tick(TARGET);
  await b.tick(TARGET, ETH);
  assert.ok(b.pos('s1') && b.pos('s2'));
  await b.tick(120000);
  b.m.stop('s2');
  await b.start(['s2']);
  assert.equal(b.m.lossView().limit, 40000, '번 뒤에 다시 켜도 그대로');
  b.settings.account.maxLossPct = 3;
  b.m.stop('s2');
  await b.tick(99500, ETH);
  await b.tick(99500);
  assert.ok(b.m.guard.tripped, '멈춘 종목의 손실도 함께 센다');
  assert.deepEqual([!!b.pos('s1'), !!b.pos('s2'), b.fills('sell').length], [true, true, 0]);
});
