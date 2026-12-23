// 추세 눌림 분할: 규칙 경계값, 자동 추가 매수·절반 매도·계속 대기, 재시작, 중복 매수 방지, 손실 한도, 백테스트 대조
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { evaluate, validateParams, hourlyRange, dailyTrend, unitOrderKrw } from '../lib/strategies.js';
import { runBacktest, daysFromHours } from '../lib/backtest.js';
import { confirmedOnly, stampFetched } from '../lib/candles.js';
import { defaultSlot } from '../lib/slots.js';
import { BrokerError, LiveBroker } from '../lib/brokers.js';
import { bench, makeDays, makeHours, settle, HOUR, DAY, T0 } from './helpers.js';

const P = { maDays: 50, gapMult: 2, splits: 3, budgetKrw: 60000 }; // 간격 1,000원
const run = (o) => evaluate('pullback', { days: makeDays(T0), hours: makeHours(T0), now: T0, position: null, memo: {}, params: P, price: 100000, ...o });
const pos1 = { qty: 0.2, cost: 20000, avgPrice: 100000, lastBuy: 100000, buys: 1, stage: 1 };

test('첫 매수: 기준 고점에서 정확히 간격만큼 내려오면 사고, 1원 위면 안 산다. 고점은 오를 때만 바뀐다', () => {
  assert.equal(run({ price: 99001, memo: { ref: 100000 } }).action, 'hold');
  const r = run({ price: 99000, memo: { ref: 100000 } });
  assert.deepEqual([r.action, r.kind, r.amount], ['buy', 'first', unitOrderKrw(P)]);
  assert.ok(r.amount * 1.0005 <= 20000 && (r.amount + 1) * 1.0005 > 20000);
  assert.equal(run({ price: 101000, memo: { ref: 100000 } }).memo.ref, 101000);
  assert.equal(run({ price: 99500, memo: { ref: 100000 } }).memo.ref, 100000);
});

test('추세 아래: 비어 있으면 사지 않고 기준을 현재가로 다시 잡고, 보유 중이면 손실이어도 모두 판다', () => {
  const down = makeDays(T0, { up: false });
  const a = run({ days: down, price: 90000, memo: { ref: 100000 } });
  assert.deepEqual([a.action, a.memo.ref], ['hold', 90000]);
  for (const stage of [1, 2]) {
    const b = run({ days: down, price: 90000, position: { ...pos1, stage }, memo: { peak: 100000 } });
    assert.deepEqual([b.action, b.kind, b.ratio], ['sell', 'trend', 1]);
  }
  // 종가 = 평균이면 '위'가 아니다
  const flat = makeDays(T0).map((d) => ({ ...d, c: 100 }));
  assert.equal(dailyTrend(flat, 50).up, false);
});

test('1단계: 추가 매수선·절반 매도선 경계, 횟수가 다 차면 추가하지 않음, 추가 매수가 절반 매도보다 먼저', () => {
  assert.equal(run({ price: 99001, position: pos1 }).action, 'hold');
  assert.deepEqual([run({ price: 99000, position: pos1 }).kind], ['add']);
  assert.equal(run({ price: 99000, position: { ...pos1, buys: 3 } }).action, 'hold');
  assert.equal(run({ price: 100999, position: pos1 }).action, 'hold');
  const h = run({ price: 101000, position: pos1 });
  assert.deepEqual([h.action, h.kind, h.ratio], ['sell', 'half', 0.5]);
  // 원가 평단(수수료 포함) 기준: 평균 매수가가 같아도 원가가 높으면 선도 높다
  assert.equal(run({ price: 101000, position: { ...pos1, cost: 20010 } }).action, 'hold');
});

test('절반이나 남는 쪽이 5,000원 미만이면 모두 판다', () => {
  const small = { ...pos1, qty: 0.0990, cost: 9900 };
  const r = run({ price: 101000, position: small });
  assert.deepEqual([r.kind, r.ratio], ['rest', 1]);
  assert.equal(run({ price: 101100, position: { ...pos1, qty: 0.1, cost: 10000 } }).ratio, 0.5);
});

