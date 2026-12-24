// 추세 + 단타: 두 몫 분리와 합계, 추세 이탈, 재시작, 부분 체결, 수동 매도, 최소 주문, 손실 한도, 시작 전 한도 확인, 백테스트 대조
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluate, validateParams, STRATEGIES, hybridParts, unitOrderKrw, partsMatch } from '../lib/strategies.js';
import { runBacktest, HYBRID_ASSUMPTIONS } from '../lib/backtest.js';
import { mergeBuyPart, reduceParts } from '../lib/bot.js';
import { BrokerError, LiveBroker } from '../lib/brokers.js';
import { defaultSlot, startLimitError } from '../lib/slots.js';
import { createLedger } from '../server/ledger.js';
import { raisesLimits } from '../server/engine-host.js';
import { buildReport } from '../server/report.js';
import { hybridCardPoint, tradePoints, cardPointLines, buyHitNote } from '../ui/points.js';
import { holdingView } from '../ui/slots.js';
import { bench, makeDays, makeHours, settle, HOUR, DAY, T0 } from './helpers.js';

const P = { ...STRATEGIES.hybrid.defaults, gapMult: 2, splits: 3, budgetKrw: 100000 }; // 간격 1,000원, 추세 몫 70,000원, 단타 10,000원씩 3번
const CORE = unitOrderKrw({ budgetKrw: 70000 });
const UNIT = unitOrderKrw({ budgetKrw: 30000, splits: 3 });
const run = (o) => evaluate('hybrid', { days: makeDays(T0), hours: makeHours(T0), now: T0, params: P, price: 100000, memo: {}, ...o });
const core = { qty: 0.7, cost: 70000, avgPrice: 100000, buys: 1 };
const swing = (o = {}) => ({ qty: 0.1, cost: 9900, avgPrice: 99000, buys: 1, lastBuy: 99000, stage: 1, ...o });
const both = (s = swing()) => ({ qty: 0.7 + (s?.qty || 0), cost: 70000 + (s?.cost || 0), avgPrice: 100000, core, swing: s });
const hb = (o = {}) => bench({ strategy: 'hybrid', ...o });
/** 몫의 합 = 봇 기록 = 모의 계좌 */
function same(b, id = 's1', coin = 'BTC') {
  const p = b.pos(id);
  assert.ok(partsMatch(p), `몫의 합 ${JSON.stringify(p)}`);
  assert.ok(Math.abs((p?.qty || 0) - (b.paper.coins[coin]?.qty || 0)) < 1e-8, '계좌와 같음');
  if (p) assert.ok(Math.abs(p.cost - (p.core?.cost || 0) - (p.swing?.cost || 0)) < 1e-6, '원가의 합');
}

// ---------- 판단 ----------
test('판단: 우선순위와 몫. 추세 이탈 → 추세 몫 매수 → 단타(눌림 판단과 같은 답)', () => {
  const pick = (r) => [r.action, r.leg ?? null, r.amount ?? r.ratio ?? null];
  assert.deepEqual(pick(run({})), ['buy', 'core', CORE]);
  const down = makeDays(T0, { up: false });
  assert.equal(run({ days: down }).action, 'hold');
  assert.deepEqual(pick(run({ days: down, position: both(), price: 101000 })), ['sell', 'all', 1]);
  assert.deepEqual(pick(run({ position: both(null), memo: { ref: 100000 }, price: 99000 })), ['buy', 'swing', UNIT]);
  assert.equal(run({ position: both(null), memo: { ref: 100000 }, price: 99001 }).action, 'hold');
  assert.deepEqual(pick(run({ position: both(), price: 98000 })), ['buy', 'swing', UNIT]);
  assert.equal(run({ position: both(), price: 100000 }).action, 'sell', '단타 평단 99,000 + 1,000');
  assert.equal(run({ position: both(), price: 99999 }).action, 'hold', '추세 몫 평단은 섞이지 않는다');
  // 단타 몫만 떼어 눌림 전략에 넣은 답과 늘 같다
  const { swing: params } = hybridParts(P);
  for (const s of [null, swing(), swing({ buys: 3, lastBuy: 97000 }), swing({ stage: 2 })]) {
    for (let price = 95000; price <= 103000; price += 250) {
      const memo = { ref: 100500, peak: 101000 };
      const a = run({ position: both(s), price, memo });
      const b = evaluate('pullback', { days: makeDays(T0), hours: makeHours(T0), now: T0, params, position: s, price, memo });
      assert.deepEqual([a.action, a.kind, a.amount, a.ratio, a.memo], [b.action, b.kind, b.amount, b.ratio, b.memo]);
    }
  }
});

