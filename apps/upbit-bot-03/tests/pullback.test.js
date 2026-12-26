// 눌림목(v0.7.0, spec 15장): 1일 평균까지 눌렸다 다시 넘으면 한 번에 사고, 손절이나 이탈 신호로 모두 판다
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluate, freshCycle, dayAverage, pullState, stopLine, stopState, trailState, cycleView, nextSignal, STRATEGIES, PARAM_SPECS, AVG_BARS, BAR_MS, SIGNAL_BUY_MSG, TOO_SMALL_MSG } from '../lib/strategies.js';
import { BrokerError } from '../lib/brokers.js';
import { defaultSettings2, defaultSlot, normalizeSettings2, normalizeSlot, botKey } from '../lib/slots.js';
import { raisesLimits, createEngineHost } from '../server/engine-host.js';
import { buildReport } from '../server/report.js';
import { cardView, startSellWarning, tradePoints } from '../ui/points.js';
import { bench, openBreakout, openDouble, makeDays, makeBars, withToday, BAR, DAY, HOUR, T0 } from './helpers.js';

const P = { ...STRATEGIES.infinite.defaults, budgetKrw: 100000 };
const near = (a, b, d = 1) => assert.ok(Math.abs(a - b) <= d, `${a} ≈ ${b}`);
const refuse = async () => { throw new BrokerError('거부', 'rejected'); };
/** 100,000원에 머물던 15분봉. prev: 앞 봉의 종가, close: 막 마감한 봉의 종가. edit로 봉을 고친다 */
const barsOf = ({ prev = 100000, close = 100100, n = 120, edit = null } = {}) => {
  const bars = makeBars(T0, { n, price: 100000 });
  if (n > 1) bars[n - 2].c = prev;
  bars[n - 1].c = close;
  edit?.(bars);
  return bars;
};
const judge = (o = {}, b = {}) => evaluate('infinite', { days: makeDays(T0), bars: barsOf(b), now: T0, position: null, params: P, price: 100001, ...o });
const act = (b) => judge({}, b).action;
/** 100,000원에 산 보유분(손절선 95,000원)의 판단 */
const POS = { market: 'KRW-BTC', qty: 1, cost: 100050, avgPrice: 100000, buys: 1, enteredAt: T0 };
const CYC = { ...freshCycle(), budget: 1e5, unit: 1e5, splits: 1, rule: 'pullback', boughtAt: T0 };
const hold = (price, o = {}) => judge({ price, position: POS, cycle: CYC, ...o });
/** 100,000원에 산 직후(산 돈 약 100,000원) */
async function held(o) {
  const b = bench(o);
  b.sells = 0;
  const sell = b.broker.marketSell.bind(b.broker);
  b.sellPlan = null;
  b.broker.marketSell = async (...a) => { b.sells += 1; return b.sellPlan ? b.sellPlan(sell, a) : sell(...a); };
  await b.m.start('s1');
  await b.bar();
  assert.deepEqual([b.pos().buys, b.e().state.cycle.rule], [1, 'pullback']);
  b.rise = false; // 다시 사지 않게
  return b;
}
const sold = (b, kind) => b.logs.filter((l) => l.kind === 'sell' && l[kind]).length;

// ---------- 1일 평균과 살 때 ----------
test('앞 봉이 평균과 같고 막 마감한 봉이 위면 산다. 쓸 돈을 한 번에 모두 쓴다', () => {
  const r = judge();
  assert.deepEqual([r.action, r.reason, r.amount, r.bar], ['buy', '눌림 뒤 1일 평균 회복', 99950, T0 - BAR_MS]);
  assert.equal(act({ prev: 99500 }), 'buy', '앞 봉이 평균 아래');
});

test('두 봉이 다 위거나 다 아래면 안 산다. 막 마감한 봉이 평균과 같아도 안 산다', () => {
  assert.deepEqual([act({ prev: 100500, close: 100600 }), act({ prev: 99000, close: 99500 }), act({ close: 100000 })], ['hold', 'hold', 'hold']);
  assert.equal(act({ prev: 100500, close: 99000 }), 'hold', '위에서 아래로');
  const { indicators: up } = judge({}, { prev: 100500, close: 100600 });
  const { indicators: down } = judge({}, { prev: 99000, close: 99500 });
  assert.deepEqual([up.dayAbove, up.recovered, down.dayAbove, down.recovered], [true, false, false, false]);
  // 소수 가격을 더하면서 생긴 오차로 같은 값을 위로 보지 않는다
  for (const c of [0.1, 0.0123, 0.7, 1234.56]) assert.deepEqual(pullState(makeBars(T0, { price: c })).above, false, String(c));
});

test('1일 평균은 막 마감한 봉을 포함한 최근 24시간 96칸이다. 앞 봉은 앞 봉 때의 평균과 견준다', () => {
  assert.equal(AVG_BARS, 96);
  const bars = Array.from({ length: 120 }, (_, i) => ({ t: T0 - (120 - i) * BAR, c: i + 1 }));
  assert.deepEqual(dayAverage(bars, T0 - BAR), { ma: (25 + 120) / 2, close: 120 });
  assert.deepEqual(dayAverage(bars, T0 - 2 * BAR), { ma: (24 + 119) / 2, close: 119 });
  // 97번째 앞의 봉은 앞 봉의 평균에만 들어간다
  const first = (c) => (b) => { b[b.length - 97].c = c; };
  assert.equal(act({ prev: 100500, close: 101000, edit: first(200000) }), 'buy', '앞 봉은 그때의 평균(약 101,047원) 아래였다. 지금 평균과 견주면 위');
  assert.equal(act({ prev: 99995, close: 100100, edit: first(1000) }), 'hold', '앞 봉은 그때의 평균(약 98,969원) 위였다. 지금 평균과 견주면 아래');
});

