// 시험 도우미: 가짜 업비트 하나(시세·하루 봉·잔고·주문). 원화·코인·주문이 서로 맞물려 움직인다(네트워크 없음)
import { dayBars, DAY } from './helpers.js';

const UNIT = 1e8;
const units = (x) => Math.round(Number(x) * UNIT);
const text = (u) => (u / UNIT).toFixed(8);
/** 시험 가격(원): 오늘 시가 1억, 목표가 1억 400만 */
export const OPEN = 1e8;
export const TARGET = 1.04e8;

/**
 * clock: 업비트 시각, prices: 종목별 현재가, krw·coins: 잔고(코인은 1e-8 단위), posts: 받은 주문
 * feeRate: 한쪽 수수료율, days(market, clock): 하루 봉 목록(과거→최신, 진행 중인 봉 포함). prev를 넣으면 업비트처럼 전날 종가도 준다
 * fault(body): 다음 주문들을 어떻게 다룰지. 'lost' 체결됐지만 답이 없음 · 'dropped' 닿지 않고 답도 없음 · 'notrades' 체결됐지만 체결 목록이 없음 · { status, name } 거부 · 숫자 그 비율만 체결
 * lag: 체결된 주문이 잔고에 보일 때까지 걸리는 시간(ms). 주문은 진짜 잔고로 받고, 잔고 조회만 옛 값을 준다(직접 넣고 뺀 돈과 코인은 바로 보인다)
 * down: 잔고와 주문 조회가 모두 실패
 */
