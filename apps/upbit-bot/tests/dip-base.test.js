// v2.9 매수 하락 기준 선택(어제 종가 / 현재가=시작가) 테스트 — spec-dip-base.md 6절
// 가짜 시계·모의 브로커·가짜 업비트(실제 네트워크 없음). 실행: node --test tests/dip-base.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluate, validateParams, normDropBase, STRATEGIES } from '../lib/strategies.js';
import { PaperBroker } from '../lib/brokers.js';
import { BotManager } from '../lib/bot-manager.js';
import { BotEngine, paramsText } from '../lib/bot.js';
import { defaultSettings2, defaultSlot, normalizeSlot, normalizeSettings2, planStrategyMigration } from '../lib/slots.js';
import { runBacktest, BACKTEST_START_NOTE } from '../lib/backtest.js';
import { tradePoints, cardPointLines, dipPriceCheck, startBaseCardText } from '../ui/points.js';

const H = 3600 * 1000;
const D = 24 * H;
const T0 = Date.UTC(2026, 10, 9); // KST 09:00

function dipCandles(prevClose, now) {
  const day = Math.floor(now / D) * D;
  return [{ t: day - D, o: prevClose, h: prevClose, l: prevClose, c: prevClose, v: 1 }, { t: day, o: prevClose, h: prevClose, l: prevClose, c: prevClose, v: 1 }];
}
const START = { dropPct: 1, risePct: 5, stopPct: 30, dropBase: 'start' };
const PREV = { dropPct: 1, risePct: 5, stopPct: 30, dropBase: 'prevClose' };

// ---------- 1~4 전략 함수 ----------
test('1. 어제 종가 기준: 기존 결과와 같고 지표에 base=prevClose·basePrice', () => {
  const now = T0 + D + 3 * H;
  const candles = dipCandles(100, now);
  const old = evaluate('dip', { candles, price: 99, now, params: { dropPct: 1, risePct: 5, stopPct: 30 } });
  const nw = evaluate('dip', { candles, price: 99, now, params: PREV });
  assert.equal(old.action, 'buy');
  assert.equal(nw.action, 'buy');
  assert.equal(nw.reason, '전일 종가 대비 −1% 조정');
  assert.equal(nw.indicators.base, 'prevClose');
  assert.equal(nw.indicators.basePrice, 100);
  assert.equal(nw.indicators.prevClose, 100);
  assert.equal(nw.indicators.buyLine, 99);
  assert.equal(nw.memo.anchor, undefined, '어제 종가 기준은 기준가를 잡지 않음');
  // 당일 일봉이 없으면 기존처럼 대기
  assert.equal(evaluate('dip', { candles: [], price: 99, now, params: PREV }).reason, '당일 일봉 대기');
});

test('2. 현재가 기준: 첫 판정 가격 100 → 기준가 100, 매수선 99. 99.5 hold, 99 buy(사유 시작가 대비)', () => {
  const now = T0 + D + 3 * H;
  const r1 = evaluate('dip', { candles: [], price: 100, now, params: START });
  assert.equal(r1.action, 'hold');
  assert.deepEqual(r1.memo.anchor, { price: 100, at: now });
  assert.equal(r1.indicators.base, 'start');
  assert.equal(r1.indicators.basePrice, 100);
  assert.equal(r1.indicators.buyLine, 99);
  const r2 = evaluate('dip', { candles: [], price: 99.5, now: now + 1000, memo: r1.memo, params: START });
  assert.equal(r2.action, 'hold');
  assert.equal(r2.reason, '매수가격선 대기');
  assert.equal(r2.memo.anchor.price, 100, '가격이 바뀌어도 기준가 고정');
  const r3 = evaluate('dip', { candles: [], price: 99, now: now + 2000, memo: r2.memo, params: START });
  assert.equal(r3.action, 'buy');
  assert.equal(r3.reason, '시작가 대비 −1% 조정');
  assert.equal(r3.memo.enteredDay, Math.floor(now / D) * D);
});

test('3. 현재가 기준: 가격 없음(0) → 기준가 안 잡힘(대기), 다음 가격에서 잡힘', () => {
  const now = T0 + D + 3 * H;
  const r1 = evaluate('dip', { candles: [], price: 0, now, params: START });
  assert.equal(r1.action, 'hold');
  assert.equal(r1.memo.anchor, undefined);
  assert.match(r1.reason, /기준가 대기/);
  const r2 = evaluate('dip', { candles: [], price: 120, now: now + 1000, memo: r1.memo, params: START });
  assert.equal(r2.memo.anchor.price, 120);
  // 보유 중이면 기준가를 잡지 않는다(매수선 미사용)
  const held = evaluate('dip', { candles: [], price: 120, now, position: { avgPrice: 110, qty: 1, cost: 110 }, params: START });
  assert.equal(held.memo.anchor, undefined);
});

