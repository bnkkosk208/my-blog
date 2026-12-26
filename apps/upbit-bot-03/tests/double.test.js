// 2배 물타기(v0.5.0, spec 12장): 단계 금액, 추가 매수 조건, 시간 손절, 옛 규칙 보유분, 옛 설정 이어받기, 한도
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluate, ladder, cycleProgress, freshCycle, nextSpend, STRATEGIES, CUT_MS } from '../lib/strategies.js';
import { BrokerError } from '../lib/brokers.js';
import { defaultSettings2, defaultSlot, normalizeSettings2, normalizeSlot, startLimitError } from '../lib/slots.js';
import { raisesLimits, createEngineHost } from '../server/engine-host.js';
import { startSellWarning } from '../ui/points.js';
import { bench, openDouble, makeDays, makeBars, BAR, DAY, T0 } from './helpers.js';

const MIN = 60000;
const D = { ...STRATEGIES.infinite.defaults, budgetKrw: 500000 };
const near = (a, b, d = 1) => assert.ok(Math.abs(a - b) <= d, `${a} ≈ ${b}`);
const refuse = async () => { throw new BrokerError('거부', 'rejected'); };
/** 쓸 돈 100,000원을 4단계로 다 산 직후. 평균 매입가 100,000원, 익절 5% */
async function fullBench(o) {
  const b = bench({ ...o, old: true });
  await b.m.start('s1');
  await b.buy(4);
  assert.equal(b.count('buy'), 4);
  b.fullAt = b.now;
  assert.equal(b.e().state.cycle.fullAt, b.fullAt);
  /** 다 산 지 ms 뒤로 가서 한 번 판단 */
  b.after = (ms, price = 99000) => b.tick(price, 'KRW-BTC', b.fullAt + ms - b.now);
  return b;
}
const cuts = (b) => b.logs.filter((l) => l.kind === 'sell' && l.cut).length;

// ---------- 단계 금액 ----------
test('단계 금액: 2.5 → 5 → 15 → 45 → 32.5%, 합은 쓸 돈. 어떤 금액도 5,000원 이상이고 쓸 돈을 넘거나 남기지 않는다', () => {
  assert.deepEqual(ladder({ budgetKrw: 1e6, splits: 40 }, 0).orders, [25000, 50000, 150000, 450000, 325000]);
  assert.deepEqual(ladder({ budgetKrw: 1e6, splits: 10 }, 0).orders, [100000, 200000, 600000, 100000]);
  assert.deepEqual(ladder({ budgetKrw: 200100, splits: 40 }).orders, [5000, 10000, 30000, 90000, 65000]);
  for (const splits of [40, 10]) {
    for (let budget = Math.ceil(5002.5 * splits); budget < 3e6; budget = Math.ceil(budget * 1.013) + 7) {
      for (const fee of [0.0005, 0.0025]) {
        if (budget / splits < 5000 * (1 + fee)) continue;
        const l = ladder({ budgetKrw: budget, splits }, fee);
        assert.ok(l.orders.every((x) => x >= 5000), `${budget}/${splits}`);
        assert.ok(l.reached.at(-1) <= budget + 1e-6 && budget - l.reached.at(-1) < 2, `${budget}: ${l.reached.at(-1)}`);
        assert.equal(l.count, l.orders.length);
      }
    }
  }
});

test('사고 나서 5,002.5원보다 적게 남을 돈은 그 매수에 합친다', () => {
  assert.equal(nextSpend({ budget: 40000, unit: 1, spent: 10000 }), 20000);
  assert.equal(nextSpend({ budget: 35002.5, unit: 1, spent: 10000 }), 20000);
  assert.equal(nextSpend({ budget: 35002, unit: 1, spent: 10000 }), 25002);
  assert.equal(nextSpend({ budget: 14000, unit: 1, spent: 10000 }), 0, '남은 돈으로 최소 주문을 못 내면 다 쓴 것');
});

