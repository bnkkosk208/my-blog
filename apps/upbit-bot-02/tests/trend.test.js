// 추세 따라가기: 추세 경계, 09:00 넘김, 오래된 일봉, 재시작, 재매수, 보유 중 전략 변경 막기, 손실 한도 도중 재시작, 백테스트 대조
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { evaluate, validateParams, dailyTrend, unitOrderKrw } from '../lib/strategies.js';
import { runBacktest, daysFromHours } from '../lib/backtest.js';
import { canChangeStrategy, defaultSlot, normalizeSlot, slotConfig } from '../lib/slots.js';
import { BrokerError } from '../lib/brokers.js';
import { trendCardPoint, idleText, tradePoints } from '../ui/points.js';
import { bench, makeDays, HOUR, DAY, T0 } from './helpers.js';

const P = { maDays: 50, budgetKrw: 60000 };
const run = (o) => evaluate('trend', { days: makeDays(T0), now: T0, params: P, price: 100000, ...o });
const pos = { qty: 0.6, cost: 60000, avgPrice: 100000, buys: 1, stage: 1 };
const trendBench = (o = {}) => bench({ strategy: 'trend', ...o });

test('판단: 비어 있고 위면 한도만큼 매수, 보유 중 아래면 전량 매도, 그 밖에는 대기. 1시간 봉은 쓰지 않는다', () => {
  const b = run({});
  assert.deepEqual([b.action, b.amount], ['buy', unitOrderKrw(P)]);
  assert.ok(b.amount * 1.0005 <= 60000 && (b.amount + 1) * 1.0005 > 60000);
  assert.equal(run({ position: pos }).action, 'hold');
  const down = makeDays(T0, { up: false });
  assert.equal(run({ days: down }).action, 'hold');
  assert.equal(run({ days: down }).reason, '추세 아래라 기다리는 중');
  const s = run({ days: down, position: pos });
  assert.deepEqual([s.action, s.ratio, s.kind], ['sell', 1, 'trend']);
  // 하루 중 가격이 평균 아래로 가도 어제 종가로만 정한다
  assert.equal(run({ position: pos, price: 1000 }).action, 'hold');
  assert.equal(run({ price: 0 }).action, 'hold');
});

test('경계: 종가 = 평균이면 추세 아래, 조금이라도 높으면 위. 소수 가격의 반올림 오차에 흔들리지 않는다', () => {
  for (const c of [100, 0.1, 1.1, 0.0007, 123.4]) {
    const flat = makeDays(T0).map((d) => ({ ...d, c }));
    assert.equal(dailyTrend(flat, 50).up, false, String(c));
    assert.equal(run({ days: flat, position: pos }).action, 'sell', String(c));
    assert.equal(run({ days: flat }).action, 'hold', String(c));
    flat[flat.length - 1].c = c * 1.0001;
    assert.equal(run({ days: flat }).action, 'buy', String(c));
  }
});

test('자료: 일봉이 모자라거나 오래됐으면 사지도 팔지도 않는다', () => {
  for (const up of [true, false]) {
    for (const position of [null, pos]) {
      assert.equal(run({ days: makeDays(T0, { n: 49, up }), position }).action, 'hold');
      assert.equal(run({ days: makeDays(T0 - DAY, { up }), position }).action, 'hold');
      assert.equal(run({ days: [], position }).action, 'hold');
    }
  }
  assert.equal(run({ days: makeDays(T0, { n: 50 }) }).action, 'buy');
});

test('값 검증: 한도 12,000원 이상, 날수 10~100. 저장된 값은 전략마다 따로 지킨다', () => {
  assert.equal(validateParams('trend', P).ok, true);
  assert.equal(validateParams('trend', { ...P, budgetKrw: 12000 }).ok, true);
  for (const bad of [{ budgetKrw: 11999 }, { budgetKrw: NaN }, { maDays: 9 }, { maDays: 101 }, { maDays: 20.5 }]) assert.equal(validateParams('trend', { ...P, ...bad }).ok, false, JSON.stringify(bad));
  const n = normalizeSlot({ id: 's1', market: 'KRW-BTC', strategyId: 'pullback', params: { pullback: { splits: 5 }, trend: { maDays: 30, x: 1 } } });
  assert.equal(n.strategyId, 'pullback');
  assert.deepEqual([n.params.pullback.splits, n.params.trend], [5, { maDays: 30, budgetKrw: 60000 }]);
  assert.deepEqual(slotConfig({ ...defaultSlot('s1'), strategyId: 'trend' }, 'paper').params, P);
});

