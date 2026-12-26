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
const P = { budgetKrw: 100000, stopPct: 5 };
const FREE = { feeRate: 0, slippage: 0 };
/** 20일 평균 100 근처, 위로 마감(종가 110) */
const UP = days([...Array(24).fill(100), 110]);
/** D0 앞 하루 치(96개)와 D0에 시작하는 봉: 모두 110 */
const flat = (from, to, c) => Array.from({ length: to - from }, (_, k) => bar(from + k, c, c, c, c));
const HEAD = flat(-97, 1, 110);

test('손 계산 1: 1일 평균과 같다가 넘어 마감한 다음 봉의 시작 값에 모두 사고, 산 값에서 5% 내려온 값에 모두 판다(수수료 0)', () => {
  const bars = [
    ...HEAD,
    bar(1, 110, 110, 109, 110), // 평균과 같다 → 사지 않는다
    bar(2, 110, 113, 110, 112), // 앞 봉은 평균과 같았고 이 봉은 넘어 마감
    bar(3, 112, 120, 112, 118), // 시작 값 112에 산다. 손절선 106.4
    bar(4, 118, 119, 107, 108), // 고점 120에서 10% 내려와도 손절선 위면 팔지 않는다
    bar(5, 108, 121, 105, 109), // 손절선에 닿은 값에 판다
    bar(6, 109, 109, 108, 109) // 여전히 평균 아래 → 다시 사지 않는다
  ];
  const r = runBacktest(bars, P, { ...FREE, days: UP });
  assert.equal(r.trades.length, 1);
  const [t] = r.trades;
  assert.deepEqual([t.entryT, t.entryPrice, t.exitT, t.open, r.orders], [D0 + 3 * BAR, 112, D0 + 5 * BAR, false, 2]);
  near(t.exitPrice, 106.4, 1e-9);
  near(t.pnl, -5000, 1e-3);
  assert.deepEqual([r.cycles, r.winRate, r.avgWin, r.payoff], [1, 0, null, null]);
  near(r.avgLoss, -0.05, 1e-6);
  near(r.finalEquity, 100000 + t.pnl, 1e-6);
});

test('손 계산 2: 수수료 0.05%·체결 차이 0.05%, 손절선 아래에서 시작한 봉은 그 시작 값에 판다. 번 돈 다시 투자', () => {
  const bars = [...HEAD, bar(1, 110, 112, 110, 112), bar(2, 112, 112, 112, 112), bar(3, 100, 101, 99, 100), ...flat(4, 6, 100)];
  const r = runBacktest(bars, P, { feeRate: 0.0005, slippage: 0.0005, days: UP });
  const order = Math.floor(100000 / 1.0005);
  const qty = Math.floor((order / (112 * 1.0005)) * 1e8) / 1e8;
  near(r.trades[0].pnl, qty * 100 * 0.9995 * 0.9995 - order * 1.0005, 1e-6);
  assert.deepEqual([r.trades[0].exitT, r.winRate], [D0 + 3 * BAR, 0]);
  near(r.avgLoss, r.trades[0].pnlPct, 1e-12);
  // 101에 머무는 동안 1일 평균이 내려와, 112였던 2번 봉이 빠지는 98번 봉에서 평균(100.97)을 넘는다: 잃은 만큼 적은 돈으로 산다. 다시 투자를 끄면 그대로
  const more = [...bars, ...flat(6, 101, 101), bar(101, 101, 103, 101, 103)];
  const all = days([...Array(24).fill(100), 110, 101.5], D0 + DAY);
  const gain = (reinvest) => { const { trades: t } = runBacktest(more, P, { ...FREE, days: all, reinvest }); assert.equal(t[1].entryT, D0 + 99 * BAR); return [t.length, t[1].open, t[1].pnl]; };
  near(gain(false)[2], (100000 / 101) * 2, 1e-3);
  near(gain(true)[2], ((100000 / 112 * 100) / 101) * 2, 0.02); // 112에 사서 100에 팔고 남은 돈
  assert.deepEqual(gain(true).slice(0, 2), [2, true]);
});

