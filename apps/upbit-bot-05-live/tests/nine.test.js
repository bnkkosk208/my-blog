// 오전 9시의 시각: 경계, 끝나지 않은 봉, 늦게 온 봉, 빠진 날, 직접 매도한 날, 새로 사기 끄기
import test from 'node:test';
import assert from 'node:assert/strict';
import { ALL, BTC, D0, DAY, ETH, MIN, P0, SEC, UP_TARGET, both, inWorld, press, same } from './world.js';

const trendBids = (w) => w.ex.orders.filter((o) => o.side === 'bid' && /-t\d-/.test(o.identifier));
const D1 = D0 + DAY;
/** 추세가 쉬는 채 켜 두고(9시 30분이 지나 시작) 다음 9시를 맞는다 */
const waiting = (fn, over = {}) => inWorld({ clock: D0 + 60 * MIN, over }, async (w) => {
  await w.live();
  await w.jump(D1 - 5 * SEC);
  await fn(w);
});
const DOWN = { o: P0, h: P0, l: P0 * 0.9, c: P0 * 0.95 };
/** 하루 봉 답을 고친다. fn(봉 목록(최신순), 종목)이 새 목록을 준다 */
function candles(w, fn) {
  const real = w.ex.handle;
  w.ex.handle = (m, u, b) => {
    const r = real(m, u, b);
    return u.pathname === '/v1/candles/days' ? { ...r, body: fn(r.body, u.searchParams.get('market')) } : r;
  };
  return () => { w.ex.handle = real; };
}

test('8:59:59에는 하지 않고 9:00:00이 지나 새로 받은 봉으로 판단해 비트코인, 이더리움 순으로 산다', waiting(async (w) => {
  await w.jump(D1 - SEC);
  assert.deepEqual([w.st('t1').trend.day, trendBids(w).length], [D0, 0]);
  await w.go(D1 + 15 * SEC, {}, SEC);
  assert.deepEqual(trendBids(w).map((o) => o.market), [BTC, ETH]);
  assert.ok(trendBids(w).every((o) => o.at >= D1 && o.at < D1 + 10 * SEC));
  await same(w);
}));

test('9시 30분: 1초 전까지는 사고, 9시 30분부터는 사지 않고 한 번 알린다', async () => {
  for (const [at, buys] of [[D1 + 30 * MIN - SEC, 2], [D1 + 30 * MIN, 0]]) {
    await waiting(async (w) => {
      w.ex.fault = (b) => (b.side === 'bid' && w.ex.clock < at ? { status: 429, name: 'too_many_requests' } : null);
      await w.go(D1 + 29 * MIN, {}, 30 * SEC);
      await w.go(at - SEC, {}, SEC);
      assert.equal(trendBids(w).length, 0);
      for (const id of ['t1', 't2']) w.e(id).buyPausedUntil = 0;
      await w.go(D1 + 31 * MIN, {}, SEC);
      assert.equal(trendBids(w).length, buys);
      assert.equal(w.notices('buy-missed').length, buys ? 0 : 2);
      if (!buys) {
        assert.deepEqual([w.st('t1').trend.act, w.st('t1').trend.why], ['rest', 'late']);
        await w.jump(D1 + DAY);
        await w.go(D1 + DAY + 15 * SEC, {}, SEC);
        assert.equal(trendBids(w).length, 2, '다음 9시에 처음부터 다시 본다');
      }
    })();
  }
});

test('끝나지 않은 봉: 오늘 봉이 없거나 전날 종가가 어제 봉과 다르면 정하지 않고 다시 받는다', async () => {
  for (const bad of [(list) => list.slice(1), (list) => list.map((c, i) => (i === 1 ? { ...c, trade_price: c.trade_price * 0.9 } : c)), (list) => list.map(({ prev_closing_price, ...c }) => c)]) {
    await waiting(async (w) => {
      const undo = candles(w, bad);
      await w.go(D1 + 40 * SEC, {}, 5 * SEC);
      assert.deepEqual([w.st('t1').trend.day, trendBids(w).length], [D0, 0]);
      undo();
      await w.go(D1 + 2 * MIN, {}, 5 * SEC);
      assert.equal(trendBids(w).length, 2);
      await same(w);
    })();
  }
});

