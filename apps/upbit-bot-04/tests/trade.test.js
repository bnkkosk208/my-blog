// 체결 한 건의 장부 계산과, 봇이 실제 로컬 서버를 거쳐 사고파는 길. 가짜 시계·가짜 업비트(실제 네트워크 없음)
// 실행: node --test tests/trade.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { LiveBroker } from '../lib/brokers.js';
import { AccountLimits } from '../lib/bot-manager.js';
import { openPosition } from '../lib/bot.js';
import { kstDateKey } from '../lib/candles.js';
import { realizedPnl, money } from '../lib/market-rules.js';
import { createApp, loadConfig } from '../server/server.js';
import { bench, dayBars, settle, BTC, OPEN, TARGET, T0, D0, DAY } from './helpers.js';

test('openPosition: 산 가격은 수수료를 뺀 평균 체결가, 원가는 수수료 포함, 산 시각은 주문을 보낸 시각', () => {
  const p = openPosition({ price: 80000000, qty: 0.00125, krw: 100000, fee: 50 }, 5, BTC);
  assert.deepEqual([p.market, p.qty, p.avgPrice, p.cost, p.enteredAt, p.dryRun, !!p.exit], [BTC, 0.00125, 80000000, 100050, 5, false, false]);
  assert.equal(openPosition({ price: 1, qty: 2, krw: 2, fee: 0.001, dryRun: true }, 5, BTC).dryRun, true);
});

test('실현손익 = 매도 순수령액 − 원가. 로그와 다음 날의 몫에 같은 값이 쓰인다', async () => {
  const b = bench({ krw: 200000 });
  await b.start();
  await b.tick(TARGET);
  const { cost, qty } = b.pos();
  await b.tick(110000);
  assert.equal((await b.e().sellPosition()).ok, true);
  const [sell] = b.fills('sell');
  assert.equal(sell.qty, qty);
  assert.equal(sell.pnl, money(sell.krw - sell.fee - cost));
  assert.equal(realizedPnl({ net: sell.krw - sell.fee, cost, soldQty: qty, boughtQty: qty }), sell.pnl);
  assert.ok(Math.abs((await b.broker.getBalance()).krw - (200000 + sell.pnl)) < 0.02);
  assert.equal(b.st().realizedPnl, sell.pnl);
});

test('AccountLimits.canBuy: max 10, 보유 1이면 7회까지(이번 매수·그 매도·보유분의 매도를 남긴다)', () => {
  const mk = (count) => new AccountLimits({
    state: { dailyCount: { date: kstDateKey(T0), count }, dailyPnl: { date: kstDateKey(T0), pnl: 0, base: 0 }, buyHalt: null },
    getSettings: () => ({ dailyMaxOrders: 10 }), now: () => T0, holdingCount: () => 1
  });
  assert.deepEqual([6, 7, 8, 9].map((n) => mk(n).canBuy().ok), [true, true, false, false]);
});

test('한 번에 하나: 같은 순간에 시세가 몰려와도 매수는 한 번, 직접 매도와 손절이 겹쳐도 매도는 한 번', async () => {
  const b = bench({ markets: [BTC] });
  await b.start();
  b.now += 1000;
  for (let i = 0; i < 5; i++) { b.quote(BTC, TARGET + i); b.m.heartbeat(); }
  await settle(b.m);
  assert.equal(b.fills('buy').length, 1);
  b.now += 1000;
  const manual = b.e().sellPosition();
  b.quote(BTC, 98000);
  const again = b.e().sellPosition();
  await Promise.all([manual, again]);
  await settle(b.m);
  assert.deepEqual([b.fills('sell').length, b.pos()], [1, null]);
});

test('저장: 보유분은 껐다 켜도 그대로고, 정지한 날 직접 팔 수 있다', async () => {
  const b = bench();
  await b.start();
  await b.tick(TARGET);
  const pos = structuredClone(b.pos());
  b.reopen(T0 + DAY / 24);
  assert.deepEqual([b.pos(), b.e().running], [pos, false]);
  b.quote(BTC, 105000);
  assert.equal((await b.e().sellPosition()).ok, true);
  assert.deepEqual([b.pos(), b.e().running], [null, false]);
});

