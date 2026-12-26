// 종목 자유 선택(v0.6.0, spec 13장): 허용 검사, 아주 싼 코인의 수량·가격, 실거래 시작 → 매수 → 매도(가짜 업비트)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createApp, loadConfig } from '../server/server.js';
import { createLedger, toUnits, fromUnits } from '../server/ledger.js';
import { CONFIRM_PHRASE } from '../ui/live-gate.js';
import { fmtPrice } from '../ui/views.js';
import { acctDiffView } from '../ui/slots.js';
import { floor8, qtyTolerance } from '../lib/market-rules.js';
import { mergeBuy } from '../lib/bot.js';
import { defaultSettings2, defaultSlot } from '../lib/slots.js';
import { makeDays, makeBars, BAR } from './helpers.js';

const U = 100000000n;
const str = (u) => `${u / U}.${String(u % U).padStart(8, '0')}`;
const units = (s) => { const [a, b = ''] = String(s).split('.'); return BigInt(a) * U + BigInt(b.padEnd(8, '0')); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('가격 표시: 0.01원보다 싼 코인도 평단과 익절가가 구별된다', () => {
  assert.deepEqual([0.0006123, 0.0006215, 0.00004567, 0.01234, 0.5123, 1500].map(fmtPrice), ['0.0006123', '0.0006215', '0.00004567', '0.01234', '0.5123', '1,500']);
});

test('수량: 어떤 가격이든 팔 수량이 실제 산 수량과 서버 장부를 넘지 않고, 남는 것은 1원도 안 된다', () => {
  let seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub03-qty-'));
  try {
    for (const base of [0.00005, 0.0006, 0.003, 0.006, 0.02, 0.3, 50, 1.5e8]) {
      for (let i = 0; i < 400; i++) {
        let pos = null;
        let led = 0;
        let real = 0n;
        for (const krw of [12500, 25000, 75000, 225000, 162000]) {
          const price = base * (0.9 + rnd() * 0.2);
          const u = BigInt(Math.floor((krw / price) * 1e4)) * 10000n + BigInt(Math.floor(rnd() * 10000));
          real += u;
          led += toUnits(str(u));
          pos = mergeBuy(pos, { price, qty: Number(str(u)), krw, fee: krw * 0.0005 }, 1, 'KRW-X');
        }
        const have = Number(fromUnits(led));
        assert.ok(Math.abs(have - pos.qty) <= qtyTolerance(pos.qty), `${base}: 장부와 봇 기록`);
        assert.equal(acctDiffView({ mode: 'live', acctQty: Number(str(real)), botQty: pos.qty }).diff && base < 0.03, false, '화면에 계좌≠봇이 뜨지 않는다');
        const v = String(floor8(floor8(Math.min(pos.qty, Number(str(real))))));
        assert.match(v, /^\d+(\.\d{1,8})?$/);
        assert.ok(toUnits(v) <= led && units(v) <= real, `${base}: ${v} > ${str(real)}`);
        assert.ok(Number(real - units(v)) / 1e8 * base * 1.1 < 1);
        if (i === 0 && base < 0.03) {
          const l = createLedger(path.join(dir, `${base}.json`));
          l.add('live', 'KRW-X', led, 500000);
          l.sub('live', 'KRW-X', toUnits(v));
          assert.equal(l.get('live', 'KRW-X'), 0, '다 판 뒤 장부에 찌꺼기가 남지 않는다');
        }
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function fakeUpbit(market, price) {
  const st = { price, dayPrice: price, clock: Math.floor(Date.now() / BAR) * BAR + 60000, coin: 0n, krw: 1000000, sent: [], refused: [], orders: new Map() };
  const json = (status, body) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => body });
  st.fetch = async (url, opt = {}) => {
    const u = new URL(url);
    if (u.hostname !== 'api.upbit.com') throw new Error('업비트 외 호출 금지');
    if (u.pathname === '/v1/market/all') return json(200, [{ market, korean_name: '시험', english_name: 'T' }]);
    if (u.pathname.startsWith('/v1/candles/')) {
      const list = u.pathname.endsWith('/days') ? makeDays(st.clock, { price: st.dayPrice }) : makeBars(st.clock, { price: st.price, rise: true });
      return json(200, list.reverse().map((c) => ({ candle_date_time_utc: new Date(c.t).toISOString().slice(0, 19), opening_price: c.o, high_price: c.h, low_price: c.l, trade_price: c.c, candle_acc_trade_volume: 1 })));
    }
    if (u.pathname === '/v1/ticker') return json(200, (u.searchParams.get('markets') || '').split(',').map((m) => ({ market: m, trade_price: st.price, signed_change_rate: 0, acc_trade_price_24h: 1e9 })));
    if (u.pathname === '/v1/orders/chance') return json(200, { bid_fee: '0.0005', ask_fee: '0.0005', market: { bid: { min_total: '5000' } } });
    if (u.pathname === '/v1/accounts') return json(200, [{ currency: 'KRW', balance: String(st.krw), locked: '0' }, ...(st.coin > 0n ? [{ currency: market.split('-')[1], balance: str(st.coin), locked: '0', avg_buy_price: '0' }] : [])]);
    if (u.pathname === '/v1/orders' && opt.method === 'POST') {
      const b = JSON.parse(opt.body);
      const buy = b.side === 'bid';
      const v = buy ? (st.price < 1 ? BigInt(Math.floor((Number(b.price) / st.price) * 1e4)) * 10000n + 7777n : BigInt(Math.floor((Number(b.price) / st.price) * 1e8))) : units(b.volume);
      if (!buy && v > st.coin) { st.refused.push(b); return json(400, { error: { name: 'insufficient_funds_ask', message: '부족' } }); }
      st.sent.push(b);
      const funds = buy ? Number(b.price) : (Number(v) / 1e8) * st.price;
      st.coin += buy ? v : -v;
      st.krw += (buy ? -funds : funds) - funds * 0.0005;
      const uuid = `00000000-0000-0000-0000-${String(st.sent.length).padStart(12, '0')}`;
      st.orders.set(uuid, { uuid, side: b.side, state: 'done', executed_volume: str(v), paid_fee: String(funds * 0.0005), trades: [{ funds: String(funds), volume: str(v) }] });
      return json(201, { uuid });
    }
    if (u.pathname === '/v1/order') return json(200, st.orders.get(u.searchParams.get('uuid')));
    if (u.pathname.startsWith('/v1/orders')) return json(200, []);
    return json(404, { error: { name: 'not_found' } });
  };
  return st;
}

/** 실제 업비트에 붙지 않게 하는 가짜 웹소켓. 시세는 push로 보낸다 */
class FakeWS {
  static all = [];
  constructor() {
    this.readyState = 0;
    FakeWS.all.push(this);
    setTimeout(() => { if (!this.readyState) { this.readyState = 1; this.onopen?.(); } }, 0);
  }
  send() {}
  close() { this.readyState = 3; }
  static push(code, price) {
    for (const w of FakeWS.all) if (w.readyState === 1) w.onmessage?.({ data: JSON.stringify({ type: 'ticker', code, trade_price: price, signed_change_rate: 0, acc_trade_price_24h: 1e9, timestamp: Date.now() }) });
  }
}

async function boot(market, price, allowed) {
  const port = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub03-markets-'));
  const up = fakeUpbit(market, price);
  const config = loadConfig({ PORT: String(port), LOCAL_TOKEN: 'tok', DRY_RUN: 'false', UPBIT_ACCESS_KEY: 'FAKE-A', UPBIT_SECRET_KEY: 'FAKE-S', ALLOWED_MARKETS: allowed }, { processEnv: {} });
  const server = createApp(config, {
    fetchImpl: up.fetch, publicFetch: up.fetch, WebSocketImpl: FakeWS, engineTickMs: 0, enginePollMs: 10, now: () => up.clock, log: () => {},
    ledgerFile: path.join(dir, 'positions.json'), envFile: path.join(dir, '.env'), pollMs: 1, pollMax: 5
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const call = async (method, p, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { 'X-Local-Token': 'tok', 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return r.json();
  };
  const settings2 = defaultSettings2();
  settings2.slots = [defaultSlot('s1', market, 'live')];
  const start = () => call('POST', '/api/engine/import', { mode: 'live', settings2, resume: ['s1'], confirmPhrase: CONFIRM_PHRASE });
  const state = async () => (await call('GET', '/api/engine/state')).slots.s1;
  const until = async (fn, msg) => {
    for (let i = 0; i < 300; i++) { up.clock += 50; FakeWS.push(market, up.price); server.engine.tick(); await sleep(10); if (await fn()) return; }
    assert.fail(msg);
  };
  const close = async () => { await sleep(30); await new Promise((r) => server.close(r)); fs.rmSync(dir, { recursive: true, force: true }); };
  const seen = () => server.engine.manager.get('s1').getPrice(market);
  return { up, call, start, state, until, seen, close };
}

for (const [market, price] of [['KRW-SOL', 250000], ['KRW-BTT', 0.0006], ['KRW-BTC', 1.5e8]]) {
  test(`ALLOWED_MARKETS=*: ${market}(${price}원)을 실거래로 시작 → 한 번에 매수, 직접 두 번 매수 → 손절로 모두 매도`, async () => {
    const t = await boot(market, price, '*');
    try {
      assert.deepEqual((await t.start()).results, [{ id: 's1', ok: true }]);
      const nextBar = () => { t.up.clock = (Math.floor(t.up.clock / BAR) + 1) * BAR + 6000; };
      const dropped = async (msg) => {
        t.up.price = price * 1.1;
        await t.until(async () => (await t.state()).lastResult.indicators.stopGap < -0.13, `${msg} 오름`);
        assert.ok((await t.state()).state.position, '올라도 팔지 않는다');
        t.up.price = price * 0.945;
        await t.until(async () => !(await t.state()).state.position, `${msg} 매도`);
        assert.ok(Number(t.up.coin) / 1e8 * t.up.price < 1);
      };
      nextBar();
      await t.until(async () => (await t.state()).state.position?.buys === 1, '매수');
      await dropped('한 번에 산 것');
      // 직접 두 번 나눠 산 것도 수량을 남기거나 모자라지 않게 한 번에 판다
      t.up.price = price;
      await t.until(() => t.seen() === price, '새 시세');
      for (const [n, krw] of [[1, 20000], [2, 7000]]) {
        const r = await t.call('POST', '/api/engine/buy', { id: 's1', krw, expectAdd: n > 1, confirmPhrase: CONFIRM_PHRASE });
        assert.equal(r.result?.ok, true, JSON.stringify(r));
        assert.equal((await t.state()).state.position.buys, n);
      }
      await dropped('나눠 산 것');
      assert.deepEqual(t.up.sent.map((b) => [b.market, b.side]), ['bid', 'ask', 'bid', 'bid', 'ask'].map((x) => [market, x]));
      assert.equal(t.up.refused.length, 0, '업비트가 수량 부족으로 거부하지 않는다');
      await sleep(30);
      assert.deepEqual((await t.call('GET', '/api/positions')).live, {});
      assert.equal((await t.state()).state.buyBlock, '');
    } finally {
      await t.close();
    }
  });
}

test('목록이면 목록에 없는 종목은 엔진 시작도 주문도 막는다', async () => {
  const t = await boot('KRW-SOL', 250000, 'KRW-ETH, KRW-BTC');
  try {
    assert.equal((await t.start()).results[0].error, '서버 허용 마켓이 아닙니다');
    const r = await t.call('POST', '/api/orders', { market: 'KRW-SOL', side: 'bid', ord_type: 'price', price: '10000', identifier: 'x-1' });
    assert.ok(['market_not_allowed', 'engine_owner'].includes(r.code), r.code);
    assert.equal(t.up.sent.length, 0);
  } finally {
    await t.close();
  }
});
