// 총자산으로 자동(v0.4.0 spec 11장, v0.6.0 14장): 살 때 총자산으로 쓸 돈을 정하고 한 번에 모두 산다. 1회 최대에 걸리면 그 금액까지만 쓴다
import test from 'node:test';
import assert from 'node:assert/strict';
import { totalPlan, cycleProgress, orderKrwOf, minBudgetKrw, TOTAL_UNKNOWN_MSG } from '../lib/strategies.js';
import { totalAssets, slotPlan, activeParams, budgetModeOf, defaultSlot, normalizeSettings2, slotsForMode, addSlot, validateSlot, startLimitError, copySlotSettings, defaultSettings2 } from '../lib/slots.js';
import { raisesLimits } from '../server/engine-host.js';
import { buildReport } from '../server/report.js';
import { cardView, totalText } from '../ui/points.js';
import { cycleView } from '../lib/strategies.js';
import { runBacktest } from '../lib/backtest.js';
import { PaperBroker } from '../lib/brokers.js';
import { bench, openDouble, BAR, DAY, T0 } from './helpers.js';

const near = (a, b, d = 1) => assert.ok(Math.abs(a - b) <= d, `${a} ≈ ${b}`);
/** cap: 이 종목의 1회 최대. 다른 시험은 한도에 걸리지 않게 크게 둔다 */
const tb = ({ cap = 1e7, ...o } = {}) => {
  const b = bench({ mode: 'live', budgetMode: 'total', account: { dailyMaxOrders: 500 }, ...o, params: { budgetKrw: 500000, splits: 40, ...(o.params || {}) } });
  for (const s of b.settings.slots) s.safety.maxOrderLive = cap;
  b.m.sync(b.settings.slots);
  return b;
};
const plan = (total, o = {}) => totalPlan({ total, ...o });

test('금액: 총자산을 한 번에 모두 쓴다. 수수료를 더해도 총자산을 넘지 않고, 5,999원은 안 되고 6,000원부터 된다', () => {
  for (const total of [6000, 50025, 200100, 202298, 1e6]) {
    const p = plan(total);
    assert.deepEqual([p.ok, p.budget, p.capped, p.order], [true, total, '', Math.floor(total / 1.0005 + 1e-9)], String(total));
    assert.ok(p.order * 1.0005 <= total && total - p.order * 1.0005 < 2);
    // 엔진이 살 금액과 같다
    assert.equal(cycleProgress({ params: { budgetKrw: p.budget } }).order, p.order);
  }
  assert.deepEqual([plan(5999).ok, plan(0).ok, plan(11999, { count: 2 }).ok, plan(12000, { count: 2 }).ok], [false, false, false, true]);
  assert.deepEqual([plan(6000, { stopPct: 20 }).ok, plan(minBudgetKrw({ stopPct: 20 }), { stopPct: 20 }).ok], [false, true], '손절이 넓으면 더 필요하다');
  for (const bad of [NaN, null, undefined, -1, Infinity, '200000']) assert.equal(plan(bad), null, String(bad));
});

test('한도: 종목당 한도와 1회 최대까지만 쓰고 알린다. 한도에 안 걸리면 전부 쓴다', () => {
  let p = plan(1e7, { maxMarketKrw: 500000, maxOrderKrw: 500000 });
  assert.deepEqual([p.budget, p.capped, p.order], [500000, 'market', 499750]);
  p = plan(1e7, { maxOrderKrw: 225000 });
  assert.deepEqual([p.order, p.capped, p.needOrder], [225000, 'order', orderKrwOf(1e7)]);
  for (const total of [6000, 60000, 123456, 202298, 333333, 1e6]) {
    for (const cap of [6000, 30000, 70000, 225000, 1e6]) {
      for (const feeRate of [0.0002, 0.0005, 0.0025]) {
        const q = plan(total, { maxOrderKrw: cap, feeRate });
        assert.equal(q.ok, true, `${total}/${cap}`);
        assert.ok(q.order <= cap && q.order >= 5000 && q.budget <= total, `${total}/${cap}`);
        assert.equal(orderKrwOf(q.budget, feeRate), q.order, '줄인 쓸 돈으로 다시 세도 같은 주문');
        if (cap >= q.needOrder) assert.deepEqual([q.capped, q.budget], ['', total]);
        else assert.deepEqual([q.capped, q.order, q.budget < total], ['order', cap, true]);
      }
    }
  }
  p = plan(1e7, { maxOrderKrw: 5900 });
  assert.deepEqual([p.ok, p.capped], [false, 'order']);
  const slot = defaultSlot('s1');
  assert.equal(startLimitError(slot, { mode: 'live', maxOrderKrw: 70000, maxMarketKrw: 100000 }), '');
  assert.match(startLimitError(slot, { mode: 'live', maxOrderKrw: 5900 }), /6,000원 이상/);
});

