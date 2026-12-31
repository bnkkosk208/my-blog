// 시험 도우미: 가짜 하루 봉·시계·브로커로 매니저와 엔진을 그대로 돌린다(네트워크 없음)
import { BotManager } from '../lib/bot-manager.js';
import { PaperBroker } from '../lib/brokers.js';
import { createPriceBook } from '../lib/price-book.js';
import { TARGET_RATIO } from '../lib/strategies.js';
import { defaultSettings2 } from '../lib/slots.js';

export const SEC = 1000;
export const MIN = 60 * SEC;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
/** 하루의 시작: 2026-12-01 오전 9시(KST) */
export const D0 = Date.UTC(2026, 11, 1);
/** 그날 낮 12시 30분 */
export const T0 = D0 + 3.5 * HOUR;
export const BTC = 'KRW-BTC';
export const ETH = 'KRW-ETH';
export const OPEN = 100000;
export const TARGET = 104000;
/** 04호에서 가져온 시험은 단타 두 봇만 켠다. krw는 그 단타 몫의 돈이고, 계좌에는 같은 금액의 추세 몫이 더 있다 */
export const SWING = ['s1', 's2'];

/**
 * 하루 봉 n개(어제까지)와 오늘 봉. 기본은 살 수 있는 날: 종가가 오르고 어제 폭의 60%가 4,000원이라 목표가가 TARGET이다
 * @param {{n?:number, up?:boolean, range?:number, today?:object|null}} o today: 오늘 봉에 덮어쓸 값, null이면 오늘 봉이 아직 없다
 */
export function dayBars(day, { n = 30, up = true, range = (TARGET - OPEN) / TARGET_RATIO, today = {} } = {}) {
  const days = Array.from({ length: n }, (_, i) => {
    const c = OPEN * (1 + (up ? 1 : -1) * 0.001 * (i - n));
    return { t: day - (n - i) * DAY, o: c, h: c + range / 2, l: c - range / 2, c, v: 1 };
  });
  return today ? [...days, { t: day, o: OPEN, h: OPEN, l: OPEN, c: OPEN, v: 1, ...today }] : days;
}

// 브라우저(tests/index.html)에는 setImmediate가 없다
const turn = globalThis.setImmediate || ((fn) => setTimeout(fn, 0));

/** 비동기 일이 가라앉을 때까지. 엔진이 답을 기다리며 멈춰 있어도(ctx.gate) 돌아온다 */
export async function settle(m) {
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => turn(r));
    if (i > 4 && !m.settling && ![...m.engines.values()].some((e) => e.busy || e.refreshing)) return;
  }
}

/**
 * 매니저 실험대. ctx.now는 업비트의 진짜 시각이고 ctx.skew는 기기 시계가 그보다 빠른 만큼이다
 * krw는 단타 몫의 돈이다. 계좌에는 그 두 배가 있어 처음 시작할 때 반씩 나뉜다
 * ctx.bars(day, market)로 하루 봉을, ctx.high[market]으로 오늘 고가를 바꾼다. ctx.fail이 있으면 봉 조회가 실패한다
 */
