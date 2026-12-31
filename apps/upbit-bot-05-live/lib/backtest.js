// 15분봉 백테스트(순수 함수): 봇과 같은 판단 함수(checkDay·decide·reviewHold)와 같은 장부 계산(openPosition)으로 지난 봉을 다시 돌린다
import { BAR_MS, checkDay, decide, endDay, freshDay, nextReviewAt, reviewHold, rollDay, sellKind, stopLine, buyPlan, splitDays } from './strategies.js';
import { openPosition } from './bot.js';
import { DAY_MS, dayStartUtc } from './candles.js';
import { FEE_RATE, floor8 } from './market-rules.js';

/** 체결 차이(슬리피지) 기본값: 0.05% */
export const DEFAULT_SLIPPAGE = 0.0005;

// 백테스트 체결 가정(화면에 그대로 표시)
export const BACKTEST_ASSUMPTIONS = [
  '목표가에 닿은 15분봉에서 목표가에 매수(이미 목표가 위에서 시작한 봉이면 그 시작 값)',
  '손절은 산 봉에서는 종가로, 다음 봉부터는 가장 낮은 값으로 보고 손절선에 체결(이미 아래에서 시작한 봉이면 그 시작 값)',
  '오전 9시마다 지난 하루의 시가·종가로 판단: 수수료를 빼고 이익이고 그 하루도 올랐으면 하루 더 들고 가고, 아니면 그날 마지막 15분봉의 종가에 매도',
  '한 종목에 모든 돈을 넣은 것으로 계산(실제 봇은 돈을 넷으로 나눔)',
  '급락 때는 손절선보다 더 낮은 값에 팔릴 수 있음. 전체 손실 한도와 [바로 매수], 직접 판 것은 넣지 않음'
];

/** 15분봉에서 하루 봉(09:00 KST = UTC 0시 시작)을 만든다. 끝난 날만 */
export function daysFromBars(bars) {
  const out = [];
  let cur = null;
  for (const b of bars) {
    const t = dayStartUtc(b.t);
    if (!cur || cur.t !== t) {
      if (cur) out.push(cur);
      cur = { t, o: b.o, h: b.h, l: b.l, c: b.c };
    } else {
      cur.h = Math.max(cur.h, b.h);
      cur.l = Math.min(cur.l, b.l);
      cur.c = b.c;
    }
  }
  const last = bars[bars.length - 1];
  if (cur && last.t + BAR_MS >= cur.t + DAY_MS) out.push(cur);
  return out;
}

/**
 * @param {Array<{t,o,h,l,c}>} bars 과거→최신, 마감된 15분봉
 * @param {object} [opts]
 * @param {number} [opts.initialKrw] 처음 돈. 매수마다 지금 돈을 모두 쓴다
 * @param {number} [opts.feeRate] @param {number} [opts.slippage]
 * @param {Array} [opts.days] 마감된 하루 봉. 없으면 15분봉으로 만든다
 * @param {number} [opts.from] 이 시각이 든 날부터 시험. 하루 중간에 시작하는 첫날은 시가를 몰라 뺀다
 */
