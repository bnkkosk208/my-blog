// v2.2 매수가 입력 · 즉시 매수 · 추가 매수(spec-trade 6.1) 테스트. 가짜 시계·가짜 브로커·가짜 업비트(실제 네트워크 없음)
// 실행: node --test tests/trade.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { PaperBroker, LiveBroker } from '../lib/brokers.js';
import { BotManager, AccountLimits } from '../lib/bot-manager.js';
import { mergeBuy } from '../lib/bot.js';
import { defaultSettings2, defaultSlot } from '../lib/slots.js';
import { kstDateKey } from '../lib/candles.js';
import { validateParams, evaluate } from '../lib/strategies.js';
import { realizedPnl, money } from '../lib/market-rules.js';
import { dipPriceFromDrop, dipDropFromPrice, dipPriceBounds, dipPriceCheck, tradePoints } from '../ui/points.js';
import { defaultBuyKrw, buyPreview, checkManualBuy, minPositive, parseKrw } from '../ui/manual-buy.js';
import { createApp, loadConfig } from '../server/server.js';

const H = 3600 * 1000;
const D = 24 * H;
const T0 = Date.UTC(2026, 10, 9); // KST 09:00

function dipCandles(prevClose, now) {
  const day = Math.floor(now / D) * D;
  return [{ t: day - D, o: prevClose, h: prevClose, l: prevClose, c: prevClose, v: 1 }, { t: day, o: prevClose, h: prevClose, l: prevClose, c: prevClose, v: 1 }];
}

// 모의 매니저 픽스처(multi.test.js와 같은 구성). broker.buys로 실제 매수 주문 수를 센다
function fixture({ krw = 1000000, coins = {}, account = {}, prevClose = 100000000, load = null, mode = 'paper', broker } = {}) {
  let now = T0 + D + 3 * H;
  const market = 'KRW-BTC';
  const prices = { [market]: prevClose };
  const acc = { krw, coins: structuredClone(coins), initialKrw: 1000000, createdAt: T0 };
  const b = broker || new PaperBroker({ load: () => acc, getPrice: (m) => prices[m], now: () => now });
  const orders = { buy: 0, sell: 0 };
  const realBuy = b.marketBuy.bind(b);
  const realSell = b.marketSell.bind(b);
  b.marketBuy = (...a) => { orders.buy += 1; return realBuy(...a); };
  b.marketSell = (...a) => { orders.sell += 1; return realSell(...a); };
  const settings = defaultSettings2();
  settings.slots = [defaultSlot('s1', market)];
  Object.assign(settings.account, account);
  let saved = load;
  const logs = [];
  const manager = new BotManager({
    mode, broker: b, getCandles: async () => dipCandles(prevClose, now), getPrice: (m) => prices[m], now: () => now,
    load: () => saved, save: (d) => { saved = d; }, getAccountSettings: () => settings.account, saveDebounceMs: 0
  });
  manager.addEventListener('log', (e) => logs.push(e.detail));
  manager.sync(settings.slots);
  return {
    manager, settings, logs, acc, broker: b, prices, orders, market,
    get saved() { return saved; },
    e: () => manager.get('s1'),
    now: () => now,
    advance: (ms) => { now += ms; }
  };
}

