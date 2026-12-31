// 하루 돌파 규칙 필수 시험(spec 8장): 값 경계, 시각, 늦게 안 사기, 재시작, 주문, 돈. 가짜 시세만 쓴다
import test from 'node:test';
import assert from 'node:assert/strict';
import * as S from '../lib/strategies.js';
import { createPriceBook } from '../lib/price-book.js';
import { bench, dayBars, settle, fakeLive, orderError, SEC, MIN, HOUR, DAY, D0, T0, BTC, ETH, OPEN, TARGET } from './helpers.js';

const CUT = D0 + S.CUTOFF_MS;
const NINE = D0 + DAY;
const bought = async (o = {}) => {
  const c = bench(o);
  await c.start();
  await c.tick(TARGET);
  assert.ok(c.pos(), '목표가에서 샀다');
  return c;
};
const live = (o = {}) => {
  const broker = fakeLive(o.broker);
  return { broker, c: bench({ mode: 'live', ...o, broker }) };
};
/** 손절선 */
const STOP = TARGET * 0.95;

// ---------- 값 경계 ----------
const check = (days, { price = OPEN, high, day = S.freshDay(D0) } = {}) => S.checkDay(day, { ...S.splitDays(days, D0), price, high });

test('값: 목표가 = 오늘 시가 + 어제 폭의 60%. 같으면 사고 바로 아래면 사지 않는다', async () => {
  assert.equal(check(dayBars(D0)).target, TARGET);
  assert.equal(S.targetPrice(100, 10), 106);
  assert.equal(S.targetPrice(1001, 3), 1001 + 3 * 0.6, '소수를 반올림하지 않는다');
  assert.ok(S.reached(1002.8, S.targetPrice(1001, 3)) && !S.reached(1002.79, S.targetPrice(1001, 3)));
  for (const t of [S.STRATEGY.desc, S.RULES[1][1]]) assert.ok(t.includes('목표가(오늘 시가 + 어제 움직인 폭의 60%)에 닿으면'), t);
  assert.equal(S.reached(TARGET, TARGET), true);
  assert.equal(S.reached(TARGET - 1, TARGET), false);
  const c = bench();
  await c.start();
  await c.tick(TARGET - 1);
  assert.equal(c.pos(), null);
  await c.tick(TARGET);
  assert.equal(c.pos().avgPrice, TARGET);
  assert.equal(c.pos('s2'), null, '다른 종목은 그대로');
});

test('값: 어제 종가가 20일 평균과 같으면 쉬는 날, 바로 위면 살 수 있는 날', () => {
  const flat = (last) => {
    const days = dayBars(D0).map((d) => ({ ...d, c: 0.1 + 0.2 }));
    days[days.length - 2].c = last;
    return check(days);
  };
  assert.deepEqual([flat(0.1 + 0.2).status, flat(0.1 + 0.2).why], ['rest', 'trend'], '소수 오차로 위로 보이지 않는다');
  assert.equal(flat(0.3001).status, 'ready');
  const days = dayBars(D0).map((d) => ({ ...d, c: 1000 }));
  days[days.length - 2].c = 1001;
  assert.equal(check(days).status, 'ready');
  assert.equal(check(dayBars(D0, { up: false })).why, 'trend');
});

test('값: 손절선과 같으면 팔고, 바로 위면 팔지 않는다', async () => {
  assert.equal(S.stopHit(100000, 95000), true);
  assert.equal(S.stopHit(100000, 95001), false);
  const c = await bought();
  await c.tick(STOP + 1);
  assert.ok(c.pos());
  await c.tick(STOP);
  assert.equal(c.pos(), null);
  assert.equal(c.fills('sell')[0].sell, 'stop');
});

test('값: 산 가격은 수수료를 뺀 평균 체결가다(손절선이 수수료만큼 올라가지 않는다)', async () => {
  const c = await bought();
  assert.equal(c.pos().avgPrice, TARGET);
  assert.ok(c.pos().cost > c.pos().qty * TARGET);
  assert.equal(c.fills('buy')[0].stopLine, STOP);
});

test('값: 어제 고가=저가면 쉬는 날, 하루 봉 19개나 가운데가 빠지면 확인 중', () => {
  const flat = check(dayBars(D0, { range: 0 }));
  assert.deepEqual([flat.status, flat.why], ['rest', 'flat']);
  assert.deepEqual([check(dayBars(D0, { n: 19 })).status, check(dayBars(D0, { n: 19 })).why], ['checking', 'short']);
  assert.equal(check(dayBars(D0, { n: 20 })).status, 'ready');
  const hole = dayBars(D0, { n: 25 });
  hole.splice(12, 1);
  assert.equal(check(hole).status, 'checking', '중간에 빠진 날');
  assert.equal(check(dayBars(D0).filter((d) => d.t !== D0 - DAY)).status, 'checking', '어제 봉이 없음');
});