test('실제 서버 상태(원화 202,298원): 1회 최대 30,000원이면 30,000원만 쓰고 까닭과 올릴 값을 알린다. 225,000원이면 모두 쓴다', () => {
  let p = plan(202298, { maxOrderKrw: 30000, maxMarketKrw: 500000 });
  assert.deepEqual([p.ok, p.capped, p.order], [true, 'order', 30000]);
  assert.match(totalText({ plan: p }).notes.join(' '), /1회 최대 주문금액에 걸려 한 번에 30,000원까지만 사요.*이 종목의 1회 최대와 서버의 \.env MAX_ORDER_KRW를 모두 202,196원 이상으로/);
  p = plan(202298, { maxOrderKrw: 225000, maxMarketKrw: 500000 });
  assert.deepEqual([p.budget, p.capped], [202298, '']);
  assert.equal(totalText({ plan: p }).notes.some((t) => t.startsWith('⚠')), false);
});

test('총자산: 묶인 원화와 봇이 산 코인만 센다. 남의 코인·시험 모드 보유는 빼고, 직접 판 만큼도 뺀다. 모르면 null', () => {
  const st = (o) => ({ s1: { position: { market: 'KRW-ETH', qty: 0.1, cost: 1, ...o } } });
  const balance = { krw: 100000, krwLocked: 20000, coins: { ETH: { qty: 3, locked: 0.05 }, BTC: { qty: 5 } } };
  const prices = { 'KRW-ETH': 1e6, 'KRW-BTC': 1e8 };
  near(totalAssets({ balance, states: st(), prices }), 220000, 1e-6);
  near(totalAssets({ balance, states: {}, prices }), 120000, 1e-6);
  near(totalAssets({ balance, states: st({ dryRun: true }), prices }), 120000, 1e-6);
  near(totalAssets({ balance: { ...balance, coins: { ETH: { qty: 0.02, locked: 0.01 } } }, states: st(), prices }), 150000, 1e-6);
  assert.equal(totalAssets({ balance, states: st(), prices: {} }), null);
  for (const b of [null, {}, { krw: NaN }, { krw: -1 }, { krw: 1, krwLocked: NaN }]) assert.equal(totalAssets({ balance: b }), null);
  assert.equal(totalAssets({ balance: { ...balance, coins: { ETH: { qty: NaN } } }, states: st(), prices }), null);
});

test('여러 종목: 자동 종목끼리 똑같이 나누고, 직접 정한 종목의 쓸 돈은 먼저 뺀다', () => {
  const s = [defaultSlot('s1', 'KRW-BTC', 'live'), defaultSlot('s2', 'KRW-ETH', 'live'), { ...defaultSlot('s3', 'KRW-XRP'), budgetMode: 'fixed' }];
  s[2].params.infinite.budgetKrw = 300000;
  const o = { mode: 'live', balance: { krw: 1e6, coins: {} }, slots: s, states: {} };
  assert.equal(slotPlan(s[0], { ...o, slots: s.slice(0, 2) }).share, 500000);
  assert.equal(slotPlan(s[0], o).share, 350000);
  // 직접 정한 종목이 도는 중이면 그 사이클에 고정된 돈(번 돈 포함)을 뺀다
  const states = { s3: { position: { market: 'KRW-XRP', qty: 1, cost: 100000 }, cycle: { unit: 10000, budget: 400000, splits: 40 } } };
  assert.equal(slotPlan(s[0], { ...o, states, prices: { 'KRW-XRP': 100000 }, balance: { krw: 900000, coins: { XRP: { qty: 1 } } } }).share, 300000);
  assert.equal(slotPlan(s[0], { ...o, balance: { krw: 200000, coins: {} } }).ok, false, '빼고 나면 없음');
});

