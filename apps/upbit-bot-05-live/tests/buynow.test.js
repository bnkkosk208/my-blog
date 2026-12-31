// 바로 매수(spec 12장): 살 수 있는 때와 막는 때, 겹침, 실패와 재시작, 판 뒤, 화면 글자. 가짜 시세만 쓴다(실제 서버를 거친 것은 restart.test.js)
// 실행: node --test tests/buynow.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { BUY_NOW_TEXT, DAY_LIMIT_MSG, LOSS_HALT_MSG, ORDERING_MSG, RULES, STRATEGY, buyNowBlock, priceMoved } from '../lib/strategies.js';
import { formatTradeText } from '../lib/notify-format.js';
import { freshSlotState } from '../lib/slots.js';
import { buyNowLines } from '../ui/points.js';
import { RemoteManager } from '../ui/remote.js';
import { bench, dayBars, settle, fakeLive, orderError, SEC, MIN, DAY, D0, T0, BTC, ETH, OPEN, TARGET } from './helpers.js';

const NINE = D0 + DAY;
const START = '먼저 [시작]을 누르세요';
const NINE_MSG = '오전 9시 정리가 끝나면 살 수 있어요';
const QUOTE_MSG = '시세를 확인하는 중이에요';
const buys = (c) => c.fills('buy', BTC);
const buy = (c, price = c.prices[BTC]) => c.e().buyNow(price);
const started = async (o = {}, set = () => {}) => {
  const c = bench(o);
  set(c);
  await c.start();
  return c;
};
const live = async (o = {}, set) => {
  const broker = fakeLive();
  return { broker, c: await started({ mode: 'live', broker, ...o }, set) };
};
/** 눌러도 사지 않고, 화면의 까닭도 같다 */
async function refused(c, why, price) {
  assert.equal(c.m.buyNowView('s1').why, why);
  const n = buys(c).length;
  assert.deepEqual(await buy(c, price), { ok: false, error: why });
  assert.equal(buys(c).length, n);
}

test('목표가 전에 사면 몫만큼 한 번 사고 그날은 끝남(bought)이다. 목표가에 닿아도, 다시 켜도 또 사지 않는다', async () => {
  const c = await started();
  assert.equal(c.day().status, 'ready');
  assert.deepEqual([c.m.buyNowView('s1').why, c.m.buyNowView('s1').plan.order], ['', 99950]);
  assert.deepEqual(await buy(c), { ok: true });
  assert.deepEqual([c.pos().avgPrice, c.day().status, c.day().why, buys(c)[0].krw], [OPEN, 'done', 'bought', 99950]);
  assert.deepEqual([buys(c)[0].buy, buys(c)[0].msg], ['now', '매수 체결 (바로 매수)']);
  await c.tick(TARGET + 100);
  assert.equal((await c.e().sellPosition()).ok, true);
  await c.go(c.now + MIN);
  c.reopen(c.now + MIN);
  await c.start();
  await c.tick(TARGET * 1.1);
  assert.equal(buys(c).length, 1);
});

test('쉬는 날, 지나간 날, 손절한 날, 자동으로 사서 판 날에도 누르면 산다', async () => {
  const rest = await started({}, (c) => { c.bars = (day) => dayBars(day, { up: false }); });
  assert.equal(rest.day().status, 'rest');
  const passed = await started({}, (c) => { c.high[BTC] = TARGET; });
  assert.equal(passed.day().status, 'passed');
  const stopped = await started();
  await stopped.tick(TARGET);
  await stopped.tick(TARGET * 0.95);
  const sold = await started();
  await sold.tick(TARGET);
  await sold.e().sellPosition();
  for (const [c, n] of [[rest, 0], [passed, 0], [stopped, 1], [sold, 1]]) {
    assert.deepEqual([c.pos(), buys(c).length], [null, n]);
    assert.deepEqual(await buy(c), { ok: true });
    assert.deepEqual([!!c.pos(), buys(c).length, c.day().status], [true, n + 1, 'done']);
  }
  assert.equal(buys(stopped)[0].msg, '매수 체결 (목표가 도달)');
});