test('2단계: 추가 매수 없음, 고점−간격/2와 평단×1.002 중 높은 선에서 나머지를 판다', () => {
  const p2 = { ...pos1, stage: 2, qty: 0.1, cost: 10000 };
  assert.equal(run({ price: 104600, position: p2, memo: { peak: 105000 } }).action, 'hold');
  const r = run({ price: 104500, position: p2, memo: { peak: 105000 } });
  assert.deepEqual([r.kind, r.ratio, r.indicators.trailLine], ['rest', 1, 104500]);
  assert.equal(run({ price: 106000, position: p2, memo: { peak: 105000 } }).memo.peak, 106000);
  // 고점이 낮으면 평단×1.002가 바닥
  assert.equal(run({ price: 100201, position: p2, memo: { peak: 100500 } }).action, 'hold');
  assert.equal(run({ price: 100200, position: p2, memo: { peak: 100500 } }).action, 'sell');
});

test('종목 한도: 원가+1회분이 한도를 넘으면 횟수가 남아도 사지 않는다', () => {
  const r = run({ price: 90000, position: { ...pos1, qty: 0.5, cost: 45000, lastBuy: 100000, buys: 1 } });
  assert.equal(r.action, 'hold');
  assert.match(r.reason, /한도/);
});

test('봉이 없거나 오래됐으면 새 매수를 하지 않는다. 오래된 시간봉이어도 파는 판단은 한다', () => {
  const buyNow = { price: 90000, memo: { ref: 100000 } };
  assert.equal(run(buyNow).action, 'buy');
  assert.equal(run({ ...buyNow, days: [] }).action, 'hold');
  assert.equal(run({ ...buyNow, hours: [] }).action, 'hold');
  assert.equal(run({ ...buyNow, days: makeDays(T0 - DAY) }).action, 'hold');
  assert.equal(run({ ...buyNow, hours: makeHours(T0 - 2 * HOUR) }).action, 'hold');
  assert.equal(run({ price: 101000, position: pos1, hours: makeHours(T0 - 2 * HOUR) }).kind, 'half');
  assert.equal(run({ price: 99000, position: pos1, hours: makeHours(T0 - 2 * HOUR) }).action, 'hold');
  assert.equal(run({ price: 0, position: pos1 }).action, 'hold');
});

test('하루 넘김: 09:00(KST)이 지나면 어제 일봉이 마감될 때까지 새 매수를 멈추고, 받으면 다시 판단한다', () => {
  const nine = Date.UTC(2026, 11, 2, 0, 0, 10);
  const o = { now: nine, price: 90000, memo: { ref: 100000 }, hours: makeHours(nine) };
  assert.equal(run({ ...o, days: makeDays(T0) }).action, 'hold');
  assert.equal(run({ ...o, days: makeDays(nine) }).action, 'buy');
});

test('형성 중에 받은 봉은 마감 시각이 지나도 쓰지 않는다', () => {
  const list = stampFetched([{ t: T0 - HOUR * 2 }, { t: Math.floor(T0 / HOUR) * HOUR }], T0);
  assert.equal(confirmedOnly(list, 'minutes/60', T0 + HOUR).length, 1);
});

test('변동폭: 24개 단순 평균, 전 종가까지 보는 TR, 모자라면 0', () => {
  const h = makeHours(T0, { n: 25, range: 100 });
  assert.equal(hourlyRange(h), 100);
  h[24].h = h[23].c + 340; // TR 390
  assert.ok(Math.abs(hourlyRange(h) - (23 * 100 + 390) / 24) < 1e-9);
  assert.equal(hourlyRange(h.slice(0, 23)), 0);
});

test('값 검증: 범위와 1회분 12,000원', () => {
  assert.equal(validateParams('pullback', P).ok, true);
  assert.equal(validateParams('pullback', { ...P, budgetKrw: 36000 }).ok, true);
  assert.equal(validateParams('pullback', { ...P, budgetKrw: 35999 }).ok, false);
  for (const bad of [{ maDays: 9 }, { maDays: 101 }, { gapMult: 0.9 }, { gapMult: 12.01 }, { splits: 0 }, { splits: 1.5 }, { budgetKrw: NaN }]) {
    assert.equal(validateParams('pullback', { ...P, ...bad }).ok, false, JSON.stringify(bad));
  }
  assert.throws(() => evaluate('dip', {}));
});

