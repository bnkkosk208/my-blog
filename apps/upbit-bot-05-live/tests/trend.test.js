// 추세 규칙(lib/trend.js): 모의 05호의 계산(replay.js 사본)과 날마다 같은지, 정답 자료에 없는 경곗값
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { barsReady, freshTrend, judge, judgeDays, splitDue, splitMove, takeHalves, trendValues, TREND_BUY_MS } from '../lib/trend.js';
import { createState, runDay } from './mock05/replay.js';
import { toDaily } from './mock05/candles.js';
import { D0, DAY, MIN, SEC } from './helpers.js';

const fixtures = JSON.parse(gunzipSync(readFileSync(new URL('./fixtures.json.gz', import.meta.url))));
/** 종가만 정한 하루 봉: 마지막 값이 어제 종가다. 오늘 봉까지 붙인다 */
const barsOf = (closes, today = D0) => [...closes, closes.at(-1)].map((c, i, all) => ({ t: today - (closes.length - i) * DAY, o: c, h: c, l: c, c, ...(i ? { prev: all[i - 1] } : {}) }));
const flat = (...parts) => parts.flatMap(([n, c]) => Array(n).fill(c));

for (const f of fixtures) {
  test(`모의 05호 replay.js와 날마다 같은 판단: ${f.name}`, () => {
    let state = createState(f.startKrw, true);
    const hist = f.daily.map((x) => [...x]);
    const mine = [freshTrend(), freshTrend()];
    for (let d = 0; d < f.days; d++) {
      const today = D0 + d * DAY;
      const bars = f.m15.map((x) => x.slice(d * 96, d * 96 + 96));
      const r = runDay(state, { hist, bars });
      for (const k of [0, 1]) {
        const list = [...hist[k].map(([o, h, l, c], i, all) => ({ t: today - (all.length - i) * DAY, o, h, l, c })), { t: today, o: bars[k][0][0], h: 0, l: 0, c: 0, prev: hist[k].at(-1)[3] }];
        const held = state.trend.qty[k] > 0;
        const got = judgeDays({ trend: mine[k], list, now: today + 5 * SEC, held });
        const act = r.log.find((x) => x[2] === '추세' && x[3] === k)?.[4] || '';
        assert.equal({ buy: '매수', sell: '정리' }[got.act] || '', act, `${d}일 ${k}`);
        mine[k] = { ...got, lock: got.act === 'buy' ? false : got.lock }; // 산 것이 체결되면 조건을 푼다
        assert.equal(!!mine[k].lock, !!r.state.trend.lock[k], `${d}일 ${k} 다시 사기 조건`);
      }
      state = r.state;
      [0, 1].forEach((k) => hist[k].push(toDaily(bars[k])[0]));
    }
  });
}

test('경곗값: C = M50이면 팔고 사지 않는다. C = M10, C = H10이면 산다', () => {
  const v = (closes) => trendValues(barsOf(closes), D0);
  const same = v(flat([60, 100]));
  assert.deepEqual([same.close, same.m50, same.m10], [100, 100, 100]);
  assert.deepEqual(judge(same, { held: true, lock: false }), { act: 'sell', why: 'ma50', lock: false });
  assert.deepEqual(judge(same, { held: false, lock: true }), { act: 'rest', why: 'ma50', lock: false }, '50일 평균 이하면 조건을 푼다');
  const m10 = v(flat([50, 90], [10, 100]));
  assert.equal(m10.close, m10.m10);
  assert.equal(judge(m10, { held: true, lock: false }).act, 'hold');
  assert.equal(judge(m10, { held: false, lock: false }).act, 'buy');
  // 어제를 뺀 앞 10일의 최고 종가와 같으면 조건이 걸려 있어도 산다. 1원 낮으면 사지 않고 조건을 남긴다
  assert.equal(m10.high10, 100);
  assert.equal(judge(m10, { held: false, lock: true }).act, 'buy');
  const low = v([...flat([50, 90], [8, 95]), 100, 99]);
  assert.deepEqual(judge(low, { held: false, lock: true }), { act: 'rest', why: 'high10', lock: true });
  assert.equal(judge(low, { held: false, lock: false }).act, 'buy');
  // 10일 평균보다 조금 낮으면 팔고 조건을 건다
  const dip = v([...flat([50, 90], [9, 100]), 99.9]);
  assert.deepEqual(judge(dip, { held: true, lock: false }), { act: 'sell', why: 'ma10', lock: true });
  assert.equal(judge(dip, { held: false, lock: true }).lock, true);
});

test('최고 종가는 어제와 11일 전을 넣지 않는다. next는 다음 9시의 기준이다', () => {
  const closes = [...flat([49, 90]), 500, ...flat([9, 100]), 101, 300]; // 앞에서부터: 500은 12일 전
  const v = trendValues(barsOf(closes), D0);
  assert.equal(v.high10, 101);
  assert.equal(v.next.high10, 300);
  const tomorrow = trendValues(barsOf([...closes, v.next.avg10], D0 + DAY), D0 + DAY);
  assert.ok(Math.abs(tomorrow.close - tomorrow.m10) < 1e-9, '오늘 종가가 기준과 같으면 내일 C = M10');
  const t50 = trendValues(barsOf([...closes, v.next.avg50], D0 + DAY), D0 + DAY);
  assert.ok(Math.abs(t50.close - t50.m50) < 1e-9);
});