test('값: 0이나 잘못된 값으로는 정하지도 사고팔지도 않는다', async () => {
  for (const today of [{ o: 0 }, { h: 0 }, { o: NaN }, null]) assert.equal(check(dayBars(D0, { today })).status, 'checking');
  assert.equal(check(dayBars(D0), { price: 0 }).status, 'checking');
  const zero = dayBars(D0);
  zero[zero.length - 5].c = 0;
  assert.equal(check(zero).status, 'checking');
  for (const p of [0, NaN, undefined, -1, null]) {
    assert.equal(S.reached(p, TARGET), false);
    assert.equal(S.stopHit(OPEN, p), false);
    assert.equal(S.decide({ day: { ...S.freshDay(D0), status: 'ready', target: TARGET }, now: T0, price: p }).action, 'hold');
  }
  assert.equal(S.reached(OPEN, 0), false);
  const c = await bought();
  await c.tick(0);
  assert.ok(c.pos(), '값 0으로 손절하지 않는다');
});

test('값: 목표가는 한 번 정하면 그날 다시 확인해도 바뀌지 않는다', async () => {
  const c = bench();
  await c.start();
  c.bars = (day) => dayBars(day, { range: 9000, today: { o: 90000 } });
  c.e().recheck();
  await c.beat();
  assert.deepEqual([c.day().status, c.day().target, c.day().open], ['ready', TARGET, OPEN]);
});

// ---------- 옛 배수로 저장한 목표가(v0.4.0으로 올린 날) ----------
const OLD_TARGET = OPEN + (TARGET - OPEN) / S.TARGET_RATIO;
/** 켜서 준비된 봇의 저장 자료를 v0.3.0이 남긴 모양으로 바꾸고 앱을 닫았다 연다 */
const upgraded = async (over = {}) => {
  const c = bench();
  await c.start();
  const d = c.saved.slots.s1.day;
  delete d.ratio;
  Object.assign(d, { target: OLD_TARGET }, over);
  c.reopen(T0 + HOUR);
  assert.equal(c.day().target, d.target);
  return c;
};

test('올린 날: 옛 목표가로 준비됨이면 켤 때 저장한 시가와 새 배수로 다시 정하고, 그 값에 산다', async () => {
  const c = await upgraded();
  c.bars = (day) => dayBars(day, { today: { o: OPEN - 500 } });
  await c.start();
  assert.deepEqual([c.day().status, c.day().open, c.day().target], ['ready', OPEN, TARGET]);
  await c.tick(TARGET - 1);
  assert.equal(c.pos(), null);
  await c.tick(TARGET);
  assert.equal(c.pos().avgPrice, TARGET);
});

test('올린 날: 새 목표가를 이미 넘었으면(지금 값이든 오늘 고가든) 지나감이고 사지 않는다', async () => {
  for (const set of [(c) => { c.prices[BTC] = TARGET; }, (c) => { c.high[BTC] = TARGET; }]) {
    const c = await upgraded();
    set(c);
    await c.start();
    assert.deepEqual([c.day().status, c.day().why, c.day().target], ['passed', 'over', TARGET]);
    await c.tick(OPEN);
    await c.tick(OLD_TARGET);
    assert.equal(c.pos(), null);
  }
});

test('올린 날: 이미 산 날·끝남·지나감·쉬는 날은 옛 목표가까지 그대로 두고 사지 않는다', async () => {
  for (const [status, why] of [['done', 'bought'], ['done', 'stop'], ['passed', 'over'], ['rest', 'trend']]) {
    const c = await upgraded({ status, why });
    await c.start();
    await c.tick(OLD_TARGET);
    assert.deepEqual([c.day().status, c.day().why, c.day().target], [status, why, OLD_TARGET]);
    assert.equal(c.pos(), null, `${status} ${why}`);
  }
});

test('같은 배수로 다시 켜면 어제 봉이 다르게 와도 목표가가 같다', async () => {
  const c = bench();
  await c.start();
  c.reopen(T0 + HOUR);
  c.bars = (day) => dayBars(day, { range: 9000, today: { o: 90000 } });
  await c.start();
  assert.deepEqual([c.day().status, c.day().target, c.day().open], ['ready', TARGET, OPEN]);
});

// ---------- 시각 ----------
test('시각: 8:29:59까지 사고 8:30:00부터는 사지 않는다', async () => {
  assert.equal(S.canBuyAt(CUT - SEC, D0), true);
  assert.equal(S.canBuyAt(CUT, D0), false);
  assert.equal(S.canBuyAt(D0 - 1, D0), false, '다른 날');
  for (const [at, want] of [[CUT - SEC, true], [CUT, false]]) {
    const c = bench({ now: CUT - 10 * MIN });
    await c.start();
    await c.go(CUT - 10 * SEC);
    c.now = at - SEC;
    await c.tick(TARGET);
    assert.equal(!!c.pos(), want);
    if (!want) assert.deepEqual([c.day().status, c.day().why], ['done', 'late']);
  }
});