test('시작할 때 이미 위면 바로 한 번 사고, 가격이 움직여도 더 사거나 팔지 않는다. 일봉만 받는다', async () => {
  const b = trendBench();
  await b.m.start('s1');
  assert.equal(b.pos().buys, 1);
  assert.ok(b.pos().cost > 59900 && b.pos().cost <= 60000);
  for (const p of [90000, 130000, 99000]) await b.tick(p);
  assert.deepEqual([b.count('buy'), b.count('sell')], [1, 0]);
  assert.deepEqual([...b.units], ['days']);
});

test('아래로 바뀌면 손실이어도 모두 팔고, 멈추지 않고 기다리다 다시 위가 되면 다시 산다', async () => {
  const b = trendBench();
  await b.m.start('s1');
  b.up = false;
  b.now = Date.UTC(2026, 11, 2, 0, 0, 6);
  b.prices['KRW-BTC'] = 95000;
  await b.beat(0);
  assert.equal(b.pos(), null);
  assert.equal(b.e().running, true);
  assert.ok(b.e().state.realizedPnl < 0);
  await b.tick(150000);
  assert.equal(b.pos(), null);
  b.up = true;
  b.now = Date.UTC(2026, 11, 3, 0, 0, 6);
  await b.beat(0);
  assert.equal(b.pos().buys, 1);
  assert.deepEqual([b.count('buy'), b.count('sell')], [2, 1]);
});

test('09:00 넘김: 새 일봉이 확인되기 전에는 판단하지 않고, 몇 초 뒤 다시 받아 확인되면 판단한다', async () => {
  const b = trendBench();
  await b.m.start('s1');
  b.up = false;
  b.dayAt = T0; // 업비트가 어제 일봉을 아직 안 줌
  b.now = Date.UTC(2026, 11, 2, 0, 0, 1);
  await b.tick(90000, 'KRW-BTC', 0);
  b.now = Date.UTC(2026, 11, 2, 0, 0, 6);
  await b.beat(0);
  await b.tick(90000);
  assert.ok(b.pos(), '일봉이 확인되지 않아 팔지 않는다');
  assert.equal(b.e().lastResult.reason, '새 일봉을 기다리는 중');
  assert.ok(b.e().nextEvalAt - b.now <= 15000, '다음 정각까지 기다리지 않고 곧 다시 받는다');
  b.dayAt = null;
  await b.beat(16000);
  assert.equal(b.pos(), null);
});

test('오래된 일봉으로 시작하면 위라도 사지 않고 경고한다', async () => {
  const b = trendBench();
  b.dayAt = T0 - DAY;
  await b.m.start('s1');
  await b.tick(90000);
  assert.equal(b.pos(), null);
  assert.ok(b.logs.some((l) => l.kind === 'warn' && /오래됨/.test(l.msg)));
});

test('재시작: 보유를 이어 가고 두 번 사지 않으며, 꺼진 사이 아래로 바뀌었으면 켜자마자 판다', async () => {
  const b = trendBench();
  await b.m.start('s1');
  const q = b.pos().qty;
  b.make();
  assert.deepEqual(b.m.restored, ['s1']);
  await b.m.start('s1');
  await b.tick(101000);
  assert.deepEqual([b.pos().qty, b.pos().buys, b.count('buy')], [q, 1, 1]);
  b.up = false;
  b.now += DAY;
  b.make();
  await b.m.start('s1');
  assert.equal(b.pos(), null);
  assert.equal(b.count('sell'), 1);
});

test('덜 팔리면 나머지를 다음 판단에서 마저 판다', async () => {
  const b = trendBench();
  await b.m.start('s1');
  const sell = b.broker.marketSell.bind(b.broker);
  b.broker.marketSell = (m, q) => sell(m, q / 2);
  b.up = false;
  b.now += DAY;
  await b.beat(0);
  assert.ok(b.pos().qty > 0);
  b.broker.marketSell = sell;
  await b.tick(100000, 'KRW-BTC', 6000);
  assert.equal(b.pos(), null);
});

