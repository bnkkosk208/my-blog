// 이익이면 하루 더(spec 10장): 오전 9시 판단의 값 경계, 저장과 재시작, 봉이 늦거나 빠짐, 주문, 돈, 알림. 가짜 시세만 쓴다
// 실행: node --test tests/hold.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import * as S from '../lib/strategies.js';
import { normalizeCandles } from '../lib/candles.js';
import { notifyPlan } from '../ui/notify.js';
import { cardView } from '../ui/points.js';
import { buildReport } from '../server/report.js';
import { formatDailyText } from '../lib/notify-format.js';
import { bench, dayBars, settle, fakeLive, orderError, SEC, MIN, HOUR, DAY, D0, T0, BTC, ETH, OPEN, TARGET } from './helpers.js';

const NINE = D0 + DAY;
const STOP = TARGET * 0.95;
/** 이익이고 오른 하루, 이익이지만 내린 하루, 손해인 하루 */
const UP = { o: OPEN, c: 110000 };
const DOWN = { o: 111000, c: 110000 };
const LOSS = { o: 90000, c: 104000 };

/** 끝난 하루 봉에 덮어쓸 값: over[D0에서 며칠 뒤]. 오늘 봉은 그대로라 목표가가 바뀌지 않는다 */
const setBars = (c, over) => { c.bars = (day) => dayBars(day).map((d) => (d.t < day ? { ...d, ...over[(d.t - D0) / DAY] } : d)); };
async function bought(over = { 0: UP, 1: UP, 2: UP, 3: UP }, o = {}) {
  const c = bench(o);
  setBars(c, over);
  await c.start();
  await c.tick(TARGET);
  assert.ok(c.pos(), '샀다');
  c.prices[BTC] = 110000;
  return c;
}
const live = async (over, o = {}) => {
  const broker = fakeLive();
  broker.ledger = async () => ({ dryRun: false, pending: false, qty: broker.coins.BTC?.qty || 0 });
  return { broker, c: await bought(over, { mode: 'live', broker, ...o }) };
};
/** 9시 판단에서 하루 더로 정한 상태 */
const kept = async (over, o) => {
  const c = await bought(over, o);
  await c.go(NINE + 5 * SEC);
  assert.equal(c.pos()?.kept, NINE, '하루 더');
  return c;
};
const sells = (c) => c.fills('sell').map((l) => l.sell);

// ---------- 값 경계 ----------
const POS = { qty: 1, avgPrice: 1000, cost: 1000, enteredAt: T0 };
const review = (d, o = {}) => S.reviewHold({ position: { ...POS, ...o.position }, days: [{ t: D0, ...d }, { t: NINE, o: 1, c: 1 }], now: NINE + 5 * SEC, feeRate: 0, ...o.args });

test('값: 이익 0원이면 팔고 바로 위면 하루 더. 살 때와 팔 때의 수수료를 뺀다', () => {
  assert.deepEqual([review({ o: 900, c: 1000 }).action, review({ o: 900, c: 1000 }).why], ['sell', 'loss']);
  assert.deepEqual(review({ o: 900, c: 1001 }), { action: 'keep', why: '', day: NINE });
  const fee = { args: { feeRate: 0.0005 }, position: { cost: 1000.5 } };
  assert.equal(review({ o: 900, c: 1001 }, fee).why, 'loss', '1001 × 0.9995 = 1000.4995 < 1000.5');
  assert.equal(review({ o: 900, c: 1002 }, fee).action, 'keep');
  assert.equal(review({ o: 0.1, c: 0.3 }, { position: { qty: 3, cost: 0.9 } }).why, 'loss', '소수 계산 오차로 이익이 되지 않는다');
});

test('값: 종가가 시가와 같으면 팔고 바로 위면 하루 더. 잘못된 값과 빠진 봉은 판다', () => {
  assert.equal(review({ o: 1100, c: 1100 }).why, 'down');
  assert.equal(review({ o: 1099, c: 1100 }).action, 'keep');
  for (const d of [{ o: 0, c: 1100 }, { o: 1000, c: NaN }, { o: 1000 }, { t: D0 - DAY, o: 1000, c: 1100 }]) assert.equal(review(d).why, 'missing');
});

