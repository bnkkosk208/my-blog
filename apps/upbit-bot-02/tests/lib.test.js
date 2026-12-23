// spec 8장 계산 케이스. Node: `node --test apps/upbit-bot-02/tests/` / 브라우저: tests/index.html
import { rsiWilder, round, liveRsi, RSI_PERIOD } from '../lib/indicators.js';
import * as strategiesMod from '../lib/strategies.js';
import { evaluate, validateParams, STRATEGIES, STRATEGY_UNITS, PARAM_SPECS, DEFAULT_STRATEGY, strategyUnits } from '../lib/strategies.js';
import { normalizeCandles, closedOnly, nextCloseTime, isClosed } from '../lib/candles.js';
import { calcOrderKrw, floor8, tickSize, roundToTick, simulateBuy, simulateSell, realizedPnl, canSell } from '../lib/market-rules.js';
import { PaperBroker } from '../lib/brokers.js';
import { BotEngine } from '../lib/bot.js';
import { runBacktest } from '../lib/backtest.js';
import { parseRemainingReq } from '../lib/upbit-public.js';
import { makeDays, makeHours, withToday } from './helpers.js';

function fail(msg) {
  throw new Error(msg);
}
function eq(a, b, msg = '') {
  const ja = JSON.stringify(a);
  const jb = JSON.stringify(b);
  if (ja !== jb) fail(`${msg} 기대 ${jb}, 실제 ${ja}`);
}
function approx(a, b, eps = 1e-6, msg = '') {
  if (!(Math.abs(a - b) <= eps)) fail(`${msg} 기대 ${b}, 실제 ${a}`);
}

const H = 3600 * 1000;
const D = 24 * H;
const T0 = Date.UTC(2026, 10, 9); // 2026-11-09 00:00 UTC = KST 09:00
const mk = (closes, unitMs = H, start = T0) => closes.map((c, i) => ({ t: start + i * unitMs, o: c, h: c, l: c, c, v: 1 }));

export const cases = [];
const test = (name, fn) => cases.push({ name, fn });

test('전략 정리: hybrid(기본)·trend·pullback 셋, 추세는 일봉만·눌림은 일봉+1시간 봉, 지운 전략은 evaluate·백테스트에서 throw', () => {
  eq(Object.keys(STRATEGIES), ['hybrid', 'trend', 'pullback']);
  eq(DEFAULT_STRATEGY, 'hybrid');
  eq(STRATEGIES.hybrid.defaults, { maDays: 20, corePct: 70, gapMult: 6, splits: 3, budgetKrw: 100000 });
  eq([...strategyUnits('hybrid')], ['days', 'minutes/60']);
  eq(Object.keys(PARAM_SPECS), ['hybrid', 'trend', 'pullback']);
  eq([...strategyUnits('trend')], ['days']);
  eq([...strategyUnits('pullback')], ['days', 'minutes/60']);
  eq(STRATEGIES.trend.defaults, { maDays: 50, budgetKrw: 60000 });
  eq([...STRATEGY_UNITS], ['days', 'minutes/60']);
  eq(STRATEGIES.pullback.defaults, { maDays: 50, gapMult: 6, splits: 3, budgetKrw: 60000 });
  for (const name of ['STRATEGY_UNIT', 'dipBuyLine', 'dipTakeProfit', 'dipStopLine', 'maCross', 'rsiCross', 'vbTarget']) {
    eq(name in strategiesMod, false, `${name} 남아 있음`);
  }
  for (const sid of ['dip', 'vb', 'ma', 'rsi', 'xyz']) {
    let err = null;
    try { evaluate(sid, { candles: [] }); } catch (e) { err = e; }
    eq(!!err && err.message.includes('알 수 없는 전략'), true, `evaluate ${sid}`);
    err = null;
    try { runBacktest([], sid, {}); } catch (e) { err = e; }
    eq(!!err && err.message.includes('알 수 없는 전략'), true, `runBacktest ${sid}`);
    eq(validateParams(sid, {}).ok, false, `validateParams ${sid}`);
  }
});