// ---------- 1. 매수가 ↔ 하락폭 연동 ----------
test('6.1-1 연동 계산 경계값(전일 종가 90,000,000)', () => {
  const pc = 90000000;
  const a = dipPriceCheck(pc, 88000000);
  assert.equal(a.ok, true);
  assert.equal(a.dropPct, 2.23, '소수 둘째 자리 올림');
  assert.equal(a.line, 87993000);
  assert.ok(a.line <= 88000000, '다시 계산한 매수선 ≤ 입력가');
  assert.equal(dipDropFromPrice(pc, 81000000), 10, '정확히 10%는 10.01이 아님');
  assert.equal(dipPriceFromDrop(pc, 10), 81000000);
  assert.deepEqual(dipPriceCheck(pc, 45000000), { ok: true, dropPct: 50, line: 45000000 });
  const low = dipPriceCheck(pc, 44999000);
  assert.equal(low.ok, false);
  assert.match(low.error, /45,000,000원~89,910,000원/); // v2.5 하한 0.1%
  assert.equal(dipPriceCheck(pc, 89100000).dropPct, 1);
  assert.match(dipPriceCheck(pc, 90000000).error, /전일 종가\(90,000,000원\)보다 낮아야/);
  assert.match(dipPriceCheck(pc, NaN).error, /숫자로/);
  assert.deepEqual(dipPriceBounds(pc), { min: 45000000, max: 89910000 });
  // 저가 코인(호가 0.0001)
  assert.equal(dipPriceCheck(0.5, 0.45).dropPct, 10);
  assert.equal(dipPriceFromDrop(0.5, 10), 0.45);
  // 하락폭 → 매수가는 호가 단위 내림: 0.5 × 89.995% = 0.449975 → 0.4499
  assert.equal(dipPriceFromDrop(0.5, 10.005), 0.4499);
  assert.equal(dipPriceFromDrop(90000000, 2.235), 87988000, '87,988,500 → 호가 1,000 내림');
  // 화면 매수선과 판정 매수선이 같다: 매수선 이하 체결가는 매수 신호
  const now = T0 + D + H;
  const r = evaluate('dip', { candles: dipCandles(pc, now), price: a.line, now, params: { dropPct: a.dropPct, risePct: 5, stopPct: 30 } });
  assert.equal(r.action, 'buy');
  const r2 = evaluate('dip', { candles: dipCandles(pc, now), price: a.line + 1000, now, params: { dropPct: a.dropPct, risePct: 5, stopPct: 30 } });
  assert.equal(r2.action, 'hold');
});

// ---------- 2. 파라미터 검증 ----------
test('6.1-2 validateParams: 2.23 통과, 2.235 오류, 기존 0.5 단위 통과', () => {
  const base = { risePct: 5, stopPct: 30 };
  assert.equal(validateParams('dip', { ...base, dropPct: 2.23 }).ok, true);
  const bad = validateParams('dip', { ...base, dropPct: 2.235 });
  assert.equal(bad.ok, false);
  assert.match(bad.errors[0], /소수 둘째 자리까지/);
  for (const v of [1, 1.5, 10, 12.5, 50]) assert.equal(validateParams('dip', { ...base, dropPct: v }).ok, true, String(v));
  // v2.5: 익절·손절도 소수 둘째 자리까지(5.12 통과, 5.123 오류)
  assert.equal(validateParams('dip', { dropPct: 10, risePct: 5.12, stopPct: 30 }).ok, true);
  assert.equal(validateParams('dip', { dropPct: 10, risePct: 5.123, stopPct: 30 }).ok, false);
});

// ---------- 3. 정지 슬롯 수동 매수 ----------
test('6.1-3 정지 슬롯 수동 매수(모의): 포지션 생성 buys 1, 정지 유지, manual 로그, 감시 안 함 경고', async () => {
  const f = fixture();
  const r = await f.manager.manualBuy('s1', { krw: 100000 });
  assert.equal(r.ok, true);
  const e = f.e();
  assert.equal(e.running, false);
  assert.equal(e.state.position.buys, 1);
  assert.equal(e.state.position.qty, 0.001);
  assert.equal(e.state.position.cost, 100050);
  assert.equal(f.orders.buy, 1);
  const buyLog = f.logs.find((l) => l.kind === 'buy');
  assert.equal(buyLog.manual, true);
  assert.match(buyLog.msg, /수동 매수 체결/);
  assert.ok(f.logs.some((l) => l.kind === 'warn' && /감시 안 함/.test(l.msg)));
  assert.equal(f.manager.limits.count, 1, '계좌 하루 주문 횟수에 포함');
  assert.equal(e.state.memo.enteredDay, undefined, '결정 T7: 오늘 이미 진입으로 기록하지 않음');
});

