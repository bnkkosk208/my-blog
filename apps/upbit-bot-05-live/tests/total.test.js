// 돈 나누기(spec 1장): 총자산을 두 종목에 똑같이 나누고, 그날의 몫은 다음 9시까지 바꾸지 않는다
// 실행: node --test tests/total.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { buyPlan, dayShare, orderKrwOf, MIN_BUDGET_KRW } from '../lib/strategies.js';
import { totalAssets, startLimitError, slotCaps, defaultSettings2 } from '../lib/slots.js';
import { raisesLimits } from '../server/engine-host.js';
import { buildReport } from '../server/report.js';
import { bench, fakeLive, BTC, ETH, DAY, T0, D0, TARGET, OPEN } from './helpers.js';

const near = (a, b, d = 2) => assert.ok(Math.abs(a - b) <= d, `${a} ≈ ${b}`);
const at = (prices) => (m) => prices[m] || 0;

test('금액: 몫을 한 번에 모두 쓴다. 수수료를 더해도 몫을 넘지 않고, 5,999원은 안 되고 6,000원부터 된다', () => {
  for (const total of [12000, 100050, 202298, 1e6]) {
    const share = dayShare(total, 2);
    const p = buyPlan({ share });
    assert.deepEqual([p.ok, p.budget, p.capped, p.order], [true, share, '', Math.floor(share / 1.0005 + 1e-9)], String(total));
    assert.ok(p.order * 1.0005 <= share && share - p.order * 1.0005 < 2 && share * 2 <= total);
  }
  assert.deepEqual([buyPlan({ share: MIN_BUDGET_KRW - 1 }).ok, buyPlan({ share: MIN_BUDGET_KRW }).ok, buyPlan({ share: 0 }).ok], [false, true, false]);
  assert.deepEqual([dayShare(11999, 2), dayShare(-5, 2)], [5999, 0]);
});

test('한도: 종목당 한도와 1회 최대까지만 쓴다. 어떤 금액이어도 한도와 몫을 넘지 않는다', () => {
  let p = buyPlan({ share: 1e7, maxMarketKrw: 500000, maxOrderKrw: 500000 });
  assert.deepEqual([p.budget, p.capped, p.order], [500000, 'market', 499750]);
  p = buyPlan({ share: 1e7, maxOrderKrw: 225000 });
  assert.deepEqual([p.order, p.capped], [225000, 'order']);
  for (const share of [6000, 60000, 123456, 202298, 333333, 1e6]) {
    for (const cap of [6000, 30000, 70000, 225000, 1e6]) {
      for (const feeRate of [0.0002, 0.0005, 0.0025]) {
        const q = buyPlan({ share, maxOrderKrw: cap, feeRate });
        assert.ok(q.ok && q.order <= cap && q.order >= 5000 && q.budget <= share, `${share}/${cap}/${feeRate}`);
        assert.equal(orderKrwOf(q.budget, feeRate), q.order, '줄인 돈으로 다시 세도 같은 주문');
        assert.deepEqual([q.capped, q.order], cap >= orderKrwOf(share, feeRate) ? ['', orderKrwOf(share, feeRate)] : ['order', cap]);
      }
    }
  }
  assert.deepEqual([buyPlan({ share: 1e7, maxOrderKrw: 5900 }).ok, buyPlan({ share: 1e7, maxOrderKrw: 5900 }).capped], [false, 'order']);
});

test('시작 확인: 최소 금액도 못 사는 한도만 막는다. 보유 중이면 막지 않는다. 서버 한도는 실거래에서만 본다', () => {
  const slot = defaultSettings2().slots[0];
  assert.equal(startLimitError(slot, { mode: 'live', maxOrderKrw: 70000, maxMarketKrw: 100000 }), '');
  assert.match(startLimitError(slot, { mode: 'live', maxOrderKrw: 5900 }), /6,000원 이상/);
  assert.equal(startLimitError(slot, { mode: 'live', maxOrderKrw: 5900, held: true }), '');
  assert.equal(startLimitError(slot, { mode: 'paper', maxOrderKrw: 5900 }), '');
  assert.deepEqual(slotCaps(slot, { mode: 'live', maxOrderKrw: 30000, maxMarketKrw: 50000 }), { maxOrderKrw: 30000, maxMarketKrw: 50000 });
  assert.deepEqual(slotCaps(slot, { mode: 'paper', maxOrderKrw: 30000, maxMarketKrw: 50000 }), { maxOrderKrw: 0, maxMarketKrw: 0 });
});

