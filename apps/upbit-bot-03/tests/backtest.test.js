// 15분봉 백테스트: 손으로 계산한 작은 예와, 같은 봉을 넣은 실제 봇(모의)과의 비교
// 실행: node --test tests/backtest.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runBacktest, daysFromBars, BACKTEST_ASSUMPTIONS } from '../lib/backtest.js';
import { BotManager } from '../lib/bot-manager.js';
import { PaperBroker } from '../lib/brokers.js';
import { BAR, DAY, oneSlotSettings, settle } from './helpers.js';

const D0 = Date.UTC(2026, 0, 10); // 오전 9시(KST)
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} ≠ ${b}`);
/** 종가만 있는 하루 봉. 마지막 봉이 D0에 마감된다 */
const days = (closes, end = D0) => closes.map((c, i) => ({ t: end - (closes.length - i) * DAY, o: c, h: c, l: c, c }));
const bar = (i, o, h, l, c) => ({ t: D0 + i * BAR, o, h, l, c });
const P = { budgetKrw: 100000, splits: 10, takePct: 5, maDays: 5 };
const FREE = { feeRate: 0, slippage: 0 };

test('손 계산 1: 두 번 사고 익절, 다음 15분봉부터 새 사이클(수수료 0)', () => {
  // 하루 봉 종가 100·100·100·100·110 → 평균 102, 위로 마감
  const bars = [
    bar(-1, 110, 110, 110, 110),
    bar(0, 110, 110, 110, 110), // 시작한 봉: 사지 않는다
    bar(1, 110, 112, 104, 105), // 시작 값 110에 10,000원 → 90.90909090개
    bar(2, 105, 108, 104, 106), // 시작 값 105에 10,000원 → 95.23809523개
    bar(3, 101, 104, 100, 101), // 시작 값 101은 평균 아래 → 사지 않는다
    bar(4, 104, 120, 103, 115), // 앞 봉 종가 101이 평균 아래 → 사지 않는다. 익절가에 닿아 판다
    bar(5, 115, 116, 114, 116) // 새 사이클 첫 매수
  ];
  const r = runBacktest(bars, P, { ...FREE, days: days([100, 100, 100, 100, 110]) });
  const q1 = 90.9090909;
  const q2 = 95.23809523;
  const avg = (q1 * 110 + q2 * 105) / (q1 + q2); // 약 107.44
  near(avg, 107.4419, 1e-3);
  const pnl = (q1 + q2) * avg * 1.05 - 20000; // 약 +1,000원
  near(pnl, 1000, 0.01);
  assert.equal(r.trades.length, 2);
  const [t, open] = r.trades;
  assert.deepEqual([t.entryT, t.entryPrice, t.buys, t.exitT, t.open], [bars[2].t, 110, 2, bars[5].t, false]);
  near(t.exitPrice, avg * 1.05, 1e-6);
  near(t.pnl, pnl, 1e-6);
  assert.deepEqual([open.entryT, open.entryPrice, open.buys, open.open], [bars[6].t, 115, 1, true]);
  // 번 돈 1,000원을 더해 1회분은 10,100원 → 시작 115, 종가 116
  near(r.finalEquity, 101000 + Math.floor((10100 / 115) * 1e8) / 1e8 * 116 - 10100, 0.05);
  assert.deepEqual([r.cycles, r.winRate, r.orders, r.equity.length], [1, 1, 4, 6]);
});

test('손 계산 2: 수수료 0.05%·체결 차이 0.05%를 넣은 한 번의 매수와 익절', () => {
  const bars = [bar(-1, 110, 110, 110, 110), bar(0, 110, 110, 110, 110), bar(1, 110, 117, 110, 116)];
  const r = runBacktest(bars, P, { feeRate: 0.0005, slippage: 0.0005, days: days([100, 100, 100, 100, 110]) });
  // 10,000원에서 수수료를 빼고 주문 9,995원, 산 값 110.055
  const order = 9995;
  const price = 110.055;
  const qty = Math.floor((order / price) * 1e8) / 1e8;
  const cost = order * 1.0005;
  const got = qty * price * 1.05 * 0.9995 * 0.9995;
  near(r.trades[0].pnl, got - cost, 1e-6);
  near(r.trades[0].pnlPct, 0.0484, 0.0002); // 수수료와 체결 차이를 빼면 약 4.8%
});

test('이탈 신호: 떠도 팔지 않고 새 매수만 쉬며, 풀리면 다시 산다. 신호 중에도 익절한다', () => {
  // 1일째 위(110), 2일째 아래(90), 3일째 위(120)
  const all = days([100, 100, 100, 100, 110, 90, 120], D0 + 2 * DAY);
  const flat = (from, to, c) => Array.from({ length: to - from }, (_, k) => bar(from + k, c, c, c, c));
  const down = runBacktest([bar(-1, 110, 110, 110, 110), ...flat(0, 96, 110), ...flat(96, 192, 108)], P, { ...FREE, days: all });
  assert.deepEqual([down.signals, down.trades[0].buys, down.trades[0].open, down.cycles], [1, 10, true, 0], '10회를 다 산 뒤 신호가 떠도 들고 있다');
  // 첫날 두 번만 사고(나머지는 평균 아래) 신호 날에는 평균 위여도 사지 않는다
  const first = [bar(-1, 110, 110, 110, 110), bar(0, 110, 110, 110, 110), bar(1, 110, 110, 110, 110), bar(2, 110, 110, 95, 95), ...flat(3, 96, 95)];
  const held = runBacktest([...first, ...flat(96, 192, 108)], P, { ...FREE, days: all });
  assert.equal(held.trades[0].buys, 2);
  const again = runBacktest([...first, ...flat(96, 192, 108), ...flat(192, 195, 109)], P, { ...FREE, days: all });
  assert.equal(again.trades[0].buys, 5, '풀린 날 오전 9시 봉부터 다시 산다');
  const take = runBacktest([...first, ...flat(96, 100, 108), bar(100, 108, 116, 108, 114), ...flat(101, 110, 114)], P, { ...FREE, days: all });
  assert.deepEqual([take.cycles, take.trades.length], [1, 1], '신호 중 익절하고, 신호가 풀릴 때까지 새로 사지 않는다');
});

test('횟수를 다 사면 더 사지 않고, 번 돈 다시 투자를 끄면 다음 1회분이 그대로다', () => {
  const day = days([100, 100, 100, 100, 110]);
  const flat = Array.from({ length: 30 }, (_, i) => bar(i, 110, 110, 110, 110));
  const r = runBacktest([bar(-1, 110, 110, 110, 110), ...flat], P, { ...FREE, days: day });
  assert.deepEqual([r.orders, r.trades[0].buys], [10, 10]);
  near(r.exposure, (45 / 10 + 20) / 30, 1e-6); // 1~9회 45/10 + 10회째부터 20봉, 첫 봉 0
  const rise = [bar(-1, 110, 110, 110, 110), bar(0, 110, 110, 110, 110), bar(1, 110, 116, 110, 110), bar(2, 110, 110, 110, 110)];
  const e = (reinvest) => runBacktest([...rise, bar(3, 110, 110, 110, 111)], P, { ...FREE, days: day, reinvest });
  near(e(false).trades[1].pnl, 20000 / 110, 1e-3);
  near(e(true).trades[1].pnl, 20100 / 110, 0.03); // 500원 벌어 1회분 10,050원
});

test('봉이 비면 봇처럼 건너뛰고, 자료가 모자라면 거래 없이 끝난다', () => {
  const day = days([100, 100, 100, 100, 110]);
  // 1번 봉이 없으면 0번 봉은 2번 봉이 열릴 때 15분이 지나 있어 쓰지 않는다
  const r = runBacktest([bar(-1, 110, 110, 110, 110), bar(0, 110, 110, 110, 110), bar(2, 110, 110, 110, 110), bar(3, 110, 110, 110, 110)], P, { ...FREE, days: day });
  assert.deepEqual([r.orders, r.trades[0].entryT], [1, D0 + 3 * BAR]);
  const none = runBacktest([bar(0, 1, 1, 1, 1)], P, { days: [] });
  assert.deepEqual([none.equity.length, none.totalReturn, none.trades, none.mdd], [0, 0, [], 0]);
  assert.equal(runBacktest([], P).equity.length, 0);
  assert.ok(BACKTEST_ASSUMPTIONS.some((t) => /이탈 신호가 떠도 팔지 않은/.test(t)));
});

test('daysFromBars: 오전 9시(KST) 기준으로 끝난 날만 만든다', () => {
  const bars = Array.from({ length: 96 + 10 }, (_, i) => bar(i, i, i + 2, i - 1, i + 1));
  const out = daysFromBars(bars);
  assert.deepEqual(out, [{ t: D0, o: 0, h: 97, l: -1, c: 96 }]);
  assert.equal(daysFromBars(bars.slice(0, 96)).length, 1);
  assert.equal(daysFromBars(bars.slice(0, 95)).length, 0);
});

test('같은 봉을 실제 봇(모의)에 넣으면 사고판 횟수·번 돈·남은 보유가 백테스트와 같다', async () => {
  // 정해진 난수로 만든 12일치. 앞 6일은 평균 계산용
  let seed = 44;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };
  let c = 1000000;
  const bars = Array.from({ length: 96 * 12 }, (_, i) => {
    const o = c * (1 + rnd() * 0.001);
    c = o * (1 + rnd() * 0.018);
    return { t: D0 + i * BAR, o, h: Math.max(o, c) * (1 + (rnd() + 0.5) * 0.004), l: Math.min(o, c) * 0.998, c };
  });
  const all = daysFromBars(bars);
  const params = { budgetKrw: 1000000, splits: 40, takePct: 2, maDays: 5 };
  const from = D0 + 6 * DAY;
  const r = runBacktest(bars, params, { from, days: all, slippage: 0 });

  const ctx = { now: from + 6000, price: bars[96 * 6].o };
  const settings = oneSlotSettings();
  Object.assign(settings.slots[0].params.infinite, params);
  settings.slots[0].reinvest = true;
  Object.assign(settings.account, { maxLossPct: 90, dailyMaxOrders: 500 });
  const logs = [];
  const m = new BotManager({
    mode: 'paper', now: () => ctx.now, saveDebounceMs: 0, load: () => null, save: () => {},
    broker: new PaperBroker({ getPrice: () => ctx.price, initialKrw: 1e8, now: () => ctx.now, load: () => null, save: () => {}, slippage: 0 }),
    getPrice: () => ctx.price, getAccountSettings: () => settings.account,
    getCandles: async (unit) => (unit === 'days' ? [...all, { ...all[all.length - 1], t: D0 + 12 * DAY }] : bars).filter((b) => b.t <= ctx.now).slice(-200)
  });
  m.addEventListener('log', (e) => logs.push(e.detail));
  m.sync(settings.slots);
  await m.start('s1');
  for (const b of bars.slice(96 * 6 + 1)) {
    ctx.now = b.t + 6000;
    ctx.price = b.o;
    m.heartbeat();
    await settle(m);
    ctx.now += 2000;
    ctx.price = b.h;
    m.onPrice('KRW-BTC');
    await settle(m);
  }
  const n = (kind) => logs.filter((l) => l.kind === kind).length;
  const st = m.get('s1').state;
  assert.ok(r.cycles >= 3 && r.signals >= 1, `볼 만한 예여야 한다(사이클 ${r.cycles}, 신호 ${r.signals})`);
  assert.deepEqual([n('sell'), n('buy') + n('sell'), st.cycle.no], [r.cycles, r.orders, r.cycles + 1]);
  // 봇은 닿은 값(봉의 고가)에 팔고 백테스트는 익절가에 팔아 번 돈은 봇이 조금 많다
  const gain = r.trades.filter((t) => !t.open).reduce((a, t) => a + t.pnl, 0);
  assert.ok(st.realizedPnl >= gain && st.realizedPnl < gain * 1.2, `${st.realizedPnl} / ${gain}`);
  const open = r.trades.find((t) => t.open);
  assert.equal(st.position?.buys || 0, open?.buys || 0);
  if (open) near(st.position.enteredAt - 6000, open.entryT, 0);
});
