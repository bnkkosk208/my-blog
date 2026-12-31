// 15분봉 백테스트: 손으로 계산한 작은 예와, 같은 봉을 넣은 실제 봇(모의)과의 비교
// 실행: node --test tests/backtest.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runBacktest, daysFromBars, BACKTEST_ASSUMPTIONS } from '../lib/backtest.js';
import { BAR_MS as BAR, TARGET_RATIO, dayOf } from '../lib/strategies.js';
import { bench, BTC, DAY, D0 } from './helpers.js';

const near = (a, b, eps = 1e-6, msg = '') => assert.ok(Math.abs(a - b) <= eps, `${msg} ${a} ≠ ${b}`);
const FREE = { feeRate: 0, slippage: 0 };
/** 하루 봉 25개. 마지막 봉은 D0에 마감되고 폭이 4 ÷ 0.6이다 */
const days = (last = 110) => Array.from({ length: 25 }, (_, i) => {
  const c = i === 24 ? last : 100;
  return { t: D0 - (25 - i) * DAY, o: c, h: c + 2 / TARGET_RATIO, l: c - 2 / TARGET_RATIO, c };
});
/** 하루 치 15분봉: 모두 110이고 set의 칸만 [시가, 고가, 저가, 종가]로 바꾼다. 목표가는 110 + 폭 × 0.6 = 114 */
const dayBars = (set = {}, start = D0, base = 110) => Array.from({ length: 96 }, (_, i) => {
  const [o, h, l, c] = set[i] || [base, base, base, base];
  return { t: start + i * BAR, o, h, l, c };
});

test('손 계산 1: 목표가에 닿은 봉에서 목표가에 모두 사고, 판 날 마지막 봉의 종가에 판다(수수료 0)', () => {
  const r = runBacktest(dayBars({ 9: [110, 113.99, 110, 113], 10: [113, 116, 113, 115], 95: [115, 121, 115, 120] }), { ...FREE, days: days() });
  assert.equal(r.trades.length, 1);
  const [t] = r.trades;
  assert.deepEqual([t.entryT, t.entryPrice, t.exitT, t.exitPrice, t.kind, t.open], [D0 + 10 * BAR, 114, D0 + DAY, 120, 'day', false]);
  near(t.pnl, (100000 / 114) * 6, 1e-3);
  assert.deepEqual([r.cycles, r.stops, r.orders, r.winRate, r.avgLoss, r.payoff], [1, 0, 2, 1, null, null]);
  near(r.finalEquity, 100000 + t.pnl);
  assert.equal(r.longestMs, 86 * BAR);
});

test('손 계산 2: 수수료 0.05%·체결 차이 0.05%, 손절선 아래에서 시작한 봉은 그 시작 값에 판다', () => {
  const r = runBacktest(dayBars({ 10: [113, 116, 113, 115], 11: [115, 115, 109, 109], 12: [100, 101, 99, 100] }), { days: days() });
  const order = Math.floor(100000 / 1.0005);
  const qty = Math.floor((order / (114 * 1.0005)) * 1e8) / 1e8;
  const [t] = r.trades;
  assert.deepEqual([t.exitT, t.kind, r.stops, r.winRate], [D0 + 12 * BAR, 'stop', 1, 0]);
  near(t.pnl, qty * 100 * 0.9995 * 0.9995 - order * 1.0005);
  near(r.avgLoss, t.pnlPct, 1e-12);
});

test('손절: 산 봉은 종가로 보고, 다음 봉부터는 가장 낮은 값으로 본다. 손절선에 닿으면 손절선에 팔고 그날은 다시 사지 않는다', () => {
  const line = 114 * 0.95; // 108.3
  const low = runBacktest(dayBars({ 10: [113, 116, 100, 115], 11: [115, 115, 110, 110] }), { ...FREE, days: days() });
  assert.equal(low.trades[0].kind, 'day', '산 봉의 낮은 값은 사기 전일 수 있다');
  const close = runBacktest(dayBars({ 10: [113, 116, 100, 105] }), { ...FREE, days: days() });
  assert.deepEqual([close.trades[0].kind, close.trades[0].exitT], ['stop', D0 + 10 * BAR]);
  near(close.trades[0].exitPrice, line);
  const next = runBacktest(dayBars({ 10: [113, 116, 113, 115], 11: [115, 115, line, 110], 12: [110, 118, 110, 118] }), { ...FREE, days: days() });
  assert.equal(next.trades.length, 1);
  near(next.trades[0].pnlPct, -0.05);
});