export function fakeExchange({ clock, krw = 400000, coins = {}, feeRate = 0.0005, days = null }) {
  const ex = { clock, krw, coins: Object.fromEntries(Object.entries(coins).map(([k, v]) => [k, units(v)])), prices: { 'KRW-BTC': OPEN, 'KRW-ETH': OPEN }, high: {}, posts: [], orders: [], fault: null, lag: 0, late: [], down: false, keys: null };
  const fail = (status, name) => ({ status, body: { error: { name, message: name } } });

  function place(b) {
    const coin = b.market.split('-')[1];
    const price = ex.prices[b.market];
    const share = typeof b.share === 'number' ? b.share : 1;
    if (ex.orders.some((o) => o.identifier === b.identifier)) return fail(400, 'duplicate_identifier');
    let vol;
    let funds;
    if (b.side === 'bid') {
      if (b.ord_type !== 'price' || b.volume !== undefined) return fail(400, 'validation_error');
      const want = Number(b.price);
      if (want < 5000) return fail(400, 'under_min_total_bid');
      if (want * (1 + feeRate) > ex.krw + 1e-6) return fail(400, 'insufficient_funds_bid');
      vol = Math.floor((want * share / price) * UNIT);
      funds = days ? (vol / UNIT) * price : want * share;
      ex.krw -= funds * (1 + feeRate);
      ex.coins[coin] = (ex.coins[coin] || 0) + vol;
    } else {
      if (b.ord_type !== 'market' || b.price !== undefined) return fail(400, 'validation_error');
      vol = Math.floor(units(b.volume) * share);
      if (units(b.volume) > (ex.coins[coin] || 0)) return fail(400, 'insufficient_funds_ask');
      funds = (vol / UNIT) * price;
      if (Number(b.volume) * price < 5000) return fail(400, 'under_min_total_ask');
      ex.krw += funds * (1 - feeRate);
      ex.coins[coin] -= vol;
    }
    const o = { uuid: `00000000-0000-4000-8000-${String(ex.orders.length + 1).padStart(12, '0')}`, identifier: b.identifier, at: ex.clock, side: b.side, market: b.market, state: b.side === 'bid' ? 'cancel' : 'done', executed_volume: text(vol), paid_fee: String(funds * feeRate), trades: b.noTrades ? [] : [{ funds: String(funds), volume: text(vol) }] };
    ex.orders.push(o);
    if (ex.lag > 0) ex.late.push({ until: ex.clock + ex.lag, coin, krw: b.side === 'bid' ? -funds * (1 + feeRate) : funds * (1 - feeRate), vol: b.side === 'bid' ? vol : -vol });
    return { status: 201, body: { uuid: o.uuid, side: o.side, state: 'wait' } };
  }

  /** @returns {{status:number, body:any}} throw하면 답을 받지 못한 것 */
  ex.handle = (method, u, body) => {
    const q = u.searchParams;
    for (const [m, p] of Object.entries(ex.prices)) {
      const day = Math.floor(ex.clock / DAY) * DAY;
      if (ex.high[m]?.day !== day) ex.high[m] = { day, price: OPEN };
      ex.high[m].price = Math.max(ex.high[m].price, p);
    }
    switch (`${method} ${u.pathname}`) {
      case 'GET /v1/market/all': return { status: 200, body: [{ market: 'KRW-BTC', korean_name: '비트코인' }, { market: 'KRW-ETH', korean_name: '이더리움' }] };
      case 'GET /v1/ticker': return { status: 200, body: q.get('markets').split(',').map((m) => ({ market: m, trade_price: ex.prices[m], timestamp: ex.clock, signed_change_rate: 0, acc_trade_price_24h: 1e9 })) };
      case 'GET /v1/candles/days': {
        const day = Math.floor(ex.clock / DAY) * DAY;
        const mine = days?.(q.get('market'), ex.clock);
        if (mine) return { status: 200, body: mine.slice(-Number(q.get('count') || 200)).reverse().map((c) => ({ candle_date_time_utc: new Date(c.t).toISOString().slice(0, 19), opening_price: c.o, high_price: c.h, low_price: c.l, trade_price: c.c, candle_acc_trade_volume: 1, ...(c.prev ? { prev_closing_price: c.prev } : {}) })) };
        const k = OPEN / 100000;
        return { status: 200, body: dayBars(day).reverse().map((c) => ({ candle_date_time_utc: new Date(c.t).toISOString().slice(0, 19), opening_price: c.o * k, high_price: c.t === day ? ex.high[q.get('market')].price : c.h * k, low_price: c.l * k, trade_price: c.c * k, candle_acc_trade_volume: 1 })) };
      }
      default:
    }
    if (ex.down) return fail(503, 'server_error');
    switch (`${method} ${u.pathname}`) {
      case 'GET /v1/accounts': {
        ex.late = ex.late.filter((x) => x.until > ex.clock);
        const krw = ex.late.length ? Math.max(0, ex.late.reduce((a, x) => a - x.krw, ex.krw)) : ex.krw;
        const coins = { ...ex.coins };
        for (const x of ex.late) coins[x.coin] = Math.max(0, coins[x.coin] - x.vol);
        return { status: 200, body: [{ currency: 'KRW', balance: String(krw), locked: '0', avg_buy_price: '0' }, ...Object.entries(coins).filter(([, v]) => v > 0).map(([c, v]) => ({ currency: c, balance: text(v), locked: '0', avg_buy_price: '1' }))] };
      }
      case 'GET /v1/orders/chance': return { status: 200, body: { bid_fee: String(feeRate), ask_fee: String(feeRate), market: { bid: { min_total: '5000' } } } };
      case 'GET /v1/orders/open': return { status: 200, body: [] };
      case 'GET /v1/api_keys': return { status: 200, body: ex.keys || [] };
      case 'GET /v1/order': {
        const o = ex.orders.find((x) => (q.get('uuid') ? x.uuid === q.get('uuid') : x.identifier === q.get('identifier')));
        return o ? { status: 200, body: o } : fail(404, 'order_not_found');
      }
      case 'POST /v1/orders': {
        ex.posts.push(body);
        const f = ex.fault?.(body);
        if (f === 'dropped') throw new Error('연결 끊김');
        if (f?.status) return fail(f.status, f.name);
        const r = place({ ...body, ...(typeof f === 'number' ? { share: f } : {}), noTrades: f === 'notrades' });
        if (f === 'lost') throw new Error('연결 끊김');
        return r;
      }
      default: return fail(404, 'not_found');
    }
  };
  ex.fetch = async (url, opt = {}) => {
    const { status, body } = ex.handle(opt.method || 'GET', new URL(url), opt.body && JSON.parse(opt.body));
    return { ok: status < 400, status, headers: { get: () => null }, json: async () => structuredClone(body) };
  };
  ex.count = (side) => ex.posts.filter((p) => p.side === side).length;
  return ex;
}