test('엔진: 200,000원이면 한 번에 모두 사고 끝난다. 도중에 입금·출금해도 더 사지 않는다', async () => {
  const b = tb({ krw: 200000 });
  await b.m.start('s1');
  await b.bar();
  assert.deepEqual([b.e().state.cycle.budget, b.logs.find((l) => l.kind === 'buy').krw], [200000, 199900]);
  b.broker.account.krw += 5e6;
  await b.bar(4);
  assert.deepEqual([b.count('buy'), b.count('sell'), b.e().state.cycle.budget], [1, 0, 200000]);
  // v0.5에서 첫 매수까지 한 사이클은 그때 정한 금액대로 끝까지 산다
  const c = tb({ krw: 200000, old: true });
  await c.m.start('s1');
  await openDouble(c.e(), c.broker, { now: c.now, budget: 195097.5, splits: 39 });
  c.broker.account.krw += 5e6;
  await c.buy(2);
  c.broker.account.krw -= 5e6;
  await c.buy(4);
  assert.deepEqual(c.logs.filter((l) => l.kind === 'buy').map((l) => l.krw), [5000, 10000, 30000, 90000, 60000]);
  assert.equal(c.ind().done, true);
});

test('다음 사이클: 번 돈·잃은 돈과 입금액이 저절로 들어가고 번 돈 장부는 쓰지 않는다. 첫 매수에서 새로 조회한 잔고로 정한다', async () => {
  const b = tb({ krw: 1e6, reinvest: true });
  await b.m.start('s1');
  await b.bar();
  near(b.e().state.cycle.budget, 1e6);
  await b.tick(120000);
  assert.ok(b.pos(), '올라도 봇은 팔지 않는다');
  await b.nextDay(false); // 이탈 신호: 이익이어도 모두 판다
  assert.equal(b.pos(), null);
  assert.equal(b.e().state.reinvest, null);
  const after = b.broker.account.krw;
  assert.ok(after > 1e6);
  b.prices['KRW-BTC'] = 100000;
  b.broker.account.krw += 1e6; // 예상 금액은 옛 잔고지만 첫 매수 때 다시 조회한다
  await b.nextDay(true);
  near(b.e().state.cycle.budget, after + 1e6);
  // 잃은 뒤
  b.prices['KRW-BTC'] = 90000;
  b.m.stop('s1');
  await b.e().sellPosition();
  const lost = b.broker.account.krw;
  b.prices['KRW-BTC'] = 100000;
  await b.m.start('s1');
  await b.bar();
  near(b.e().state.cycle.budget, lost);
});

test('봇 코인만: 계좌에 직접 산 코인이 있어도 사이클 금액에 들어가지 않는다', async () => {
  const b = tb({ krw: 300000, params: { splits: 10 } });
  b.broker.account.coins.BTC = { qty: 7, avgPrice: 1 };
  b.broker.account.coins.ETH = { qty: 7, avgPrice: 1 };
  await b.m.start('s1');
  await b.bar();
  near(b.e().state.cycle.budget, 300000);
});

test('여러 종목(엔진): 먼저 산 종목의 평가금액을 더해 나누고, 서로의 몫을 쓰지 않는다', async () => {
  for (const [price, budget] of [[99000, 497000], [102000, 500000]]) {
    const b = tb({ krw: 1e6, slots: [defaultSlot('s1'), defaultSlot('s2', 'KRW-ETH')] });
    await b.m.start('s1');
    await b.bar();
    near(b.e('s1').state.cycle.budget, 500000);
    b.prices['KRW-BTC'] = price;
    await b.m.start('s2');
    await b.bar();
    // 값이 올라 몫(504,xxx원)이 커져도 남은 원화 500,000원까지만 쓴다
    near(b.e('s2').state.cycle.budget, budget, 1000);
    assert.ok(b.broker.account.krw >= 0);
    near(b.broker.account.krw + b.pos('s1').cost + b.pos('s2').cost, 1e6, 1);
    assert.equal(b.logs.filter((l) => /잔고 부족/.test(l.msg)).length, 0);
  }
  // 옛 물타기 보유분이 더 살 돈은 남겨 둔다
  const b = tb({ krw: 1e6, old: true, params: { splits: 10 }, slots: [defaultSlot('s1'), defaultSlot('s2', 'KRW-ETH')] });
  await b.m.start('s1');
  await b.buy(3); // 50,000 + 100,000 + 300,000원. 더 살 돈 50,000원
  b.prices['KRW-BTC'] = 102000; // 몫 504,385원
  await b.m.start('s2');
  b.rise = true;
  await b.bar();
  near(b.e('s2').state.cycle.budget, 500000, 2);
  b.prices['KRW-BTC'] = 100000;
  b.rise = false;
  await b.buy(2);
  assert.deepEqual([b.e('s1').progress.done, b.count('buy'), b.logs.filter((l) => /잔고 부족/.test(l.msg)).length], [true, 5, 0]);
});

