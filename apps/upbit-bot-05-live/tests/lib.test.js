// spec 8장 계산 케이스. Node: `node --test apps/upbit-bot-05-live/tests/` / 브라우저: tests/index.html
import { STRATEGY, MA_DAYS, STOP_PCT, CUTOFF_MS, MIN_BUDGET_KRW } from '../lib/strategies.js';
import { normalizeCandles, nextCloseTime } from '../lib/candles.js';
import { floor8, tickSize, roundToTick, simulateBuy, simulateSell, realizedPnl, canSell } from '../lib/market-rules.js';
import { PaperBroker } from '../lib/brokers.js';
import { parseRemainingReq } from '../lib/upbit-public.js';
import { bench, fakeLive, BTC, TARGET } from './helpers.js';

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

export const cases = [];
const test = (name, fn) => cases.push({ name, fn });

test('규칙의 숫자: 20일 평균, 5% 손절, 8시 30분 마감, 6,000원부터. 설명에 같은 숫자가 적힌다', () => {
  eq([MA_DAYS, STOP_PCT, CUTOFF_MS / 3600000, MIN_BUDGET_KRW], [20, 5, 23.5, 6000]);
  eq([STRATEGY.name, STRATEGY.desc.includes('20일'), STRATEGY.desc.includes('5%'), STRATEGY.desc.includes('8시 30분')], ['하루 돌파', true, true, true]);
});

// 8.1-5 캔들 정렬·마감
test('캔들 정렬(최신순→과거순)과 다음 마감 시각', () => {
  const raw = [
    { candle_date_time_utc: '2026-11-09T13:00:00', opening_price: 3, high_price: 3, low_price: 3, trade_price: 3 },
    { candle_date_time_utc: '2026-11-09T12:00:00', opening_price: 2, high_price: 2, low_price: 2, trade_price: 2 },
    { candle_date_time_utc: '2026-11-09T11:00:00', opening_price: 1, high_price: 1, low_price: 1, trade_price: 1 }
  ];
  const c = normalizeCandles(raw);
  eq(c.map((x) => x.c), [1, 2, 3]);
  const at1330 = Date.UTC(2026, 10, 9, 13, 30);
  eq(nextCloseTime(at1330, 'minutes/60'), Date.UTC(2026, 10, 9, 14));
  eq(nextCloseTime(at1330, 'days'), Date.UTC(2026, 10, 10));
});

// 8.2 모의 체결·수수료
test('모의 매수 100,000원 @50,000,000 → 수수료 50, 잔고 899,950, 0.002 BTC', async () => {
  let price = 50000000;
  const b = new PaperBroker({ getPrice: () => price, initialKrw: 1000000 });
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
  approx(pnl / 100050, 0.03896, 1e-5);
});

test('simulateBuy/simulateSell 순수 계산', () => {
  const b = simulateBuy({ krw: 100000, price: 50000000 });
  eq([b.qty, b.fee, b.cost], [0.002, 50, 100050]);
  const s = simulateSell({ qty: 0.002, price: 52000000 });
  approx(s.net, 103948, 1e-6);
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

test('엔진(실거래 경로): 매도 수량은 계좌 잔고가 더 많아도 봇이 산 수량까지만', async () => {
  // 사용자가 원래 1 BTC를 들고 있는 계좌
  const broker = fakeLive();
  broker.coins.BTC = { qty: 1, locked: 0, avgPrice: 1 };
  const b = bench({ mode: 'live', broker, markets: [BTC] });
  await b.start();
  await b.tick(TARGET);
  const { qty } = b.pos();
  await b.tick(TARGET * 0.94);
  eq(b.pos(), null);
  eq(broker.orders.filter((o) => o.side === 'sell').map((o) => o.amount), [qty]);
  approx(broker.coins.BTC.qty, 1, 1e-8);
});

// Node에서는 node:test로 등록
const isNode = typeof process !== 'undefined' && !!process.versions?.node;
if (isNode) {
  const { test: nodeTest } = await import('node:test');
  for (const c of cases) nodeTest(c.name, c.fn);
}
