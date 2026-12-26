// 전략 시험 도우미: 가짜 봉·시계·브로커
import { BotManager } from '../lib/bot-manager.js';
import { PaperBroker } from '../lib/brokers.js';
import { defaultSettings2, defaultSlot } from '../lib/slots.js';
import { BREAKOUT_RULE, DOUBLE_RULE, cyclePlan, lastBarStart, orderKrwOf } from '../lib/strategies.js';

export const HOUR = 3600000;
export const DAY = 86400000;
export const BAR = 15 * 60000;
export const T0 = Date.UTC(2026, 11, 1, 3, 30); // 12:30 KST

/** 종목 하나(BTC)만 있는 설정 */
export function oneSlotSettings() {
  const s = defaultSettings2();
  s.slots = [defaultSlot('s1', 'KRW-BTC')];
  s.nextSlotNo = 2;
  return s;
}

/** v0.2.0까지의 기본 종목(BTC·ETH, 한도 25만 원)이 저장된 설정 */
export function pairSettings() {
  const s = defaultSettings2();
  s.slots = [defaultSlot('s1', 'KRW-BTC'), defaultSlot('s2', 'KRW-ETH')];
  for (const x of s.slots) x.params.infinite.budgetKrw = 250000;
  s.nextSlotNo = 3;
  return s;
}

/** 마감된 일봉 n개. up이면 마지막 종가가 평균보다 높다 */
export function makeDays(now, { n = 100, up = true, price = 100000 } = {}) {
  const today = Math.floor(now / DAY) * DAY;
  return Array.from({ length: n }, (_, i) => {
    const c = price * (1 + (up ? 1 : -1) * 0.001 * (i - n));
    return { t: today - (n - i) * DAY, o: c, h: c, l: c, c, v: 1 };
  });
}
/** 업비트처럼 형성 중인 오늘 일봉을 붙인다 */
export const withToday = (days, skip = false) => {
  const last = days[days.length - 1];
  return skip ? days : [...days, { ...last, t: last.t + DAY }];
};
/** 마감된 15분봉 n개(종가 price). rise면 마지막 봉만 price이고 앞의 봉은 1% 낮다(1일 평균과 같다가 막 넘음) */
export function makeBars(now, { n = 120, price = 100000, rise = false } = {}) {
  const cur = Math.floor(now / BAR) * BAR;
  return Array.from({ length: n }, (_, i) => {
    const c = rise && i < n - 1 ? price * 0.99 : price;
    return { t: cur - (n - i) * BAR, o: c, h: c, l: c, c, v: 1 };
  });
}

/**
 * v0.5(2배 물타기)가 첫 매수를 했을 때의 상태를 만든다: 쓸 돈의 1/splits을 브로커로 사고 산 때의 규칙·금액을 사이클에 적는다
 * 그 뒤의 추가 매수·익절·시간 손절·이탈 매도는 모두 엔진이 한다
 */
export async function openDouble(e, broker, { now, budget = e.params.budgetKrw, splits = e.config.params.splits } = {}) {
  const unit = budget / splits;
  const krw = orderKrwOf(unit, e.feeRate);
  await openOld(e, broker, { now, krw, cycle: { budget, unit, splits, rule: DOUBLE_RULE } });
}

/** v0.6(신고가 돌파)이 쓸 돈을 한 번에 모두 샀을 때의 상태를 만든다. 고점·매도선·재시도는 모두 엔진이 한다 */
export async function openBreakout(e, broker, { now }) {
  const plan = { ...cyclePlan(e.params), rule: BREAKOUT_RULE };
  await openOld(e, broker, { now, krw: orderKrwOf(plan.budget, e.feeRate), cycle: plan });
}

async function openOld(e, broker, { now, krw, cycle }) {
  const { market } = e.config;
  const price = e.getPrice(market);
  e.state.cycle = { ...e.state.cycle, ...cycle, lastBar: lastBarStart(now) };
  const c = (await broker.getBalance()).coins[market.split('-')[1]];
  e.notePending({ side: 'buy', krw, price, coinBefore: (c?.qty || 0) + (c?.locked || 0) });
  try {
    e.applyBuy(await broker.marketBuy(market, krw, price, { tag: e.slotId }), '매수 체결 (예전 버전)');
  } catch (err) {
    e.onOrderError(err);
  }
}

/**
 * 모의 매니저 1개짜리 실험대. 기본: 쓸 돈 100,000원의 1/10부터(1만 → 2만 → 6만 → 나머지 1만 원, 4단계),
 * 익절 5%, 간격 2%, 20일 평균 약 98,950원, 가격 100,000원
 * ctx.dayAt을 주면 일봉이 그때까지만 온다(새 일봉이 늦는 상황). ctx.close를 주면 15분봉 종가가 현재가와 다르다
 * ctx.dip이면 보유 중인 종목의 15분봉이 현재가보다 3% 낮게 마감한다(추가 매수 조건). 체결은 현재가라 평균 매입가는 그대로다
 * ctx.daysOf를 주면 일봉을, ctx.barsOf를 주면 15분봉을 직접 만든다
 * ctx.rise(기본)면 봉이 마감될 때마다 앞 봉은 1일 평균과 같고 막 마감한 봉이 넘는다(눌림목이 산다)
 * old면 v0.5 보유분을 다루는 실험대: ctx.rise가 꺼져 있고 ctx.buy()의 첫 봉이 2배 물타기의 첫 매수를 남긴다(openDouble). old가 'breakout'이면 v0.6의 매수를 남긴다(openBreakout)
 * ctx.up·ctx.close·ctx.now·ctx.prices를 바꾸고 tick()·bar()·nextDay()로 판단시킨다
 */