test('총자산: 묶인 원화와 봇이 산 코인(자투리 포함)만 센다. 남의 코인·시험 모드 보유는 빼고, 직접 판 만큼도 뺀다. 모르면 null', () => {
  const st = (o, dust = null) => ({ s1: { position: { market: ETH, qty: 0.1, cost: 1, ...o }, dust } });
  const balance = { krw: 100000, krwLocked: 20000, coins: { ETH: { qty: 3, locked: 0.05 }, BTC: { qty: 5 } } };
  const price = at({ [ETH]: 1e6, [BTC]: 1e8 });
  near(totalAssets({ balance, states: st(), price }), 220000, 1e-6);
  near(totalAssets({ balance, states: st({}, { market: ETH, qty: 0.004, cost: 1 }), price }), 224000, 1e-6);
  near(totalAssets({ balance, states: {}, price }), 120000, 1e-6);
  near(totalAssets({ balance, states: st({ dryRun: true }), price }), 120000, 1e-6);
  near(totalAssets({ balance: { ...balance, coins: { ETH: { qty: 0.02, locked: 0.01 } } }, states: st(), price }), 150000, 1e-6);
  assert.equal(totalAssets({ balance, states: st(), price: at({}) }), null);
  for (const b of [null, {}, { krw: NaN }, { krw: -1 }, { krw: 1, krwLocked: NaN }]) assert.equal(totalAssets({ balance: b, price }), null);
  assert.equal(totalAssets({ balance: { ...balance, coins: { ETH: { qty: NaN } } }, states: st(), price }), null);
});

test('도중에 입금·출금해도 그날의 몫은 그대로이고, 다음 날 새 총자산으로 다시 정한다', async () => {
  const broker = fakeLive({ krw: 200000 });
  const b = bench({ mode: 'live', broker });
  await b.start();
  await b.beat();
  assert.equal(b.m.shareOf('swing').krw, 100000);
  broker.krw += 1e6; // 두 몫에 반씩 들어간다
  await b.tick(TARGET);
  near(b.pos('s1').cost, 100000);
  await b.go(D0 + DAY + 20000);
  assert.equal(b.pos('s1'), null);
  assert.equal(b.m.shareOf('swing').day, D0 + DAY);
  near(b.m.shareOf('swing').krw, b.cash() / 2, 1);
  assert.ok(b.m.shareOf('swing').krw > 345000);
});

test('몫을 정한 뒤 출금해 원화가 모자라면 있는 만큼만 산다', async () => {
  const broker = fakeLive({ krw: 200000 });
  const b = bench({ mode: 'live', broker });
  await b.start();
  await b.beat();
  broker.krw = 100000; // 두 몫에서 반씩 빠져 단타 몫에는 50,000원이 남는다
  await b.tick(TARGET);
  near(b.pos('s1').cost, 50000);
  assert.ok(broker.krw >= 50000, '추세 몫의 돈은 쓰지 않는다');
});

test('계좌에 직접 산 코인이 있어도 몫에 들어가지 않는다', async () => {
  const broker = fakeLive({ krw: 300000 });
  broker.coins = { BTC: { qty: 7, locked: 0, avgPrice: 1 }, ETH: { qty: 7, locked: 0, avgPrice: 1 } };
  const b = bench({ mode: 'live', broker });
  await b.start();
  await b.tick(TARGET);
  near(b.pos('s1').cost, 150000);
});

test('먼저 산 종목의 값이 달라져도 서로의 몫을 쓰지 않는다', async () => {
  for (const price of [99500, 110000]) {
    const b = bench({ krw: 1e6 });
    await b.start();
    await b.tick(TARGET);
    await b.tick(price);
    await b.tick(TARGET, ETH);
    near(b.pos('s1').cost, 500000);
    near(b.pos('s2').cost, 500000);
    assert.ok((await b.broker.getBalance()).krw >= 0);
  }
});

test('잔고 조회 실패·이상한 값: 사지 않고 멈추지도 않는다. 옛 잔고로 금액을 정하지 않는다', async () => {
  for (const bad of [() => { throw new Error('끊김'); }, () => null, () => ({}), () => ({ krw: NaN, coins: {} })]) {
    const broker = fakeLive();
    const real = broker.getBalance;
    broker.getBalance = async () => bad();
    const b = bench({ mode: 'live', broker });
    await b.start();
    await b.tick(TARGET);
    assert.deepEqual([b.pos('s1'), broker.orders.length, b.e().running, b.m.shareOf('swing')], [null, 0, true, null]);
    broker.getBalance = real;
    for (let i = 0; i < 8 && !b.pos('s1'); i++) await b.tick(TARGET, BTC, 10000);
    near(b.pos('s1').cost, 100000);
    assert.equal(broker.count('buy'), 1);
  }
});

