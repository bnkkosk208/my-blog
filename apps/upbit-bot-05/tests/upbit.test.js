import test from 'node:test';
import assert from 'node:assert/strict';
import { DAY_MS, SLOTS, SLOT_MS } from '../lib/candles.js';
import { createFeed } from '../lib/feed.js';
import { replay } from '../lib/replay.js';
import { PREFIX, usedChars } from '../lib/store.js';
import { UpbitError, connectTicker, createQueue, estimateSeconds, fetchDaily, fetchM15, planRequests } from '../lib/upbit.js';
import { START_DAY, fakeUpbit } from './fake-upbit.js';
import { fakeClock, fakeStorage, fixtures, flat } from './helpers.js';

const gaps = (times) => times.slice(1).map((t, i) => t - times[i]);

test('대기열: 10.5초 간격, 새로 고침 뒤에도 지킨다', async () => {
  const clock = fakeClock(1e12);
  let saved = 0;
  const make = () => createQueue({ ...clock, now: clock.now, readNext: () => saved, writeNext: (v) => { saved = v; } });
  const sent = [];
  const q = make();
  await Promise.all([1, 2, 3].map(() => q.run(async () => { sent.push(clock.t); })));
  clock.t += 3000;
  await make().run(async () => { sent.push(clock.t); }); // 새로 고침
  assert.deepEqual(gaps(sent), [10500, 10500, 10500]);
});

test('대기열: 429·끊김·5xx는 21→42→60초, 418은 5분, 성공하면 10.5초로', async () => {
  const clock = fakeClock(1e12);
  const states = [];
  const q = createQueue({ now: clock.now, sleep: clock.sleep, onState: (s) => states.push(s.kind) });
  const sent = [];
  const answers = [429, 0, 503, 500, 418, null, null];
  const task = async () => {
    sent.push(clock.t);
    const status = answers.shift();
    if (status !== null) throw new UpbitError('x', status);
  };
  await q.run(task);
  await q.run(task);
  assert.deepEqual(gaps(sent), [21000, 42000, 60000, 60000, 300000, 10500]);
  assert.deepEqual(states, ['limit', 'offline', 'offline', 'offline', 'limit', 'ok', 'ok']);
});

test('대기열: 그 밖의 4xx는 세 번이면 멈추고, 다음 요청은 이어진다', async () => {
  const clock = fakeClock(1e12);
  const q = createQueue({ now: clock.now, sleep: clock.sleep });
  let n = 0;
  await assert.rejects(q.run(async () => { n++; throw new UpbitError('x', 400); }));
  assert.equal(n, 3);
  assert.equal(await q.run(async () => 7), 7);
});

test('대기열: 기기 시계가 크게 뒤로 가도 5분 넘게 기다리지 않는다', async () => {
  const clock = fakeClock(1000);
  const q = createQueue({ now: clock.now, sleep: clock.sleep, readNext: () => 1e12, writeNext: () => {} });
  const done = q.run(async () => clock.t);
  clock.sleep = async (ms) => { clock.t += ms; };
  assert.ok(await Promise.race([done, new Promise((r) => { setTimeout(() => r('late'), 50); })]) !== undefined);
});

test('요청 수 어림: 처음 4건, 30일 30건, 1년 352건', () => {
  const now = START_DAY * DAY_MS + 5 * 3600000;
  const at = (days) => [0, 1].map(() => (START_DAY - days) * SLOTS);
  const first = planRequests({ startDay: START_DAY, daily: [false, false], next: at(0) }, now);
  assert.deepEqual(first.map((r) => `${r.kind}${r.k}`), ['daily0', 'daily1', 'm150', 'm151']);
  assert.equal(estimateSeconds(first), 31.5);
  assert.equal(planRequests({ startDay: START_DAY, next: at(30) }, now).length, 30);
  assert.equal(planRequests({ startDay: START_DAY, next: at(365) }, now).length, 352);
  const order = planRequests({ startDay: START_DAY, next: at(5) }, now);
  assert.deepEqual(order.map((r) => r.k), [0, 1, 0, 1, 0, 1]);
  assert.deepEqual(order.map((r) => r.to === null), [false, false, false, false, true, true]);
  assert.deepEqual(planRequests({ startDay: START_DAY, next: at(0), fresh: [true, true] }, now), []);
});

