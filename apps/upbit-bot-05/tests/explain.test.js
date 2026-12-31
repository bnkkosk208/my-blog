import test from 'node:test';
import assert from 'node:assert/strict';
import * as ex from '../lib/explain.js';
import { SLOTS } from '../lib/candles.js';
import { replay } from '../lib/replay.js';
import { fixtures, flat, inputOf } from './helpers.js';

const DAY = 20818; // 2026-12-31
const NOW = Date.parse('2026-12-31T14:00:00+09:00');
const today = (over = {}) => ({
  day: 0, slots: 10, open: [1000, 1000], price: [1000, 1000], range: [50, 50], target: [1012, 1030],
  avg20: [900, 900], prevClose: [1000, 1000], share: 50000, done: [null, null], hist: [flat(1000, 60), flat(1000, 60)], ...over,
});
const swing = (over = {}) => ({ cash: 100000, qty: [0, 0], paid: [0, 0], ...over });
const trend = (over = {}) => ({ cash: 100000, qty: [0, 0], lock: [false, false], ...over });

test('단타 상태마다 글', () => {
  const at = (t, s) => ex.dayTradeStatus(today(t), swing(s), 0).title;
  assert.equal(at({ target: [123456000, 1], price: [122000000, 1] }), '기다리는 중 · 목표가 123,456,000원까지 1.2% 남음');
  assert.equal(at({ prevClose: [899, 1] }), '오늘은 쉬어요 · 어제 종가가 20일 평균 아래예요');
  assert.equal(at({ prevClose: [900, 1] }), '오늘은 쉬어요 · 어제 종가가 20일 평균과 같아요');
  assert.equal(at({ range: [0, 1] }), '오늘은 쉬어요 · 어제 값이 움직이지 않았어요');
  assert.equal(at({ done: ['stopped', null] }), '손절했어요. 오늘은 더 사지 않아요');
  assert.equal(at({ done: ['short', null] }), '돈이 5,000원보다 적어 못 사요');
  assert.equal(at({ slots: 95 }), '8:30~9:00에는 사지 않아요');
  assert.match(at({ slots: 94 }), /^기다리는 중/);
  const held = ex.dayTradeStatus(today({ done: ['bought', null], price: [1000000, 1], open: [1000000, 1] }), swing({ qty: [1, 0], paid: [1020000, 0] }), 0);
  assert.equal(held.title, '보유 중 · 손절가까지 3.1%');
  assert.equal(held.detail, '내일 9시에 1,022,043원보다 높으면 하루 더 들어요');
});

test('추세 상태마다 글', () => {
  const at = (t, s) => ex.trendStatus(today(t), trend(s), 0);
  const hist = [[...flat(900, 50), ...flat(1000, 10)], flat(1, 60)];
  const held = at({ hist, price: [1100, 1] }, { qty: [1, 0] });
  assert.equal(held.title, '보유 중 · 10일 기준까지 -9.1%, 50일 기준까지 -16.3%');
  assert.equal(held.detail, '오늘 종가가 기준 아래면 내일 9시에 팔아요');
  assert.match(at({ hist, price: [990, 1] }, { qty: [1, 0] }).detail, /^지금은 기준 아래예요/);
  const wait = at({ hist: [[...flat(1040, 51), ...flat(900, 9)], flat(1, 60)] });
  assert.match(wait.title, /^현금 · 50일 기준까지 \+1\.4%, 10일 기준 위$/);
  assert.equal(wait.detail, '둘 다 넘으면 내일 9시에 사요');
  assert.equal(at({ price: [1100, 1] }).detail, '오늘 이대로 끝나면 내일 9시에 사요');
  assert.equal(at({}, { lock: [true, false] }).title, '10일 평균 때문에 팔았어요 · 최근 10일 최고 종가 1,000원 이상이면 다시 사요');
  assert.match(at({}, { lock: [true, false] }).detail, /50일 기준 1,000원보다도 높아야/);
  assert.equal(at({}, { cash: 9000 }).detail, '돈이 5,000원보다 적어 못 사요');
});

test('받기 상태마다 글', () => {
  const at = (status, over = {}) => ex.feedText(
    { net: { kind: 'ok' }, requests: 0, seconds: 0, live: false, wsFails: 0, caughtUp: true, waitingFirstDay: false, ...status },
    { startDay: DAY - 2, slots: 2 * SLOTS + 20, now: NOW, ...over },
  );
  assert.equal(at({ caughtUp: false, requests: 18, seconds: 180 }, { slots: 2 * SLOTS }).text, '봉을 받는 중 · 약 3분 남음 · 12/30까지 계산했어요');
  assert.equal(at({ caughtUp: false, requests: 4, seconds: 31.5 }, { slots: 0 }).text, '봉을 받는 중 · 약 40초 남음');
  assert.equal(at({ caughtUp: false, requests: 352, seconds: 3700 }, { slots: 0 }).text, '봉을 받는 중 · 약 1시간 2분 남음');
  assert.equal(at({ net: { kind: 'offline' } }).text, '시세를 받지 못해 다시 하고 있어요');
  assert.equal(at({ net: { kind: 'limit', until: NOW + 41500 } }).text, '업비트가 잠시 쉬라고 했어요. 42초 뒤 다시 받아요');
  assert.equal(at({ net: { kind: 'stopped' } }).retry, true);
  assert.equal(at({}, { slots: 2 * SLOTS }).text, '오늘 첫 봉을 기다려요');
  assert.equal(at({ live: true }).text, '실시간으로 보고 있어요');
  assert.equal(at({ wsFails: 2 }).text, '실시간 연결이 끊겨 1분마다 받고 있어요');
  assert.equal(at({}).text, '12/31 13:45 봉까지 계산했어요');
  assert.equal(at({}, { elsewhere: true }).text, '다른 탭에서 받고 있어요');
});