test('사는 때: 이미 목표가 위에서 시작한 봉은 그 시작 값, 8시 30분에 시작한 봉부터는 사지 않는다', () => {
  const gap = runBacktest(dayBars({ 10: [115, 116, 115, 115] }), { ...FREE, days: days() });
  assert.equal(gap.trades[0].entryPrice, 115);
  assert.equal(runBacktest(dayBars({ 93: [110, 114, 110, 112] }), { ...FREE, days: days() }).orders, 2);
  assert.equal(runBacktest(dayBars({ 94: [110, 114, 110, 112], 95: [112, 119, 112, 119] }), { ...FREE, days: days() }).orders, 0);
});

test('쉬는 날과 자료가 모자란 때에는 거래 없이 끝난다', () => {
  const up = { 10: [113, 116, 113, 115] };
  assert.equal(runBacktest(dayBars(up), { ...FREE, days: days(100) }).orders, 0, '어제 종가가 20일 평균과 같다');
  assert.equal(runBacktest(dayBars(up), { ...FREE, days: days().map((d) => (d.c === 110 ? { ...d, h: 110, l: 110 } : d)) }).orders, 0, '어제 움직이지 않았다');
  const short = runBacktest(dayBars(up), { ...FREE, days: days().slice(-19) });
  assert.deepEqual([short.equity.length, short.orders], [0, 0]);
  const middle = runBacktest(dayBars(up).slice(3), { ...FREE, days: days() });
  assert.equal(middle.orders, 0, '하루 중간에 시작하는 첫날은 시가를 몰라 뺀다');
  const none = runBacktest([], {});
  assert.deepEqual([none.equity.length, none.totalReturn, none.trades, none.mdd, none.payoff], [0, 0, [], 0, null]);
  assert.ok(BACKTEST_ASSUMPTIONS.some((t) => /목표가에 매수/.test(t)));
});

test('승률·평균 이익과 손실·손익비: 다음 날에는 번 돈까지 모두 쓴다', () => {
  // 첫날 114에 사서 종가 125.4에 팔고(+10%, 그 하루는 내려서 하루 더 들고 가지 않음), 다음 날 손절(−5%)
  const a = dayBars({ 10: [113, 115, 113, 115], 95: [115, 125.4, 115, 125.4] });
  const b = dayBars({ 10: [130, 140, 130, 140], 11: [140, 140, 120, 120] }, D0 + DAY, 125.4);
  const all = [...days(), { t: D0, o: 126, h: 112, l: 108, c: 125.4 }];
  const r = runBacktest([...a, ...b], { ...FREE, days: all });
  assert.deepEqual([r.cycles, r.stops, r.winRate], [2, 1, 0.5]);
  near(r.avgWin, 0.1);
  near(r.avgLoss, -0.05);
  near(r.payoff, 2, 1e-4);
  near(r.finalEquity, 100000 * 1.1 * 0.95, 0.1);
});

test('하루 더: 이익이고 오른 날은 들고 가고, 손절하면 그날 다시 사지 않는다. 내린 날의 종가에 판다', () => {
  const buy = dayBars({ 10: [113, 116, 113, 115], 95: [115, 121, 115, 120] });
  const up = dayBars({ 95: [120, 130, 120, 130] }, D0 + DAY, 120);
  const down = dayBars({ 95: [130, 130, 125, 125] }, D0 + 2 * DAY, 130);
  const all = (bars) => [...days(), ...daysFromBars(bars)];
  const sold = runBacktest([...buy, ...up, ...down], { ...FREE, days: all([...buy, ...up, ...down]) });
  assert.deepEqual(sold.trades.map((t) => [t.exitT, t.exitPrice, t.kind]), [[D0 + 3 * DAY, 125, 'day']]);
  const open = runBacktest([...buy, ...up], { ...FREE, days: all([...buy, ...up]) });
  assert.deepEqual([open.cycles, open.trades[0].open], [0, true], '자료가 끝난 날에도 하루 더로 정했다');
  const crash = dayBars({ 20: [120, 120, 100, 110], 30: [110, 200, 110, 190] }, D0 + DAY, 120);
  const stop = runBacktest([...buy, ...crash], { ...FREE, days: all([...buy, ...crash]) });
  assert.deepEqual(stop.trades.map((t) => [t.exitT, t.kind]), [[D0 + DAY + 20 * BAR, 'stop']]);
  const hole = runBacktest([...buy, ...up], { ...FREE, days: days() });
  assert.deepEqual([hole.trades[0].exitT, hole.trades[0].kind], [D0 + DAY, 'day'], '하루 봉이 없으면 판다');
});