test('받은 값 검사: 하루 봉 부족, 이상한 값, 시작일 봉 없음', async () => {
  const [f] = fixtures;
  const now = () => START_DAY * DAY_MS + 60000;
  const good = fakeUpbit({ ...f, now });
  assert.deepEqual(await fetchDaily(good.fetchFn, 0, START_DAY, now()), f.daily[0]);
  assert.equal(good.calls[0].to, null);
  assert.equal(good.calls[0].origin, 'https://api.upbit.com');
  assert.equal(await fetchDaily(good.fetchFn, 0, START_DAY + 1, now()), null);
  const few = fakeUpbit({ ...f, daily: f.daily.map((l) => l.slice(-49)), now });
  await assert.rejects(fetchDaily(few.fetchFn, 0, START_DAY, now()), UpbitError);
  const zero = fakeUpbit({ ...f, m15: [[[0, 0, 0, 0]], flat(1, 1)], now });
  await assert.rejects(fetchM15(zero.fetchFn, 0, START_DAY * SLOTS, null), UpbitError);
});

class FakeSocket {
  static all = [];
  static fail = false;
  constructor(url) {
    this.url = url;
    FakeSocket.all.push(this);
    queueMicrotask(() => (FakeSocket.fail ? this.onerror() : this.onopen()));
  }
  send(text) { this.sent = JSON.parse(text); }
  close() { this.closed = true; }
}

test('실시간: 두 종목을 연결 하나로, 모르는 글은 버린다', async () => {
  FakeSocket.fail = false;
  const got = [];
  let closed = 0;
  const link = await connectTicker({ Socket: FakeSocket, onPrice: (...a) => got.push(a), onClose: () => closed++ });
  const ws = FakeSocket.all.at(-1);
  assert.deepEqual(ws.sent[1], { type: 'ticker', codes: ['KRW-BTC', 'KRW-ETH'] });
  ws.onmessage({ data: new TextEncoder().encode(JSON.stringify({ code: 'KRW-ETH', trade_price: 5, trade_timestamp: 9 })) });
  ws.onmessage({ data: 'nope' });
  assert.deepEqual(got, [[1, 5, 9]]);
  link.close();
  assert.equal(closed, 0, '스스로 닫은 것은 끊김이 아니다');
  FakeSocket.fail = true;
  await assert.rejects(connectTicker({ Socket: FakeSocket, onPrice() {}, onClose() {} }));
  FakeSocket.fail = false;
});

/** 받을 것을 다 받으면 멈추도록 화면이 가려진 것으로 둔다 */
function setup({ fixture = fixtures[0], days, slots = 10, storage = fakeStorage(), ...rest }) {
  const clock = fakeClock((START_DAY + days) * DAY_MS + slots * SLOT_MS - 10 * 60000);
  const server = fakeUpbit({ ...fixture, now: clock.now, ...rest });
  const make = (over = {}) => createFeed({
    storage, now: clock.now, sleep: clock.sleep, fetchFn: server.fetchFn, Socket: FakeSocket, isHidden: () => true, ...over,
  });
  return { clock, server, storage, make };
}
const expected = (f, n, name = 'half') => replay({ ...f, m15: f.m15.map((l) => l.slice(0, n)), withTrend: name === 'half' });

test('이어 받기: 중간에 멈췄다 열어도 결과가 같고, 끝나지 않은 봉은 저장하지 않는다', async () => {
  const [f] = fixtures;
  const { clock, server, storage, make } = setup({ days: 20 });
  // 여덟 번째 요청에서 탭이 닫힌 것처럼 답을 주지 않는다
  const real = server.fetchFn;
  const cutFeed = make({ fetchFn: (...a) => (server.calls.length >= 8 ? new Promise(() => {}) : real(...a)) });
  cutFeed.start(START_DAY, 200000);
  cutFeed.run();
  while (server.calls.length < 8) await new Promise((r) => { setImmediate(r); });
  for (let i = 0; i < 20; i++) await new Promise((r) => { setImmediate(r); });

  const two = make();
  assert.ok(two.reload());
  const part = two.compute();
  assert.ok(part.slots > 300 && part.slots < 700, String(part.slots));
  await two.run();
  const got = two.compute();
  const last = Math.floor((clock.t - START_DAY * DAY_MS) / SLOT_MS); // 진행 중인 칸
  assert.equal(got.slots, last + 1);
  assert.equal(got.provisional, true);
  assert.deepEqual(got.half.equity.slice(0, 20), expected(f, 20 * SLOTS).equity);
  assert.ok(gaps(server.calls.map((c) => c.at)).every((ms) => ms >= 10500));

  const three = make();
  three.reload();
  assert.equal(three.compute().slots, last, '진행 중인 봉은 저장되지 않았다');
  assert.equal(three.compute().provisional, false);
});