test('시작 안내와 금액 검사', () => {
  assert.match(ex.startInfo(Date.parse('2026-12-31T08:59:59+09:00')).text, /^어제 오전 9시부터/);
  assert.equal(ex.startInfo(Date.parse('2026-12-31T08:59:59+09:00')).day, DAY - 1);
  assert.match(ex.startInfo(Date.parse('2026-12-31T09:00:00+09:00')).text, /^오늘 오전 9시부터/);
  assert.equal(ex.startInfo(NOW).day, DAY);
  assert.deepEqual(['50,000', '100000000', ' 200,000원 '].map((t) => ex.parseAmount(t).value), [50000, 100000000, 200000]);
  for (const bad of ['', '49999', '100000001', '50000.5', '-60000', '1e6', '오만']) assert.ok(ex.parseAmount(bad).error, bad);
});

test('거래 기록과 비교 글', () => {
  assert.deepEqual(ex.logText([0, 5, '단타', 0, '매수', 1130.4], DAY), { when: '12/31 10:15', who: '단타 몫 · 비트코인', what: '샀어요 · 1,130원' });
  assert.equal(ex.logText([0, 0, '반반', -1, '옮김', 1234], DAY).what, '단타 몫 → 추세 몫 1,234원');
  assert.equal(ex.logText([0, 0, '반반', -1, '옮김', -1234], DAY).what, '추세 몫 → 단타 몫 1,234원');
  for (const f of fixtures) for (const x of f.expect.half.log) assert.doesNotMatch(Object.values(ex.logText(x, DAY)).join(), /undefined|NaN/);
  assert.equal(ex.compareText(203200, 200000), '04호만 했을 때보다 3,200원 많아요');
  assert.equal(ex.compareText(200000, 203200), '04호만 했을 때보다 3,200원 적어요');
  assert.equal(ex.compareText(200000.2, 200000), '04호만 했을 때와 같아요');
  assert.equal(ex.signedPercent(-0.0001), '0.0%');
});

test('두 몫 손익의 합 = 전체 손익(반반 맞춘 뒤에도)', () => {
  for (const f of fixtures) {
    const r = replay(inputOf(f));
    const s = ex.shareResults(r, f.startKrw);
    assert.ok(Math.abs(s.swing.profit + s.trend.profit - (r.equity.at(-1) - f.startKrw)) < 1e-6);
    assert.ok(Math.abs(s.swing.value + s.trend.value - r.equity.at(-1)) < 1e-6);
  }
});

test('기준값대로 오늘을 끝내면 다음 날 판정과 같다', () => {
  let checked = 0;
  for (const f of fixtures) {
    for (let d = 1; d < f.days - 1; d++) {
      const bars = f.m15.map((l) => l.slice(0, d * SLOTS + 1)); // d일 9시 첫 봉까지
      const { state, today: t } = replay({ ...inputOf(f), m15: bars });
      if ((d + 1) % 30 === 0) continue; // 반반 맞추기가 끼면 살 돈이 달라진다
      for (const k of [0, 1]) {
        const lv = ex.nextTrendLevels(t.hist[k]);
        const levels = [lv.avg10, lv.avg50, lv.high10, ex.holdLevel(state.swing.paid[k] || t.open[k], t.open[k])];
        for (const close of levels.flatMap((v) => [v * 0.9999, v * 1.0001])) {
          // 남은 하루를 9시 값 그대로 두다 마지막 봉에서 close로 끝낸다
          const full = f.m15.map((l, j) => {
            const o = l[d * SLOTS][0];
            const end = j === k ? close : o;
            return [...l.slice(0, d * SLOTS), ...flat(o, 95), [o, Math.max(o, end), Math.min(o, end), end], ...flat(end, 1)];
          });
          const r = replay({ ...inputOf(f), m15: full });
          const did = (part, act) => r.log.some((x) => x[0] === d + 1 && x[2] === part && x[3] === k && x[4] === act);
          const before = replay({ ...inputOf(f), m15: full.map((l) => l.slice(0, -1)) }).state;
          const up = close > lv.avg50 && close >= lv.avg10;
          if (before.trend.qty[k] > 0) assert.equal(did('추세', '정리'), !up);
          else assert.equal(did('추세', '매수'), up && (!before.trend.lock[k] || close >= lv.high10));
          if (before.swing.qty[k] > 0) assert.equal(did('단타', '9시매도'), !(close > ex.holdLevel(before.swing.paid[k], t.open[k])));
          checked++;
        }
      }
    }
  }
  assert.ok(checked > 3000);
});
