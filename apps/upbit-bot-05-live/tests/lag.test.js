// 검증에서 나온 문제: 다른 몫의 돈, 전날 종가가 다른 날의 추세 매도, 체결보다 늦게 바뀌는 잔고, 깨진 서버 장부, 늦은 답
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { LiveBroker } from '../lib/brokers.js';
import { ALL, BTC, D0, DAY, ETH, MIN, P0, SEC, UP_STOP, UP_TARGET, both, inWorld, press, same, upDays, userSells } from './world.js';

const day9 = { clock: D0 + 5 * SEC, over: {} };
const asks = (w, id) => w.ex.posts.filter((p) => p.side === 'ask' && (!id || p.identifier.includes(`-${id}-`)));
const near = (a, b, d = 1) => assert.ok(Math.abs(a - b) <= d, `${a} ≈ ${b}`);
const said = (w, re) => w.logs.filter((l) => re.test(l.msg)).map((l) => l.msg);
const MISREAD = /출금|입금|직접 파셨|기록보다 적어요/;
/** 이 봇의 주문은 업비트가 답하지 않아 결과를 알 수 없다. 돌려준 함수를 부르면 답한다 */
function hideOrder(w, id) {
  const real = w.ex.handle;
  w.ex.fault = (b) => (b.identifier.includes(`-${id}-`) ? 'lost' : null);
  w.ex.handle = (m, u, b) => (u.pathname === '/v1/order' && (u.searchParams.get('identifier') || '').includes(`-${id}-`) ? { status: 503, body: { error: { name: 'x' } } } : real(m, u, b));
  return () => { w.ex.handle = real; w.ex.fault = null; };
}
/** 두 몫 가운데 한 몫의 두 종목에 자투리를 남긴다: 하루 몫의 합이 현금보다 커진다 */
async function dusty(w, ids) {
  w.ex.fault = () => 0.956;
  for (const id of ids) await press(w, id);
  w.ex.fault = null;
  for (const id of ids) assert.ok(w.st(id).dust && !w.st(id).position, id);
}

// ---------- 보통 1 ----------
test('보통 1: 추세 비트코인 매수의 결과를 모르는 채 추세 이더리움을 사도 단타의 돈은 줄지 않는다', both(async (w) => {
  await dusty(w, ['t1', 't2']);
  for (const id of ['t1', 't2']) w.st(id).trend.lock = false;
  const swing = w.cash('swing');
  await w.step({}, D0 + DAY - 10 * SEC - w.ex.clock);
  w.ex.lag = 10 * SEC; // 나간 돈이 잔고에 아직 보이지 않는다
  const show = hideOrder(w, 't1');
  await w.go(D0 + DAY + 25 * SEC, {}, 5 * SEC);
  assert.ok(w.st('t1').pendingOrder, '비트코인은 결과를 모른다');
  assert.ok(w.st('t2').position, '이더리움은 남은 돈으로 산다');
  show();
  await w.go(D0 + DAY + 3 * MIN, {}, 5 * SEC);
  assert.ok(w.st('t1').position);
  near(w.cash('swing'), swing);
  assert.deepEqual(said(w, /출금|더 썼어요/), []);
  await same(w);
}, { hold: { swing: [] } }));