test('빠진 봉과 200칸 통째 빈 곳을 지나 이어 받는다', async () => {
  const hole = (i) => i === 0 || i === 199 || i === 200 || (i >= 500 && i < 950);
  const { server, make } = setup({ days: 15, skip: (k, i) => k === 0 && hole(i) });
  // 시작일 하루 봉은 있어야 하므로 하루 봉 답에만 첫 봉을 채운다
  const daily = fakeUpbit({ ...fixtures[0], now: () => server.calls.at(-1).at });
  const mixed = make({ fetchFn: async (url) => { const r = await server.fetchFn(url); return url.includes('/days') ? daily.fetchFn(url) : r; } });
  mixed.start(START_DAY, 200000);
  await mixed.run();
  const [f] = fixtures;
  let last = f.daily[0].at(-1)[3];
  const btc = f.m15[0].map((b, i) => { const x = hole(i) ? [last, last, last, last] : b; last = x[3]; return x; });
  const want = replay({ ...f, m15: [btc.slice(0, 15 * SLOTS), f.m15[1].slice(0, 15 * SLOTS)], withTrend: true });
  assert.deepEqual(mixed.compute().half.equity.slice(0, 15), want.equity);
});

test('기기 시계가 늦어도 앞쪽을 건너뛰지 않고, 시계 안내를 켠다', async () => {
  const [f] = fixtures;
  const { clock, make } = setup({ days: 6 });
  const lag = 5 * DAY_MS;
  const feed = make({ now: () => clock.t - lag });
  feed.start(START_DAY, 200000);
  await feed.run();
  assert.deepEqual(feed.compute().half.equity.slice(0, 6), expected(f, 6 * SLOTS).equity);
  assert.equal(feed.status.clock, true);
});

test('빠르던 기기 시계를 바로잡으면 기다리지 않고 다시 받는다', async () => {
  const { clock, make } = setup({ days: 6 });
  let fast = 3 * 60 * 60000;
  const feed = make({ now: () => clock.t + fast });
  feed.start(START_DAY, 200000);
  await feed.run();
  fast = 0;
  assert.equal(feed.status.clock, true);
  await feed.run();
  assert.equal(feed.status.clock, false);
});

test('기기 시계가 빨라 시작일이 앞날이면 계산하지 않는다', async () => {
  const { clock, make } = setup({ days: 1 });
  let n = 0;
  const feed = make({ now: () => clock.t + 2 * DAY_MS, isHidden: () => ++n > 2 });
  feed.start(START_DAY + 3, 200000);
  await feed.run();
  assert.equal(feed.compute(), null);
  assert.equal(feed.status.clock, true);
});

test('실시간: 연결도 간격을 지키고, 현재가는 진행 중인 봉에만 들어간다', async () => {
  FakeSocket.all = [];
  let hidden = false;
  const { clock, server, make } = setup({ days: 2 });
  let opened = 0;
  class Socket extends FakeSocket { constructor(u) { super(u); opened = clock.t; } }
  // 연결된 뒤의 잠은 시험이 깨울 때까지 이어진다
  const feed = make({ Socket, isHidden: () => hidden, sleep: (ms) => (opened ? new Promise(() => {}) : clock.sleep(ms)) });
  feed.start(START_DAY, 200000);
  const running = feed.run();
  while (!feed.status.live) await new Promise((r) => { setImmediate(r); });
  assert.ok(opened - server.calls.at(-1).at >= 10500);
  const ws = FakeSocket.all.at(-1);
  const before = feed.compute();
  const send = (price, ms) => ws.onmessage({ data: JSON.stringify({ code: 'KRW-BTC', trade_price: price, trade_timestamp: ms }) });
  const price = before.half.today.price[0] * 1.01;
  send(price, clock.t + 60 * 60000); // 다른 칸
  assert.deepEqual(feed.compute().half.today.price, before.half.today.price);
  send(price, clock.t);
  assert.equal(feed.compute().half.today.price[0], price);
  hidden = true;
  feed.wake();
  await running;
  assert.equal(ws.closed, true);
});