// ---------- 추가 매수 ----------
test('추가 매수: 막 마감한 15분봉이 평균 매입가 −2%보다 낮을 때만. 이탈 주의 중에도 사고, 이탈 신호 중에는 사지 않는다', () => {
  const position = { qty: 0.125, cost: 12500, avgPrice: 100000 };
  const cycle = { ...freshCycle(), budget: 500000, unit: 12500, splits: 40, rule: 'double' };
  const run = (c, o = {}) => evaluate('infinite', { days: makeDays(T0), bars: makeBars(T0, { price: c }), now: T0, position, cycle, params: D, price: 97000, ...o });
  assert.equal(run(98000).action, 'hold', '딱 −2%면 아직 아니다');
  const r = run(97999);
  assert.deepEqual([r.action, r.reason, r.amount, r.indicators.signal], ['buy', '2/5단계 매수', 24987, 'caution']);
  assert.equal(run(97999, { price: 100500 }).action, 'buy', '지금 값이 올라와 있어도 마감한 봉으로 본다');
  assert.equal(run(99000, { price: 90000 }).action, 'hold', '지금 값만 떨어진 것으로는 사지 않는다');
  assert.equal(run(98500, { params: { ...D, dropPct: 1 } }).action, 'buy');
  assert.equal(run(90000, { cycle: { ...cycle, lastBar: T0 - BAR } }).action, 'hold', '한 봉에 한 번');
  assert.equal(run(90000, { days: makeDays(T0, { up: false }) }).kind, 'exit');
  assert.equal(run(90000, { days: makeDays(T0 - DAY) }).action, 'hold', '새 하루 봉을 확인할 때까지');
  const first = (o) => evaluate('infinite', { days: makeDays(T0), bars: makeBars(T0, { rise: true }), now: T0, params: D, price: 100000, ...o });
  assert.equal(first().action, 'buy');
  assert.equal(first({ price: 90000 }).action, 'hold', '첫 매수는 이탈 주의면 하지 않는다');
});

test('한 봉에 한 번: 같은 봉에서 값이 더 떨어져도 다시 켜도 한 단계만 산다', async () => {
  const b = bench({ old: true });
  await b.m.start('s1');
  await b.buy();
  b.dip = true;
  await b.bar();
  for (let i = 0; i < 4; i += 1) await b.tick(90000 - i * 1000);
  b.make();
  await b.m.start('s1');
  await b.tick(80000);
  assert.equal(b.count('buy'), 2);
});

test('실제로 떨어지는 값: 살 때마다 평균 매입가가 내려오고, 1.5% 반등하면 모두 판다', async () => {
  const b = bench({ old: true, params: { budgetKrw: 500000, splits: 40, takePct: 1.5 } });
  await b.m.start('s1');
  await b.buy();
  const avgs = [b.pos().avgPrice];
  for (const p of [97900, 96000]) { b.prices['KRW-BTC'] = p; await b.bar(); avgs.push(b.pos().avgPrice); }
  near(avgs[1], 98590, 10); // (100,000 × 1 + 97,900 × 2) ÷ 3을 산 수량으로 잰 값
  assert.deepEqual([b.count('buy'), avgs[2] < avgs[1] && avgs[2] > 96000], [3, true]);
  await b.tick(avgs[2] * 1.0149);
  assert.ok(b.pos());
  await b.tick(avgs[2] * 1.015);
  const sell = b.logs.find((l) => l.kind === 'sell');
  assert.deepEqual([b.pos(), sell.take, sell.pnl > 0], [null, true, true]);
});

// ---------- 시간 손절 ----------
test('시간 손절: 59분 59초에는 안 팔고 60분에 모두 판다. 다음 15분봉부터 새 사이클', async () => {
  const b = await fullBench();
  await b.after(CUT_MS - 1000);
  assert.deepEqual([b.count('sell'), !!b.pos()], [0, true]);
  await b.after(CUT_MS);
  const sell = b.logs.find((l) => l.kind === 'sell');
  assert.deepEqual([b.pos(), cuts(b), sell.cut, sell.take, sell.exit, sell.pnl < 0], [null, 1, true, false, false, true]);
  assert.match(sell.msg, /\(시간 손절\)$/);
  assert.deepEqual([b.notices('cut').length, b.notices('cut')[0].cycle, b.e().running, b.e().state.cycle.no], [1, 1, true, 2]);
  assert.ok(!b.e().state.cycle.fullAt);
  b.prices['KRW-BTC'] = 100000;
  b.rise = true;
  await b.bar();
  assert.deepEqual([b.pos().buys, b.pos().cost > 99990, b.e().state.cycle.rule], [1, true, 'pullback'], '새 사이클은 눌림목으로 한 번에 산다');
});