// ---------- 엔진 ----------
test('한 바퀴: 첫 매수 → 추가 2번 → 절반 매도 → 나머지 매도 → 멈추지 않고 다시 대기 → 다시 매수', async () => {
  const b = bench();
  await b.m.start('s1');
  await b.tick(99000);
  assert.deepEqual([b.pos().buys, b.pos().stage, b.pos().lastBuy], [1, 1, 99000]);
  await b.tick(98000);
  await b.tick(97000);
  assert.equal(b.pos().buys, 3);
  await b.tick(90000); // 횟수가 다 참
  assert.equal(b.pos().buys, 3);
  assert.ok(b.pos().cost <= 60000);
  const { qty, cost } = b.pos();
  await b.tick(99100); // 평단 약 98,000 + 1,000
  assert.equal(b.pos().stage, 2);
  assert.ok(Math.abs(b.pos().qty - qty / 2) < 1e-7);
  assert.ok(Math.abs(b.pos().cost - cost / 2) < 1);
  assert.equal(b.e().state.memo.peak, 99100);
  await b.tick(98500); // 2단계에서는 더 사지 않고, 고점−500에서 판다
  assert.equal(b.pos(), null);
  assert.equal(b.e().running, true);
  assert.equal(b.e().state.memo.ref, 98500);
  assert.ok(b.e().state.realizedPnl > 0);
  await b.tick(97500);
  assert.equal(b.pos().buys, 1);
  assert.equal(b.count('buy'), 4);
  assert.equal(b.count('sell'), 2);
});

test('한 번 판단에 주문 하나: 크게 떨어져도 한 번에 한 단계씩', async () => {
  const b = bench();
  await b.m.start('s1');
  await b.tick(90000);
  assert.equal(b.pos().buys, 1);
  await b.tick(90000);
  assert.equal(b.pos().buys, 1); // 마지막 매수가(90,000)에서 다시 간격만큼 내려야 한다
});

test('추세가 아래로 바뀌면(다음 날 일봉) 모두 팔고, 계속 돌면서 사지 않는다', async () => {
  const b = bench();
  await b.m.start('s1');
  await b.tick(99000);
  b.up = false;
  b.now = Date.UTC(2026, 11, 2, 0, 0, 6);
  await b.beat(0);
  assert.equal(b.pos(), null);
  assert.equal(b.e().running, true);
  await b.tick(80000);
  assert.equal(b.pos(), null);
});

test('주문이 실패하면 단계·횟수가 그대로고, 쉬었다 다시 한다. 들고 있는데 매도가 3번 넘게 실패해도 멈추지 않고, 없으면 멈춘다', async () => {
  const b = bench();
  await b.m.start('s1');
  const real = b.broker.marketBuy.bind(b.broker);
  let calls = 0;
  b.broker.marketBuy = async () => { calls += 1; throw new BrokerError('거절', 'x'); };
  await b.tick(99000);
  await b.tick(99000);
  assert.deepEqual([calls, b.pos(), b.e().state.pendingOrder], [1, null, null]);
  b.broker.marketBuy = real;
  await b.tick(99000, 'KRW-BTC', 31000);
  assert.equal(b.pos().buys, 1);
  b.broker.marketSell = async () => { throw new BrokerError('거절', 'x'); };
  for (let i = 0; i < 5; i++) await b.tick(101000, 'KRW-BTC', 61000);
  assert.equal(b.pos().stage, 1);
  assert.deepEqual([b.e().running, b.e().status, b.e().orderErrors], [true, 'holding', 5]);
  assert.equal(b.count('error'), 4, '4번째부터는 알림을 줄인다');
  delete b.broker.marketSell;
  await b.tick(101000, 'KRW-BTC', 61000);
  assert.equal(b.pos().stage, 2, '풀리면 판다');
  const c = bench();
  await c.m.start('s1');
  c.broker.marketBuy = async () => { throw new BrokerError('거절', 'x'); };
  for (let i = 0; i < 3; i++) await c.tick(99000, 'KRW-BTC', 31000);
  assert.equal(c.e().status, 'error');
});

test('잔고 부족·서버 한도 거부는 오류로 세지 않고 10분 쉰다', async () => {
  const b = bench({ krw: 15000 });
  await b.m.start('s1');
  for (let i = 0; i < 5; i++) await b.tick(99000);
  assert.equal(b.logs.filter((l) => /잔고 부족/.test(l.msg)).length, 1);
  assert.equal(b.e().running, true);
  const c = bench();
  await c.m.start('s1');
  c.broker.marketBuy = async () => { throw new BrokerError('한도', 'over_market_budget'); };
  for (let i = 0; i < 4; i++) await c.tick(99000, 'KRW-BTC', 11 * 60000);
  assert.equal(c.e().running, true);
});