test('시각: 8:59:59에는 들고 있고, 9시가 지나 하루 봉을 받으면(3초 뒤) 이익이 아니라서 판다', async () => {
  const c = await bought();
  await c.go(NINE - SEC);
  assert.ok(c.pos());
  assert.deepEqual([S.reviewDue(c.pos(), NINE - 1), S.reviewDue(c.pos(), NINE)], [false, true]);
  await c.beat(SEC);
  assert.ok(c.pos(), '9:00:00에는 어제 봉이 아직 확정 전일 수 있다');
  await c.beat(3 * SEC);
  assert.equal(c.pos(), null);
  assert.equal(c.fills('sell')[0].sell, 'day');
});

test('시각: 8:29:59에 줄을 섰다가 8:30에 차례가 온 주문은 내지 않는다', async () => {
  const c = bench({ now: CUT - 10 * MIN });
  await c.start();
  await c.go(CUT - 2 * SEC);
  let open;
  c.m.lock(() => new Promise((r) => { open = r; }));
  await c.tick(TARGET);
  assert.equal(c.now, CUT - SEC);
  assert.equal(c.pos(), null);
  c.now = CUT;
  c.quote(BTC);
  open();
  await settle(c.m);
  assert.equal(c.fills('buy').length, 0);
  assert.equal(c.day().status, 'done');
});

test('시각: 잔고를 받는 사이 8:30이 돼도 사지 않는다', async () => {
  const { c, broker } = live({ now: CUT - 10 * MIN });
  await c.start();
  await c.go(CUT - 2 * SEC);
  let open;
  const real = broker.getBalance;
  broker.getBalance = () => new Promise((r) => { open = () => r(real()); });
  await c.tick(TARGET);
  c.now = CUT;
  open();
  await settle(c.m);
  assert.equal(broker.count('buy'), 0);
});

test('시각: 하루 봉을 끝내 받지 못해도 첫 새 시세 5분 뒤에 판다', async () => {
  const c = await bought();
  c.fail = new Error('늦음');
  await c.go(NINE);
  await c.go(NINE + 5 * MIN - SEC);
  assert.ok(c.pos());
  await c.beat(SEC);
  assert.equal(c.pos(), null);
  assert.equal(c.fills('sell')[0].sell, 'day');
  assert.equal(c.day().status, 'checking', '새 날의 봉을 못 받아 사지 않는다');
  await c.tick(TARGET * 2);
  assert.equal(c.pos(), null);
});

test('시각: 9시와 손절이 함께 맞으면 판단을 기다리지 않고 손절로 한 번만 판다', async () => {
  const c = await bought();
  await c.go(NINE - SEC);
  c.prices[BTC] = 50000;
  await c.beat(SEC);
  await c.beat(10 * SEC);
  assert.deepEqual(c.fills('sell').map((l) => l.sell), ['stop']);
});

test('시각: 9시 앞에 보내 9시 뒤에 확인된 매수는 보낸 날의 것이라 바로 9시 매도한다', async () => {
  const { c, broker } = live();
  await c.start();
  broker.next.buy = (fill) => {
    fill();
    throw orderError({ code: 'unconfirmed' });
  };
  await c.tick(TARGET);
  assert.equal(c.pos(), null);
  assert.ok(c.st().pendingOrder);
  const sentAt = c.now;
  c.reopen(NINE + 10 * MIN);
  await c.start(['s1']);
  await c.beat(SEC);
  assert.equal(c.fills('buy').length, 1);
  assert.equal(c.fills('buy')[0].sellAt, S.dayOf(sentAt) + DAY);
  assert.deepEqual(c.fills('sell').map((l) => l.sell), ['day']);
  assert.equal(c.day().day, NINE, '새 날은 새로 시작한다');
  assert.notEqual(c.day().status, 'done');
});

test('시각: 9시에 판 뒤 새 날의 조건이 맞으면 그날 다시 산다', async () => {
  const c = await bought();
  c.prices[BTC] = OPEN;
  await c.go(NINE + 4 * SEC);
  assert.equal(c.pos(), null);
  await c.go(NINE + MIN);
  assert.equal(c.day().status, 'ready');
  await c.tick(TARGET);
  assert.ok(c.pos());
  assert.equal(c.fills('buy').length, 2);
});

