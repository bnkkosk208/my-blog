import test from 'node:test';
import assert from 'node:assert/strict';
import { applyTick, commonSlots, dayOf, fillGaps, mergeBars, slotOf, tickOf, toDaily, validBar } from '../lib/candles.js';
import { flat } from './helpers.js';

const b = (p) => [p, p + 1, p - 1, p];
const same = (p) => [p, p, p, p];

test('한국 8:59와 9:00에서 날이 바뀐다(기기 시간대와 무관)', () => {
  const nine = Date.parse('2026-12-31T09:00:00+09:00');
  assert.equal(dayOf(nine - 60000), dayOf(nine) - 1);
  assert.equal(slotOf(nine - 60000), 95);
  assert.equal(slotOf(nine), 0);
  assert.equal(tickOf(nine), dayOf(nine) * 96);
});

test('빠진 봉: 가운데와 200개 경계는 앞 종가로 채운다', () => {
  const bars = fillGaps(mergeBars([b(10)], [[1, b(11)], [4, b(20)]]), 5);
  assert.deepEqual(bars, [b(10), b(11), same(11), same(11), b(20)]);
  const first = Array.from({ length: 199 }, (_, i) => [i, b(100 + i)]); // 199번 칸이 비었다
  assert.deepEqual(fillGaps(mergeBars([], first), 5).length, 199, '뒤 봉이 없으면 채우지 않는다');
  const joined = fillGaps(mergeBars(mergeBars([], first), [[200, b(500)]]), 5);
  assert.deepEqual(joined.slice(198), [b(298), same(298), b(500)]);
});

test('빠진 봉: 하루 첫 칸은 전날 마지막 종가, 시작일 첫 칸은 전날 종가', () => {
  const day = flat(100, 96);
  assert.deepEqual(fillGaps(mergeBars(day, [[97, b(200)]]), 5)[96], same(100));
  assert.deepEqual(fillGaps(mergeBars([], [[1, b(200)]]), 77), [same(77), b(200)]);
});

test('빠진 봉: 끝 칸은 뒤 봉이 없으면 채우지 않는다', () => {
  assert.deepEqual(fillGaps([b(10), null, null], 5), [b(10)]);
  assert.deepEqual(fillGaps([null], 5), []);
});

test('mergeBars: 같은 칸은 새 것으로, 받은 배열은 그대로', () => {
  const old = [b(10), b(11)];
  assert.deepEqual(mergeBars(old, [[1, b(12)], [-1, b(9)]]), [b(10), b(12)]);
  assert.deepEqual(old, [b(10), b(11)]);
});

test('하루 봉, 현재가, 공통 칸, 이상한 봉', () => {
  const day = flat(100, 96);
  day[3] = [100, 130, 90, 120];
  day[95] = [100, 110, 100, 105];
  assert.deepEqual(toDaily([...day, ...flat(1, 95)]), [[100, 130, 90, 105]]);
  assert.deepEqual(applyTick([100, 110, 95, 105], 120), [100, 120, 95, 120]);
  assert.deepEqual(applyTick([100, 110, 95, 105], 90), [100, 110, 90, 90]);
  assert.equal(commonSlots([1, 2, 3], [1]), 1);
  assert.ok(validBar([100, 110, 95, 105]));
  for (const bad of [[0, 1, 0, 1], [100, 90, 95, 100], [100, 101, 100.5, 101], [1, 1, 1], [NaN, 1, 1, 1], null]) assert.ok(!validBar(bad));
});
