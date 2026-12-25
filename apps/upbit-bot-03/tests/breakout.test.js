// 신고가 돌파(v0.6.0, spec 14장): 24시간 최고가를 넘으면 한 번에 사고, 산 뒤 고점에서 정한 %만큼 내려오면 모두 판다
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluate, freshCycle, highBefore, trailLine, trailState, cycleView, STRATEGIES, BAR_MS, HIGH_MS, SIGNAL_BUY_MSG, TOO_SMALL_MSG } from '../lib/strategies.js';
import { BrokerError } from '../lib/brokers.js';
import { defaultSettings2, defaultSlot, normalizeSettings2, normalizeSlot, startLimitError } from '../lib/slots.js';
import { raisesLimits, createEngineHost } from '../server/engine-host.js';
import { buildReport } from '../server/report.js';
import { cardView, startSellWarning, totalText } from '../ui/points.js';
import { bench, openDouble, makeDays, makeBars, withToday, BAR, DAY, T0 } from './helpers.js';

const P = { ...STRATEGIES.infinite.defaults, budgetKrw: 100000 };
const near = (a, b, d = 1) => assert.ok(Math.abs(a - b) <= d, `${a} ≈ ${b}`);
const refuse = async () => { throw new BrokerError('거부', 'rejected'); };
/** 판단하는 봉의 종가 close, 앞의 봉은 고가 high. edit로 봉을 고친다 */
const barsOf = ({ high = 100000, close = 100001, n = 120, edit = null } = {}) => {
  const bars = makeBars(T0, { n, price: 100000 }).map((b) => ({ ...b, h: high }));
  Object.assign(bars[n - 1], { h: Math.max(close, 100000), c: close });
  edit?.(bars);
  return bars;
};
const judge = (o = {}, b = {}) => evaluate('infinite', { days: makeDays(T0), bars: barsOf(b), now: T0, position: null, params: P, price: 100001, ...o });
/** 100,000원에 산 직후(산 돈 약 100,000원, 고점 100,000원, 매도선 95,000원) */
async function held(o) {
  const b = bench(o);
  b.sells = 0;
  const sell = b.broker.marketSell.bind(b.broker);
  b.sellPlan = null;
  b.broker.marketSell = async (...a) => { b.sells += 1; return b.sellPlan ? b.sellPlan(sell, a) : sell(...a); };
  await b.m.start('s1');
  await b.bar();
  assert.deepEqual([b.pos().buys, b.e().state.cycle.rule], [1, 'breakout']);
  b.rise = false; // 다시 사지 않게
  return b;
}
const trails = (b) => b.logs.filter((l) => l.kind === 'sell' && l.trail).length;

// ---------- 살 때 ----------
test('24시간 최고가와 같으면 안 사고 넘으면 산다. 쓸 돈을 한 번에 모두 쓴다', () => {
  assert.equal(judge({}, { close: 100000 }).action, 'hold');
  const r = judge();
  assert.deepEqual([r.action, r.reason, r.amount, r.bar], ['buy', '24시간 최고가 돌파', 99950, T0 - BAR_MS]);
  assert.equal(judge({}, { high: 100000.5, close: 100000.4 }).action, 'hold');
});

test('판단하는 봉 자신의 고가는 최고가에 넣지 않는다. 꼬리만 넘고 종가가 넘지 않으면 안 산다', () => {
  assert.equal(judge({}, { edit: (b) => { b.at(-1).h = 130000; } }).action, 'buy');
  assert.equal(judge({}, { close: 99999, edit: (b) => { b.at(-1).h = 130000; } }).action, 'hold');
  const bars = barsOf({ edit: (b) => { b.at(-1).h = 130000; } });
  assert.equal(highBefore(bars, bars.at(-1).t), 100000);
  assert.equal(judge({}).indicators.dayHigh, 100001, '화면은 다음 봉이 넘어야 할 값: 막 끝난 봉도 센다');
});

test('24시간의 끝: 정확히 24시간 앞의 봉까지 세고 그보다 오래된 봉은 세지 않는다', () => {
  const at = (k) => judge({}, { edit: (b) => { b[b.length - 1 - k].h = 130000; } }).action;
  assert.equal(HIGH_MS / BAR_MS, 96);
  assert.deepEqual([at(1), at(96), at(97)], ['hold', 'hold', 'buy']);
});

test('봉이 모자라거나 빠졌거나 잘못됐을 때: 24시간 앞까지 닿지 않으면 안 사고, 거래가 없어 빠진 봉은 그대로 센다', () => {
  assert.equal(judge({}, { n: 97 }).action, 'buy', '판단하는 봉 + 앞 96개');
  for (const n of [96, 20, 2, 1]) {
    const r = judge({}, { n });
    assert.equal(r.action, 'hold', `${n}개`);
  }
  assert.equal(judge({}, { n: 20 }).indicators.wait, 'short');
  assert.equal(judge({ bars: [] }).action, 'hold');
  const gap = (edit) => judge({}, { edit }).action;
  assert.equal(gap((b) => b.splice(60, 10)), 'buy', '중간이 비어도 남은 봉의 최고가로 본다');
  assert.equal(gap((b) => { b[50].h = 130000; b.splice(60, 10); }), 'hold');
  for (const bad of [0, NaN, undefined, -1, null]) assert.equal(gap((b) => { b[60].h = bad; }), 'hold', `고가 ${bad}`);
  for (const bad of [0, NaN]) assert.equal(gap((b) => { b.at(-1).c = bad; }), 'hold', `종가 ${bad}`);
});

