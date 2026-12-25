// 번 돈 다시 투자(v0.5): 쓸 돈 = 정한 돈 + 그 뒤 손익, 한도, 다시 세기, 재시작
import test from 'node:test';
import assert from 'node:assert/strict';
import { reinvestedParams, reinvestGain, orderKrwOf } from '../lib/strategies.js';
import { activeParams, defaultSlot, normalizeSlot, slotConfig, copySlotSettings } from '../lib/slots.js';
import { raisesLimits } from '../server/engine-host.js';
import { buildReport } from '../server/report.js';
import { PaperBroker } from '../lib/brokers.js';
import { bench } from './helpers.js';

const P = { budgetKrw: 250000, splits: 40, takePct: 5, dropPct: 2, maDays: 20 };
const ib = (o = {}) => bench({ params: { budgetKrw: 250000, splits: 10 }, reinvest: true, ...o });
/** 가격을 price로 바꾸고 직접 판다. 다시 시작해 100,000원에서 다음 15분봉에 산다 */
const sellAt = async (b, price) => {
  await b.tick(price);
  if (b.pos()) await b.e().sellPosition();
  assert.equal(b.pos(), null);
  b.prices['KRW-BTC'] = 100000;
  await b.m.start('s1');
};
const near = (a, b, d = 1) => assert.ok(Math.abs(a - b) <= d, `${a} ≈ ${b}`);

test('계산: 번 만큼 늘고 잃은 만큼 준다. 늘어난 돈은 1회 최대와 종목당 한도까지만, 정한 돈보다 줄지는 않는다', () => {
  const b = (gain, caps) => reinvestedParams(P, gain, caps).budgetKrw;
  assert.equal(b(0), 250000);
  assert.equal(b(10000.9), 260000);
  assert.equal(b(-3000), 247000);
  assert.equal(b(-300000), 0);
  assert.equal(b(NaN), 250000);
  assert.equal(b(600000, { maxMarketKrw: 500000 }), 500000);
  assert.equal(b(10000, { maxMarketKrw: 40000 }), 250000);
  // 한 번에 살 돈이 1회 최대에 딱 걸리는 돈까지
  const capped = reinvestedParams(P, 1e7, { maxOrderKrw: 300000 });
  assert.equal(orderKrwOf(capped.budgetKrw), 300000);
  assert.equal(P.budgetKrw, 250000, '설정값은 바꾸지 않는다');
  assert.equal(reinvestGain({ market: 'KRW-BTC', base: 250000, gain: 7 }, 'KRW-BTC', P), 7);
  assert.equal(reinvestGain({ market: 'KRW-BTC', base: 250000, gain: 7 }, 'KRW-ETH', P), 0);
  assert.equal(reinvestGain({ market: 'KRW-BTC', base: 40000, gain: 7 }, 'KRW-BTC', P), 0);
});

test('엔진: 벌고 나면 다음 사이클의 쓸 돈이 그만큼 커지고, 잃으면 작아진다. 화면 계산과 같다', async () => {
  for (const exit of [120000, 95000]) {
    const b = ib();
    await b.m.start('s1');
    await b.bar();
    near(b.pos().cost, 250000, 3);
    await sellAt(b, exit);
    const gain = b.e().state.reinvest.gain;
    assert.equal(gain, b.e().state.realizedPnl);
    assert.equal(gain > 0, exit > 100000);
    assert.deepEqual(activeParams(b.settings.slots[0], b.e().state, { mode: 'paper' }), b.e().params);
    await b.bar();
    near(b.pos().cost, 250000 + gain, 2);
    const a = activeParams(b.settings.slots[0], b.e().state, { mode: 'paper' });
    assert.equal(a.budgetKrw, b.e().state.cycle.budget);
  }
});

test('끄면 늘 정한 돈만 쓴다', async () => {
  const b = ib({ reinvest: false });
  await b.m.start('s1');
  await b.bar(3);
  await sellAt(b, 120000);
  assert.equal(b.e().state.reinvest, null);
  await b.bar();
  near(b.pos().cost, 250000);
});

test('다시 세기: 정한 돈을 바꿔 시작하면 0부터. 다시 켜져도 기록은 이어지고, 끄고 시작하면 지운다', async () => {
  const b = ib();
  await b.m.start('s1');
  await b.bar(3);
  b.m.stop('s1');
  await b.tick(120000);
  await b.e().sellPosition(); // 멈춘 채 직접 팔아도 센다
  b.prices['KRW-BTC'] = 100000;
  const gain = b.e().state.reinvest.gain;
  assert.ok(gain > 0);
  b.m.flush();
  b.m = b.make();
  b.m.sync(b.settings.slots);
  assert.equal(b.m.get('s1').state.reinvest.gain, gain);
  // 입력 도중의 값(5, 50, …)이 지나가도 같은 값으로 돌아오면 그대로다
  const p = b.settings.slots[0].params.infinite;
  p.budgetKrw = 5; b.m.sync(b.settings.slots);
  assert.equal(b.m.get('s1').params.budgetKrw, 5);
  p.budgetKrw = 250000; b.m.sync(b.settings.slots);
  assert.equal(b.m.get('s1').params.budgetKrw, Math.floor(250000 + gain));
  p.budgetKrw = 300000;
  await b.m.start('s1');
  assert.deepEqual(b.m.get('s1').state.reinvest, { market: 'KRW-BTC', base: 300000, gain: 0 });
  await b.bar();
  near(b.pos().cost, 300000);
  b.m.stop('s1');
  b.settings.slots[0].reinvest = false;
  await b.m.start('s1');
  assert.equal(b.m.get('s1').state.reinvest, null);
});