export function bench({ mode = 'paper', broker = null, krw = 200000, now = T0, account = {}, saved = null, commit, getCaps, slippage = 0, markets = [BTC, ETH] } = {}) {
  const ctx = { now, skew: 0, prices: Object.fromEntries(markets.map((m) => [m, OPEN])), high: {}, bars: (day) => dayBars(day), logs: [], halts: [], saved, paper: null, fail: null, requests: 0, units: new Set(), opts: [] };
  const clock = () => ctx.now + ctx.skew;
  ctx.settings = defaultSettings2();
  ctx.settings.slots = ctx.settings.slots.filter((s) => markets.includes(s.market));
  Object.assign(ctx.settings.account, account);
  const makePaper = () => new PaperBroker({ getPrice: (m) => ctx.book.freshPrice(m), initialKrw: krw * 2, slippage, now: clock, load: () => structuredClone(ctx.paper), save: (a) => { ctx.paper = structuredClone(a); } });
  ctx.make = () => {
    ctx.book = createPriceBook({ now: clock });
    ctx.broker = broker || makePaper();
    const m = new BotManager({
      mode, broker: ctx.broker, quotes: ctx.book, saveDebounceMs: 0, commit, getCaps,
      getCandles: async (unit, market, opts) => {
        ctx.requests += 1;
        ctx.units.add(unit);
        ctx.opts.push(opts);
        const at = ctx.now;
        if (ctx.gate) await ctx.gate;
        if (ctx.fail) throw ctx.fail;
        const list = ctx.bars(Math.floor(at / DAY) * DAY, market);
        const last = list[list.length - 1];
        if (ctx.high[market] && last.t === Math.floor(at / DAY) * DAY) last.h = Math.max(last.h, ctx.high[market]);
        return list;
      },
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
  ctx.st = (id = 's1') => ctx.e(id).state;
  ctx.pos = (id = 's1') => ctx.st(id).position;
  ctx.day = (id = 's1') => ctx.st(id).day;
  /** 지금 시세를 보낸다(판단까지). sentAt: 시세에 담긴 업비트 시각 */
  ctx.quote = (market, price = ctx.prices[market], sentAt = ctx.now) => {
    ctx.prices[market] = price;
    if (ctx.book.note({ market, price, sentAt })) ctx.m.onPrice(market);
  };
  /** 가격을 바꾸고 1초 뒤 판단 */
  ctx.tick = async (price, market = BTC, ms = SEC) => {
    ctx.now += ms;
    ctx.quote(market, price ?? ctx.prices[market]);
    await settle(ctx.m);
  };
  /** ms 뒤에 모든 종목의 시세를 받고 1초 주기 일을 한 번 한다. quiet면 시세가 오지 않는다 */
  ctx.beat = async (ms = SEC, { quiet = [] } = {}) => {
    ctx.now += ms;
    for (const m of Object.keys(ctx.prices)) if (!quiet.includes(m)) ctx.quote(m);
    ctx.m.heartbeat();
    await settle(ctx.m);
  };
  /** at까지 끊김 없이(20초마다 시세) 간다 */
  ctx.go = async (at, o) => {
    while (ctx.now < at) await ctx.beat(Math.min(20 * SEC, at - ctx.now), o);
  };
  /** 시세를 받고 모두(또는 ids) 켜서 오늘 봉 확인까지 */
  ctx.start = async (ids = SWING) => {
    for (const m of Object.keys(ctx.prices)) ctx.quote(m);
    await ctx.m.startAll(ids);
    await ctx.beat();
  };
  /** 앱을 닫았다가 at에 다시 연 것처럼: 저장된 값으로 새로 만든다. 켜지는 않는다 */
  ctx.reopen = (at = ctx.now) => {
    ctx.now = at;
    return ctx.make();
  };
  /** 단타 몫의 현금 */
  ctx.cash = (part = 'swing') => ctx.m.parts[part].cash;
  ctx.fills = (kind, market) => ctx.logs.filter((l) => l.kind === kind && (!market || l.market === market));
  ctx.notices = (type) => ctx.logs.filter((l) => (type ? l.notice === type : l.notice));
  return ctx;
}

/**
 * 가짜 실거래 브로커(업비트 잔고 하나). krw는 단타 몫의 돈이고 계좌에는 그 두 배가 있다. 체결은 주문 식별자로 찾을 수 있다(found를 넣으면 그 답을 준다). next.buy·next.sell에 함수를 넣으면 다음 주문 한 번을 그 함수가 처리한다
 * next 함수는 (fill 함수, 주문)을 받는다: fill()을 부르면 거래소에서 체결된다
 */
export function fakeLive({ krw = 200000, feeRate = 0.0005, now = () => T0 } = {}) {
  const b = { kind: 'live', krw: krw * 2, coins: {}, orders: [], next: {}, always: {}, done: new Map(), found: null, balanceFail: null };
  b.getChance = async () => ({ bidFee: feeRate, askFee: feeRate, minTotal: 5000 });
  b.getBalance = async () => {
    if (b.balanceFail) throw b.balanceFail;
    return { krw: b.krw, krwLocked: 0, coins: structuredClone(b.coins) };
  };
  let n = 0;
  b.identifier = (tag) => `fake-${tag}-${n += 1}`;
  b.findFill = async (p) => b.found || (b.done.has(p.identifier) ? { state: 'filled', fill: b.done.get(p.identifier) } : { state: 'missing' });
  b.cancelAll = async () => 0;
  const run = async (side, market, amount, price, opts, exec) => {
    b.orders.push({ side, market, amount, price, at: now(), slot: opts?.tag });
    const fill = (share) => {
      const f = exec(share);
      b.done.set(opts?.identifier, f);
      return f;
    };
    const f = b.next[side] || b.always[side];
    delete b.next[side];
    return f ? f(fill, { market, amount, price }) : fill();
  };
  b.marketBuy = (market, amount, price, opts) => run('buy', market, amount, price, opts, (share = 1) => {
    const coin = market.split('-')[1];
    const spent = amount * share;
    const qty = Math.floor((spent / price) * 1e8) / 1e8;
    b.krw -= spent * (1 + feeRate);
    b.coins[coin] = { qty: (b.coins[coin]?.qty || 0) + qty, locked: 0, avgPrice: price };
    return { id: 'x', side: 'buy', market, price, qty, krw: spent, fee: spent * feeRate, at: now() };
  });
  b.marketSell = (market, amount, price, opts) => run('sell', market, amount, price, opts, (share = 1) => {
    const coin = market.split('-')[1];
    const qty = Math.floor(amount * share * 1e8) / 1e8;
    b.krw += qty * price * (1 - feeRate);
    b.coins[coin].qty = Math.round((b.coins[coin].qty - qty) * 1e8) / 1e8;
    return { id: 'y', side: 'sell', market, price, qty, krw: qty * price, fee: qty * price * feeRate, at: now() };
  });
  b.count = (side) => b.orders.filter((o) => o.side === side).length;
  return b;
}
/** 주문 오류. unconfirmed = 결과를 모름, status 429 = 요청 한도 */
export const orderError = (props, msg = '주문 오류') => Object.assign(new Error(msg), props);
