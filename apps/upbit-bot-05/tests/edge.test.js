import test from 'node:test';
import assert from 'node:assert/strict';
import { average, createState, replay, runDay, valueOf } from '../lib/replay.js';
import { fixtures, flat, inputOf } from './helpers.js';

const F = 0.999;
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} ≠ ${b}`);
/** 종가만 정해 주는 하루 봉. last로 어제 봉을 통째로 정한다 */
const history = (closes, last) => {
  const out = closes.map((c) => [c, c, c, c]);
  if (last) out[out.length - 1] = last;
  return out;
};
const still = () => flat(1000, 60); // 이더리움은 움직이지 않게 둔다(폭 0, 종가 = 평균)
const day = (price, edits = {}, n = 96) => flat(price, n).map((b, i) => edits[i] ?? b);
const run = (state, btcHist, btcBars) => runDay(state, { hist: [btcHist, still()], bars: [btcBars, flat(1000, btcBars.length)] });
const acts = (r) => r.log.map((x) => `${x[1]} ${x[2]} ${x[3]} ${x[4]}`);
// 어제 시1050 고1100 저1050 종1100 → 폭 50, 목표가 = 오늘 시가 + 30(1130), 손절가 1073.5
const upHist = () => history(Array(60).fill(1000), [1050, 1100, 1050, 1100]);
const swingOnly = (krw = 200000) => createState(krw, false);

test('단타: 고가 = 목표가면 목표가에 사고, 1 모자라면 안 산다', () => {
  const r = run(swingOnly(), upHist(), day(1100, { 5: [1100, 1130, 1100, 1150] }));
  assert.deepEqual(acts(r), ['5 단타 0 매수']);
  assert.equal(r.log[0][5], 1130);
  near(r.state.swing.cash, 100000);
  near(r.state.swing.qty[0], 100000 * F / 1130);
  assert.equal(run(swingOnly(), upHist(), day(1100, { 5: [1100, 1129, 1100, 1150] })).log.length, 0);
});

test('단타: 봉 시가가 목표가보다 높으면 시가에 산다', () => {
  const r = run(swingOnly(), upHist(), day(1100, { 5: [1170, 1180, 1165, 1170] }));
  assert.equal(r.log[0][5], 1170);
});

test('단타: 저가 = 산 값×0.95면 손절하고 그날 다시 안 산다', () => {
  const line = 1130 * 0.95;
  const hold = day(1150, { 0: [1100, 1130, 1100, 1150] });
  const at = (low) => run(swingOnly(), upHist(), hold.map((b, i) => (i === 3 ? [1150, 1150, low, 1150] : i === 9 ? [1150, 1200, 1150, 1150] : b)));
  const r = at(line);
  assert.deepEqual(acts(r), ['0 단타 0 매수', '3 단타 0 손절']);
  assert.equal(r.log[1][5], line);
  near(r.equity, 100000 + 100000 * F / 1130 * line * F);
  assert.equal(at(line + 0.01).log.length, 1);
});

test('단타: 봉 시가가 이미 손절가 아래면 시가에 판다', () => {
  const r = run(swingOnly(), upHist(), day(1150, { 0: [1100, 1130, 1100, 1150], 1: [1050, 1060, 1040, 1050] }));
  assert.equal(r.log[1][5], 1050);
});

test('단타: 산 봉의 종가가 산 값×0.95 이하면 그 값에 바로 손절', () => {
  const line = 1130 * 0.95; 
  const r = run(swingOnly(), upHist(), day(1150, { 0: [1100, 1130, 1060, line] }));
  assert.deepEqual(acts(r), ['0 단타 0 매수', '0 단타 0 손절']);
  assert.equal(r.log[1][5], line);
  near(r.state.swing.cash, 100000 + 100000 * F / 1130 * line * F);
  // 산 봉의 저가만 낮고 종가가 높으면 그 봉에서는 손절하지 않는다
  assert.deepEqual(acts(run(swingOnly(), upHist(), day(1150, { 0: [1100, 1130, 1060, 1150] }))), ['0 단타 0 매수']);
});

test('단타: 5,000원 미만이면 그날 시도를 끝낸다', () => {
  const poor = { days: 1, swing: { cash: 9998, qty: [0, 0], paid: [0, 0] }, trend: null };
  const r = run(poor, upHist(), day(1100, { 5: [1100, 1130, 1100, 1150] }));
  assert.equal(r.log.length, 0);
  assert.equal(r.today.done[0], 'short');
  poor.swing.cash = 10000;
  assert.equal(run(poor, upHist(), day(1100, { 5: [1100, 1130, 1100, 1150] })).log.length, 1);
});

test('단타: 어제 폭 0이면 안 산다', () => {
  const h = history(Array(60).fill(1000), [1100, 1100, 1100, 1100]);
  assert.equal(run(swingOnly(), h, day(1100, { 5: [1100, 1300, 1100, 1300] })).log.length, 0);
});

test('단타: 어제 종가 = 20일 평균이면 안 산다', () => {
  const h = history(Array(60).fill(1000), [1000, 1050, 1000, 1000]);
  assert.equal(average(h, 20), 1000);
  assert.equal(run(swingOnly(), h, day(1000, { 5: [1000, 1200, 1000, 1200] })).log.length, 0);
  h[59] = [1000, 1050, 1000, 1001];
  assert.equal(run(swingOnly(), h, day(1000, { 5: [1000, 1200, 1000, 1200] })).log.length, 1);
});

test('단타: 93번 칸은 사고 94번 칸(8:30)은 안 산다', () => {
  assert.deepEqual(acts(run(swingOnly(), upHist(), day(1100, { 93: [1100, 1130, 1100, 1150] }))), ['93 단타 0 매수']);
  assert.equal(run(swingOnly(), upHist(), day(1100, { 94: [1100, 1130, 1100, 1150] })).log.length, 0);
});

test('단타 9시: 비용을 빼도 이익이고 어제 올랐을 때만 하루 더', () => {
  const held = (paid) => ({ days: 1, swing: { cash: 0, qty: [100, 0], paid: [paid, 0] }, trend: null });
  const bars = day(1100, {}, 1);
  assert.equal(run(held(1000), upHist(), bars).log.length, 0);
  assert.deepEqual(acts(run(held(1100 * F ** 2), upHist(), bars)), ['0 단타 0 9시매도']); // 같으면 판다
  const down = history(Array(60).fill(1000), [1100, 1100, 1000, 1100]); // 시가 = 종가
  const r = run(held(1000), down, bars);
  assert.deepEqual(acts(r), ['0 단타 0 9시매도']);
  near(r.state.swing.cash, 100 * 1100 * F);
});

test('단타: 9시에 판 종목도 같은 날 목표가에 닿으면 다시 산다', () => {
  const held = { days: 1, swing: { cash: 0, qty: [100, 0], paid: [1200, 0] }, trend: null };
  assert.deepEqual(acts(run(held, upHist(), day(1100, { 2: [1100, 1130, 1100, 1130] }))), ['0 단타 0 9시매도', '2 단타 0 매수']);
});

const trendState = (over = {}, days = 1) => ({
  days,
  swing: { cash: 100000, qty: [0, 0], paid: [0, 0] },
  trend: { cash: 100000, qty: [0, 0], lock: [false, false], ...over },
});
const trendActs = (state, closes, price = 1000) => acts(run(state, history(closes), day(price, {}, 1))).filter((x) => x.includes('추세'));

test('추세: 종가 = 50일 평균이면 안 사고, 들고 있으면 판다', () => {
  const same = Array(60).fill(1000);
  assert.deepEqual(trendActs(trendState(), same), []);
  const r = run(trendState({ cash: 0, qty: [10, 0], lock: [true, false] }), history(same), day(1000, {}, 1));
  assert.deepEqual(acts(r), ['0 추세 0 정리']);
  assert.equal(r.state.trend.lock[0], false, '50일 평균 이하에서는 다시 사기 조건이 풀린다');
  near(r.state.trend.cash, 10 * 1000 * F);
});

// 옛날은 900, 최근 10일 평균이 정확히 1000
const tenAt = (last) => [...Array(50).fill(900), ...Array(8).fill(1000), 2000 - last, last];

test('추세: 종가 = 10일 평균이면 사고, 들고 있으면 안 판다', () => {
  assert.equal(average(history(tenAt(1000)), 10), 1000);
  assert.deepEqual(trendActs(trendState(), tenAt(1000)), ['0 추세 0 매수']);
  assert.deepEqual(trendActs(trendState({ cash: 0, qty: [10, 0] }), tenAt(1000)), []);
  assert.deepEqual(trendActs(trendState(), tenAt(999)), []);
  const r = run(trendState({ cash: 0, qty: [10, 0] }), history(tenAt(999)), day(1000, {}, 1));
  assert.deepEqual(acts(r), ['0 추세 0 정리']);
  assert.equal(r.state.trend.lock[0], true, '10일 평균 때문에 팔면 다시 사기 조건이 걸린다');
});

test('추세: 다시 사기는 앞 10일 최고 종가와 같으면 산다', () => {
  const peak = [...Array(49).fill(900), 1100, ...Array(9).fill(1000)]; // 앞 10일 최고 1100
  const locked = () => trendState({ lock: [true, false] });
  assert.deepEqual(trendActs(locked(), [...peak, 1100]), ['0 추세 0 매수']);
  assert.deepEqual(trendActs(locked(), [...peak, 1099]), []);
  assert.deepEqual(trendActs(trendState(), [...peak, 1099]), ['0 추세 0 매수']);
  const r = run(locked(), history([...peak, 1100]), day(1000, {}, 1));
  assert.equal(r.state.trend.lock[0], false);
  near(r.state.trend.cash, 50000);
  // 최고 종가가 11일 전이면 보지 않는다
  assert.deepEqual(trendActs(locked(), [...Array(48).fill(900), 1200, ...Array(10).fill(1000), 1000]), ['0 추세 0 매수']);
});

test('추세: 5,000원 미만이면 안 산다', () => {
  assert.deepEqual(trendActs(trendState({ cash: 9999 }), tenAt(1000)), []);
  assert.deepEqual(trendActs(trendState({ cash: 10000 }), tenAt(1000)), ['0 추세 0 매수']);
});

test('반반: 30·60일째만, 큰 쪽 현금에서 차이의 반을', () => {
  const moved = (days, over) => {
    const s = trendState({ cash: 60000 }, days);
    Object.assign(s.swing, over);
    const r = run(s, history(Array(60).fill(1000)), day(1000, {}, 1));
    return { r, x: r.log.filter((l) => l[2] === '반반').map((l) => l[5]) };
  };
  assert.deepEqual([0, 1, 29, 30, 31, 59, 60].map((d) => moved(d).x), [[], [], [], [20000], [], [], [20000]]);
  const { r } = moved(30);
  assert.equal(r.state.swing.cash, 80000);
  assert.equal(r.state.trend.cash, 80000);
  // 반대 방향은 음수
  assert.deepEqual(moved(30, { cash: 20000 }).x, [-20000]);
});

test('반반: 옮길 현금이 모자라면 있는 만큼만', () => {
  // 어제 오른 봉이라 단타는 하루 더 들고, 코인은 팔지 않는다
  const s = trendState({ cash: 10000 }, 30);
  s.swing = { cash: 3000, qty: [100, 0], paid: [900, 0] };
  const h = history(Array(60).fill(1000), [990, 1000, 990, 1000]);
  const r = run(s, h, day(1000, {}, 1));
  assert.deepEqual(r.log.map((x) => x.slice(1)), [[0, '반반', -1, '옮김', 3000]]);
  assert.equal(r.state.swing.cash, 0);
  assert.equal(r.state.swing.qty[0], 100);
  assert.equal(r.state.trend.cash, 13000);
});

test('평가금액에서 파는 비용은 빼지 않는다', () => {
  assert.equal(valueOf({ cash: 10, qty: [2, 3] }, [100, 10]), 240);
  assert.equal(valueOf(null, [1, 1]), 0);
});

test('진행 중: 여러 칸에서 잘라도 그때까지의 거래가 같고, 이으면 한 번에 계산한 것과 같다', () => {
  for (const f of fixtures.slice(0, 3)) {
    const input = inputOf(f);
    const full = replay(input);
    for (const n of [1, 95, 96, 97, 96 * 20 + 1, 96 * 30 + 40, f.days * 96 - 1]) {
      const part = replay({ ...input, m15: input.m15.map((l) => l.slice(0, n)) });
      const day = Math.floor((n - 1) / 96);
      const slot = (n - 1) % 96;
      assert.equal(part.today.day, day);
      assert.equal(part.today.slots, slot + 1);
      assert.deepEqual(part.log, full.log.filter((x) => x[0] < day || (x[0] === day && x[1] <= slot)));
      assert.deepEqual(part.equity.slice(0, day), full.equity.slice(0, day));
    }
    assert.deepEqual(replay(input), full);
  }
});

test('진행 중: 잠정 봉이 바뀌면 거래도 바뀐다', () => {
  const daily = [upHist(), still()];
  const with5 = (bar) => replay({ daily, startKrw: 200000, withTrend: false, m15: [day(1100, { 5: bar }, 6), flat(1000, 6)] });
  assert.equal(with5([1100, 1100, 1100, 1100]).log.length, 0);
  assert.equal(with5([1100, 1130, 1100, 1130]).log.length, 1);
});

test('진행 중: 한 종목만 받았으면 두 종목 모두 받은 칸까지만', () => {
  const [f] = fixtures;
  const one = replay({ ...inputOf(f), m15: [f.m15[0], []] });
  assert.deepEqual([one.equity, one.log, one.today], [[], [], null]);
  const r = replay({ ...inputOf(f), m15: [f.m15[0], f.m15[1].slice(0, 96)] }); // 새 날은 둘 다 첫 봉이 있어야 연다
  assert.equal(r.equity.length, 1);
});
