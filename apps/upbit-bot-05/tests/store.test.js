import test from 'node:test';
import assert from 'node:assert/strict';
import { makeCheckpoint, replay } from '../lib/replay.js';
import * as store from '../lib/store.js';
import { fakeStorage, fixtures, flat, inputOf } from './helpers.js';

const P = store.PREFIX;
const meta = { rulesV: 1, startDay: 20000, startKrw: 200000 };
const chunk = (i, bars, prevClose = 1000) => ({ first: 20000 * 96 + i * 2880, prevClose, bars });

test('압축 왕복과 크기', () => {
  for (const f of fixtures) {
    for (const k of [0, 1]) {
      const c = { first: 5, prevClose: f.daily[k].at(-1)[3], bars: f.m15[k] };
      const text = store.encodeBars(c);
      assert.deepEqual(store.decodeBars(text), c);
      assert.ok(text.length / c.bars.length < 20);
    }
  }
  const odd = { first: 5, prevClose: 100, bars: [[100.5, 101, 100, 100.25]] };
  assert.deepEqual(store.decodeBars(store.encodeBars(odd)), odd);
});

test('저장하고 읽기, 묶음은 이어 붙이고 덜 찬 묶음에서 멈춘다', () => {
  const s = fakeStorage();
  store.saveMeta(s, meta);
  store.saveDaily(s, 0, flat(1000, 60));
  store.saveChunk(s, 0, 0, chunk(0, flat(1000, 2880)));
  store.saveChunk(s, 0, 1, chunk(1, flat(1000, 7)));
  const got = store.load(s);
  assert.deepEqual(got.meta, meta);
  assert.equal(got.daily[0].length, 60);
  assert.equal(got.daily[1], null);
  assert.equal(got.m15[0].length, 2887);
  assert.equal(got.m15[1].length, 0);
});

test('깨진 자료와 다른 규칙 버전은 meta만 남기고, 깨진 meta는 시작 화면으로', () => {
  const make = (extra) => {
    const s = fakeStorage();
    s.setItem('theme', 'dark');
    s.setItem('upbit-bot-04:v1:x', 'keep');
    store.saveMeta(s, meta);
    store.saveNet(s, 123);
    store.saveDaily(s, 0, flat(1000, 60));
    store.saveChunk(s, 0, 0, chunk(0, flat(1000, 5)));
    for (const [k, v] of Object.entries(extra)) s.setItem(P + k, v);
    return s;
  };
  const bad = [
    { 'm15:BTC:0': 'xx;1,2' }, { 'm15:BTC:0': '{' }, { 'm15:BTC:0': store.encodeBars(chunk(1, flat(1000, 5))) },
    { 'daily:BTC': '[[1,2,3,4]]' }, { ckpt: '{}' }, { meta: JSON.stringify({ ...meta, rulesV: 0 }) },
  ];
  for (const extra of bad) {
    const s = make(extra);
    const got = store.load(s);
    assert.deepEqual(got, { meta, daily: [null, null], m15: [[], []], ckpt: null }, JSON.stringify(extra).slice(0, 40));
    assert.deepEqual([...s.map.keys()].sort(), [`${P}meta`, `${P}net`, 'theme', 'upbit-bot-04:v1:x'].sort());
  }
  for (const m of ['', '{', 'null', JSON.stringify({ ...meta, startKrw: 1 }), JSON.stringify({ ...meta, startDay: 1.5 })]) {
    assert.equal(store.load(make({ meta: m })).meta, null);
  }
  const s = make({});
  store.clearAll(s);
  assert.deepEqual([...s.map.keys()].sort(), [`${P}net`, 'theme', 'upbit-bot-04:v1:x'].sort());
});

test('가득 참과 접근 막힘은 예외 없이 false', () => {
  assert.equal(store.saveDaily(fakeStorage(100), 0, flat(1000, 60)), false);
  const blocked = new Proxy({}, { get() { throw new Error('SecurityError'); } });
  assert.equal(store.saveMeta(blocked, meta), false);
  assert.equal(store.load(blocked).meta, null);
  assert.equal(store.usedChars(blocked), 0);
  store.clearAll(blocked);
});

test('체크포인트에서 이은 값 = 처음부터 계산한 값(30일 경계 앞뒤 포함)', () => {
  for (const f of fixtures) {
    const input = inputOf(f);
    for (const days of [1, 29, 30, 31, 39]) {
      const c = JSON.parse(JSON.stringify(makeCheckpoint(input, days)));
      const rest = f.m15.map((l) => l.slice(days * 96));
      for (const [name, withTrend] of [['half', true], ['only04', false]]) {
        const full = replay({ ...input, withTrend });
        const part = replay({ daily: c.daily, m15: rest, startKrw: f.startKrw, withTrend, from: c[name] });
        // JSON은 -0을 0으로 적으므로 글로 견준다
        assert.equal(JSON.stringify([part.equity, part.log, part.state]), JSON.stringify([full.equity, full.log, full.state]));
      }
      // 체크포인트에서 다시 체크포인트를 만들어도 같다
      if (days === 30) {
        const twice = makeCheckpoint({ daily: c.daily, m15: rest, startKrw: f.startKrw, from: c }, 9);
        assert.equal(JSON.stringify(twice), JSON.stringify(makeCheckpoint(input, 39)));
      }
    }
  }
});

test('버릴 날 수는 30일 묶음, 최근 90일은 남긴다', () => {
  assert.deepEqual([90, 119, 120, 149, 150, 480].map((d) => store.compactableDays(d)), [0, 0, 30, 30, 60, 390]);
  assert.equal(store.compactableDays(130, 30), 0);
});

test('compact: 체크포인트를 확인한 뒤에만 옛 묶음을 지운다', () => {
  const f = fixtures[4];
  const fill = (limit) => {
    const s = fakeStorage(limit);
    store.saveMeta(s, meta);
    for (const k of [0, 1]) {
      store.saveDaily(s, k, f.daily[k]);
      for (const i of [0, 1, 2]) store.saveChunk(s, k, i, chunk(i, f.m15[k].slice(i * 2880, (i + 1) * 2880)));
    }
    return s;
  };
  const result = makeCheckpoint(inputOf(f), 30);
  const s = fill(Infinity);
  assert.ok(store.compact(s, meta, 20030, result));
  assert.equal(s.getItem(`${P}m15:BTC:0`), null);
  assert.ok(s.getItem(`${P}m15:BTC:1`));
  const got = store.load(s);
  assert.equal(got.ckpt.day, 20030);
  assert.deepEqual(got.m15[0], f.m15[0].slice(2880));

  const full = fill(Infinity);
  full.limit = store.usedChars(full) + 10; // 체크포인트를 쓸 자리가 없다
  const before = [...full.map];
  assert.equal(store.compact(full, meta, 20030, result), null);
  assert.deepEqual([...full.map], before);
});