test('산 뒤에는 똑같이 판다: 산 가격에서 5% 손절하고, 그날 다시 자동으로 사지 않는다', async () => {
  const c = await started();
  await buy(c);
  await c.tick(95001);
  assert.ok(c.pos());
  await c.tick(95000);
  assert.deepEqual([c.pos(), c.fills('sell')[0].sell], [null, 'stop']);
  await c.tick(TARGET);
  assert.equal(buys(c).length, 1);
});

test('9시 판단: 시가보다 낮게 사서 이익이어도 그 하루가 내렸으면 팔고, 올랐으면 하루 더 들고 간다', async () => {
  for (const [close, sells] of [[99000, 1], [101000, 0]]) {
    const c = await started();
    await c.tick(97000);
    await buy(c);
    assert.ok(c.pos().avgPrice < OPEN);
    c.bars = (day) => dayBars(day).map((d) => (d.t === D0 && day > D0 ? { ...d, o: OPEN, c: close } : d));
    c.prices[BTC] = close;
    await c.go(NINE + 5 * SEC);
    assert.deepEqual([c.fills('sell').length, !!c.pos()], [sells, !sells]);
  }
});

test('막는 때: 정지, 파는 것만, 보유 중, 확인할 가격이 없음', async () => {
  const c = bench();
  c.quote(BTC);
  await refused(c, START);
  await c.start();
  for (const bad of [undefined, 0, -1, NaN, Infinity, '100000']) assert.equal((await buy(c, bad ?? null)).ok, false, String(bad));
  for (const v of ['check', 'on']) {
    c.st().sellOnly = v;
    await refused(c, START);
  }
  c.st().sellOnly = '';
  await buy(c);
  await refused(c, '이미 보유 중이에요');
  c.m.stop('s1');
  await c.e().sellPosition();
  await refused(c, START);
  assert.equal(buys(c).length, 1);
});

test('막는 때: 오전 8시 30분부터, 9시에 몫을 정할 때까지. 다른 종목의 9시 매도가 끝나지 않아도 기다린다', async () => {
  const c = await started({ now: NINE - 31 * MIN });
  await c.go(NINE - 30 * MIN - SEC);
  assert.equal(c.m.buyNowView('s1').why, '');
  await c.beat();
  await refused(c, NINE_MSG);
  await c.go(NINE - SEC);
  await refused(c, NINE_MSG);
  c.now = NINE;
  c.quote(BTC);
  await refused(c, NINE_MSG);
  await c.go(NINE + 10 * SEC);
  assert.deepEqual(await buy(c), { ok: true });

  const { broker, c: d } = await live();
  await d.tick(TARGET, ETH);
  assert.ok(d.pos('s2'));
  broker.always.sell = () => { throw orderError({ status: 400 }); };
  d.bars = (day) => dayBars(day);
  d.prices[ETH] = OPEN;
  await d.go(NINE + MIN);
  assert.ok(d.pos('s2'));
  await refused(d, NINE_MSG);
  delete broker.always.sell;
  await d.go(NINE + 3 * MIN);
  assert.equal(d.pos('s2'), null);
  assert.equal(d.m.buyNowView('s1').why, '');
});

test('막는 때: 시세가 끊김, 시계가 5분 넘게 다름', async () => {
  const c = await started();
  await c.beat(31 * SEC, { quiet: [BTC] });
  await refused(c, QUOTE_MSG);
  const d = bench();
  d.skew = -6 * MIN;
  for (let i = 0; i < 6; i++) { d.now += SEC; d.quote(BTC); d.quote(ETH); }
  await d.start();
  await d.beat();
  assert.equal(d.book.skewed, true);
  await refused(d, QUOTE_MSG);
});