// 8.1-4 RSI
test('RSI(Wilder, 3): 66.67 → 83.33, 전부 상승 100, 변화 없음 50', () => {
  const r = rsiWilder([10, 11, 12, 11, 13], 3);
  eq(round(r[3], 2), 66.67);
  eq(round(r[4], 2), 83.33);
  eq(rsiWilder([1, 2, 3, 4], 3)[3], 100);
  eq(rsiWilder([5, 5, 5, 5], 3)[3], 50);
});

// v2.3 RSI 지수 표시(참고용): Wilder 14, 일봉 + 오늘 봉이면 실시간 가격
const rsiDays = (closes, start = T0) => closes.map((c, i) => ({ t: start + i * D, o: c, h: c, l: c, c, v: 1 }));
const RSI_CLOSES = Array.from({ length: 15 }, (_, i) => 100 + i); // 100..114 (14연속 상승)
const RSI_TODAY = T0 + 14 * D + 3 * H; // 마지막 봉(T0+14D)이 오늘 봉

test('liveRsi: 14연속 상승 100 / 오늘 봉 가격 99 → 48.1 / 97 → 44.8 / 어제 봉이면 가격 무시', () => {
  eq(RSI_PERIOD, 14);
  const cs = rsiDays(RSI_CLOSES);
  eq(liveRsi(cs, undefined, RSI_TODAY), 100);
  eq(liveRsi(cs, 114, RSI_TODAY), 100);
  eq(round(liveRsi(cs, 99, RSI_TODAY), 1), 48.1); // 평균 상승 13/14, 평균 하락 14/14
  eq(round(liveRsi(cs, 97, RSI_TODAY), 1), 44.8); // 13/(13+16)
  // 다음날(새 일봉을 아직 못 받음): 마지막 봉은 어제 봉이라 실시간 가격을 넣지 않는다
  eq(liveRsi(cs, 97, RSI_TODAY + D), 100);
  // 현재가 0·NaN은 무시
  eq(liveRsi(cs, 0, RSI_TODAY), 100);
  eq(liveRsi(cs, NaN, RSI_TODAY), 100);
});

test('liveRsi: 데이터 부족(15개 미만)·빈 값이면 null, 입력 캔들을 바꾸지 않음', () => {
  eq(liveRsi(rsiDays(RSI_CLOSES.slice(0, 14)), 99, RSI_TODAY), null);
  eq(liveRsi([], 99, RSI_TODAY), null);
  eq(liveRsi(null, 99, RSI_TODAY), null);
  eq(liveRsi(undefined, 99, RSI_TODAY), null);
  const cs = rsiDays(RSI_CLOSES);
  const before = JSON.stringify(cs);
  liveRsi(cs, 97, RSI_TODAY);
  eq(JSON.stringify(cs), before);
  // 200개 일봉에서도 rsiWilder 마지막 값과 같다
  const long = [];
  for (let i = 0; i < 200; i++) long.push(100 + 20 * Math.sin(i / 6) + i * 0.05);
  const w = rsiWilder(long, 14);
  approx(liveRsi(rsiDays(long), undefined, T0 + 199 * D + H), w[199], 1e-9);
});

// 8.1-5 캔들 정렬·마감
test('캔들 정렬(최신순→과거순)과 마감 판정', () => {
  const raw = [
    { candle_date_time_utc: '2026-11-09T13:00:00', opening_price: 3, high_price: 3, low_price: 3, trade_price: 3 },
    { candle_date_time_utc: '2026-11-09T12:00:00', opening_price: 2, high_price: 2, low_price: 2, trade_price: 2 },
    { candle_date_time_utc: '2026-11-09T11:00:00', opening_price: 1, high_price: 1, low_price: 1, trade_price: 1 }
  ];
  const c = normalizeCandles(raw);
  eq(c.map((x) => x.c), [1, 2, 3]);
  const at1330 = Date.UTC(2026, 10, 9, 13, 30);
  const at1400 = Date.UTC(2026, 10, 9, 14, 0, 1);
  eq(closedOnly(c, 'minutes/60', at1330).length, 2, '13:30 미마감 제외');
  eq(closedOnly(c, 'minutes/60', at1400).length, 3, '14:00:01 포함');
  eq(isClosed(c[2], 'minutes/60', Date.UTC(2026, 10, 9, 14, 0, 0)), true);
  eq(nextCloseTime(at1330, 'minutes/60'), Date.UTC(2026, 10, 9, 14));
  eq(nextCloseTime(at1330, 'days'), Date.UTC(2026, 10, 10));
});

