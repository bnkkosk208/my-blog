// 15분봉 백테스트(순수 함수): 봇과 같은 판단 함수(evaluate)와 같은 장부 계산(mergeBuy)으로 지난 봉을 다시 돌린다
import { evaluate, reinvestedParams, totalPlan, totalParams, cyclePlan, freshCycle, lastBarStart, STRATEGIES, BAR_MS, HIGH_MS, MA_DAYS } from './strategies.js';
import { mergeBuy } from './bot.js';
import { DAY_MS, dayStartUtc } from './candles.js';
import { FEE_RATE, floor8 } from './market-rules.js';

/** 체결 차이(슬리피지) 기본값: 0.05% */
export const DEFAULT_SLIPPAGE = 0.0005;

// 백테스트 체결 가정(화면에 그대로 표시)
export const BACKTEST_ASSUMPTIONS = [
  '15분봉이 24시간 최고가를 넘어 마감하면 바로 다음 봉의 시작 값에 쓸 돈을 모두 매수',
  '고점 대비 매도는 봉마다 가장 낮은 값이 매도선에 닿았는지 먼저 보고 매도선 값에 체결(이미 매도선 아래에서 시작한 봉이면 그 시작 값), 그다음에 고점을 올림',
  '급락 때는 매도선보다 더 낮은 값에 팔릴 수 있음. 직접 사고판 것은 없는 것으로 봄',
  '전체 손실 한도와 하루 횟수 제한은 넣지 않음'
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
 * @param {object} params budgetKrw·trailPct
 * @param {object} [opts]
 * @param {number} [opts.feeRate] @param {number} [opts.slippage]
 * @param {boolean} [opts.reinvest] 번 돈 다시 투자(새 사이클의 쓸 돈에 손익을 더한다)
 * @param {boolean} [opts.total] 총자산으로 자동: budgetKrw를 처음 총자산으로 보고 사이클마다 쓸 돈을 다시 정한다
 * @param {{maxOrderKrw?:number, maxMarketKrw?:number}} [opts.caps] total일 때의 한도
 * @param {Array} [opts.days] 마감된 하루 봉. 없으면 15분봉으로 만든다
 * @param {number} [opts.from] 이 시각의 봉부터 시험. 없으면 평균을 낼 수 있는 첫 봉부터
 */
export function runBacktest(bars, params = {}, { feeRate = FEE_RATE, slippage = DEFAULT_SLIPPAGE, reinvest = true, total = false, caps = {}, days = null, from = 0 } = {}) {
  const p0 = { ...STRATEGIES.infinite.defaults, ...params };
  const allDays = days || daysFromBars(bars);
  const known = []; // 지금까지 마감된 하루 봉만
  let dayAt = 0;
  const learnDays = (now) => {
    while (dayAt < allDays.length && allDays[dayAt].t + DAY_MS <= now) known.push(allDays[dayAt++]);
  };
  let start = 1;
  for (; start < bars.length; start += 1) {
    learnDays(bars[start].t);
    if (bars[start].t >= from && known.length >= MA_DAYS) break;
  }

  let position = null;
  let cycle = freshCycle();
  let signal = null;
  let gain = 0; // 판 손익 합계
  let bought = null; // 이번 사이클 { t, price }
  let peak = p0.budgetKrw;
  let mdd = 0;
  let exposure = 0;
  let orders = 0;
  let signals = 0;
  let longest = 0;
  const equity = [];
  const trades = [];
  const live = () => (total ? totalParams(p0, totalPlan({ total: Math.max(0, p0.budgetKrw + gain), trailPct: p0.trailPct, ...caps, feeRate })) : reinvest ? reinvestedParams(p0, gain, {}, feeRate) : p0);

  /** 그 시각·그 값에서 봇이 하는 판단. seen: 봇이 보는 것과 같은, 그때까지 마감된 봉(24시간 앞까지) */
  const decide = (now, price, seen) => {
    const r = evaluate('infinite', { days: known, bars: seen, price, now, position, cycle, signal, params: live(), feeRate });
    if (r.signal?.on && !signal?.on) signals += 1;
    signal = r.signal;
    if (position) cycle.high = r.indicators.high;
    // 돈이 모자라면 봇도 매수에서 그만둔다(bot.js planCycle)
    return r.action === 'buy' && r.indicators.wait === 'poor' ? { ...r, action: 'hold' } : r;
  };
  const buy = (r, at, open) => {
    const price = open * (1 + slippage);
    cycle = { ...cycle, ...cyclePlan(live()), boughtAt: at, lastBar: r.bar };
    bought = { t: at, price };
    position = mergeBuy(null, { price, qty: floor8(r.amount / price), krw: r.amount, fee: r.amount * feeRate }, at, '');
    orders += 1;
  };
  const sell = (now, raw) => {
    const price = raw * (1 - slippage);
    const pnl = position.qty * price * (1 - feeRate) - position.cost;
    gain += pnl;
    trades.push({ entryT: bought.t, entryPrice: bought.price, exitT: now, exitPrice: price, pnl, pnlPct: pnl / position.cost, open: false });
    longest = Math.max(longest, now - bought.t);
    cycle = { ...freshCycle(), no: cycle.no + 1, lastBar: Math.max(cycle.lastBar, lastBarStart(now)) };
    position = null;
    bought = null;
    orders += 1;
  };

  // [시작]은 첫 봉이 열릴 때 누른 것으로 본다: 그 봉이 마감된 뒤부터 산다
  if (start < bars.length) cycle.lastBar = lastBarStart(bars[start].t);
  let first = 0; // 봇이 보는 가장 앞 봉: 판단하는 봉의 24시간 앞까지 닿게
  for (let i = start; i < bars.length; i += 1) {
    const b = bars[i];
    learnDays(b.t);
    while (first + 1 < i && bars[first + 1].t <= b.t - BAR_MS - HIGH_MS) first += 1;
    const r = decide(b.t, b.o, bars.slice(first, i));
    if (r.action === 'sell') sell(b.t, b.o);
    else if (r.action === 'buy') buy(r, b.t, b.o);
    // 봉 안에서는 매도선을 먼저 본다(이 봉의 고가는 다음 봉을 판단할 때 고점에 들어간다)
    if (position) {
      const low = decide(b.t, b.l, []);
      if (low.action === 'sell') sell(b.t, low.indicators.trailLine);
    }
    const value = position ? position.qty * b.c : 0;
    const e = p0.budgetKrw + gain - (position?.cost || 0) + value;
    peak = Math.max(peak, e);
    mdd = Math.max(mdd, 1 - e / peak);
    exposure += value / e;
    equity.push(e);
  }

  const n = equity.length;
  const last = bars[bars.length - 1];
  const finalEquity = n ? equity[n - 1] : p0.budgetKrw;
  const done = trades.length;
  const avg = (list) => (list.length ? list.reduce((a, t) => a + t.pnlPct, 0) / list.length : null);
  const wins = trades.filter((t) => t.pnl > 0);
  const avgWin = avg(wins);
  const avgLoss = avg(trades.filter((t) => t.pnl <= 0));
  if (position) {
    const pnl = position.qty * last.c - position.cost;
    trades.push({ entryT: bought.t, entryPrice: bought.price, exitT: last.t + BAR_MS, exitPrice: last.c, pnl, pnlPct: pnl / position.cost, open: true });
    longest = Math.max(longest, last.t + BAR_MS - bought.t);
  }
  return {
    from: n ? bars[start].t : 0,
    to: n ? last.t + BAR_MS : 0,
    initialKrw: p0.budgetKrw,
    finalEquity,
    totalReturn: finalEquity / p0.budgetKrw - 1,
    buyHoldReturn: n ? last.c / bars[start].o - 1 : 0,
    mdd,
    cycles: done,
    winRate: done ? wins.length / done : null,
    avgWin,
    avgLoss,
    payoff: avgWin != null && avgLoss < 0 ? avgWin / -avgLoss : null, // 손익비
    orders,
    signals,
    longestMs: longest,
    exposure: n ? exposure / n : 0,
    equity,
    trades,
    assumptions: BACKTEST_ASSUMPTIONS
  };
}