for (const skew of [10 * MIN, -10 * MIN]) {
  test(`시계: 기기가 10분 ${skew > 0 ? '빠르면' : '느리면'} 새로 사지 않고 알리며, 파는 것은 업비트 시각으로 한다`, async () => {
    const c = await bought();
    await c.go(NINE - 20 * MIN);
    c.skew = skew;
    for (let i = 0; i < 12; i++) await c.beat(SEC);
    assert.equal(c.book.skewed, true);
    assert.ok(Math.abs(c.book.now() - c.now) < SEC, '업비트 시각으로 맞춘다');
    assert.ok(c.pos(), '기기 시계가 9시를 지나도 팔지 않는다');
    assert.equal(c.notices('clock').length, 1);
    await c.go(NINE - SEC);
    assert.ok(c.pos());
    await c.beat(5 * SEC);
    assert.equal(c.pos(), null);
    c.prices[BTC] = OPEN;
    await c.go(NINE + MIN);
    await c.tick(TARGET);
    assert.equal(c.pos(), null, '새로 사지 않는다');
    assert.equal(c.notices('clock').length, 1, '한 번만 알린다');
  });
}

test('시계: 1분 빠르면 업비트 시각으로 판단하고 정상으로 산다', async () => {
  const c = bench();
  c.skew = MIN;
  for (let i = 0; i < 5; i++) { c.now += SEC; c.quote(BTC); c.quote(ETH); }
  await c.start();
  await c.tick(TARGET);
  assert.ok(c.pos());
  assert.equal(c.pos().enteredAt, c.now);
});

test('시계: 튀는 시각 하나는 무시한다', async () => {
  const c = await bought();
  for (let i = 0; i < 5; i++) await c.tick(TARGET);
  const before = c.book.offset();
  c.now += SEC;
  c.quote(BTC, TARGET, c.now + DAY);
  await settle(c.m);
  assert.equal(c.book.offset(), before);
  assert.ok(c.pos(), '하루 뒤로 튄 시각 하나로 팔지 않는다');
});

test('시계: 시세를 아직 못 받았으면 사지도 팔지도 않는다', async () => {
  const c = await bought();
  c.reopen(NINE + HOUR);
  await c.m.startAll();
  c.m.heartbeat();
  await settle(c.m);
  assert.ok(c.pos());
  assert.equal(c.fills('sell').length, 0);
  const b = createPriceBook({ now: () => T0 });
  assert.equal(b.ready, false);
  assert.equal(b.fresh(BTC), null);
});

test('시계: 날짜가 저장된 날보다 뒤로 가면 사지 않는다', async () => {
  const c = bench();
  await c.start();
  c.reopen(T0 - DAY);
  await c.start();
  await c.tick(TARGET);
  assert.equal(c.pos(), null);
  assert.equal(c.day().day, D0, '저장된 날을 지우지 않는다');
});

// ---------- 늦게 안 사기 ----------
test('늦게: 목표가를 넘은 뒤 켜면 지나감이고, 내려왔다 다시 넘어도 사지 않는다', async () => {
  const c = bench();
  c.prices[BTC] = TARGET + 1000;
  await c.start();
  assert.deepEqual([c.day().status, c.day().why], ['passed', 'over']);
  await c.tick(OPEN);
  await c.tick(TARGET);
  assert.equal(c.pos(), null);
  c.e().recheck();
  await c.beat();
  assert.equal(c.day().status, 'passed', '다시 확인해도 바뀌지 않는다');
});

test('늦게: 꺼진 사이 목표가를 넘었다 내려왔으면 오늘 고가로 알아본다', async () => {
  const c = bench();
  await c.start();
  c.reopen(T0 + HOUR);
  c.high[BTC] = TARGET;
  await c.start();
  assert.equal(c.day().status, 'passed');
  await c.tick(TARGET);
  assert.equal(c.pos(), null);
  assert.equal(c.day('s2').status, 'ready', '다른 종목은 그대로');
});

test('늦게: 켤 때마다 오늘 봉을 새로 받는다(저장된 옛 봉이나 준비됨을 쓰지 않는다)', async () => {
  const c = bench();
  await c.start();
  assert.ok(c.opts.every((o) => o.force));
  assert.deepEqual([...c.units], ['days']);
  const n = c.requests;
  c.reopen(T0 + MIN);
  c.quote(BTC);
  await c.m.start('s1');
  assert.equal(c.day().status, 'checking');
  await c.beat();
  assert.equal(c.requests, n + 1);
  assert.equal(c.day().status, 'ready');
});

for (const [ms, again] of [[89 * SEC, false], [90 * SEC, false], [91 * SEC, true]]) {
  test(`끊김: 봇과 시세가 ${ms / SEC}초 끊기면 ${again ? '다시 확인한다' : '그대로 이어 간다'}`, async () => {
    const c = bench();
    await c.start();
    await c.beat();
    c.fail = new Error('막음');
    await c.beat(ms);
    assert.equal(c.day().status, again ? 'checking' : 'ready');
  });
}