// 8.2 모의 체결·수수료
test('모의 매수 100,000원 @50,000,000 → 수수료 50, 잔고 899,950, 0.002 BTC', async () => {
  let price = 50000000;
  const b = new PaperBroker({ getPrice: () => price });
  const f = await b.marketBuy('KRW-BTC', 100000);
  eq(f.fee, 50);
  eq(f.qty, 0.002);
  const bal = await b.getBalance();
  eq(bal.krw, 899950);
  eq(bal.coins.BTC.avgPrice, 50000000);
  price = 52000000;
  const s = await b.marketSell('KRW-BTC', 0.002);
  approx(s.krw, 104000, 1e-6, '총액');
  approx(s.fee, 52, 1e-6, '수수료');
  approx((await b.getBalance()).krw, 1003898, 1e-6, '잔고');
  const pnl = realizedPnl({ net: s.krw - s.fee, cost: 100050, soldQty: 0.002, boughtQty: 0.002 });
  approx(pnl, 3898, 1e-6, '실현손익');
  eq(round(pnl / 100050 * 100, 2), 3.9);
});

test('simulateBuy/simulateSell 순수 계산', () => {
  const b = simulateBuy({ krw: 100000, price: 50000000 });
  eq([b.qty, b.fee, b.cost], [0.002, 50, 100050]);
  const s = simulateSell({ qty: 0.002, price: 52000000 });
  approx(s.net, 103948, 1e-6);
});

test('주문액 계산: 최소 미달 / 1회 최대 / 비중 50%', () => {
  const r1 = calcOrderKrw({ type: 'fixed', amount: 100000, availableKrw: 4000 });
  eq([r1.ok, r1.reason], [false, '최소 주문금액 미달']);
  eq(calcOrderKrw({ type: 'fixed', amount: 100000, availableKrw: 1000000, maxOrderKrw: 50000 }).krw, 50000);
  eq(calcOrderKrw({ type: 'ratio', ratio: 50, availableKrw: 899950 }).krw, 449975);
});

test('잔량 소액 판정, floor8, 호가 단위', () => {
  eq(canSell(0.00005, 50000000), false);
  eq(floor8(0.123456789), 0.12345678);
  eq(floor8(0.29), 0.29);
  eq(tickSize(98500000), 1000);
  eq(tickSize(55000), 10);
  eq(tickSize(5.5), 0.001);
  eq(roundToTick(100000123), 100000000);
  eq(roundToTick(123.456), 123.5);
});

test('Remaining-Req 헤더 파싱', () => {
  eq(parseRemainingReq('group=candles; min=599; sec=9'), { group: 'candles', min: 599, sec: 9 });
  eq(parseRemainingReq(null), null);
});

// 엔진 통합: 모의 브로커로 신호→주문, 최소금액, 먼지, 일일 횟수
// 엔진 공통 시나리오: 추세 위, 간격 = 시간당 변동폭(250,000)×6 = 1,500,000원. 시작 가격에서는 매수선에 닿지 않는다
const PULL = { maDays: 50, gapMult: 6, splits: 1, budgetKrw: 100050 };
function engineFixture({ krw = 1000000, safety = {}, params = {} } = {}) {
  let now = T0 + D + 10 * 1000;
  let price = 50000000;
  const account = { krw, coins: {}, initialKrw: krw, createdAt: T0 };
  const broker = new PaperBroker({ load: () => account, getPrice: () => price, now: () => now });
  const logs = [];
  const engine = new BotEngine({
    broker,
    mode: 'paper',
    getCandles: async (unit) => (unit === 'days' ? withToday(makeDays(now, { price: 50000000 })) : makeHours(now, { price: 50000000, range: 250000 })),
    getPrice: () => price,
    now: () => now
  });
  engine.addEventListener('log', (e) => logs.push(e.detail));
  engine.configure({ market: 'KRW-BTC', strategyId: 'pullback', params: { ...PULL, ...params }, safety });
  const buy = (reason, p = price, amount = 100000) => engine.executeBuy(reason, p, { krw: amount, expect: engine.state.position });
  return {
    engine, broker, logs, buy,
    setPrice: (p) => { price = p; },
    advance: (ms) => { now += ms; }
  };
}