test('사고파는 동안 이 앱의 코드는 받은 함수로만 자료를 묻고 네트워크를 직접 쓰지 않는다', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error('막힘'); };
  try {
    const b = bench();
    await b.start();
    await b.tick(TARGET);
    await b.go(D0 + DAY + 5000);
    assert.deepEqual([b.fills('buy').length, b.fills('sell').length, calls], [1, 1, 0]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---------- 9. 실거래(가짜 업비트 + 실제 로컬 서버 코드) ----------
function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function fakeUpbit() {
  const st = { krw: 1000000, btc: 0, price: OPEN * 1000, n: 0, orders: new Map() };
  const json = (status, body) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => body });
  st.fetch = async (url, opt = {}) => {
    const u = new URL(url);
    if (u.pathname === '/v1/accounts') {
      return json(200, [
        { currency: 'KRW', balance: String(st.krw), locked: '0', avg_buy_price: '0' },
        ...(st.btc > 0 ? [{ currency: 'BTC', balance: st.btc.toFixed(8), locked: '0', avg_buy_price: '0' }] : [])
      ]);
    }
    if (u.pathname === '/v1/orders/chance') return json(200, { bid_fee: '0.0005', ask_fee: '0.0005', market: { bid: { min_total: '5000' } } });
    if (u.pathname === '/v1/orders' && opt.method === 'POST') {
      const b = JSON.parse(opt.body);
      const uuid = `00000000-0000-0000-0000-${String(++st.n).padStart(12, '0')}`;
      const vol = b.side === 'bid' ? Number(b.price) / st.price : Number(b.volume);
      const funds = vol * st.price;
      if (b.side === 'bid') { st.krw -= funds * 1.0005; st.btc += vol; } else { st.krw += funds * 0.9995; st.btc -= vol; }
      st.orders.set(uuid, { uuid, side: b.side, state: 'done', executed_volume: String(vol), paid_fee: String(funds * 0.0005), trades: [{ funds: String(funds), volume: String(vol) }] });
      return json(201, { uuid, side: b.side, state: 'wait' });
    }
    if (u.pathname === '/v1/order') {
      const o = st.orders.get(u.searchParams.get('uuid'));
      return o ? json(200, o) : json(404, { error: { name: 'order_not_found' } });
    }
    return json(404, { error: { name: 'not_found' } });
  };
  return st;
}

test('6.1-9 실거래(가짜 서버): 봇이 산 만큼 서버 장부에 적히고, 더 많이 파는 주문은 over_position, 봇의 매도 뒤 장부가 빈다', async () => {
  const upbit = fakeUpbit();
  const port = await freePort();
  const TOKEN = 'trade-test-token';
  const config = loadConfig({
    PORT: String(port), DRY_RUN: 'false', UPBIT_ACCESS_KEY: 'FAKE-A', UPBIT_SECRET_KEY: 'FAKE-S',
    LOCAL_TOKEN: TOKEN, MAX_ORDER_KRW: '50000', DAILY_MAX_ORDERS: '10', ALLOWED_MARKETS: 'KRW-BTC'
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upbit-bot-trade-'));
  const server = createApp(config, { fetchImpl: upbit.fetch, log: () => {}, ledgerFile: path.join(dir, 'positions.json'), pollMs: 1, pollMax: 5 });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, p, body) => {
    const res = await fetch(base + p, { method, headers: { 'X-Local-Token': TOKEN, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  try {
    const broker = new LiveBroker({ baseUrl: base, getToken: () => TOKEN, pollMs: 1, pollMax: 20, botId: 'upbitbot04' });
    const b = bench({ mode: 'live', broker, markets: [BTC], getCaps: () => ({ maxOrderKrw: 50000 }) });
    b.prices[BTC] = OPEN * 1000;
    b.bars = (day) => dayBars(day).map((d) => ({ ...d, o: d.o * 1000, h: d.h * 1000, l: d.l * 1000, c: d.c * 1000 }));
    // 실제 서버에 다녀오므로 상태가 바뀔 때까지 시세를 보내며 기다린다
    const until = async (price, fn) => {
      upbit.price = price;
      for (let i = 0; i < 100 && !fn(); i++) { await b.tick(price); await new Promise((r) => setTimeout(r, 10)); }
      assert.ok(fn());
    };
    await b.start();
    await until(OPEN * 1000, () => b.day().status === 'ready');
    await until(TARGET * 1000, () => b.pos());
    const pos = b.pos();
    assert.ok(Math.abs(pos.cost - 50025) < 2, String(pos.cost));
    const ledger = Number((await call('GET', '/api/positions')).body.live['KRW-BTC']);
    assert.ok(Math.abs(ledger - pos.qty) < 1.5e-8, `${ledger} ${pos.qty}`);
    const over = await call('POST', '/api/orders', { market: 'KRW-BTC', side: 'ask', ord_type: 'market', volume: (ledger + 1e-7).toFixed(8), identifier: 'over-1' });
    assert.equal(over.body.code, 'over_position');
    await until(98000 * 1000, () => !b.pos());
    assert.equal(b.fills('sell')[0].sell, 'stop');
    assert.ok(Number((await call('GET', '/api/positions')).body.live['KRW-BTC'] || 0) < 2e-8);
    assert.equal(upbit.n, 2);
  } finally {
    await new Promise((r) => setTimeout(r, 30));
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
