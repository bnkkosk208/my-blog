// 두 전략의 백테스트(순수 함수): 마감된 1시간 봉 배열을 받아 실시간과 같은 규칙·같은 선으로 돌린다
import { STRATEGIES, RANGE_BARS, hourlyRange, dailyTrend, buyLine, halfLine, trailLine } from './strategies.js';
import { DAY_MS, dayStartUtc } from './candles.js';
import { FEE_RATE } from './market-rules.js';

/** 체결 차이(슬리피지) 기본값: 0.05% */
export const DEFAULT_SLIPPAGE = 0.0005;
const HOUR_MS = 60 * 60 * 1000;

// 백테스트 체결 가정(화면에 그대로 표시)
export const TREND_ASSUMPTIONS = [
  '일봉이 마감된 뒤(오전 9시) 첫 1시간 봉의 시작 값에 체결',
  '그때 가진 돈 전부로 삼(번 돈도 다시 투자). 실제 봇은 정한 한도 안에서만 삼',
  '최소 주문 금액·전체 손실 한도·하루 횟수 제한은 넣지 않음'
];
export const BACKTEST_ASSUMPTIONS = [
  '값이 선에 닿으면 그 선에서 체결(봉이 이미 선을 지나 시작하면 그 봉의 시작 값)',
  '한 봉에서 매수와 매도가 겹치면 매수만 한 것으로 봄',
  '1회분 = 그때 가진 돈 ÷ 횟수(번 돈도 다시 투자). 실제 봇은 정한 한도 안에서만 삼',
  '최소 주문 금액·전체 손실 한도·하루 횟수 제한은 넣지 않음'
];

/** 1시간 봉에서 일봉(09:00 KST = UTC 0시 시작)을 만든다. 하루의 마지막 1시간 봉까지 있는 날만 */
export function daysFromHours(hours) {
  const out = [];
  let cur = null;
  for (const b of hours) {
    const t = dayStartUtc(b.t);
    if (!cur || cur.t !== t) cur = { t, o: b.o, h: b.h, l: b.l, c: b.c };
    else {
      cur.h = Math.max(cur.h, b.h);
      cur.l = Math.min(cur.l, b.l);
      cur.c = b.c;
    }
    if (b.t + HOUR_MS === t + DAY_MS) out.push(cur);
  }
  return out;
}

/** 각 1시간 봉이 마감된 때의 추세(위=true). 그때까지 마감된 일봉만 본다 */
function trendAtClose(hours, days, maDays) {
  const up = new Array(hours.length).fill(null);
  let k = -1;
  let cur = null;
  for (let i = 0; i < hours.length; i++) {
    const closeAt = hours[i].t + HOUR_MS;
    let moved = false;
    while (k + 1 < days.length && days[k + 1].t + DAY_MS <= closeAt) { k += 1; moved = true; }
    if (moved) cur = dailyTrend(days, maDays, k);
    up[i] = cur ? cur.up : null;
  }
  return up;
}

/**
 * @param {Array<{t,o,h,l,c}>} hours 과거→최신, 마감된 1시간 봉
 * @param {'trend'|'pullback'} strategyId
 * @param {object} params maDays, pullback은 gapMult·splits도(budgetKrw는 쓰지 않는다)
 * @param {object} [opts]
 * @param {number} [opts.initialKrw]
 * @param {number} [opts.feeRate] @param {number} [opts.slippage]
 * @param {Array} [opts.days] 마감된 일봉. 주면 추세를 이것으로 본다(1시간 봉이 짧아도 됨). 없으면 1시간 봉으로 만든다
 * @param {number} [opts.startIndex] 시험을 시작할 봉. 없으면 추세와 간격을 알 수 있는 첫 봉
 */