test('원격 PIN: 돈이 나가는 한도를 늘리는 변경만 묻는다', () => {
  const base = defaultSettings2();
  const changed = (fn) => { const s = defaultSettings2(); fn(s); return s; };
  const up = [(s) => { s.slots[0].safety.maxOrderLive = 600000; }, (s) => { s.account.maxLossPct = 30; }, (s) => { s.account.dailyMaxOrders = 20; }];
  for (const fn of up) assert.deepEqual([raisesLimits(base, changed(fn)), raisesLimits(changed(fn), base)], [true, false]);
  const lossOn = changed((s) => { s.account.dailyLossLimit = { on: true, pct: 5 }; });
  assert.deepEqual([raisesLimits(lossOn, base), raisesLimits(base, lossOn), raisesLimits(base, defaultSettings2())], [true, false, false]);
});

test('손실 한도 기준: 처음 정한 몫을 한도를 풀 때까지 유지한다. 입금해도, 다시 켜도 같고, 풀면 다시 정한다', async () => {
  const b = bench({ krw: 1e6 });
  await b.start();
  await b.beat();
  near(b.m.lossView().budget, 1e6);
  await b.tick(TARGET);
  b.broker.account.krw += 1e7; // 두 몫에 반씩 들어간다
  await b.go(D0 + DAY + 20000);
  assert.ok(b.m.shareOf('swing').krw > 2.9e6);
  near(b.m.lossView().budget, 1e6);
  b.reopen(b.now + 1000);
  await b.start();
  near(b.m.lossView().budget, 1e6);
  b.m.guard.tripped = { at: 1, reason: 'x' };
  assert.equal(b.m.releaseGuard(), true);
  assert.ok(b.m.lossView().budget > 5.8e6);
});

test('손실이 있는 채로 총자산이 잠깐 0원·모자람·모름이면 그 값을 손실 한도의 기준으로 굳히지 않는다', async () => {
  const saved = (o) => ({ version: 2, slots: {}, account: { guard: { realized: -30000, base: 0, tripped: null, joined: ['s1', 's2'], basis: {} } }, wasRunning: [], ...o });
  for (const krw of [0, 5000]) {
    const b = bench({ krw, saved: saved() });
    await b.start();
    await b.beat();
    assert.deepEqual([b.m.guard.basis, b.m.guard.tripped], [{}, null], `${krw}원`);
  }
  // 다른 종목의 시세가 아직 없음: 한 종목 몫이 빠진 한도로 잘못 멈추지 않는다
  const position = { market: BTC, qty: 0.5, avgPrice: OPEN, cost: 50025, enteredAt: T0 - 1000, dryRun: false, exit: null, sold: null };
  const c = bench({ krw: 1e6, saved: saved({ slots: { s1: { ...bench().st('s1'), position } } }) });
  c.broker.account.coins.BTC = { qty: 0.5, avgPrice: OPEN };
  c.quote(ETH);
  await c.m.start('s2');
  for (let i = 0; i < 3; i++) await c.beat(1000, { quiet: [BTC] });
  assert.equal(c.m.guard.tripped, null);
  assert.equal(c.m.shareOf('swing'), null, '값을 모르는 보유가 있으면 몫도 정하지 않는다');
});

test('시험 모드(DRY-RUN) 보유는 총자산에 두 번 세지 않는다', async () => {
  const broker = fakeLive({ krw: 200000 });
  broker.marketBuy = async (market, krw, price) => ({ side: 'buy', market, price, qty: krw / price, krw, fee: krw * 0.0005, dryRun: true });
  const b = bench({ mode: 'live', broker });
  await b.start();
  await b.tick(TARGET);
  assert.equal(b.pos('s1').dryRun, true);
  assert.equal(b.m.totalOf(await broker.getBalance(), b.book.price), 400000);
});

test('화면·요약: 엔진이 산 금액과 같은 값을 미리 보여 준다. 잔고를 모르면 지어내지 않는다', async () => {
  const b = bench();
  assert.equal(b.m.planView('s1'), null);
  await b.start();
  await b.beat();
  const seen = b.m.planView('s1');
  await b.tick(TARGET);
  assert.equal(b.fills('buy')[0].krw, seen.order);
  const rep = (plans) => buildReport({ mode: 'paper', now: b.now, slots: b.settings.slots, states: b.m.states(), price: b.book.price, plans });
  assert.equal(rep({ s1: seen, s2: b.m.planView('s2') }).total.budget, 200000);
  assert.equal(rep({}).markets[0].budget, null);
});