test('서버 한도: 번 돈이 커져도 종목당 한도 안에서만 산다. 손실 한도는 정한 돈 기준', async () => {
  const b = ib({ getCaps: () => ({ maxOrderKrw: 300000, maxMarketKrw: 275000 }) });
  await b.m.start('s1');
  b.e().state.reinvest.gain = 300000;
  assert.equal(b.e().params.budgetKrw, 275000);
  await b.bar(3);
  assert.equal(b.count('buy'), 1);
  assert.ok(b.pos().cost <= 275000 && b.pos().cost > 274990);
  assert.equal(b.m.lossView().budget, 250000);
});

test('설정: 새 종목은 켬, 값이 없는 예전 설정은 끔. 복사·엔진 설정·원격 PIN·요약에 들어간다', () => {
  assert.equal(defaultSlot('s1').reinvest, true);
  const { reinvest, ...old } = defaultSlot('s1');
  assert.equal(normalizeSlot(old).reinvest, false);
  assert.equal(normalizeSlot(defaultSlot('s1')).reinvest, true);
  assert.equal(slotConfig(defaultSlot('s1'), 'live').reinvest, true);
  assert.equal(copySlotSettings(defaultSlot('s1'), normalizeSlot(old)).reinvest, true);
  const off = { slots: [normalizeSlot(old)] };
  const on = { slots: [defaultSlot('s1')] };
  assert.equal(raisesLimits(off, on), true);
  assert.equal(raisesLimits(on, off), false);
  const rep = (slot) => buildReport({ mode: 'live', now: 0, slots: [slot], states: { s1: { reinvest: { market: 'KRW-BTC', base: 500000, gain: 1234.4 } } } }).markets[0].reinvested;
  assert.equal(rep({ ...defaultSlot('s1'), budgetMode: 'fixed' }), 1234);
  assert.equal(rep(defaultSlot('s1')), null, '총자산으로 자동은 번 돈 장부를 쓰지 않는다');
  assert.equal(rep(normalizeSlot(old)), null);
});

test('시험 모드(DRY_RUN) 체결의 손익은 쓸 돈에 더하지 않는다: 실제 주문으로 바꿨을 때 가짜로 번 돈만큼 더 사지 않게', async () => {
  let b = null;
  const broker = new PaperBroker({ getPrice: () => b.prices['KRW-BTC'], initialKrw: 1000000, now: () => b?.now ?? 0, load: () => null, save: () => {} });
  let dry = true;
  for (const k of ['marketBuy', 'marketSell']) {
    const real = broker[k].bind(broker);
    broker[k] = async (...a) => ({ ...(await real(...a)), ...(dry ? { dryRun: true } : {}) });
  }
  b = ib({ mode: 'live', broker });
  await b.m.start('s1');
  await b.bar();
  assert.equal(b.pos().dryRun, true);
  await sellAt(b, 140000);
  assert.ok(b.e().state.realizedPnl > 10000);
  assert.equal(b.e().state.reinvest.gain, 0);
  dry = false;
  await b.bar();
  near(b.pos().cost, 250000);
  await sellAt(b, 110000);
  assert.ok(b.e().state.reinvest.gain > 20000 && b.e().state.reinvest.gain < 30000, '실제 체결부터 센다');
});

test('돈이 많이 줄어 6,000원보다 작으면 사지 않고 한 번만 알리며, 멈추거나 오류로 세지 않는다', async () => {
  const b = ib();
  await b.m.start('s1');
  b.e().state.reinvest.gain = -244001; // 5,999원
  await b.bar(3);
  assert.deepEqual([b.pos(), b.ind().wait, b.logs.filter((l) => /쓸 돈을 늘리세요\(6,000원 이상\)/.test(l.msg)).length], [null, 'poor', 1]);
  assert.match((await b.m.manualBuy('s1', { krw: 6000 })).error, /모자라요/);
  assert.deepEqual([b.e().running, b.e().state.error], [true, null]);
  b.e().state.reinvest.gain = -244000; // 6,000원
  await b.bar();
  assert.equal(b.pos().buys, 1);
  // 산 뒤에 줄어도 도는 사이클의 돈은 그대로다
  b.e().state.reinvest.gain = -250000;
  await b.bar(2);
  assert.deepEqual([b.e().state.cycle.budget, b.count('buy')], [6000, 1]);
});

test('옛 물타기 사이클은 그때 정한 돈으로 끝까지 산다. 도는 중 번 돈 기록이 바뀌어도 같다', async () => {
  const b = ib({ old: true, params: { budgetKrw: 250000, splits: 40 } });
  await b.m.start('s1');
  b.e().state.reinvest.gain = -40000;
  await b.buy(); // 쓸 돈 210,000원의 1/40 = 5,250원
  b.e().state.reinvest.gain = -200000;
  await b.buy();
  near(b.pos().cost, 5250 * 3, 3);
});