test('쓸 수 있는 봉: 오늘 봉, 전날 종가 일치, 빠짐없는 50일이 모두 있어야 한다', () => {
  const ok = barsOf(flat([50, 100]));
  assert.equal(barsReady(ok, D0), true);
  assert.equal(barsReady(ok.slice(1), D0), false, '49일');
  assert.equal(barsReady(ok.slice(0, -1), D0), false, '오늘 봉 없음');
  assert.equal(barsReady(ok.filter((_, i) => i !== 20), D0), false, '하루 빠짐');
  assert.equal(barsReady(ok.map((x, i) => (i === 50 ? { ...x, prev: 101 } : x)), D0), false, '어제 봉이 아직 끝난 값이 아님');
  assert.equal(barsReady(ok.map((x, i) => (i === 50 ? { ...x, prev: undefined } : x)), D0), false);
  assert.equal(barsReady(ok.map((x, i) => (i === 5 ? { ...x, c: NaN } : x)), D0), false);
});

test('매수는 9시 30분 전까지, 놓친 날은 오래된 것부터 하나씩', () => {
  const up = barsOf(flat([50, 90], [10, 100]));
  const at = (now, o = {}) => judgeDays({ trend: freshTrend(), list: up, now, held: false, ...o });
  assert.deepEqual([at(D0 + TREND_BUY_MS - 1).act, at(D0 + TREND_BUY_MS).act, at(D0 + TREND_BUY_MS).why], ['buy', 'rest', 'late']);
  assert.deepEqual([at(D0, { noBuy: true }).act, at(D0, { noBuy: true }).why], ['rest', 'manual']);
  // 사흘 꺼짐: 이틀 전에 10일 평균 아래로 내려갔다 되올랐다. 놓친 팔기를 하고 오늘은 다시 사지 않는다
  const closes = [...flat([50, 90], [10, 100]), 95, 104, 105];
  const list = barsOf(closes, D0 + 3 * DAY);
  const r = judgeDays({ trend: { ...freshTrend(), day: D0 }, list, now: D0 + 3 * DAY + MIN, held: true });
  assert.deepEqual([r.act, r.why, r.day], ['sell', 'ma10', D0 + 3 * DAY]);
  // 놓친 날에 살 신호가 있었어도 지난 매수는 하지 않고, 조건은 날마다 고친다
  const away = judgeDays({ trend: { ...freshTrend(), day: D0, lock: true }, list, now: D0 + 3 * DAY + MIN, held: false });
  assert.deepEqual([away.act, away.lock], ['buy', true], '105 ≥ 104(최고 종가)');
  const down = judgeDays({ trend: { ...freshTrend(), day: D0, lock: true }, list: barsOf([...flat([50, 90], [10, 100]), 50, 104, 103], D0 + 3 * DAY), now: D0 + 3 * DAY + MIN, held: false });
  assert.deepEqual([down.act, down.lock], ['buy', false], '50일 평균 아래로 내려간 날에 조건이 풀렸다');
  assert.equal(judgeDays({ trend: freshTrend(), list: up.slice(0, -1), now: D0, held: true }), null);
});

test('반반: 첫날에서 30, 60, 90일째. 미뤄도 다음 회차는 첫날 기준이다', () => {
  const due = (day, last = 0) => splitDue({ startDay: D0, lastDay: D0 + last * DAY }, D0 + day * DAY);
  assert.deepEqual([0, 1, 29, 30, 31, 59, 60].map((d) => due(d)), [false, false, false, true, true, true, true]);
  assert.deepEqual([due(33, 32), due(59, 32), due(60, 32), due(60, 30), due(61, 60), due(90, 60)], [false, false, true, true, false, true]);
  assert.equal(splitDue({ startDay: 0, lastDay: 0 }, D0), false);
});

test('옮길 돈은 큰 쪽의 현금까지만, 뺄 돈은 모자라면 다른 몫에서', () => {
  assert.equal(splitMove({ value: 300, cash: 300 }, { value: 100, cash: 0 }), 100);
  assert.equal(splitMove({ value: 300, cash: 30 }, { value: 100, cash: 100 }), 30);
  assert.equal(splitMove({ value: 100, cash: 100 }, { value: 300, cash: 0 }) + 0, 0);
  assert.equal(splitMove({ value: 100, cash: 100 }, { value: 300, cash: 70 }), -70);
  assert.deepEqual(takeHalves(100, 100, 60), { swing: 70, trend: 70 });
  assert.deepEqual(takeHalves(10, 100, 60), { swing: 0, trend: 50 });
  assert.deepEqual(takeHalves(100, 10, 60), { swing: 50, trend: 0 });
  assert.deepEqual(takeHalves(10, 10, 60), { swing: 0, trend: 0 });
});