test('부분 체결: 산 만큼만 기록하고, 덜 팔린 나머지는 다음 판단에서 마저 판다', async () => {
  const b = bench();
  await b.m.start('s1');
  await b.tick(99000);
  b.up = false;
  const sell = b.broker.marketSell.bind(b.broker);
  b.broker.marketSell = (m, q) => sell(m, q / 2);
  await b.e().refreshCandles();
  const q = b.pos().qty;
  await b.tick(98500);
  assert.ok(Math.abs(b.pos().qty - q / 2) < 1e-7);
  assert.equal(b.pos().stage, 1);
  b.broker.marketSell = sell;
  await b.tick(98500);
  assert.equal(b.pos(), null);
});

test('재시작: 기준 고점·단계·횟수·고점을 이어 가고, 두 번 사지 않는다', async () => {
  const b = bench();
  await b.m.start('s1');
  await b.tick(102000);
  b.make(); // 꺼졌다 켜짐(정지 처리 없음)
  assert.deepEqual(b.m.restored, ['s1']);
  assert.equal(b.e().state.memo.ref, 102000);
  await b.m.start('s1');
  await b.tick(101000);
  assert.equal(b.pos().buys, 1);
  await b.tick(100000);
  b.make();
  await b.m.start('s1');
  await b.tick(100000);
  assert.deepEqual([b.pos().buys, b.pos().lastBuy], [2, 100000]);
  await b.tick(101600);
  await b.tick(103000);
  b.make();
  await b.m.start('s1');
  assert.deepEqual([b.pos().stage, b.e().state.memo.peak], [2, 103000]);
  await b.tick(102500);
  assert.equal(b.pos(), null);
});

test('사람이 멈췄다 시작하면 기준 고점을 새로 잡는다', async () => {
  const b = bench();
  await b.m.start('s1');
  await b.tick(110000);
  b.m.stop('s1');
  b.prices['KRW-BTC'] = 100000;
  await b.m.start('s1');
  await b.tick(99500);
  assert.equal(b.pos(), null);
  assert.equal(b.e().state.memo.ref, 100000);
});

test('주문 직후 꺼짐: 체결된 매수는 잔고로 찾아 넣고(다시 사지 않음), 체결 안 됐으면 그냥 이어 간다', async () => {
  for (const filled of [true, false]) {
    const b = bench();
    await b.m.start('s1');
    const real = b.broker.marketBuy.bind(b.broker);
    let snap = null;
    b.broker.marketBuy = async (m, k) => {
      if (filled) await real(m, k);
      snap = structuredClone(b.saved); // 이 순간의 디스크
      return new Promise(() => {});
    };
    b.now += 2000;
    b.prices['KRW-BTC'] = 99000;
    b.m.onPrice('KRW-BTC');
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    assert.equal(snap.slots.s1.pendingOrder.side, 'buy');
    b.saved = snap;
    b.broker.marketBuy = real;
    b.make();
    await b.m.start('s1');
    await settle(b.m);
    assert.equal(b.e().state.pendingOrder, null);
    // 체결 안 됐던 쪽은 시작하면서 규칙대로 한 번 산다 → 둘 다 정확히 1번만 보유
    assert.equal(b.pos().buys, 1, String(filled));
    assert.ok(Math.abs(b.pos().qty - b.paper.coins.BTC.qty) < 1e-8, String(filled));
  }
});

test('저장이 안 되면 사지 않는다(재시작 때 두 번 살 수 있으므로). 파는 것은 한다', async () => {
  let broken = true;
  const b = bench({ commit: () => { if (broken) throw new Error('ENOSPC'); } });
  await b.m.start('s1');
  await b.tick(99000);
  assert.equal(b.pos(), null);
  assert.equal(b.paper?.coins?.BTC, undefined);
  broken = false;
  await b.tick(99000, 'KRW-BTC', 31000);
  assert.equal(b.pos().buys, 1);
  broken = true;
  await b.tick(101000);
  assert.equal(b.pos().stage, 2);
});

test('중복 매수 방지: 주문 줄에서 기다리는 사이 수동으로 샀으면 자동 매수는 취소된다', async () => {
  const b = bench();
  await b.m.start('s1');
  let open;
  const gate = new Promise((r) => { open = r; });
  const hold = b.m.lock(() => gate);
  const manual = b.m.manualBuy('s1', { krw: 19000, expectNew: true });
  b.now += 2000;
  b.prices['KRW-BTC'] = 99000;
  b.m.onPrice('KRW-BTC');
  open();
  await hold;
  assert.equal((await manual).ok, true);
  await settle(b.m);
  assert.equal(b.pos().buys, 1);
  assert.equal(b.count('buy'), 1);
});