test('자료: 일봉이 오래되면 사지도 팔지도 않고, 1시간 봉이 없어도 추세 몫은 사고 추세가 꺾이면 판다', () => {
  const old = makeDays(T0 - DAY, { up: false });
  assert.equal(run({ days: old }).action, 'hold');
  assert.equal(run({ days: old, position: both(null) }).action, 'hold');
  assert.equal(run({ hours: [] }).leg, 'core');
  assert.equal(run({ hours: [], position: both(null), memo: { ref: 200000 } }).action, 'hold');
  assert.equal(run({ hours: [], days: makeDays(T0, { up: false }), position: both() }).leg, 'all');
});

test('값 검증: 기본값 통과, 범위, 추세 몫과 단타 1회분은 각각 10,000원 이상', () => {
  const ok = (o) => validateParams('hybrid', { ...P, ...o }).ok;
  assert.equal(ok({}), true);
  for (const bad of [{ budgetKrw: 99999 }, { maDays: 4 }, { maDays: 101 }, { corePct: 29 }, { corePct: 91 }, { corePct: 70.5 }, { gapMult: 0.9 }, { splits: 11 }, { corePct: NaN }]) assert.equal(ok(bad), false, JSON.stringify(bad));
  assert.equal(ok({ corePct: 90, budgetKrw: 299999 }), false);
  assert.equal(ok({ corePct: 90, budgetKrw: 300000 }), true);
  assert.equal(ok({ corePct: 30, splits: 1, budgetKrw: 33333 }), false, '추세 몫이 10,000원 미만');
  assert.equal(ok({ corePct: 30, splits: 1, budgetKrw: 33334 }), true);
  assert.equal(defaultSlot('s1').strategyId, 'hybrid');
});

test('몫 계산: 매도는 단타부터 줄이고 모자란 만큼만 추세 몫에서 빼며, 원가는 몫마다 따로다', () => {
  let p = mergeBuyPart(null, { qty: 0.7, price: 100000, krw: 70000, fee: 0 }, 1, 'KRW-BTC', 'core');
  p = mergeBuyPart(p, { qty: 0.1, price: 99000, krw: 9900, fee: 0 }, 2, 'KRW-BTC', 'swing');
  assert.deepEqual([p.qty, p.core.qty, p.swing.qty, p.swing.lastBuy, p.swing.buys, p.buys], [0.8, 0.7, 0.1, 99000, 1, 2]);
  let r = reduceParts(p, 0.05, 100000);
  assert.deepEqual([r.position.qty, r.position.core, r.position.swing.qty], [0.75, p.core, 0.05]);
  assert.ok(Math.abs(r.soldCost - 4950) < 1e-6);
  r = reduceParts(p, 0.3, 100000);
  assert.deepEqual([r.position.swing, r.position.core.qty, r.position.qty], [null, 0.5, 0.5]);
  assert.ok(Math.abs(r.soldCost - 9900 - 20000) < 1e-6);
  assert.equal(reduceParts(p, 0.8, 100000).position, null);
  // 남은 단타가 최소 주문보다 작으면 추세 몫에 합친다
  r = reduceParts(p, 0.06, 100000);
  assert.deepEqual([r.position.swing, r.position.core.qty, r.position.qty], [null, 0.74, 0.74]);
  assert.ok(partsMatch(r.position));
});