test('시간 손절: 돈을 다 쓰지 않았으면 몇 시간이 지나도 팔지 않는다', async () => {
  const b = bench({ old: true });
  await b.m.start('s1');
  await b.buy(3);
  await b.bar(12);
  assert.deepEqual([b.count('sell'), b.count('buy'), !!b.pos()], [0, 3, true]);
});

test('시간 손절: 다시 켜도 처음 다 쓴 때부터 센다. 꺼진 사이 60분이 지났으면 켜고 처음 판단할 때 판다', async () => {
  const b = await fullBench();
  b.now += 30 * MIN;
  b.make();
  await b.m.start('s1');
  await b.after(CUT_MS - 1000);
  assert.equal(b.count('sell'), 0);
  await b.after(CUT_MS);
  assert.equal(cuts(b), 1);
  const c = await fullBench();
  c.now += 3 * 60 * MIN;
  c.prices['KRW-BTC'] = 99000;
  c.make();
  await c.m.start('s1');
  await c.tick(99000);
  assert.deepEqual([cuts(c), c.count('sell'), c.pos()], [1, 1, null]);
});

test('시간 손절 실패: 간격을 두고 다시 팔고 알림은 한 번. 다시 켜도 또 알리지 않는다', async () => {
  const b = await fullBench();
  const real = b.broker.marketSell;
  let calls = 0;
  b.broker.marketSell = async () => { calls += 1; return refuse(); };
  await b.after(CUT_MS);
  assert.deepEqual([calls, !!b.pos(), b.e().running, b.ind().cutDue], [1, true, true, true]);
  for (let i = 0; i < 120; i += 1) await b.tick(99000, 'KRW-BTC', 1000);
  assert.ok(calls >= 4 && calls <= 7, `2분 동안 ${calls}번`);
  b.make();
  await b.m.start('s1');
  await b.tick(99000);
  assert.deepEqual([b.notices('cut-fail').length, b.notices('cut').length, b.ind().cutFail], [1, 0, true]);
  b.broker.marketSell = real;
  await b.beat(61000);
  await b.tick(99000);
  assert.deepEqual([b.pos(), b.notices('cut').length, b.e().state.cycle.cutFail], [null, 1, undefined]);
});

test('시간 손절: 정지 중에는 팔지 않고, 시작 확인 창이 알리며, 시작하면 판다', async () => {
  const b = await fullBench();
  const warn = () => startSellWarning({ position: b.pos(), cycle: b.e().state.cycle, result: null, now: b.now });
  b.m.stop('s1');
  assert.equal(warn(), '');
  await b.after(CUT_MS + 5 * MIN);
  await b.bar(2);
  assert.deepEqual([b.count('sell'), !!b.pos()], [0, true]);
  assert.match(warn(), /시작하면 바로 손절해요/);
  await b.m.start('s1');
  await b.tick(99000);
  assert.equal(cuts(b), 1);
});

test('시간 손절: 시세가 안 오거나 봉을 못 받아도, 손실 한도·하루 한도·기록 확인으로 새 매수가 멈춰 있어도 판다', async () => {
  const b = await fullBench();
  b.fail = new Error('끊김');
  b.prices['KRW-BTC'] = 99000;
  await b.beat(CUT_MS - 1000);
  assert.equal(b.count('sell'), 0);
  await b.beat(1000); // 시세 알림 없이 1초마다 도는 확인만으로
  assert.equal(cuts(b), 1);
  const c = await fullBench();
  c.m.guard.tripped = { at: 1, reason: 'x' };
  c.e().state.exitOnly = true;
  c.e().state.buyBlock = '확인 필요';
  await c.after(CUT_MS);
  assert.deepEqual([cuts(c), c.notices('cut')[0].halted], [1, true]);
});