test('4. 현재가 기준: 날짜가 바뀌어도 기준가 유지, 같은 날 두 번째 진입은 "오늘 이미 진입함"', () => {
  const now = T0 + D + 3 * H;
  const r1 = evaluate('dip', { candles: [], price: 100, now, params: START });
  const buy = evaluate('dip', { candles: [], price: 98, now: now + 1000, memo: r1.memo, params: START });
  assert.equal(buy.action, 'buy');
  const again = evaluate('dip', { candles: [], price: 98, now: now + 2000, memo: buy.memo, params: START });
  assert.equal(again.reason, '오늘 이미 진입함');
  const next = evaluate('dip', { candles: dipCandles(150, now + D), price: 140, now: now + D, memo: buy.memo, params: START });
  assert.equal(next.memo.anchor.price, 100, '새 일봉에도 기준가는 시작가 그대로');
  assert.equal(next.indicators.basePrice, 100);
  assert.equal(next.reason, '매수가격선 대기');
});

// ---------- 5~6 엔진·매니저 ----------
function fixture({ load = null, dropBase = 'start' } = {}) {
  let now = T0 + D + 3 * H;
  const prices = { 'KRW-BTC': 100000000 };
  const acc = { krw: 1000000, coins: {}, initialKrw: 1000000, createdAt: T0 };
  const b = new PaperBroker({ load: () => acc, getPrice: (m) => prices[m], now: () => now });
  const settings = defaultSettings2();
  settings.slots = [defaultSlot('s1', 'KRW-BTC')];
  settings.slots[0].params.dip = { dropPct: 1, risePct: 5, stopPct: 30, dropBase };
  let saved = load;
  const manager = new BotManager({
    mode: 'paper', broker: b, getCandles: async () => dipCandles(100000000, now), getPrice: (m) => prices[m], now: () => now,
    load: () => saved, save: (d) => { saved = d; }, getAccountSettings: () => settings.account, saveDebounceMs: 0
  });
  manager.sync(settings.slots);
  return { manager, settings, prices, acc, get saved() { return saved; }, e: () => manager.get('s1'), advance: (ms) => { now += ms; }, get now() { return now; } };
}

test('5. 엔진: 시작 → 기준가 잡힘 → 정지 → 기준가 없음(enteredDay 유지). 매도 후 자동 정지·모두 정지에서도 삭제', async () => {
  const fx = fixture();
  await fx.manager.startAll(['s1']);
  assert.equal(fx.e().state.memo.anchor.price, 100000000);
  fx.e().state.memo.enteredDay = 123;
  fx.manager.stop('s1', '사용자 정지');
  assert.equal(fx.e().state.memo.anchor, undefined);
  assert.equal(fx.e().state.memo.enteredDay, 123);

  // 다시 시작 → 새 가격으로 기준가
  fx.prices['KRW-BTC'] = 110000000;
  fx.e().state.memo = {};
  fx.advance(2000);
  await fx.manager.startAll(['s1']);
  assert.equal(fx.e().state.memo.anchor.price, 110000000);
  // 매수(−1%) → 익절(+5%) → 매도 완료 — 자동 정지 → 기준가 삭제
  fx.prices['KRW-BTC'] = 108900000;
  fx.advance(2000);
  await fx.e().evaluate('price');
  assert.ok(fx.e().state.position, '매수됨');
  fx.prices['KRW-BTC'] = 120000000;
  fx.advance(2000);
  await fx.e().evaluate('price');
  assert.equal(fx.e().state.position, null);
  assert.equal(fx.e().running, false, '매도 완료 — 봇 정지');
  assert.equal(fx.e().state.memo.anchor, undefined, '매도 후 자동 정지에서 기준가 삭제');
  assert.ok(fx.e().state.memo.enteredDay != null, '하루 1회 기록은 유지');

  // 매니저 모두 정지(stop()을 거치지 않음)에서도 삭제
  const fx2 = fixture();
  await fx2.manager.startAll(['s1']);
  assert.ok(fx2.e().state.memo.anchor);
  await fx2.manager.emergencyStop();
  assert.equal(fx2.e().state.memo.anchor, undefined);
});

