// 순수 계산. 화면·저장·시각을 모른다. 기준은 정답 계산기(ref05.py)이고 계산 순서도 같게 둔다.
// 봉은 [시, 고, 저, 종], 종목 번호는 0=비트코인, 1=이더리움.
import { SLOTS, commonSlots, toDaily } from './candles.js';

export const RULES_V = 1;
export const FEE = 0.001;
export const MIN_BUY = 5000;
export const REBALANCE_DAYS = 30;
export const LAST_BUY_SLOT = 93; // 8:30부터는 사지 않는다
export const STOP = 0.95;
const COINS = [0, 1];

/** 최근 n일 종가의 평균 */
export function average(daily, n) {
  let sum = 0;
  for (let i = daily.length - n; i < daily.length; i++) sum += daily[i][3];
  return sum / n;
}

/** 맨 끝 날을 뺀 앞 10일의 최고 종가 */
function highBeforeLast(daily) {
  return Math.max(...daily.slice(-11, -1).map((b) => b[3]));
}

/** 몫의 평가금액 = 현금 + 수량×값 */
export function valueOf(part, prices) {
  return part ? part.cash + (part.qty[0] * prices[0] + part.qty[1] * prices[1]) : 0;
}

export function createState(startKrw, withTrend) {
  return {
    days: 0, // 시작 뒤 계산한 날 수
    swing: { cash: withTrend ? startKrw / 2 : startKrw, qty: [0, 0], paid: [0, 0] },
    trend: withTrend ? { cash: startKrw / 2, qty: [0, 0], lock: [false, false] } : null,
  };
}

/**
 * 하루를 계산한다. 하루가 덜 끝났으면 받은 칸까지만.
 * ctx.hist: 종목마다 어제까지의 하루 봉(50개 이상), ctx.bars: 종목마다 오늘 15분봉(같은 개수)
 * 받은 state는 바꾸지 않고 새로 만들어 돌려준다.
 */