// ---------- 엔진 ----------
test('한 바퀴: 추세 몫 매수 → 단타 3번 → 절반 → 나머지 → 다시 단타. 추세 몫은 그대로고 합계가 늘 맞다', async () => {
  const b = hb();
  await b.m.start('s1');
  const c = structuredClone(b.pos().core);
  assert.ok(c.cost > 69900 && c.cost <= 70000);
  assert.deepEqual([b.pos().swing, b.e().state.memo.ref], [null, 100000]);
  const step = async (price) => { await b.tick(price); same(b); assert.deepEqual(b.pos().core, c); };
  await step(99000);
  await step(98000);
  await step(97000);
  await step(90000);
  assert.equal(b.pos().swing.buys, 3);
  assert.ok(b.pos().cost <= 100000);
  const q = b.pos().swing.qty;
  await step(99100);
  assert.equal(b.pos().swing.stage, 2);
  assert.ok(Math.abs(b.pos().swing.qty - q / 2) < 1e-7);
  await step(98500);
  assert.equal(b.pos().swing, null);
  assert.equal(b.e().state.memo.ref, 98500);
  assert.ok(b.e().state.realizedPnl > 0, '단타 손익은 단타 원가로만 계산');
  await step(97500);
  assert.equal(b.pos().swing.buys, 1);
  assert.deepEqual([b.count('buy'), b.count('sell'), b.e().running], [5, 2, true]);
  assert.deepEqual([...b.units].sort(), ['days', 'minutes/60']);
});

test('추세 이탈: 두 몫을 한 번에 모두 팔고 현금으로 기다리다, 다시 위가 되면 추세 몫부터 산다', async () => {
  const b = hb();
  await b.m.start('s1');
  await b.tick(99000);
  b.up = false;
  b.now = Date.UTC(2026, 11, 2, 0, 0, 6);
  await b.beat(0);
  assert.deepEqual([b.pos(), b.count('sell'), b.e().running], [null, 1, true]);
  same(b);
  await b.tick(80000);
  assert.equal(b.pos(), null);
  b.up = true;
  b.now = Date.UTC(2026, 11, 3, 0, 0, 6);
  await b.beat(0);
  assert.ok(b.pos().core && !b.pos().swing);
  assert.equal(b.e().state.memo.ref, 80000, '기준 고점은 다시 산 때의 가격');
});

test('재시작: 두 몫·단계·기준 고점을 이어 가고 두 번 사지 않는다. 멈췄다 시작하면 기준 고점만 새로 잡는다', async () => {
  const b = hb();
  await b.m.start('s1');
  await b.tick(103000);
  b.make();
  assert.equal(b.e().state.memo.ref, 103000);
  await b.m.start('s1');
  await b.tick(102000);
  assert.equal(b.pos().swing.buys, 1);
  await b.tick(103200);
  const p = structuredClone(b.pos());
  assert.equal(p.swing.stage, 2);
  b.make();
  await b.m.start('s1');
  assert.deepEqual([b.pos().core, b.pos().swing], [p.core, p.swing]);
  await b.tick(102600);
  assert.equal(b.pos().swing, null);
  assert.deepEqual(b.pos().core, p.core);
  same(b);
  await b.tick(110000);
  b.m.stop('s1');
  b.prices['KRW-BTC'] = 105000;
  await b.m.start('s1');
  await b.tick(104500);
  assert.deepEqual([b.pos().swing, b.e().state.memo.ref], [null, 105000]);
  assert.equal(b.count('buy'), 2);
});