test('값: 오늘 봉이 없으면 어제 봉이 끝난 값인지 몰라 정하지 않는다', () => {
  assert.equal(S.reviewHold({ position: POS, days: [{ t: D0, ...UP }], now: NINE + 5 * SEC }).action, 'wait');
  assert.equal(S.reviewHold({ position: POS, days: [], now: NINE + 5 * SEC }).action, 'wait');
});

test('봉: 오늘 봉은 생겼는데 어제 봉이 아직 끝난 값이 아니면(오늘 봉에 적힌 앞날의 종가와 다름) 기다렸다가 끝난 값으로 정한다', async () => {
  assert.equal(normalizeCandles([{ candle_date_time_utc: '2026-12-02T00:00:00', prev_closing_price: 7 }])[0].prev, 7);
  for (const [early, final, holds] of [[UP, DOWN, false], [LOSS, UP, true]]) {
    const c = await bought({ 0: final });
    const full = c.bars;
    const prev = (list) => list.map((d, i) => (i ? { ...d, prev: full(NINE)[i - 1].c } : d));
    c.bars = (day) => prev(full(day)).map((d) => (d.t === D0 ? { ...d, ...early, c: early.c + 1 } : d));
    await c.go(NINE + MIN);
    assert.deepEqual([!!c.pos(), c.pos().kept, c.pos().exit], [true, undefined, undefined]);
    c.bars = (day) => prev(full(day));
    await c.go(NINE + 3 * MIN);
    assert.deepEqual([c.pos()?.kept, sells(c)], holds ? [NINE, []] : [undefined, ['day']]);
  }
});

test('값: 저장된 kept가 잘못돼 있으면 없는 것으로 보고 산 날부터 다시 정한다', () => {
  for (const bad of [undefined, null, NaN, '어제', 0, -1]) assert.equal(S.nextReviewAt({ ...POS, kept: bad }), NINE, String(bad));
  assert.equal(S.nextReviewAt({ ...POS, kept: NINE }), NINE + DAY);
  assert.deepEqual([S.heldDays(POS, T0), S.heldDays(POS, NINE - 1), S.heldDays(POS, NINE), S.heldDays(POS, NINE + DAY)], [1, 1, 2, 3]);
});

// ---------- 하루 더와 매도 ----------
test('하루 더: 이익이고 오른 날은 들고 가고, 낮에 손해가 돼도 그날은 9시 규칙으로 팔지 않는다', async () => {
  const c = await kept();
  assert.deepEqual([c.day().day, c.day().status, c.day().why], [NINE, 'done', 'kept']);
  c.prices[BTC] = STOP + 100;
  await c.go(NINE + DAY - SEC);
  assert.deepEqual([!!c.pos(), sells(c)], [true, []]);
});

test('하루 더: 이익이지만 내린 날과 손해인 날은 판다. 판 뒤 새 날의 조건이 맞으면 그날 다시 산다', async () => {
  for (const day of [DOWN, LOSS]) {
    const c = await bought({ 0: day });
    c.prices[BTC] = OPEN;
    await c.go(NINE + 5 * SEC);
    assert.deepEqual([c.pos(), sells(c)], [null, ['day']]);
    c.bars = (d) => dayBars(d);
    await c.go(NINE + MIN);
    assert.equal(c.notices('day')[0].why, undefined);
    assert.equal(c.day().status, 'ready');
    await c.tick(c.day().target);
    assert.ok(c.pos());
  }
});

test('하루 더: 사흘 연속 들고 간 뒤 내린 날에 판다. 산 가격과 손절선은 그대로다', async () => {
  const c = await bought({ 0: UP, 1: UP, 2: UP, 3: DOWN });
  for (let n = 1; n <= 3; n++) {
    await c.go(D0 + n * DAY + 5 * SEC);
    assert.deepEqual([c.pos().kept, c.pos().avgPrice, S.heldDays(c.pos(), c.now)], [D0 + n * DAY, TARGET, n + 1]);
  }
  await c.go(D0 + 4 * DAY - SEC);
  assert.ok(c.pos());
  await c.beat(5 * SEC);
  assert.deepEqual([c.pos(), sells(c), c.fills('buy').length], [null, ['day'], 1]);
  assert.equal(c.notices('keep').length, 3);
});