test('막는 때: 돈 부족, 전체 손실 한도, 하루 횟수, 서버 매수 횟수, 장부 다름. 자동 매수 상태는 그대로다', async () => {
  await refused(await started({ krw: 11000 }), '돈이 모자라요 · 종목마다 6,000원 이상 있어야 해요');
  const c = await started();
  c.m.guard.tripped = { at: 1, reason: 'x' };
  await refused(c, LOSS_HALT_MSG);
  c.m.guard.tripped = null;
  c.st().buyBlock = '수량이 달라요';
  await refused(c, '수량이 달라요 · 확인한 뒤 정지했다 다시 시작하세요');
  c.st().buyBlock = '';
  c.st().exitOnly = true;
  await refused(c, DAY_LIMIT_MSG);
  c.st().exitOnly = false;
  c.settings.account.dailyMaxOrders = 1;
  await refused(c, DAY_LIMIT_MSG);
  assert.deepEqual([c.day().status, c.m.limits.halted], ['ready', null]);
  const caps = { maxOrderKrw: 100000, maxMarketKrw: 0, buysLeft: 0 };
  const { broker, c: d } = await live({ getCaps: () => caps });
  await refused(d, '서버 일일 최대 주문 횟수 초과');
  caps.buysLeft = 1;
  assert.equal((await buy(d)).ok, true);
  assert.equal(broker.count('buy'), 1);
});

test('막는 순서와 돈: 순수 함수는 살 수 있으면 빈 글자, 돈을 모르면 총자산 까닭', () => {
  const ok = { state: { ...freshSlotState(), running: true }, now: T0, priced: true, settled: true };
  assert.equal(buyNowBlock(ok), '');
  assert.equal(buyNowBlock({ ...ok, plan: null }), '총자산을 확인하지 못했어요');
  assert.equal(buyNowBlock({ ...ok, ordering: true }), ORDERING_MSG);
  assert.equal(buyNowBlock({ ...ok, now: D0 + DAY - 30 * MIN }), NINE_MSG);
  assert.equal(buyNowBlock({ ...ok, now: D0 + DAY - 30 * MIN - 1 }), '');
});

test('금액: 1회 최대나 서버 한도에 걸리면 그만큼, 원화가 모자라면 있는 만큼. 다른 종목의 몫은 그대로다', async () => {
  const { broker, c } = await live({ getCaps: () => ({ maxOrderKrw: 30000, maxMarketKrw: 0 }) });
  assert.equal(c.m.buyNowView('s1').plan.order, 30000);
  await buy(c);
  assert.equal(broker.orders[0].amount, 30000);
  assert.equal(c.m.shareOf('swing').krw, 100000);
  const { broker: b2, c: d } = await live();
  b2.krw = 100000; // 두 몫에서 반씩 빠져 단타 몫에는 50,000원이 남는다
  await buy(d);
  assert.equal(b2.orders[0].amount, 49975);
  const e = await started();
  await buy(e);
  await e.tick(TARGET, ETH);
  assert.equal(e.fills('buy', ETH)[0].krw, 99950);
});

test('두 번 누르거나 자동 매수와 겹쳐도 주문은 한 번이다', async () => {
  const { broker, c } = await live();
  const r = await Promise.all([buy(c), buy(c), buy(c)]);
  assert.deepEqual(r.map((x) => x.ok), [true, false, false]);
  assert.equal(r[1].error, ORDERING_MSG);
  assert.equal(broker.count('buy'), 1);
  for (const first of ['auto', 'now']) {
    const { broker: b, c: d } = await live();
    let pressed;
    if (first === 'now') pressed = buy(d, TARGET);
    d.now += SEC;
    d.quote(BTC, TARGET);
    if (first === 'auto') pressed = buy(d, TARGET);
    await pressed;
    await settle(d.m);
    await d.tick(TARGET + 1);
    assert.deepEqual([b.count('buy'), !!d.pos()], [1, true], first);
  }
});

test('주문 줄에서 기다리는 사이 정지하거나 8시 30분이 되면 사지 않는다', async () => {
  for (const change of [(c) => c.m.stop('s1'), (c) => { c.now = D0 + DAY - 30 * MIN; c.quote(BTC); }]) {
    const { broker, c } = await live();
    let open;
    c.m.lock(() => new Promise((r) => { open = r; }));
    const pressed = buy(c);
    await settle(c.m);
    change(c);
    open();
    assert.equal((await pressed).ok, false);
    assert.equal(broker.count('buy'), 0);
  }
});

