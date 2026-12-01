// 차트 실시간 갱신 테스트: 봉이 마감된 뒤 새 봉을 아직 못 받아도 실시간 가격으로 새 봉을 이어 그리는지 확인
// 실행: node --test tests/chart.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.requestAnimationFrame = () => 1; // 그리기는 하지 않는다
globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
const { createChart } = await import('../ui/chart.js');

const MIN15 = 15 * 60 * 1000;
const fakeCanvas = { getContext: () => ({}), getBoundingClientRect: () => ({ width: 300, height: 200 }) };

test('진행 중인 봉은 실시간 가격으로 종가·고가·저가가 바뀐다', () => {
  const t0 = Math.floor(Date.UTC(2026, 11, 1, 0, 0) / MIN15) * MIN15;
  const candles = [{ t: t0, o: 100, h: 110, l: 90, c: 100, v: 1 }];
  const chart = createChart(fakeCanvas);
  chart.setData({ candles, unit: 'minutes/15', ma: { short: [null], long: [null] } });
  chart.updateLastPrice(120, t0 + 60000);
  assert.equal(candles.length, 1);
  assert.deepEqual([candles[0].c, candles[0].h, candles[0].l], [120, 120, 90]);
});

test('봉이 마감됐는데 새 봉이 없으면 실시간 가격으로 새 봉을 만든다(차트가 멈추지 않음)', () => {
  const t0 = Math.floor(Date.UTC(2026, 11, 1, 0, 0) / MIN15) * MIN15;
  const candles = [{ t: t0, o: 100, h: 110, l: 90, c: 100, v: 1 }];
  const ma = { short: [null], long: [null] };
  const chart = createChart(fakeCanvas);
  chart.setData({ candles, unit: 'minutes/15', ma });
  chart.updateLastPrice(105, t0 + MIN15 + 5000);
  chart.updateLastPrice(107, t0 + MIN15 + 9000);
  assert.equal(candles.length, 2);
  assert.equal(candles[1].t, t0 + MIN15);
  assert.deepEqual([candles[1].o, candles[1].h, candles[1].l, candles[1].c], [105, 107, 105, 107]);
  assert.equal(ma.short.length, 2, '이동평균 배열 길이도 봉 수와 맞춘다');
});
