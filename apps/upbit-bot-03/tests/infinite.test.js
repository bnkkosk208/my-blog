// 2배 물타기: 이탈 신호 경계, 15분봉 매수, 단계와 고정 금액, 익절, 재시작, 응답 없는 주문, 하루 횟수, 이탈 매도, 손실 한도(팔지 않음)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  evaluate, validateParams, dailyTrend, nextSignal, cycleProgress, freshCycle, MIN_UNIT_KRW, minBudgetKrw, budgetOk, STRATEGIES, PARAM_SPECS, BAR_MS, SIGNAL_BUY_MSG
} from '../lib/strategies.js';
import { BrokerError, LiveBroker } from '../lib/brokers.js';
import { canChangeStrategy, defaultSlot, defaultSettings2, normalizeSlot, startLimitError } from '../lib/slots.js';
import { mergeBuy, TOO_SMALL_MSG } from '../lib/bot.js';
import { createStore } from '../lib/store.js';
import { createLedger } from '../server/ledger.js';
import { raisesLimits, createEngineHost } from '../server/engine-host.js';
import { buildReport } from '../server/report.js';
import { bench, pairSettings, withToday, makeDays, makeBars, settle, HOUR, DAY, BAR, T0 } from './helpers.js';

const P = { ...STRATEGIES.infinite.defaults, budgetKrw: 250000, takePct: 5 };
/** 새 규칙으로 산 250,000원짜리 사이클 */
const CY = { ...freshCycle(), budget: 250000, unit: 6250, splits: 40, rule: 'double' };
const run = (o = {}) => evaluate('infinite', { days: makeDays(T0), bars: makeBars(T0, { rise: true }), now: T0, position: null, params: P, price: 100000, ...o });
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} ≠ ${b}`);
const flat = (last, n = 40) => makeDays(T0, { n }).map((d, i) => ({ ...d, c: i === n - 1 ? last : 100 }));
const sells = (b) => b.logs.filter((l) => l.kind === 'sell' || /매도 신호/.test(l.msg)).length;

// ---------- 이탈 신호 ----------
test('신호 경계: 종가가 평균과 같거나 바로 아래면 이탈, 바로 위면 아님. 소수 가격의 반올림 오차에 흔들리지 않는다', () => {
  for (const [last, on] of [[100, true], [100.0001, false], [99.9999, true]]) {
    assert.equal(nextSignal(null, flat(last), 20).on, on, String(last));
  }
  const odd = flat(0.1).map((d) => ({ ...d, c: 0.1 })); // 0.1을 20번 더한 평균은 0.1과 딱 같지 않다
  assert.equal(nextSignal(null, odd, 20).on, true);
  assert.equal(dailyTrend(flat(100).slice(0, 19), 20), null);
  assert.equal(nextSignal(null, flat(100).slice(0, 19), 20), null);
});

test('신호 상태: 같은 하루 봉이면 그대로, 새 봉에서만 바뀐다. 시작 시각은 상태가 이어진 첫 마감이다', () => {
  const days = [...makeDays(T0, { n: 40 })];
  const end = days.length - 1;
  days[end - 1] = { ...days[end - 1], c: 90000 };
  days[end] = { ...days[end], c: 90000 };
  const s = nextSignal(null, days, 20);
  assert.deepEqual([s.on, s.since, s.day], [true, days[end - 1].t + DAY, days[end].t]);
  assert.equal(new Date(s.since).getUTCHours(), 0, '오전 9시(KST)');
  assert.equal(nextSignal(s, days, 20), s);
  assert.equal(nextSignal(s, days.slice(0, -1), 20), s, '더 오래된 봉으로 되돌리지 않는다');
  assert.equal(nextSignal(s, [], 20), s);
  const next = nextSignal(s, [...days, { ...days[end], t: days[end].t + DAY, c: 200000 }], 20);
  assert.deepEqual([next.on, next.since], [false, days[end].t + 2 * DAY]);
  assert.notEqual(nextSignal(s, days, 10), s, '날수를 바꾸면 다시 센다');
});

// ---------- 이탈 신호 자동 매도(spec 10장) ----------
const POS = { qty: 1, cost: 100050, avgPrice: 100000 };
const down = (o = {}) => run({ days: makeDays(T0, { up: false }), position: POS, price: 90000, ...o });
/** 주문을 세는 실험대. 3단계(1만 + 2만 + 6만 원)까지 산 뒤 */
async function heldBench(o) {
  const b = bench({ ...o, old: true });
  b.orders = 0;
  const sell = b.broker.marketSell.bind(b.broker);
  b.sellPlan = null;
  b.broker.marketSell = async (...a) => { b.orders += 1; if (b.sellPlan) await b.sellPlan(sell, a); return sell(...a); };
  await b.m.start('s1');
  await b.buy(3);
  assert.equal(b.pos().buys, 3);
  return b;
}
const refuse = async () => { throw new BrokerError('거부', 'rejected'); };

test('판단: 확정된 이탈 신호면 손익과 상관없이 판다. 익절가를 넘었으면 익절, 5,000원보다 작으면 그대로 둔다', () => {
  for (const price of [5001, 50000, 100000, 104999]) {
    const r = down({ price });
    assert.deepEqual([r.action, r.kind, r.reason], ['sell', 'exit', '이탈 매도'], String(price));
  }
  assert.equal(down({ price: 105000 }).kind, 'take');
  const small = down({ price: 4999 });
  assert.deepEqual([small.action, small.reason], ['hold', TOO_SMALL_MSG]);
  assert.equal(down({ position: null }).action, 'hold');
  assert.equal(down({ price: 0 }).action, 'hold');
});

test('판단: 봉이 늦거나 자료가 잘못됐으면 팔지 않는다. 앞서 저장된 신호로도 팔지 않는다', () => {
  const days = makeDays(T0, { up: false });
  const old = nextSignal(null, days.slice(0, -1), 20);
  assert.equal(old.on, true);
  const broken = (c) => days.map((d, i) => (i === days.length - 1 ? { ...d, c } : d));
  for (const [name, d] of [['하루 늦음', days.slice(0, -1)], ['없음', []], ['모자람', days.slice(-19)], ['0', broken(0)], ['NaN', broken(NaN)], ['중간 0', days.map((x, i) => (i === days.length - 5 ? { ...x, c: 0 } : x))]]) {
    for (const signal of [null, old]) {
      const r = down({ days: d, signal });
      assert.deepEqual([r.action, r.indicators.wait], ['hold', 'nodata'], name);
    }
  }
  assert.equal(down({ signal: nextSignal(null, days, 10) }).action, 'sell', '날수를 바꿨으면 새 날수로 다시 본다');
});

test('판단: 신호가 없으면 매도는 익절뿐이다(이탈 주의 포함, 가격·산 돈을 바꿔 가며 확인)', () => {
  for (const cost of [10000, 125000, 250000]) {
    for (let price = 1000; price < 105000; price += 1000) {
      const r = run({ position: { qty: cost / 100050, cost, avgPrice: 100000 }, price, cycle: CY });
      assert.notEqual(r.action, 'sell', `${cost}/${price}`);
    }
  }
});

test('오전 9시 마감에 신호가 확정되면 전량 매도 1건, 멈추지 않고 기다렸다 풀리면 새 사이클', async () => {
  const b = await heldBench();
  b.now = Date.UTC(2026, 11, 1, 23, 59, 50);
  await b.tick(90000);
  assert.deepEqual([b.ind().signal, b.orders], ['caution', 0], '이탈 주의로는 팔지 않는다');
  await b.nextDay(false);
  assert.deepEqual([b.orders, b.pos(), b.e().running, b.e().state.cycle.no], [1, null, true, 2]);
  const log = b.logs.find((l) => l.kind === 'sell');
  assert.match(log.msg, /\(이탈 매도\)$/);
  assert.deepEqual([log.exit, log.take, log.manual, log.pnl < 0], [true, false, false, true]);
  const told = b.notices('exit');
  assert.deepEqual([told.length, told[0].cycle], [1, 1]);
  near(told[0].pnl, b.e().state.realizedPnl);
  await b.tick(90000);
  assert.deepEqual([b.ind().sold, b.ind().signal], [true, 'on']);
  const buys = b.count('buy');
  for (const p of [80000, 100000, 120000]) { b.prices['KRW-BTC'] = p; await b.bar(2); }
  b.make();
  await b.m.start('s1');
  await b.bar(2);
  await b.nextDay(false);
  assert.deepEqual([b.orders, b.count('buy'), b.notices('exit').length, b.ind().sold], [1, buys, 1, true], '신호 중에는 다시 켜도 사거나 또 알리지 않는다');
  b.prices['KRW-BTC'] = 100000;
  b.rise = true;
  await b.nextDay(true);
  assert.deepEqual([b.pos().buys, b.logs.filter((l) => l.kind === 'buy').at(-1).cycle, b.notices('signal-off').length], [1, 2, 1]);
  assert.equal(b.e().state.signal.sold, undefined);
});

test('9시에 꺼져 있었으면 켜서 신호를 확인한 때 판다. 새 하루 봉이 늦으면 올 때까지 기다린다', async () => {
  for (const late of [false, true]) {
    const b = await heldBench();
    b.up = false;
    b.now += 3 * DAY;
    if (late) b.dayAt = b.now - DAY;
    b.make();
    await b.m.start('s1');
    if (late) {
      await b.bar(3);
      assert.deepEqual([b.orders, !!b.pos(), b.ind().wait, b.notices().length], [0, true, 'nodata', 0]);
      b.dayAt = null;
      await b.bar();
    }
    assert.deepEqual([b.orders, b.pos(), b.notices('exit').length], [1, null, 1]);
  }
  // 봉을 아예 못 받는 동안에도 팔지 않는다
  const c = await heldBench();
  c.fail = new Error('끊김');
  await c.nextDay(false);
  await c.bar(4);
  assert.deepEqual([c.orders, !!c.pos()], [0, true]);
  c.fail = null;
  await c.bar();
  assert.deepEqual([c.orders, c.pos()], [1, null]);
});

test('예전 버전(v0.1.0·v0.2.0)이 남긴 신호 상태를 읽어도 보유분을 판다', async () => {
  const b = await heldBench();
  await b.m.stop('s1');
  const since = Math.floor(b.now / DAY) * DAY - DAY;
  for (const extra of [{}, { notifiedOn: true, notifiedDay: since, decidedDay: since }]) {
    const c = bench({ saved: structuredClone(b.saved), broker: Object.assign(Object.create(b.broker), { marketSell: async (m, qty, price) => ({ id: 'x', side: 'sell', market: m, price, qty, krw: qty * price, fee: 0, at: 0 }) }) });
    c.now = b.now;
    c.up = false;
    const s = c.saved.slots.s1;
    s.signal = { on: true, since, day: Math.floor(b.now / DAY) * DAY - DAY, ma: 101000, close: 99000, maDays: 20, market: 'KRW-BTC', ...extra };
    c.make();
    await c.m.start('s1');
    assert.deepEqual([c.pos(), c.count('sell'), c.notices('exit').length], [null, 1, 1]);
  }
});

test('이탈 매도 실패: 간격을 두고 다시 팔고, 실패는 신호마다 한 번만 알린다', async () => {
  const b = await heldBench();
  b.sellPlan = refuse;
  await b.nextDay(false);
  assert.deepEqual([b.orders, !!b.pos(), b.e().state.signal.exitFail, b.e().running], [1, true, true, true]);
  for (let i = 0; i < 120; i += 1) await b.tick(90000, 'KRW-BTC', 1000);
  assert.ok(b.orders >= 4 && b.orders <= 7, `2분 동안 ${b.orders}건`);
  b.make(); // 다시 켜도 또 알리지 않는다
  await b.m.start('s1');
  await b.nextDay(false);
  assert.deepEqual([b.notices('exit-fail').length, b.notices('exit').length, b.ind().exitFail], [1, 0, true]);
  b.sellPlan = null;
  await b.beat(61000);
  await b.tick(90000);
  assert.deepEqual([b.pos(), b.notices('exit').length, b.e().state.signal.exitFail, b.e().state.signal.sold], [null, 1, false, true]);
  // 풀렸다 다시 뜬 신호는 새로 알린다
  b.prices['KRW-BTC'] = 100000;
  await b.nextDay(true);
  await b.buy();
  assert.ok(b.pos());
  b.sellPlan = refuse;
  await b.nextDay(false);
  assert.equal(b.notices('exit-fail').length, 2);
});

test('익절가를 넘은 채 신호가 확정되면 매도는 한 번(익절)이다', async () => {
  const b = await heldBench();
  b.prices['KRW-BTC'] = 106000;
  await b.nextDay(false);
  await b.bar(2);
  assert.deepEqual([b.orders, b.pos(), b.notices('take-profit').length, b.notices('exit').length], [1, null, 1, 0]);
});

test('5,000원보다 작으면 주문을 되풀이하지 않고 기록을 남기며, 커지면 판다', async () => {
  const b = await heldBench();
  b.e().state.position = { ...b.pos(), qty: 0.04, cost: 4002 };
  await b.nextDay(false);
  await b.bar(4);
  assert.deepEqual([b.orders, b.pos().qty, b.ind().tooSmall, b.e().running], [0, 0.04, true, true]);
  assert.equal(b.logs.filter((l) => /매도 신호/.test(l.msg)).length, 0);
  await b.tick(126000);
  assert.deepEqual([b.orders, b.pos()], [1, null]);
});

test('정지한 종목은 팔지 않는다. 주문 줄에서 기다리는 사이 정지해도 팔지 않는다', async () => {
  const b = await heldBench();
  b.m.stop('s1');
  await b.nextDay(false);
  await b.bar(3);
  await b.tick(50000);
  assert.deepEqual([b.orders, !!b.pos()], [0, true]);
  const c = await heldBench();
  let free;
  c.m.lock(() => new Promise((r) => { free = r; }));
  c.up = false;
  c.now = (Math.floor(c.now / DAY) + 1) * DAY + 6000;
  c.m.heartbeat();
  for (let i = 0; i < 40; i += 1) await new Promise((r) => setImmediate(r));
  assert.equal(c.ind().signal, 'on');
  c.m.stop('s1');
  free();
  await settle(c.m);
  assert.deepEqual([c.orders, !!c.pos()], [0, true]);
});

test('하루 횟수·손실 한도·새 매수 멈춤 중에도 이탈 매도는 한다', async () => {
  const b = await heldBench({ account: { dailyMaxOrders: 4 } });
  await b.buy(2);
  assert.equal(b.e().state.exitOnly, true, '하루 횟수에 닿음');
  // 마감 봉을 놓쳐 같은 날(KST) 안에 신호가 확정된 것과 같은 상태: 자료만 아래로 바꾼다
  b.e().state.signal = null;
  b.e().days = makeDays(b.now, { up: false });
  b.e().state.buyBlock = '확인 필요';
  b.m.guard.tripped = { at: b.now, reason: 'x' };
  await b.tick(90000);
  assert.deepEqual([b.orders, b.pos(), b.notices('exit')[0].halted], [1, null, true]);
});

test('코인이 다른 주문에 묶여 있으면 멈추지 않고 풀린 뒤 판다', async () => {
  const b = await heldBench();
  const real = b.broker.getBalance.bind(b.broker);
  b.broker.getBalance = async () => { const x = await real(); const q = b.pos().qty; return { ...x, coins: { BTC: { qty: 0, locked: q } } }; };
  await b.nextDay(false);
  assert.deepEqual([b.orders, !!b.pos(), b.e().running, b.notices('exit-fail').length], [0, true, true, 1]);
  b.broker.getBalance = real;
  await b.beat(61000);
  await b.tick(90000);
  assert.deepEqual([b.orders, b.pos()], [1, null]);
});

test('Review: 신호 중에는 익절가를 넘었거나 직접 매도를 눌렀을 때 코인이 묶여 있어도 멈추지 않는다', async () => {
  for (const how of ['take', 'manual']) {
    const b = await heldBench();
    const real = b.broker.getBalance.bind(b.broker);
    b.broker.getBalance = async () => { const x = await real(); return { ...x, coins: { BTC: { qty: 0, locked: b.pos().qty } } }; };
    if (how === 'take') b.prices['KRW-BTC'] = 106000;
    await b.nextDay(false);
    if (how === 'manual') assert.match((await b.e().sellPosition()).error, /묶여 있습니다/);
    assert.deepEqual([b.orders, !!b.pos(), b.e().running, b.e().state.signal.exitFail, b.notices('exit-fail').length], [0, true, true, true, 1], how);
    b.broker.getBalance = real;
    await b.beat(61000);
    await b.tick(null);
    assert.deepEqual([b.orders, b.pos()], [1, null], how);
  }
});

test('Review: 서버가 봇이 산 수량보다 많다고 거부하면 장부 수량에 맞춰 판다(끝없이 거부되지 않는다)', async () => {
  const b = await heldBench();
  const led = Number((b.pos().qty * 0.98).toFixed(8));
  b.broker.ledgerQty = async () => led;
  b.sellPlan = async (sell, [, qty]) => { if (qty > led) throw new BrokerError('봇이 산 수량보다 많음', 'over_position'); };
  await b.nextDay(false);
  assert.deepEqual([b.orders, b.pos().qty], [1, led]);
  await b.tick(90000, 'KRW-BTC', 6000);
  assert.deepEqual([b.orders, b.pos()], [2, null]);
});

test('일부만 팔리면 남은 것을 이어서 팔고 끝났을 때 한 번 알린다', async () => {
  const b = await heldBench();
  const sell = b.broker.marketSell;
  let part = true;
  b.broker.marketSell = (m, q, ...a) => { const n = part ? q * 0.6 : q; part = false; return sell(m, n, ...a); };
  await b.nextDay(false);
  await b.tick(90000);
  assert.deepEqual([b.orders, b.pos(), b.notices('exit').length, b.logs.filter((l) => l.kind === 'sell').map((l) => l.part)], [2, null, 1, [true, false]]);
});

test('이탈 주의: 확정은 위인데 지금 가격이 평균과 같거나 아래면 사지 않는다. 해제 예정은 신호 중에 평균 위일 때다', () => {
  const ma = run().indicators.ma;
  assert.deepEqual([run({ price: ma }).action, run({ price: ma }).indicators.signal], ['hold', 'caution']);
  assert.equal(run({ price: ma * 1.0001 }).action, 'buy');
  const on = (price) => run({ days: makeDays(T0, { up: false }), price }).indicators;
  assert.deepEqual([on(200000).releasing, on(1000).releasing], [true, false]);
});

test('자료: 하루 봉이 모자라거나 오래됐으면 사지 않지만 마지막 확정 신호는 남는다', () => {
  assert.equal(run({ days: makeDays(T0, { n: 19 }) }).indicators.wait, 'nodata');
  const r = run({ days: makeDays(T0 - DAY) });
  assert.deepEqual([r.action, r.indicators.wait, r.indicators.signal], ['hold', 'nodata', 'off']);
  const pos = { qty: 1, cost: 100050, avgPrice: 100000 };
  assert.equal(run({ days: [], bars: [], position: pos, price: 105000 }).action, 'sell', '봉이 없어도 익절은 한다');
  assert.equal(run({ price: 0, position: pos }).action, 'hold');
});

test('15분봉: 막 마감된 봉이 평균 위일 때만, 봉마다 한 번, 5분 넘게 늦지 않았을 때만 산다', () => {
  assert.equal(run().action, 'buy');
  assert.equal(run().bar, T0 - BAR_MS);
  const ma = run().indicators.ma;
  assert.equal(run({ bars: makeBars(T0, { price: ma }) }).action, 'hold');
  assert.equal(run({ cycle: { ...freshCycle(), lastBar: T0 - BAR_MS } }).action, 'hold');
  assert.equal(run({ now: T0 + 5 * 60000 }).action, 'buy');
  assert.equal(run({ now: T0 + 5 * 60000 + 1 }).action, 'hold');
  assert.equal(run({ bars: [] }).action, 'hold');
});

test('값 검증: 쓸 돈 5,999원은 거부하고 6,000원은 받는다. 매도 기준을 넓히면 판 돈도 5,000원이 넘을 만큼 더 필요하다', () => {
  const v = (o) => validateParams('infinite', { ...P, ...o });
  assert.deepEqual(v({}), { ok: true, errors: [] });
  assert.equal(MIN_UNIT_KRW, 5002.5);
  assert.deepEqual([v({ budgetKrw: 5999 }).ok, v({ budgetKrw: 6000 }).ok], [false, true]);
  assert.match(v({ budgetKrw: 5999 }).errors[0], /6,000~/);
  assert.deepEqual([1, 5, 15, 16, 20].map((trailPct) => minBudgetKrw({ trailPct })), [6000, 6000, 6000, 6015, 6316]);
  for (const trailPct of [1, 5, 16, 20]) {
    const budgetKrw = minBudgetKrw({ trailPct });
    assert.ok(budgetOk({ budgetKrw, trailPct }) && !budgetOk({ budgetKrw: budgetKrw - 1, trailPct }));
    assert.ok((Math.floor(budgetKrw / 1.0005) * (100 - trailPct)) / 100 >= 5000 * 1.009, '매도선보다 조금 아래에서 팔아도 최소 주문 이상');
  }
  for (const bad of [{ trailPct: 0.99 }, { trailPct: 0 }, { trailPct: 20.1 }, { trailPct: 5.123 }, { trailPct: undefined }, { trailPct: NaN }, { budgetKrw: NaN }]) assert.equal(v(bad).ok, false, JSON.stringify(bad));
  assert.deepEqual(PARAM_SPECS.infinite.map((s) => s.key), ['budgetKrw', 'trailPct']);
  for (const ok of [{ trailPct: 1 }, { trailPct: 20 }, { trailPct: 5.25 }]) assert.equal(v(ok).ok, true, JSON.stringify(ok));
  assert.equal(validateParams('trend', P).ok, false);
});

// ---------- 단계 ----------
test('단계: 산 돈으로 센다. 5단계에서 끝나고 6단계는 없다', () => {
  const at = (cost) => cycleProgress({ position: { qty: 1, cost, avgPrice: 1 }, cycle: CY, params: P });
  assert.deepEqual([cycleProgress({ params: P }).round, cycleProgress({ params: P }).steps], [0, 1], '보유가 없으면 신고가 돌파: 한 번에 산다');
  // 250,000원: 6,250 → 12,500 → 37,500 → 112,500 → 81,250
  assert.deepEqual([6250, 18750, 56250, 168750, 250000].map((x) => at(x).round), [1, 2, 3, 4, 5]);
  assert.deepEqual([at(168750).done, at(250000).done, at(250000).order], [false, true, 0]);
  assert.deepEqual([6250, 18750, 56250, 168750].map((x) => at(x).order), [12493, 37481, 112443, 81209]);
  assert.equal(at(3000).round, 1, '적게 사졌어도 보유 중이면 1단계');
  assert.equal(at(246000).done, true, '남은 돈으로 최소 주문을 못 내면 끝난 것');
  const full = run({ position: { qty: 2.5, cost: 250000, avgPrice: 100000 }, cycle: CY });
  assert.deepEqual([full.action, full.indicators.wait, full.indicators.nextBuyAt, full.indicators.done], ['hold', 'done', null, true]);
});

test('5단계까지 사고, 다 사면 한 번 알린 뒤 6번째는 사지 않고 익절을 기다린다. 15분봉이 2% 넘게 내려오지 않으면 더 사지 않는다', async () => {
  const b = bench({ old: true, params: { budgetKrw: 250000, splits: 40 } });
  await b.m.start('s1');
  assert.equal(b.pos(), null, '시작한 뒤 처음 마감되는 봉부터');
  await b.buy();
  await b.bar(3);
  assert.equal(b.count('buy'), 1, '값이 그대로면 첫 매수 한 번뿐');
  await b.buy(3);
  assert.deepEqual([b.ind().round, b.ind().done, b.count('buy'), b.notices('splits-done').length], [3, false, 4, 0]); // ind는 매수 직전 판단
  await b.buy();
  assert.equal(b.count('buy'), 5);
  await b.buy(2);
  assert.deepEqual([b.count('buy'), b.ind().round, b.ind().done, b.notices('splits-done').length], [5, 5, true, 1]);
  assert.ok(b.pos().cost <= 250000 && b.pos().cost > 249995);
  assert.deepEqual(b.logs.filter((l) => l.kind === 'buy').map((l) => [l.round, l.steps, l.krw]), [[1, 5, 6246], [2, 5, 12492], [3, 5, 37476], [4, 5, 112428], [5, 5, 81233]]);
  b.make();
  await b.m.start('s1');
  await b.buy();
  assert.deepEqual([b.count('buy'), b.notices('splits-done').length, b.count('sell')], [5, 1, 0], '다시 켜도 또 알리지 않는다');
  await b.tick(105001);
  assert.equal(b.pos(), null);
  assert.equal(b.notices('take-profit').length, 1);
});

test('직접 추가 매수도 산 돈에 들어가고, 남은 돈을 넘기지 않는다', async () => {
  const b = bench({ old: true });
  await b.m.start('s1');
  await b.buy();
  assert.match((await b.m.manualBuy('s1', { krw: 95000, expectAdd: true })).error, /한도/);
  const r = await b.m.manualBuy('s1', { krw: 19980, expectAdd: true });
  assert.equal(r.ok, true, r.error);
  await b.tick(100000);
  assert.equal(b.ind().round, 2);
  await b.buy(3);
  assert.equal(b.ind().done, true);
  assert.deepEqual(b.logs.filter((l) => l.kind === 'buy').map((l) => l.round), [1, 2, 3, 4]);
  assert.ok(b.pos().cost <= 100000);
});

test('사이클 도중에는 쓸 돈과 첫 매수 크기가 고정이고, 바꾼 설정과 번 돈은 다음 사이클의 쓸 돈에 들어간다', async () => {
  const b = bench({ old: true, reinvest: true, params: { budgetKrw: 250000, splits: 10 } });
  await b.m.start('s1');
  await b.buy();
  const unit = b.e().state.cycle.unit;
  assert.equal(unit, 25000);
  b.m.stop('s1');
  b.settings.slots[0].params.infinite.splits = 40;
  b.settings.slots[0].params.infinite.takePct = 10;
  b.m.sync(b.settings.slots);
  await b.m.start('s1');
  await b.buy();
  assert.deepEqual([b.e().state.cycle.unit, b.e().state.cycle.splits, b.ind().splits], [unit, 10, 10]);
  near(b.pos().cost, 75000, 3);
  await b.tick(105100);
  assert.ok(b.pos(), '익절 기준은 바로 바뀐다');
  await b.tick(110100);
  assert.equal(b.pos(), null);
  const gain = b.e().state.reinvest.gain;
  assert.ok(gain > 0);
  assert.equal(b.e().state.cycle.no, 2);
  b.rise = true;
  await b.bar();
  const c = b.e().state.cycle;
  assert.deepEqual([c.rule, c.splits, c.budget, c.unit], ['breakout', 1, Math.floor(250000 + gain), c.budget]);
});

// ---------- 신호와 매매 ----------
test('오전 9시 전후: 마감 전에는 신호가 없고, 새 하루 봉이 확인되면 한 번 남긴다', async () => {
  const b = bench({ old: true });
  await b.m.start('s1');
  await b.buy(3);
  b.now = Date.UTC(2026, 11, 1, 23, 45, 6);
  b.up = false; // 마감되면 아래가 될 자료지만 아직 9시 전이다
  b.dayAt = T0;
  await b.beat(0);
  assert.notEqual(b.ind().signal, 'on');
  b.now = Date.UTC(2026, 11, 2, 0, 0, 6);
  await b.beat(0);
  assert.deepEqual([b.ind().wait, sells(b)], ['nodata', 0], '새 하루 봉이 아직 오지 않았다');
  assert.ok(b.e().nextEvalAt - b.now <= 15000, '곧 다시 받는다');
  const buys = b.count('buy');
  b.dayAt = null;
  await b.beat(16000);
  assert.deepEqual([b.ind().signal, b.notices('signal-on').length, b.count('sell'), b.pos()], ['on', 1, 1, null]);
  assert.equal(b.e().state.signal.since, Date.UTC(2026, 11, 2, 0, 0, 0) - 99 * DAY + 19 * DAY, '자료 처음부터 아래였으면 판단할 수 있는 첫 마감');
  for (const p of [90000, 70000, 60000]) { await b.tick(p); await b.bar(); }
  assert.deepEqual([b.count('sell'), b.count('buy')], [1, buys]);
  b.make();
  await b.m.start('s1');
  await b.bar(2);
  assert.equal(b.notices('signal-on').length, 1, '다시 켜도 같은 봉으로 또 남기지 않는다');
  b.prices['KRW-BTC'] = 100000;
  b.rise = true;
  await b.nextDay(true);
  assert.deepEqual([b.ind().signal, b.notices('signal-off').length], ['off', 1]);
  assert.equal(b.count('buy'), buys + 1, '풀리면 다시 산다');
});

test('꺼진 사이 풀렸으면 켠 뒤 지금 상태를 한 번 알린다', async () => {
  const b = bench();
  await b.m.start('s1');
  await b.nextDay(false);
  b.up = true;
  b.now += 2 * DAY;
  for (let i = 0; i < 2; i += 1) { b.make(); await b.m.start('s1'); await b.bar(); }
  assert.deepEqual([b.notices('signal-on').length, b.notices('signal-off').length, !!b.pos()], [1, 1, true]);
});

test('익절: 평균 매입가 +5%에 닿으면 모두 팔고 다음 15분봉부터 새 사이클을 시작한다', async () => {
  const b = bench({ old: true });
  await b.m.start('s1');
  await b.buy();
  b.prices['KRW-BTC'] = 102000;
  await b.bar();
  const { avgPrice } = b.pos();
  near(b.ind().takeLine, 105000, 200);
  const line = (avgPrice * 105) / 100;
  await b.tick(line - 1);
  assert.ok(b.pos());
  await b.tick(line);
  assert.equal(b.pos(), null);
  const sell = b.logs.find((l) => l.kind === 'sell');
  assert.deepEqual([sell.take, sell.cycle, b.notices('take-profit')[0].cycle, b.e().state.cycle.no], [true, 1, 1, 2]);
  await b.tick(line);
  assert.equal(b.pos(), null, '같은 봉에서 바로 다시 사지 않는다');
  b.rise = true;
  await b.bar();
  assert.deepEqual([b.pos().buys, b.logs.at(-1).cycle], [1, 2]);
});

test('사용자의 [매도]: 매도가 실패하던 신호 중이면 켜 둔 채 기다리고, 신호가 없으면 그 종목만 멈춘다', async () => {
  const b = bench({ old: true, slots: [defaultSlot('s1', 'KRW-BTC'), defaultSlot('s2', 'KRW-ETH')] });
  await b.m.startAll();
  await b.buy();
  assert.deepEqual(await b.e().sellPosition(), { ok: true });
  assert.deepEqual([b.pos(), b.e().running, b.e('s2').running, !!b.pos('s2')], [null, false, true, true]);
  const real = b.broker.marketSell;
  b.broker.marketSell = refuse;
  await b.nextDay(false);
  assert.ok(b.pos('s2'));
  b.broker.marketSell = real;
  assert.equal((await b.e('s2').sellPosition()).ok, true);
  assert.deepEqual([b.pos('s2'), b.e('s2').running], [null, true]);
  await b.bar(3);
  assert.equal(b.pos('s2'), null);
  assert.deepEqual([b.e('s2').state.signal.exitFail, b.e('s2').state.signal.sold], [false, false]);
  b.rise = true;
  await b.nextDay(true);
  assert.equal(b.pos('s2').buys, 1);
  assert.equal(b.e('s2').state.cycle.no, 2);
});

test('이탈 신호 중 직접 사기: 실행 중이든 정지 중이든 막는다. 하루 봉을 확인하지 못해도 막는다', async () => {
  const b = bench();
  await b.m.start('s1');
  await b.nextDay(false);
  assert.match((await b.m.manualBuy('s1', { krw: 6000 })).error, /이탈 신호 중에는 사지 않아요/);
  assert.match((await b.m.manualBuy('s1', { krw: 6000, ackSignal: true })).error, /이탈 신호 중에는 사지 않아요/, '옛 화면의 확인 값도 통하지 않는다');
  const c = bench(); // 켠 적이 없어 저장된 신호가 없다
  c.up = false;
  for (const startAfter of [false, true]) assert.match((await c.m.manualBuy('s1', { krw: 6000, startAfter })).error, /이탈 신호 중에는/);
  c.fail = new Error('끊김');
  assert.match((await c.m.manualBuy('s1', { krw: 6000 })).error, /하루 봉을 아직 받지 못했어요/);
  c.fail = null;
  c.up = true;
  assert.equal((await c.m.manualBuy('s1', { krw: 6000 })).ok, true);
  assert.deepEqual([b.pos(), b.count('buy')], [null, 0]);
});

test('Review: 직접 사기는 아직 판단하지 않은 새 하루 봉의 신호, 잘못된 하루 봉, 줄에서 기다리다 지난 오전 9시도 막는다', async () => {
  const b = bench();
  await b.m.start('s1');
  b.e().state.signal.day -= DAY; // 새 하루 봉은 받았지만 아직 판단 전
  b.e().days = makeDays(b.now, { up: false });
  assert.match((await b.m.manualBuy('s1', { krw: 6000 })).error, /이탈 신호 중에는/);
  const zero = makeDays(b.now);
  zero.at(-1).c = 0;
  b.e().days = zero;
  b.daysOf = () => zero;
  assert.match((await b.m.manualBuy('s1', { krw: 6000 })).error, /하루 봉을 아직 받지 못했어요/);
  const c = bench({ now: Date.UTC(2026, 11, 1, 23, 59, 50) });
  let free;
  c.m.lock(() => new Promise((r) => { free = r; }));
  const buying = c.m.manualBuy('s1', { krw: 6000 });
  await new Promise((r) => setTimeout(r, 5));
  c.now += 20000;
  free();
  assert.match((await buying).error, /오전 9시가 지났어요/);
  assert.deepEqual([b.pos(), c.pos()], [null, null]);
});

// ---------- 재시작·주문 실패 ----------
test('같은 15분봉에서 다시 켜도 한 번만 산다. 단계와 사이클을 이어 간다', async () => {
  const b = bench({ old: true });
  await b.m.start('s1');
  await b.buy(2);
  b.dip = true;
  for (let i = 0; i < 3; i++) {
    b.make();
    assert.deepEqual(b.m.restored, ['s1']);
    b.now += 5000;
    await b.m.start('s1');
    await b.tick(100000);
  }
  assert.equal(b.count('buy'), 2);
  await b.bar();
  assert.deepEqual([b.count('buy'), b.logs.at(-1).round], [3, 3]);
});

test('꺼졌다 켜진 봉이 이미 지나갔어도 놓친 봉을 몰아 사지 않는다(3시간)', async () => {
  const b = bench({ old: true });
  await b.m.start('s1');
  await b.buy(2);
  b.dip = true;
  b.now += 3 * HOUR + 7 * 60000; // 봉 마감 7분 뒤
  b.make();
  await b.m.start('s1');
  for (let i = 0; i < 5; i++) await b.tick(100000);
  assert.equal(b.count('buy'), 2);
  await b.bar();
  assert.equal(b.count('buy'), 3);
  // 켜 둔 채 멈칫했다 돌아와도 같다
  b.now += 3 * HOUR;
  await b.beat(0);
  for (let i = 0; i < 5; i++) await b.beat();
  assert.ok(b.count('buy') <= 4, `한 번을 넘지 않는다: ${b.count('buy')}`);
});

test('주문 직후 꺼짐: 체결된 매수는 잔고로 찾아 단계에 넣고(다시 사지 않음), 체결 안 됐으면 그냥 이어 간다', async () => {
  for (const filled of [true, false]) {
    const b = bench({ old: true });
    await b.m.start('s1');
    await b.buy();
    const real = b.broker.marketBuy.bind(b.broker);
    let snap = null;
    b.broker.marketBuy = async (m, k) => {
      if (filled) await real(m, k);
      snap = structuredClone(b.saved); // 이 순간의 디스크
      return new Promise(() => {});
    };
    b.now = (Math.floor(b.now / BAR) + 1) * BAR + 6000;
    b.dip = true;
    b.m.heartbeat();
    for (let i = 0; i < 40 && !snap; i++) await new Promise((r) => setImmediate(r));
    assert.equal(snap.slots.s1.pendingOrder.side, 'buy');
    assert.ok(snap.slots.s1.cycle.lastBar > 0);
    b.saved = snap;
    b.broker.marketBuy = real;
    b.make();
    b.dip = true;
    await b.m.start('s1');
    await b.tick(100000);
    assert.equal(b.e().state.pendingOrder, null);
    assert.equal(b.ind().round, filled ? 2 : 1, String(filled));
    near(b.pos().qty, b.paper.coins.BTC.qty, 1e-8);
    await b.bar();
    await b.tick(100000);
    assert.equal(b.ind().round, filled ? 3 : 2);
  }
});

function liveWorld() {
  const w = { orders: [], state: 'wait', ledger: null, qty: 0, krw: 1000000 };
  const json = (d) => ({ ok: true, status: 200, json: async () => ({ ok: true, data: d }) });
  const find = (id) => w.orders.find((o) => o.uuid === id);
  const show = (o) => ({ uuid: o.uuid, side: 'bid', state: o.done ? 'cancel' : w.state, executed_volume: o.done ? String(o.vol) : '0', paid_fee: String(o.krw * 0.0005), trades: o.done ? [{ funds: String(o.krw), volume: String(o.vol) }] : [] });
  w.broker = new LiveBroker({
    getToken: () => 't', sleep: async () => {}, pollMax: 2,
    fetchImpl: async (url, o) => {
      if (o.method === 'POST') {
        const body = JSON.parse(o.body);
        const ord = { uuid: `u${w.orders.length + 1}`, side: body.side, krw: Number(body.price), vol: Number(body.price) / 100000, done: w.state === 'cancel' };
        w.orders.push(ord);
        return json({ uuid: ord.uuid });
      }
      if (url.includes('/api/order?')) return json(show(find(new URL(url, 'http://x').searchParams.get('uuid'))));
      if (url.includes('/api/chance')) return json({ bid_fee: '0.0005', ask_fee: '0.0005' });
      if (url.includes('/api/positions')) return { ok: true, status: 200, json: async () => ({ ok: true, dryRun: false, live: { 'KRW-BTC': String(w.ledger ?? w.orders.filter((x) => x.done).reduce((a, x) => a + x.vol, 0)) }, dry: {}, pending: 0 }) };
      const vol = w.orders.filter((x) => x.done).reduce((a, x) => a + x.vol, 0);
      return json([{ currency: 'KRW', balance: String(w.krw), locked: '0' }, { currency: 'BTC', balance: String(vol), locked: '0', avg_buy_price: '100000' }]);
    }
  });
  return w;
}

test('응답 없는 실거래 주문: 멈추지 않고 확인될 때까지 사지 않으며, 체결이면 단계에 정확히 한 번 들어간다', async () => {
  const w = liveWorld();
  const b = bench({ old: true, mode: 'live', broker: w.broker });
  await b.m.start('s1');
  await b.buy();
  assert.deepEqual([w.orders.length, b.e().running, b.e().state.pendingOrder.uuid, b.pos()], [1, true, 'u1', null]);
  await b.bar();
  assert.equal(w.orders.length, 1, '결과를 모르는 동안 새 주문을 내지 않는다');
  b.m.stop('s1');
  await assert.rejects(b.m.start('s1'), /처리 중/);
  assert.match((await b.m.manualBuy('s1', { krw: 6000 })).error, /처리 중/);
  w.state = 'cancel';
  w.orders[0].done = true;
  await b.m.start('s1');
  assert.equal(b.e().state.pendingOrder, null);
  await b.tick(100000);
  assert.deepEqual([b.ind().round, b.pos().buys, w.orders.length], [1, 1, 1]);
  await b.buy();
  assert.deepEqual([b.logs.filter((l) => l.kind === 'buy').at(-1).round, w.orders.length], [2, 2]);
});

test('응답 없는 주문을 실행 중에 스스로 확인한다(30초 뒤)', async () => {
  const w = liveWorld();
  const b = bench({ mode: 'live', broker: w.broker });
  await b.m.start('s1');
  await b.bar();
  w.state = 'cancel';
  w.orders[0].done = true;
  await b.beat(10000);
  assert.ok(b.e().state.pendingOrder);
  await b.beat(21000);
  assert.deepEqual([b.e().state.pendingOrder, b.pos().buys, b.e().state.cycle.unit], [null, 1, 100000]);
});

test('서버 장부와 수량이 다르면 새 매수를 멈추고 한 번 알린다. 익절은 하고, 다시 시작하면 다시 견준다', async () => {
  const w = liveWorld();
  w.state = 'cancel';
  const b = bench({ old: true, mode: 'live', broker: w.broker });
  await b.m.start('s1');
  await b.buy();
  assert.equal(b.e().state.buyBlock, '');
  w.ledger = b.pos().qty - 0.001;
  await b.bar(3);
  assert.match(b.e().state.buyBlock, /서버 장부/);
  assert.equal(b.count('error'), 1);
  const buys = b.count('buy');
  await b.bar(2);
  assert.equal(b.count('buy'), buys);
  assert.match((await b.m.manualBuy('s1', { krw: 6000, expectAdd: true })).error, /멈춘 상태/);
  assert.equal((await b.tick(105100), b.e().lastResult.action), 'sell');
  b.prices['KRW-BTC'] = 100000;
  b.m.stop('s1');
  w.ledger = null;
  await b.m.start('s1');
  assert.equal(b.e().state.buyBlock, '');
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

test('주문이 거절되면 단계가 그대로다. 보유 중이면 매도가 여러 번 실패해도 멈추지 않고, 없으면 3번째에 멈춘다', async () => {
  const b = bench({ old: true });
  await b.m.start('s1');
  await b.buy();
  const real = b.broker.marketBuy.bind(b.broker);
  let calls = 0;
  b.broker.marketBuy = async () => { calls += 1; throw new BrokerError('거절', 'x'); };
  await b.buy();
  await b.tick(100000);
  assert.deepEqual([calls, b.pos().buys, b.e().state.pendingOrder], [1, 1, null]);
  b.broker.marketBuy = real;
  await b.buy();
  assert.equal(b.pos().buys, 2);
  const errors = b.count('error');
  b.broker.marketSell = async () => { throw new BrokerError('거절', 'x'); };
  for (let i = 0; i < 5; i++) await b.tick(106000, 'KRW-BTC', 61000);
  assert.deepEqual([b.e().running, b.e().status, b.e().orderErrors], [true, 'holding', 5]);
  assert.equal(b.count('error') - errors, 3, '4번째부터는 알림을 줄인다');
  delete b.broker.marketSell;
  await b.tick(106000, 'KRW-BTC', 61000);
  assert.equal(b.pos(), null, '풀리면 판다');
  const c = bench();
  await c.m.start('s1');
  c.broker.marketBuy = async () => { throw new BrokerError('거절', 'x'); };
  await c.bar(3);
  assert.equal(c.e().status, 'error');
});

test('잔고 부족·서버 한도 거부는 오류로 세지 않는다. 로그는 한 번, 봉마다 한 번만 다시 보고 멈추지 않는다', async () => {
  const b = bench({ old: true, krw: 15000 });
  await b.m.start('s1');
  await b.buy(5);
  assert.deepEqual([b.count('buy'), b.logs.filter((l) => /잔고 부족/.test(l.msg)).length, b.e().running, b.e().orderErrors], [1, 1, true, 0]);
  const c = bench();
  await c.m.start('s1');
  let calls = 0;
  c.broker.marketBuy = async () => { calls += 1; throw new BrokerError('한도', 'over_market_budget'); };
  for (let i = 0; i < 4; i++) { await c.bar(); await c.tick(100000); await c.tick(100000); }
  assert.deepEqual([c.e().running, calls, c.logs.filter((l) => /매수하지 않음/.test(l.msg)).length], [true, 4, 1]);
});

test('부분 체결: 산 만큼만 단계에 넣고, 덜 팔린 익절의 나머지는 같은 사이클로 두었다 마저 판다', async () => {
  const b = bench({ old: true });
  await b.m.start('s1');
  const buy = b.broker.marketBuy.bind(b.broker);
  b.broker.marketBuy = (m, k) => buy(m, k * 0.6);
  await b.buy();
  near(b.pos().cost, 6000, 2);
  b.broker.marketBuy = buy;
  await b.buy(2);
  const sell = b.broker.marketSell.bind(b.broker);
  b.broker.marketSell = (m, q) => sell(m, q / 2);
  const { qty, cost } = b.pos();
  await b.tick(106000);
  near(b.pos().qty, qty / 2, 1e-7);
  near(b.pos().cost, cost / 2, 1);
  assert.deepEqual([b.e().state.cycle.no, b.notices('take-profit').length], [1, 0]);
  b.broker.marketSell = sell;
  await b.tick(106000);
  assert.deepEqual([b.pos(), b.e().state.cycle.no, b.notices('take-profit').length], [null, 2, 1]);
});

test('저장이 안 되면 사지 않는다(재시작 때 두 번 살 수 있으므로). 매도는 한다', async () => {
  let broken = true;
  const b = bench({ commit: () => { if (broken) throw new Error('ENOSPC'); } });
  await b.m.start('s1');
  await b.bar();
  assert.equal(b.pos(), null);
  assert.equal(b.paper?.coins?.BTC, undefined);
  broken = false;
  await b.bar();
  assert.equal(b.pos().buys, 1);
  broken = true;
  await b.tick(94000);
  assert.equal(b.pos(), null);
});

test('중복 매수 방지: 주문 줄에서 기다리는 사이 직접 샀으면 자동 매수는 취소된다', async () => {
  const b = bench();
  await b.m.start('s1');
  let open;
  const hold = b.m.lock(() => new Promise((r) => { open = r; }));
  const manual = b.m.manualBuy('s1', { krw: 6000, expectNew: true });
  b.now = (Math.floor(b.now / BAR) + 1) * BAR + 6000;
  b.m.heartbeat();
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  open();
  await hold;
  assert.equal((await manual).ok, true);
  await settle(b.m);
  assert.equal(b.pos().buys, 1);
});

test('5,000원보다 작은 보유분: 팔 수 없다고 알리되 기록을 지우지 않고, 업비트에 없을 때만 비운다', async () => {
  const saved = (qty) => ({ version: 2, slots: { s1: { position: { ...mergeBuy(null, { qty, price: 100000, krw: qty * 100000, fee: 0 }, T0, 'KRW-BTC'), dryRun: false } } }, account: {}, wasRunning: [] });
  const b = bench({ saved: saved(0.04) }); // 4,000원
  assert.deepEqual(await b.e().sellPosition(), { ok: false, error: TOO_SMALL_MSG });
  assert.equal(b.pos().qty, 0.04);
  await b.m.start('s1');
  await b.tick(110000);
  assert.equal(b.pos().qty, 0.04, '익절선에 닿아도 최소 주문보다 작으면 그대로 둔다');
  assert.equal(b.count('sell'), 0);
  // 봇 기록은 크지만 실제 잔고가 조금만 남은 때: 실제 수량으로 줄이고 남긴다
  let have = 0.04;
  const broker = { kind: 'live', getChance: async () => ({ bidFee: 0.0005 }), getBalance: async () => ({ krw: 1e6, coins: { BTC: { qty: have, locked: 0 } } }), marketSell: async () => assert.fail('팔 수 없는 수량') };
  const c = bench({ mode: 'live', broker, saved: saved(0.2) });
  assert.equal((await c.e().sellPosition()).ok, false);
  near(c.pos().qty, 0.04, 1e-9);
  have = 0;
  const d = bench({ mode: 'live', broker, saved: saved(0.2) });
  assert.equal((await d.e().sellPosition()).ok, false);
  assert.equal(d.pos(), null);
});

test('봉을 못 받으면 사지 않고 다시 받으며, 멈추지 않는다', async () => {
  const b = bench();
  await b.m.start('s1');
  b.fail = Object.assign(new Error('끊김'), { status: 500 });
  await b.bar();
  await b.tick(100000);
  assert.equal(b.pos(), null);
  b.fail = null;
  await b.beat(11000);
  assert.equal(b.pos().buys, 1);
  assert.equal(b.e().running, true);
});

test('오래된 하루 봉으로 시작하면 경고하고 사지 않는다', async () => {
  const b = bench();
  b.dayAt = T0 - DAY;
  await b.m.start('s1');
  await b.bar(2);
  assert.equal(b.pos(), null);
  assert.ok(b.logs.some((l) => l.kind === 'warn' && /오래됨/.test(l.msg)));
});

// ---------- 하루 횟수·손실 한도 ----------
test('두 종목이 하루 종일 15분마다 사도 하루 한도에 막히지 않는다(기본 설정)', async () => {
  const slots = [defaultSlot('s1', 'KRW-BTC'), defaultSlot('s2', 'KRW-ETH')];
  assert.equal(defaultSettings2().account.dailyMaxOrders, 400);
  const b = bench({ old: true, slots, krw: 1e9, now: Date.UTC(2026, 11, 1, 15, 0, 7), params: { budgetKrw: 250000, splits: 40 } }); // KST 0시 직후
  for (const id of ['s1', 's2']) b.e(id).state.cycle.no = 1;
  await b.m.startAll();
  // 5단계를 다 사면 익절시켜 새 사이클로 이어 간다: 하루 종일 봉마다 산다(가장 바쁜 날)
  for (let i = 0; i < 95; i++) {
    await b.buy();
    for (const m of ['KRW-BTC', 'KRW-ETH']) {
      const id = m === 'KRW-BTC' ? 's1' : 's2';
      if (b.pos(id)?.buys >= 5) { await b.tick(106000, m, 1000); b.prices[m] = 100000; }
    }
  }
  const day = b.m.data.account.dailyCount;
  assert.equal(b.count('buy'), 190, '0시 15분~23시 45분에 마감되는 95개 봉 × 2');
  assert.deepEqual([b.halts.length, b.m.limits.halted], [0, null]);
  assert.ok(day.count > 190);
  b.m.data.account.dailyCount.count = 194;
  assert.equal(b.m.limits.canBuy({ addTo: true }).ok, true);
});

test('하루 한도에 닿으면 새 매수만 쉬고 익절은 하며, 날짜가 바뀌면 다시 산다', async () => {
  const b = bench({ old: true, account: { dailyMaxOrders: 4 } });
  await b.m.start('s1');
  await b.buy(6);
  assert.deepEqual([b.count('buy'), b.e().running, b.halts.length], [3, true, 1]);
  await b.tick(106000);
  assert.equal(b.pos(), null);
  b.prices['KRW-BTC'] = 100000;
  b.now = Date.UTC(2026, 11, 1, 14, 59, 0); // 23:59 KST
  await b.beat(0);
  assert.equal(b.pos(), null);
  b.rise = true;
  await b.bar();
  assert.equal(b.pos().buys, 1);
});

test('손실 한도: 닿아도 매도 0건, 새 매수만 멈추고 익절은 한다. 다시 켜도 이어지고 사용자가 풀어야 산다', async () => {
  const slots = [defaultSlot('s1', 'KRW-BTC'), defaultSlot('s2', 'KRW-ETH')];
  const b = bench({ old: true, slots, account: { maxLossPct: 2 } });
  await b.m.startAll();
  await b.buy(3);
  const buys = b.count('buy');
  await b.tick(90000); // 90,000원의 −10% = 9,000원 ≥ 200,000원의 2%
  assert.ok(b.m.guard.tripped);
  assert.deepEqual([b.halts.length, b.halts[0].all, sells(b), !!b.pos(), !!b.pos('s2'), b.m.runningCount], [1, true, 0, true, true, 2]);
  await b.tick(10000);
  b.prices['KRW-BTC'] = 100000;
  await b.buy(3);
  assert.deepEqual([b.count('buy'), sells(b), b.halts.length], [buys, 0, 1], '값이 돌아와도 스스로 풀리지 않는다');
  assert.match((await b.m.manualBuy('s1', { krw: 6000, expectAdd: true })).error, /손실 한도/);
  b.make();
  await b.m.startAll();
  await b.buy();
  assert.deepEqual([b.count('buy'), !!b.m.guard.tripped, b.m.runningCount], [buys, true, 2]);
  await b.tick(106000);
  assert.deepEqual([b.pos(), b.count('sell'), b.notices('take-profit').length], [null, 1, 1], '익절은 작동한다');
  b.prices['KRW-BTC'] = 100000;
  await b.buy();
  assert.equal(b.pos(), null);
  assert.equal(b.m.releaseGuard(), true);
  assert.equal(b.m.releaseGuard(), false);
  await b.buy();
  assert.equal(b.pos().buys, 1);
  assert.ok(b.count('buy') >= buys + 2);
});

test('손실 한도 해제: 물린 채 풀면 그때부터 0에서 다시 세어 곧바로 또 멈추지 않는다. 시세를 모르면 풀지 않는다', async () => {
  const b = bench({ old: true, account: { maxLossPct: 3 } });
  await b.m.start('s1');
  await b.buy(3);
  await b.tick(90000);
  assert.ok(b.m.guard.tripped);
  b.prices['KRW-BTC'] = 0;
  assert.equal(b.m.releaseGuard(), false);
  b.prices['KRW-BTC'] = 90000;
  assert.equal(b.m.releaseGuard(), true);
  await b.tick(90000);
  await b.tick(89000);
  assert.equal(b.m.guard.tripped, null);
  await b.tick(80000);
  assert.ok(b.m.guard.tripped, '더 잃으면 다시 멈춘다');
  assert.equal(sells(b), 0);
});

// ---------- 설정·서버·요약 ----------
test('전략은 하나뿐이고, 02호 전략으로 저장된 종목은 시작하지 못한다', () => {
  assert.deepEqual(Object.keys(STRATEGIES), ['infinite']);
  const s = normalizeSlot({ id: 's1', market: 'KRW-BTC', strategyId: 'hybrid' });
  assert.equal(s.strategyId, 'hybrid');
  assert.equal(canChangeStrategy(s, 'infinite', { paper: { s1: { running: true } } }).ok, false);
  assert.match(canChangeStrategy(s, 'infinite', { live: { s1: { position: {} } } }).error, /보유 중/);
  assert.equal(canChangeStrategy(s, 'infinite', { paper: { s1: { pendingOrder: {} } } }).ok, false);
  assert.equal(canChangeStrategy(s, 'infinite', {}).ok, true);
  assert.equal(canChangeStrategy(s, 'trend', {}).ok, false);
});

test('시작 전 한도: 기본값은 .env 기본 한도 안이고, 한 번에 살 돈이 한도보다 크면 고칠 값을 알린다', () => {
  const env = fs.readFileSync(new URL('../server/.env.example', import.meta.url), 'utf8');
  const val = (k) => Number(new RegExp(`^${k}=(\\d+)`, 'm').exec(env)[1]);
  assert.deepEqual([val('MAX_ORDER_KRW'), val('MAX_MARKET_KRW'), val('DAILY_MAX_ORDERS')], [500000, 500000, 200]);
  const lim = { mode: 'live', maxOrderKrw: 500000, maxMarketKrw: 500000 };
  const s = { ...defaultSlot('s1'), budgetMode: 'fixed' };
  assert.equal(startLimitError(s, lim), '');
  assert.match(startLimitError(s, { ...lim, maxOrderKrw: 499000 }), /MAX_ORDER_KRW.*499,750원 이상/);
  s.params.infinite.budgetKrw = 600000;
  s.safety.maxOrderLive = 600000;
  assert.match(startLimitError(s, { ...lim, maxOrderKrw: 600000 }), /MAX_MARKET_KRW/);
  s.params.infinite.budgetKrw = 1000000;
  s.safety.maxOrderLive = 1000000;
  assert.match(startLimitError(s, { ...lim, maxMarketKrw: 0 }), /MAX_ORDER_KRW/);
  s.safety.maxOrderLive = 50000;
  assert.match(startLimitError(s, { ...lim, maxMarketKrw: 0 }), /1회 최대 주문금액\(실거래\)/);
});

test('휴대폰: 쓸 돈을 늘리거나 첫 매수를 키우면 한도 늘리기로 본다', () => {
  const a = { slots: [defaultSlot('s1')] };
  a.slots[0].params.infinite.budgetKrw = 250000;
  const set = (o) => { const n = structuredClone(a); Object.assign(n.slots[0].params.infinite, o); return n; };
  assert.equal(raisesLimits(a, set({ splits: 10 })), true);
  assert.equal(raisesLimits(set({ splits: 10 }), a), false);
  assert.equal(raisesLimits(a, set({ budgetKrw: 300000 })), true);
});

test('서버 장부: 여러 번 나눠 사고 한 번에 팔면 묶인 돈이 0으로 돌아온다(한도가 새지 않음)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub03-ledger-'));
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

test('요약 파일: 사이클·단계·이탈 신호·새 매수 멈춤을 담는다', async () => {
  const b = bench({ old: true });
  await b.m.start('s1');
  await b.buy(3);
  b.e().state.signal = { ...b.e().state.signal, on: true };
  const r = buildReport({ mode: 'paper', now: b.now, slots: b.settings.slots, states: { s1: { ...b.e().state, buyBlock: 'x' } }, prices: { 'KRW-BTC': 100000 } });
  const m = r.markets[0];
  assert.equal(r.app, 'upbit-bot-03');
  assert.deepEqual([m.cycle.no, m.cycle.round, m.cycle.steps, m.cycle.splits, m.cycle.legacy, m.cycle.cutAt, m.signal.on, m.buys_blocked], [1, 3, 4, 10, false, null, true, true]);
  near(m.cycle.spent, 90000, 5);
  assert.deepEqual(m.params, { budgetKrw: 100000, splits: 10, takePct: 5, dropPct: 2, maDays: 20, trailPct: 5 });
});

test('화면·알림이 쓰는 값: 판단 결과의 indicators에 모두 있다', () => {
  const i = run({ position: { qty: 0.0625, cost: 6250, avgPrice: 99950 }, cycle: { ...CY, no: 3 } }).indicators;
  assert.deepEqual([i.cycleNo, i.round, i.steps, i.splits, i.spent, i.left, i.unit, i.order, i.nextBuyAt, i.signal, i.cutAt], [3, 1, 5, 40, 6250, 243750, 6250, 12493, T0 + BAR, 'off', null]);
  near(i.takeLine, 99950 * 1.05);
  near(i.addLine, 99950 * 0.98);
  near(i.maGap, 100000 / i.ma - 1);
});

test('마켓을 바꾸면 같은 날에도 옛 마켓의 평균과 이탈 신호를 쓰지 않는다(다시 켠 뒤 바꿔도)', async () => {
  const b = bench();
  b.up = false; // BTC는 이탈 신호
  await b.m.start('s1');
  assert.deepEqual([b.e().state.signal.on, b.e().state.signal.market], [true, 'KRW-BTC']);
  b.m.stop('s1');
  b.make();
  b.up = true; // ETH는 평균 위
  b.prices['KRW-ETH'] = 100000;
  b.settings.slots[0].market = 'KRW-ETH';
  b.m.sync(b.settings.slots);
  assert.equal(b.e().state.signal, null);
  await b.m.start('s1');
  await b.bar();
  assert.deepEqual([b.e().state.signal.on, b.pos()?.market], [false, 'KRW-ETH']);
  b.m.stop('s1');
  const kept = b.e().state.signal;
  b.m.sync(b.settings.slots);
  assert.equal(b.e().state.signal, kept, '마켓이 그대로면 확정된 신호와 알린 기록을 지우지 않는다');
});

test('브라우저 실행: 저장소가 꽉 차면 매수 전에 알 수 있고, 다시 저장되면 풀린다', () => {
  let full = false;
  const m = new Map();
  const store = createStore({ storage: { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => { if (full) throw new Error('quota'); m.set(k, v); }, removeItem: (k) => m.delete(k) } });
  full = true;
  assert.deepEqual([store.set('bot2:paper', 1), store.available], [false, false]);
  full = false;
  assert.deepEqual([store.set('bot2:paper', 2), store.available], [true, true]);
  const main = fs.readFileSync(new URL('../main.js', import.meta.url), 'utf8');
  assert.match(main, /new BotManager\(\{[\s\S]{0,900}commit: \(\) => \{/, '브라우저 매니저도 저장 확인을 넘긴다');
});

test('실거래 시험 모드(DRY_RUN)의 신호 알림은 보유가 없어도 DRY-RUN으로 표시한다', async () => {
  const sent = [];
  const host = createEngineHost({
    file: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'upbit-bot-dry-')), 'engine.json'), tickMs: 0, log: () => {},
    fetchImpl: async () => { throw new Error('시험: 네트워크 없음'); }, ordersFetch: async () => { throw new Error('시험'); },
    WebSocketImpl: class { constructor() { throw new Error('시험'); } },
    kakao: { configured: true, send: async (p) => { sent.push(p.text); return { ok: true }; } },
    serverInfo: { keyConfigured: true, allowedMarkets: ['KRW-BTC', 'KRW-ETH'], dryRun: true }
  });
  const settings2 = { ...pairSettings(), notify: { on: true } };
  assert.equal((await host.handle('POST', '/api/engine/import', { mode: 'live', settings2 })).status, 200);
  host.manager.emit('log', { at: T0, mode: 'live', kind: 'warn', market: 'KRW-BTC', msg: '이탈 신호 해제', notice: 'signal-off', day: T0, close: 1, ma: 2, maDays: 20, held: false, round: 0, splits: 40, dryRun: false });
  await new Promise((r) => setTimeout(r, 20));
  host.shutdown();
  assert.match(sent.find((t) => t.includes('이탈 신호')) || '', /DRY-RUN/);
});

test('이탈 신호 중 직접 사기: 서버 엔진도 막고 매도는 막지 않는다. 화면은 버튼을 끄고 이유를 보인다', async () => {
  const now = Date.now();
  const host = createEngineHost({
    file: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'upbit-bot-sig-')), 'engine.json'), tickMs: 0, log: () => {},
    fetchImpl: async () => { throw new Error('시험: 네트워크 없음'); }, ordersFetch: async () => { throw new Error('시험'); },
    WebSocketImpl: class { constructor() { throw new Error('시험'); } },
    serverInfo: { allowedMarkets: ['KRW-ETH'] }
  });
  try {
    await host.handle('POST', '/api/engine/import', { mode: 'paper', settings2: defaultSettings2() });
    const e = host.manager.get('s1');
    let up = false;
    e.getCandles = async () => withToday(makeDays(now, { up }));
    e.getPrice = () => 100000;
    host.manager.broker.getPrice = () => 100000;
    const buy = async () => (await host.handle('POST', '/api/engine/buy', { id: 's1', krw: 12000, ackSignal: true })).body.result;
    assert.deepEqual(await buy(), { ok: false, error: SIGNAL_BUY_MSG });
    assert.equal(e.state.position, null);
    up = true;
    assert.equal((await buy()).ok, true);
    e.state.signal = { on: true, since: now, day: now, ma: 1, close: 1, maDays: 20, market: 'KRW-ETH' };
    assert.equal((await host.handle('POST', '/api/engine/sell', { id: 's1' })).status, 200);
    assert.equal(e.state.position, null);
  } finally { host.shutdown(); }
  const main = fs.readFileSync(new URL('../main.js', import.meta.url), 'utf8');
  assert.match(main.slice(main.indexOf('function buyAvailability'), main.indexOf('function buyModel')), /signal === 'on'\) return \{ ok: false, reason: SIGNAL_BUY_MSG \}/);
});