test('하루 더인 날 손절하거나 직접 팔면 그날은 목표가에 닿아도, 다시 켜도 사지 않는다', async () => {
  for (const how of ['stop', 'manual']) {
    const c = await kept();
    if (how === 'stop') await c.tick(STOP);
    else assert.equal((await c.e().sellPosition()).ok, true);
    assert.deepEqual([c.pos(), sells(c)], [null, [how]]);
    c.prices[BTC] = OPEN;
    await c.go(c.now + 5 * MIN);
    await c.tick(TARGET * 1.5);
    c.reopen(c.now + MIN);
    c.prices[BTC] = OPEN;
    await c.start();
    await c.tick(TARGET * 1.5);
    assert.equal(c.fills('buy').length, 1, how);
  }
});

// ---------- 하루 봉을 기다림 ----------
test('봉: 9시 전에 보낸 요청의 답은 쓰지 않고, 오늘 봉이 생긴 뒤의 값으로 정한다', async () => {
  const c = await bought();
  await c.go(NINE - SEC);
  // 9시 직전에 보낸 요청이 9시를 넘겨 끝나지 않은 값(오른 것으로 보임)을 가져온다
  let open;
  c.gate = new Promise((r) => { open = r; });
  c.e().state.day = S.freshDay(D0);
  c.m.heartbeat();
  await new Promise((r) => setTimeout(r, 5));
  c.gate = null;
  setBars(c, { 0: DOWN });
  c.now = NINE + SEC;
  c.quote(BTC);
  open();
  await settle(c.m);
  assert.ok(c.pos());
  assert.equal(c.pos().kept, undefined);
  await c.beat(4 * SEC);
  assert.deepEqual([c.pos(), sells(c)], [null, ['day']]);
});

test('봉: 오늘 봉이 아직 없으면 다시 받고, 5분 안에 오면 그 값으로 정한다', async () => {
  const c = await bought();
  const full = c.bars;
  c.bars = (day) => full(day).filter((d) => d.t < NINE);
  await c.go(NINE + 4 * MIN);
  assert.deepEqual([!!c.pos(), c.pos().kept, c.pos().exit], [true, undefined, undefined]);
  c.bars = full;
  await c.go(NINE + 5 * MIN - SEC);
  assert.equal(c.pos().kept, NINE);
  await c.go(NINE + HOUR);
  assert.ok(c.pos());
});

test('봉: 끝내 안 오면 첫 새 시세 5분 뒤에 팔고 까닭을 적는다. 조회 오류와 일시 차단도 같다', async () => {
  for (const fail of [Object.assign(new Error('차단'), { status: 418 }), Object.assign(new Error('한도'), { status: 429 }), new Error('끊김'), null]) {
    const c = await bought();
    if (fail) c.fail = fail;
    else c.bars = () => [];
    await c.go(NINE);
    await c.go(NINE + 5 * MIN - SEC);
    assert.ok(c.pos());
    await c.beat(SEC);
    assert.deepEqual([c.pos(), sells(c)], [null, ['day']]);
    assert.match(c.fills('sell')[0].msg, /지난 하루 값을 못 받아 팔았어요/);
    assert.match(notifyPlan(c.notices('day')[0], { on: true, paper: true }).text, /9시 매도[\s\S]*지난 하루 값을 못 받아 팔았어요/);
    assert.equal(c.notices('sell-fail').length, 0);
  }
});

test('봉: 5분은 첫 새 시세부터 센다. 시세가 없으면 팔지 못한 것을 알리고, 하루 더로 정하면 실패 표시를 지운다', async () => {
  const c = await bought();
  await c.go(NINE - 40 * SEC);
  await c.go(NINE + 20 * MIN, { quiet: [BTC, ETH] });
  assert.deepEqual([!!c.pos(), c.notices('sell-fail').length], [true, 1]);
  assert.match(c.notices('sell-fail')[0].msg, /9시 판단을 5분 넘게/);
  await c.beat();
  assert.deepEqual([c.pos().kept, c.pos().failTold], [NINE, undefined]);
});

test('봉: 답이 오지 않는 요청이 있어도 5분 뒤에는 판다', async () => {
  const c = await bought();
  await c.go(NINE);
  c.gate = new Promise(() => {});
  for (let i = 0; i < 16; i++) await c.beat(20 * SEC);
  assert.deepEqual([c.pos(), sells(c)], [null, ['day']]);
});