test('수동 매수: 횟수·마지막 매수가에 들어가고, 한도 초과·2단계·추세 아래면 거부한다', async () => {
  const b = bench();
  assert.equal((await b.m.manualBuy('s1', { krw: 19000 })).ok, true);
  assert.equal((await b.m.manualBuy('s1', { krw: 19000, expectAdd: true })).position.buys, 2);
  assert.match((await b.m.manualBuy('s1', { krw: 25000, expectAdd: true })).error, /한도/);
  await b.m.start('s1');
  await b.tick(101200);
  assert.equal(b.pos().stage, 2);
  assert.match((await b.m.manualBuy('s1', { krw: 6000, expectAdd: true })).error, /절반/);
  await b.e().sellPosition(); // 수동 매도로 0 → 처음 상태로 계속 대기
  assert.deepEqual([b.pos(), b.e().running, b.e().state.memo], [null, true, { ref: 101200 }]);
  const c = bench();
  c.up = false;
  assert.match((await c.m.manualBuy('s1', { krw: 19000, startAfter: true })).error, /추세/);
  assert.equal(c.pos(), null);
});

// ---------- 한도 ----------
const two = () => [defaultSlot('s1', 'KRW-BTC'), defaultSlot('s2', 'KRW-ETH')];

test('전체 손실 한도: 실현+평가가 한도 합의 정한 비율에 닿으면 전 종목을 팔고 멈추고, 사람이 시작하면 0부터 다시 센다', async () => {
  const b = bench({ slots: two(), params: { splits: 1 }, account: { maxLossPct: 10 } }); // 한도 합 120,000 → −12,000
  await b.m.startAll();
  await b.tick(99000);
  await b.tick(99000, 'KRW-ETH');
  assert.ok(b.pos('s1') && b.pos('s2'));
  b.prices['KRW-ETH'] = 90000; // −9% ≈ −5,500
  await b.tick(90000);
  assert.equal(b.m.runningCount, 2);
  await b.tick(80000); // −19% − 9%
  assert.equal(b.m.runningCount, 0);
  assert.deepEqual([b.pos('s1'), b.pos('s2')], [null, null]);
  assert.equal(b.halts.filter((h) => h.all).length, 1);
  assert.equal(b.m.guard.tripped.selling, false);
  for (let i = 0; i < 3; i++) await b.beat();
  assert.equal(b.m.runningCount, 0);
  b.make();
  assert.ok(b.m.guard.tripped); // 껐다 켜도 멈춘 채
  assert.deepEqual(b.m.restored, []);
  await b.m.start('s1');
  assert.deepEqual([b.m.guard.realized, b.m.guard.tripped], [0, null]);
  await b.beat();
  assert.equal(b.m.runningCount, 1);
});

test('전체 손실 한도: 파는 데 실패하면 다시 시도하고, 파는 동안은 시작할 수 없다. 실거래는 꺼졌다 켜지면 스스로 팔지 않는다', async () => {
  const b = bench({ params: { splits: 1 }, account: { maxLossPct: 10 } });
  await b.m.start('s1');
  await b.tick(99000);
  const sell = b.broker.marketSell.bind(b.broker);
  b.broker.marketSell = async () => { throw new BrokerError('거절', 'x'); };
  await b.tick(85000);
  assert.ok(b.pos());
  assert.equal(b.m.guard.tripped.selling, true);
  await assert.rejects(b.m.start('s1'), /파는 중/);
  assert.equal((await b.m.manualBuy('s1', { krw: 6000, expectAdd: true })).ok, false);
  const snap = structuredClone(b.saved);
  b.broker.marketSell = sell;
  await b.beat(11000);
  assert.equal(b.pos(), null);

  const c = bench({ mode: 'live', saved: snap, broker: { kind: 'live', marketSell: () => assert.fail('팔면 안 됨'), getBalance: async () => ({ krw: 0, coins: {} }) } });
  await c.beat(11000);
  assert.ok(c.pos());
  assert.ok(c.logs.some((l) => l.kind === 'error' && /모두 팔거나 해제할 때까지/.test(l.msg)));
});

