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
const P = { budgetKrw: 100000, splits: 10, takePct: 5, dropPct: 2, maDays: 5 }; // 1만 → 2만 → 6만 → 1만 원
const FREE = { feeRate: 0, slippage: 0 };

test('손 계산 1: 첫 매수 뒤 간격 아래로 마감할 때만 2배를 더 사고, 익절하면 다음 15분봉부터 새 사이클(수수료 0)', () => {
  // 하루 봉 종가 100·100·100·100·110 → 평균 102, 위로 마감
  const bars = [
    bar(-1, 110, 110, 110, 110),
    bar(0, 110, 110, 110, 110), // 시작한 봉: 사지 않는다
    bar(1, 110, 112, 106, 107), // 시작 값 110에 10,000원. 종가 107 < 110 × 0.98 = 107.8
    bar(2, 107, 108, 105, 106), // 시작 값 107에 20,000원 → 평균 107.98, 추가 매수선 105.82
    bar(3, 106, 107, 105, 105.5), // 앞 봉 종가 106은 추가 매수선 위 → 사지 않는다
    bar(4, 105, 108, 104, 107), // 앞 봉 종가 105.5 < 105.82 → 시작 값 105에 60,000원 → 평균 105.98
    bar(5, 107, 120, 106, 115), // 익절가 111.27에 닿아 판다
    bar(6, 115, 116, 114, 116) // 새 사이클 첫 매수
  ];
  const r = runBacktest(bars, P, { ...FREE, days: days([100, 100, 100, 100, 110]) });
  const avg = 90000 / (10000 / 110 + 20000 / 107 + 60000 / 105);
  near(avg, 105.9754, 1e-3);
  assert.equal(r.trades.length, 2);
  const [t, open] = r.trades;
  assert.deepEqual([t.entryT, t.entryPrice, t.buys, t.exitT, t.open], [bars[2].t, 110, 3, bars[6].t, false]);
  near(t.exitPrice, avg * 1.05, 1e-5);
  near(t.pnl, 4500, 0.01);
  assert.deepEqual([open.entryT, open.entryPrice, open.buys, open.open], [bars[7].t, 115, 1, true]);
  // 번 돈 4,500원을 더해 첫 매수는 10,450원 → 시작 115, 종가 116
  near(r.finalEquity, 104500 + Math.floor((10450 / 115) * 1e8) / 1e8 * 116 - 10450, 0.05);
  assert.deepEqual([r.cycles, r.winRate, r.orders, r.equity.length, r.cuts], [1, 1, 5, 7, 0]);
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

test('이탈 신호: 오전 9시 봉의 시작 값에 손해여도 모두 팔고, 풀리면 새 사이클로 다시 산다', () => {
  // 1일째 위(110), 2일째 아래(90), 3일째 위(120)
  const all = days([100, 100, 100, 100, 110, 90, 120], D0 + 2 * DAY);
  const flat = (from, to, c) => Array.from({ length: to - from }, (_, k) => bar(from + k, c, c, c, c));
  // 첫날 110에 1만, 95로 떨어져 95에 2만·6만 원(평균 96.46이라 더는 안 삼) → 다음 날 9시 봉이 95에 시작한다. 20일 평균 아래여도 추가 매수는 한다
  const first = [bar(-1, 110, 110, 110, 110), bar(0, 110, 110, 110, 110), bar(1, 110, 110, 110, 110), bar(2, 110, 110, 95, 95), ...flat(3, 96, 95)];
  const r = runBacktest([...first, bar(96, 95, 130, 90, 108), ...flat(97, 192, 108), ...flat(192, 195, 109)], P, { ...FREE, days: all });
  const [t, open] = r.trades;
  assert.deepEqual([r.signals, r.cycles, t.buys, t.exitT, t.exitPrice, t.open], [1, 1, 3, D0 + DAY, 95, false]);
  near(t.pnl, (10000 / 110) * 95 - 10000, 1e-4); // 95에 산 8만 원은 본전, 110에 산 1만 원만 손해
  assert.deepEqual([open.entryT, open.buys, open.open], [D0 + 2 * DAY, 1, true], '신호 날에는 평균 위여도 사지 않고, 풀린 날 9시 봉부터 산다');
  // 9시 시작 값이 이미 익절가를 넘었으면 익절 한 번으로 끝난다
  const up = runBacktest([...first, bar(96, 120, 120, 120, 120), bar(97, 120, 120, 120, 120)], P, { ...FREE, days: all });
  assert.deepEqual([up.cycles, up.orders, up.trades[0].exitPrice], [1, 4, 120]);
});

test('쓸 돈을 다 쓰면 더 사지 않고 60분 뒤 봉의 시작 값에 시간 손절한다. 번 돈 다시 투자를 끄면 다음 첫 매수가 그대로다', () => {
  const day = days([100, 100, 100, 100, 110]);
  const fall = [bar(-1, 110, 110, 110, 110), bar(0, 110, 110, 110, 110), bar(1, 110, 110, 106, 106), bar(2, 106, 106, 102, 102), bar(3, 102, 102, 98, 98), ...Array.from({ length: 8 }, (_, i) => bar(4 + i, 98, 98, 98, 98))];
  const r = runBacktest(fall, P, { ...FREE, days: day });
  // 110에 1만, 106에 2만, 102에 6만, 98에 1만 원(4번 봉) → 60분 뒤인 8번 봉
  const pnl = (10000 / 110 + 20000 / 106 + 60000 / 102 + 10000 / 98) * 98 - 100000;
  assert.deepEqual([r.orders, r.trades.length, r.trades[0].buys, r.trades[0].exitT, r.trades[0].exitPrice, r.trades[0].kind, r.cuts], [5, 1, 4, D0 + 8 * BAR, 98, 'cut', 1]);
  near(r.trades[0].pnl, pnl, 1e-3);
  near(r.exposure, (0.1 + 0.3 + 0.9 + 4) / 12, 0.002); // 평가금액으로 재서 조금 다르다
  // 60분 안에 익절가에 닿으면 익절이다
  const up = runBacktest([...fall.slice(0, 8), bar(7, 98, 130, 98, 98)], P, { ...FREE, days: day });
  assert.deepEqual([up.trades[0].kind, up.cuts], ['take', 0]);
  const rise = [bar(-1, 110, 110, 110, 110), bar(0, 110, 110, 110, 110), bar(1, 110, 116, 110, 110), bar(2, 110, 110, 110, 110)];
  const e = (reinvest) => runBacktest([...rise, bar(3, 110, 110, 110, 111)], P, { ...FREE, days: day, reinvest });
  near(e(false).trades[1].pnl, 10000 / 110, 1e-3);
  near(e(true).trades[1].pnl, 10050 / 110, 0.03); // 500원 벌어 첫 매수 10,050원
});

test('봉이 비면 봇처럼 건너뛰고, 자료가 모자라면 거래 없이 끝난다', () => {
  const day = days([100, 100, 100, 100, 110]);
  // 1번 봉이 없으면 0번 봉은 2번 봉이 열릴 때 15분이 지나 있어 쓰지 않는다
  const r = runBacktest([bar(-1, 110, 110, 110, 110), bar(0, 110, 110, 110, 110), bar(2, 110, 110, 110, 110), bar(3, 110, 110, 110, 110)], P, { ...FREE, days: day });
  assert.deepEqual([r.orders, r.trades[0].entryT], [1, D0 + 3 * BAR]);
  const none = runBacktest([bar(0, 1, 1, 1, 1)], P, { days: [] });
  assert.deepEqual([none.equity.length, none.totalReturn, none.trades, none.mdd], [0, 0, [], 0]);
  assert.equal(runBacktest([], P).equity.length, 0);
  assert.ok(BACKTEST_ASSUMPTIONS.some((t) => /평균과 같거나 아래로 마감하면 .*모두 매도/.test(t)));
});

test('daysFromBars: 오전 9시(KST) 기준으로 끝난 날만 만든다', () => {
  const bars = Array.from({ length: 96 + 10 }, (_, i) => bar(i, i, i + 2, i - 1, i + 1));
  const out = daysFromBars(bars);
  assert.deepEqual(out, [{ t: D0, o: 0, h: 97, l: -1, c: 96 }]);
  assert.equal(daysFromBars(bars.slice(0, 96)).length, 1);
  assert.equal(daysFromBars(bars.slice(0, 95)).length, 0);
});

test('같은 봉을 실제 봇(모의)에 넣으면 사고판 횟수·번 돈·남은 보유가 백테스트와 같다(시간 손절 포함)', async () => {
  let cuts = 0;
  for (const [first, takePct, dropPct] of [[44, 2, 2], [7, 1.5, 1], [31, 3, 0.5], [123, 3, 0.5]]) {
    // 정해진 난수로 만든 12일치. 앞 6일은 평균 계산용
    let seed = first;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };
    let c = 1000000;
    const bars = Array.from({ length: 96 * 12 }, (_, i) => {
      const o = c * (1 + rnd() * 0.001);
      c = o * (1 + rnd() * 0.018);
      return { t: D0 + i * BAR, o, h: Math.max(o, c) * (1 + (rnd() + 0.5) * 0.004), l: Math.min(o, c) * 0.998, c };
    });
    const all = daysFromBars(bars);
    const params = { budgetKrw: 1000000, splits: 40, takePct, dropPct, maDays: 5 };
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
    assert.ok(r.cycles >= 3, `볼 만한 예여야 한다(사이클 ${r.cycles}, 신호 ${r.signals})`);
    assert.deepEqual([n('sell'), n('buy') + n('sell'), st.cycle.no], [r.cycles, r.orders, r.cycles + 1]);
    // 봇은 닿은 값(봉의 고가)에 팔고 백테스트는 익절가에 팔아 번 돈은 봇이 조금 많다. 이탈 매도와 시간 손절은 같은 값이다
    assert.deepEqual([logs.filter((l) => l.kind === 'sell' && l.cut).length, logs.filter((l) => l.kind === 'sell' && l.exit).length], [r.cuts, r.exits]);
    cuts += r.cuts;
    const gain = r.trades.filter((t) => !t.open).reduce((a, t) => a + t.pnl, 0);
    assert.ok(st.realizedPnl >= gain && st.realizedPnl - gain < 1000000 * 0.02 * r.cycles, `${st.realizedPnl} / ${gain}`);
    const open = r.trades.find((t) => t.open);
    assert.equal(st.position?.buys || 0, open?.buys || 0);
    if (open) near(st.position.enteredAt - 6000, open.entryT, 0);
  }
  assert.ok(cuts >= 10, `시간 손절 ${cuts}번`);
});