test('봉: 기다리는 동안에도 손절선에 닿으면 바로 손절하고, 그날은 다시 사지 않는다', async () => {
  const c = await bought();
  c.fail = new Error('늦음');
  await c.go(NINE + MIN);
  await c.tick(STOP);
  assert.deepEqual([c.pos(), sells(c)], [null, ['stop']]);
  c.fail = null;
  c.prices[BTC] = OPEN;
  await c.go(c.now + 2 * MIN);
  await c.tick(TARGET * 1.5);
  assert.equal(c.fills('buy').length, 1);
});

test('봉: 받는 사이 손절선에 닿았으면 하루 더로 바꾸지 않는다', async () => {
  const { c, broker } = await live();
  await c.go(NINE);
  let open;
  c.gate = new Promise((r) => { open = r; });
  await c.beat(4 * SEC);
  broker.always.sell = () => { throw orderError({ status: 500 }); };
  await c.tick(STOP);
  open();
  c.gate = null;
  await settle(c.m);
  assert.deepEqual([c.pos().exit.kind, c.pos().kept], ['stop', undefined]);
});

// ---------- 재시작 ----------
test('재시작: 판단하기 전에 꺼졌으면 켜진 뒤 정하고, 정한 뒤에 꺼졌으면 같은 날을 다시 정하지 않는다', async () => {
  const before = await bought();
  await before.go(NINE + SEC);
  before.reopen(NINE + 2 * SEC);
  await before.start(['s1']);
  await before.beat(5 * SEC);
  assert.equal(before.pos().kept, NINE);

  const after = await kept();
  setBars(after, { 0: DOWN });
  after.reopen(NINE + 10 * MIN);
  await after.start(['s1']);
  await after.go(NINE + HOUR);
  assert.deepEqual([!!after.pos(), after.notices('keep').length], [true, 1]);
});

test('재시작: 팔기로 정한 뒤 꺼지면, 켜졌을 때 값이 올랐어도 봉을 다시 보지 않고 판다', async () => {
  const { c, broker } = await live({ 0: DOWN });
  broker.always.sell = () => { throw orderError({ status: 500 }); };
  await c.go(NINE + 10 * SEC);
  assert.equal(c.pos().exit.kind, 'day');
  delete broker.always.sell;
  setBars(c, { 0: UP });
  c.reopen(NINE + MIN);
  c.prices[BTC] = 150000;
  await c.start(['s1']);
  await c.beat();
  assert.deepEqual([c.pos(), sells(c)], [null, ['day']]);
});

for (const [name, over, days, want] of [
  ['하루 꺼짐, 오름', { 0: UP }, 1, 'keep'],
  ['사흘 꺼짐, 모두 오름', { 0: UP, 1: UP, 2: UP }, 3, 'keep'],
  ['사흘 꺼짐, 가운데 날 내림', { 0: UP, 1: DOWN, 2: UP }, 3, 'sell'],
  ['사흘 꺼짐, 첫날 손해', { 0: LOSS, 1: UP, 2: UP }, 3, 'sell'],
  ['사흘 꺼짐, 가운데 봉 빠짐', { 0: UP, 1: null, 2: UP }, 3, 'missing']
]) {
  test(`재시작: 놓친 9시를 오래된 것부터 정한다 - ${name}`, async () => {
    const c = await bought(over);
    if (want === 'missing') {
      const all = c.bars;
      c.bars = (day) => all(day).filter((d) => d.t !== D0 + DAY);
    }
    c.reopen(D0 + days * DAY + 2 * HOUR);
    c.prices[BTC] = 111000;
    await c.start(['s1']);
    if (want === 'keep') {
      assert.deepEqual([c.pos().kept, c.notices('keep').length], [D0 + days * DAY, 1]);
      return;
    }
    assert.deepEqual([c.pos(), sells(c)], [null, ['day']]);
    assert.equal(/못 받아/.test(c.fills('sell')[0].msg), want === 'missing');
  });
}

