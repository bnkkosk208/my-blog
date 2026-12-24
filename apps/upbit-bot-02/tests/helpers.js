// 전략 시험 도우미: 가짜 봉·시계·브로커
import { BotManager } from '../lib/bot-manager.js';
import { PaperBroker } from '../lib/brokers.js';
import { defaultSettings2, defaultSlot } from '../lib/slots.js';

export const HOUR = 3600000;
export const DAY = 86400000;
export const T0 = Date.UTC(2026, 11, 1, 3, 30); // 12:30 KST

/** 눌림 전략 한 종목(BTC)만 있는 설정. 기본 설정(추세, BTC·ETH)과 상관없는 시험에 쓴다 */
export function oneSlotSettings() {
  const s = defaultSettings2();
  s.slots = [{ ...defaultSlot('s1', 'KRW-BTC'), strategyId: 'pullback' }];
  s.nextSlotNo = 2;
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
/** 마감된 1시간 봉 n개. TR이 모두 range라 V = range */
export function makeHours(now, { n = 60, range = 500, price = 100000 } = {}) {
  const cur = Math.floor(now / HOUR) * HOUR;
  return Array.from({ length: n }, (_, i) => ({ t: cur - (n - i) * HOUR, o: price, h: price + range / 2, l: price - range / 2, c: price, v: 1 }));
}

/**
 * 모의 매니저 1개짜리 실험대. 기본: 간격 = 500×2 = 1,000원, 한도 60,000원을 3번
 * ctx.dayAt을 주면 일봉이 그때까지만 온다(새 일봉이 늦는 상황)
 * ctx.up·ctx.range·ctx.now·ctx.prices를 바꾸고 tick()으로 한 번 판단시킨다
 */
export function bench({ strategy = 'pullback', slots, params = {}, account = {}, saved = null, broker = null, krw = 1000000, mode = 'paper', commit, now = T0, reinvest = false, getCaps } = {}) {
  const ctx = { now, up: true, range: 500, prices: {}, logs: [], halts: [], saved, fail: null, requests: 0, units: new Set() };
  ctx.settings = defaultSettings2();
  ctx.settings.slots = slots || [defaultSlot('s1', 'KRW-BTC')];
  for (const s of ctx.settings.slots) {
    s.strategyId = strategy;
    s.reinvest = reinvest; // 다른 시험은 쓸 돈이 고정이라고 본다
    Object.assign(s.params[strategy], strategy !== 'trend' ? { gapMult: 2 } : {}, strategy === 'hybrid' ? { splits: 3, budgetKrw: 100000 } : {}, params);
    // 시험은 추세 몫 70,000원 기준(기본값이 바뀌어도 그대로)
    if (strategy === 'hybrid') s.safety.maxOrderLive = Math.max(s.safety.maxOrderLive, 70000);
  }
  Object.assign(ctx.settings.account, account);
  for (const s of ctx.settings.slots) ctx.prices[s.market] = 100000;
  ctx.broker = broker || new PaperBroker({ getPrice: (m) => ctx.prices[m], initialKrw: krw, now: () => ctx.now, load: () => ctx.paper || null, save: (a) => { ctx.paper = structuredClone(a); } });
  ctx.make = () => {
    const m = new BotManager({
      mode, broker: ctx.broker, now: () => ctx.now, saveDebounceMs: 0, commit, getCaps,
      getCandles: async (unit) => {
        ctx.requests += 1;
        ctx.units.add(unit);
        if (ctx.fail) throw ctx.fail;
        return unit === 'days' ? withToday(makeDays(ctx.dayAt ?? ctx.now, { up: ctx.up }), ctx.noToday || ctx.dayAt != null) : makeHours(ctx.now, { range: ctx.range });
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
  ctx.count = (kind) => ctx.logs.filter((l) => l.kind === kind).length;
  return ctx;
}

export async function settle(m) {
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setImmediate(r));
    if (![...m.engines.values()].some((e) => e.busy || e.refreshing) && !m.guardBusy && i > 2) return;
  }
}