test('6.1-3 startAfter: 매수 뒤 실행 중·보유, 감시 안 함 경고 없음', async () => {
  const f = fixture();
  const r = await f.manager.manualBuy('s1', { krw: 100000, startAfter: true });
  assert.equal(r.ok, true);
  assert.equal(r.started, true);
  assert.equal(f.e().running, true);
  assert.ok(f.e().state.position);
  assert.ok(!f.logs.some((l) => /감시 안 함/.test(l.msg)));
});

test('Review: startAfter 매수는 체결 뒤·봇 시작 전에 onFilled를 한 번 부른다(화면 "봇 시작 중…" 표시용)', async () => {
  const f = fixture();
  const seen = [];
  const r = await f.manager.manualBuy('s1', { krw: 100000, startAfter: true, onFilled: (x) => seen.push({ ok: x.ok, running: f.e().running, held: !!f.e().state.position }) });
  assert.equal(r.started, true);
  assert.deepEqual(seen, [{ ok: true, running: false, held: true }]);
  const g = fixture();
  let called = 0;
  await g.manager.manualBuy('s1', { krw: 100000, onFilled: () => called++ });
  assert.equal(called, 0, 'startAfter가 없으면 부르지 않음');
  const h = fixture();
  const r3 = await h.manager.manualBuy('s1', { krw: 100000, startAfter: true, onFilled: () => { throw new Error('ui'); } });
  assert.equal(r3.started, true, '콜백 오류가 시작을 막지 않음');
});

// ---------- 4. 실행 중 슬롯: 같은 틱 자동 매수 신호와 겹침 ----------
test('6.1-4 실행 중 dip 슬롯 수동 매수: 같은 틱의 자동 매수 신호는 주문하지 않음(매수 1건)', async () => {
  const f = fixture();
  await f.manager.start('s1');
  assert.equal(f.orders.buy, 0);
  f.prices[f.market] = 90000000; // 매수선(−10%) 도달
  const manual = f.manager.manualBuy('s1', { krw: 100000 });
  const auto = f.e().evaluate('price');
  const [r] = await Promise.all([manual, auto]);
  assert.equal(r.ok, true);
  assert.equal(f.orders.buy, 1);
  assert.equal(f.e().state.position.buys, 1);
  assert.equal(f.e().running, true);
});

// ---------- 5. 추가 매수 합산 ----------
const POS0 = { market: 'KRW-BTC', qty: 0.001, avgPrice: 90000000, enteredAt: T0, cost: 90045, dryRun: false };

test('6.1-5 mergeBuy 순수 함수: 4장 예시 값', () => {
  const p = mergeBuy(POS0, { price: 80000000, qty: 0.00125, krw: 100000, fee: 50 }, T0 + D, 'KRW-BTC');
  assert.equal(p.qty, 0.00225);
  assert.equal(p.cost, 190095);
  assert.ok(Math.abs(p.avgPrice - 84444444.444) < 0.01);
  assert.equal(p.enteredAt, T0);
  assert.equal(p.buys, 2);
  const n = mergeBuy(null, { price: 1, qty: 2, krw: 2, fee: 0.001, dryRun: true }, 5, 'KRW-X');
  assert.deepEqual(n, { market: 'KRW-X', qty: 2, avgPrice: 1, enteredAt: 5, cost: 2.001, dryRun: true, buys: 1 });
  assert.equal(mergeBuy({ ...POS0, dryRun: true }, { price: 1, qty: 1, krw: 1, fee: 0 }, 0, '').dryRun, false, 'DRY-RUN/실주문 섞이면 false');
});