test('값이 1%까지 달라진 것은 사고, 넘으면 사지 않고 새 값을 돌려준다. 새 값으로 다시 누르면 산다', async () => {
  assert.deepEqual([[100, 101], [100, 99], [100, 101.01], [100, 98.99], [0.1, 0.101]].map(([a, b]) => priceMoved(a, b)), [false, false, true, true, false]);
  for (const [price, bought] of [[101000, true], [99000, true], [101001, false], [98999, false]]) {
    const c = await started();
    await c.tick(price);
    const r = await buy(c, OPEN);
    assert.equal(r.ok, bought, String(price));
    if (bought) continue;
    assert.deepEqual([r.code, r.price, buys(c).length, c.day().status], ['price_moved', price, 0, 'ready']);
    assert.equal((await buy(c, r.price)).ok, true);
  }
});

test('거부되거나 나가지 않으면 누르기 전 상태로 돌아가고 다시 내지 않는다. 그 뒤 자동 매수는 이어진다', async () => {
  for (const err of [{ status: 400, code: 'insufficient_funds_bid' }, { status: 429 }, { code: 'in_flight' }]) {
    const { broker, c } = await live();
    const before = structuredClone(c.day());
    broker.next.buy = () => { throw orderError(err); };
    assert.equal((await buy(c)).ok, false);
    assert.deepEqual([c.day(), c.st().pendingOrder, c.saved.slots.s1.day], [before, null, before]);
    await c.go(c.now + 2 * MIN);
    assert.equal(broker.count('buy'), 1);
    await c.tick(TARGET);
    assert.deepEqual([broker.count('buy'), !!c.pos(), buys(c)[0].buy], [2, true, 'target']);
  }
  const { broker, c } = await live();
  broker.next.buy = () => { throw orderError({ code: 'cancelled' }); };
  assert.equal((await buy(c)).ok, false);
  assert.deepEqual([c.day().status, c.day().why], ['done', 'refused'], '업비트가 받았다가 체결 없이 취소한 주문은 나간 것이다');
});

test('잔고를 못 받거나 산 날을 저장하지 못하면 사지 않는다', async () => {
  const { broker, c } = await live();
  broker.balanceFail = new Error('끊김');
  assert.match((await buy(c)).error, /잔고를 확인하지 못해/);
  let full = false;
  const { broker: b2, c: d } = await live({ commit: () => { if (full) throw new Error('꽉 참'); } });
  full = true;
  assert.match((await buy(d)).error, /꽉 참/);
  assert.deepEqual([broker.count('buy'), b2.count('buy'), d.day().status, d.st().pendingOrder], [0, 0, 'ready', null]);
});

test('결과를 모르면 확인할 때까지 막고, 체결됐으면 바로 매수로 적는다. 체결되지 않았어도 그날 자동으로 사지 않는다', async () => {
  for (const filled of [true, false]) {
    const { broker, c } = await live();
    broker.next.buy = (fill) => { if (filled) fill(); throw orderError({ code: 'unconfirmed' }); };
    assert.deepEqual(await buy(c), { ok: false, error: ORDERING_MSG, code: 'unconfirmed' });
    await refused(c, ORDERING_MSG);
    await c.go(c.now + 2 * MIN); // 업비트에 없다는 답은 30초와 60초에 두 번 확인한다
    assert.deepEqual([!!c.pos(), c.st().pendingOrder, buys(c).map((l) => l.buy)], [filled, null, filled ? ['now'] : []]);
    await c.tick(TARGET);
    assert.equal(broker.count('buy'), 1);
  }
});

test('일부만 사졌으면 더 사지 않고, 결과를 모르는 채 다시 켜도 산 것을 찾아 한 번만 남긴다', async () => {
  const { broker, c } = await live();
  broker.next.buy = (fill) => fill(0.4);
  await buy(c);
  await c.tick(TARGET);
  assert.deepEqual([broker.count('buy'), Math.round(c.pos().qty * OPEN)], [1, 39980]);
  const { broker: b2, c: d } = await live();
  b2.next.buy = (fill) => { fill(); return new Promise(() => {}); };
  buy(d);
  await settle(d.m);
  assert.deepEqual([d.saved.slots.s1.day.why, d.saved.slots.s1.pendingOrder.by], ['bought', 'now']);
  d.reopen(d.now + MIN);
  await d.start();
  assert.ok(d.pos());
  assert.match(buys(d)[0].msg, /\(바로 매수\)$/);
  await d.tick(TARGET);
  assert.equal(b2.count('buy'), 1);
});