test('주문 직후 꺼짐: 추세 몫·단타 몫 매수와 단타 매도를 잔고로 찾아 알맞은 몫에 넣는다', async () => {
  for (const [side, prices] of [['core', []], ['swing', [99000]], ['sell', [99000, 101000]]]) {
    const b = hb();
    const orderFn = side === 'sell' ? 'marketSell' : 'marketBuy';
    const real = b.broker[orderFn].bind(b.broker);
    if (side !== 'core') await b.m.start('s1');
    for (const p of prices.slice(0, -1)) await b.tick(p);
    if (side === 'sell') b.pos().dryRun = false;
    let snap = null;
    b.broker[orderFn] = async (m, k) => {
      await real(m, k);
      snap = structuredClone(b.saved);
      return new Promise(() => {});
    };
    if (side === 'core') b.m.start('s1');
    else {
      b.now += 2000;
      b.prices['KRW-BTC'] = prices.at(-1);
      b.m.onPrice('KRW-BTC');
    }
    for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
    assert.equal(snap.slots.s1.pendingOrder.leg, side === 'core' ? 'core' : 'swing');
    b.saved = snap;
    b.broker[orderFn] = real;
    b.make();
    await b.m.start('s1');
    await settle(b.m);
    same(b);
    assert.ok(b.pos().core.cost > 69900, side);
    if (side === 'core') assert.equal(b.pos().swing, null);
    if (side === 'swing') assert.equal(b.pos().swing.buys, 1);
    if (side === 'sell') assert.equal(b.pos().swing.stage, 2);
  }
});

test('부분 체결: 산 만큼·판 만큼만 알맞은 몫에 적고, 이탈 매도의 나머지는 다음에 마저 판다', async () => {
  const b = hb();
  const buy = b.broker.marketBuy.bind(b.broker);
  const sell = b.broker.marketSell.bind(b.broker);
  b.broker.marketBuy = (m, k) => buy(m, Math.floor(k * 0.8));
  await b.m.start('s1');
  assert.ok(Math.abs(b.pos().core.cost - 56000) < 100);
  b.broker.marketBuy = buy;
  await b.tick(99000);
  await b.tick(98000);
  await b.tick(97000);
  const c = structuredClone(b.pos().core);
  assert.equal(b.pos().swing.buys, 3);
  b.broker.marketSell = (m, q) => sell(m, q / 2); // 절반 주문의 절반만 체결
  const q = b.pos().swing.qty;
  await b.tick(99100);
  assert.ok(Math.abs(b.pos().swing.qty - q * 0.75) < 1e-7);
  assert.deepEqual(b.pos().core, c);
  same(b);
  b.up = false;
  b.now += DAY;
  await b.beat(0);
  assert.equal(b.pos().swing, null, '단타 몫부터 줄어든다');
  assert.ok(b.pos().core.qty < c.qty);
  same(b);
  b.broker.marketSell = sell;
  await b.tick(99000, 'KRW-BTC', 6000);
  assert.equal(b.pos(), null);
  same(b);
});

test('수동: 화면에서 팔면 모두 팔고 멈춘다. 직접 사면 비어 있을 때는 추세 몫, 있으면 단타 몫이고 몫마다 한도를 지킨다', async () => {
  const b = hb();
  await b.m.start('s1');
  await b.tick(99000);
  await b.e().sellPosition();
  assert.deepEqual([b.pos(), b.e().running], [null, false]);
  same(b);
  await b.tick(99000);
  assert.equal(b.pos(), null);

  const c = hb();
  assert.match((await c.m.manualBuy('s1', { krw: 80000 })).error, /추세 몫 한도/);
  assert.ok((await c.m.manualBuy('s1', { krw: 50000 })).position.core);
  assert.match((await c.m.manualBuy('s1', { krw: 31000, expectAdd: true })).error, /단타 몫 한도/);
  await c.m.start('s1');
  const r = await c.m.manualBuy('s1', { krw: 9995, expectAdd: true });
  assert.deepEqual([r.position.swing.buys, r.position.swing.lastBuy > 99900], [1, true]);
  assert.ok(r.position.core.cost < 50100, '추세 몫은 그대로');
  same(c);
  await c.tick(101200);
  assert.equal(c.pos().swing.stage, 2);
  assert.match((await c.m.manualBuy('s1', { krw: 6000, expectAdd: true })).error, /절반/);
});