test('저장 한도: 1년 반이면 옛 봉을 버리고도 결과가 같다. 자리가 없으면 메모리로 이어 간다', async () => {
  const long = fixtures[4];
  const times = 8; // 70일 × 8 = 560일
  const f = { daily: long.daily, m15: long.m15.map((l) => Array(times).fill(l).flat()), startKrw: 200000 };
  const n = 560 * SLOTS;
  const want = JSON.stringify(replay({ ...f, withTrend: true }).equity.slice(0, 559));
  const { storage, make } = setup({ fixture: f, days: 559, slots: 96 });
  const feed = make();
  feed.start(START_DAY, 200000);
  await feed.run();
  assert.equal(JSON.stringify(feed.compute().half.equity.slice(0, 559)), want);
  assert.ok(storage.getItem(`${PREFIX}ckpt`));
  assert.ok(usedChars(storage) < 1500000);
  const again = make();
  again.reload();
  assert.equal(JSON.stringify(again.compute().half.equity.slice(0, 559)), want);
  assert.ok(again.compute().slots >= n - 1);

  // 봉을 쓰다 가득 찼지만 체크포인트 자리는 있을 때: 줄여서 저장한다
  const roomy = fakeStorage();
  const write = roomy.setItem;
  roomy.setItem = function setItem(k, v) {
    if (k.endsWith('m15:ETH:6') && !this.getItem(`${PREFIX}ckpt`)) throw new Error('full');
    write.call(this, k, v);
  };
  const small = setup({ fixture: f, days: 200, storage: roomy });
  const tight = small.make();
  tight.start(START_DAY, 200000);
  await tight.run();
  assert.equal(tight.status.saved, true);
  assert.equal(roomy.getItem(`${PREFIX}m15:BTC:0`), null);
  const reopened = small.make();
  reopened.reload();
  assert.equal(JSON.stringify(reopened.compute().half.equity.slice(0, 200)), JSON.stringify(expected(f, 200 * SLOTS).equity));

  // 체크포인트를 쓸 자리도 없을 때: 옛 봉을 지우지 않고 메모리로만
  const full = setup({ fixture: f, days: 200, storage: fakeStorage(400000) });
  const stuck = full.make();
  stuck.start(START_DAY, 200000);
  await stuck.run();
  assert.equal(stuck.status.saved, false);
  assert.ok(full.storage.getItem(`${PREFIX}m15:BTC:0`));
  assert.deepEqual(stuck.compute().half.equity.slice(0, 200), expected(f, 200 * SLOTS).equity);

  const tiny = setup({ days: 20, storage: fakeStorage(9000) });
  const memory = tiny.make();
  memory.start(START_DAY, 200000);
  await memory.run();
  assert.equal(memory.status.saved, false);
  assert.deepEqual(memory.compute().half.equity.slice(0, 20), expected(fixtures[0], 20 * SLOTS).equity);
});

test('지운 뒤에 온 답은 저장하지 않는다', async () => {
  const { storage, make, server } = setup({ days: 3 });
  let release;
  const feed = make({ fetchFn: async (url) => { await new Promise((r) => { release = r; }); return server.fetchFn(url); } });
  feed.start(START_DAY, 200000);
  const running = feed.run();
  while (!release) await new Promise((r) => { setImmediate(r); });
  feed.destroy();
  release();
  await running;
  assert.deepEqual([...storage.map.keys()], [`${PREFIX}net`]);
});

test('다른 탭이 지웠으면 저장해 되살리지 않고 알린다', async () => {
  const { storage, make } = setup({ days: 3 });
  let replaced = 0;
  const feed = make({ onReplaced: () => { replaced++; } });
  feed.start(START_DAY, 200000);
  make().destroy();
  await feed.run();
  assert.equal(replaced, 1);
  assert.deepEqual([...storage.map.keys()], [`${PREFIX}net`]);
});