test('봉이 4분 늦음: 알리지 않고 팔 것은 팔고 살 것은 산다', both(async (w) => {
  w.over[`${BTC}|${D0}`] = DOWN;
  await press(w, 't2');
  w.st('t2').trend.lock = false;
  w.st('t2').last.day = D0;
  await w.jump(D1 - 5 * SEC);
  const undo = candles(w, (list) => list.slice(1));
  await w.go(D1 + 4 * MIN, {}, 10 * SEC);
  assert.ok(w.st('t1').position, '사지도 팔지도 않는다');
  undo();
  await w.go(D1 + 4 * MIN + 59 * SEC, {}, 5 * SEC);
  await w.go(D1 + 6 * MIN, {}, 5 * SEC);
  assert.deepEqual([w.st('t1').position, w.st('t1').last.kind, !!w.st('t2').position], [null, 'trend', true]);
  assert.equal(w.notices('bar-late').length, 0);
  await same(w);
}, { hold: { swing: [] } }));

test('봉이 40분 늦음: 5분에 한 번 알리고, 받으면 팔기만 하고 사지 않는다. 단타는 5분 뒤 판다', both(async (w) => {
  w.over[`${BTC}|${D0}`] = DOWN;
  await press(w, 't2');
  w.st('t2').trend.lock = false;
  await w.jump(D1 - 5 * SEC);
  const undo = candles(w, (list) => list.slice(1));
  await w.go(D1 + 4 * MIN + 50 * SEC, {}, 10 * SEC);
  assert.equal(w.notices('bar-late').length, 0);
  await w.go(D1 + 6 * MIN, {}, 10 * SEC);
  assert.equal(w.notices('bar-late').length, 2);
  assert.deepEqual([w.st('s1').position, !!w.st('t1').position], [null, true], '단타만 04호처럼 5분 뒤 판다');
  await w.go(D1 + 40 * MIN, {}, 60 * SEC);
  undo();
  await w.go(D1 + 43 * MIN, {}, 10 * SEC);
  assert.deepEqual([w.st('t1').position, w.st('t2').position, w.st('t2').trend.why], [null, null, 'late']);
  assert.equal(w.notices('bar-late').length, 2, '하루 한 번');
  await same(w);
}, { hold: { swing: [BTC] } }));

test('50일 중 하루가 빠지면 추세는 사지도 팔지도 않고, 단타는 그대로 한다', both(async (w) => {
  w.over[D0] = DOWN;
  await w.jump(D1 - 5 * SEC);
  candles(w, (list) => list.filter((_, i) => i !== 40));
  await w.go(D1 + 2 * MIN, {}, 5 * SEC);
  assert.deepEqual([!!w.st('t1').position, !!w.st('t2').position, w.st('s1').position, w.st('s2').position], [true, true, null, null]);
  assert.notEqual(w.st('s1').day.status, 'checking', '단타는 오늘 할 일을 정했다');
  await same(w);
}));

test('추세 봉을 못 받는 동안에도 단타는 목표가에서 산다', waiting(async (w) => {
  candles(w, (list) => list.filter((_, i) => i !== 40));
  await w.go(D1 + 20 * SEC, {}, SEC);
  await w.step({ [BTC]: UP_TARGET });
  assert.ok(w.st('s1').position);
  assert.equal(trendBids(w).length, 0);
}));