/** 업비트 잔고를 마음대로 바꿀 수 있는 가짜 실거래 */
function liveBench(o = {}) {
  const w = { coin: 0, locked: 0, ledger: undefined, orders: [] };
  const broker = {
    kind: 'live',
    getChance: async () => ({ bidFee: 0.0005 }),
    getBalance: async () => ({ krw: 1e6, coins: { BTC: { qty: w.coin, locked: w.locked } } }),
    marketBuy: async (market, krw, price) => { const qty = Number((krw / price).toFixed(8)); w.coin += qty; w.orders.push(['buy', qty]); return { side: 'buy', market, price, qty, krw, fee: krw * 0.0005 }; },
    marketSell: async (market, qty, price) => { w.coin -= qty; w.orders.push(['sell', qty]); return { side: 'sell', market, price, qty, krw: qty * price, fee: qty * price * 0.0005 }; },
    ledgerQty: async () => (w.ledger === undefined ? w.coin : w.ledger),
    cancelAll: async () => 0
  };
  return { b: hb({ mode: 'live', broker, ...o }), w };
}

test('업비트에서 직접 판 만큼은 단타 몫이 줄어든 것으로 본다. 단타 매도가 추세 몫의 코인을 대신 팔지 않는다', async () => {
  const { b, w } = liveBench();
  await b.m.start('s1');
  await b.tick(99000);
  await b.tick(98000);
  const c = structuredClone(b.pos().core);
  w.coin = c.qty + 0.00001; // 단타 몫을 거의 다 직접 팔았다
  await b.tick(99600);
  assert.deepEqual(w.orders.filter((x) => x[0] === 'sell'), []);
  assert.deepEqual([b.pos().swing, b.pos().core, b.pos().qty], [null, c, c.qty]);
  assert.match(b.e().state.buyBlock, /단타 몫 기록을 비웠습니다/);
  await b.tick(90000);
  assert.equal(b.pos().swing, null, '새로 사지 않는다');
  assert.equal(b.e().running, true);
  b.up = false;
  b.now += DAY;
  await b.beat(0);
  assert.equal(b.pos(), null, '추세가 꺾이면 추세 몫은 판다');
});

test('합계가 어긋나거나 서버 장부와 다르면 새 매수를 멈추고 한 번 알린다. 매도는 하고, 다시 시작하면 다시 견준다', async () => {
  const b = hb();
  await b.m.start('s1');
  b.pos().core.qty -= 0.01;
  await b.tick(99000);
  await b.tick(97000);
  assert.equal(b.pos().swing, null);
  assert.match(b.e().state.buyBlock, /합이 보유 수량과/);
  assert.equal(b.count('error'), 1);
  assert.match((await b.m.manualBuy('s1', { krw: 6000, expectAdd: true })).error, /멈춘 상태/);
  b.up = false;
  b.now += DAY;
  await b.beat(0);
  assert.equal(b.pos(), null);

  const { b: l, w } = liveBench();
  await l.m.start('s1');
  assert.equal(l.e().state.buyBlock, '');
  w.ledger = l.pos().qty - 0.001;
  l.now += HOUR;
  await l.beat(0);
  assert.match(l.e().state.buyBlock, /서버 장부/);
  await l.tick(95000);
  assert.equal(l.pos().swing, null);
  l.m.stop('s1');
  w.ledger = undefined;
  await l.m.start('s1');
  assert.equal(l.e().state.buyBlock, '');
  await l.tick(93000);
  assert.equal(l.pos().swing.buys, 1);
});

test('LiveBroker.ledgerQty: 체결을 기다리는 주문이 있거나 DRY-RUN이면 견주지 않는다', async () => {
  let body = { ok: true, dryRun: false, live: { 'KRW-BTC': '0.5' }, dry: {}, pending: 0 };
  const lb = new LiveBroker({ getToken: () => 't', fetchImpl: async () => ({ ok: true, status: 200, json: async () => body }) });
  assert.equal(await lb.ledgerQty('KRW-BTC'), 0.5);
  assert.equal(await lb.ledgerQty('KRW-ETH'), 0);
  assert.equal(await lb.ledgerQty('KRW-BTC', true), null);
  body = { ...body, pending: 1 };
  assert.equal(await lb.ledgerQty('KRW-BTC'), null);
  body = { ...body, pending: 0, dryRun: true };
  assert.equal(await lb.ledgerQty('KRW-BTC'), null);
});