test('6. 매니저: 저장 → 새 매니저(새로고침 흉내) → restored → 재개 → 같은 기준가로 판정', async () => {
  const fx = fixture();
  await fx.manager.startAll(['s1']);
  const at = fx.e().state.memo.anchor.at;
  fx.manager.flush?.();
  await new Promise((r) => setTimeout(r, 5));
  const saved = structuredClone(fx.saved);
  assert.equal(saved.slots.s1.memo.anchor.price, 100000000);

  const fx2 = fixture({ load: saved });
  assert.deepEqual(fx2.manager.restored, ['s1']);
  assert.equal(fx2.e().running, false);
  assert.equal(fx2.e().state.memo.anchor.price, 100000000, '복원(정지)에도 기준가 유지');
  fx2.prices['KRW-BTC'] = 105000000; // 가격이 올라도
  fx2.advance(D); // 날짜가 바뀌어도
  await fx2.manager.startAll(['s1']);
  assert.equal(fx2.e().running, true);
  assert.equal(fx2.e().state.memo.anchor.price, 100000000, '재개는 같은 기준가');
  assert.equal(fx2.e().state.memo.anchor.at, at);
  assert.equal(fx2.e().lastResult.indicators.basePrice, 100000000);
  assert.equal(fx2.e().lastResult.indicators.buyLine, 99000000);
});

// ---------- 7~8 설정 이전·검증·로그 ----------
test('7. 설정 이전: 기준 없는 저장값·모르는 값 → prevClose, 검증은 두 값만 통과', () => {
  assert.equal(normalizeSlot({ id: 's1', market: 'KRW-BTC', params: { dip: { dropPct: 5, risePct: 5, stopPct: 30 } } }).params.dip.dropBase, 'prevClose');
  assert.equal(normalizeSlot({ id: 's1', market: 'KRW-BTC', params: { dip: { dropPct: 5, risePct: 5, stopPct: 30, dropBase: 'xx' } } }).params.dip.dropBase, 'prevClose');
  assert.equal(normalizeSlot({ id: 's1', market: 'KRW-BTC', params: { dip: { dropPct: 5, risePct: 5, stopPct: 30, dropBase: 'start' } } }).params.dip.dropBase, 'start');
  assert.equal(defaultSlot('s1').params.dip.dropBase, 'prevClose');
  const s2 = normalizeSettings2({ version: 2, slots: [{ id: 's1', market: 'KRW-BTC', strategyId: 'dip', params: { dip: { dropPct: 3, risePct: 5, stopPct: 30, dropBase: 'start' } } }] });
  assert.equal(s2.slots[0].params.dip.dropBase, 'start');
  // v2.3 이전(migratedDip)도 기준을 남기거나 채운다
  const mig = planStrategyMigration({ settings2: { version: 2, slots: [{ id: 's1', market: 'KRW-BTC', strategyId: 'rsi', params: { dip: { dropPct: 3, risePct: 5, stopPct: 30, dropBase: 'start' } } }] } });
  assert.equal(mig.settings2.slots[0].params.dip.dropBase, 'start');
  assert.equal(normDropBase(undefined), 'prevClose');
  assert.equal(validateParams('dip', { ...STRATEGIES.dip.defaults }).ok, true, '기준 없이 숫자만(기존 호출)');
  assert.equal(validateParams('dip', { ...STRATEGIES.dip.defaults, dropBase: 'start' }).ok, true);
  assert.equal(validateParams('dip', { ...STRATEGIES.dip.defaults, dropBase: 'prevClose' }).ok, true);
  assert.equal(validateParams('dip', { ...STRATEGIES.dip.defaults, dropBase: 'high' }).ok, false);
});

test('8. paramsText: 기준 시작가 / 기준 어제 종가(맨 뒤)', () => {
  assert.equal(paramsText({ dropBase: 'start', dropPct: 1, risePct: 2, stopPct: 2 }), '하락 1% · 익절 2% · 손절 2% · 기준 시작가');
  assert.equal(paramsText(PREV), '하락 1% · 익절 5% · 손절 30% · 기준 어제 종가');
  assert.equal(paramsText({ dropPct: 1 }), '하락 1%');
});