export function runBacktest(bars, { initialKrw = 100000, feeRate = FEE_RATE, slippage = DEFAULT_SLIPPAGE, days = null, from = 0 } = {}) {
  const allDays = days || daysFromBars(bars);
  const equity = [];
  const trades = [];
  let krw = initialKrw;
  let position = null;
  let day = freshDay();
  let first = null; // 시험에 넣은 첫 봉
  let peak = initialKrw;
  let mdd = 0;
  let exposure = 0;
  let known = 0; // 이 하루보다 앞의 하루 봉 수

  const buy = (at, raw) => {
    const price = raw * (1 + slippage);
    const { ok, order } = buyPlan({ share: krw, feeRate });
    day = endDay(day, ok ? 'bought' : 'poor');
    if (ok) position = openPosition({ price, qty: floor8(order / price), krw: order, fee: order * feeRate }, at, '');
  };
  const sell = (at, raw, kind) => {
    const price = raw * (1 - slippage);
    const pnl = position.qty * price * (1 - feeRate) - position.cost;
    krw += pnl;
    trades.push({ entryT: position.enteredAt, entryPrice: position.avgPrice, exitT: at, exitPrice: price, pnl, pnlPct: pnl / position.cost, kind, open: false });
    position = null;
    if (kind === 'stop') day = endDay(day, 'stop');
  };

  for (let i = 0; i < bars.length; i += 1) {
    const b = bars[i];
    const next = rollDay(day, b.t);
    if (next.day !== day.day) {
      // 새 날의 첫 봉이 열릴 때 확인한다. 이때 오늘 고가는 시가뿐이다
      while (known < allDays.length && allDays[known].t < next.day) known += 1;
      const list = allDays.slice(Math.max(0, known - 30), known);
      const started = i > 0 || b.t === next.day;
      day = started && b.t + BAR_MS > from ? checkDay(next, { days: splitDays(list, next.day).days, today: { t: next.day, o: b.o, h: b.o }, price: b.o }) : next;
    } else day = next;
    if (!first) {
      if (!day.close) continue; // 20일 평균을 낼 수 있는 날부터
      first = b;
    }
    if (position) {
      const line = stopLine(position.avgPrice);
      if (decide({ day, now: b.t, price: b.l, position }).kind === 'stop') sell(b.t, Math.min(line, b.o), 'stop');
    } else if (decide({ day, now: b.t, price: b.h }).action === 'buy') {
      buy(b.t, Math.max(day.target, b.o));
      if (sellKind({ position, price: b.c }) === 'stop') sell(b.t, stopLine(position.avgPrice), 'stop');
    }
    // 그날의 마지막 봉이면 9시 판단: 끝난 하루 봉으로 정하고, 팔기이면 종가에 판다
    const nextT = i + 1 === bars.length ? b.t + BAR_MS : bars[i + 1].t;
    if (position && nextT >= nextReviewAt(position)) {
      const ended = [...allDays.slice(known, known + 30).filter((d) => d.t < dayStartUtc(nextT)), { t: dayStartUtc(nextT) }];
      const r = reviewHold({ position, days: ended, now: nextT, feeRate });
      if (r.action === 'keep') position.kept = r.day;
      else sell(b.t + BAR_MS, b.c, 'day');
    }
    const value = position ? position.qty * b.c - position.cost : 0;
    const e = krw + value;
    peak = Math.max(peak, e);
    mdd = Math.max(mdd, 1 - e / peak);
    if (position) exposure += 1;
    equity.push(e);
  }

  const n = equity.length;
  const last = bars[bars.length - 1];
  const done = trades.length;
  const avg = (list) => (list.length ? list.reduce((a, t) => a + t.pnlPct, 0) / list.length : null);
  const wins = trades.filter((t) => t.pnl > 0);
  const avgWin = avg(wins);
  const avgLoss = avg(trades.filter((t) => t.pnl <= 0));
  if (position) {
    const pnl = position.qty * last.c - position.cost;
    trades.push({ entryT: position.enteredAt, entryPrice: position.avgPrice, exitT: last.t + BAR_MS, exitPrice: last.c, pnl, pnlPct: pnl / position.cost, kind: '', open: true });
  }
  const finalEquity = n ? equity[n - 1] : initialKrw;
  return {
    from: n ? first.t : 0,
    to: n ? last.t + BAR_MS : 0,
    initialKrw,
    finalEquity,
    totalReturn: finalEquity / initialKrw - 1,
    buyHoldReturn: n ? last.c / first.o - 1 : 0,
    mdd,
    cycles: done,
    stops: trades.filter((t) => t.kind === 'stop').length,
    winRate: done ? wins.length / done : null,
    avgWin,
    avgLoss,
    payoff: avgWin != null && avgLoss < 0 ? avgWin / -avgLoss : null, // 손익비
    orders: done * 2 + (position ? 1 : 0),
    longestMs: trades.reduce((a, t) => Math.max(a, t.exitT - t.entryT), 0),
    exposure: n ? exposure / n : 0,
    equity,
    trades,
    assumptions: BACKTEST_ASSUMPTIONS
  };
}