test('끊김: 90초 넘게 끊긴 사이 목표가를 넘었으면 돌아온 첫 시세에 사지 않는다', async () => {
  const c = bench();
  await c.start();
  c.high[BTC] = TARGET + 500;
  await c.tick(TARGET + 500, BTC, 3 * MIN);
  assert.equal(c.pos(), null);
  await c.beat();
  assert.equal(c.day().status, 'passed');
});

test('끊김: 봇은 돌고 한 종목의 시세만 끊겨도 그 종목은 다시 확인한다', async () => {
  const c = bench();
  await c.start();
  await c.go(c.now + 2 * MIN, { quiet: [BTC] });
  assert.equal(c.day().status, 'ready', '시세가 없는 동안은 사고팔 수 없어 그대로 둔다');
  c.high[BTC] = TARGET;
  await c.tick(TARGET);
  assert.equal(c.pos(), null);
  await c.beat();
  assert.equal(c.day().status, 'passed');
  assert.equal(c.day('s2').status, 'ready');
});

test('끊김: 30초보다 오래된 시세로는 팔지 않고, 새 시세가 오면 판다', async () => {
  const c = await bought();
  await c.go(NINE - 40 * SEC);
  await c.go(NINE + 30 * SEC, { quiet: [BTC, ETH] });
  assert.ok(c.pos());
  await c.beat();
  assert.equal(c.pos(), null);
});

test('늦게: 봉을 받는 사이 목표가를 넘었다 내려오면 지나감', async () => {
  const c = bench();
  let open;
  c.gate = new Promise((r) => { open = r; });
  for (const m of [BTC, ETH]) c.quote(m);
  await c.m.startAll();
  await c.beat();
  assert.equal(c.day().status, 'checking');
  await c.tick(TARGET);
  assert.equal(c.pos(), null, '확인 중에는 사지 않는다');
  await c.tick(OPEN);
  c.gate = null;
  open();
  await settle(c.m);
  assert.equal(c.day().status, 'passed');
  assert.equal(c.day('s2').status, 'ready');
});

test('늦게: 오늘 봉이 아직 없으면 다시 받을 때까지 확인 중이다', async () => {
  const c = bench();
  c.bars = (day) => dayBars(day, { today: null });
  await c.start();
  assert.equal(c.day().status, 'checking');
  c.bars = (day) => dayBars(day);
  await c.go(c.now + 10 * SEC);
  assert.equal(c.day().status, 'ready');
});

test('늦게: 하루 한도 등으로 못 사는 동안 닿으면 지나감으로 두고, 풀려도 뒤늦게 사지 않는다', async () => {
  const c = bench({ account: { dailyMaxOrders: 1 } });
  await c.start();
  await c.tick(TARGET);
  assert.equal(c.pos(), null);
  assert.deepEqual([c.day().status, c.day().why], ['passed', 'blocked']);
  assert.equal(c.halts.length, 1);
  c.settings.account.dailyMaxOrders = 12;
  await c.go(T0 + 13 * HOUR);
  await c.tick(TARGET);
  assert.equal(c.pos(), null);
});

// ---------- 재시작 ----------
test('재시작: 산 뒤 다시 켜도 그날은 더 사지 않고, 보유를 이어 간다', async () => {
  const c = await bought();
  c.reopen(c.now + 10 * MIN);
  await c.start();
  await c.tick(TARGET + 5000);
  assert.equal(c.fills('buy').length, 1);
  assert.equal(c.pos().avgPrice, TARGET);
  await c.tick(STOP);
  assert.equal(c.pos(), null);
});

test('재시작: 손절 뒤·지나감 뒤·직접 판 뒤 다시 켜도 그날 매수 0번', async () => {
  const stop = await bought();
  await stop.tick(STOP);
  const pass = bench();
  pass.prices[BTC] = TARGET;
  await pass.start();
  const manual = await bought();
  assert.equal((await manual.e().sellPosition()).ok, true);
  assert.equal(manual.e().running, true, '직접 팔아도 멈추지 않는다');
  for (const c of [stop, pass, manual]) {
    const n = c.fills('buy').length;
    await c.tick(OPEN);
    c.reopen(c.now + MIN);
    await c.start();
    await c.tick(OPEN);
    await c.tick(TARGET);
    assert.equal(c.fills('buy').length, n);
    assert.equal(c.pos(), null);
  }
});

test('재시작: 9시를 넘겨 켜면 놓친 9시부터 판단해 팔고, 며칠 뒤에 켜도 같다', async () => {
  for (const at of [NINE + 1, NINE + 30 * MIN, NINE + 5 * DAY + HOUR]) {
    const c = await bought();
    c.reopen(at);
    c.prices[BTC] = 101000;
    c.quote(BTC);
    await c.m.start('s1');
    await c.beat(3 * SEC);
    assert.equal(c.pos(), null);
    assert.deepEqual([c.fills('sell')[0].sell, c.fills('sell')[0].price], ['day', 101000]);
  }
});