test('6.1-5 추가 매수: 평균가·원가, 익절·손절·슬롯 안전장치가 새 평단 기준, 전량 매도 실현손익 = 순수령액 − 190,095', async () => {
  const f = fixture({ coins: { BTC: { qty: 0.001, avgPrice: 90000000 } } });
  f.settings.slots[0].safety.stopLoss = { on: true, pct: 5 };
  f.manager.sync(f.settings.slots);
  const e = f.e();
  e.state.position = { ...POS0 };
  f.prices[f.market] = 80000000;
  const r = await f.manager.manualBuy('s1', { krw: 100000, expectAdd: true });
  assert.equal(r.ok, true);
  const p = e.state.position;
  assert.equal(p.qty, 0.00225);
  assert.equal(p.cost, 190095);
  assert.equal(p.enteredAt, T0);
  assert.equal(p.buys, 2);
  assert.match(f.logs.find((l) => l.kind === 'buy').msg, /수동 추가 매수 체결 \(2회째\)/);
  // 익절·손절선(dip 5% / 30%)과 포인트
  const now = f.now();
  const ev = evaluate('dip', { candles: dipCandles(100000000, now), price: 80000000, now, position: p, params: { dropPct: 10, risePct: 5, stopPct: 30 } });
  assert.ok(Math.abs(ev.indicators.takeProfit - 88666666.67) < 0.01);
  assert.ok(Math.abs(ev.indicators.stopLine - 59111111.11) < 0.01);
  const pts = tradePoints({ slot: f.settings.slots[0], position: p, candles: [], now });
  assert.ok(Math.abs(pts.find((x) => x.kind === 'sell-up').price - 88666666.67) < 0.01);
  // 슬롯 안전장치 손절 5%: 새 평단 84,444,444 기준(옛 평단 90,000,000 기준이면 85,500,000에서 이미 발동)
  assert.equal(e.checkRisk(81000000), null);
  assert.match(e.checkRisk(80000000), /손절/);
  // 익절 도달 → 전량 매도
  f.prices[f.market] = 88667000;
  await f.manager.start('s1');
  const sell = f.logs.find((l) => l.kind === 'sell');
  assert.ok(sell, '익절 매도');
  assert.equal(sell.qty, 0.00225);
  assert.equal(sell.pnl, money(sell.krw - sell.fee - 190095));
  assert.equal(e.state.position, null);
  assert.equal(realizedPnl({ net: sell.krw - sell.fee, cost: 190095, soldQty: 0.00225, boughtQty: 0.00225 }), sell.pnl);
});

// ---------- 6. 계좌 한도 ----------
test('6.1-6 AccountLimits.canBuy({addTo}): max 10, 보유 1 — 7: 둘 다 / 8: 추가만 / 9: 둘 다 거부', () => {
  const now = T0;
  const mk = (count) => new AccountLimits({
    state: { dailyCount: { date: kstDateKey(now), count }, dailyPnl: { date: kstDateKey(now), pnl: 0, base: 0 }, buyHalt: null },
    getSettings: () => ({ dailyMaxOrders: 10 }), now: () => now, holdingCount: () => 1
  });
  assert.equal(mk(7).canBuy().ok, true);
  assert.equal(mk(7).canBuy({ addTo: true }).ok, true);
  assert.equal(mk(8).canBuy().ok, false);
  assert.equal(mk(8).canBuy({ addTo: true }).ok, true);
  assert.equal(mk(9).canBuy({ addTo: true }).ok, false);
});

test('6.1-6 한도로 수동 매수 거부 시 haltBuys 미호출, exitOnly 날 거부', async () => {
  const f = fixture({ account: { dailyMaxOrders: 10 } });
  f.manager.limits.roll();
  f.manager.limits.state.dailyCount.count = 9;
  const r = await f.manager.manualBuy('s1', { krw: 100000 });
  assert.equal(r.ok, false);
  assert.match(r.error, /계좌 일일 한도/);
  assert.ok(!f.manager.limits.halted, '결정 T6: 신규 매수 중단 처리 안 함');
  assert.equal(f.orders.buy, 0);
  f.manager.limits.state.dailyCount.count = 0;
  f.e().state.exitOnly = true;
  f.e().state.running = true; // 청산 전용은 실행 중 슬롯의 상태(Review: 정지 슬롯에 남은 값은 무시)
  const r2 = await f.manager.manualBuy('s1', { krw: 100000 });
  assert.equal(r2.ok, false);
  assert.match(r2.error, /신규 매수 중단/);
  f.e().state.running = false;
  f.e().state.exitOnly = false;
  f.manager.limits.halt('테스트');
  assert.equal((await f.manager.manualBuy('s1', { krw: 100000 })).ok, false);
  assert.equal(f.orders.buy, 0);
});