// ---------- 9~10 화면 순수 함수 ----------
test('9. tradePoints·카드: 정지+현재가 → 매수선 없음·"시작하면 현재가 −N%", 실행 중 → 매수선(시작가)·basePrice 기준', () => {
  const now = T0 + D + 3 * H;
  const candles = dipCandles(100000000, now);
  const slot = defaultSlot('s1', 'KRW-BTC');
  slot.params.dip = { ...START };
  // 정지: 미리보기 판정은 가격 없이(기준가 없음) → 매수선 없음
  const preview = evaluate('dip', { candles, price: 0, now, params: slot.params.dip });
  assert.deepEqual(tradePoints({ slot, result: preview, candles, now }), []);
  assert.deepEqual(tradePoints({ slot, result: null, candles, now }), [], '판정 없어도 어제 종가로 대신 계산하지 않음');
  assert.equal(startBaseCardText({ params: slot.params.dip }), '시작하면 현재가 −1%');
  assert.equal(startBaseCardText({ params: slot.params.dip, running: true }), '기준가 대기(현재가 수신 전)');
  assert.equal(startBaseCardText({ params: slot.params.dip, running: true, basePrice: 1 }), '');
  assert.equal(startBaseCardText({ params: slot.params.dip, position: { avgPrice: 1 } }), '');
  assert.equal(startBaseCardText({ params: PREV }), '');
  // 실행 중: 기준가 90,000,000 → 매수선 89,100,000, 이름 매수선(시작가)
  const run = evaluate('dip', { candles, price: 89500000, now, memo: { anchor: { price: 90000000, at: now } }, params: slot.params.dip });
  const pts = tradePoints({ slot, result: run, candles, now });
  assert.deepEqual(pts, [{ kind: 'buy', label: '매수 −1%', price: 89100000, base: 'start' }]);
  const card = cardPointLines({ points: pts, price: 89500000 });
  assert.equal(card.lines[0].name, '매수선(시작가)');
  assert.equal(card.lines[0].hit, false);
  // 어제 종가는 이름·값 그대로
  const prevPts = tradePoints({ slot: { ...slot, params: { dip: { ...PREV } } }, result: null, candles, now });
  assert.deepEqual(prevPts, [{ kind: 'buy', label: '매수 −1%', price: 99000000 }]);
  assert.equal(cardPointLines({ points: prevPts, price: 99500000 }).lines[0].name, '매수선');
});

test('10. dipPriceCheck 기준 이름 문구', () => {
  assert.match(dipPriceCheck(90000000, 90000000, '기준가(현재가)').error, /기준가\(현재가\)\(90,000,000원\)보다 낮아야/);
  assert.match(dipPriceCheck(0, 1, '기준가(현재가)').error, /기준가\(현재가\)를 아직/);
  assert.match(dipPriceCheck(90000000, 90000000).error, /전일 종가\(90,000,000원\)보다 낮아야/, '기본은 전일 종가');
  assert.equal(dipPriceCheck(100000000, 99000000, '기준가(현재가)').dropPct, 1);
});

// ---------- 11 백테스트 ----------
test('11. 백테스트: 현재가 기준은 매도 다음 캔들 시가가 새 기준, 어제 종가 결과는 그대로', () => {
  const c = (i, o, h, l, cl) => ({ t: T0 + i * D, o, h, l, c: cl, v: 1 });
  const candles = [
    c(0, 100, 100, 98, 99), // 기준 100 → 매수선 90(10%) 안 닿음
    c(1, 99, 99, 89, 92), // 저가 89 ≤ 90 → 90에 매수
    c(2, 92, 94, 92, 94), // 익절 90×1.05=94.5 안 닿음
    c(3, 94, 96, 94, 95), // 고가 96 ≥ 94.5 → 익절, 다음 캔들 시가가 새 기준
    c(4, 120, 120, 110, 115), // 새 기준 120 → 매수선 108, 저가 110 안 닿음
    c(5, 115, 115, 107, 110) // 저가 107 ≤ 108 → 108에 매수
  ];
  const p = { dropPct: 10, risePct: 5, stopPct: 30 };
  const r = runBacktest(candles, 'dip', { ...p, dropBase: 'start' }, { feeRate: 0 });
  assert.equal(r.dropBase, 'start');
  assert.equal(r.note, BACKTEST_START_NOTE);
  assert.match(r.assumptions[0], /매도 다음 날 09:00에 다시 시작/);
  const buys = r.markers.filter((m) => m.side === 'buy');
  assert.deepEqual(buys.map((m) => [m.t, m.price]), [[T0 + D, 90], [T0 + 5 * D, 108]]);
  const sells = r.markers.filter((m) => m.side === 'sell');
  assert.deepEqual(sells.map((m) => [m.t, m.price]), [[T0 + 3 * D, 94.5]]);

  // 어제 종가: 기준 = 전 캔들 종가(동작 그대로) — 기준 값을 주든 안 주든 같은 결과
  const a = runBacktest(candles, 'dip', p, { feeRate: 0 });
  const b = runBacktest(candles, 'dip', { ...p, dropBase: 'prevClose' }, { feeRate: 0 });
  assert.deepEqual(b.markers, a.markers);
  assert.equal(b.totalReturn, a.totalReturn);
  assert.equal(a.note, '');
  assert.ok(!/다시 시작/.test(a.assumptions.join(' ')));
});