test('보통 1: 단타 비트코인 매수의 결과를 모르는 채 [바로 매수]를 눌러도 추세의 돈은 줄지 않는다', both(async (w) => {
  await dusty(w, ['s1', 's2']);
  const trend = w.cash('trend');
  await w.go(D0 + DAY + 40 * SEC, {}, 10 * SEC);
  w.ex.lag = 10 * SEC;
  const show = hideOrder(w, 's1');
  await w.step({ [BTC]: UP_TARGET });
  assert.ok(w.st('s1').pendingOrder);
  const r = await w.call('POST', '/api/engine/buy', { id: 's2', mode: 'live', price: P0 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  show();
  await w.go(w.ex.clock + 2 * MIN, {}, 5 * SEC);
  assert.ok(w.st('s1').position && w.st('s2').position);
  near(w.cash('trend'), trend);
  assert.deepEqual(said(w, /출금|더 썼어요/), []);
  await same(w);
}));

test('보통 1: 몫의 현금보다 많이 쓰면 0으로 자르고 경고를 남긴다', inWorld(day9, async (w) => {
  await w.live(['s1']);
  w.m.addCash('trend', -200500, false);
  assert.equal(w.cash('trend'), 0);
  assert.match(said(w, /더 썼어요/)[0], /추세 몫의 현금보다 500원/);
}));

// ---------- 보통 2 ----------
/** 어제 15% 떨어졌고, 오늘 봉에 적힌 전날 종가는 0.06% 다르다. late(at, 목록)로 답을 더 바꾼다 */
const offDays = (at = () => null) => {
  const up = upDays({ [D0]: { o: P0, h: P0, l: P0 * 0.85, c: P0 * 0.85 } });
  return (market, clock) => {
    const list = up(market, clock);
    if (clock >= D0 + DAY) list.at(-1).prev = P0 * 0.85 * 1.0006;
    return at(clock, list) || list;
  };
};
const holding = (days, fn) => inWorld({ clock: D0 + 5 * SEC, days }, async (w) => {
  await w.live(['t1', 't2']);
  await w.go(w.ex.clock + 20 * SEC, {}, 5 * SEC);
  assert.ok(w.st('t1').position && w.st('t2').position);
  await w.step({ [BTC]: P0 * 0.85, [ETH]: P0 * 0.85 }, D0 + DAY - 10 * SEC - w.ex.clock);
  await fn(w);
});

test('보통 2: 전날 종가가 어제 봉과 끝까지 달라도, 9시 5분 뒤 1분 넘게 띄워 받은 어제 봉이 두 번 같으면 그 종가로 판다', holding(offDays(), async (w) => {
  await w.go(D0 + DAY + 5 * MIN + 55 * SEC, {}, 5 * SEC);
  assert.equal(asks(w).length, 0, '9시 5분 전과 첫 확인에서는 기다린다');
  await w.go(D0 + DAY + 8 * MIN, {}, 5 * SEC);
  assert.deepEqual([w.st('t1').position, w.st('t2').position, w.st('t1').last.kind], [null, null, 'trend']);
  assert.equal(w.st('t1').trend.close, P0 * 0.85);
  assert.equal(w.notices('bar-late').length, 2);
  await same(w);
}));

test('보통 2: 어제 봉이 바뀌는 동안과 날짜가 빠진 동안은 계속 기다린다', async () => {
  // 9시 20분까지 어제 종가가 받을 때마다 바뀐다
  let n = 0;
  await holding(offDays((at, list) => { if (at >= D0 + DAY && at < D0 + DAY + 20 * MIN) list.at(-2).c = P0 * 0.85 - (n += 1); }), async (w) => {
    await w.go(D0 + DAY + 20 * MIN, {}, 10 * SEC);
    assert.equal(asks(w).length, 0);
    await w.go(D0 + DAY + 24 * MIN, {}, 10 * SEC);
    assert.equal(asks(w).length, 2);
  })();
  await holding(offDays((at, list) => (at >= D0 + DAY && at < D0 + DAY + 20 * MIN ? list.filter((_, i) => i !== 40) : null)), async (w) => {
    await w.go(D0 + DAY + 20 * MIN, {}, 10 * SEC);
    assert.equal(asks(w).length, 0);
    await w.go(D0 + DAY + 24 * MIN, {}, 10 * SEC);
    assert.equal(asks(w).length, 2);
  })();
});

test('보통 2: 그렇게 판단해도 매수는 9시 30분까지만 한다', async () => {
  const up = upDays();
  // 오늘 봉이 wait까지 없다가, 전날 종가가 다른 채 나온다
  const days = (wait) => (market, at) => {
    const list = up(market, at);
    list.at(-1).prev = P0 * 1.0006;
    return at < D0 + wait ? list.slice(0, -1) : list;
  };
  for (const [wait, buys] of [[0, 2], [29 * MIN + 30 * SEC, 0]]) {
    await inWorld({ clock: D0 + 5 * SEC, days: days(wait) }, async (w) => {
      await w.live(['t1', 't2']);
      await w.go(D0 + 45 * MIN, {}, 10 * SEC);
      assert.equal(w.ex.count('bid'), buys, `${wait / MIN}분`);
      assert.ok(w.ex.orders.every((o) => o.at < D0 + 30 * MIN));
      if (!buys) assert.equal(w.st('t1').trend.why, 'late');
    })();
  }
});

// ---------- 보통 3 ----------
for (const lag of [2, 10]) {
  test(`보통 3: 산 직후 잔고가 ${lag}초 늦어도 [매도]가 기록을 지우지 않고, 보이면 팔 수 있다`, inWorld(day9, async (w) => {
    await w.live(['s1']);
    await w.go(w.ex.clock + 40 * SEC, {}, 10 * SEC);
    w.ex.lag = lag * SEC;
    await w.step({ [BTC]: UP_TARGET });
    const qty = w.qty('s1');
    const r = await press(w, 's1');
    assert.equal(r.status, 409);
    assert.match(r.body.message, /잔고가 아직 기록과 달라요/);
    assert.deepEqual([w.qty('s1'), Number((await w.ledger()).live.s1), w.e('s1').running], [qty, qty, true]);
    await w.go(w.ex.clock + (lag + 1) * SEC, {}, SEC);
    assert.equal((await press(w, 's1')).status, 200);
    assert.deepEqual([w.qty('s1'), w.ex.coins.BTC], [0, 0]);
    await w.go(w.ex.clock + MIN, {}, 5 * SEC);
    assert.deepEqual(said(w, MISREAD), []);
    await same(w);
  }));

  test(`보통 3: 산 직후 급락하면 잔고가 ${lag}초 늦어도 손절을 포기하지 않고 보이는 대로 판다. 실패 알림도 없다`, both(async (w) => {
    await w.go(w.ex.clock + 40 * SEC, {}, 10 * SEC);
    w.ex.lag = lag * SEC;
    await w.step({ [ETH]: UP_TARGET });
    const at = w.ex.clock;
    const t2 = w.qty('t2');
    await w.step({ [ETH]: UP_STOP });
    assert.ok(w.st('s2').position && w.e('s2').running);
    await w.step({ [ETH]: P0 }); // 되올라도 판다
    await w.go(at + (lag + 3) * SEC, {}, SEC);
    assert.deepEqual([w.st('s2').position, w.st('s2').last.kind, w.qty('t2')], [null, 'stop', t2]);
    await w.go(w.ex.clock + MIN, {}, 5 * SEC);
    assert.deepEqual([said(w, MISREAD), w.notices('sell-fail'), w.m.data.account.short], [[], [], {}]);
    await same(w);
  }, { hold: { swing: [BTC] } }));

  test(`보통 3: 9시에 단타를 판 돈이 ${lag}초 늦게 보여도 출금으로 읽지 않고, 추세는 자기 몫만큼 산다`, inWorld({ clock: D0 + 40 * MIN, over: {} }, async (w) => {
    await w.live();
    await w.step({ [BTC]: UP_TARGET });
    await w.step({ [ETH]: UP_TARGET });
    await w.go(D0 + DAY - 20 * SEC, { [BTC]: P0, [ETH]: P0 }, 80 * SEC);
    w.ex.lag = lag * SEC;
    await w.go(D0 + DAY + MIN, {}, SEC);
    assert.equal(asks(w).length, 2);
    for (const id of ['t1', 't2']) near(w.st(id).position.cost, 100000, 2);
    assert.deepEqual(said(w, MISREAD), []);
    await w.go(w.ex.clock + MIN, {}, 5 * SEC);
    assert.deepEqual(said(w, MISREAD), []);
    await same(w);
  }));
}

test('보통 3: 산 직후 꺼졌다 켜져도 늦은 잔고 때문에 멈추지 않고 파는 것을 이어 간다', both(async (w) => {
  w.ex.lag = 10 * SEC;
  await w.step({ [ETH]: UP_TARGET });
  await w.crash();
  await w.step();
  await w.step({}, 5 * SEC);
  assert.equal(w.st('s2').sellOnly, 'check');
  await w.checked();
  assert.deepEqual(ALL.map((id) => [w.e(id).running, w.st(id).sellOnly]), ALL.map(() => [true, 'on']));
  await same(w);
}, { hold: { swing: [BTC] } }));

test('보통 3: 정말로 직접 판 코인은 두 번 확인한 뒤 기록과 장부를 비우고 멈춘다', both(async (w) => {
  await w.go(w.ex.clock + 40 * SEC, {}, 10 * SEC);
  await press(w, 's1');
  userSells(w, 'BTC', w.qty('t1'));
  const qty = w.qty('t1');
  assert.equal((await press(w, 't1')).status, 409);
  assert.equal(w.qty('t1'), qty, '한 번 보고 지우지 않는다');
  await w.go(w.ex.clock + 16 * SEC, {}, 16 * SEC);
  assert.equal((await press(w, 't1')).status, 409);
  await w.step({}, 6 * SEC);
  await press(w, 't1');
  assert.deepEqual([w.qty('t1'), w.e('t1').running, Number((await w.ledger()).live.t1 || 0)], [0, false, 0]);
  assert.match(w.st('t1').error, /잔고가 봇 기록과 달라/);
}));

test('보통 3: 잔고가 늦는 사이 정말로 출금해도 두 번 확인한 뒤 그 금액만 뺀다', both(async (w) => {
  const sum = w.cash('swing') + w.cash('trend');
  w.ex.lag = 10 * SEC;
  await press(w, 's1');
  w.ex.krw -= 30000;
  await w.go(w.ex.clock + 90 * SEC, {}, 5 * SEC);
  assert.deepEqual(said(w, /출금/), ['출금 30,000원을 두 몫에서 반씩 뺐어요']);
  assert.ok(sum < w.cash('swing') + w.cash('trend'));
  await same(w);
}));

// ---------- 가벼움 ----------
test('가벼움 1: 결과를 모르는 단타 매수를 거부됐다고 적지 않는다', inWorld(day9, async (w) => {
  await w.live(['s1']);
  w.ex.fault = () => 'lost';
  await w.step({ [BTC]: UP_TARGET });
  w.ex.fault = null;
  assert.ok(w.st('s1').pendingOrder);
  assert.deepEqual(said(w, /거부/), []);
  assert.notEqual(w.st('s1').day.why, 'refused');
  await w.go(w.ex.clock + 40 * SEC, {}, 5 * SEC);
  assert.ok(w.st('s1').position);
  assert.equal(w.ex.count('bid'), 1);
}));

test('가벼움 2: 서버 장부가 깨지면 업비트 앱에서 직접 확인하고 팔라고 카드와 카톡에 적는다. 다시 시작해 손절이 막혀도 같다', both(async (w) => {
  w.close();
  fs.writeFileSync(path.join(w.dir, 'positions.json'), '{ 깨짐');
  await w.boot();
  await w.step();
  await w.checked();
  await w.step();
  for (const id of ALL) assert.match(w.st(id).error, /봇으로는 팔 수 없으니 업비트 앱에서 수량을 확인하고 직접 파세요/);
  assert.match(w.kakao.find((k) => /다시 켜졌어요/.test(k.text)).text, /업비트 앱에서 수량을 확인하고 직접 파세요/);
  const r = await press(w, 's1');
  assert.match(r.body.message, /업비트 앱에서/);
  await w.start(['s1']);
  await w.step({ [BTC]: UP_STOP }, 10 * SEC);
  assert.equal(asks(w).length, 0);
  assert.equal(w.kakao.filter((k) => /단타 비트코인/.test(k.text) && /서버 장부에 기록이 없어 팔지 못했어요 · 업비트 앱에서/.test(k.text)).length, 1);
}));

test('가벼움 5: 체결 확인이 늦으면 정한 시간에 줄을 놓고 주문 번호를 남긴다', async () => {
  let asked = 0;
  const fetchImpl = async (url, opt) => {
    if (opt.method === 'POST') return { ok: true, status: 200, json: async () => ({ ok: true, data: { uuid: 'u1' } }) };
    asked += 1;
    return new Promise(() => {}); // 업비트가 답하지 않는다
  };
  const b = new LiveBroker({ getToken: () => 't', fetchImpl, sleep: async () => {}, confirmMs: 30 });
  const t0 = Date.now();
  await assert.rejects(b.marketSell(BTC, 0.001, P0, { tag: 's1' }), (e) => e.code === 'unconfirmed' && e.uuid === 'u1');
  assert.ok(Date.now() - t0 < 2000);
  assert.deepEqual([asked, b.inFlight], [1, false]);
});