test('이탈 신호: 이익이어도 하루 봉이 마감된 다음 봉의 시작 값에 모두 판다. 신호 중에는 사지 않고, 풀린 뒤 다시 눌렸다 넘으면 산다', () => {
  const all = days([...Array(23).fill(100), 101, 110, 90, 120], D0 + 2 * DAY);
  const up = (from, to, a, step) => Array.from({ length: to - from }, (_, k) => bar(from + k, a + k * step, a + (k + 1) * step, a + k * step, a + (k + 1) * step));
  const dip = (i, a) => [bar(i, a, a, 110, 110), bar(i + 1, 110, 120, 110, 120)];
  const bars = [...HEAD, ...up(1, 150, 110, 0.05), ...dip(150, 117), ...up(152, 195, 118, 0.05), ...dip(195, 120), bar(197, 120, 121, 120, 121)];
  const r = runBacktest(bars, P, { ...FREE, days: all });
  assert.deepEqual([r.signals, r.orders, r.trades.length], [1, 3, 2]);
  const [a, b] = r.trades;
  assert.deepEqual([a.entryT, a.exitT, a.open, b.entryT, b.open], [D0 + 2 * BAR, D0 + 96 * BAR, false, D0 + 197 * BAR, true]);
  near(a.exitPrice, 114.75, 1e-9);
  assert.ok(a.pnl > 0);
});

test('승률·평균 이익과 손실·손익비: 평균 이익 ÷ 평균 손실', () => {
  // 112에 사서 손절선에 팔고(−5%), 다시 112에 사서 이탈 신호가 뜬 아침 123.2에 판다(+10%)
  const bars = [...HEAD, bar(1, 110, 112, 110, 112), bar(2, 112, 112, 100, 105), ...flat(3, 11, 105), bar(11, 105, 112, 105, 112), ...flat(12, 96, 112), bar(96, 123.2, 123.2, 123.2, 123.2)];
  const r = runBacktest(bars, P, { ...FREE, days: days([...Array(24).fill(100), 110, 90], D0 + DAY) });
  assert.deepEqual([r.cycles, r.winRate], [2, 0.5]);
  near(r.avgWin, 0.1, 1e-6);
  near(r.avgLoss, -0.05, 1e-6);
  near(r.payoff, 2, 1e-4);
});

test('봉이 비면 봇처럼 건너뛰고, 자료가 모자라면 거래 없이 끝난다', () => {
  // 2번 봉이 없으면 평균을 넘은 1번 봉은 3번 봉이 열릴 때 15분이 지나 있어 쓰지 않는다. 빠진 칸은 1번 종가로 채워 3번 봉도 '막 넘은' 봉이 아니다
  const r = runBacktest([...HEAD, bar(1, 110, 112, 110, 112), bar(3, 112, 112, 112, 112), bar(4, 112, 112, 109, 109), bar(5, 109, 113, 109, 113), bar(6, 113, 113, 113, 113)], P, { ...FREE, days: UP });
  assert.deepEqual([r.orders, r.trades[0].entryT], [1, D0 + 6 * BAR]);
  // 앞 봉의 1일 평균까지 낼 봉(24시간 + 1봉)이 없으면 사지 않는다
  const short = (n) => runBacktest([...flat(-n, 1, 110), bar(1, 110, 112, 110, 112), bar(2, 112, 112, 112, 112)], P, { ...FREE, days: UP }).orders;
  assert.deepEqual([short(95), short(94), short(50)], [1, 0, 0]);
  const none = runBacktest([bar(0, 1, 1, 1, 1)], P, { days: [] });
  assert.deepEqual([none.equity.length, none.totalReturn, none.trades, none.mdd, none.payoff], [0, 0, [], 0, null]);
  assert.equal(runBacktest([], P).equity.length, 0);
  assert.ok(BACKTEST_ASSUMPTIONS.some((t) => /1일 평균까지 눌렸다가 다시 넘어 마감하면 .*모두 매수/.test(t)));
});

test('daysFromBars: 오전 9시(KST) 기준으로 끝난 날만 만든다', () => {
  const bars = Array.from({ length: 96 + 10 }, (_, i) => bar(i, i, i + 2, i - 1, i + 1));
  const out = daysFromBars(bars);
  assert.deepEqual(out, [{ t: D0, o: 0, h: 97, l: -1, c: 96 }]);
  assert.equal(daysFromBars(bars.slice(0, 96)).length, 1);
  assert.equal(daysFromBars(bars.slice(0, 95)).length, 0);
});