// ---------- 13 서버 엔진 ----------
test('13. 서버 엔진(모의): 현재가 기준 슬롯 시작 → 상태 API 지표에 basePrice, 서버 재시작 자동 재개 뒤 같은 기준가', async () => {
  const { createEngineHost } = await import('../server/engine-host.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upbit-bot-dipbase-'));
  const file = path.join(dir, 'engine.json');
  let price = 100000000;
  const now = T0 + D + 3 * H;
  const json = (v) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => v, text: async () => JSON.stringify(v) });
  const fake = async (url) => {
    const u = String(url);
    if (u.includes('/ticker')) return json([{ market: 'KRW-BTC', trade_price: price, signed_change_rate: 0, acc_trade_price_24h: 1, timestamp: now }]);
    if (u.includes('/candles/days')) {
      return json(dipCandles(100000000, now).reverse().map((k) => ({
        market: 'KRW-BTC', candle_date_time_utc: new Date(k.t).toISOString().slice(0, 19), opening_price: k.o, high_price: k.h, low_price: k.l, trade_price: k.c, candle_acc_trade_volume: 1, timestamp: k.t
      })));
    }
    return json([]);
  };
  const mk = () => createEngineHost({ file, fetchImpl: fake, ordersFetch: fake, WebSocketImpl: null, log: () => {}, saveIntervalMs: 0, setTimer: () => 0, now: () => now });
  const s2 = defaultSettings2();
  s2.slots = [defaultSlot('s1', 'KRW-BTC')];
  s2.slots[0].params.dip = { dropPct: 1, risePct: 5, stopPct: 30, dropBase: 'start' };
  let host = mk();
  try {
    const imp = await host.handle('POST', '/api/engine/import', { mode: 'paper', settings2: s2, paper: { krw: 1000000, coins: {}, initialKrw: 1000000, createdAt: 1 } });
    assert.equal(imp.status, 200, JSON.stringify(imp.body));
    // 가격 한 건 받기(웹소켓 없음 → REST 폴링 경로). 받지 못하면 엔진에 직접 넣는다
    for (let i = 0; i < 20 && !(host.manager.get('s1') && (await host.handle('GET', '/api/engine/state')).body.prices?.['KRW-BTC'] > 0); i++) {
      await host.tick?.();
      await new Promise((r) => setTimeout(r, 5));
    }
    const st0 = (await host.handle('GET', '/api/engine/state')).body;
    if (!(st0.prices?.['KRW-BTC'] > 0)) st0.prices['KRW-BTC'] = price; // 같은 객체(엔진 getPrice가 읽는 prices)
    const res = await host.handle('POST', '/api/engine/start', { ids: ['s1'] });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const st = (await host.handle('GET', '/api/engine/state')).body;
    assert.equal(st.slots.s1.running, true);
    assert.equal(st.settings2.slots[0].params.dip.dropBase, 'start');
    assert.equal(st.slots.s1.state.memo.anchor.price, 100000000);
    assert.equal(st.slots.s1.lastResult.indicators.base, 'start');
    assert.equal(st.slots.s1.lastResult.indicators.basePrice, 100000000);
    host.manager.flush?.();
    host.storage.flush?.();
    host.shutdown();

    // 서버 재시작 → 모의는 자동 재개, 가격이 바뀌어도 같은 기준가
    price = 103000000;
    host = mk();
    await host.boot();
    const e = host.manager.get('s1');
    assert.ok(e, '재시작 후 엔진');
    assert.equal(e.state.memo.anchor?.price, 100000000, '재시작 뒤에도 기준가 유지');

    // (Review) 재개가 아닌 새 시작: 정지 상태에 남은 옛 기준가(restored 밖)는 버리고 지금 가격으로 새로 잡는다
    host.manager.stop('s1', '사용자 정지');
    assert.equal(e.state.memo.anchor, undefined, '정지하면 기준가 삭제');
    e.state.memo = { ...e.state.memo, anchor: { price: 1, at: 1 } }; // 모드 전환·넘김으로 restored가 비워진 슬롯 흉내
    const st2 = (await host.handle('GET', '/api/engine/state')).body;
    if (!(st2.prices?.['KRW-BTC'] > 0)) st2.prices['KRW-BTC'] = price;
    const res2 = await host.handle('POST', '/api/engine/start', { ids: ['s1'] });
    assert.equal(res2.status, 200, JSON.stringify(res2.body));
    assert.equal(e.state.memo.anchor?.price, host.manager.getPrice('KRW-BTC'), '새 시작은 지금 가격으로 새 기준가');
    assert.notEqual(e.state.memo.anchor?.price, 1);
  } finally {
    host.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