test('재시작: 파는 것만 하는 상태에서도 확인을 마친 뒤 똑같이 정하고, 실제 수수료율을 쓴다', async () => {
  for (const [over, holds] of [[{ 0: UP, 1: UP }, true], [{ 0: DOWN }, false]]) {
    const { c, broker } = await live(over, { markets: [BTC] });
    c.reopen(NINE + 10 * MIN);
    broker.getChance = async () => ({ bidFee: 0.001 });
    broker.balanceFail = new Error('잔고 모름');
    c.m.resumeSelling(c.m.restored);
    for (let i = 0; i < 40; i++) await c.beat(10 * SEC);
    assert.deepEqual([c.st().sellOnly, c.pos().kept, c.pos().exit], ['check', undefined, undefined], '확인하기 전에는 정하지도 팔지도 않는다');
    broker.balanceFail = null;
    for (let i = 0; i < 8; i++) await c.beat(10 * SEC);
    assert.deepEqual([c.st().sellOnly, c.e().feeRate, c.pos()?.kept], ['on', 0.001, holds ? NINE : undefined]);
    assert.equal(broker.count('sell'), holds ? 0 : 1);
    if (!holds) continue;
    c.reopen(NINE + DAY + MIN);
    c.m.resumeSelling(c.m.restored);
    for (let i = 0; i < 3; i++) await c.beat(5 * SEC);
    assert.deepEqual([c.pos().kept, c.st().sellOnly, broker.count('buy')], [NINE + DAY, 'on', 1]);
  }
});

test('v0.2.0 저장 자료: 보유와 손절 중이던 것을 그대로 읽고 다음 9시부터 새 규칙을 쓴다', async () => {
  // v0.2.0 엔진이 저장한 모양 그대로(kept 없음)
  const position = { market: BTC, qty: 0.96106, avgPrice: TARGET, enteredAt: T0, cost: 99999.99, dryRun: false };
  const slot = { running: true, position, dust: null, day: { day: D0, status: 'done', why: 'bought', open: OPEN, target: TARGET, ma: 98000, close: 99900, touchedAt: T0 }, tradeNo: 1, last: null, realizedPnl: 0, lastBeat: T0, error: null, buyBlock: '', exitOnly: false, sellOnly: '', pendingOrder: null };
  const saved = (o) => ({ version: 2, slots: { s1: { ...slot, position: { ...position, ...o } } }, wasRunning: ['s1'] });
  const open = async (o) => {
    const c = bench({ saved: saved(o), now: T0 + HOUR, markets: [BTC] });
    c.paper = { krw: 100000, coins: { BTC: { qty: 0.96106, avgPrice: TARGET } }, initialKrw: 200000, trades: [] };
    c.make();
    setBars(c, { 0: UP });
    c.prices[BTC] = 110000;
    await c.start(['s1']);
    return c;
  };
  const c = await open();
  assert.ok(c.pos());
  await c.go(NINE + 5 * SEC);
  assert.equal(c.pos().kept, NINE);
  const s = await open({ exit: { kind: 'stop', at: T0 } });
  await s.beat();
  assert.deepEqual([s.pos(), sells(s)], [null, ['stop']]);
});

// ---------- 주문 ----------
test('주문: 팔기로 정한 뒤에는 되올라도, 주문이 실패해도, 날이 바뀌어도 다시 정하지 않고 판다', async () => {
  const { c, broker } = await live({ 0: DOWN, 1: UP });
  broker.always.sell = () => { throw orderError({ status: 500 }); };
  await c.go(NINE + 10 * SEC);
  c.prices[BTC] = 150000;
  await c.go(NINE + DAY + MIN);
  assert.deepEqual([c.pos().exit.kind, c.pos().kept, broker.count('buy')], ['day', undefined, 1]);
  assert.equal(c.notices('sell-fail').length, 1);
  delete broker.always.sell;
  await c.go(c.now + 2 * MIN);
  assert.deepEqual([c.pos(), sells(c)], [null, ['day']]);
});

test('주문: 9시 매도가 일부만 체결되면 나머지는 9시 판단 없이 계속 판다', async () => {
  const { c, broker } = await live({ 0: DOWN, 1: UP });
  broker.next.sell = (fill) => fill(0.4);
  await c.go(NINE + 5 * SEC);
  assert.deepEqual([c.pos().exit.kind, c.pos().qty > 0], ['day', true]);
  c.reopen(NINE + DAY + MIN);
  await c.start(['s1']);
  await c.beat(10 * SEC);
  assert.deepEqual([c.pos(), sells(c), c.notices('keep').length], [null, ['day', 'day'], 0]);
});

test('주문: 결과를 모르는 9시 매도는 확인한 뒤에만 다시 팔고, 팔린 것을 두 번 팔지 않는다', async () => {
  for (const filled of [true, false]) {
    const { c, broker } = await live({ 0: DOWN });
    broker.next.sell = (fill) => {
      if (filled) fill();
      throw orderError({ code: 'unconfirmed' });
    };
    await c.go(NINE + 2 * MIN);
    assert.deepEqual([c.pos(), broker.count('sell'), sells(c).length], [null, filled ? 1 : 2, 1]);
  }
});