test('엔진: 매수선 위에서 시작하면 대기(미보유), 지운 전략으로는 설정 거부', async () => {
  const fx = engineFixture();
  await fx.engine.start();
  eq(fx.engine.state.position, null);
  eq(fx.engine.status, 'waiting');
  eq(fx.engine.nextEvalAt, T0 + D + H + 5000, '다음 정각 5초 뒤에 봉을 다시 받는다');
  fx.engine.stop();
  for (const sid of ['dip', 'vb', 'ma', 'rsi']) {
    let err = null;
    try { fx.engine.configure({ market: 'KRW-BTC', strategyId: sid }); } catch (e) { err = e; }
    eq(!!err && err.message.includes('알 수 없는 전략'), true, sid);
  }
});

test('엔진: 가능 KRW 4,000원이면 주문 안 함 + "잔고 부족" 로그', async () => {
  const fx = engineFixture({ krw: 4000 });
  fx.engine.state.running = true;
  await fx.buy('테스트');
  eq(fx.engine.state.position, null);
  eq(fx.logs.some((l) => l.kind === 'warn' && l.msg.includes('잔고 부족')), true);
});

test('엔진: 1회 최대 50,000원이면 설정 100,000원이어도 50,000원 주문', async () => {
  const fx = engineFixture({ safety: { maxOrderKrw: 50000 } });
  fx.engine.state.running = true;
  await fx.buy('테스트');
  eq(fx.logs.find((l) => l.kind === 'buy').krw, 50000);
});

test('엔진: 0.00005 BTC(2,500원) 매도 시도 → 매도 안 함 + 잔량 소액, 포지션 종료', async () => {
  const fx = engineFixture();
  fx.engine.state.running = true;
  fx.engine.state.position = { qty: 0.00005, avgPrice: 50000000, enteredAt: T0, cost: 2501.25 };
  await fx.engine.executeSell('테스트', 50000000);
  eq(fx.engine.state.position, null);
  eq(fx.logs.some((l) => l.msg.includes('잔량 소액')), true);
  eq(fx.logs.some((l) => l.kind === 'sell'), false);
});

test('엔진: 일일 주문 10회 도달 → 11번째 신호에서 봇 정지', async () => {
  const fx = engineFixture();
  fx.engine.state.running = true;
  fx.engine.rollDaily();
  fx.engine.state.dailyCount.count = 10;
  await fx.buy('11번째');
  eq(fx.engine.running, false);
  eq(fx.engine.state.position, null);
  eq(fx.logs.some((l) => l.msg.includes('일일 최대 주문 횟수')), true);
});

// Review에서 추가: 돈 관련 경계 사례
test('엔진: 현재가가 없으면 매도를 보류하고 포지션을 지우지 않음', async () => {
  const fx = engineFixture();
  await fx.engine.start();
  await fx.buy('테스트');
  const qty = fx.engine.state.position.qty;
  await fx.engine.executeSell('테스트', undefined);
  eq(fx.engine.state.position?.qty, qty);
  eq(fx.logs.some((l) => l.msg.includes('현재가가 없어')), true);
});

test('엔진: 일일 한도 10회 중 9회 사용 → 매수 안 함(청산 1회분 보존), 보유 중 매도는 허용', async () => {
  const fx = engineFixture();
  await fx.engine.start();
  fx.engine.state.dailyCount.count = 9;
  await fx.buy('10번째');
  eq(fx.engine.state.position, null);
  eq(fx.engine.running, false);
  const fx2 = engineFixture();
  await fx2.engine.start();
  await fx2.buy('매수');
  fx2.engine.state.dailyCount.count = 9;
  await fx2.engine.executeSell('청산', 50000000);
  eq(fx2.engine.state.position, null);
  eq(fx2.engine.state.dailyCount.count, 10);
  eq(fx2.engine.running, true, '매도로는 멈추지 않는다');
});