test('잔고 조회 실패·이상한 값: 시작하지 않고 멈추지도 않으며 30초 뒤와 다음 15분봉에 다시 본다. 옛 잔고를 쓰지 않는다', async () => {
  const b = tb({ krw: 1e6 });
  await b.m.start('s1');
  const real = b.broker.getBalance.bind(b.broker);
  let calls = 0;
  b.broker.getBalance = async () => { calls += 1; throw new Error('끊김'); };
  await b.bar(5);
  assert.deepEqual([b.pos(), b.e().running, b.e().state.error, b.logs.filter((l) => l.msg.includes(TOTAL_UNKNOWN_MSG)).length], [null, true, null, 1]);
  const n = calls;
  await b.tick(100000, 'KRW-BTC', 2000);
  assert.equal(calls, n, '바로 다시 묻지 않는다');
  await b.tick(100000, 'KRW-BTC', 40000);
  assert.equal(calls, n + 1, '30초 뒤 같은 봉으로 다시 본다');
  await b.tick(100000, 'KRW-BTC', 300000);
  assert.equal(calls, n + 1, '5분이 지난 봉으로는 다시 보지 않는다');
  for (const bad of [null, {}, { krw: NaN, coins: {} }]) {
    b.broker.getBalance = async () => bad;
    await b.bar();
    assert.equal(b.pos(), null);
  }
  assert.equal(b.e().state.pendingOrder, null);
  b.broker.getBalance = real;
  await b.bar();
  assert.equal(b.pos().buys, 1);
});

test('돈이 모자라면 시작하지 않고 한 번 알린다. 입금하면 다시 시작하지 않아도 산다', async () => {
  const b = tb({ krw: 5000 });
  await b.m.start('s1');
  await b.bar(3);
  assert.deepEqual([b.pos(), b.ind().wait, b.logs.filter((l) => /원화를 늘리세요\(종목마다 6,000원 이상\)/.test(l.msg)).length], [null, 'poor', 1]);
  assert.match((await b.m.manualBuy('s1', { krw: 6000 })).error, /모자라요/);
  b.broker.account.krw = 200100;
  await b.bar();
  assert.deepEqual([b.pos().buys, b.e().state.cycle.budget], [1, 200100]);
  // 자동 매수 판단의 다른 조건은 그대로다: 돈이 모자랄 때도 평균 아래면 사지 않는다
  const c = tb({ krw: 5000 });
  await c.m.start('s1');
  await c.bar();
  c.broker.account.krw = 1e6;
  c.prices['KRW-BTC'] = 90000;
  await c.bar(2);
  assert.equal(c.pos(), null);
});

test('직접 매수로 시작해도 같은 방식으로 정하고, 정한 총자산을 넘으면 거부한다', async () => {
  const b = tb({ krw: 200000 });
  assert.match((await b.m.manualBuy('s1', { krw: 199990 })).error, /한도/);
  const r = await b.m.manualBuy('s1', { krw: 10000, startAfter: true });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual([b.e().state.cycle.rule, b.e().state.cycle.budget], ['pullback', 200000]);
  await b.bar(3);
  assert.equal(b.pos().buys, 1, '직접 조금 산 뒤에도 봇이 나머지를 더 사지 않는다');
  const c = tb({ krw: 200000 });
  c.broker.getBalance = async () => { throw new Error('끊김'); };
  assert.match((await c.m.manualBuy('s1', { krw: 6000 })).error, /잔고 조회 실패/);
  assert.equal(c.pos(), null);
});