test('재시작: 실행 중이던 종목은 정지로 돌아오고 restored로 알려 준다(부르는 쪽이 모의만 다시 켠다)', async () => {
  const c = await bought();
  c.reopen();
  assert.deepEqual([c.m.runningCount, c.m.restored.sort()], [0, ['s1', 's2']]);
  await c.tick(STOP);
  assert.ok(c.pos(), '정지 중에는 팔지 않는다');
});

// ---------- 주문 ----------
test('주문: 매도가 실패하면 간격을 늘리며 다 팔 때까지 다시 내고 한 번만 알린다', async () => {
  const { c, broker } = live();
  await c.start();
  await c.tick(TARGET);
  broker.always.sell = () => { throw orderError({ status: 500, code: 'server' }); };
  await c.tick(STOP);
  const from = c.now;
  while (c.now < from + 5 * MIN) await c.beat(SEC);
  const at = broker.orders.filter((o) => o.side === 'sell');
  assert.ok(at.length >= 6 && at.length <= 10, `${at.length}번`);
  assert.equal(c.notices('sell-fail').length, 1);
  assert.ok(c.pos());
  delete broker.always.sell;
  while (c.now < from + 7 * MIN) await c.beat(SEC);
  assert.equal(c.pos(), null);
  assert.equal(c.notices('stop').length, 1);
});

test('주문: 매도 실패가 다음 날로 넘어가도 계속하고, 보유 중에는 새로 사지 않는다', async () => {
  const { c, broker } = live();
  await c.start();
  await c.tick(TARGET);
  broker.always.sell = () => { throw orderError({ status: 500 }); };
  await c.go(NINE + 2 * MIN);
  await c.tick(TARGET * 2);
  assert.equal(broker.count('buy'), 1);
  delete broker.always.sell;
  await c.go(NINE + 5 * MIN);
  assert.equal(c.pos(), null);
});

test('주문: 손절선에 한 번 닿으면 값이 되올라도, 껐다 켜도 다 팔 때까지 판다', async () => {
  const { c, broker } = live();
  await c.start();
  await c.tick(TARGET);
  broker.always.sell = () => { throw orderError({ status: 500 }); };
  await c.tick(STOP);
  assert.ok(c.pos().exit);
  c.reopen(c.now + MIN);
  delete broker.always.sell;
  c.prices[BTC] = TARGET + 5000;
  await c.start();
  await c.beat();
  assert.equal(c.pos(), null);
  assert.equal(c.fills('sell')[0].sell, 'stop');
});

test('주문: 다른 주문을 기다리는 사이 손절선에 닿았다 되올라도 판다', async () => {
  const c = await bought();
  let open;
  c.m.lock(() => new Promise((r) => { open = r; }));
  await c.tick(STOP);
  await c.tick(TARGET);
  open();
  await settle(c.m);
  await c.beat();
  assert.equal(c.pos(), null);
});

test('주문: 결과를 모르는 매수는 확인할 때까지 새 주문이 없고, 체결됐으면 보유로 잡는다', async () => {
  const { c, broker } = live();
  await c.start();
  broker.next.buy = (fill) => {
    fill();
    throw orderError({ code: 'unconfirmed', uuid: 'u1' });
  };
  await c.tick(TARGET);
  const at = c.st().pendingOrder.at;
  await c.go(c.now + 25 * SEC);
  assert.equal(broker.orders.length, 1);
  assert.equal(c.pos(), null);
  await c.go(c.now + 40 * SEC);
  assert.equal(c.pos().enteredAt, at);
  assert.equal(c.st().pendingOrder, null);
  assert.equal(broker.orders.length, 1);
});

test('주문: 결과를 모르던 매수가 체결되지 않은 것으로 나와도 그날은 다시 사지 않는다', async () => {
  const { c, broker } = live();
  await c.start();
  broker.next.buy = () => { throw orderError({ code: 'unconfirmed', uuid: 'u1' }); };
  await c.tick(TARGET);
  broker.found = { state: 'done', fill: null };
  await c.go(c.now + MIN);
  assert.equal(c.st().pendingOrder, null);
  await c.tick(TARGET + 1000);
  assert.equal(broker.count('buy'), 1);
  assert.equal(c.day().status, 'done');
});

test('주문: 결과를 모르는 매도는 확인한 뒤에만 다시 팔고, 이미 팔렸으면 두 번 팔지 않는다', async () => {
  for (const filled of [true, false]) {
    const { c, broker } = live();
    await c.start();
    await c.tick(TARGET);
    broker.next.sell = (fill) => {
      if (filled) fill();
      throw orderError({ code: 'unconfirmed' });
    };
    await c.tick(STOP);
    await c.go(c.now + 20 * SEC);
    assert.equal(broker.count('sell'), 1);
    assert.ok(c.pos());
    assert.equal(c.notices('sell-fail').length, 0, '아직 실패가 아니다');
    await c.go(c.now + MIN);
    assert.equal(c.pos(), null);
    assert.equal(broker.count('sell'), filled ? 1 : 2);
    assert.ok(Math.abs(broker.coins.BTC.qty) < 1e-9);
  }
});