export function runBacktest(hours, strategyId, params = {}, opts = {}) {
  if (!Object.hasOwn(STRATEGIES, strategyId)) throw new Error(`알 수 없는 전략: ${strategyId}`);
  const follow = strategyId === 'trend';
  const { maDays, gapMult, splits: N } = { ...STRATEGIES[strategyId].defaults, ...params };
  const initialKrw = opts.initialKrw ?? 1000000;
  const F = opts.feeRate ?? FEE_RATE;
  const SL = opts.slippage ?? DEFAULT_SLIPPAGE;
  const n = hours.length;
  const up = trendAtClose(hours, opts.days || daysFromHours(hours), maDays);
  let s0 = opts.startIndex;
  if (s0 == null) {
    s0 = follow ? 1 : RANGE_BARS;
    while (s0 < n && up[s0 - 1] === null) s0 += 1;
  }
  s0 = Math.min(Math.max(1, s0), n);

  // 돈은 처음 가진 돈을 1로 두고 계산한다
  let cash = 1;
  let q = 0;
  let cost = 0;
  let count = 0;
  let last = 0;
  let stage = 1;
  let peak = 0;
  let unit = 0;
  let ref = s0 < n ? hours[s0].o : 0;
  // 고점의 시작: 눌림은 처음 돈, 추세는 첫 봉의 평가액(각 참조 구현과 같음)
  let top = follow ? 0 : 1;
  let mdd = 0;
  let wins = 0;
  let exposure = 0;
  let cycle = null;
  const trades = [];
  const equity = [];

  const buy = (i, p, a) => {
    q += a * (1 - F) / (p * (1 + SL));
    cost += a;
    cash -= a;
    last = p;
    count += 1;
    cycle.spent += a;
    cycle.buys += 1;
  };

  const mark = (b) => {
    const e = cash + q * b.c;
    top = Math.max(top, e);
    mdd = Math.max(mdd, 1 - e / top);
    exposure += (q * b.c) / e;
    equity.push(e * initialKrw);
  };
  const closeCycle = (b, exit) => {
    cash += q * exit * (1 - SL) * (1 - F);
    q = 0;
    cost = 0;
    stage = 1;
    ref = b.c;
    const pnl = cash - cycle.cash0;
    if (pnl > 0) wins += 1;
    trades.push({ entryT: cycle.t, entryPrice: cycle.price, buys: cycle.buys, exitT: b.t, exitPrice: exit * (1 - SL), pnl: pnl * initialKrw, pnlPct: pnl / cycle.spent, open: false });
    cycle = null;
  };

  for (let i = s0; i < n; i++) {
    const b = hours[i];
    if (follow) {
      if (up[i - 1] === true && !cycle) {
        cycle = { t: b.t, price: b.o * (1 + SL), cash0: cash, spent: 0, buys: 0 };
        buy(i, b.o, cash);
      } else if (up[i - 1] !== true && cycle) closeCycle(b, b.o);
      mark(b);
      continue;
    }
    const gap = hourlyRange(hours, i - 1) * gapMult;
    if (q > 0) {
      const avg = cost / q;
      let exit = 0;
      if (up[i - 1] !== true) exit = b.o;
      else if (stage === 2) {
        const tl = trailLine(peak, gap, avg);
        if (b.l <= tl) exit = Math.min(b.o, tl);
        else peak = Math.max(peak, b.h);
      } else {
        let bought = false;
        while (count < N && b.l <= buyLine(last, gap)) {
          buy(i, Math.min(b.o, buyLine(last, gap)), Math.min(unit, cash));
          bought = true;
        }
        if (!bought && b.h >= halfLine(avg, gap)) {
          const p = Math.max(b.o, halfLine(avg, gap));
          cash += (q / 2) * p * (1 - SL) * (1 - F);
          q /= 2;
          cost /= 2;
          stage = 2;
          peak = p;
        }
      }
      if (exit > 0) closeCycle(b, exit);
    } else if (up[i - 1] === true) {
      const line = buyLine(ref, gap);
      if (gap > 0 && b.l <= line) {
        const p = Math.min(b.o, line);
        cycle = { t: b.t, price: p * (1 + SL), cash0: cash, spent: 0, buys: 0 };
        unit = cash / N;
        count = 0;
        stage = 1;
        buy(i, p, unit);
      } else ref = Math.max(ref, b.h);
    } else ref = b.c;
    mark(b);
  }

  const end = n ? hours[n - 1].c : 0;
  const final = cash + q * end;
  if (cycle) {
    const pnl = final - cycle.cash0;
    trades.push({ entryT: cycle.t, entryPrice: cycle.price, buys: cycle.buys, exitT: null, exitPrice: end, pnl: pnl * initialKrw, pnlPct: pnl / cycle.spent, open: true });
  }
  const bars = equity.length;
  const closed = trades.filter((t) => !t.open).length;
  return {
    initialKrw,
    finalEquity: final * initialKrw,
    totalReturn: final - 1,
    tradeCount: closed,
    wins,
    winRate: closed ? wins / closed : null,
    mdd,
    exposure: bars ? exposure / bars : 0,
    buyHoldReturn: bars ? ((1 - F) * (1 - F) * (1 - SL)) / (1 + SL) * end / hours[s0].o - 1 : 0,
    trades,
    equity,
    from: bars ? hours[s0].t : null,
    to: bars ? hours[n - 1].t : null,
    assumptions: follow ? TREND_ASSUMPTIONS : BACKTEST_ASSUMPTIONS
  };
}