test('이어받기: 옛 규칙으로 보유 중이던 사이클은 더 사지 않고 익절로 끝내고, 다음 사이클부터 총자산과 새 규칙으로 정한다', async () => {
  const cycle = { no: 3, budget: 400000, unit: 10000, splits: 40, lastBar: 0, doneNotified: false };
  const position = { market: 'KRW-BTC', qty: 0.1998, avgPrice: 100000, cost: 20000, buys: 2, enteredAt: 1, dryRun: false };
  const saved = { version: 2, slots: { s1: { running: true, position, cycle, realizedPnl: 0, reinvest: { market: 'KRW-BTC', base: 400000, gain: 5000 } } }, account: { guard: { realized: 0, base: 0, tripped: null, joined: ['s1'] } }, wasRunning: ['s1'] };
  const b = tb({ krw: 1e6, old: true, saved, params: { budgetKrw: 400000 } });
  b.broker.account.coins.BTC = { qty: 0.1998, avgPrice: 100000 };
  assert.equal(b.m.lossView().budget, 400000);
  await b.m.start('s1');
  await b.buy(6); // 90분: 추가 매수도 시간 손절도 없다
  assert.deepEqual([b.pos().buys, b.e().state.cycle.budget, b.e().state.cycle.unit, b.ind().wait, b.count('buy'), b.count('sell')], [2, 400000, 10000, 'legacy', 0, 0]);
  await b.tick(106000);
  assert.equal(b.pos(), null);
  b.prices['KRW-BTC'] = 100000;
  b.rise = true;
  await b.bar(2);
  near(b.e().state.cycle.budget, 1021000, 1500);
  assert.equal(b.e().state.cycle.rule, 'pullback');
  // 보낸 뒤 꺼져 결과를 모르는 첫 매수도 고정해 둔 금액으로 이어진다
  const p2 = { version: 2, slots: { s1: { position: null, cycle: { ...cycle, unit: 5002.5, budget: 195097.5, splits: 39 }, pendingOrder: { side: 'buy', market: 'KRW-BTC', krw: 5000, price: 100000, coinBefore: 0, at: T0 - 60000 } } }, account: {}, wasRunning: [] };
  const c = tb({ krw: 1e6, saved: p2 });
  c.broker.account.coins.BTC = { qty: 0.05, avgPrice: 100000 };
  await c.m.start('s1');
  assert.deepEqual([c.pos().qty, c.e().state.cycle.budget, c.e().state.cycle.splits], [0.05, 195097.5, 39]);
});

test('설정 읽기: 값이 없으면 실거래 목록은 자동, 모의 목록은 직접 정하기. 정한 돈은 지우지 않고, 모드를 처음 바꿀 때도 같다', () => {
  const old = defaultSettings2();
  old.slots[0].params.infinite.budgetKrw = 123456;
  const parked = { mode: 'paper', slots: [defaultSlot('s9', 'KRW-BTC')], selectedSlotId: 's9' };
  const s = normalizeSettings2({ ...structuredClone(old), slotsMode: 'live', parked });
  assert.deepEqual([s.slots[0].budgetMode, s.slots[0].params.infinite.budgetKrw, s.parked.slots[0].budgetMode], ['total', 123456, 'fixed']);
  s.slots[0].budgetMode = 'fixed';
  assert.equal(normalizeSettings2(structuredClone(s)).slots[0].budgetMode, 'fixed', '고른 값은 그대로');
  assert.equal(addSlot(s, { market: 'KRW-XRP' }).slot.budgetMode, 'total');
  const n = normalizeSettings2(structuredClone(old));
  slotsForMode(n, 'paper');
  assert.equal(n.slots[0].budgetMode, 'fixed');
  slotsForMode(n, 'live', { live: { s1: { position: {} } } });
  assert.deepEqual([n.slots[0].id, n.slots[0].budgetMode], ['s1', 'total']);
  slotsForMode(n, 'paper');
  assert.equal(n.slots[0].budgetMode, 'fixed');
  assert.equal(copySlotSettings({ ...defaultSlot('a'), budgetMode: 'fixed' }, defaultSlot('b')).budgetMode, 'fixed');
  // 자동이면 정한 돈이 틀려도 시작을 막지 않는다
  const bad = defaultSlot('s1');
  bad.params.infinite.budgetKrw = 1;
  assert.equal(validateSlot(bad, [bad], 'live').length, 0);
  assert.equal(validateSlot(bad, [bad], 'paper').length, 1);
  assert.equal(budgetModeOf({}, 'paper'), 'fixed');
});

test('원격 PIN: 쓸 돈 방식을 바꾸면 한도 늘리기와 같이 본다', () => {
  const a = { slots: [{ ...defaultSlot('s1'), budgetMode: 'fixed' }] };
  const b = { slots: [{ ...defaultSlot('s1'), budgetMode: 'total' }] };
  assert.deepEqual([raisesLimits(a, b), raisesLimits(b, a), raisesLimits(b, structuredClone(b)), raisesLimits(b, { slots: [defaultSlot('s1')] })], [true, true, false, false]);
});