test('거래가 없어 빠진 칸은 앞 봉의 종가로 채운다', () => {
  const edit = (b) => { b[59].c = 130000; b.splice(60, 10); };
  near(dayAverage(barsOf({ edit }), T0 - BAR).ma, 100000 + (11 * 30000 + 100) / 96, 1e-6);
  assert.equal(act({ edit: (b) => b.splice(60, 10) }), 'buy');
  assert.equal(act({ edit: (b) => b.splice(-2, 1) }), 'buy', '앞 봉이 빠지면 그 앞의 종가(평균과 같음)로 본다');
  assert.equal(act({ edit: (b) => { b[b.length - 3].c = 100500; b.splice(-2, 1); } }), 'hold', '그 앞의 종가가 평균 위였다');
  assert.equal(act({ edit: (b) => b.splice(b.length - 97, 1) }), 'buy', '첫 칸이 비어도 더 앞의 봉이 있으면 낸다');
});

test('봉이 앞 봉의 1일 평균까지 닿지 않거나 종가가 잘못됐으면 안 산다', () => {
  assert.equal(act({ n: 97 }), 'buy', '24시간 + 1봉');
  for (const n of [96, 20, 2, 1]) assert.deepEqual([act({ n }), judge({}, { n }).indicators.wait], ['hold', 'short'], `${n}개`);
  assert.equal(act({ n: 97, edit: (b) => b.shift() }), 'hold');
  assert.equal(judge({ bars: [] }).action, 'hold');
  for (const bad of [0, NaN, undefined, -1, null, Infinity, '100000']) {
    for (const back of [1, 2, 50, 97]) assert.equal(act({ edit: (b) => { b[b.length - back].c = bad; } }), 'hold', `${back}번째 앞 종가 ${bad}`);
    assert.equal(act({ edit: (b) => { b[b.length - 98].c = bad; } }), 'buy', '쓰지 않는 봉');
  }
});