// ---------- 7. 금액 검증 ----------
test('6.1-7 잔고 부족·1회 최대 초과·최소 금액 미달은 주문 0건', async () => {
  const f = fixture({ krw: 50000 });
  const a = await f.manager.manualBuy('s1', { krw: 100000 });
  assert.equal(a.ok, false);
  assert.match(a.error, /잔고 부족\(필요 100,050원, 가능 50,000원\)/);
  const g = fixture();
  g.settings.slots[0].safety.maxOrderPaper = 50000;
  g.manager.sync(g.settings.slots);
  const b = await g.manager.manualBuy('s1', { krw: 60000 });
  assert.equal(b.ok, false);
  assert.match(b.error, /1회 최대 주문금액 50,000원 초과/);
  const c = await g.manager.manualBuy('s1', { krw: 4999 });
  assert.equal(c.ok, false);
  assert.match(c.error, /최소 주문금액/);
  assert.equal(f.orders.buy + g.orders.buy, 0);
  assert.ok(!g.manager.limits.halted);
});

test('6.1-7 checkManualBuy·defaultBuyKrw·buyPreview(대화상자 순수 함수)', () => {
  const o = { price: 100000000, availableKrw: 50000, maxOrderKrw: 0, feeRate: 0.0005 };
  assert.deepEqual(checkManualBuy({ ...o, krw: 40000 }), []);
  assert.match(checkManualBuy({ ...o, krw: 100000 })[0], /잔고 부족\(필요 100,050원, 가능 50,000원\)/);
  assert.match(checkManualBuy({ ...o, availableKrw: 1e9, maxOrderKrw: 50000, krw: 60000 })[0], /1회 최대 주문금액 50,000원 초과/);
  assert.match(checkManualBuy({ ...o, krw: 4999 })[0], /최소 주문금액 5,000원/);
  assert.match(checkManualBuy({ ...o, krw: 10000.5 })[0], /정수/);
  assert.match(checkManualBuy({ ...o, price: 0, krw: 10000 })[0], /현재가 없음/);
  assert.deepEqual(checkManualBuy({ ...o, krw: 10000, limitCheck: { ok: false, reason: '한도' } }), ['한도']);
  assert.match(checkManualBuy({ ...o, krw: 10000, mode: 'live', position: { dryRun: true }, serverDryRun: false })[0], /합칠 수 없습니다/);
  assert.equal(defaultBuyKrw({ invest: { type: 'fixed', amount: 100000 }, availableKrw: 1e6, maxOrderKrw: 50000 }), 50000);
  assert.equal(defaultBuyKrw({ invest: { type: 'ratio', ratio: 33 }, availableKrw: 100001 }), 33000);
  assert.equal(defaultBuyKrw({ invest: { type: 'fixed', amount: NaN }, availableKrw: 1 }), 0);
  assert.equal(minPositive(0, 50000, 30000), 30000);
  assert.equal(minPositive(0, 0), 0);
  assert.equal(parseKrw('100,000'), 100000);
  const pv = buyPreview({ krw: 100000, price: 80000000, feeRate: 0.0005, position: POS0, strategyId: 'dip', params: { dropPct: 10, risePct: 5, stopPct: 30 } });
  assert.equal(pv.qty, 0.00125);
  assert.equal(pv.fee, 50);
  assert.equal(pv.total, 100050);
  assert.equal(pv.after.qty, 0.00225);
  assert.equal(pv.after.buys, 2);
  assert.ok(Math.abs(pv.lines[0].price - 88666666.67) < 0.01);
});

// ---------- 8. 추가 매수 대기 중 매도 ----------
test('6.1-8 expectAdd 대기 중 매도 체결 → 추가 매수 취소', async () => {
  const f = fixture({ coins: { BTC: { qty: 0.001, avgPrice: 90000000 } } });
  const e = f.e();
  e.state.position = { ...POS0 };
  const sell = e.executeSell('수동 매도', f.prices[f.market], { manual: true });
  const buy = f.manager.manualBuy('s1', { krw: 100000, expectAdd: true });
  const [, r] = await Promise.all([sell, buy]);
  assert.equal(r.ok, false);
  assert.match(r.error, /그 사이 매도되어 추가 매수를 취소/);
  assert.equal(f.orders.buy, 0);
  assert.equal(e.state.position, null);
});