test('사람이 직접 팔면 바로 다시 사지 않게 그 종목만 멈춘다. 다시 시작하면 산다', async () => {
  const b = trendBench({ slots: [defaultSlot('s1', 'KRW-BTC'), defaultSlot('s2', 'KRW-ETH')] });
  await b.m.startAll();
  await b.e().sellPosition();
  assert.deepEqual([b.pos(), b.e().running, b.e('s2').running], [null, false, true]);
  await b.tick(100000);
  assert.equal(b.pos(), null);
  await b.m.start('s1');
  assert.ok(b.pos());
});

test('전략 바꾸기: 실행 중·보유 중(두 모드)·결과 모르는 주문이 있으면 막는다', () => {
  const s = { ...defaultSlot('s1'), strategyId: 'trend' };
  const can = (st, mode = 'paper') => canChangeStrategy(s, 'pullback', { [mode]: { s1: st } });
  assert.equal(can({}).ok, true);
  assert.match(can({ running: true }).error, /실행 중/);
  assert.match(can({ position: pos }).error, /보유 중/);
  assert.match(can({ position: pos }, 'live').error, /보유 중/);
  assert.equal(can({ pendingOrder: {} }).ok, false);
  assert.equal(canChangeStrategy(s, 'trend', { paper: { s1: { position: pos } } }).same, true);
  assert.equal(canChangeStrategy(s, 'dip', {}).ok, false);
});

// ---------- 손실 한도로 파는 도중 꺼짐(실거래) ----------
/** 산 상태에서 한도에 닿고, 매도가 안 나간 채 꺼진 순간의 저장값으로 실거래 매니저를 다시 켠다 */
async function interrupted() {
  const b = trendBench();
  await b.m.start('s1');
  b.broker.marketSell = async () => { throw new BrokerError('거절', 'x'); };
  await b.tick(79000); // −21% ≥ 기본 20%
  assert.equal(b.m.guard.tripped.selling, true);
  const qty = b.pos().qty;
  const orders = [];
  const broker = {
    kind: 'live',
    getChance: async () => ({ bidFee: 0.0005 }),
    getBalance: async () => ({ krw: 1e6, coins: { BTC: { qty: orders.some((o) => o === 'sell') ? 0 : qty } } }),
    marketBuy: async (market, krw, price) => { orders.push('buy'); return { side: 'buy', market, price, qty: krw / price, krw, fee: krw * 0.0005 }; },
    marketSell: async (market, q, price) => { orders.push('sell'); return { side: 'sell', market, price, qty: q, krw: q * price, fee: q * price * 0.0005 }; },
    cancelAll: async () => 0
  };
  const saved = structuredClone(b.saved);
  saved.slots.s1.position.dryRun = false;
  const c = trendBench({ mode: 'live', broker, saved });
  c.prices['KRW-BTC'] = 79000;
  return { c, orders };
}

test('손실 한도 도중 재시작: 스스로 주문하지 않고, 시작·매수를 막으며, 또 꺼졌다 켜도 그대로다', async () => {
  const { c, orders } = await interrupted();
  for (let i = 0; i < 2; i++) {
    await c.beat(11000);
    await c.tick(79000);
    assert.equal(c.m.guard.tripped.interrupted, true);
    assert.equal(c.m.guard.tripped.selling, false);
    await assert.rejects(c.m.start('s1'), /정리 중 멈춤/);
    assert.equal((await c.m.startAll())[0].ok, false);
    assert.match((await c.m.manualBuy('s1', { krw: 6000, startAfter: true })).error, /정리 중 멈춤/);
    c.make();
  }
  assert.deepEqual(orders, []);
  assert.ok(c.pos());
  assert.equal(c.logs.filter((l) => /파는 도중 봇이 꺼졌습니다/.test(l.msg)).length, 1, '알림은 처음 한 번');
});