test('최소 주문: 절반이 5,000원보다 작으면 단타 몫을 모두 팔고, 너무 작아진 단타 몫은 추세 몫에 합친다', async () => {
  const b = hb();
  await b.m.start('s1');
  await b.tick(99000);
  b.pos().swing.qty = 0.06; // 약 6,000원
  b.pos().qty = Number((b.pos().core.qty + 0.06).toFixed(8));
  const c = structuredClone(b.pos().core);
  b.paper.coins.BTC.qty = b.pos().qty;
  await b.tick(168000); // 평단(원가 ÷ 수량)보다 간격만큼 위. 절반이면 5,040원이라 절반만 판다
  assert.equal(b.pos().swing.stage, 2);
  assert.deepEqual(b.pos().core, c);

  const d = hb();
  await d.m.start('s1');
  await d.tick(99000);
  Object.assign(d.pos().swing, { qty: 0.06, cost: 5900 });
  d.pos().qty = Number((d.pos().core.qty + 0.06).toFixed(8));
  await d.tick(99500);
  assert.equal(d.pos().swing, null, '모두 팔림');
  assert.equal(d.count('sell'), 1);

  const e = hb();
  await e.m.start('s1');
  await e.tick(99000);
  Object.assign(e.pos().swing, { qty: 0.04, cost: 3900, stage: 2 });
  e.pos().qty = Number((e.pos().core.qty + 0.04).toFixed(8));
  const qty = e.pos().qty;
  e.e().state.memo = { peak: 101000 };
  await e.tick(99000);
  assert.deepEqual([e.pos().swing, e.pos().qty, e.pos().core.qty, e.count('sell')], [null, qty, qty, 0]);
  assert.ok(partsMatch(e.pos()));
});

test('주문 실패: 몫·횟수는 그대로다. 단타 매수가 거절돼도 추세 이탈 매도는 한다', async () => {
  const b = hb();
  await b.m.start('s1');
  b.broker.marketBuy = async () => { throw new BrokerError('한도', 'over_market_budget'); };
  await b.tick(99000);
  assert.deepEqual([b.pos().swing, b.e().state.pendingOrder, b.e().running], [null, null, true]);
  b.up = false;
  b.now += DAY;
  await b.beat(0);
  assert.equal(b.pos(), null);
});

test('전체 손실 한도: 두 몫을 모두 팔고 전 종목을 멈춘다', async () => {
  const b = hb({ slots: [defaultSlot('s1', 'KRW-BTC'), defaultSlot('s2', 'KRW-ETH')] });
  await b.m.startAll();
  await b.tick(99000);
  assert.equal(b.m.lossView().limit, 40000);
  assert.ok(b.pos('s1').swing && b.pos('s2').core);
  b.prices['KRW-ETH'] = 70000;
  await b.tick(75000);
  assert.deepEqual([b.pos('s1'), b.pos('s2'), b.m.runningCount], [null, null, 0]);
  same(b);
  same(b, 's2', 'ETH');
});

// ---------- 한도 ----------
test('시작 전 한도: 추세 몫이 1회 최대보다 크면 나눠 사지 않고 시작을 막으며, 고칠 값을 알린다', async () => {
  const b = hb();
  b.settings.slots[0].safety.maxOrderPaper = CORE - 1;
  await assert.rejects(b.m.start('s1'), /1회 최대 주문금액.*추세 몫/);
  assert.deepEqual([b.pos(), b.e().running], [null, false]);
  b.settings.slots[0].safety.maxOrderPaper = CORE;
  await b.m.start('s1');
  assert.ok(b.pos().core);
  const s = defaultSlot('s1');
  const live = (o = {}) => startLimitError(s, { mode: 'live', maxOrderKrw: 70000, maxMarketKrw: 100000, ...o });
  assert.equal(live(), '', '.env.example의 기본 한도로 바로 시작');
  assert.match(live({ maxOrderKrw: 30000 }), /MAX_ORDER_KRW.*이상으로 올리/);
  assert.match(live({ maxMarketKrw: 40000 }), /MAX_MARKET_KRW/);
  s.safety.maxOrderLive = 30000;
  assert.match(live(), /1회 최대 주문금액\(실거래\)/);
  assert.equal(startLimitError(s, { mode: 'paper' }), '');
  const env = fs.readFileSync(new URL('../server/.env.example', import.meta.url), 'utf8');
  for (const line of ['DRY_RUN=true', 'MAX_ORDER_KRW=70000', 'MAX_MARKET_KRW=100000']) assert.match(env, new RegExp(`^${line}$`, 'm'));
});