test('받아 두는 15분봉 200개(50시간)면 24시간 최고가에 넉넉하다', async () => {
  const src = fs.readFileSync(new URL('../server/engine-host.js', import.meta.url), 'utf8') + fs.readFileSync(new URL('../main.js', import.meta.url), 'utf8');
  assert.equal([...src.matchAll(/fetchCandles: \(unit, market, opts\) => client\.getCandles\(unit, market, 200,/g)].length, 2);
  assert.ok(200 * BAR_MS >= HIGH_MS * 2);
});

test('20일 평균: 하루 봉이 평균과 같거나 아래(이탈 신호), 지금 값이 평균 아래(이탈 주의), 15분봉이 평균 아래면 안 산다', () => {
  const { ma } = judge().indicators;
  const on = judge({ days: makeDays(T0, { up: false }) });
  assert.deepEqual([on.action, on.indicators.signal], ['hold', 'on']);
  const caution = judge({ price: ma });
  assert.deepEqual([caution.action, caution.indicators.signal], ['hold', 'caution']);
  assert.equal(judge({ price: ma * 1.0001 }).action, 'buy');
  // 15분봉이 최고가는 넘었지만 평균 아래
  const low = judge({}, { high: 90000, close: 95000, edit: (b) => b.forEach((x, i) => { if (i < b.length - 1) x.c = 90000; }) });
  assert.equal(low.action, 'hold');
  assert.equal(judge({ days: makeDays(T0, { n: 19 }) }).indicators.wait, 'nodata');
  assert.equal(judge({ days: makeDays(T0 - DAY) }).action, 'hold', '새 하루 봉을 확인할 때까지');
});

test('한 봉에 한 번, 5분 넘게 늦은 봉은 쓰지 않는다. 잘못된 현재가(0)로는 사지도 팔지도 않는다', () => {
  assert.equal(judge({ cycle: { ...freshCycle(), lastBar: T0 - BAR_MS } }).action, 'hold');
  assert.deepEqual([judge({ now: T0 + 300000 }).action, judge({ now: T0 + 300001 }).action], ['buy', 'hold']);
  for (const price of [0, NaN, undefined, null, -5]) {
    assert.equal(judge({ price }).action, 'hold', String(price));
    const r = judge({ price, position: { qty: 1, cost: 100050, avgPrice: 100000 }, cycle: { ...freshCycle(), budget: 1e5, unit: 1e5, splits: 1, rule: 'breakout', high: 200000, boughtAt: T0 } });
    assert.deepEqual([r.action, r.indicators.high], ['hold', 200000], `보유 ${price}`);
  }
});

test('날수는 20일과 24시간으로 고정이다: 저장된 옛 날수(maDays)는 새 규칙에 쓰지 않는다', () => {
  assert.equal(judge({ params: { ...P, maDays: 5 } }).indicators.ma, judge().indicators.ma);
});

test('엔진: 넘어 마감한 다음에 한 번에 사고, 그 뒤에는 더 넘거나 떨어져도 더 사지 않는다. 같은 봉에서 다시 켜도 한 번이다', async () => {
  const b = bench();
  b.rise = false;
  await b.m.start('s1');
  await b.bar(3);
  assert.equal(b.count('buy'), 0, '넘지 않았다');
  b.rise = true;
  await b.bar();
  near(b.pos().cost, 100000, 2);
  for (let i = 0; i < 2; i += 1) { b.make(); await b.m.start('s1'); await b.tick(100000); }
  for (const p of [101000, 103000, 99500, 98500]) { b.prices['KRW-BTC'] = p; await b.bar(); }
  assert.deepEqual([b.count('buy'), b.count('sell')], [1, 0]);
  // 판 봉에서 바로 다시 사지 않고 다음 봉부터 본다
  await b.tick(97000);
  assert.equal(b.pos(), null);
  b.prices['KRW-BTC'] = 100000;
  await b.tick(100000);
  assert.equal(b.count('buy'), 1);
  await b.bar();
  assert.deepEqual([b.count('buy'), b.e().state.cycle.no], [2, 2]);
});

// ---------- 팔 때 ----------
test('매도선은 고점의 정확히 5% 아래다: 바로 위면 안 팔고 닿으면 판다. 소수 가격에도 흔들리지 않는다', () => {
  assert.equal(trailLine(100000, 5), 95000);
  const cycle = { ...freshCycle(), budget: 1e5, unit: 1e5, splits: 1, rule: 'breakout', high: 100000, boughtAt: T0 };
  const position = { qty: 1, cost: 100050, avgPrice: 100000, enteredAt: T0 };
  const at = (price, o = {}) => judge({ price, position, cycle, ...o });
  assert.deepEqual([at(95000.01).action, at(95000).action, at(94000).action], ['hold', 'sell', 'sell']);
  assert.deepEqual([at(95000).kind, at(95000).reason], ['trail', '고점 대비 매도']);
  assert.deepEqual([at(97000, { params: { ...P, trailPct: 3 } }).action, at(97001, { params: { ...P, trailPct: 3 } }).action], ['sell', 'hold']);
  for (const high of [0.1, 0.0123, 1234.5]) {
    const small = { position: { qty: 1e9, cost: high * 1e9, avgPrice: high, enteredAt: T0 }, cycle: { ...cycle, high } };
    assert.equal(judge({ ...small, price: high * 0.95 }).action, 'sell', String(high));
    assert.equal(judge({ ...small, price: high * 0.9501 }).action, 'hold', String(high));
  }
});

test('처음 고점은 평균 매입가다. 고점은 내려가지 않고, 매수 전의 고가와 산 시각에 만들어지던 봉의 고가는 쓰지 않는다', () => {
  const position = { qty: 1, cost: 100050, avgPrice: 100000, enteredAt: T0 };
  const cycle = { rule: 'breakout', high: 0, boughtAt: T0 + 6000 };
  const at = (o) => trailState({ position, cycle, trailPct: 5, price: 99000, ...o });
  assert.deepEqual([at().high, at().line], [100000, 95000]);
  const bars = [...makeBars(T0).map((b) => ({ ...b, h: 150000 })), { t: T0, o: 1, h: 140000, l: 1, c: 1 }]; // T0에 시작한 봉은 사기 전부터 만들어지던 봉
  assert.equal(at({ bars }).high, 100000);
  bars.push({ t: T0 + BAR, o: 1, h: 108000, l: 1, c: 1 });
  assert.equal(at({ bars }).high, 108000, '산 뒤에 시작한 봉');
  assert.equal(at({ bars, cycle: { ...cycle, high: 120000 } }).high, 120000, '저장된 고점이 더 높으면 그대로');
  bars.push({ t: T0 + 2 * BAR, h: NaN }, { t: T0 + 3 * BAR, h: 0 });
  assert.equal(at({ bars }).high, 108000);
  // 매도선에서 팔릴 때의 손익은 수수료를 뺀 값
  near(at({ cycle: { ...cycle, high: 110000 } }).pnl, 104500 * 0.9995 - 100050, 1e-6);
  assert.equal(trailState({ position, cycle: { rule: 'double' }, trailPct: 5 }), null);
  assert.equal(trailState({ position: null, cycle, trailPct: 5 }), null);
});

test('엔진: 값이 오르면 매도선이 따라 오르고, 내려와도 고점은 그대로다. 닿으면 손익과 상관없이 모두 판다', async () => {
  const b = await held();
  near(b.ind().trailLine ?? b.e().trail.line, 95000, 60);
  await b.tick(120000);
  await b.tick(115000);
  assert.deepEqual([b.e().state.cycle.high, b.ind().trailLine, b.count('sell')], [120000, 114000, 0]);
  await b.tick(114001);
  assert.ok(b.pos());
  await b.tick(114000);
  const sell = b.logs.find((l) => l.kind === 'sell');
  assert.deepEqual([b.pos(), sell.trail, sell.exit, sell.cut, sell.take, sell.pnl > 0, b.e().running], [null, true, false, false, false, true, true]);
  assert.match(sell.msg, /\(고점 대비 매도\)$/);
  const [told] = b.notices('trail');
  assert.deepEqual([told.high, told.trailPct, told.cycle, b.e().state.cycle.high || 0], [120000, 5, 1, 0]);
  const c = await held();
  await c.tick(94000);
  assert.deepEqual([c.pos(), trails(c), c.logs.find((l) => l.kind === 'sell').pnl < 0], [null, 1, true]);
});

test('정해 둔 이익·추가 매수·시간 손절·이탈 신호로는 팔거나 사지 않는다', async () => {
  const b = await held();
  await b.tick(101600); // 옛 익절 1.5%
  b.prices['KRW-BTC'] = 97000;
  await b.bar(8); // 2시간, 옛 간격 2% 아래
  assert.deepEqual([b.count('buy'), b.count('sell'), b.ind().cutAt], [1, 0, null]);
  await b.nextDay(false);
  await b.bar(4);
  assert.deepEqual([b.ind().signal, b.count('sell'), !!b.pos(), b.notices('exit').length], ['on', 0, true, 0], '이탈 신호가 떠도 팔지 않는다');
  assert.match((await b.m.manualBuy('s1', { krw: 6000, expectAdd: true })).error, new RegExp(SIGNAL_BUY_MSG));
  await b.tick(96521);
  assert.ok(b.pos());
  await b.tick(96520); // 고점 101,600원의 정확히 5% 아래
  assert.equal(b.pos(), null);
  b.rise = true;
  b.prices['KRW-BTC'] = 110000;
  await b.bar(3);
  assert.equal(b.count('buy'), 1, '신호 중에는 최고가를 넘어도 사지 않는다');
  b.prices['KRW-BTC'] = 100000;
  await b.nextDay(true);
  assert.equal(b.count('buy'), 2);
});

test('하루 봉·15분봉을 못 받아도, 손실 한도·하루 한도·기록 확인으로 새 매수가 멈춰 있어도 판다', async () => {
  const b = await held();
  b.fail = new Error('끊김');
  await b.nextDay(false);
  await b.tick(94000);
  assert.deepEqual([b.pos(), trails(b)], [null, 1]);
  const c = await held();
  c.m.guard.tripped = { at: 1, reason: 'x' };
  c.e().state.exitOnly = true;
  c.e().state.buyBlock = '확인 필요';
  await c.tick(94000);
  assert.deepEqual([trails(c), c.notices('trail')[0].halted], [1, true]);
});

// ---------- 저장·재시작 ----------
test('다시 켜도 고점이 남고, 꺼져 있던 동안의 고점은 15분봉의 고가로 찾는다', async () => {
  const b = await held();
  await b.tick(110000);
  await b.beat(11000);
  b.make();
  await b.m.start('s1');
  await b.tick(108000);
  assert.deepEqual([b.e().state.cycle.high, b.ind().trailLine], [110000, 104500]);
  // 3시간 꺼진 사이 130,000원까지 갔다 왔다. 매수 전의 200,000원 봉은 쓰지 않는다
  const boughtAt = b.e().state.cycle.boughtAt;
  b.barsOf = (now) => makeBars(now, { price: 124000 }).map((x) => ({ ...x, h: x.t < boughtAt ? 200000 : x.t === Math.floor(b.t1 / BAR) * BAR + BAR ? 130000 : 124000 }));
  b.t1 = b.now;
  b.now += 3 * 3600000;
  b.prices['KRW-BTC'] = 124000;
  b.make();
  await b.m.start('s1');
  await b.tick(124000);
  assert.deepEqual([b.e().state.cycle.high, b.ind().trailLine, b.count('sell')], [130000, 123500, 0]);
  // 고점이 저장되지 못한 채 꺼졌어도 봉에서 되찾는다
  b.saved.slots.s1.cycle.high = 100000;
  b.make();
  await b.m.start('s1');
  await b.tick(124000);
  assert.equal(b.e().state.cycle.high, 130000);
});

test('시작할 때 이미 매도선 아래면 시작하자마자 판다. 확인 창이 먼저 알린다. 정지 중에는 팔지 않는다', async () => {
  const b = await held();
  await b.tick(120000);
  b.m.stop('s1');
  const warn = (price) => startSellWarning({ position: b.pos(), cycle: b.e().state.cycle, price, trailPct: 5 });
  assert.equal(warn(114001), '');
  assert.match(warn(114000), /시작하면 바로 팔아요/);
  b.prices['KRW-BTC'] = 110000;
  await b.bar(3);
  await b.tick(110000);
  assert.ok(b.pos());
  await b.m.start('s1');
  await b.tick(110000);
  assert.deepEqual([b.pos(), trails(b)], [null, 1]);
});

test('고점은 매 시세마다 저장하지 않는다: 오르는 1분 동안 저장은 10초에 한 번쯤이다', async () => {
  const b = await held();
  const { saveState } = b.e();
  let saves = 0;
  b.e().saveState = (...a) => { saves += 1; return saveState(...a); };
  for (let i = 1; i <= 120; i += 1) await b.tick(100000 + i * 10, 'KRW-BTC', 500);
  assert.ok(b.e().state.cycle.high >= 101190, '가격 판단은 1초에 한 번');
  assert.ok(saves >= 5 && saves <= 14, `저장 ${saves}번`);
});

// ---------- 주문 고장 ----------
test('매도 실패: 간격을 두고 다시 팔고 알림은 한 번. 값이 되올라도, 다시 켜도 다 팔 때까지 판다', async () => {
  const b = await held();
  b.sellPlan = refuse;
  await b.tick(94900);
  assert.deepEqual([b.sells, !!b.pos(), b.e().running, b.notices('trail-fail').length], [1, true, true, 1]);
  for (let i = 0; i < 120; i += 1) await b.tick(94900, 'KRW-BTC', 1000);
  assert.ok(b.sells >= 4 && b.sells <= 7, `2분 동안 ${b.sells}번`);
  b.make();
  await b.m.start('s1');
  await b.tick(96000); // 매도선 위로 되올랐다
  assert.deepEqual([b.notices('trail-fail').length, b.notices('trail').length, b.ind().trailDue], [1, 0, true]);
  b.sellPlan = null;
  await b.beat(61000);
  await b.tick(96000);
  assert.deepEqual([b.pos(), b.notices('trail').length, b.e().state.cycle.trailAt || 0, b.e().state.cycle.cutFail || false], [null, 1, 0, false]);
});

test('부분 체결: 일부만 사졌어도 더 사지 않고 고점은 그대로 센다. 일부만 팔리면 남은 것을 이어서 판다', async () => {
  const b = bench();
  const buy = b.broker.marketBuy.bind(b.broker);
  b.broker.marketBuy = (m, k) => buy(m, k * 0.4);
  await b.m.start('s1');
  await b.bar(3);
  near(b.pos().cost, 40000, 5);
  assert.equal(b.count('buy'), 1);
  b.rise = false;
  await b.tick(110000);
  const sell = b.broker.marketSell.bind(b.broker);
  b.broker.marketSell = (m, q) => sell(m, q / 2);
  const { qty } = b.pos();
  await b.tick(104400);
  near(b.pos().qty, qty / 2, 1e-7);
  assert.deepEqual([b.e().state.cycle.no, b.notices('trail').length, b.e().state.cycle.high], [1, 0, 110000]);
  b.broker.marketSell = sell;
  await b.tick(106000, 'KRW-BTC', 6000); // 되올라도 나머지를 판다
  assert.deepEqual([b.pos(), b.notices('trail').length, b.e().state.cycle.no], [null, 1, 2]);
});

test('결과를 모르는 주문: 확인될 때까지 사지도 팔지도 않는다. 산 시각은 주문을 보낸 때다', async () => {
  const b = bench({ mode: 'live', slots: [{ ...defaultSlot('s1'), safety: { maxOrderPaper: 0, maxOrderLive: 1e6 } }] });
  const real = { buy: b.broker.marketBuy.bind(b.broker), sell: b.broker.marketSell.bind(b.broker) };
  let sent = 0;
  const lose = (f) => async (...a) => { sent += 1; await f(...a); throw new BrokerError('응답 없음', 'unconfirmed'); };
  b.broker.marketBuy = lose(real.buy);
  await b.m.start('s1');
  await b.bar();
  const at = b.now;
  assert.deepEqual([sent, b.pos(), !!b.e().state.pendingOrder], [1, null, true]);
  for (let i = 0; i < 10; i += 1) await b.tick(100500, 'KRW-BTC', 2000);
  assert.equal(sent, 1, '모르는 동안 또 사지 않는다');
  await b.beat(15000);
  assert.deepEqual([b.pos().buys, b.e().state.cycle.rule, b.e().state.cycle.boughtAt], [1, 'breakout', at]);
  b.rise = false;
  sent = 0;
  b.broker.marketSell = lose(real.sell);
  await b.tick(94000);
  for (let i = 0; i < 10; i += 1) await b.tick(94000, 'KRW-BTC', 2000);
  assert.deepEqual([sent, !!b.pos()], [1, true]);
  await b.beat(15000);
  assert.deepEqual([sent, b.pos(), b.notices('trail').length, b.notices('trail-fail').length], [1, null, 1, 0]);
});

test('보유분이 5,000원보다 작으면 주문을 되풀이하지 않고, 팔 수 있는 크기면 판다', async () => {
  const b = await held();
  b.e().state.position = { ...b.pos(), qty: 0.05, cost: 5002 };
  await b.tick(94000); // 4,700원
  await b.tick(94000);
  assert.deepEqual([b.sells, b.ind().tooSmall, b.e().lastResult.reason], [0, true, TOO_SMALL_MSG]);
  await b.tick(96000);
  assert.deepEqual([b.sells, !!b.pos()], [0, true], '주문을 낸 적이 없으니 되오르면 그대로 들고 있는다');
  b.e().state.position = { ...b.pos(), qty: 0.06, cost: 6003 };
  await b.tick(94000); // 5,640원
  assert.deepEqual([b.sells, b.pos()], [1, null]);
});

// ---------- 돈과 한도 ----------
test('최소 6,000원 앞뒤: 5,999원이면 사지 않고 6,000원이면 사며, 5% 내려와도 팔 수 있다', async () => {
  for (const budgetMode of ['fixed', 'total']) {
    const low = bench({ mode: 'live', budgetMode, krw: budgetMode === 'total' ? 5999 : 1e6, params: { budgetKrw: 5999 } });
    if (budgetMode === 'total') { await low.m.start('s1'); await low.bar(2); } else await low.m.start('s1').then(() => low.bar(2), () => {});
    assert.equal(low.pos(), null, budgetMode);
    const b = await held({ mode: 'live', budgetMode, krw: budgetMode === 'total' ? 6000 : 1e6, params: { budgetKrw: 6000 } });
    await b.tick(94900);
    assert.deepEqual([b.pos(), trails(b)], [null, 1], budgetMode);
  }
});

test('한도: 총자산으로 자동은 1회 최대까지만 한 번에 사고 매매설정이 까닭을 알린다. 직접 정하기는 시작을 막는다', async () => {
  const b = bench({ mode: 'live', budgetMode: 'total', krw: 1e6, slots: [{ ...defaultSlot('s1'), safety: { maxOrderPaper: 0, maxOrderLive: 1e6 } }], getCaps: () => ({ maxOrderKrw: 80000, maxMarketKrw: 500000 }) });
  await b.m.start('s1');
  await b.bar(3);
  assert.deepEqual(b.logs.filter((l) => l.kind === 'buy').map((l) => l.krw), [80000]);
  const fixed = bench({ budgetMode: 'fixed', slots: [{ ...defaultSlot('s1'), safety: { maxOrderPaper: 80000, maxOrderLive: 0 } }] });
  await assert.rejects(fixed.m.start('s1'), /1회 최대/);
  assert.equal(fixed.count('buy'), 0);
});

test('두 종목: 같은 봉에서 함께 사도 서로의 몫을 쓰지 않고, 고점과 매도선을 따로 센다', async () => {
  const b = bench({ mode: 'live', budgetMode: 'total', krw: 1e6, slots: ['KRW-BTC', 'KRW-ETH'].map((m, i) => ({ ...defaultSlot(`s${i + 1}`, m), safety: { maxOrderPaper: 0, maxOrderLive: 1e7 } })) });
  await b.m.startAll();
  await b.bar();
  near(b.pos('s1').cost, 500000, 500); // 반씩(수수료 여유를 뺀 값)
  near(b.pos('s2').cost, 500000, 500);
  b.rise = false;
  await b.tick(110000, 'KRW-ETH');
  await b.tick(94000, 'KRW-BTC');
  assert.deepEqual([b.pos('s1'), !!b.pos('s2'), b.e('s2').state.cycle.high], [null, true, 110000]);
  // 한 종목이 잃은 뒤 다시 살 때도 남은 원화까지만 쓴다
  b.prices['KRW-BTC'] = 100000;
  b.rise = true;
  await b.bar();
  assert.ok(b.pos('s1').cost <= 470000 && b.broker.account.krw >= 0, `${b.pos('s1').cost}`);
  await b.tick(104500, 'KRW-ETH');
  assert.deepEqual([!!b.pos('s1'), b.pos('s2')], [true, null]);
});

test('원격 PIN: 고점 대비 매도를 넓히면 한도 늘리기로 보고, 좁히면 아니다', () => {
  const at = (trailPct) => ({ slots: [{ ...defaultSlot('s1'), params: { infinite: { ...P, trailPct } } }] });
  assert.deepEqual([raisesLimits(at(5), at(6)), raisesLimits(at(5), at(4)), raisesLimits(at(5), at(5))], [true, false, false]);
});

// ---------- 화면·요약 ----------
test('카드: 기다릴 때는 넘어야 할 값과 남은 거리, 보유 중에는 산 가격·고점·매도선과 그때의 손익', () => {
  const bars = makeBars(T0, { price: 62000000 }).map((b, i) => ({ ...b, h: i === 60 ? 65200000 : b.h }));
  const signal = { on: false, ma: 61000000, close: 62000000, maDays: 20, since: 0, day: T0 - DAY };
  const o = { signal, ready: true, now: T0, bars, params: { ...P, budgetKrw: 500000 } };
  const wait = cardView({ view: cycleView({ ...o, price: 64000000 }), running: true });
  assert.deepEqual([wait.isNew, wait.state], [true, '기다리는 중']);
  assert.deepEqual(wait.lines.map((l) => l.text), ['24시간 최고가 65,200,000원을 넘으면 사요', '지금 가격에서 +1.88%']);
  const position = { qty: 0.008, cost: 512256, avgPrice: 64000000, enteredAt: T0 - 60000 };
  const cycle = { ...freshCycle(), budget: 512256, unit: 512256, splits: 1, rule: 'breakout', boughtAt: T0 - 60000, high: 66000000 };
  const hold = cardView({ view: cycleView({ ...o, price: 65000000, position, cycle }), held: true, running: true });
  const text = hold.lines.map((l) => l.text).join('\n');
  assert.match(text, /산 가격 64,000,000원 · 고점 66,000,000원/);
  assert.match(text, /62,700,000원 아래로 내려오면 팔아요/);
  assert.match(text, /거기서 팔리면 약 −10,907원\(−2\.1%\)/);
  assert.deepEqual([hold.state, hold.takeLine, hold.alarm], ['보유 중', null, false]);
  const due = cardView({ view: cycleView({ ...o, price: 62000000, position, cycle }), held: true, running: false });
  assert.deepEqual([due.alarm, due.next], [true, '정지 중 · 시작하면 바로 팔아요']);
  // 이탈 신호 중에도 보유분은 매도선으로만 판다고 보인다
  const on = cardView({ view: cycleView({ ...o, signal: { ...signal, on: true, ma: 70000000 }, price: 65000000, position, cycle }), held: true, running: true });
  assert.ok(!/모두 파는 중/.test(on.aria) && !on.alarm);
});

test('요약: 새 규칙은 고점과 매도선을, 옛 규칙은 단계를 담는다', async () => {
  const b = await held();
  await b.tick(110000);
  const rep = buildReport({ mode: 'paper', now: b.now, slots: b.settings.slots, states: { s1: b.e().state }, prices: b.prices }).markets[0];
  assert.deepEqual([rep.cycle.rule, rep.cycle.high, rep.cycle.trailLine], ['breakout', 110000, 104500]);
  assert.deepEqual(rep.params, { budgetKrw: 100000, trailPct: 5 });
});

// ---------- 이어받기 ----------
const V05 = { budgetKrw: 500000, splits: 40, takePct: 1.5, dropPct: 2, maDays: 20 };
const oldSlot = (id, market, maxOrderLive, o = {}) => ({ id, market, strategyId: 'infinite', params: { infinite: { ...V05 } }, safety: { maxOrderPaper: 0, maxOrderLive }, reinvest: true, budgetMode: 'total', ...o });
/** 실제 서버의 엔진(v0.5가 남긴 저장값을 그대로 읽는다). 시세·주문은 가짜 */
async function server({ slots, live = { version: 2, slots: {}, account: {}, wasRunning: [] }, krw, caps = {}, price = 200000 }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub03-breakout-'));
  const file = path.join(dir, 'engine.json');
  const settings2 = { ...defaultSettings2(), slots, selectedSlotId: slots[0].id, nextSlotNo: 9, slotsMode: 'live' };
  const make = () => createEngineHost({
    file, tickMs: 0, log: () => {},
    fetchImpl: async () => { throw new Error('시험'); }, ordersFetch: async () => { throw new Error('시험'); },
    WebSocketImpl: class { constructor() { throw new Error('시험'); } }, serverInfo: { keyConfigured: true, dryRun: false, allowedMarkets: '*', maxOrderKrw: 100000, maxMarketKrw: 500000, ...caps }
  });
  let host = make();
  const r = await host.handle('POST', '/api/engine/import', { mode: 'live', settings2, bot2: { paper: null, live } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  host.shutdown();
  // v0.5가 쓴 파일에는 고점 대비 매도 값이 없다
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const [k, v] of Object.entries(disk.items)) if (v.includes('"trailPct"')) disk.items[k] = v.replace(/"trailPct":5,?/g, '').replace(/,}/g, '}');
  const text = JSON.stringify(disk);
  assert.ok(!text.includes('trailPct') && text.includes('dropPct'));
  fs.writeFileSync(file, text);
  host = make();
  await host.boot?.();
  return { host, dir, state: async () => (await host.handle('GET', '/api/engine/state')).body, price, krw };
}

test('이어받기(실제 서버): KRW-SOL·정지·총자산 202,298원·1회 최대 30,000원 → 설정과 한도는 그대로, 30,000원만 쓰고 까닭이 보인다', async () => {
  const s = await server({ slots: [oldSlot('s3', 'KRW-SOL', 30000)], krw: 202298 });
  try {
    const st = await s.state();
    const [slot] = st.settings2.slots;
    assert.deepEqual([slot.id, slot.market, slot.budgetMode, slot.safety.maxOrderLive, st.slots.s3.running], ['s3', 'KRW-SOL', 'total', 30000, false]);
    assert.deepEqual(slot.params.infinite, { ...V05, trailPct: 5 });
    assert.equal(startLimitError(slot, { mode: 'live', maxOrderKrw: 100000, maxMarketKrw: 500000 }), '', '시작을 막지 않는다');
    // 같은 설정과 잔고로 엔진을 돌린다
    const b = bench({ mode: 'live', krw: 202298, budgetMode: null, slots: [structuredClone(slot)], params: { ...slot.params.infinite }, reinvest: true, getCaps: () => ({ maxOrderKrw: 100000, maxMarketKrw: 500000 }) });
    await b.m.start('s3');
    const { plan } = b.e('s3').params;
    assert.deepEqual([plan.capped, plan.order, plan.needOrder], ['order', 30000, 202196]);
    const text = totalText({ plan });
    assert.match(`${text.main} ${text.notes.join(' ')}`, /202,298원.*한 번에 약 30,000원.*⚠ 1회 최대 주문금액에 걸려 한 번에 30,000원까지만 사요.*이 종목의 1회 최대와 서버의 \.env MAX_ORDER_KRW를 모두 202,196원 이상으로 올리세요/);
    b.prices['KRW-SOL'] = 100000;
    await b.bar(4);
    assert.deepEqual(b.logs.filter((l) => l.kind === 'buy').map((l) => l.krw), [30000]);
    b.rise = false;
    await b.tick(94900, 'KRW-SOL');
    assert.equal(b.pos('s3'), null);
  } finally {
    s.host.shutdown();
    fs.rmSync(s.dir, { recursive: true, force: true });
  }
});

test('이어받기(실제 서버): 보유 중인 물타기 사이클과 그보다 옛 사이클은 산 때의 규칙과 값 그대로다', async () => {
  const position = { market: 'KRW-SOL', qty: 0.15, avgPrice: 200000, cost: 30015, buys: 2, enteredAt: 5, dryRun: false };
  const cycle = { no: 4, budget: 202298, unit: 5057.45, splits: 40, rule: 'double', lastBar: 7, doneNotified: false };
  const old = { market: 'KRW-ETH', qty: 0.01, avgPrice: 3000000, cost: 30015, buys: 3, enteredAt: 5, dryRun: false };
  const { rule, ...legacy } = cycle;
  const s = await server({ slots: [oldSlot('s3', 'KRW-SOL', 100000), oldSlot('s4', 'KRW-ETH', 70000)], live: { version: 2, slots: { s3: { position, cycle, realizedPnl: 0 }, s4: { position: old, cycle: { ...legacy, no: 2 }, realizedPnl: 0 } }, account: {}, wasRunning: [] } });
  try {
    const st = await s.state();
    for (const [id, want] of [['s3', cycle], ['s4', { ...legacy, no: 2 }]]) {
      const got = st.slots[id].state.cycle;
      for (const k of Object.keys(want)) assert.equal(got[k], want[k], `${id} ${k}`);
      assert.equal(got.rule, want.rule);
    }
    const e = s.host.manager.get('s3');
    assert.equal(e.trail, null, '고점 대비 매도를 하지 않는다');
    const run = (o) => evaluate('infinite', { days: makeDays(T0, { price: 200000 }), bars: makeBars(T0, { price: 195000 }), now: T0, position, cycle, params: e.config.params, price: 199000, ...o });
    const add = run();
    assert.deepEqual([add.action, add.indicators.rule], ['buy', 'double'], '간격 2% 아래로 마감하면 산 돈의 2배');
    near(add.amount, 60000, 3);
    assert.deepEqual([run({ price: 203000 }).kind, run({ price: 180000, bars: [] }).action], ['take', 'hold'], '익절 1.5%, 10% 내려도 고점 대비 매도는 없다');
    assert.equal(run({ days: makeDays(T0, { price: 200000, up: false }) }).kind, 'exit');
    assert.equal(run({ cycle: { ...cycle, fullAt: T0 - 3600000 } }).kind, 'cut');
  } finally {
    s.host.shutdown();
    fs.rmSync(s.dir, { recursive: true, force: true });
  }
});

test('이어받기: 물타기 보유분이 다 팔리면 다음 사이클부터 신고가 돌파로 바뀐다', async () => {
  const b = bench({ old: true });
  await b.m.start('s1');
  await openDouble(b.e(), b.broker, { now: b.now });
  await b.buy();
  assert.deepEqual([b.pos().buys, b.e().state.cycle.rule, b.ind().trailLine], [2, 'double', null]);
  await b.tick(105100);
  assert.deepEqual([b.pos(), b.logs.find((l) => l.kind === 'sell').take], [null, true]);
  b.prices['KRW-BTC'] = 100000;
  await b.bar();
  assert.equal(b.pos(), null, '24시간 최고가를 넘지 않았다');
  b.rise = true;
  await b.bar();
  assert.deepEqual([b.e().state.cycle.rule, b.e().state.cycle.no], ['breakout', 2]);
  near(b.pos().cost, 100000 + 0, 2);
});

test('이어받기: 두 번 읽어도 같고, 바꾼 고점 대비 매도와 한도를 되돌리지 않는다. 새 설치는 BTC·ETH와 50만 원', () => {
  const once = normalizeSettings2({ ...defaultSettings2(), slots: [oldSlot('s3', 'KRW-SOL', 30000)], selectedSlotId: 's3' });
  once.slots[0].params.infinite.trailPct = 8;
  assert.deepEqual(normalizeSettings2(structuredClone(once)), once);
  assert.equal(normalizeSlot(oldSlot('s1', 'KRW-BTC', 225000)).safety.maxOrderLive, 225000);
  const d = defaultSettings2();
  assert.deepEqual(d.slots.map((s) => [s.market, s.params.infinite.budgetKrw, s.params.infinite.trailPct, s.safety.maxOrderLive]), [['KRW-BTC', 500000, 5, 500000], ['KRW-ETH', 500000, 5, 500000]]);
});

test('하루 봉은 오늘 만들어지는 봉을 빼고 센다', () => {
  const days = withToday(makeDays(T0));
  assert.equal(judge({ days: days.slice(0, -1) }).action, 'buy');
});

// ---------- Review ----------
test('Review: 1초 안에 잇따라 온 마지막 시세가 매도선 아래면, 다음 시세가 없어도 1초 뒤에 판다', async () => {
  const b = await held();
  await b.tick(100000);
  await b.tick(94000, 'KRW-BTC', 300); // 직전 판단에서 0.3초: onPrice는 건너뛴다
  assert.ok(b.pos());
  await b.beat(1000);
  assert.deepEqual([b.pos(), trails(b)], [null, 1]);
});

test('Review: 봉을 받지 못하거나 응답이 없어도 건너뛴 시세는 다음 주기에 본다', async () => {
  for (const hang of [false, true]) {
    const b = await held();
    const e = b.e();
    await b.tick(100000);
    e.nextEvalAt = b.now;
    e.getCandles = hang ? () => new Promise(() => {}) : async () => { throw new Error('봉 실패'); };
    await b.tick(94000, 'KRW-BTC', 300);
    await b.beat(1000);
    await b.beat(1000);
    assert.equal(b.pos(), null, String(hang));
  }
});

test('Review: 1초 안에 지나간 고점도 센다. 같은 시세가 이어지면 주기마다 다시 판단하지 않는다', async () => {
  const b = await held();
  await b.tick(100000);
  await b.tick(110000, 'KRW-BTC', 300);
  await b.beat(1000);
  assert.equal(b.e().state.cycle.high, 110000);
  let n = 0;
  b.m.addEventListener('evaluate', () => { n += 1; });
  for (let i = 0; i < 10; i += 1) await b.beat(1000);
  assert.equal(n, 0);
  await b.tick(104500);
  assert.equal(b.pos(), null);
});

test('Review: 서버 실행이면 화면이 늘 서버가 준 최신 잔고를 쓴다(산 뒤 계좌≠봇이 남지 않게). 옛 보유분만 시작할 때는 고점 대비 매도라고 적지 않는다', () => {
  const src = fs.readFileSync(new URL('../main.js', import.meta.url), 'utf8');
  assert.match(src, /if \(fetchLive \|\| app\.remote \|\| !app\.liveBalance\) \{\s*try \{\s*app\.liveBalance = await manager\.broker\.getBalance\(\)/);
  assert.match(src, /const exitLine = \(slots\) => \(slots\.every\(\(s\) => slotView\(s\)\.rule !== CYCLE_RULE\)/);
  assert.equal((src.match(/exitLine\(/g) || []).length, 3, '종목 시작·전체 시작·재개');
});

test('Review: 손실 한도 기준은 1회 최대 30,000원이면 30,015원(한도 6,003원)이고, 옛 규칙 때 정한 기준은 풀 때까지 그대로다', async () => {
  const run = async (guard) => {
    const slot = defaultSlot('s3', 'KRW-SOL');
    slot.safety.maxOrderLive = 30000;
    const b = bench({ mode: 'live', krw: 202298, budgetMode: 'total', slots: [slot], getCaps: () => ({ maxOrderKrw: 100000, maxMarketKrw: 500000 }), saved: { version: 2, slots: {}, account: { guard: { realized: 0, base: 0, tripped: null, joined: ['s3'], basis: {}, ...guard } }, wasRunning: [] } });
    await b.m.start('s3');
    await b.beat();
    const { budget, limit } = b.m.lossView();
    return [budget, Math.round(limit), !!b.m.guard.tripped];
  };
  const old = { s3: { market: 'KRW-SOL', krw: 75037.5 } };
  assert.deepEqual(await run({}), [30015, 6003, false]);
  assert.deepEqual(await run({ realized: -6100, basis: old }), [75037.5, 15008, false]);
  assert.deepEqual(await run({ realized: -15100, basis: old }), [75037.5, 15008, true]);
  assert.deepEqual(await run({ realized: -6100 }), [30015, 6003, true], '기준 기록이 없으면 옛 손실이 새 기준에 걸린다');
});