test('하루 한도: 멈추지 않고 새 매수만 쉬며, 보유분은 계속 팔고, 날짜가 바뀌면 다시 산다', async () => {
  const b = bench({ slots: two(), account: { dailyMaxOrders: 3 } });
  await b.m.startAll();
  await b.tick(99000);
  await b.tick(99000, 'KRW-ETH');
  assert.equal(b.pos('s2'), null);
  assert.equal(b.m.runningCount, 2);
  assert.equal(b.halts.length, 1);
  await b.tick(101000);
  assert.equal(b.pos().stage, 2);
  b.now = Date.UTC(2026, 11, 1, 15, 0, 5); // KST 자정
  await b.beat(0);
  await b.tick(97000, 'KRW-ETH');
  assert.equal(b.pos('s2').buys, 1);
});

test('봉을 못 받으면 사지 않고 다시 받으며, 멈추지 않는다', async () => {
  const b = bench();
  await b.m.start('s1');
  b.fail = Object.assign(new Error('끊김'), { status: 500 });
  b.now += 2 * HOUR;
  await b.beat(0);
  await b.tick(95000);
  assert.equal(b.pos(), null);
  b.fail = null;
  await b.beat(11000);
  await b.tick(95000);
  assert.equal(b.pos().buys, 1);
});

// ---------- 실거래 브로커 ----------
test('결과를 놓친 실거래 주문: 주문 번호로 다시 조회해 체결이면 반영, 처리 중이면 시작을 막는다', async () => {
  let state = 'wait';
  const order = () => ({ uuid: 'u1', side: 'bid', state, executed_volume: state === 'cancel' ? '0.2' : '0', paid_fee: '9.995', trades: state === 'cancel' ? [{ funds: '19800', volume: '0.2' }] : [] });
  const json = (d) => ({ ok: true, status: 200, json: async () => ({ ok: true, data: d }) });
  const broker = new LiveBroker({
    getToken: () => 't', sleep: async () => {}, pollMax: 2,
    fetchImpl: async (url, o) => {
      if (o.method === 'POST') return json({ uuid: 'u1' });
      if (url.includes('/api/order?')) return json(order());
      if (url.includes('/api/chance')) return json({ bid_fee: '0.0005', ask_fee: '0.0005' });
      return json([{ currency: 'KRW', balance: '100000', locked: '0' }]);
    }
  });
  const b = bench({ mode: 'live', broker });
  await b.m.start('s1');
  await b.tick(99000);
  assert.equal(b.e().status, 'error');
  assert.equal(b.e().state.pendingOrder.uuid, 'u1');
  await assert.rejects(b.m.start('s1'), /처리 중/);
  assert.match((await b.m.manualBuy('s1', { krw: 6000 })).error, /처리 중/);
  state = 'cancel';
  await b.m.start('s1');
  assert.deepEqual([b.pos().qty, b.pos().lastBuy, b.pos().buys], [0.2, 99000, 1]);
  assert.equal(b.e().state.pendingOrder, null);
});

// ---------- 백테스트 ----------
const fx = JSON.parse(fs.readFileSync(new URL('./fixtures/pullback-dip.json', import.meta.url)));
const hours = fx.bars.map(([o, h, l, c], i) => ({ t: (fx.t0 + i * 3600) * 1000, o, h, l, c }));

test('백테스트: 참조 구현(alt.py dip)의 결과와 1e-9 안에서 같다', () => {
  for (const { splits, gapMult, start, r } of fx.cases) {
    const x = runBacktest(hours, 'pullback', { maDays: 50, splits, gapMult }, { startIndex: start, initialKrw: 1 });
    [x.finalEquity, x.mdd, x.tradeCount, x.wins, x.exposure].forEach((v, i) => {
      assert.ok(Math.abs(v - r[i]) <= 1e-9 * Math.max(1e-12, Math.abs(r[i])), `${splits}/${gapMult} ${i}: ${v} vs ${r[i]}`);
    });
  }
});

test('백테스트: 일봉을 따로 줘도 같은 결과, 짧은 자료는 거래 없이 끝난다', () => {
  const o = { startIndex: 1224 };
  const a = runBacktest(hours, 'pullback', { splits: 3, gapMult: 1.5 }, o);
  const b = runBacktest(hours.slice(1200), 'pullback', { splits: 3, gapMult: 1.5 }, { days: daysFromHours(hours), startIndex: 24 });
  assert.equal(a.tradeCount, b.tradeCount);
  assert.ok(Math.abs(a.totalReturn - b.totalReturn) < 1e-9);
  assert.equal(runBacktest(hours.slice(0, 10), 'pullback').tradeCount, 0);
});