test('같은 봉을 실제 봇(모의)에 넣으면 사고판 횟수·시각·남은 보유가 백테스트와 같다', async () => {
  let sold = 0;
  let exits = 0;
  for (const [first, stopPct] of [[2, 2], [4, 2], [23, 1], [47, 1], [58, 3], [71, 5]]) {
    // 정해진 난수로 만든 34일치. 앞 22일은 평균 계산용
    let seed = first;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };
    let c = 1000000;
    const bars = Array.from({ length: 96 * 34 }, (_, i) => {
      const o = c;
      c = o * (1 + rnd() * 0.018 + 0.0002);
      return { t: D0 + i * BAR, o, h: Math.max(o, c), l: Math.min(o, c), c };
    });
    const all = daysFromBars(bars);
    const params = { budgetKrw: 1000000, stopPct };
    const from = D0 + 22 * DAY;
    const r = runBacktest(bars, params, { from, days: all, slippage: 0 });

    const ctx = { now: from + 6000, price: bars[96 * 22].o };
    const settings = oneSlotSettings();
    Object.assign(settings.slots[0].params.infinite, params);
    settings.slots[0].reinvest = true;
    Object.assign(settings.account, { maxLossPct: 90, dailyMaxOrders: 500 });
    const logs = [];
    const m = new BotManager({
      mode: 'paper', now: () => ctx.now, saveDebounceMs: 0, load: () => null, save: () => {},
      broker: new PaperBroker({ getPrice: () => ctx.price, initialKrw: 1e8, now: () => ctx.now, load: () => null, save: () => {}, slippage: 0 }),
      getPrice: () => ctx.price, getAccountSettings: () => settings.account,
      getCandles: async (unit) => (unit === 'days' ? [...all, { ...all[all.length - 1], t: D0 + 34 * DAY }] : bars).filter((b) => b.t <= ctx.now).slice(-200)
    });
    m.addEventListener('log', (e) => logs.push(e.detail));
    m.sync(settings.slots);
    await m.start('s1');
    for (const b of bars.slice(96 * 22 + 1)) {
      ctx.now = b.t + 6000;
      ctx.price = b.o;
      m.heartbeat();
      await settle(m);
      // 백테스트의 가정대로 가장 낮은 값을 본다. 손절선에 닿으면 그 값에 체결된 것으로 맞춘다
      const st = m.get('s1').state;
      const line = st.position ? m.get('s1').sellLine.line : 0;
      ctx.now += 2000;
      ctx.price = line > 0 && b.l <= line ? Math.min(b.o, line) : b.l;
      m.onPrice('KRW-BTC');
      await settle(m);
    }
    const n = (kind) => logs.filter((l) => l.kind === kind).length;
    const st = m.get('s1').state;
    assert.ok(r.cycles >= 3, `볼 만한 예여야 한다(사이클 ${r.cycles}, 신호 ${r.signals})`);
    assert.deepEqual([n('sell'), n('buy') + n('sell'), st.cycle.no], [r.cycles, r.orders, r.cycles + 1]);
    assert.deepEqual(logs.filter((l) => l.kind === 'sell').map((l) => Math.floor(l.at / BAR) * BAR), r.trades.filter((t) => !t.open).map((t) => t.exitT));
    assert.ok(logs.filter((l) => l.kind === 'sell').every((l) => l.stop || l.exit));
    exits += logs.filter((l) => l.exit).length;
    sold += r.cycles;
    const gain = r.trades.filter((t) => !t.open).reduce((a, t) => a + t.pnl, 0);
    near(st.realizedPnl, gain, 20 * r.cycles);
    const open = r.trades.find((t) => t.open);
    assert.equal(!!st.position, !!open);
    if (open) near(st.position.enteredAt - 6000, open.entryT, 0);
  }
  assert.ok(sold >= 30 && exits >= 3, `매도 ${sold}번 · 이탈 ${exits}번`);
});