test('기본값(종목당 50,000원·단타 1번): 추세 몫 35,000원, 단타 15,000원 한 번, 절반 매도도 최소 주문을 넘는다', async () => {
  const d = STRATEGIES.hybrid.defaults;
  assert.equal(validateParams('hybrid', d).ok, true);
  assert.equal(validateParams('hybrid', { ...d, splits: 3 }).ok, false, '3번이면 1회분이 5,000원이라 막는다');
  const b = hb({ krw: 100000, params: { splits: d.splits, budgetKrw: d.budgetKrw } });
  await b.m.start('s1');
  await b.tick(100000);
  assert.equal(Math.round(b.pos().core.cost / 100), 350);
  await b.tick(99000);
  assert.equal(b.pos().swing.buys, 1);
  assert.equal(Math.round(b.pos().swing.cost / 100), 150);
  assert.ok(b.pos().cost <= 50000);
  await b.tick(97000);
  assert.equal(b.pos().swing.buys, 1, '더 내려와도 다시 사지 않는다');
  const q = b.pos().swing.qty;
  await b.tick(100200);
  assert.equal(b.pos().swing.stage, 2);
  assert.ok(Math.abs(b.pos().swing.qty - q / 2) < 1e-7);
  assert.ok((q / 2) * 100200 > 5000);
  same(b);
});

test('휴대폰: 추세 몫을 늘리면 한 번에 쓰는 돈이 커지므로 한도 늘리기로 본다', () => {
  const a = { slots: [defaultSlot('s1')] };
  const n = structuredClone(a);
  n.slots[0].params.hybrid.corePct = 80;
  assert.equal(raisesLimits(a, n), true);
  assert.equal(raisesLimits(n, a), false);
});