test('시험 모드(DRY_RUN)로 산 것은 그렇게 표시한다', async () => {
  const { broker, c } = await live();
  broker.next.buy = (_, o) => ({ id: 'dry-run', side: 'buy', market: BTC, price: o.price, qty: o.amount / o.price, krw: o.amount, fee: 0, dryRun: true });
  await buy(c);
  assert.deepEqual([c.pos().dryRun, buys(c)[0].msg, broker.krw], [true, '[DRY-RUN] 매수 체결 (바로 매수)', 400000]);
});

test('확인 창: 금액, 손절가와 그날의 상황, 실제 돈인지를 보인다', async () => {
  const c = await started();
  const lines = (o = {}) => buyNowLines({ name: '비트코인', state: c.st(), now: c.now, price: c.prices[BTC], plan: c.m.buyNowView('s1').plan, ...o }).join('\n');
  assert.match(lines(), /비트코인 · 지금 값 100,000원\n살 금액 약 .*99,950원.* · 예상 손절가 95,000원\n아직 목표가 전이에요\n목표가와 관계없이 지금 사요\n5% 내려오면 손절하고, 오전 9시마다 팔지 정해요\n모의투자/);
  assert.match(lines({ live: true }), /실제 돈으로 사요/);
  assert.doesNotMatch(lines({ live: true, dryRun: true }), /실제 돈으로 사요/);
  assert.match(lines({ moved: true }), /^값이 1% 넘게 달라져/);
  c.st().day = { ...c.day(), status: 'rest', why: 'trend' };
  assert.match(lines(), /20일 평균 아래예요 · 봇이라면 오늘은 사지 않아요/);
  assert.doesNotMatch(lines(), /목표가 전/);
});

test('카톡과 규칙 설명: 바로 매수와 목표가 도달을 구분한다', () => {
  const e = { kind: 'buy', mode: 'live', market: BTC, at: T0, price: OPEN, krw: 5000, stopLine: 95000, sellAt: NINE };
  assert.match(formatTradeText({ ...e, buy: 'now' }), /^\[실거래\] 바로 매수 · BTC\n/);
  assert.match(formatTradeText({ ...e, buy: 'target' }), /^\[실거래\] 매수\(목표가 도달\) · BTC\n/);
  assert.ok(STRATEGY.desc.includes(BUY_NOW_TEXT) && RULES.flat().join().includes(BUY_NOW_TEXT));
});

test('원격 화면: 서버가 준 까닭을 쓰고, PIN을 물어 한 번 보내며, 답이 없으면 다시 보내지 않는다', async () => {
  const sent = [];
  const answers = [{ ok: false, code: 'pin_required' }, { ok: false, code: 'price_moved', message: 'm', price: 7, buyNow: { why: '', plan: { ok: true } } }, { ok: false, code: 'network' }];
  const m = new RemoteManager({ call: async (method, path, body) => { sent.push([path, body.price, body.mode, body.pin]); return answers.shift(); }, getSettings: () => ({}), setTimer: () => 0, clearTimer: () => {} });
  m.askAuth = async () => ({ pin: '1' });
  m.slotViews = { s1: { state: freshSlotState(), buyNow: { why: 'x', plan: null } } };
  assert.equal(m.buyNowView('s1').why, 'x');
  assert.deepEqual(await m.get('s1').buyNow(5, 'live'), { ok: false, code: 'price_moved', error: 'm', price: 7 });
  assert.equal(m.buyNowView('s1').why, '', "기다리는 사이 읽은 '주문 중'이 남지 않아 바로 다시 묻는다");
  assert.match((await m.get('s1').buyNow(7, 'live')).error, /샀는지 몰라요/);
  assert.deepEqual(sent, [['/api/engine/buy', 5, 'live', undefined], ['/api/engine/buy', 5, 'live', '1'], ['/api/engine/buy', 7, 'live', undefined]]);
});