test('주문: 하루 더로 정할 때는 주문을 내지 않고, 수수료율은 거래소가 준 값을 쓴다', async () => {
  // 종가 104,104원: 수수료 0.05%씩이면 이익이 아니고 0%면 이익이다
  for (const [feeRate, holds] of [[0.0005, false], [0, true]]) {
    const broker = fakeLive({ feeRate });
    const c = await bought({ 0: { o: 103000, c: 104104 } }, { mode: 'live', broker });
    c.e().feeRate = feeRate;
    await c.go(NINE + 5 * SEC);
    assert.deepEqual([!!c.pos(), broker.count('sell')], [holds, holds ? 0 : 1], `${feeRate}`);
  }
});

// ---------- 돈 ----------
test('돈: 한 종목을 들고 가도 9시 판단 뒤 몫을 정하고, 다른 종목은 쓸 수 있는 원화까지 산다', async () => {
  const c = await kept();
  await c.beat(5 * SEC);
  const { coins } = await c.broker.getBalance();
  const krw = c.cash();
  const total = krw + coins.BTC.qty * 110000;
  assert.deepEqual([c.m.shareOf('swing').day, c.m.shareOf('swing').krw], [NINE, Math.floor(total / 2)]);
  assert.ok(c.m.shareOf('swing').krw > krw, '몫이 남은 원화보다 크다');
  c.bars = (d) => dayBars(d);
  c.e('s2').recheck();
  await c.go(NINE + 2 * MIN);
  assert.equal(c.day('s2').status, 'ready');
  await c.tick(c.day('s2').target, ETH);
  assert.ok(c.pos('s2') && c.pos('s2').cost <= krw && c.pos('s2').cost > krw - 10);
  assert.ok(c.pos(), '들고 가는 종목은 그대로');
});

test('돈: 한 종목의 판단이 늦어도 다른 종목의 매수는 막히지 않는다', async () => {
  const c = await bought({});
  const { bars } = c;
  await c.go(NINE - SEC);
  c.m.getCandles = async (unit, market) => { if (market === BTC) throw new Error('늦음'); return bars(NINE); };
  await c.go(NINE + MIN);
  assert.deepEqual([!!c.pos(), c.m.shareOf('swing'), c.day('s2').status], [true, null, 'ready']);
  await c.tick(c.day('s2').target, ETH);
  assert.ok(c.pos('s2'));
});

// ---------- 알림과 화면 ----------
test('알림: 하루 더는 종목마다 하루 한 번이고 다시 켜도 겹치지 않는다', async () => {
  const c = await kept();
  c.reopen(NINE + HOUR);
  await c.start(['s1']);
  await c.go(NINE + DAY + 5 * SEC);
  const plans = c.notices('keep').map((l) => notifyPlan(l, { on: true, paper: true }, { korean: '비트코인' }));
  assert.equal(plans.length, 2);
  assert.equal(new Set(plans.map((p) => p.id)).size, 2);
  assert.match(plans[0].text, /^\[모의\] 하루 더 들고 가요 · 단타 비트코인\(BTC\)\n\+5,[\d,]+원\(\+5\.7%\)\n손절가 98,800원 · 내일 오전 9시에 다시 정해요\n/);
});

test('카드와 아침 요약: 며칠째 보유인지와 하루 더 들고 가는 것을 보인다', async () => {
  const c = await kept();
  const v = cardView({ state: c.st(), now: c.now, price: 110000, running: true });
  assert.deepEqual([v.small[0], v.small.at(-1)], ['2일째 보유', '9시 판단까지 24시간']);
  const at = NINE + 10 * MIN;
  const report = () => buildReport({ mode: 'live', now: at, slots: [{ id: 's1', market: BTC }], states: { s1: c.st() }, price: () => 110000 });
  assert.deepEqual([report().markets[0].holding.days, report().markets[0].holding.kept], [2, true]);
  assert.match(formatDailyText(report(), { now: at }), /단타 BTC 2일째 보유 \+5\.7% · 하루 더 들고 가요/);
  c.st().sellOnly = 'on';
  assert.match(formatDailyText(report(), { now: at }), /하루 더 들고 가요 · 파는 것만/);
});