// ---------- 9. 실거래(가짜 업비트 + 실제 로컬 서버 코드) ----------
function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function fakeUpbit() {
  const st = { krw: 1000000, btc: 0, price: 40000000, n: 0, orders: new Map() };
  const json = (status, body) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => body });
  st.fetch = async (url, opt = {}) => {
    const u = new URL(url);
    if (u.pathname === '/v1/accounts') {
      return json(200, [
        { currency: 'KRW', balance: String(st.krw), locked: '0', avg_buy_price: '0' },
        ...(st.btc > 0 ? [{ currency: 'BTC', balance: st.btc.toFixed(8), locked: '0', avg_buy_price: '0' }] : [])
      ]);
    }
    if (u.pathname === '/v1/orders/chance') return json(200, { bid_fee: '0.0005', ask_fee: '0.0005', market: { bid: { min_total: '5000' } } });
    if (u.pathname === '/v1/orders' && opt.method === 'POST') {
      const b = JSON.parse(opt.body);
      const uuid = `00000000-0000-0000-0000-${String(++st.n).padStart(12, '0')}`;
      const vol = b.side === 'bid' ? Number(b.price) / st.price : Number(b.volume);
      const funds = vol * st.price;
      if (b.side === 'bid') { st.krw -= funds * 1.0005; st.btc += vol; } else { st.krw += funds * 0.9995; st.btc -= vol; }
      st.orders.set(uuid, { uuid, side: b.side, state: 'done', executed_volume: String(vol), paid_fee: String(funds * 0.0005), trades: [{ funds: String(funds), volume: String(vol) }] });
      return json(201, { uuid, side: b.side, state: 'wait' });
    }
    if (u.pathname === '/v1/order') {
      const o = st.orders.get(u.searchParams.get('uuid'));
      return o ? json(200, o) : json(404, { error: { name: 'order_not_found' } });
    }
    return json(404, { error: { name: 'not_found' } });
  };
  return st;
}