test('daysFromBars: 오전 9시(KST) 기준으로 끝난 날만 만든다', () => {
  const bars = Array.from({ length: 96 + 10 }, (_, i) => ({ t: D0 + i * BAR, o: i, h: i + 2, l: i - 1, c: i + 1 }));
  assert.deepEqual(daysFromBars(bars), [{ t: D0, o: 0, h: 97, l: -1, c: 96 }]);
  assert.equal(daysFromBars(bars.slice(0, 96)).length, 1);
  assert.equal(daysFromBars(bars.slice(0, 95)).length, 0);
});

test('같은 봉을 실제 봇(모의)에 넣으면 사고판 횟수·시각·까닭·손익이 백테스트와 같다', async () => {
  let sold = 0;
  let stops = 0;
  let kept = 0;
  for (const first of [2, 4, 23, 47, 1001, 777777, 31, 58]) {
    // 정해진 난수로 만든 52일치. 앞 22일은 평균 계산용
    let seed = first;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };
    let c = 1000000;
    const bars = Array.from({ length: 96 * 52 }, (_, i) => {
      const o = c;
      c = o * (1 + rnd() * 0.02 + 0.0001);
      return { t: D0 + i * BAR, o, h: Math.max(o, c), l: Math.min(o, c), c };
    });
    const all = daysFromBars(bars);
    const from = D0 + 22 * DAY;
    const r = runBacktest(bars, { from, days: all, slippage: 0, initialKrw: 1000000 });

    let high = 0;
    const x = bench({ now: from + 6000, krw: 1000000, markets: [BTC], account: { maxLossPct: 90, dailyMaxOrders: 1000 } });
    x.bars = (day) => [...all.filter((d) => d.t < day), { t: day, o: all.find((d) => d.t === day).o, h: high, l: 1, c: 1 }];
    const at = async (now, price) => { x.now = now; x.prices[BTC] = price; await x.beat(0); };
    for (const b of bars.slice(96 * 22)) {
      if (b.t === dayOf(b.t)) high = b.o;
      x.prices[BTC] = b.o;
      x.now = b.t + 6000;
      if (!x.e().running) await x.start();
      else await at(x.now, b.o);
      // 백테스트의 가정대로 값을 보여 준다: 들고 있으면 가장 낮은 값, 아니면 목표가와 종가
      const line = () => (x.pos() ? x.pos().avgPrice * 0.95 : 0);
      if (x.pos()) {
        if (b.l <= line()) await at(b.t + 9000, Math.min(b.o, line()));
      } else if (x.day().status === 'ready' && b.h >= x.day().target) {
        await at(b.t + 9000, Math.max(b.o, x.day().target));
        if (b.c <= line()) await at(b.t + 12000, line());
      }
      high = Math.max(high, b.h);
    }
    const sells = x.fills('sell');
    const done = r.trades.filter((t) => !t.open);
    const barOf = (t) => Math.floor(t / BAR) * BAR;
    assert.deepEqual(x.fills('buy').map((l) => barOf(l.at)), r.trades.map((t) => t.entryT));
    const last = done.filter((t) => t.exitT < bars[bars.length - 1].t + BAR); // 자료가 끝나는 날의 9시 매도는 봇이 아직 하지 않았다
    assert.deepEqual(sells.map((l) => [barOf(l.at), l.sell]), last.map((t) => [t.exitT, t.kind]));
    sells.forEach((l, i) => near(l.pnlPct, last[i].pnlPct, 1e-5, `${i}번째`));
    sold += sells.length;
    kept += last.filter((t) => t.kind === 'day' && t.exitT - t.entryT > DAY).length;
    stops += sells.filter((l) => l.sell === 'stop').length;
  }
  assert.ok(sold >= 25 && stops >= 3 && kept >= 3, `매도 ${sold}번 · 손절 ${stops}번 · 하루 넘게 든 것 ${kept}번`);
});