test('서버 장부: 값이 올라 비싸게 산 단타 몫을 사고팔아도 묶인 돈이 추세 몫 원가로 돌아온다(한도가 새지 않음)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-hybrid-'));
  try {
    const file = path.join(dir, 'positions.json');
    let l = createLedger(file);
    l.add('live', 'KRW-BTC', 70000000, 70000);
    for (let i = 0; i < 20; i++) {
      l.add('live', 'KRW-BTC', 15000000, 30000); // 두 배 값에 30,000원
      l.sub('live', 'KRW-BTC', 7500000);
      l = createLedger(file);
      const spent = l.sub('live', 'KRW-BTC', 7500000);
      if (i === 0) { l.add('live', 'KRW-BTC', 7500000, spent); l.sub('live', 'KRW-BTC', 7500000); } // 거절된 매도 되돌림
      assert.ok(Math.abs(l.used('live', 'KRW-BTC') - 70000) < 1e-6, String(l.used('live', 'KRW-BTC')));
    }
    l.sub('live', 'KRW-BTC', 70000000);
    assert.deepEqual([l.get('live', 'KRW-BTC'), l.used('live', 'KRW-BTC')], [0, 0]);
    // 산 기록이 없는 옛 장부는 비율대로
    fs.writeFileSync(file, JSON.stringify({ version: 1, live: { 'KRW-BTC': 100 }, dry: {}, pending: {}, cost: { live: { 'KRW-BTC': 1000 }, dry: {} } }));
    l = createLedger(file);
    l.add('live', 'KRW-BTC', 100, 3000);
    assert.equal(l.sub('live', 'KRW-BTC', 150), 3500);
    assert.equal(l.used('live', 'KRW-BTC'), 500);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 화면·요약 ----------
test('카드: 추세 몫 / 단타 몫을 나눠 보여 주고, 가격선은 단타 몫의 것이다', () => {
  const view = (o) => {
    const result = run(o);
    const position = o.position || null;
    return hybridCardPoint({ result, position, running: true, price: o.price, maDays: 20, ...o, point: cardPointLines({ points: tradePoints({ result, position }), price: o.price }) });
  };
  const held = view({ position: both(), price: 99500 });
  assert.equal(held.head, '추세 위 · 단타 1번 삼');
  assert.deepEqual(held.lines.map((l) => [l.name, l.price]), [['단타 추가 매수선', 98000], ['단타 절반 매도선', 100000]]);
  assert.deepEqual(view({ position: both(null), price: 99500, memo: { ref: 100000 } }).lines.map((l) => [l.name, l.price]), [['단타 매수선', 99000]]);
  assert.match(view({ position: both(null), price: 100000, running: false }).text, /시작하면 현재가 −1\.0%부터/);
  assert.equal(view({ price: 100000 }).lines[0].name, '20일 평균');
  assert.equal(view({ price: 100000, position: both(), days: makeDays(T0, { up: false }) }).text, '추세 아래 · 모두 팔 차례예요');
  assert.equal(holdingView(both(), 100000, 'KRW-BTC').partsText, '추세 몫 70,000원 / 단타 몫 9,900원');
  assert.equal('partsText' in holdingView({ qty: 1, cost: 1, avgPrice: 1 }, 1, 'KRW-BTC'), false);
  assert.equal(buyHitNote({ running: true, buyBlock: 'x' }).text, '매수 멈춤');
});

test('요약 파일: 두 몫과 새 매수 멈춤을 담는다', () => {
  const slots = [defaultSlot('s1')];
  const r = buildReport({ mode: 'paper', now: T0, slots, states: { s1: { running: true, position: both(swing({ stage: 2 })), buyBlock: 'x' } }, prices: { 'KRW-BTC': 100000 } });
  const m = r.markets[0];
  assert.deepEqual([m.holding.core, m.holding.swing, m.holding.stage, m.buys_blocked, m.params.corePct], [{ qty: 0.7, cost: 70000 }, { qty: 0.1, cost: 9900, buys: 1 }, 2, true, 70]);
});

// ---------- 백테스트 ----------
const fx = JSON.parse(fs.readFileSync(new URL('./fixtures/pullback-dip.json', import.meta.url)));
const cases = JSON.parse(fs.readFileSync(new URL('./fixtures/hybrid-mix.json', import.meta.url)));
const hours = fx.bars.map(([o, h, l, c], i) => ({ t: (fx.t0 + i * 3600) * 1000, o, h, l, c }));

test('백테스트: 참조 구현(mix.py mix, mode 0)의 결과·낙폭·주문 수와 1e-9 안에서 같다', () => {
  for (const { start, r, ...params } of cases) {
    const x = runBacktest(hours, 'hybrid', params, { startIndex: start, initialKrw: 1 });
    [x.finalEquity, x.mdd, x.orders].forEach((v, i) => assert.ok(Math.abs(v - r[i]) <= 1e-9 * Math.abs(r[i]), `${JSON.stringify(params)} ${i}: ${v} vs ${r[i]}`));
    // 두 몫의 거래 손익을 더하면 전체 손익
    assert.ok(Math.abs(x.trades.reduce((a, t) => a + t.pnl, 0) - x.totalReturn) < 1e-9);
  }
});

test('백테스트 가정: 다시 살 때 불어난 돈을 다시 나누는 것과 실제 봇의 고정 한도 차이를 적는다', () => {
  const r = runBacktest(hours, 'hybrid', {});
  assert.equal(r.assumptions, HYBRID_ASSUMPTIONS);
  assert.ok(r.assumptions.some((t) => /다시 나눔.*실제 봇은 늘 처음 정한 한도/.test(t)));
  assert.equal(runBacktest(hours.slice(0, 10), 'hybrid').tradeCount, 0);
});