export function runDay(state, { hist, bars }) {
  const next = structuredClone(state);
  const { swing, trend } = next;
  const d = state.days;
  const log = [];
  const add = (slot, part, k, act, value) => log.push([d, slot, part, k, act, value]);
  const open = COINS.map((k) => bars[k][0][0]);
  const prev = COINS.map((k) => hist[k].at(-1));

  // 1) 9시 단타 매도: 비용을 빼도 이익이고 어제 올랐을 때만 하루 더 든다
  for (const k of COINS) {
    if (!(swing.qty[k] > 0)) continue;
    const c = prev[k][3];
    if (c * (1 - FEE) ** 2 > swing.paid[k] && c > prev[k][0]) continue;
    swing.cash += swing.qty[k] * open[k] * (1 - FEE);
    swing.qty[k] = 0;
    add(0, '단타', k, '9시매도', open[k]);
  }

  if (trend) {
    // 2) 추세 정리
    const above50 = COINS.map((k) => prev[k][3] > average(hist[k], 50));
    const avg10 = COINS.map((k) => average(hist[k], 10));
    for (const k of COINS) {
      if (!above50[k]) trend.lock[k] = false;
      if (trend.qty[k] > 0 && (!above50[k] || prev[k][3] < avg10[k])) {
        trend.cash += trend.qty[k] * open[k] * (1 - FEE);
        trend.qty[k] = 0;
        trend.lock[k] = above50[k];
        add(0, '추세', k, '정리', open[k]);
      }
    }
    // 3) 30일마다 반반 맞추기. 남는 현금만 옮긴다(+면 단타 → 추세)
    if (d > 0 && d % REBALANCE_DAYS === 0) {
      const half = (valueOf(swing, open) - valueOf(trend, open)) / 2;
      const x = half > 0 ? Math.min(half, swing.cash) : -Math.min(-half, trend.cash);
      swing.cash -= x;
      trend.cash += x;
      add(0, '반반', -1, '옮김', x);
    }
    // 4) 추세 매수. 몫의 크기는 사기 전에 한 번만 잰다
    const total = valueOf(trend, open);
    for (const k of COINS) {
      const c = prev[k][3];
      if (trend.qty[k] !== 0 || !above50[k] || c < avg10[k]) continue;
      if (trend.lock[k] && c < highBeforeLast(hist[k])) continue;
      const x = Math.min(trend.cash, total / 2);
      if (x < MIN_BUY) continue;
      trend.cash -= x;
      trend.qty[k] = x * (1 - FEE) / open[k];
      trend.lock[k] = false;
      add(0, '추세', k, '매수', open[k]);
    }
  }

  // 5) 단타 하루 몫  6) 15분봉
  const share = valueOf(swing, open) / 2;
  const range = COINS.map((k) => prev[k][1] - prev[k][2]);
  const target = COINS.map((k) => open[k] + 0.6 * range[k]);
  const avg20 = COINS.map((k) => average(hist[k], 20));
  const canBuy = COINS.map((k) => range[k] > 0 && prev[k][3] > avg20[k]);
  const done = [null, null]; // 오늘 시도가 끝난 까닭: 'bought' | 'stopped' | 'short'
  const stop = (k, slot, price) => {
    swing.cash += swing.qty[k] * price * (1 - FEE);
    swing.qty[k] = 0;
    done[k] = 'stopped';
    add(slot, '단타', k, '손절', price);
  };
  const slots = bars[0].length;
  for (let i = 0; i < slots; i++) {
    for (const k of COINS) {
      const [o, h, l, c] = bars[k][i];
      if (swing.qty[k] > 0) {
        const line = swing.paid[k] * STOP;
        if (l <= line) stop(k, i, Math.min(o, line));
      } else if (!done[k] && i <= LAST_BUY_SLOT && canBuy[k] && h >= target[k]) {
        const price = Math.max(o, target[k]);
        const x = Math.min(share, swing.cash);
        if (x < MIN_BUY) { done[k] = 'short'; continue; }
        done[k] = 'bought';
        swing.qty[k] = x * (1 - FEE) / price;
        swing.cash -= x;
        swing.paid[k] = price;
        add(i, '단타', k, '매수', price);
        if (c <= price * STOP) stop(k, i, price * STOP);
      }
    }
  }

  next.days = d + 1;
  const price = COINS.map((k) => bars[k][slots - 1][3]);
  return {
    state: next,
    log,
    equity: valueOf(swing, price) + valueOf(trend, price),
    today: { day: d, slots, open, price, range, target, avg20, prevClose: prev.map((b) => b[3]), share, done, hist },
  };
}

/**
 * 처음(또는 체크포인트)부터 받은 칸까지 계산한다.
 * daily: 종목마다 첫 날 앞의 하루 봉, m15: 종목마다 첫 날 9시부터의 15분봉
 * from: { state, equity, log } — 체크포인트에서 이을 때
 * 돌려주는 today는 마지막으로 계산한 날의 자세한 값(계산한 날이 없으면 null)
 */
export function replay({ daily, m15, startKrw, withTrend, from = null }) {
  let state = from ? from.state : createState(startKrw, withTrend);
  const equity = from ? [...from.equity] : [];
  const log = from ? [...from.log] : [];
  const hist = daily.map((list) => [...list]);
  const total = commonSlots(m15[0], m15[1]);
  let today = null;
  for (let at = 0; at < total; at += SLOTS) {
    const bars = m15.map((list) => list.slice(at, Math.min(at + SLOTS, total)));
    const r = runDay(state, { hist, bars });
    state = r.state;
    equity.push(r.equity);
    log.push(...r.log);
    today = { ...r.today, hist: hist.map((list) => list.slice(-60)) };
    if (bars[0].length === SLOTS) COINS.forEach((k) => hist[k].push(toDaily(bars[k])[0]));
  }
  return { equity, log, state, today };
}

/** 앞의 days일을 계산해 체크포인트를 만든다. 이어서 계산해도 처음부터 계산한 것과 같다 */
export function makeCheckpoint({ daily, m15, startKrw, from = null }, days) {
  const cut = m15.map((list) => list.slice(0, days * SLOTS));
  const run = (withTrend, part) => {
    const { state, equity, log } = replay({ daily, m15: cut, startKrw, withTrend, from: part });
    return { state, equity, log };
  };
  return {
    half: run(true, from?.half),
    only04: run(false, from?.only04),
    daily: daily.map((list, k) => [...list, ...toDaily(cut[k])].slice(-60)),
  };
}