test('직접 [매도]한 추세: 그날은 사지 않고, 다음 9시에도 최근 10일 최고 종가보다 낮으면 사지 않는다', both(async (w) => {
  await press(w, 't1');
  assert.deepEqual([w.st('t1').trend.act, w.st('t1').trend.why, w.st('t1').trend.lock], ['rest', 'manual', true]);
  await w.go(D0 + 5 * MIN, {}, 10 * SEC);
  w.over[`${BTC}|${D0}`] = { o: P0, h: P0 * 1.05, l: P0, c: P0 * 1.04 };
  w.over[`${BTC}|${D1}`] = { o: P0, h: P0 * 1.05, l: P0, c: P0 * 1.03 };
  w.st('t1').trend.lock = true;
  // 첫날 종가 1.04억은 최고 종가 이상이라 다음 9시에 산다 → 판 뒤 1.03억이면 사지 않는다
  await w.jump(D1);
  await w.go(D1 + 20 * SEC, {}, SEC);
  assert.ok(w.st('t1').position);
  assert.equal(w.st('t1').trend.lock, false, '산 것이 체결되면 조건을 푼다');
  await press(w, 't1');
  await w.jump(D1 + DAY);
  await w.go(D1 + DAY + 20 * SEC, {}, SEC);
  assert.deepEqual([w.st('t1').position, w.st('t1').trend.why, w.st('t1').trend.lock], [null, 'high10', true]);
  await same(w);
}, { hold: { swing: [] } }));

test('9시 전에 직접 팔고 9시를 맞으면 새 하루의 판단을 한다. 9시 직후 판단 전에 직접 팔면 그날은 사지 않는다', both(async (w) => {
  await w.jump(D1 - 5 * SEC);
  const undo = candles(w, (list) => list.slice(1));
  await w.go(D1 + 10 * SEC, {}, SEC);
  await press(w, 't1');
  undo();
  await w.go(D1 + 2 * MIN, {}, 5 * SEC);
  assert.deepEqual([w.st('t1').position, w.st('t1').trend.day, w.st('t1').trend.act], [null, D1, 'rest']);
  await same(w);
}, { hold: { swing: [] } }));

test('새로 사기 끄기: 사지 않고 9시 매도는 계속한다. 현금은 단타가 쓰지 않는다. 9시 30분 전에 켜면 산다', async () => {
  await waiting(async (w) => {
    assert.equal((await w.call('POST', '/api/engine/trend-buy', { on: false })).body.trendBuy, false);
    await w.go(D1 + 5 * MIN, {}, 10 * SEC);
    assert.equal(trendBids(w).length, 0);
    await w.step({ [BTC]: UP_TARGET });
    assert.ok(w.st('s1').position.cost <= 100000);
    assert.equal(w.cash('trend'), 200000);
    await w.call('POST', '/api/engine/trend-buy', { on: true });
    await w.go(D1 + 6 * MIN, {}, 5 * SEC);
    assert.equal(trendBids(w).length, 2);
    await same(w);
  })();
  await both(async (w) => {
    await w.call('POST', '/api/engine/trend-buy', { on: false });
    w.over[D0] = DOWN;
    await w.jump(D1);
    await w.go(D1 + 20 * SEC, {}, SEC);
    assert.deepEqual([w.st('t1').position, w.st('t2').position], [null, null]);
    await same(w);
  })();
  await inWorld({ clock: D0 + 5 * SEC, over: {} }, async (w) => {
    await w.live();
    for (const body of [{}, { on: 'x' }, { on: 1 }]) assert.equal((await w.call('POST', '/api/engine/trend-buy', body)).status, 400);
  })();
});

test('정지한 추세는 9시에도 팔지 않는다. 다시 [시작]하면 놓친 판단으로 판다. 추세에는 [바로 매수]가 없다', both(async (w) => {
  await w.call('POST', '/api/engine/stop', { ids: ['t1'] });
  w.over[D0] = DOWN;
  await w.jump(D1);
  await w.go(D1 + 60 * SEC, {}, 5 * SEC);
  assert.deepEqual([!!w.st('t1').position, w.st('t2').position], [true, null]);
  const r = await w.call('POST', '/api/engine/buy', { id: 't2', mode: 'live', price: P0 });
  assert.deepEqual([r.status, /바로 매수가 없어요/.test(r.body.message)], [409, true]);
  await w.start(['t1']);
  await w.go(w.ex.clock + 20 * SEC, {}, SEC);
  assert.deepEqual([w.st('t1').position, w.st('t1').last.kind], [null, 'trend']);
  assert.equal(ALL.length, 4);
  await same(w);
}, { hold: { swing: [] } }));