test('받아 두는 15분봉 200개(50시간)는 서버와 화면 모두 앞 봉의 1일 평균에 넉넉하다', () => {
  const src = fs.readFileSync(new URL('../server/engine-host.js', import.meta.url), 'utf8') + fs.readFileSync(new URL('../main.js', import.meta.url), 'utf8');
  assert.equal([...src.matchAll(/fetchCandles: \(unit, market, opts\) => client\.getCandles\(unit, market, 200,/g)].length, 2);
  assert.ok(200 >= 2 * AVG_BARS);
});

test('이탈 신호·이탈 주의 중이거나 15분봉이 20일 평균 아래면 안 산다', () => {
  const { ma } = judge().indicators;
  const on = judge({ days: makeDays(T0, { up: false }) });
  assert.deepEqual([on.action, on.indicators.signal], ['hold', 'on']);
  const caution = judge({ price: ma });
  assert.deepEqual([caution.action, caution.indicators.signal, caution.indicators.recovered], ['hold', 'caution', true]);
  assert.equal(judge({ price: ma * 1.0001 }).action, 'buy');
  const low = judge({}, { prev: 95000, close: 95100, edit: (b) => b.slice(0, -2).forEach((x) => { x.c = 95000; }) });
  assert.deepEqual([low.action, low.indicators.recovered], ['hold', true]);
  assert.match(low.reason, /20일 평균 아래로 마감/);
  assert.equal(judge({ days: makeDays(T0, { n: 19 }) }).indicators.wait, 'nodata');
  assert.equal(judge({ days: makeDays(T0 - DAY) }).action, 'hold', '새 하루 봉을 확인할 때까지');
  assert.equal(judge({ days: withToday(makeDays(T0)).slice(0, -1) }).action, 'buy', '오늘 만들어지는 봉은 빼고 센다');
});

test('한 봉에 한 번, 5분 넘게 늦은 봉은 쓰지 않는다. 잘못된 현재가(0)로는 사지도 팔지도 않는다', () => {
  assert.equal(judge({ cycle: { ...freshCycle(), lastBar: T0 - BAR_MS } }).action, 'hold');
  assert.deepEqual([judge({ now: T0 + 300000 }).action, judge({ now: T0 + 300001 }).action], ['buy', 'hold']);
  for (const price of [0, NaN, undefined, null, -5]) {
    assert.equal(judge({ price }).action, 'hold', String(price));
    assert.equal(hold(price).action, 'hold', `보유 ${price}`);
    assert.equal(hold(price, { days: makeDays(T0, { up: false }) }).action, 'hold', `이탈 신호 ${price}`);
  }
});

test('날수는 20일로 고정이다: 저장된 옛 날수(maDays)는 새 규칙에 쓰지 않는다', () => {
  assert.equal(judge({ params: { ...P, maDays: 5 } }).indicators.ma, judge().indicators.ma);
  assert.equal(hold(100000, { params: { ...P, maDays: 5 } }).indicators.ma, judge().indicators.ma);
});

test('엔진: 회복한 봉에 한 번에 사고 그 뒤에는 오르거나 내려도 더 사지 않는다. 같은 봉에서 다시 켜도 한 번이다', async () => {
  const b = bench();
  b.rise = false;
  await b.m.start('s1');
  await b.bar(3);
  assert.equal(b.count('buy'), 0, '넘지 않았다');
  b.rise = true;
  await b.bar();
  near(b.pos().cost, 100000, 2);
  for (let i = 0; i < 2; i += 1) { b.make(); await b.m.start('s1'); await b.tick(100000); }
  for (const p of [101000, 103000, 99500, 97000]) { b.prices['KRW-BTC'] = p; await b.bar(); }
  assert.deepEqual([b.count('buy'), b.count('sell')], [1, 0]);
  // 판 봉에서 바로 다시 사지 않고 다음 봉부터 본다
  await b.tick(94900);
  assert.equal(b.pos(), null);
  await b.tick(100000);
  await b.tick(100000);
  assert.equal(b.count('buy'), 1);
  await b.bar();
  assert.deepEqual([b.count('buy'), b.e().state.cycle.no], [2, 2]);
});

// ---------- 팔 때 ----------
test('손절선은 평균 매입가의 정확히 5% 아래다: 바로 위면 안 팔고 닿으면 판다', () => {
  assert.equal(stopLine(100000, 5), 95000);
  assert.deepEqual([hold(95000.01).action, hold(95000).action, hold(94000).action], ['hold', 'sell', 'sell']);
  assert.deepEqual([hold(95000).kind, hold(95000).reason], ['stop', '손절']);
  const p3 = { params: { ...P, stopPct: 3 } };
  assert.deepEqual([hold(97000, p3).action, hold(97001, p3).action], ['sell', 'hold']);
  for (const avg of [0.1, 0.0123, 1234.5]) {
    const small = { position: { ...POS, qty: 1e9, cost: avg * 1e9, avgPrice: avg } };
    assert.deepEqual([hold(avg * 0.95, small).action, hold(avg * 0.9501, small).action], ['sell', 'hold'], String(avg));
  }
  // 손절선에서 팔릴 때의 손익은 수수료를 뺀 값. 다른 규칙이나 빈 종목에는 없다
  near(stopState({ position: POS, cycle: CYC, stopPct: 5 }).pnl, 95000 * 0.9995 - 100050, 1e-6);
  for (const rule of ['breakout', 'double', undefined]) assert.equal(stopState({ position: POS, cycle: { ...CYC, rule }, stopPct: 5, price: 1 }), null);
  assert.equal(stopState({ position: null, cycle: CYC, stopPct: 5, price: 1 }), null);
  assert.equal(trailState({ position: POS, cycle: CYC, trailPct: 5, price: 1 }), null);
});

test('고점에서 5% 넘게 내려오거나 1.5% 올라도, 몇 시간이 지나도 팔지 않는다. 물타기도 없다', async () => {
  const b = await held();
  await b.tick(101600); // 옛 익절 1.5%
  await b.tick(120000);
  await b.tick(113000); // 고점에서 5.8% 아래
  await b.tick(97000); // 고점에서 19% 아래, 옛 간격 2% 아래
  await b.bar(8);
  assert.deepEqual([b.count('buy'), b.count('sell'), b.ind().cutAt, b.ind().trailLine, b.ind().takeLine, b.e().state.cycle.high || 0], [1, 0, null, null, null, 0]);
  await b.tick(95001);
  assert.ok(b.pos());
  await b.tick(95000);
  const sell = b.logs.find((l) => l.kind === 'sell');
  assert.deepEqual([b.pos(), sell.stop, sell.trail, sell.exit, sell.cut, sell.take, sell.manual, sell.pnl < 0, b.e().running], [null, true, false, false, false, false, false, true, true]);
  assert.match(sell.msg, /\(손절\)$/);
  const [told] = b.notices('stop');
  assert.deepEqual([told.stopPct, told.cycle, b.e().state.cycle.no], [5, 1, 2]);
});

test('하루 봉이 없거나 오래돼도 손절은 한다. 이탈 매도는 확정된 최신 하루 봉으로만 한다', async () => {
  for (const days of [[], makeDays(T0, { n: 5 }), makeDays(T0 - 3 * DAY)]) assert.deepEqual([hold(95000, { days }).kind, hold(96000, { days }).action], ['stop', 'hold']);
  const old = makeDays(T0 - DAY, { up: false });
  const signal = nextSignal(null, old, 20);
  assert.equal(signal.on, true);
  const stale = hold(96000, { days: old, signal });
  assert.deepEqual([stale.action, stale.indicators.signal, stale.indicators.ready], ['hold', 'on', false], '어제 신호가 남아 있어도 새 하루 봉이 올 때까지 기다린다');
  assert.equal(hold(94000, { days: old, signal }).kind, 'stop');
  // 엔진: 봉을 못 받는 날에도 손절
  const b = await held();
  b.fail = new Error('끊김');
  await b.nextDay(false);
  await b.bar(2);
  assert.ok(b.pos(), '확인하지 못한 하루 봉으로는 팔지 않는다');
  await b.tick(94000);
  assert.deepEqual([b.pos(), sold(b, 'stop')], [null, 1]);
  // 손실 한도·하루 한도·기록 확인으로 새 매수가 멈춰 있어도
  const c = await held();
  c.m.guard.tripped = { at: 1, reason: 'x' };
  c.e().state.exitOnly = true;
  c.e().state.buyBlock = '확인 필요';
  await c.tick(94000);
  assert.deepEqual([sold(c, 'stop'), c.notices('stop')[0].halted], [1, true]);
});

test('이탈 신호가 뜨면 이익이어도 모두 팔고, 풀릴 때까지 사지 않는다', async () => {
  const down = { days: makeDays(T0, { up: false }) };
  assert.deepEqual([hold(130000, down).kind, hold(96000, down).kind, hold(95000, down).kind], ['exit', 'exit', 'stop']);
  const b = await held();
  await b.tick(120000);
  b.now = Math.floor(b.now / DAY) * DAY + DAY - 60000; // 오전 8:59
  await b.tick(120000);
  assert.ok(b.pos());
  await b.nextDay(false);
  const sell = b.logs.find((l) => l.kind === 'sell');
  assert.deepEqual([b.pos(), sell.exit, sell.stop, sell.pnl > 0, b.notices('exit').length, b.notices('stop').length], [null, true, false, true, 1, 0]);
  b.rise = true;
  b.prices['KRW-BTC'] = 100000;
  await b.bar(3);
  assert.equal(b.count('buy'), 1);
  assert.match((await b.m.manualBuy('s1', { krw: 6000 })).error, new RegExp(SIGNAL_BUY_MSG));
  await b.nextDay(true);
  assert.equal(b.count('buy'), 2);
});

test('직접 추가 매수를 하면 손절선은 새 평균 매입가로 다시 계산한다', async () => {
  const b = bench({ params: { budgetKrw: 200000 } });
  b.rise = false;
  assert.equal((await b.m.manualBuy('s1', { krw: 99950, startAfter: true })).ok, true);
  assert.deepEqual([b.e().running, b.e().state.cycle.rule], [true, 'pullback']);
  await b.tick(96000);
  const r = await b.m.manualBuy('s1', { krw: 50000, expectAdd: true });
  assert.equal(r.ok, true, r.error);
  const avg = b.pos().avgPrice;
  assert.ok(avg < 99000 && avg > 98000, String(avg));
  await b.tick(94900); // 처음 손절선(95,000원)보다 아래
  assert.deepEqual([b.ind().stopLine, !!b.pos()], [stopLine(avg, 5), true]);
  await b.tick(avg * 0.95);
  assert.deepEqual([b.pos(), sold(b, 'stop')], [null, 1]);
  // 손절선에 닿아 파는 중이면 더 사지 않는다
  const c = await held();
  c.sellPlan = refuse;
  await c.tick(94900);
  assert.match((await c.m.manualBuy('s1', { krw: 6000, expectAdd: true })).error, /손절선에 닿아 파는 중/);
});

// ---------- 저장·재시작 ----------
test('다시 켜도 규칙과 손절선이 그대로다. 꺼진 사이 손절선 아래로 내려갔으면 시작하자마자 판다', async () => {
  const b = await held();
  b.make();
  await b.m.start('s1');
  await b.tick(96000);
  assert.deepEqual([b.e().state.cycle.rule, b.ind().stopLine, b.count('sell')], ['pullback', 95000, 0]);
  b.m.stop('s1');
  b.make();
  b.prices['KRW-BTC'] = 94000;
  b.now += 3 * HOUR;
  await b.bar(2);
  await b.tick(94000);
  assert.ok(b.pos(), '정지 중에는 팔지 않는다');
  await b.m.start('s1');
  await b.tick(94000);
  assert.deepEqual([b.pos(), sold(b, 'stop')], [null, 1]);
});

test('시작 확인 창: 이미 손절선 아래거나 이탈 신호면 시작하면 바로 판다고 알린다', () => {
  const warn = (o) => startSellWarning({ position: POS, cycle: CYC, price: 100000, stopPct: 5, ...o });
  assert.equal(warn(), '');
  assert.equal(warn({ price: 95001 }), '');
  assert.equal(warn({ price: 0 }), '');
  assert.match(warn({ price: 95000 }), /시작하면 바로 팔아요.*손절선/);
  assert.match(warn({ price: 96000, signal: { on: true } }), /시작하면 바로 팔아요.*이탈 신호/);
  assert.match(warn({ result: hold(95000) }), /손절선/);
  assert.match(warn({ result: hold(110000, { days: makeDays(T0, { up: false }) }) }), /이탈 신호/);
  assert.equal(warn({ signal: { on: true }, cycle: { ...CYC, rule: 'breakout', high: 100000 } }), '', '신고가 돌파 보유분은 신호로 팔지 않는다');
});

// ---------- 주문 고장 ----------
test('손절 실패: 간격을 두고 다시 팔고 알림은 한 번. 값이 되올라도, 다시 켜도 다 팔 때까지 판다', async () => {
  const b = await held();
  b.sellPlan = refuse;
  await b.tick(94900);
  assert.deepEqual([b.sells, !!b.pos(), b.e().running, b.notices('stop-fail').length], [1, true, true, 1]);
  for (let i = 0; i < 120; i += 1) await b.tick(94900, 'KRW-BTC', 1000);
  assert.ok(b.sells >= 4 && b.sells <= 7, `2분 동안 ${b.sells}번`);
  b.make();
  await b.m.start('s1');
  await b.tick(99000); // 손절선 위로 되올랐다
  assert.deepEqual([b.notices('stop-fail').length, b.notices('stop').length, b.ind().stopDue], [1, 0, true]);
  b.sellPlan = null;
  await b.beat(61000);
  await b.tick(99000);
  assert.deepEqual([b.pos(), b.notices('stop').length, b.e().state.cycle.trailAt || 0, b.e().state.cycle.cutFail || false], [null, 1, 0, false]);
});

test('이탈 매도 실패: 시세가 그대로여도 다시 팔고 알림은 한 번이다', async () => {
  const b = await held();
  b.sellPlan = refuse;
  await b.nextDay(false);
  assert.deepEqual([b.sells, b.notices('exit-fail').length], [1, 1]);
  for (let i = 0; i < 120; i += 1) await b.beat(1000);
  assert.ok(b.sells >= 4 && b.sells <= 7, `2분 동안 ${b.sells}번`);
  assert.deepEqual([!!b.pos(), b.e().running, b.notices('exit-fail').length], [true, true, 1]);
  b.sellPlan = null;
  for (let i = 0; i < 61; i += 1) await b.beat(1000);
  assert.deepEqual([b.pos(), b.notices('exit').length, sold(b, 'exit')], [null, 1, 1]);
});

test('부분 체결: 일부만 사졌어도 더 사지 않는다. 일부만 팔리면 값이 되올라도 남은 것을 이어서 판다', async () => {
  const b = bench();
  const buy = b.broker.marketBuy.bind(b.broker);
  b.broker.marketBuy = (m, k) => buy(m, k * 0.4);
  await b.m.start('s1');
  await b.bar(3);
  near(b.pos().cost, 40000, 5);
  assert.equal(b.count('buy'), 1);
  b.rise = false;
  const sell = b.broker.marketSell.bind(b.broker);
  b.broker.marketSell = (m, q) => sell(m, q / 2);
  const { qty } = b.pos();
  await b.tick(94900);
  near(b.pos().qty, qty / 2, 1e-7);
  assert.deepEqual([b.e().state.cycle.no, b.notices('stop').length], [1, 0]);
  b.broker.marketSell = sell;
  await b.tick(99000, 'KRW-BTC', 6000);
  assert.deepEqual([b.pos(), b.notices('stop').length, b.e().state.cycle.no], [null, 1, 2]);
});

test('결과를 모르는 주문: 확인될 때까지 다시 사지도, 두 번 팔지도 않는다(손절과 이탈 매도)', async () => {
  for (const how of ['stop', 'exit']) {
    const b = bench({ mode: 'live', slots: [{ ...defaultSlot('s1'), safety: { maxOrderPaper: 0, maxOrderLive: 1e6 } }] });
    const real = { buy: b.broker.marketBuy.bind(b.broker), sell: b.broker.marketSell.bind(b.broker) };
    let sent = 0;
    const lose = (f) => async (...a) => { sent += 1; await f(...a); throw new BrokerError('응답 없음', 'unconfirmed'); };
    b.broker.marketBuy = lose(real.buy);
    await b.m.start('s1');
    await b.bar();
    assert.deepEqual([sent, b.pos(), !!b.e().state.pendingOrder], [1, null, true]);
    for (let i = 0; i < 10; i += 1) await b.tick(100500, 'KRW-BTC', 2000);
    assert.equal(sent, 1, '모르는 동안 또 사지 않는다');
    await b.beat(15000);
    assert.deepEqual([b.pos().buys, b.e().state.cycle.rule], [1, 'pullback']);
    b.rise = false;
    sent = 0;
    b.broker.marketSell = lose(real.sell);
    if (how === 'stop') await b.tick(94000); else await b.nextDay(false);
    for (let i = 0; i < 10; i += 1) await b.tick(how === 'stop' ? 94000 : 100500, 'KRW-BTC', 2000);
    assert.deepEqual([sent, !!b.pos()], [1, true], how);
    await b.beat(15000);
    assert.deepEqual([sent, b.pos(), b.notices(how).length, b.notices(`${how}-fail`).length], [1, null, 1, 0], how);
  }
});

test('Review: 잔고 조회 실패나 요청 한도(429)로 주문이 나가지 않았으면 시세가 그대로여도 같은 봉에서 다시 산다. 두 번 사지 않고 5분이 지나면 사지 않는다', async () => {
  for (const [what, budgetMode] of [['getBalance', 'total'], ['marketBuy', 'total'], ['marketBuy', 'fixed']]) {
    for (const back of [true, false]) {
      const b = bench({ mode: 'live', budgetMode });
      b.e().config.safety.maxOrderKrw = 0;
      const real = b.broker[what].bind(b.broker);
      let calls = 0;
      let ok = false;
      const hook = async (...a) => { calls += 1; if (ok) return real(...a); throw new BrokerError('요청이 많음', 'too_many_requests', { status: 429 }); };
      await b.m.start('s1');
      b.broker[what] = hook;
      await b.bar();
      assert.deepEqual([calls, b.pos(), b.e().state.pendingOrder, b.e().running], [1, null, null, true], what);
      for (let i = 0; i < 100; i += 1) await b.beat(1000);
      assert.deepEqual([calls, b.pos(), b.e().running], [4, null, true], `${what} 30초마다`);
      ok = back;
      for (let i = 0; i < 400; i += 1) await b.beat(1000);
      assert.equal(b.count('buy'), back ? 1 : 0, what);
      if (!back) { ok = true; await b.beat(1000); assert.ok(calls <= 11 && !b.pos(), `${calls}`); }
    }
  }
});

test('Review: 결과를 모르는 매수와 거부된 매수는 같은 봉에서 다시 보내지 않는다', async () => {
  for (const code of ['unconfirmed', 'rejected']) {
    const b = bench({ mode: 'live' });
    let sent = 0;
    b.broker.marketBuy = async () => { sent += 1; throw new BrokerError('x', code, code === 'rejected' ? { status: 400 } : {}); };
    await b.m.start('s1');
    await b.bar();
    for (let i = 0; i < 280; i += 1) await b.beat(1000);
    assert.equal(sent, 1, code);
  }
});

test('Review: 총자산 자동으로 보유한 채 다시 시작하면 로그와 손실 한도 모두 살 때 고정한 돈을 쓴다(기본값 500,000원이 아니라)', async () => {
  const b = bench({ mode: 'live', budgetMode: 'total', krw: 200000, params: { budgetKrw: 500000 } });
  assert.equal((await b.m.manualBuy('s1', { krw: 100000 })).ok, true);
  b.make();
  await b.m.start('s1');
  const { budget } = b.e().state.cycle;
  assert.ok(budget <= 200000);
  assert.match(b.logs.filter((l) => /봇 시작/.test(l.msg)).at(-1).msg, new RegExp(`한도 ${budget.toLocaleString('ko-KR')}원`));
  assert.equal(b.m.lossView().budget, budget);
});

test('보유분이 5,000원보다 작으면 주문을 되풀이하지 않고, 팔 수 있는 크기면 판다', async () => {
  const b = await held();
  b.e().state.position = { ...b.pos(), qty: 0.05, cost: 5002 };
  await b.tick(94000); // 4,700원
  await b.tick(94000);
  assert.deepEqual([b.sells, b.ind().tooSmall, b.e().lastResult.reason], [0, true, TOO_SMALL_MSG]);
  b.e().state.position = { ...b.pos(), qty: 0.06, cost: 6003 };
  await b.tick(94000);
  assert.deepEqual([b.sells, b.pos()], [1, null]);
});

test('1초 안에 잇따라 온 마지막 시세가 손절선 아래면, 다음 시세가 없거나 봉 조회가 막혀도 다음 주기에 판다', async () => {
  for (const hang of [false, true]) {
    const b = await held();
    const e = b.e();
    await b.tick(100000);
    if (hang) { e.nextEvalAt = b.now; e.getCandles = () => new Promise(() => {}); }
    await b.tick(94000, 'KRW-BTC', 300);
    assert.ok(b.pos());
    await b.beat(1000);
    await b.beat(1000);
    assert.equal(b.pos(), null, String(hang));
  }
});

// ---------- 돈과 한도 ----------
test('최소 6,000원 앞뒤: 5,999원이면 사지 않고 6,000원이면 사며, 5% 내려와도 팔 수 있다', async () => {
  for (const budgetMode of ['fixed', 'total']) {
    const low = bench({ mode: 'live', budgetMode, krw: budgetMode === 'total' ? 5999 : 1e6, params: { budgetKrw: 5999 } });
    await low.m.start('s1').catch(() => {});
    await low.bar(2);
    assert.equal(low.count('buy'), 0, budgetMode);
    const b = await held({ mode: 'live', budgetMode, krw: budgetMode === 'total' ? 6000 : 1e6, params: { budgetKrw: 6000 } });
    await b.tick(94900);
    assert.deepEqual([b.pos(), sold(b, 'stop')], [null, 1], budgetMode);
  }
});

test('한도에 걸리면: 총자산으로 자동은 1회 최대까지만 한 번에 사고, 직접 정하기는 시작을 막는다', async () => {
  const b = bench({ mode: 'live', budgetMode: 'total', krw: 1e6, slots: [{ ...defaultSlot('s1'), safety: { maxOrderPaper: 0, maxOrderLive: 1e6 } }], getCaps: () => ({ maxOrderKrw: 80000, maxMarketKrw: 500000 }) });
  await b.m.start('s1');
  await b.bar(3);
  assert.deepEqual(b.logs.filter((l) => l.kind === 'buy').map((l) => l.krw), [80000]);
  const fixed = bench({ budgetMode: 'fixed', slots: [{ ...defaultSlot('s1'), safety: { maxOrderPaper: 80000, maxOrderLive: 0 } }] });
  await assert.rejects(fixed.m.start('s1'), /1회 최대/);
  assert.equal(fixed.count('buy'), 0);
});

const THREE = ['KRW-SOL', 'KRW-BTC', 'KRW-ETH'];
/** v0.6.0이 저장한 종목(손절 값이 없다) */
const v06 = (id, market) => ({ id, market, strategyId: 'infinite', params: { infinite: { budgetKrw: 500000, trailPct: 5, splits: 40, takePct: 1.5, dropPct: 2, maDays: 20 } }, safety: { maxOrderPaper: 0, maxOrderLive: 100000 }, reinvest: true, budgetMode: 'total' });

test('세 종목(실제 서버의 돈 202,205원): 같은 봉에서 함께 사도 저마다 약 67,401원이고, 서로의 몫을 쓰지 않는다', async () => {
  const slots = THREE.map((m, i) => normalizeSlot(v06(`s${i + 1}`, m), 'live'));
  const caps = { maxOrderKrw: 100000, maxMarketKrw: 500000 };
  const b = bench({ mode: 'live', budgetMode: null, krw: 202205, slots, params: { ...slots[0].params.infinite }, reinvest: true, getCaps: () => caps });
  await b.m.startAll();
  await b.bar();
  assert.equal(b.count('buy'), 3);
  for (const id of ['s1', 's2', 's3']) near(b.pos(id).cost, 67401, 60);
  assert.ok(b.broker.account.krw >= 0);
  b.rise = false;
  await b.tick(94000, 'KRW-SOL');
  await b.tick(130000, 'KRW-ETH');
  assert.deepEqual([b.pos('s1'), !!b.pos('s2'), !!b.pos('s3')], [null, true, true]);
  const left = b.broker.account.krw;
  b.prices['KRW-SOL'] = 100000;
  b.rise = true;
  await b.bar();
  // 다른 종목이 오른 만큼 총자산이 늘어도 남은 원화까지만 쓴다
  assert.ok(b.pos('s1').cost <= left + 1e-6 && b.broker.account.krw >= 0, `${b.pos('s1').cost} ≤ ${left}`);
  assert.deepEqual([b.pos('s2').buys, b.pos('s3').buys], [1, 1]);
});

// ---------- 설정 ----------
test('설정: 손절 1~20%(기본 5). 키우면 PIN 대상이고 줄이면 아니다', () => {
  const spec = PARAM_SPECS.infinite.find((s) => s.key === 'stopPct');
  assert.deepEqual([spec.min, spec.max, STRATEGIES.infinite.defaults.stopPct], [1, 20, 5]);
  const at = (stopPct) => ({ slots: [{ ...defaultSlot('s1'), params: { infinite: { ...P, stopPct } } }] });
  assert.deepEqual([raisesLimits(at(5), at(6)), raisesLimits(at(5), at(4)), raisesLimits(at(5), at(5))], [true, false, false]);
});

// ---------- 화면·요약 ----------
const SIG = { on: false, ma: 61000000, close: 62000000, maDays: 20, since: 0, day: T0 - DAY };
const view = (o) => cycleView({ signal: SIG, ready: true, now: T0, bars: [], params: { ...P, budgetKrw: 500000 }, ...o });
const linesOf = (v) => v.lines.map((l) => l.text).join('\n');

test('카드(기다리는 중): 15분봉이 1일 평균 위면 눌리기를, 아래면 넘어 마감하기를 기다린다', () => {
  const bars = (prev, close) => makeBars(T0, { price: 65200000 }).map((b, i, a) => ({ ...b, c: i === a.length - 1 ? close : i === a.length - 2 ? prev : i === a.length - 3 ? 2 * 65200000 - prev : i === a.length - 4 ? 2 * 65200000 - close : b.c }));
  const up = cardView({ view: view({ price: 65400000, bars: bars(65300000, 65400000) }), running: true });
  assert.deepEqual([up.oneShot, up.state, up.sig], [true, '기다리는 중', '✓ 20일 평균 위 · +7.2%']);
  assert.match(linesOf(up), /^1일 평균 65,200,000원까지 눌리기를 기다려요\n1일 평균은 지금 가격에서 −0\.31%$/);
  const down = cardView({ view: view({ price: 65000000, bars: bars(65100000, 65000000) }), running: true });
  assert.match(linesOf(down), /^눌리는 중 · 15분봉이 1일 평균 65,200,000원을 넘어 마감하면 사요/);
  assert.match(down.next, /다음 확인/);
  const on = cardView({ view: view({ signal: { ...SIG, on: true }, price: 65000000, bars: bars(65100000, 65000000) }), running: true });
  assert.ok(!/마감하면 사요|기다려요/.test(linesOf(on)), '이탈 신호 중에는 사겠다고 하지 않는다');
  const next = (list) => cardView({ view: view({ price: 65000000, bars: list }), running: true }).next;
  assert.deepEqual([next([]), next(bars(65100000, 65000000).slice(-50))], ['15분봉을 확인하는 중', '1일 평균을 낼 봉이 모자라 사지 않아요']);
});

test('카드(보유 중): 산 가격, 손절선과 거기서 팔릴 때의 손익, 20일 평균. 팔 때인데 못 팔면 강조한다', () => {
  const position = { qty: 0.008, cost: 512256, avgPrice: 64000000, enteredAt: T0 - 60000, buys: 1 };
  const cycle = { ...CYC, budget: 512256, unit: 512256 };
  const at = (o, c = {}) => cardView({ view: view({ price: 65000000, position, cycle, ...o }), held: true, running: true, ...c });
  const v = at({});
  const text = linesOf(v);
  assert.match(text, /산 가격 64,000,000원/);
  assert.match(text, /손절선 60,800,000원 · 지금 가격에서 −6\.5%/);
  assert.match(text, /거기서 팔리면 약 −26,099원\(−5\.1%\)/);
  assert.match(text, /20일 평균 61,000,000원 · 하루 봉이 이 아래로 마감하면 팔아요/);
  assert.ok(!/고점/.test(v.aria + text));
  assert.deepEqual([v.state, v.takeLine, v.alarm, v.notes, v.next], ['보유 중', null, false, [], '산 가격에서 5% 내려오면 손절해요']);
  assert.deepEqual(tradePoints({ result: { indicators: view({ price: 65000000, position, cycle }) }, position }), [{ kind: 'sell-down', label: '손절선', price: 60800000 }]);
  const stopped = at({ price: 60000000 }, { running: false });
  assert.deepEqual([stopped.alarm, stopped.next], [true, '정지 중 · 시작하면 바로 팔아요']);
  const on = { signal: { ...SIG, on: true, ma: 70000000 } };
  assert.deepEqual([at(on).next, at(on).alarm, at(on, { running: false }).alarm, at(on, { running: false }).next], ['이탈 매도 · 모두 파는 중', false, true, '정지 중 · 시작하면 바로 팔아요']);
  assert.deepEqual([at({ price: 60000000 }).next, at({ price: 60000000, cycle: { ...cycle, trailAt: 1, cutFail: true } }).alarm], ['손절 · 모두 파는 중', true]);
});

test('요약: 새 규칙은 손절선과 손절 %만 담는다', async () => {
  const b = await held();
  await b.tick(110000);
  const rep = buildReport({ mode: 'paper', now: b.now, slots: b.settings.slots, states: { s1: b.e().state }, prices: b.prices }).markets[0];
  assert.deepEqual([rep.cycle.rule, rep.cycle.stopLine, rep.cycle.high, rep.cycle.trailLine], ['pullback', 95000, null, null]);
  assert.deepEqual(rep.params, { budgetKrw: 100000, stopPct: 5 });
});

test('화면 문구: 시작 확인 창이 손해여도 판다는 것·승률·수익 보장 없음을 말한다', () => {
  const src = fs.readFileSync(new URL('../main.js', import.meta.url), 'utf8');
  const line = src.match(/const EXIT_LINE = '([^']+)'/)[1];
  assert.match(line, /손해여도 자동으로 팔아요.*열 번 중 일곱 번쯤 졌.*더 낮은 가격.*수익을 보장하지 않아요/);
  assert.equal(STRATEGIES.infinite.name, '눌림목');
});

