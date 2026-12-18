// spec 8장 계산 케이스. Node: `node --test apps/upbit-bot/tests/` / 브라우저: tests/index.html
import { rsiWilder, round, liveRsi, RSI_PERIOD } from '../lib/indicators.js';
import * as strategiesMod from '../lib/strategies.js';
import { evaluate, validateParams, dipBuyLine, dipTakeProfit, dipStopLine, STRATEGIES, STRATEGY_UNIT, PARAM_SPECS } from '../lib/strategies.js';
import { normalizeCandles, closedOnly, nextCloseTime, isClosed } from '../lib/candles.js';
import { calcOrderKrw, floor8, tickSize, roundToTick, simulateBuy, simulateSell, realizedPnl, canSell } from '../lib/market-rules.js';
import { PaperBroker } from '../lib/brokers.js';
import { BotEngine } from '../lib/bot.js';
import { runBacktest } from '../lib/backtest.js';
import { parseRemainingReq } from '../lib/upbit-public.js';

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

// v2.3: 전략은 조정 매수 하나(변동성 돌파·이동평균·RSI 전략 삭제)
test('v2.3 전략 정리: STRATEGIES·PARAM_SPECS는 dip만, 일봉 고정, 지운 전략은 evaluate·백테스트에서 throw', () => {
  eq(Object.keys(STRATEGIES), ['dip']);
  eq(Object.keys(PARAM_SPECS), ['dip']);
  eq(STRATEGY_UNIT, 'days');
  for (const name of ['isPriceBased', 'candleUnitOf', 'minCandlesFor', 'maCross', 'rsiCross', 'vbTarget', 'STRATEGY_UNITS']) {
    eq(name in strategiesMod, false, `${name} 남아 있음`);
  }
  for (const sid of ['vb', 'ma', 'rsi', 'xyz']) {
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
// 엔진 공통 시나리오(v2.3: 조정 매수). 전일 종가 = 현재가라 매수선(−10%)에 닿지 않는다
function engineFixture({ krw = 1000000, safety = {}, invest = {} } = {}) {
  let now = T0 + D + 10 * 1000;
  let price = 50000000;
  const candles = [
    { t: T0, o: 50000000, h: 50000000, l: 50000000, c: 50000000, v: 1 },
    { t: T0 + D, o: 50000000, h: 50000000, l: 50000000, c: 50000000, v: 1 }
  ];
  const account = { krw, coins: {}, initialKrw: krw, createdAt: T0 };
  const broker = new PaperBroker({ load: () => account, getPrice: () => price, now: () => now });
  const logs = [];
  const engine = new BotEngine({
    broker,
    mode: 'paper',
    getCandles: async () => candles,
    getPrice: () => price,
    now: () => now
  });
  engine.addEventListener('log', (e) => logs.push(e.detail));
  engine.configure({ market: 'KRW-BTC', strategyId: 'dip', params: { dropPct: 10, risePct: 5, stopPct: 30 }, invest: { type: 'fixed', amount: 100000, ...invest }, safety });
  return {
    engine, broker, logs, candles,
    setPrice: (p) => { price = p; },
    advance: (ms) => { now += ms; }
  };
}

test('엔진: 매수선 위에서 시작하면 대기(미보유), 지운 전략으로는 설정 거부', async () => {
  const fx = engineFixture();
  await fx.engine.start();
  eq(fx.engine.state.position, null);
  eq(fx.engine.status, 'waiting');
  eq(fx.engine.unit, 'days');
  fx.engine.stop();
  for (const sid of ['vb', 'ma', 'rsi']) {
    let err = null;
    try { fx.engine.configure({ market: 'KRW-BTC', strategyId: sid }); } catch (e) { err = e; }
    eq(!!err && err.message.includes('알 수 없는 전략'), true, sid);
  }
});

test('엔진: 가능 KRW 4,000원이면 주문 안 함 + "최소 주문금액 미달" 로그', async () => {
  const fx = engineFixture({ krw: 4000 });
  fx.engine.state.running = true;
  fx.engine.candles = fx.candles;
  await fx.engine.executeBuy('테스트', 50000000);
  eq(fx.engine.state.position, null);
  eq(fx.logs.some((l) => l.kind === 'warn' && l.msg.includes('최소 주문금액 미달')), true);
});

test('엔진: 1회 최대 50,000원이면 설정 100,000원이어도 50,000원 주문', async () => {
  const fx = engineFixture({ safety: { maxOrderKrw: 50000 } });
  fx.engine.state.running = true;
  await fx.engine.executeBuy('테스트', 50000000);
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
  await fx.engine.executeBuy('11번째', 50000000);
  eq(fx.engine.running, false);
  eq(fx.engine.state.position, null);
  eq(fx.logs.some((l) => l.msg.includes('일일 최대 주문 횟수')), true);
});

test('엔진: 손절 -3% 켜면 실시간 가격으로 매도', async () => {
  const fx = engineFixture({ safety: { stopLoss: { on: true, pct: 3 } } });
  await fx.engine.start();
  await fx.engine.executeBuy('테스트', 50000000);
  fx.setPrice(48400000);
  fx.advance(2000);
  await fx.engine.evaluate('price');
  eq(fx.engine.state.position, null);
  eq(fx.logs.some((l) => l.kind === 'signal' && l.msg.startsWith('손절')), true);
});

// 백테스트
test('백테스트(dip): MDD·Buy&Hold·가정 문구 존재', () => {
  const closes = [100, 89, 95, 99, 80, 60, 70];
  const candles = closes.map((c, i) => ({ t: T0 + i * D, o: c, h: c, l: c, c }));
  const r = runBacktest(candles, 'dip', { dropPct: 10, risePct: 5, stopPct: 30 }, { feeRate: 0 });
  eq(r.markers[0].side, 'buy');
  eq(typeof r.mdd, 'number');
  eq(typeof r.buyHoldReturn, 'number');
  eq(r.assumptions.length > 0, true);
});

// Review에서 추가: 돈 관련 경계 사례
test('엔진: 현재가가 없으면 매도를 보류하고 포지션을 지우지 않음', async () => {
  const fx = engineFixture();
  await fx.engine.start();
  await fx.engine.executeBuy('테스트', 50000000);
  const qty = fx.engine.state.position.qty;
  await fx.engine.executeSell('테스트', undefined);
  eq(fx.engine.state.position?.qty, qty);
  eq(fx.logs.some((l) => l.msg.includes('현재가가 없어')), true);
});

test('엔진: 일일 한도 10회 중 9회 사용 → 매수 안 함(청산 1회분 보존), 보유 중 매도는 허용', async () => {
  const fx = engineFixture();
  await fx.engine.start();
  fx.engine.state.dailyCount.count = 9;
  await fx.engine.executeBuy('10번째', 50000000);
  eq(fx.engine.state.position, null);
  eq(fx.engine.running, false);
  const fx2 = engineFixture();
  await fx2.engine.start();
  await fx2.engine.executeBuy('매수', 50000000);
  fx2.engine.state.dailyCount.count = 9;
  await fx2.engine.executeSell('청산', 50000000);
  eq(fx2.engine.state.position, null);
  eq(fx2.engine.state.dailyCount.count, 10);
  eq(fx2.engine.running, false);
});

test('엔진: 다른 마켓 포지션이 남아 있으면 시작 거부, 포지션에 마켓 기록', async () => {
  const fx = engineFixture();
  await fx.engine.start();
  await fx.engine.executeBuy('테스트', 50000000);
  eq(fx.engine.state.position.market, 'KRW-BTC');
  fx.engine.stop();
  fx.engine.configure({ market: 'KRW-ETH', strategyId: 'dip', params: { dropPct: 10, risePct: 5, stopPct: 30 } });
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

// 조정 매수(dip)
const DIP_CANDLES = [
  { t: T0, o: 99000000, h: 101000000, l: 97000000, c: 100000000 }, // 전일 종가 100,000,000
  { t: T0 + D, o: 100000000, h: 100500000, l: 95000000, c: 96000000 } // 당일 형성 캔들
];
const DIP_P = { dropPct: 10, risePct: 10, stopPct: 10 };

test('조정 매수: 기본 전략·일봉·가격 기반, 확정 기본값 하락 10 · 익절 5 · 손절 30', () => {
  eq(Object.keys(STRATEGIES)[0], 'dip');
  eq(STRATEGIES.dip.defaults, { dropPct: 10, risePct: 5, stopPct: 30 });
  eq(STRATEGY_UNIT, 'days');
  eq(STRATEGIES.dip.desc.includes('몇 주·몇 달'), true);
});

test('조정 매수: 매수가격선·익절선·손절선 계산(정확한 경계값)', () => {
  eq(dipBuyLine(100000000, 10), 90000000);
  eq(dipBuyLine(98000000, 10), 88200000);
  eq(dipBuyLine(0.3, 10), 0.27);
  eq(dipTakeProfit(90000000, 10), 99000000);
  eq(dipStopLine(90000000, 10), 81000000);
  approx(dipTakeProfit(0.27, 10), 0.297, 1e-12);
  approx(dipStopLine(0.27, 10), 0.243, 1e-12);
  // 부동소수 오차(0.29700000000000004)가 있어도 정확히 경계 가격이면 익절
  const small = { qty: 1000, avgPrice: 0.27, enteredAt: T0 + D + H };
  const r = evaluate('dip', { candles: DIP_CANDLES, price: 0.297, now: T0 + D + 2 * H, position: small, memo: {}, params: DIP_P });
  eq(r.action, 'sell');
});

test('조정 매수: −10% 경계 — 90,000,001 hold, 정확히 90,000,000 buy, 지표 표시', () => {
  const now = T0 + D + 3 * H;
  const r1 = evaluate('dip', { candles: DIP_CANDLES, price: 90000001, now, position: null, memo: {}, params: DIP_P });
  eq(r1.action, 'hold');
  eq(r1.indicators.prevClose, 100000000);
  eq(r1.indicators.buyLine, 90000000);
  const r2 = evaluate('dip', { candles: DIP_CANDLES, price: 90000000, now, position: null, memo: r1.memo, params: DIP_P });
  eq(r2.action, 'buy');
  eq(r2.reason, '전일 종가 대비 −10% 조정');
  eq(r2.memo.enteredDay, T0 + D);
});

test('조정 매수: 당일 일봉이 아직 없으면 매수하지 않음', () => {
  const r = evaluate('dip', { candles: DIP_CANDLES, price: 50000000, now: T0 + 2 * D + 1000, position: null, memo: {}, params: DIP_P });
  eq(r.action, 'hold');
  eq(r.reason, '당일 일봉 대기');
});

test('조정 매수: 익절·손절 경계(매수가 90,000,000 → 99,000,000 / 81,000,000)', () => {
  const now = T0 + D + 5 * H;
  const pos = { qty: 0.001, avgPrice: 90000000, enteredAt: T0 + D + 3 * H };
  const at = (price) => evaluate('dip', { candles: DIP_CANDLES, price, now, position: pos, memo: {}, params: DIP_P });
  eq(at(98999999).action, 'hold');
  const tp = at(99000000);
  eq(tp.action, 'sell');
  eq(tp.reason, '목표 수익 도달 +10%');
  eq(tp.indicators.takeProfit, 99000000);
  eq(tp.indicators.stopLine, 81000000);
  eq(at(81000001).action, 'hold');
  const sl = at(81000000);
  eq(sl.action, 'sell');
  eq(sl.reason, '손절 −10%');
});

test('조정 매수: 보유 기간 제한 없음(다음날에도 자동 청산 안 함)', () => {
  const pos = { qty: 0.001, avgPrice: 90000000, enteredAt: T0 + D + 3 * H };
  const r = evaluate('dip', { candles: DIP_CANDLES, price: 90000000, now: T0 + 5 * D, position: pos, memo: {}, params: DIP_P });
  eq(r.action, 'hold');
});

test('조정 매수: 같은 날 재진입 금지(손절 직후 재매수 없음), 다음날은 다시 진입', () => {
  const now = T0 + D + 3 * H;
  const r1 = evaluate('dip', { candles: DIP_CANDLES, price: 89000000, now, position: null, memo: {}, params: DIP_P });
  eq(r1.action, 'buy');
  const pos = { qty: 0.001, avgPrice: 89000000, enteredAt: now };
  const r2 = evaluate('dip', { candles: DIP_CANDLES, price: 80000000, now: now + H, position: pos, memo: r1.memo, params: DIP_P });
  eq(r2.action, 'sell');
  const r3 = evaluate('dip', { candles: DIP_CANDLES, price: 80000000, now: now + 2 * H, position: null, memo: r2.memo, params: DIP_P });
  eq(r3.action, 'hold');
  eq(r3.reason, '오늘 이미 진입함');
  const next = [...DIP_CANDLES, { t: T0 + 2 * D, o: 80000000, h: 80000000, l: 70000000, c: 71000000 }];
  const r4 = evaluate('dip', { candles: next, price: 71000000, now: T0 + 2 * D + H, position: null, memo: r3.memo, params: DIP_P });
  eq(r4.indicators.buyLine, 86400000);
  eq(r4.action, 'buy');
});

test('조정 매수 파라미터 검증', () => {
  eq(validateParams('dip', DIP_P).ok, true);
  eq(validateParams('dip', { ...DIP_P, dropPct: 0 }).ok, false);
  eq(validateParams('dip', { ...DIP_P, dropPct: 51 }).ok, false);
  eq(validateParams('dip', { ...DIP_P, risePct: 100 }).ok, true);
  eq(validateParams('dip', { ...DIP_P, risePct: 101 }).ok, false);
  eq(validateParams('dip', { ...DIP_P, stopPct: NaN }).ok, false);
});

test('엔진(dip): 가격 틱으로 매수 → 익절 매도 후 정지, 다시 시작하면 같은 날 재매수 없음, 다음날 자동 청산 없음', async () => {
  const candles = DIP_CANDLES.map((c) => ({ ...c }));
  let now = T0 + D + 10 * 1000;
  let price = 95000000;
  const account = { krw: 1000000, coins: {}, initialKrw: 1000000, createdAt: T0 };
  const broker = new PaperBroker({ load: () => account, getPrice: () => price, now: () => now });
  const logs = [];
  const engine = new BotEngine({ broker, mode: 'paper', getCandles: async () => candles, getPrice: () => price, now: () => now });
  engine.addEventListener('log', (e) => logs.push(e.detail));
  engine.configure({ market: 'KRW-BTC', strategyId: 'dip', params: DIP_P, invest: { type: 'fixed', amount: 100000 } });
  eq(engine.unit, 'days');
  await engine.start();
  eq(engine.state.position, null);
  eq(engine.nextEvalAt, T0 + 2 * D + 5000);
  price = 90000000;
  now += 2000;
  await engine.evaluate('price');
  eq(engine.status, 'holding');
  eq(engine.state.position.avgPrice, 90000000);
  // 다음날로 넘어가도 청산하지 않음(보유 기간 제한 없음)
  candles.push({ t: T0 + 2 * D, o: 91000000, h: 91000000, l: 91000000, c: 91000000 });
  now = T0 + 2 * D + 6000;
  price = 91000000;
  await engine.heartbeat();
  eq(engine.status, 'holding');
  price = 99000000;
  now += 2000;
  await engine.evaluate('price');
  eq(engine.state.position, null);
  eq(logs.some((l) => l.kind === 'sell' && l.msg.includes('목표 수익 도달 +10%')), true);
  // v2.3: 매도 체결 후 봇 정지
  eq(engine.running, false);
  eq(logs.filter((l) => l.msg === '매도 완료 — 봇 정지').length, 1);
  // 사용자가 다시 시작: 같은 날 매수가격선(전일 종가 96,000,000 × 0.9 = 86,400,000) 이하 → 이 날은 아직 진입 전이므로 매수
  price = 81000000;
  now += 2000;
  await engine.start();
  eq(engine.status, 'holding');
  // 손절 후 같은 날 재매수 없음
  price = 72000000;
  now += 2000;
  await engine.evaluate('price');
  eq(engine.state.position, null);
  eq(logs.some((l) => l.kind === 'sell' && l.msg.includes('손절 −10%')), true);
  eq(engine.running, false, '손절 후에도 정지');
  eq(logs.filter((l) => l.msg === '매도 완료 — 봇 정지').length, 2);
  price = 70000000;
  now += 2000;
  await engine.start();
  eq(engine.state.position, null);
  // 일일 주문 횟수는 KST 자정 기준: 11/11 KST에 익절·매수·손절 3회
  eq(engine.state.dailyCount.count, 3);
});

test('엔진(dip): 설정 탭 손절(-3%)이 켜져 있으면 먼저 작동해도 이상 없음', async () => {
  const candles = DIP_CANDLES.map((c) => ({ ...c }));
  let now = T0 + D + 10 * 1000;
  let price = 90000000;
  const account = { krw: 1000000, coins: {}, initialKrw: 1000000, createdAt: T0 };
  const broker = new PaperBroker({ load: () => account, getPrice: () => price, now: () => now });
  const logs = [];
  const engine = new BotEngine({ broker, mode: 'paper', getCandles: async () => candles, getPrice: () => price, now: () => now });
  engine.addEventListener('log', (e) => logs.push(e.detail));
  engine.configure({ market: 'KRW-BTC', strategyId: 'dip', params: DIP_P, safety: { stopLoss: { on: true, pct: 3 } } });
  await engine.start();
  eq(engine.status, 'holding');
  price = 87300000;
  now += 2000;
  await engine.evaluate('price');
  eq(engine.state.position, null);
  eq(logs.some((l) => l.kind === 'signal' && l.msg.startsWith('손절(')), true);
  eq(engine.running, false, '안전장치 손절 후 정지');
  price = 80000000;
  now += 2000;
  await engine.start();
  eq(engine.state.position, null, '다시 시작해도 같은 날 재매수 없음');
});

test('백테스트(dip): 저가가 매수가격선 이하 → 매수가격선 체결, 고가가 익절선 이상 → 익절선 체결', () => {
  const candles = [
    { t: T0, o: 100, h: 101, l: 99, c: 100 },
    { t: T0 + D, o: 100, h: 100, l: 88, c: 92 }, // 매수가격선 90 → 90에 매수
    { t: T0 + 2 * D, o: 92, h: 100, l: 91, c: 98 }, // 익절선 99 → 99에 매도
    { t: T0 + 3 * D, o: 98, h: 99, l: 97, c: 98 }
  ];
  const r = runBacktest(candles, 'dip', DIP_P, { feeRate: 0 });
  eq(r.markers.map((m) => [m.side, m.price, m.t]), [['buy', 90, T0 + D], ['sell', 99, T0 + 2 * D]]);
  eq(r.tradeCount, 1);
  eq(r.winRate, 1);
  eq(r.assumptions.length > 0, true);
});

test('백테스트(dip): 손절선 체결, 같은 캔들 익절·손절 동시면 손절 우선', () => {
  const stop = [
    { t: T0, o: 100, h: 100, l: 100, c: 100 },
    { t: T0 + D, o: 100, h: 100, l: 90, c: 90 }, // 90 매수
    { t: T0 + 2 * D, o: 90, h: 92, l: 80, c: 82 } // 손절선 81 → 81 매도
  ];
  const r1 = runBacktest(stop, 'dip', DIP_P, { feeRate: 0 });
  eq(r1.markers.map((m) => [m.side, m.price]), [['buy', 90], ['sell', 81]]);
  eq(r1.winRate, 0);
  const both = [
    { t: T0, o: 100, h: 100, l: 100, c: 100 },
    { t: T0 + D, o: 100, h: 100, l: 90, c: 90 },
    { t: T0 + 2 * D, o: 90, h: 100, l: 80, c: 95 } // 99·81 모두 닿음 → 손절
  ];
  const r2 = runBacktest(both, 'dip', DIP_P, { feeRate: 0 });
  eq(r2.markers.map((m) => [m.side, m.price]), [['buy', 90], ['sell', 81]]);
});

test('백테스트(dip): 매도한 캔들에서는 재매수하지 않고, 매수한 캔들에서는 익절하지 않음', () => {
  const candles = [
    { t: T0, o: 100, h: 100, l: 100, c: 100 },
    { t: T0 + D, o: 100, h: 100, l: 90, c: 91 }, // 90 매수 (같은 캔들 고가 100 ≥ 99지만 익절 안 함)
    { t: T0 + 2 * D, o: 91, h: 91, l: 80, c: 81 }, // 81 손절, 매수가격선 81.9 이하지만 재매수 안 함
    { t: T0 + 3 * D, o: 81, h: 81, l: 72, c: 75 } // 매수가격선 72.9 → 72.9 매수
  ];
  const r = runBacktest(candles, 'dip', DIP_P, { feeRate: 0 });
  eq(r.markers.map((m) => [m.side, Math.round(m.price * 10) / 10]), [['buy', 90], ['sell', 81], ['buy', 72.9]]);
  eq(r.trades[r.trades.length - 1].open, true);
});

test('백테스트(dip): 시가가 이미 선 아래로 갭이면 선이 아닌 시가에 체결(낙관적 체결 방지)', () => {
  const candles = [
    { t: T0, o: 100, h: 100, l: 100, c: 100 },
    { t: T0 + D, o: 85, h: 86, l: 84, c: 86 }, // 매수가격선 90보다 시가 85가 낮음 → 85 매수
    { t: T0 + 2 * D, o: 70, h: 72, l: 69, c: 71 } // 손절선 76.5보다 시가 70이 낮음 → 70 매도
  ];
  const r = runBacktest(candles, 'dip', DIP_P, { feeRate: 0 });
  eq(r.markers.map((m) => [m.side, m.price]), [['buy', 85], ['sell', 70]]);
  const up = [
    { t: T0, o: 100, h: 100, l: 100, c: 100 },
    { t: T0 + D, o: 100, h: 100, l: 90, c: 92 }, // 90 매수
    { t: T0 + 2 * D, o: 105, h: 106, l: 104, c: 105 } // 익절선 99보다 시가 105가 높음 → 105 매도(실시간 봇도 첫 틱에 매도)
  ];
  const r2 = runBacktest(up, 'dip', DIP_P, { feeRate: 0 });
  eq(r2.markers.map((m) => [m.side, m.price]), [['buy', 90], ['sell', 105]]);
});

test('엔진(dip, 실거래 경로): 익절 매도 수량은 계좌 잔고가 더 많아도 봇이 산 수량까지만', async () => {
  const candles = DIP_CANDLES.map((c) => ({ ...c }));
  let now = T0 + D + 10 * 1000;
  let price = 90000000;
  const sells = [];
  // 사용자가 원래 1 BTC를 들고 있는 계좌를 흉내 낸 가짜 LiveBroker(네트워크·실주문 없음)
  const broker = {
    kind: 'live',
    async getChance() { return { bidFee: 0.0005 }; },
    async getBalance() { return { krw: 1000000, coins: { BTC: { qty: 1.001 } } }; },
    async marketBuy(market, krw, p) { return { qty: floor8(krw / p), price: p, krw, fee: krw * 0.0005 }; },
    async marketSell(market, qty, p) { sells.push(qty); return { qty, price: p, krw: qty * p, fee: qty * p * 0.0005 }; }
  };
  const engine = new BotEngine({ broker, mode: 'live', getCandles: async () => candles, getPrice: () => price, now: () => now });
  engine.configure({ market: 'KRW-BTC', strategyId: 'dip', params: DIP_P, invest: { type: 'fixed', amount: 90000 } });
  await engine.start();
  eq(engine.status, 'holding');
  const botQty = engine.state.position.qty;
  eq(botQty, 0.001);
  price = 99000000;
  now += 2000;
  await engine.evaluate('price');
  eq(engine.state.position, null);
  eq(sells, [botQty]);
});

// Node에서는 node:test로 등록
const isNode = typeof process !== 'undefined' && !!process.versions?.node;
if (isNode) {
  const { test: nodeTest } = await import('node:test');
  for (const c of cases) nodeTest(c.name, c.fn);
}

test('조정 매수: 확정 기본값(10/5/30) 경계 — 매수 90,000,000 · 익절 94,500,000 · 손절 63,000,000', () => {
  eq(dipBuyLine(100000000, 10), 90000000);
  eq(dipTakeProfit(90000000, 5), 94500000);
  eq(dipStopLine(90000000, 30), 63000000);
  eq(validateParams('dip', STRATEGIES.dip.defaults).ok, true);
});