test('겹칠 때: 익절 → 이탈 매도 → 시간 손절. 매도는 한 번뿐이다', async () => {
  const a = await fullBench();
  await a.after(CUT_MS, 105100);
  assert.deepEqual([a.count('sell'), a.notices('take-profit').length, a.notices('cut').length], [1, 1, 0]);
  const b = await fullBench({ now: Date.UTC(2026, 11, 1, 21, 50) }); // 오전 6:50 시작 → 7:45쯤 다 삼
  b.prices['KRW-BTC'] = 99000;
  b.m.stop('s1');
  b.up = false;
  b.now = Date.UTC(2026, 11, 2, 0, 0, 6);
  await b.m.start('s1');
  await b.tick(99000);
  assert.ok(b.now - b.fullAt > CUT_MS);
  assert.deepEqual([b.count('sell'), b.notices('exit').length, b.notices('cut').length], [1, 1, 0]);
  const c = await fullBench();
  c.e().state.position = { ...c.pos(), qty: 0.04 };
  await c.after(CUT_MS, 99000);
  assert.deepEqual([c.count('sell'), c.ind().tooSmall], [0, true], '5,000원보다 작으면 주문을 내지 않는다');
});

test('부분 체결: 덜 사졌으면 다 쓸 때까지 더 사고, 일부만 팔린 손절은 더 사지 않고 이어서 판다', async () => {
  const b = bench({ old: true });
  const buy = b.broker.marketBuy.bind(b.broker);
  await b.m.start('s1');
  await b.buy(2);
  b.broker.marketBuy = (m, k) => buy(m, k * 0.4); // 3단계 60,000원 가운데 24,000원만
  await b.buy();
  b.broker.marketBuy = buy;
  near(b.pos().cost, 54000, 5);
  assert.ok(!b.e().state.cycle.fullAt, '46,000원이 남아 아직 다 쓰지 않았다');
  await b.buy();
  near(b.logs.filter((l) => l.kind === 'buy').at(-1).krw, 45977, 30); // 산 돈의 2배보다 남은 돈이 적어 전부
  assert.deepEqual([b.count('buy'), b.e().state.cycle.fullAt], [4, b.now]);
  b.fullAt = b.now;
  const sell = b.broker.marketSell.bind(b.broker);
  b.broker.marketSell = (m, q) => sell(m, q / 2);
  await b.tick(99000, 'KRW-BTC', CUT_MS);
  assert.ok(b.pos().cost < 51000);
  b.broker.marketSell = refuse;
  await b.buy(2);
  assert.equal(b.count('buy'), 4, '산 돈이 줄어 보여도 다시 사지 않는다');
  b.broker.marketSell = sell;
  await b.beat(61000);
  await b.tick(99000);
  assert.deepEqual([b.pos(), b.notices('cut').length, b.e().state.cycle.no], [null, 1, 2]);
});

test('결과를 모르는 주문: 추가 매수와 시간 손절 모두 확인될 때까지 다시 내지 않는다. 60분은 주문을 보낸 때부터 센다', async () => {
  const b = bench({ old: true, mode: 'live', slots: [{ ...defaultSlot('s1'), safety: { maxOrderPaper: 0, maxOrderLive: 1e6 } }] });
  const buy = b.broker.marketBuy.bind(b.broker);
  const sell = b.broker.marketSell.bind(b.broker);
  let sent = 0;
  const lose = (real) => async (...a) => { sent += 1; await real(...a); throw new BrokerError('응답 없음', 'unconfirmed'); };
  await b.m.start('s1');
  await b.buy(3);
  b.broker.marketBuy = lose(buy);
  await b.buy();
  const at = b.now;
  assert.deepEqual([sent, !!b.e().state.pendingOrder, b.e().state.cycle.fullAt], [1, true, undefined]);
  b.dip = true;
  for (let i = 0; i < 10; i += 1) await b.tick(100000, 'KRW-BTC', 2000);
  assert.equal(sent, 1, '모르는 동안 또 사지 않는다');
  await b.beat(15000);
  b.dip = false;
  b.broker.marketBuy = buy;
  assert.deepEqual([b.e().state.pendingOrder, b.pos().buys, b.e().state.cycle.fullAt], [null, 4, at]);
  sent = 0;
  b.broker.marketSell = lose(sell);
  await b.tick(99000, 'KRW-BTC', at + CUT_MS - b.now);
  assert.deepEqual([sent, !!b.pos()], [1, true]);
  for (let i = 0; i < 10; i += 1) await b.tick(99000, 'KRW-BTC', 2000);
  assert.equal(sent, 1);
  await b.beat(15000);
  assert.deepEqual([sent, b.pos(), b.notices('cut').length, b.notices('cut-fail').length, b.paper.coins.BTC?.qty || 0], [1, null, 1, 0, 0]);
});