export function bench({ slots, params = {}, account = {}, saved = null, broker = null, krw = 1000000, mode = 'paper', commit, now = T0, reinvest = false, getCaps, budgetMode = 'fixed', old = false } = {}) {
  const ctx = { now, up: true, close: null, dip: false, rise: !old, prices: {}, logs: [], halts: [], saved, fail: null, requests: 0, units: new Set() };
  ctx.settings = defaultSettings2();
  ctx.settings.slots = slots || [defaultSlot('s1', 'KRW-BTC')];
  for (const s of ctx.settings.slots) {
    if (budgetMode) s.budgetMode = budgetMode;
    s.reinvest = reinvest; // 다른 시험은 쓸 돈이 고정이라고 본다
    Object.assign(s.params.infinite, { budgetKrw: 100000, splits: 10, takePct: 5, dropPct: 2 }, params);
  }
  Object.assign(ctx.settings.account, account);
  for (const s of ctx.settings.slots) ctx.prices[s.market] = 100000;
  ctx.broker = broker || new PaperBroker({ getPrice: (m) => ctx.prices[m], initialKrw: krw, now: () => ctx.now, load: () => ctx.paper || null, save: (a) => { ctx.paper = structuredClone(a); } });
  ctx.make = () => {
    const m = new BotManager({
      mode, broker: ctx.broker, now: () => ctx.now, saveDebounceMs: 0, commit, getCaps,
      getCandles: async (unit, market) => {
        ctx.requests += 1;
        ctx.units.add(unit);
        if (ctx.fail) throw ctx.fail;
        return unit === 'days' ? withToday((ctx.daysOf || makeDays)(ctx.dayAt ?? ctx.now, { up: ctx.up }), ctx.noToday || ctx.dayAt != null) : ctx.barsOf ? ctx.barsOf(ctx.now, market) : makeBars(ctx.now, { rise: ctx.rise, price: ctx.close ?? ctx.prices[market] * (ctx.dip && [...ctx.m.engines.values()].some((e) => e.config?.market === market && e.state.position) ? 0.97 : 1) });
      },
      getPrice: (x) => ctx.prices[x],
      load: () => structuredClone(ctx.saved),
      save: (d) => { ctx.saved = structuredClone(d); },
      getAccountSettings: () => ctx.settings.account
    });
    m.addEventListener('log', (e) => ctx.logs.push(e.detail));
    m.addEventListener('halt', (e) => ctx.halts.push(e.detail));
    m.sync(ctx.settings.slots);
    ctx.m = m;
    return m;
  };
  ctx.make();
  ctx.e = (id = 's1') => ctx.m.get(id);
  ctx.pos = (id = 's1') => ctx.m.get(id).state.position;
  ctx.ind = (id = 's1') => ctx.m.get(id).lastResult.indicators;
  /** 가격을 바꾸고 2초 뒤 한 번 판단 */
  ctx.tick = async (price, market = 'KRW-BTC', ms = 2000) => {
    ctx.now += ms;
    if (price != null) ctx.prices[market] = price;
    ctx.m.onPrice(market);
    await settle(ctx.m);
  };
  ctx.beat = async (ms = 1000) => {
    ctx.now += ms;
    ctx.m.heartbeat();
    await settle(ctx.m);
  };
  /** 15분봉 n개가 차례로 마감되고 6초 뒤(봉을 새로 받는 때)까지 */
  ctx.bar = async (n = 1) => {
    for (let i = 0; i < n; i++) await ctx.beat((Math.floor(ctx.now / BAR) + 1) * BAR + 6000 - ctx.now);
  };
  /** 15분봉 n개 동안 단계마다 산다: 비어 있으면 첫 매수, 보유 중이면 추가 매수 */
  ctx.buy = async (n = 1) => {
    ctx.dip = true;
    for (let i = 0; i < n; i++) {
      await ctx.bar();
      if (old) await ctx.openIdle();
    }
    ctx.dip = false;
  };
  /** 비어 있고 평균 위인 종목마다 옛 버전(old)의 첫 매수를 남긴다 */
  ctx.openIdle = async () => {
    for (const e of ctx.m.engines.values()) {
      const { running, position, pendingOrder, signal, exitOnly, buyBlock } = e.state;
      if (running && !position && !pendingOrder && signal && !signal.on && ctx.prices[e.config.market] > signal.ma && !exitOnly && !buyBlock && !ctx.m.guard.tripped) await (old === BREAKOUT_RULE ? openBreakout : openDouble)(e, ctx.broker, { now: ctx.now });
    }
  };
  /** 다음 오전 9시(KST) 6초 뒤로. up: 새로 마감된 하루 봉이 20일 평균 위인지 */
  ctx.nextDay = async (up) => {
    ctx.up = up;
    await ctx.beat((Math.floor(ctx.now / DAY) + 1) * DAY + 6000 - ctx.now);
  };
  ctx.count = (kind) => ctx.logs.filter((l) => l.kind === kind).length;
  ctx.notices = (type) => ctx.logs.filter((l) => (type ? l.notice === type : l.notice));
  return ctx;
}

export async function settle(m) {
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setImmediate(r));
    if (![...m.engines.values()].some((e) => e.busy || e.refreshing) && !m.guardBusy && i > 2) return;
  }
}