test('손실 한도 기준: 첫 사이클에 고정한 금액을 한도를 풀 때까지 유지한다. 다시 켜도 같고, 풀면 다시 정한다', async () => {
  const b = tb({ krw: 1e6, params: { splits: 10 }, slots: [{ ...defaultSlot('s1'), safety: { maxOrderPaper: 0, maxOrderLive: 1e7 } }] });
  await b.m.start('s1');
  near(b.m.lossView().budget, 1e6);
  b.broker.account.krw = 2e6;
  await b.bar();
  near(b.m.lossView().budget, 2e6);
  b.broker.account.krw += 5e6;
  await b.tick(94000);
  assert.equal(b.pos(), null);
  b.prices['KRW-BTC'] = 100000;
  await b.bar(2);
  assert.ok(b.e().state.cycle.budget > 6e6);
  near(b.m.lossView().budget, 2e6);
  b.m.flush();
  b.m = b.make();
  near(b.m.lossView().budget, 2e6);
  b.m.guard.tripped = { at: 1, reason: 'x' };
  assert.equal(b.m.releaseGuard(), true);
  assert.ok(b.m.lossView().budget > 6e6);
  // 잔고를 아직 모르면 한도에 닿았다고 보지 않는다(다른 종목의 돈만으로 줄어든 한도를 쓰지 않게)
  const c = tb({ krw: 1e6 });
  assert.equal(c.m.balance, null);
  c.m.joinGuard('s1');
  assert.equal(c.m.lossView().known, false);
});

test('모의는 직접 정하기 그대로다', async () => {
  const b = bench({ budgetMode: null, params: { budgetKrw: 250000, splits: 10 } });
  await b.m.start('s1');
  await b.bar();
  assert.equal(b.e().state.cycle.budget, 250000);
});

test('시험 모드(DRY-RUN) 보유는 총자산에 두 번 세지 않는다', async () => {
  let b = null;
  const broker = new PaperBroker({ getPrice: () => b.prices['KRW-BTC'], initialKrw: 1e6, now: () => b?.now ?? 0 });
  broker.marketBuy = async (market, krw, price) => ({ side: 'buy', market, price, qty: krw / price, krw, fee: krw * 0.0005, dryRun: true });
  b = tb({ broker, slots: [defaultSlot('s1'), defaultSlot('s2', 'KRW-ETH')], params: { splits: 10 } });
  await b.m.start('s1');
  await b.bar(3);
  assert.equal(slotPlan(b.settings.slots[1], { mode: 'live', slots: b.settings.slots, states: b.m.states(), balance: b.m.balance, prices: b.prices }).total, 1e6);
});

test('화면·요약: 엔진과 같은 값을 쓰고, 첫 매수 전에는 예상으로 보인다', async () => {
  const b = tb({ krw: 200000 });
  await b.m.start('s1');
  const slot = b.settings.slots[0];
  const o = () => ({ mode: 'live', slots: b.settings.slots, states: b.m.states(), balance: b.m.balance, prices: b.prices });
  const card = () => {
    const st = b.e().state;
    return cardView({ view: cycleView({ signal: st.signal, ready: true, price: 100000, now: b.now, bars: b.e().bars, position: st.position, cycle: st.cycle, params: activeParams(slot, st, o()) }), running: true, held: !!st.position });
  };
  assert.deepEqual(activeParams(slot, b.e().state, o()), b.e().params);
  let c = card();
  assert.deepEqual([c.steps, c.expected, c.left], [1, true, 200000]);
  await b.bar();
  c = card();
  assert.deepEqual([c.expected, c.round, c.steps, c.oneShot], [false, 1, 1, true]);
  assert.match(c.lines.map((l) => l.text).join(' '), /손절선 95,\d{3}원 .*하루 봉이 이 아래로 마감하면 팔아요/);
  const rep = buildReport({ ...o(), now: b.now });
  assert.deepEqual([rep.markets[0].budgetMode, rep.markets[0].params.splits, rep.total.budget], ['total', undefined, 200000]);
  assert.equal(buildReport({ mode: 'live', now: 0, slots: [slot], states: {} }).markets[0].params.budgetKrw, null, '잔고를 모르면 비운다');
  // 총자산을 모르면 금액을 지어내지 않는다
  const v = cycleView({ price: 1, now: b.now, bars: b.e().bars, params: activeParams(slot, null, { mode: 'live' }), signal: { on: false, ma: 0.9 }, ready: true });
  assert.deepEqual([v.unknown, v.wait], [true, '']);
  assert.match(cardView({ view: v, running: true }).next, /확인하는 중/);
});

