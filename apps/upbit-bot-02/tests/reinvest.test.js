// 번 돈 다시 투자(v0.5): 쓸 돈 = 정한 돈 + 그 뒤 손익, 한도, 다시 세기, 재시작
import test from 'node:test';
import assert from 'node:assert/strict';
import { reinvestedParams, reinvestGain, hybridParts, unitOrderKrw } from '../lib/strategies.js';
import { activeParams, defaultSlot, normalizeSlot, slotConfig, copySlotSettings } from '../lib/slots.js';
import { raisesLimits } from '../server/engine-host.js';
import { buildReport } from '../server/report.js';
import { PaperBroker } from '../lib/brokers.js';
import { bench, DAY } from './helpers.js';

const P = { maDays: 20, corePct: 70, gapMult: 6, splits: 1, budgetKrw: 50000 };
const hb = (o = {}) => bench({ strategy: 'hybrid', params: { splits: 1, budgetKrw: 50000 }, reinvest: true, ...o });
/** 다음 날 오전 9시(KST) 마감 뒤로 가서 추세를 up으로 바꾸고 판단시킨다 */
const nextDay = async (b, up, price) => {
  b.up = up;
  b.now = (Math.floor(b.now / DAY) + 1) * DAY + 6000;
  b.prices['KRW-BTC'] = price;
  await b.beat(0);
};
const near = (a, b, d = 1) => assert.ok(Math.abs(a - b) <= d, `${a} ≈ ${b}`);

test('계산: 번 만큼 늘고 잃은 만큼 준다. 늘어난 돈은 1회 최대와 종목당 한도까지만, 정한 돈보다 줄지는 않는다', () => {
  const b = (gain, caps) => reinvestedParams(P, gain, caps).budgetKrw;
  assert.equal(b(0), 50000);
  assert.equal(b(10000.9), 60000);
  assert.equal(b(-3000), 47000);
  assert.equal(b(-60000), 0);
  assert.equal(b(NaN), 50000);
  assert.equal(b(60000, { maxMarketKrw: 100000 }), 100000);
  assert.equal(b(10000, { maxMarketKrw: 40000 }), 50000);
  const capped = reinvestedParams(P, 60000, { maxOrderKrw: 70000 });
  assert.equal(unitOrderKrw(hybridParts(capped).core), 70000);
  assert.equal(reinvestedParams({ ...P, splits: 3 }, 1e6, { maxOrderKrw: 70000 }, 'pullback').budgetKrw, 210105);
  assert.equal(P.budgetKrw, 50000, '설정값은 바꾸지 않는다');
  assert.equal(reinvestGain({ market: 'KRW-BTC', base: 50000, gain: 7 }, 'KRW-BTC', P), 7);
  assert.equal(reinvestGain({ market: 'KRW-BTC', base: 50000, gain: 7 }, 'KRW-ETH', P), 0);
  assert.equal(reinvestGain({ market: 'KRW-BTC', base: 40000, gain: 7 }, 'KRW-BTC', P), 0);
});

test('엔진: 벌고 나면 다음 추세 매수가 그만큼 커지고, 잃으면 작아진다. 화면 계산과 같다', async () => {
  for (const exit of [120000, 95000]) {
    const b = hb();
    await b.m.start('s1');
    near(b.pos().cost, 35000);
    await nextDay(b, false, exit);
    assert.equal(b.pos(), null);
    const gain = b.e().state.reinvest.gain;
    assert.equal(gain, b.e().state.realizedPnl);
    assert.equal(gain > 0, exit > 100000);
    await nextDay(b, true, exit);
    near(b.pos().core.cost, (50000 + gain) * 0.7, 2);
    assert.deepEqual(activeParams(b.settings.slots[0], b.e().state, { mode: 'paper' }), b.e().params);
  }
});

test('끄면 늘 정한 돈만 쓴다', async () => {
  const b = hb({ reinvest: false });
  await b.m.start('s1');
  await nextDay(b, false, 120000);
  assert.equal(b.pos(), null);
  assert.equal(b.e().state.reinvest, null);
  await nextDay(b, true, 120000);
  near(b.pos().core.cost, 35000);
});