test('6.1-9 실거래(가짜 서버): 같은 마켓 매수 2회 → 장부 합계 = 체결 합, 합계 매도 허용, 초과는 over_position', async () => {
  const upbit = fakeUpbit();
  const port = await freePort();
  const TOKEN = 'trade-test-token';
  const config = loadConfig({
    PORT: String(port), DRY_RUN: 'false', UPBIT_ACCESS_KEY: 'FAKE-A', UPBIT_SECRET_KEY: 'FAKE-S',
    LOCAL_TOKEN: TOKEN, MAX_ORDER_KRW: '50000', DAILY_MAX_ORDERS: '10', ALLOWED_MARKETS: 'KRW-BTC'
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upbit-bot-trade-'));
  const server = createApp(config, { fetchImpl: upbit.fetch, log: () => {}, ledgerFile: path.join(dir, 'positions.json'), pollMs: 1, pollMax: 5 });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, p, body) => {
    const res = await fetch(base + p, { method, headers: { 'X-Local-Token': TOKEN, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  try {
    const broker = new LiveBroker({ baseUrl: base, getToken: () => TOKEN, pollMs: 1, pollMax: 20, botId: 'upbitbot' });
    const f = fixture({ mode: 'live', broker, prevClose: 40000000 });
    const r1 = await f.manager.manualBuy('s1', { krw: 10000 });
    assert.equal(r1.ok, true, r1.error);
    upbit.price = 50000000;
    f.prices[f.market] = 50000000;
    const r2 = await f.manager.manualBuy('s1', { krw: 10000, expectAdd: true });
    assert.equal(r2.ok, true, r2.error);
    const pos = f.e().state.position;
    assert.equal(pos.buys, 2);
    assert.equal(pos.qty, 0.00045);
    assert.ok(Math.abs(pos.avgPrice - 20000 / 0.00045) < 1e-3);
    const ledger = (await call('GET', '/api/positions')).body.live['KRW-BTC'];
    assert.equal(Number(ledger), r1.fill.qty + r2.fill.qty);
    const over = await call('POST', '/api/orders', { market: 'KRW-BTC', side: 'ask', ord_type: 'market', volume: '0.00045001', identifier: 'over-1' });
    assert.equal(over.body.code, 'over_position');
    await f.e().sellPosition();
    assert.equal(f.e().state.position, null, '합계 수량 매도 허용');
    assert.equal((await call('GET', '/api/positions')).body.live['KRW-BTC'], undefined);
  } finally {
    await new Promise((r) => setTimeout(r, 30));
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 10. 저장 ----------
test('6.1-10 저장: buys 없는 옛 포지션 → 1회로 취급, 추가 후 2, 새로고침 복원', async () => {
  const old = { version: 2, slots: { s1: { running: false, position: { ...POS0 }, memo: {}, lastCandleT: null, dailyCount: { date: '', count: 0 }, dailyPnl: { date: '', pnl: 0 }, realizedPnl: 0, lastBeat: null, error: null, exitOnly: false } }, account: {}, wasRunning: [] };
  const f = fixture({ load: structuredClone(old), coins: { BTC: { qty: 0.001, avgPrice: 90000000 } } });
  assert.equal(f.e().state.position.buys, undefined);
  assert.equal(mergeBuy(f.e().state.position, { price: 1e8, qty: 0.001, krw: 100000, fee: 50 }, 0, '').buys, 2, '없는 buys는 1로 본다');
  const r = await f.manager.manualBuy('s1', { krw: 100000, expectAdd: true });
  assert.equal(r.ok, true);
  assert.equal(f.saved.slots.s1.position.buys, 2);
  const g = fixture({ load: structuredClone(f.saved) });
  assert.equal(g.e().state.position.buys, 2);
  assert.equal(g.e().state.position.qty, 0.002);
});

// ---------- 11. 업비트 공개 API 요청 0건 ----------
test('6.1-11 매수가 연동·대화상자 계산·수동 매수(모의) 동안 업비트 요청 0건', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (...a) => { calls += 1; return realFetch(...a); };
  try {
    dipPriceCheck(90000000, 88000000);
    dipPriceFromDrop(90000000, 3);
    buyPreview({ krw: 10000, price: 1e8, position: POS0, strategyId: 'dip', params: { risePct: 5, stopPct: 30 } });
    checkManualBuy({ krw: 10000, price: 1e8, availableKrw: 1e6 });
    const f = fixture();
    await f.manager.manualBuy('s1', { krw: 100000, startAfter: true });
    await f.manager.manualBuy('s1', { krw: 100000, expectAdd: true });
    assert.equal(f.e().state.position.buys, 2);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---------- Review 추가 ----------
test('Review: 미보유로 연 대화상자 대기 중 자동 매수 체결 → 지금 매수 취소(추가 매수로 바뀌지 않음, 매수 1건)', async () => {
  const f = fixture();
  await f.manager.start('s1');
  f.prices[f.market] = 90000000; // 매수선 도달
  const auto = f.e().evaluate('price'); // 자동 매수가 먼저 줄에 섬
  const manual = f.manager.manualBuy('s1', { krw: 100000, expectNew: true });
  const [, r] = await Promise.all([auto, manual]);
  assert.equal(r.ok, false);
  assert.match(r.error, /그 사이 이미 매수되어/);
  assert.equal(f.orders.buy, 1);
  assert.equal(f.e().state.position.buys, 1);
});

test('Review: 정지 슬롯에 남은 어제의 exitOnly는 수동 매수를 막지 않음(계좌 halt가 없으면 허용)', async () => {
  const f = fixture();
  f.e().state.exitOnly = true; // 청산 전용으로 돌다가 사용자가 정지한 슬롯
  assert.equal(f.e().running, false);
  const r = await f.manager.manualBuy('s1', { krw: 100000 });
  assert.equal(r.ok, true);
  assert.equal(f.orders.buy, 1);
});