test('매매설정 글자: 지금 총자산과 한 번에 살 금액, 걸린 한도, 다음 사이클 안내', () => {
  const t = (total, o = {}, x = {}) => { const r = totalText({ plan: plan(total, o), ...x }); return [r.main, r.notes.join(' ')]; };
  assert.equal(t(200100)[0], '지금 총자산 200,100원 → 한 번에 약 200,000원');
  assert.match(t(1e7, { maxMarketKrw: 500000 })[1], /MAX_MARKET_KRW.*500,000원까지만/);
  assert.match(t(200100, {}, { held: true })[1], /다음 사이클부터 바뀌어요/);
  assert.match(t(200100)[1], /직접 샀거나 다른 봇이 산 코인은 세지 않아요/);
  assert.match(t(5000)[1], /모자라요.*6,000원 이상/);
  assert.match(t(1e6, { count: 2 }, { count: 2 })[0], /이 종목 몫 500,000원/);
  assert.match(totalText({ plan: null }).main, /확인하는 중/);
});

test('백테스트: 총자산으로 자동이면 가진 돈을 한 번에 쓰고, 모자라면 사지 않는다', () => {
  const at = Date.UTC(2026, 10, 1);
  const days = Array.from({ length: 25 }, (_, i) => ({ t: at + (i - 25) * DAY, o: 100, h: 100, l: 100, c: 80 + i }));
  const px = (i) => (i < 97 ? 110 : i < 100 ? 112 : 100);
  const bars = Array.from({ length: 110 }, (_, i) => ({ t: at + (i - 96) * BAR, o: px(i), h: px(i), l: px(i), c: px(i) }));
  const run = (budgetKrw) => runBacktest(bars, { ...defaultSlot('s1').params.infinite, budgetKrw }, { days, total: true, slippage: 0 });
  const res = run(200000);
  const [t] = res.trades;
  assert.deepEqual([res.orders, t.entryPrice, t.exitPrice, t.open], [2, 112, 100, false]);
  near(t.pnl, (199900 / 112) * 100 * 0.9995 - 200000, 1);
  assert.equal(run(5000).orders, 0);
});

test('Review 손실 한도: v0.3.0의 손실이 있는 채로 총자산이 잠깐 0원·모자람·모름이면 그 값을 기준으로 굳히지 않는다', async () => {
  const cycle = { no: 2, budget: 250000, unit: 6250, splits: 40, lastBar: 0, doneNotified: false };
  const make = (krw, realized, slots, states) => tb({
    krw, params: { budgetKrw: 250000 }, slots, saved: { version: 2, slots: states, account: { guard: { realized, base: 0, tripped: null, joined: slots.map((s) => s.id) } }, wasRunning: [] }
  });
  // 0원: 기준이 0으로 굳으면 입금해 다시 사도 한도가 영영 꺼졌다
  const a = make(0, -30000, [defaultSlot('s1')], { s1: { position: null } });
  await a.m.start('s1');
  await a.bar(2);
  assert.deepEqual([a.m.guard.basis, a.m.guard.tripped], [{}, null]);
  a.broker.account.krw = 1e6;
  await a.bar(2);
  near(a.m.lossView().limit, 200000);
  // 5,000원(모자람): 1,000원짜리 한도로 잘못 멈추지 않는다
  const b = make(5000, -30000, [defaultSlot('s1')], { s1: { position: null } });
  await b.m.start('s1');
  await b.bar(2);
  assert.equal(b.m.guard.tripped, null);
  // 다른 종목의 시세가 아직 없음: 한 종목 몫이 빠진 한도로 잘못 멈추지 않는다
  const position = { market: 'KRW-BTC', qty: 0.5, avgPrice: 100000, cost: 50025, buys: 8, enteredAt: 1, dryRun: false };
  const c = make(1e6, -60000, [defaultSlot('s1'), defaultSlot('s2', 'KRW-ETH')], { s1: { position, cycle }, s2: { position: null } });
  delete c.prices['KRW-BTC'];
  await c.m.start('s2');
  await c.beat();
  assert.equal(c.m.guard.tripped, null);
});