// ---------- 옛 규칙·한도·여러 종목 ----------
test('옛 규칙 보유분: 더 사지 않고 시간 손절도 하지 않으며, 익절이나 이탈 매도로 끝난 뒤 새 규칙으로 시작한다', async () => {
  for (const how of ['take', 'exit']) {
    const cycle = { no: 5, budget: 100000, unit: 10000, splits: 10, lastBar: 0, doneNotified: true };
    const position = { market: 'KRW-BTC', qty: 0.9995, avgPrice: 100000, cost: 100000, buys: 10, enteredAt: 1, dryRun: false };
    const b = bench({ old: true, saved: { version: 2, slots: { s1: { position, cycle, realizedPnl: 0 } }, account: {}, wasRunning: ['s1'] } });
    b.broker.account.coins.BTC = { qty: 0.9995, avgPrice: 100000 };
    await b.m.start('s1');
    await b.buy(8);
    assert.deepEqual([b.count('buy'), b.count('sell'), b.ind().legacy, b.ind().cutAt, b.ind().wait], [0, 0, true, null, 'legacy']);
    if (how === 'take') await b.tick(105100);
    else { b.prices['KRW-BTC'] = 95000; await b.nextDay(false); }
    assert.deepEqual([b.pos(), b.count('sell')], [null, 1], how);
    b.prices['KRW-BTC'] = 100000;
    b.rise = true;
    if (how === 'exit') await b.nextDay(true); else await b.bar();
    assert.deepEqual([b.pos().buys, b.e().state.cycle.rule, b.e().state.cycle.no], [1, 'pullback', 6]);
  }
});

test('한도: 다음 매수가 1회 최대보다 크면 잘라 사지 않고 한 번 알린다. 한도를 올리면 그대로 산다', async () => {
  let cap = 0;
  const b = bench({ old: true, mode: 'live', slots: [{ ...defaultSlot('s1'), safety: { maxOrderPaper: 0, maxOrderLive: 1e6 } }], getCaps: () => ({ maxOrderKrw: cap }) });
  await b.m.start('s1');
  await b.buy(2);
  cap = 50000; // 다음 매수는 59,970원
  await b.buy(3);
  assert.deepEqual([b.count('buy'), b.ind().wait, b.logs.filter((l) => /1회 최대 주문금액 50,000원보다 커서/.test(l.msg)).length, b.e().running], [2, 'cap', 1, true]);
  // 멈췄다가도 시작할 수 있다: 익절은 해야 한다
  b.m.stop('s1');
  await b.m.start('s1');
  cap = 60000;
  await b.buy();
  assert.deepEqual([b.count('buy'), b.logs.filter((l) => l.kind === 'buy').at(-1).krw], [3, 59970]);
});

test('한도: 직접 정하기는 한 번에 살 돈이 한도보다 크면 시작을 막고, 보유 중이면 막지 않는다', async () => {
  const s = { ...defaultSlot('s1'), budgetMode: 'fixed' };
  const lim = { mode: 'live', maxOrderKrw: 500000, maxMarketKrw: 500000 };
  assert.equal(startLimitError(s, lim), '', '새 종목 기본값');
  assert.match(startLimitError(s, { ...lim, maxOrderKrw: 225000 }), /499,750원/);
  assert.equal(startLimitError(s, { ...lim, maxOrderKrw: 225000, held: true }), '');
  const b = bench({ slots: [{ ...defaultSlot('s1'), safety: { maxOrderPaper: 50000, maxOrderLive: 1e6 } }] });
  await assert.rejects(b.m.start('s1'), /1회 최대/);
});