// ---------- 이어받기 ----------
/** v0.6.0이 남긴 파일을 그대로 읽는 실제 서버 엔진. 시세·주문은 가짜 */
async function server(states = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub03-pullback-'));
  const file = path.join(dir, 'engine.json');
  const slots = THREE.map((m, i) => v06(`s${i + 1}`, m));
  const settings2 = { ...defaultSettings2(), slots, selectedSlotId: 's1', nextSlotNo: 4, slotsMode: 'live' };
  const make = () => createEngineHost({
    file, tickMs: 0, log: () => {},
    fetchImpl: async () => { throw new Error('시험'); }, ordersFetch: async () => { throw new Error('시험'); },
    WebSocketImpl: class { constructor() { throw new Error('시험'); } }, serverInfo: { keyConfigured: true, dryRun: false, allowedMarkets: '*', maxOrderKrw: 100000, maxMarketKrw: 500000 }
  });
  let host = make();
  const r = await host.handle('POST', '/api/engine/import', { mode: 'live', settings2, bot2: { paper: null, live: { version: 2, slots: states, account: {}, wasRunning: [] } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  host.shutdown();
  // v0.6.0이 쓴 파일: 손절 값이 없고 세 종목이 실행 중이었다
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const [k, v] of Object.entries(disk.items)) {
    const o = JSON.parse(v);
    if (k.endsWith('settings2')) for (const s of [...o.slots, ...Object.values(o.slotsBy || {}).flat()]) if (s?.params) delete s.params.infinite.stopPct;
    if (k.endsWith(botKey('live'))) { o.wasRunning = ['s1', 's2', 's3']; for (const s of Object.values(o.slots)) s.running = true; }
    disk.items[k] = JSON.stringify(o).replace(/"stopPct":5,?/g, '').replace(/,}/g, '}');
  }
  const text = JSON.stringify(disk);
  assert.ok(!text.includes('stopPct') && text.includes('trailPct') && text.includes('wasRunning'));
  fs.writeFileSync(file, text);
  host = make();
  await host.boot();
  return { host, state: async () => (await host.handle('GET', '/api/engine/state')).body, close: () => { host.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('이어받기(실제 서버 v0.6.0, 세 종목·보유 없음): 손절 5%만 더하고 종목·한도·방식은 그대로, 다시 켜면 정지 상태로 올라온다', async () => {
  const s = await server();
  try {
    const st = await s.state();
    assert.deepEqual(st.settings2.slots.map((x) => [x.market, x.budgetMode, x.safety.maxOrderLive, x.params.infinite.stopPct, x.params.infinite.trailPct]), THREE.map((m) => [m, 'total', 100000, 5, 5]));
    assert.deepEqual(['s1', 's2', 's3'].map((id) => [st.slots[id].running, st.slots[id].state.position]), [[false, null], [false, null], [false, null]]);
    assert.ok(st.logsAll.live.some((l) => /실거래 종목 3개를 정지 상태로 두었습니다.*손절과 이탈 매도도 하지 않습니다/.test(l.msg)));
    // 손절을 모르는 v0.6 화면이 저장해도 서버 값이 바뀌지 않는다
    const next = structuredClone(st.settings2);
    next.slots[0].params.infinite.stopPct = 3;
    assert.equal((await s.host.handle('PUT', '/api/engine/settings', { settings2: next })).status, 200);
    const old = structuredClone(next);
    delete old.slots[0].params.infinite.stopPct;
    old.slots[0].params.infinite.trailPct = 9;
    assert.equal((await s.host.handle('PUT', '/api/engine/settings', { settings2: old })).status, 200);
    const p = (await s.state()).settings2.slots[0].params.infinite;
    assert.deepEqual([p.stopPct, p.trailPct], [3, 5]);
  } finally { s.close(); }
});

test('이어받기(실제 서버): 신고가 돌파·물타기·그보다 옛 보유분은 산 때의 규칙과 값 그대로 판단한다', async () => {
  const pos = (market, o = {}) => ({ market, qty: 0.3, avgPrice: 200000, cost: 60030, buys: 1, enteredAt: 5, dryRun: false, ...o });
  const states = {
    s1: { position: pos('KRW-SOL'), cycle: { no: 4, budget: 67401, unit: 67401, splits: 1, rule: 'breakout', lastBar: 7, doneNotified: false, boughtAt: 5, high: 220000, trailAt: 0 }, realizedPnl: 0 },
    s2: { position: pos('KRW-BTC'), cycle: { no: 2, budget: 202298, unit: 5057.45, splits: 40, rule: 'double', lastBar: 7, doneNotified: false }, realizedPnl: 0 },
    s3: { position: pos('KRW-ETH'), cycle: { no: 9, budget: 202298, unit: 5057.45, splits: 40, lastBar: 7, doneNotified: false }, realizedPnl: 0 }
  };
  const s = await server(states);
  try {
    const st = await s.state();
    for (const [id, want] of Object.entries(states)) for (const [k, v] of Object.entries(want.cycle)) assert.equal(st.slots[id].state.cycle[k], v, `${id} ${k}`);
    assert.equal(st.slots.s3.state.cycle.rule, undefined);
    const run = (id, price, o = {}) => {
      const e = s.host.manager.get(id);
      const r = evaluate('infinite', { days: makeDays(T0, { price: 200000 }), bars: [], now: T0, position: e.state.position, cycle: e.state.cycle, params: e.config.params, price, ...o });
      return r.kind || r.action;
    };
    const down = { days: makeDays(T0, { price: 200000, up: false }) };
    // 신고가 돌파: 고점 220,000원에서 5%(209,000원). 이익이어도 팔고, 이탈 신호로는 팔지 않는다
    assert.deepEqual([run('s1', 209001), run('s1', 209000), run('s1', 210000, down)], ['hold', 'trail', 'hold']);
    // 물타기·더 옛 규칙: 손절선도 고점도 없고 익절 1.5%와 이탈 매도
    for (const id of ['s2', 's3']) assert.deepEqual([run(id, 180000), run(id, 203000), run(id, 190000, down)], ['hold', 'take', 'exit'], id);
  } finally { s.close(); }
});

test('이어받기: 옛 보유분이 제 규칙으로 다 팔리면 다음 사이클부터 눌림목이다', async () => {
  for (const [open, out, how] of [[openBreakout, 94900, 'trail'], [openDouble, 105100, 'take']]) {
    const b = bench({ old: true });
    await b.m.start('s1');
    await open(b.e(), b.broker, { now: b.now });
    const { rule } = b.e().state.cycle;
    await b.tick(out);
    assert.deepEqual([b.pos(), sold(b, how), sold(b, 'stop')], [null, 1, 0], rule);
    b.prices['KRW-BTC'] = 100000;
    await b.bar();
    assert.equal(b.pos(), null, '눌렸다 넘지 않았다');
    b.rise = true;
    await b.bar();
    assert.deepEqual([b.e().state.cycle.rule, b.e().state.cycle.no], ['pullback', 2]);
    near(b.pos().cost, 100000, 2);
    await b.tick(94900);
    assert.deepEqual([b.pos(), sold(b, 'stop')], [null, 1]);
  }
});

test('이어받기: 두 번 읽어도 같고, 바꾼 손절을 되돌리지 않는다. 잘못된 손절 값으로는 시작하지 않는다', async () => {
  const once = normalizeSettings2({ ...defaultSettings2(), slots: [v06('s1', 'KRW-SOL')], selectedSlotId: 's1' });
  assert.equal(once.slots[0].params.infinite.stopPct, 5);
  once.slots[0].params.infinite.stopPct = 7;
  assert.deepEqual(normalizeSettings2(structuredClone(once)), once);
  for (const bad of [0, null, '5', 99]) {
    const b = bench({ params: { stopPct: bad } });
    await assert.rejects(b.m.start('s1'), /손절/, String(bad));
  }
});