test('주문: 일부만 사졌으면 더 사지 않고, 일부만 팔렸으면 나머지를 계속 판다', async () => {
  const { c, broker } = live();
  await c.start();
  broker.next.buy = (fill) => fill(0.5);
  await c.tick(TARGET);
  const { qty } = c.pos();
  await c.tick(TARGET + 1000);
  assert.equal(broker.count('buy'), 1);
  broker.next.sell = (fill) => fill(0.4);
  await c.tick(STOP);
  assert.ok(c.pos().qty > 0 && c.pos().qty < qty);
  await c.tick(TARGET);
  await c.go(c.now + 10 * SEC);
  assert.equal(c.pos(), null);
  assert.equal(c.notices('stop').length, 1, '다 판 뒤 한 번만 알린다');
  const sum = c.fills('sell').reduce((a, l) => a + l.pnl, 0);
  assert.ok(Math.abs(c.notices('stop')[0].pnl - sum) < 1, '손익은 나눠 판 것을 더한 값');
});

test('주문: 요청 한도로 거부되면 30초마다 5분 안에서만, 목표가 이상일 때만 다시 낸다', async () => {
  const { c, broker } = live();
  await c.start();
  broker.always.buy = () => { throw orderError({ status: 429 }); };
  await c.tick(TARGET);
  const from = c.now;
  while (c.now < from + 10 * MIN) await c.beat(5 * SEC);
  assert.ok(broker.count('buy') >= 9 && broker.count('buy') <= 11, `${broker.count('buy')}번`);
  assert.ok(broker.orders.every((o) => o.at === T0));
  assert.deepEqual([c.day().status, c.day().why], ['done', 'failed']);
  delete broker.always.buy;
  await c.tick(TARGET + 100);
  assert.equal(c.pos(), null);

  const again = live();
  await again.c.start();
  again.broker.next.buy = () => { throw orderError({ status: 429 }); };
  await again.c.tick(TARGET);
  await again.c.tick(TARGET - 100);
  await again.c.go(again.c.now + 40 * SEC);
  assert.equal(again.broker.count('buy'), 1, '목표가 아래면 다시 내지 않는다');
  await again.c.tick(TARGET);
  assert.ok(again.c.pos());
});

test('주문: 그 밖의 거부는 그날 끝이다', async () => {
  const { c, broker } = live();
  await c.start();
  broker.next.buy = () => { throw orderError({ status: 400, code: 'over_max_order' }); };
  await c.tick(TARGET);
  assert.deepEqual([c.day().status, c.day().why], ['done', 'refused']);
  await c.go(c.now + 2 * MIN);
  await c.tick(TARGET);
  assert.equal(broker.count('buy'), 1);
});

test('주문: 산 날짜를 저장하지 못하면 사지 않지만 매도는 한다', async () => {
  let broken = false;
  const { c, broker } = live({ commit: () => { if (broken) throw new Error('디스크'); } });
  await c.start();
  broken = true;
  await c.tick(TARGET);
  assert.equal(broker.count('buy'), 0);
  assert.equal(c.st().pendingOrder, null);
  broken = false;
  await c.go(c.now + 40 * SEC);
  assert.equal(broker.count('buy'), 1, '5분 안에 저장이 되면 산다');
  broken = true;
  await c.tick(STOP);
  assert.equal(c.pos(), null);
});

test('손실 한도: 새 매수만 멈추고 손절과 9시 매도는 계속한다', async () => {
  const c = await bought();
  c.m.guard.tripped = { at: c.now, reason: '시험' };
  await c.tick(TARGET, ETH);
  assert.equal(c.pos('s2'), null);
  await c.tick(STOP);
  assert.equal(c.pos(), null);
});

// ---------- 돈 ----------
test('돈: 몫 = 총자산의 반(수수료 포함). 6,000원부터 사고 그 아래는 사지 않고 알린다', async () => {
  const c = await bought();
  assert.equal(c.m.shareOf('swing').krw, 100000);
  assert.ok(c.pos().cost <= 100000 && c.pos().cost > 99990);
  for (const [krw, ok] of [[12000, true], [11998, false]]) {
    const x = bench({ krw });
    await x.start();
    await x.tick(TARGET);
    assert.equal(!!x.pos(), ok, `${krw}원`);
    assert.equal(x.notices('poor').length, ok ? 0 : 1);
    if (!ok) assert.deepEqual([x.day().status, x.day().why], ['done', 'poor']);
  }
});