test('두 종목: 단계와 시간 손절을 따로 센다', async () => {
  const b = bench({ old: true, slots: [defaultSlot('s1'), defaultSlot('s2', 'KRW-ETH')] });
  await b.m.start('s1');
  await b.buy(2);
  await b.m.start('s2');
  await b.buy(2);
  const at = b.e('s1').state.cycle.fullAt;
  assert.deepEqual([b.e('s1').progress.done, b.e('s2').progress.round, at], [true, 2, b.now]);
  await b.buy(2);
  const at2 = b.e('s2').state.cycle.fullAt;
  assert.ok(at2 > at);
  b.prices['KRW-ETH'] = 99000;
  await b.tick(99000, 'KRW-BTC', at + CUT_MS - b.now);
  assert.deepEqual([b.pos('s1'), !!b.pos('s2')], [null, true]);
  await b.tick(99000, 'KRW-ETH', at2 + CUT_MS - b.now - 1000);
  assert.ok(b.pos('s2'));
  await b.tick(99000, 'KRW-ETH', 1000);
  assert.equal(b.pos('s2'), null);
  assert.deepEqual(b.logs.filter((l) => l.kind === 'sell').map((l) => [l.slotId, l.cut]), [['s1', true], ['s2', true]]);
});

// ---------- 설정 이어받기 ----------
const OLD = { id: 's2', market: 'KRW-ETH', strategyId: 'infinite', params: { infinite: { budgetKrw: 500000, splits: 40, takePct: 1.5, maDays: 20 } }, safety: { maxOrderPaper: 0, maxOrderLive: 70000 }, reinvest: true, budgetMode: 'total' };

test('이어받기: 손절 5%와 고점 대비 매도 5%를 넣고 옛 값(1회분·익절·간격)과 한도는 그대로 둔다', () => {
  const p = (slot) => normalizeSlot(slot).params.infinite;
  assert.deepEqual(p(OLD), { budgetKrw: 500000, splits: 40, takePct: 1.5, dropPct: 2, maDays: 20, trailPct: 5, stopPct: 5 });
  const with5 = structuredClone(OLD);
  with5.params.infinite.takePct = 5;
  assert.equal(p(with5).takePct, 5, '보유분이 산 때의 익절로 끝나야 한다');
  const with3 = structuredClone(OLD);
  with3.params.infinite.takePct = 3;
  assert.equal(p(with3).takePct, 3);
  const once = normalizeSlot(with5);
  Object.assign(once.params.infinite, { trailPct: 7, stopPct: 8 }); // 사용자가 정한 값
  assert.deepEqual([p(structuredClone(once)).trailPct, p(structuredClone(once)).stopPct], [7, 8]);
  assert.equal(normalizeSlot(OLD).safety.maxOrderLive, 70000);
  const { safety, ...noCap } = OLD;
  assert.equal(normalizeSlot(noCap).safety.maxOrderLive, 70000, '값이 없던 옛 설정의 한도를 몰래 올리지 않는다');
  assert.deepEqual([defaultSlot('s9').safety.maxOrderLive, defaultSlot('s9').params.infinite.takePct], [500000, 1.5]);
});

test('이어받기(실제 서버 상태): 202,298원·1회 최대 70,000원이면 그만큼만 한 번에 사고, 225,000원이면 모두 쓴다. 물타기 보유분은 산 때 정한 돈을 쓴다', async () => {
  const make = (cap, old) => {
    const slot = normalizeSlot(OLD, 'live');
    slot.safety.maxOrderLive = cap;
    const cycle = { no: 2, budget: 0, unit: 0, splits: 0, lastBar: 1, doneNotified: false };
    return bench({ old, mode: 'live', krw: 202298, budgetMode: null, slots: [slot], params: { ...slot.params.infinite }, reinvest: true, getCaps: () => ({ maxOrderKrw: cap, maxMarketKrw: 500000 }), saved: { version: 2, slots: { s2: { position: null, cycle } }, account: {}, wasRunning: [] } });
  };
  const orders = (b) => b.logs.filter((l) => l.kind === 'buy').map((l) => l.krw);
  for (const [cap, krw] of [[70000, 70000], [225000, 202196]]) {
    const b = make(cap, false);
    await b.m.start('s2');
    await b.bar(3);
    const { cycle } = b.e('s2').state;
    assert.deepEqual([cycle.no, cycle.rule, orders(b)], [2, 'pullback', [krw]]);
  }
  // v0.5에서 첫 매수까지 한 보유분: 정해 둔 202,298원을 2배씩 끝까지 쓴다
  const b = make(225000, true);
  await b.m.start('s2');
  await openDouble(b.e('s2'), b.broker, { now: b.now, budget: 202298, splits: 40 });
  await b.buy(6);
  const st = b.e('s2').state;
  assert.deepEqual([st.cycle.no, st.cycle.rule, st.cycle.budget, orders(b)], [2, 'double', 202298, [5054, 10108, 30324, 90972, 65738]]);
  assert.ok(st.cycle.fullAt > 0);
});