test('다시 세기: 정한 돈을 바꿔 시작하면 0부터. 다시 켜져도 기록은 이어지고, 끄고 시작하면 지운다', async () => {
  const b = hb();
  await b.m.start('s1');
  await b.tick(120000);
  b.m.stop('s1');
  await b.e().sellPosition(); // 멈춘 채 직접 팔아도 센다
  const gain = b.e().state.reinvest.gain;
  assert.ok(gain > 0);
  b.m.flush();
  b.m = b.make();
  b.m.sync(b.settings.slots);
  assert.equal(b.m.get('s1').state.reinvest.gain, gain);
  // 입력 도중의 값(5, 50, …)이 지나가도 같은 값으로 돌아오면 그대로다
  const p = b.settings.slots[0].params.hybrid;
  p.budgetKrw = 5; b.m.sync(b.settings.slots);
  assert.equal(b.m.get('s1').params.budgetKrw, 5);
  p.budgetKrw = 50000; b.m.sync(b.settings.slots);
  assert.equal(b.m.get('s1').params.budgetKrw, Math.floor(50000 + gain));
  p.budgetKrw = 60000;
  await b.m.start('s1');
  assert.deepEqual(b.m.get('s1').state.reinvest, { market: 'KRW-BTC', base: 60000, gain: 0 });
  near(b.pos().core.cost, 42000);
  b.m.stop('s1');
  b.settings.slots[0].reinvest = false;
  await b.m.start('s1');
  assert.equal(b.m.get('s1').state.reinvest, null);
});

test('서버 한도: 번 돈이 커져도 종목당 한도 안에서만 산다. 손실 한도는 정한 돈 기준', async () => {
  const b = hb({ getCaps: () => ({ maxOrderKrw: 70000, maxMarketKrw: 55000 }) });
  await b.m.start('s1');
  b.e().state.reinvest.gain = 30000;
  assert.equal(b.e().params.budgetKrw, 55000);
  await b.tick(99000); // 한 간격 아래
  assert.ok(b.pos().swing);
  near(b.pos().swing.cost, 16500);
  assert.ok(b.pos().cost <= 55000);
  assert.equal(b.m.lossView().budget, 50000);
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
  const rep = (slot) => buildReport({ mode: 'live', now: 0, slots: [slot], states: { s1: { reinvest: { market: 'KRW-BTC', base: 50000, gain: 1234.4 } } } }).markets[0].reinvested;
  assert.equal(rep(defaultSlot('s1')), 1234);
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
  b = hb({ mode: 'live', broker });
  await b.m.start('s1');
  assert.equal(b.pos().dryRun, true);
  await nextDay(b, false, 140000);
  assert.equal(b.pos(), null);
  assert.ok(b.e().state.realizedPnl > 10000);
  assert.equal(b.e().state.reinvest.gain, 0);
  dry = false;
  await nextDay(b, true, 140000);
  near(b.pos().core.cost, 35000);
  await nextDay(b, false, 150000);
  assert.ok(b.e().state.reinvest.gain > 2000 && b.e().state.reinvest.gain < 3000, '실제 체결부터 센다');
});

test('추세 몫을 든 채 조금 잃어도 단타가 막히지 않는다: 남은 돈만큼만 줄여 산다', async () => {
  const b = hb();
  await b.m.start('s1');
  b.e().state.reinvest.gain = -1000;
  await b.tick(99000);
  assert.ok(b.pos().swing, b.logs.at(-1).msg);
  near(b.pos().swing.cost, 14000, 2);
  assert.ok(b.pos().cost <= 49000);
  // 번 돈이 줄어든 때도 같다(산 뒤 5,000원 → 4,000원)
  const d = hb();
  await d.m.start('s1');
  d.e().state.reinvest.gain = 5000;
  d.e().state.position = { ...d.pos(), cost: 38500, core: { ...d.pos().core, cost: 38500 } };
  d.e().state.reinvest.gain = 4000;
  await d.tick(99000);
  near(d.pos().swing.cost, 15500, 2);
  // 살 수 있는 돈이 최소 주문보다 작으면 사지 않고, 파는 것은 그대로 된다
  const c = hb();
  await c.m.start('s1');
  c.e().state.reinvest.gain = -20000;
  await c.tick(99000);
  assert.equal(c.pos().swing, null);
  assert.ok(c.e().running);
  await nextDay(c, false, 99000);
  assert.equal(c.pos(), null);
  c.e().state.reinvest.gain = -46000;
  await nextDay(c, true, 99000);
  assert.equal(c.pos(), null);
  assert.ok(c.e().running);
  assert.equal(c.e().state.error, null);
});
