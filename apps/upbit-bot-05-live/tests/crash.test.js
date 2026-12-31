// 갑자기 꺼졌다 켜짐: 주문을 보내기 전·후, 체결 저장 전·후, 추세 판단 저장 뒤, 반반 옮기기 전·후. 두 번 사거나 두 번 옮기지 않는다
import test from 'node:test';
import assert from 'node:assert/strict';
import { ALL, BTC, D0, DAY, day30, ETH, HOUR, MIN, P0, SEC, UP_STOP, UP_TARGET, both, inWorld, press, same } from './world.js';

const day9 = { clock: D0 + 5 * SEC, over: {} };
const bids = (w, id) => w.ex.orders.filter((o) => o.side === 'bid' && o.identifier.split('-')[1] === id).length;
/** 업비트에 cond에 맞는 요청이 온 순간 꺼진다. after면 업비트가 처리한 뒤다 */
function dieAt(w, cond, { after = false } = {}) {
  const real = w.ex.handle;
  w.ex.handle = (m, u, b) => {
    if (!cond(m, u, b)) return real(m, u, b);
    w.ex.handle = real;
    if (after) real(m, u, b);
    w.die();
    throw new Error('꺼짐');
  };
}
const isBid = (m, u, b) => m === 'POST' && b?.side === 'bid';
const isAsk = (m, u, b) => m === 'POST' && b?.side === 'ask';
const isLook = (m, u) => u.pathname === '/v1/order';

const POINTS = [
  ['주문을 보내기 전(기록만 남음)', (w, side) => dieAt(w, side === 'buy' ? isBid : isAsk), false],
  ['업비트가 받은 뒤 답을 받기 전', (w, side) => dieAt(w, side === 'buy' ? isBid : isAsk, { after: true }), true],
  ['체결 뒤 저장하기 전', (w) => dieAt(w, isLook), true]
];

for (const [name, arm, filled] of POINTS) {
  test(`추세 매수 · ${name}: 두 번 사지 않고 다른 몫의 돈도 그대로다`, inWorld(day9, async (w) => {
    await w.boot();
    const { defaultSettings2 } = await import('../lib/slots.js');
    await w.call('POST', '/api/engine/import', { mode: 'live', settings2: defaultSettings2(), confirmPhrase: '실거래 시작' });
    await w.step();
    await w.start();
    arm(w, 'buy');
    for (let i = 0; i < 20 && w.m; i++) await w.step();
    assert.equal(w.m, undefined, '그 순간 꺼졌다');
    await w.crash();
    await w.go(w.ex.clock + 3 * MIN, {}, 10 * SEC);
    assert.deepEqual(ALL.map((id) => w.st(id).sellOnly), ['on', 'on', 'on', 'on']);
    assert.equal(!!w.st('t1').position, filled);
    assert.equal(w.ex.count('bid') <= 1, true, '파는 것만 하는 동안 사지 않는다');
    await same(w);
    // [시작]을 눌러도 이미 산(보낸) 날이다
    await w.start();
    await w.go(w.ex.clock + 3 * MIN, {}, 10 * SEC);
    assert.equal(bids(w, 't1'), filled ? 1 : 0);
    assert.equal(bids(w, 't2'), 1, '이더리움은 9시 30분 전이라 산다');
    assert.equal(w.cash('swing'), 200000);
    await same(w);
  }));

  test(`단타 매수 · ${name}`, inWorld(day9, async (w) => {
    await w.live(['s1', 's2']);
    arm(w, 'buy');
    await w.step({ [BTC]: UP_TARGET });
    assert.equal(w.m, undefined);
    await w.crash();
    await w.go(w.ex.clock + 3 * MIN, {}, 10 * SEC);
    assert.equal(!!w.st('s1').position, filled);
    await same(w);
    await w.start(['s1', 's2']);
    await w.go(w.ex.clock + 2 * MIN, {}, 10 * SEC);
    assert.equal(bids(w, 's1'), filled ? 1 : 0);
    if (filled) await w.step({ [BTC]: UP_STOP });
    assert.equal(w.st('s1').position, null);
    await same(w);
  }));

  for (const id of ['s1', 't1']) {
    test(`${id} 매도 · ${name}: 두 번 팔지 않고, 나가지 않았으면 다시 판다`, both(async (w) => {
      const keep = id === 's1' ? 't1' : 's1';
      const qty = w.qty(keep);
      arm(w, 'sell');
      press(w, id).catch(() => {});
      for (let i = 0; i < 200 && w.m; i++) await new Promise((r) => setImmediate(r));
      assert.equal(w.m, undefined);
      await w.crash();
      await w.go(w.ex.clock + 3 * MIN, {}, 10 * SEC);
      assert.equal(w.st(id).position, null);
      assert.equal(w.ex.orders.filter((o) => o.side === 'ask').length, 1);
      assert.equal(w.qty(keep), qty);
      await same(w);
    }));
  }
}