test('원격 PIN: 간격 줄이기와 첫 매수 키우기는 한도 늘리기로 본다. 거꾸로는 아니다', () => {
  const at = (o) => ({ slots: [{ ...defaultSlot('s1'), params: { infinite: { ...D, ...o } } }] });
  assert.deepEqual([raisesLimits(at({}), at({ trailPct: 6 })), raisesLimits(at({}), at({ trailPct: 4 }))], [true, false]);
  assert.deepEqual([raisesLimits(at({}), at({ dropPct: 1 })), raisesLimits(at({}), at({ dropPct: 3 }))], [true, false]);
  assert.deepEqual([raisesLimits(at({}), at({ splits: 10 })), raisesLimits(at({ splits: 10 }), at({}))], [true, false]);
  assert.equal(raisesLimits(at({}), at({ takePct: 1 })), false);
  // 총자산으로 자동이라 정한 돈을 쓰지 않아도 첫 매수 비율은 본다
  assert.equal(raisesLimits(at({ budgetKrw: 0 }), at({ budgetKrw: 0, splits: 10 })), true);
});

test('예전 화면이 저장해도 서버에 있는 옛 보유분의 값(간격·익절·평균 날수)과 고점 대비 매도가 바뀌지 않는다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub03-double-'));
  const host = createEngineHost({
    file: path.join(dir, 'engine.json'), tickMs: 0, log: () => {},
    fetchImpl: async () => { throw new Error('시험'); }, ordersFetch: async () => { throw new Error('시험'); },
    WebSocketImpl: class { constructor() { throw new Error('시험'); } }, serverInfo: { allowedMarkets: ['KRW-ETH'] }
  });
  try {
    const settings2 = defaultSettings2();
    Object.assign(settings2.slots[0].params.infinite, { dropPct: 3, takePct: 2, trailPct: 7 });
    await host.handle('POST', '/api/engine/import', { mode: 'paper', settings2 });
    const old = structuredClone(settings2);
    const { dropPct, trailPct, ...rest } = old.slots[0].params.infinite;
    old.slots[0].params.infinite = { ...rest, takePct: 5, maDays: 25 };
    assert.equal((await host.handle('PUT', '/api/engine/settings', { settings2: old })).status, 200);
    const now = (await host.handle('GET', '/api/engine/state')).body.settings2.slots[0].params.infinite;
    assert.deepEqual([now.dropPct, now.takePct, now.maDays, now.trailPct], [3, 2, 20, 7]);
  } finally {
    host.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('이어받기: 설정 전체를 두 번 읽어도 같다', () => {
  const raw = { ...defaultSettings2(), slots: [structuredClone(OLD)], selectedSlotId: 's2' };
  const once = normalizeSettings2(raw);
  assert.deepEqual(normalizeSettings2(structuredClone(once)), once);
});

test('쓸 돈을 다 쓴 뒤 일부만 팔려도 다 쓴 상태가 풀리지 않는다', () => {
  const cycle = { ...freshCycle(), budget: 100000, unit: 10000, splits: 10, rule: 'double', fullAt: 5 };
  const p = cycleProgress({ position: { qty: 0.4, cost: 40000, avgPrice: 100000 }, cycle, params: D });
  assert.deepEqual([p.done, p.order, p.round, p.steps], [true, 0, 4, 4]);
});

test('Review 한 봉에 한 번: 직접 산 뒤에는 그 전에 마감된 15분봉으로 2배를 더 사지 않고, 다음에 마감된 봉부터 본다', async () => {
  const b = bench({ old: true });
  await b.m.start('s1');
  await openDouble(b.e(), b.broker, { now: b.now });
  b.now = (Math.floor(b.now / BAR) + 1) * BAR + 2000; // 새 봉이 막 마감됐고 봇은 아직 판단하지 않았다
  b.close = 95000;
  assert.equal((await b.e().manualBuy({ krw: 10000 })).ok, true);
  await b.beat(5000);
  assert.equal(b.count('buy'), 2, '사기 전에 마감된 봉');
  await b.bar();
  assert.equal(b.count('buy'), 3, '산 뒤에 마감된 봉');
});