test('돈: 6,000원으로 사서 손절해도 업비트 최소 주문(5,000원)보다 크다', async () => {
  const c = bench({ krw: 12000, slippage: 0.0005 });
  await c.start();
  await c.tick(TARGET);
  await c.tick(STOP);
  assert.equal(c.pos(), null);
  assert.equal(c.st().dust, null);
});

test('돈: 원화가 몫보다 모자라면 있는 만큼, 한도에 걸리면 그 금액까지만', () => {
  const p = (o) => S.buyPlan({ share: 100000, ...o });
  assert.deepEqual([p({ krw: 90000 }).budget, p({ krw: 90000 }).capped], [90000, 'krw']);
  assert.deepEqual([p({ maxMarketKrw: 50000 }).budget, p({ maxMarketKrw: 50000 }).capped], [50000, 'market']);
  assert.equal(p({ maxOrderKrw: 70000 }).order, 70000);
  assert.equal(p({ krw: 5999 }).ok, false);
  assert.equal(p({ krw: 6000 }).ok, true);
  assert.ok(p({}).order * 1.0005 <= 100000);
});

test('돈: 5,000원보다 작은 나머지는 자투리로 두고, 새 매수를 막지 않으며 다음에 함께 판다', async () => {
  const { c, broker } = live();
  await c.start();
  await c.tick(TARGET);
  broker.next.sell = (fill) => fill(0.97);
  await c.tick(STOP);
  assert.equal(c.pos(), null);
  const { dust } = c.st();
  assert.ok(dust.qty * STOP < 5000 && dust.qty > 0);
  c.prices[BTC] = OPEN;
  await c.go(NINE + MIN);
  await c.tick(TARGET);
  assert.ok(c.pos(), '자투리가 있어도 산다');
  assert.equal(c.pos().avgPrice, TARGET, '손절가 계산에 넣지 않는다');
  assert.equal(c.st().dust.qty, dust.qty);
  await c.tick(STOP);
  assert.equal(c.st().dust, null);
  assert.ok(Math.abs(broker.coins.BTC.qty) < 1e-9);
});

test('돈: 남은 값이 5,000원 앞뒤일 때 팔리는지', async () => {
  for (const [price, sold] of [[5000 / 0.05, true], [4999 / 0.05, false]]) {
    const { c, broker } = live();
    await c.start();
    await c.tick(TARGET);
    broker.coins.BTC.qty = 0.05;
    Object.assign(c.st().position, { qty: 0.05, exit: { kind: 'stop', at: c.now } });
    await c.tick(price);
    assert.equal(broker.count('sell'), sold ? 1 : 0);
    assert.equal(c.pos(), null);
    assert.equal(!!c.st().dust, !sold);
  }
});

test('돈: 한 종목이 손절하거나 멈춰도 다른 종목의 몫은 그대로다', async () => {
  const c = await bought();
  await c.tick(STOP);
  c.m.stop('s1');
  await c.tick(TARGET, ETH);
  assert.ok(c.pos('s2').cost > 99990 && c.pos('s2').cost <= 100000);
});

test('돈: 9시 판단과 매도가 모두 끝난 뒤 번 돈까지 합쳐 새 몫을 정한다', async () => {
  const c = await bought();
  await c.tick(TARGET, ETH);
  await c.tick(TARGET * 1.1);
  await c.go(NINE);
  assert.equal(c.m.shareOf('swing'), null, '판단하기 전에는 정하지 않는다');
  await c.beat(5 * SEC);
  await c.beat();
  const total = c.cash();
  assert.ok(total > 200000);
  assert.deepEqual([c.m.shareOf('swing').day, c.m.shareOf('swing').krw], [NINE, Math.floor(total / 2)]);
});

test('돈: 달력 하루에 8번 주문해도 하루 한도에 걸리지 않는다', async () => {
  // 밤 12시~9시에 사고, 9시에 팔고, 다시 사고, 밤 12시 전에 손절
  const c = bench({ now: D0 - 6 * HOUR });
  await c.start();
  await c.tick(TARGET);
  await c.tick(TARGET, ETH);
  for (const m of [BTC, ETH]) c.prices[m] = OPEN;
  await c.go(D0);
  await c.go(D0 + MIN);
  await c.tick(TARGET);
  await c.tick(TARGET, ETH);
  await c.tick(STOP);
  await c.tick(STOP, ETH);
  assert.equal(c.m.limits.count, 8);
  assert.deepEqual([c.fills('buy').length, c.fills('sell').length, c.halts.length], [4, 4, 0]);
});

test('종목은 하나의 판단 함수로만 돈다: 살 수 없는 상태에서 decide는 늘 기다림', () => {
  for (const status of ['checking', 'passed', 'rest', 'done']) {
    assert.equal(S.decide({ day: { ...S.freshDay(D0), status, target: TARGET }, now: T0, price: TARGET }).action, 'hold');
  }
});