test('체결을 저장한 직후 꺼짐: 수량과 현금이 함께 남아 있다', both(async (w) => {
  const [qty, swing, trend] = [w.qty('s1'), w.cash('swing'), w.cash('trend')];
  await w.crash();
  assert.deepEqual([w.qty('s1'), w.cash('swing'), w.cash('trend')], [qty, swing, trend]);
  await w.checked();
  await press(w, 's1');
  const cash = w.cash('swing');
  await w.crash();
  assert.deepEqual([w.qty('s1'), w.cash('swing'), w.cash('trend')], [0, cash, trend]);
  await w.checked();
  await same(w);
}));

test('추세 판단을 저장한 뒤 사기 전에 꺼짐: 같은 날을 다시 정하지 않고, 9시 30분 전에 [시작]하면 한 번만 산다', inWorld(day9, async (w) => {
  await w.live(['t1']);
  for (let i = 0; i < 20 && w.st('t1').trend.day !== D0; i++) {
    w.ex.fault = () => ({ status: 429, name: 'too_many_requests' });
    await w.step();
  }
  w.ex.fault = null;
  await w.crash();
  await w.checked();
  assert.deepEqual([w.st('t1').trend.day, w.st('t1').trend.act, w.st('t1').position], [D0, 'buy', null]);
  await w.go(w.ex.clock + 2 * MIN, {}, 10 * SEC);
  assert.equal(w.ex.orders.length, 0, '파는 것만 하는 동안 사지 않는다');
  await w.start(['t1']);
  await w.go(w.ex.clock + 2 * MIN, {}, 10 * SEC);
  assert.equal(bids(w, 't1'), 1);
  await w.crash();
  await w.checked();
  await w.start(['t1']);
  await w.go(D0 + 40 * MIN, {}, 60 * SEC);
  assert.equal(bids(w, 't1'), 1);
}));

test('다시 켜진 뒤 파는 것만: 추세도 9시에 판단하고 팔지만 사지 않는다. 하루·사흘 꺼짐', async () => {
  for (const days of [1, 3]) {
    await both(async (w) => {
      w.over[D0] = { o: P0, h: P0, l: P0 * 0.9, c: P0 * 0.95 }; // 첫 9시에 팔기
      for (let d = 1; d < days; d++) w.over[D0 + d * DAY] = { o: P0, h: P0 * 1.1, l: P0, c: P0 * 1.08 }; // 그 뒤 되올랐다
      await w.crash({ later: D0 + days * DAY + 2 * HOUR - w.ex.clock });
      await w.checked();
      await w.go(w.ex.clock + 3 * MIN, {}, 10 * SEC);
      assert.deepEqual(ALL.map((id) => w.st(id).position), [null, null, null, null], `${days}일`);
      assert.deepEqual([w.st('t1').trend.why, w.st('t1').trend.lock], ['ma10', true], '놓친 9시의 팔기');
      assert.equal(w.ex.count('bid'), 4);
      await w.jump(D0 + (days + 1) * DAY + 20 * SEC, {});
      await w.go(w.ex.clock + 2 * MIN, {}, 10 * SEC);
      assert.equal(w.ex.count('bid'), 4, '[시작]할 때까지 사지 않는다');
      await same(w);
    })();
  }
});

for (const [name, arm] of [
  ['옮기기 전', (w) => dieAt(w, (m, u) => u.pathname === '/v1/accounts' && w.m?.splitWaiting)],
  ['옮긴 직후', (w) => w.m.addEventListener('log', (e) => { if (e.detail.notice === 'split' && w.m) w.die(); })]
]) {
  test(`반반 · ${name} 꺼짐: 두 번 옮기지 않는다`, inWorld({ ...day9, over: {} }, async (w) => {
    await w.live();
    await w.go(w.ex.clock + 20 * SEC, {}, 5 * SEC);
    day30(w, D0 + DAY);
    await w.step({}, D0 + DAY - 10 * SEC - w.ex.clock);
    for (const id of ALL) if (w.st(id).position) await press(w, id);
    const { parts } = w.m.data.account;
    parts.live.swing.cash += 40000;
    parts.live.trend.cash -= 40000;
    const total = w.cash('swing') + w.cash('trend');
    arm(w);
    await w.step({}, D0 + DAY - w.ex.clock);
    for (let i = 0; i < 30 && w.m; i++) await w.step();
    assert.equal(w.m, undefined, '그 순간 꺼졌다');
    await w.crash();
    await w.checked();
    await w.start();
    await w.go(D0 + DAY + 10 * MIN, {}, 10 * SEC);
    const [a, b] = ['swing', 'trend'].map((p) => w.m.partView(p).value);
    assert.ok(Math.abs(w.cash('swing') + w.cash('trend') + ALL.reduce((x, id) => x + (w.st(id).position?.cost || 0), 0) - total) < 1);
    if (name === '옮긴 직후') assert.ok(Math.abs(a - b) < 300, `${a} ${b}`);
    else assert.ok(Math.abs(a - b) < 300 || w.m.data.account.split.due, '맞췄거나 다음 9시로 미뤘다');
    assert.ok(w.logs.filter((l) => l.notice === 'split').length <= 1);
    await same(w);
  }));
}