test('엔진: 다른 마켓 포지션이 남아 있으면 시작 거부, 포지션에 마켓 기록', async () => {
  const fx = engineFixture();
  await fx.engine.start();
  await fx.buy('테스트');
  eq(fx.engine.state.position.market, 'KRW-BTC');
  fx.engine.stop();
  fx.engine.configure({ market: 'KRW-ETH', strategyId: 'pullback', params: PULL });
  let err = null;
  try { await fx.engine.start(); } catch (e) { err = e; }
  eq(!!err && err.message.includes('KRW-BTC'), true);
});

test('LiveBroker: 체결 조회가 계속 실패하면 unconfirmed(포지션 누락·중복 매수 방지)', async () => {
  const { LiveBroker } = await import('../lib/brokers.js');
  const fetchImpl = async (url, opts) => {
    if (opts.method === 'POST') return new Response(JSON.stringify({ ok: true, data: { uuid: '11111111-1111-1111-1111-111111111111' } }), { status: 200 });
    throw new Error('offline');
  };
  const b = new LiveBroker({ getToken: () => 't', fetchImpl, sleep: async () => {}, pollMax: 3 });
  let err = null;
  try { await b.marketBuy('KRW-BTC', 10000, 50000000); } catch (e) { err = e; }
  eq(err?.code, 'unconfirmed');
  const b2 = new LiveBroker({ getToken: () => 't', fetchImpl: async () => { throw new Error('down'); }, sleep: async () => {} });
  err = null;
  try { await b2.marketBuy('KRW-BTC', 10000, 50000000); } catch (e) { err = e; }
  eq(err?.code, 'unconfirmed');
});

test('엔진(실거래 경로): 절반 매도·전량 매도 수량은 계좌 잔고가 더 많아도 봇이 산 수량까지만', async () => {
  let now = T0 + D + 10 * 1000;
  let price = 100000000;
  let up = true;
  const sells = [];
  // 사용자가 원래 1 BTC를 들고 있는 계좌를 흉내 낸 가짜 LiveBroker(네트워크·실주문 없음)
  const broker = {
    kind: 'live',
    async getChance() { return { bidFee: 0.0005 }; },
    async getBalance() { return { krw: 1000000, coins: { BTC: { qty: 1.001 } } }; },
    async marketBuy(market, krw, p) { return { qty: floor8(krw / p), price: p, krw, fee: krw * 0.0005 }; },
    async marketSell(market, qty, p) { sells.push(qty); return { qty, price: p, krw: qty * p, fee: qty * p * 0.0005 }; }
  };
  const engine = new BotEngine({
    broker, mode: 'live', getPrice: () => price, now: () => now,
    getCandles: async (unit) => (unit === 'days' ? withToday(makeDays(now, { price: 100000000, up })) : makeHours(now, { price: 100000000, range: 100000 }))
  });
  engine.configure({ market: 'KRW-BTC', strategyId: 'pullback', params: { ...PULL, gapMult: 10 } }); // 간격 1,000,000
  await engine.start();
  const tick = async (p) => { price = p; now += 2000; await engine.evaluate('price'); };
  await tick(99000000);
  const botQty = engine.state.position.qty;
  await tick(100200000);
  eq(engine.state.position.stage, 2);
  eq(sells, [floor8(botQty * 0.5)]);
  up = false;
  await engine.refreshCandles();
  await tick(100200000);
  eq(engine.state.position, null);
  eq(sells.length, 2);
  approx(sells[0] + sells[1], botQty, 1e-12, '합계는 봇이 산 수량');
});

// Node에서는 node:test로 등록
const isNode = typeof process !== 'undefined' && !!process.versions?.node;
if (isNode) {
  const { test: nodeTest } = await import('node:test');
  for (const c of cases) nodeTest(c.name, c.fn);
}