test('손실 한도 도중 재시작: 사람이 다 팔면 풀리고(멈춘 채), 시작하면 손실을 0부터 센다', async () => {
  for (const how of ['all', 'one']) {
    const { c, orders } = await interrupted();
    if (how === 'all') await c.m.liquidateAll();
    else { await c.e().sellPosition(); await c.beat(); }
    assert.deepEqual([c.pos(), orders], [null, ['sell']]);
    assert.equal(c.m.guard.tripped.interrupted, false);
    assert.equal(c.m.runningCount, 0);
    c.up = false;
    await c.m.start('s1');
    assert.deepEqual([c.m.guard.realized, c.m.guard.tripped], [0, null]);
  }
});

test('손실 한도 도중 재시작: 해제하면 보유분은 그대로 두고 시작할 수 있다. 그 상태가 아니면 해제할 것이 없다', async () => {
  const { c, orders } = await interrupted();
  c.prices['KRW-BTC'] = 95000;
  assert.equal(c.m.releaseGuard(), true);
  assert.equal(c.m.guard.tripped, null);
  assert.deepEqual([orders, !!c.pos()], [[], true]);
  await c.m.start('s1');
  await c.tick(95000);
  assert.equal(c.e().running, true);
  assert.equal(c.m.releaseGuard(), false);
});

// ---------- 카드 ----------
test('카드: 추세·평균값·남은 비율을 보여 주고, 주문선이 아니므로 도달로 표시하지 않는다', () => {
  const up = run({ position: pos, price: 120000 });
  const c = trendCardPoint({ result: up, position: pos, running: true, maDays: 50 });
  assert.match(c.head, /추세 위/);
  assert.equal(c.lines[0].name, '50일 평균');
  assert.equal(c.lines[0].price, up.indicators.ma);
  assert.match(c.lines[0].gapText, /^평균까지 −\d+\.\d%$/);
  const down = run({ days: makeDays(T0, { up: false }), price: 1000 });
  const d = trendCardPoint({ result: down, running: true, maDays: 50 });
  assert.equal(d.head, '추세 아래라 기다리는 중');
  assert.match(d.lines[0].gapText, /^평균까지 \+/);
  assert.ok(![...c.lines, ...d.lines].some((l) => l.hit));
  assert.deepEqual(tradePoints({ result: up, position: pos }), []);
  assert.equal(trendCardPoint({ result: run({ days: [] }), maDays: 50 }), null);
  assert.equal(idleText({ result: run({}), running: false, strategyId: 'trend' }), '추세 위 · 시작하면 바로 사요');
});

// ---------- 백테스트 ----------
const fx = JSON.parse(fs.readFileSync(new URL('./fixtures/pullback-dip.json', import.meta.url)));
const cases = JSON.parse(fs.readFileSync(new URL('./fixtures/trend-tr.json', import.meta.url)));
const hours = fx.bars.map(([o, h, l, c], i) => ({ t: (fx.t0 + i * 3600) * 1000, o, h, l, c }));

test('백테스트: 참조 구현(pick.py tr·upd)의 결과와 1e-9 안에서 같다(일봉이 모자란 첫 구간 포함)', () => {
  assert.ok(cases.some((x) => x.start === 1 && x.maDays === 50));
  for (const { maDays, start, r } of cases) {
    const x = runBacktest(hours, 'trend', { maDays }, { startIndex: start, initialKrw: 1 });
    [x.finalEquity, x.mdd, x.tradeCount].forEach((v, i) => {
      assert.ok(Math.abs(v - r[i]) <= 1e-9 * Math.max(1e-12, Math.abs(r[i])), `${maDays}/${start} ${i}: ${v} vs ${r[i]}`);
    });
  }
});

test('백테스트: 일봉을 따로 줘도 같고, 일봉이 모자라면 거래가 없다', () => {
  const a = runBacktest(hours, 'trend', { maDays: 10 }, { startIndex: 1224 });
  const b = runBacktest(hours.slice(1200), 'trend', { maDays: 10 }, { days: daysFromHours(hours), startIndex: 24 });
  assert.deepEqual([a.tradeCount, a.finalEquity, a.mdd], [b.tradeCount, b.finalEquity, b.mdd]);
  const s = runBacktest(hours.slice(0, 49 * 24), 'trend', { maDays: 50 }, { startIndex: 1 });
  assert.deepEqual([s.tradeCount, s.trades.length, s.totalReturn], [0, 0, 0]);
});
