// 두 몫이 같은 코인을 들었을 때: 수량과 돈이 섞이지 않고, 결과를 모르는 주문과 모자란 코인을 바르게 다룬다
// 진짜 서버 엔진·주문 API·서버 장부를 가짜 업비트에 붙여 돌린다
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ALL, BTC, D0, DAY, ETH, MIN, P0, SEC, UP_STOP, UP_TARGET, both, inWorld, press, same, userSells } from './world.js';

const other = { s1: 't1', t1: 's1', s2: 't2', t2: 's2' };
const partOf = (id) => (id[0] === 's' ? 'swing' : 'trend');
const snap = (w, id) => ({ qty: w.qty(id), pos: structuredClone(w.st(id).position), cash: w.cash(partOf(id)), pnl: w.st(id).realizedPnl });
const asks = (w) => w.ex.posts.filter((p) => p.side === 'ask');

// ---------- 2. 수량 섞임 ----------
test('두 몫이 같은 코인을 저마다 자기 돈으로 산다', both(async (w) => {
  for (const id of ALL) assert.ok(w.st(id).position, id);
  await same(w);
  assert.equal(w.ex.count('bid'), 4);
}));

for (const id of ['s1', 't1']) {
  test(`[매도] ${id}: 다른 몫의 수량과 현금은 그대로다`, both(async (w) => {
    const before = snap(w, other[id]);
    const qty = w.qty(id);
    assert.equal((await press(w, id)).status, 200);
    assert.equal(w.qty(id), 0);
    assert.deepEqual(asks(w).map((p) => Number(p.volume)), [qty]);
    assert.deepEqual(snap(w, other[id]), before);
    await same(w);
  }));
}

test('손절: 단타만 팔고 추세는 낮에 급락해도 그대로다', both(async (w) => {
  const before = snap(w, 't1');
  await w.step({ [BTC]: UP_STOP });
  assert.deepEqual([w.st('s1').position, w.st('s1').last.kind], [null, 'stop']);
  await w.step({ [BTC]: P0 * 0.7 });
  await w.go(w.ex.clock + 10 * MIN);
  assert.deepEqual(snap(w, 't1'), before);
  assert.equal(asks(w).length, 1);
  await same(w);
}));

test('9시: 단타는 단타 규칙으로, 추세는 추세 규칙으로 저마다 판다', both(async (w) => {
  // 어제 오르지 않았지만 10일 평균 이상: 단타만 판다
  const [t1, t2] = [snap(w, 't1'), snap(w, 't2')];
  await w.go(D0 + DAY + 20 * SEC, {}, 60 * SEC);
  assert.deepEqual([w.st('s1').position, w.st('s2').position], [null, null]);
  assert.deepEqual([snap(w, 't1').pos, snap(w, 't2').pos], [t1.pos, t2.pos]);
  await same(w);
}));

test('9시: 어제 종가가 10일 평균 아래면 추세도 팔고 다시 사기 조건을 건다. 두 매도는 합치지 않고 차례로 나간다', both(async (w) => {
  const want = ['s1', 's2', 't1', 't2'].map((id) => w.qty(id)).sort();
  w.over[D0] = { o: P0, h: P0, l: P0 * 0.95, c: P0 * 0.98 };
  await w.go(D0 + DAY + 30 * SEC, { [BTC]: P0 * 0.98, [ETH]: P0 * 0.98 }, 60 * SEC);
  assert.deepEqual(ALL.map((id) => w.st(id).position), [null, null, null, null]);
  assert.deepEqual(asks(w).map((p) => Number(p.volume)).sort(), want);
  assert.deepEqual([w.st('t1').trend.lock, w.st('t1').trend.act, w.st('t1').last.kind], [true, 'sell', 'trend']);
  assert.match(w.kakao.find((k) => /추세 정리/.test(k.text))?.text || '', /10일 평균 아래/);
  await same(w);
}, { hold: {} }));

test('순서를 바꿔 함께: 동시에 눌러도, 손절과 겹쳐도 저마다의 수량만 판다', async () => {
  for (const order of [['s1', 't1'], ['t1', 's1'], ['t1', 's1', 't2', 's2'], ['s2', 't2', 's1', 't1']]) {
    await both(async (w) => {
      const qty = Object.fromEntries(order.map((id) => [id, w.qty(id)]));
      const rs = await Promise.all(order.map((id) => press(w, id)));
      assert.deepEqual(rs.map((r) => r.status), order.map(() => 200));
      assert.deepEqual(asks(w).map((p) => Number(p.volume)), order.map((id) => qty[id]));
      await same(w, order.join());
    })();
  }
  await both(async (w) => {
    const [a, b] = [w.qty('s1'), w.qty('t1')];
    w.ex.clock += SEC;
    w.ex.prices[BTC] = UP_STOP;
    const pressed = press(w, 't1');
    w.quote();
    await pressed;
    await w.idle();
    assert.deepEqual(asks(w).map((p) => Number(p.volume)).sort(), [a, b].sort());
    assert.equal(w.st('t1').last.kind, 'manual');
    await same(w);
  })();
});

test('전 종목 매도: 본 목록과 같을 때만 넷을 차례로 판다', both(async (w) => {
  const items = ALL.map((id) => ({ id, tradeNo: w.st(id).tradeNo }));
  for (const bad of [{ mode: 'live', items: items.slice(1) }, { mode: 'paper', items }, { mode: 'live' }, {}, { mode: 'live', items: items.map((x, i) => (i ? x : { ...x, tradeNo: 9 })) }]) {
    const r = await w.call('POST', '/api/engine/liquidate', bad);
    assert.deepEqual([r.status, r.body.code], [409, 'changed']);
  }
  assert.equal(asks(w).length, 0);
  const r = await w.call('POST', '/api/engine/liquidate', { mode: 'live', items });
  assert.deepEqual(r.body.results.map((x) => [x.id, x.ok]), ALL.map((id) => [id, true]));
  assert.equal(asks(w).length, 4);
  assert.deepEqual([w.ex.coins.BTC, w.ex.coins.ETH], [0, 0]);
  await same(w);
}));

test('서버: 몫 ID가 없거나 종목과 맞지 않거나 그 몫의 수량을 넘는 매도는 거부한다', both(async (w) => {
  const { engineKey } = w.server.engine;
  assert.ok(engineKey);
  const base = { market: BTC, side: 'ask', ord_type: 'market', volume: String(w.qty('s1')), identifier: 'x-1' };
  const { direct } = await import('./world.js');
  const post = async (body) => {
    const r = await direct(w.server, () => ({ 'x-local-token': 'tok', 'content-type': 'application/json', 'x-engine-key': engineKey }))('/api/orders', { method: 'POST', body: JSON.stringify(body) });
    return (await r.json()).code;
  };
  const n = w.ex.posts.length;
  assert.equal(await post(base), 'slot_mismatch');
  for (const slot of ['s2', 't2', 'x', '', null, 1]) assert.equal(await post({ ...base, slot }), 'slot_mismatch', String(slot));
  // 두 몫을 합치면 있는 수량이어도 한 몫의 수량을 넘으면 거부한다
  assert.equal(await post({ ...base, slot: 's1', volume: (w.qty('s1') + w.qty('t1')).toFixed(8) }), 'over_position');
  assert.equal(await post({ ...base, slot: 's1', volume: w.qty('t1').toFixed(8) }), 'over_position');
  assert.equal(w.ex.posts.length, n);
}));

test('자투리: 두 몫의 자투리를 합쳐 팔지 않고, 새로 사는 것을 막지 않는다', both(async (w) => {
  // 97%만 팔리면 5,000원보다 작은 나머지가 남는다
  w.ex.fault = () => 0.97;
  await press(w, 's1');
  await press(w, 't1');
  w.ex.fault = null;
  const [a, b] = [w.st('s1').dust.qty, w.st('t1').dust.qty];
  assert.ok(a > 0 && b > 0 && !w.st('s1').position && !w.st('t1').position);
  await same(w);
  const n = asks(w).length;
  await w.go(w.ex.clock + 5 * MIN, {}, 60 * SEC);
  assert.equal(asks(w).length, n, '자투리만으로는 팔지 않는다');
  await w.go(D0 + DAY + 20 * SEC, {}, 60 * SEC);
  await w.step({ [BTC]: UP_TARGET }); // 다음 날 단타가 다시 산다
  assert.ok(w.st('s1').position);
  assert.equal(w.st('t1').dust.qty, b);
  const all = w.qty('s1');
  await press(w, 's1');
  assert.equal(Number(asks(w).at(-1).volume), all, '자기 자투리만 함께 판다');
  assert.equal(w.st('t1').dust.qty, b);
  await same(w);
}, { hold: { swing: [BTC] } }));

test('일부만 팔리면 남은 것은 그 몫의 것이고 다 팔 때까지 판다', both(async (w) => {
  const before = snap(w, 't1');
  let n = 0;
  w.ex.fault = (b) => (b.side === 'ask' && (n += 1) <= 2 ? 0.4 : null);
  await w.step({ [BTC]: UP_STOP });
  assert.ok(w.st('s1').position);
  await same(w, '일부');
  await w.go(w.ex.clock + 30 * SEC, {}, 5 * SEC);
  assert.equal(w.st('s1').position, null);
  assert.equal(asks(w).length, 3);
  assert.deepEqual(snap(w, 't1'), before);
  await same(w);
}));

// ---------- 4. 결과를 모르는 주문 ----------
/** 추세 매도를 결과를 모르는 채로 둔다: 업비트가 답하지 않는 동안 확인도 되지 않는다 */
async function unknownSell(w, id, fault) {
  w.ex.fault = () => fault;
  await press(w, id);
  w.ex.fault = null;
  assert.equal(w.st(id).pendingOrder?.side, 'sell');
}

for (const [fault, sold] of [['lost', true], ['dropped', false]]) {
  test(`추세 매도의 결과를 모르는 채(${sold ? '실제로는 팔림' : '닿지 않음'}) 단타가 손절한다. 뒤늦게 확인한 것은 추세에 적힌다`, both(async (w) => {
    const [s, t] = [w.qty('s1'), w.qty('t1')];
    await unknownSell(w, 't1', fault);
    const cash = w.cash('trend');
    await w.step({ [BTC]: UP_STOP });
    assert.equal(w.st('s1').position, null, '같은 코인의 다른 몫은 손절을 멈추지 않는다');
    assert.equal(Number(asks(w).at(-1).volume), s, '자기 수량까지만');
    assert.equal(w.cash('trend'), cash);
    await w.go(w.ex.clock + 2 * MIN, {}, 5 * SEC);
    assert.equal(w.st('t1').pendingOrder, null);
    assert.equal(w.st('t1').position, null, '닿지 않은 매도는 다시 판다');
    assert.equal(asks(w).filter((p) => Number(p.volume) === t).length, sold ? 1 : 2);
    await same(w);
  }));

  test(`단타 매도의 결과를 모르는 채(${sold ? '실제로는 팔림' : '닿지 않음'}) 추세를 판다`, both(async (w) => {
    const t = w.qty('t1');
    w.ex.fault = () => fault;
    await w.step({ [BTC]: UP_STOP });
    w.ex.fault = null;
    assert.ok(w.st('s1').pendingOrder);
    assert.equal((await press(w, 't1')).status, 200);
    assert.equal(Number(asks(w).at(-1).volume), t);
    assert.equal(w.qty('t1'), 0);
    await w.go(w.ex.clock + 2 * MIN, {}, 5 * SEC);
    assert.deepEqual([w.st('s1').position, w.st('s1').pendingOrder, w.st('s1').last.kind], [null, null, 'stop']);
    await same(w);
  }));
}

for (const [fault, got] of [['lost', true], ['dropped', false]]) {
  test(`단타 매수의 결과를 모르는 채(${got ? '실제로는 삼' : '닿지 않음'}): 추세는 팔 수 있고, 확인되면 단타에 적힌다. 닿지 않았어도 그날 다시 사지 않는다`, inWorld({ clock: D0 + 5 * SEC, over: {} }, async (w) => {
    await w.live();
    await w.go(w.ex.clock + 20 * SEC, {}, 5 * SEC);
    const t = w.qty('t1');
    w.ex.fault = (b) => (b.side === 'bid' ? fault : null);
    await w.step({ [BTC]: UP_TARGET });
    w.ex.fault = null;
    assert.equal(w.st('s1').pendingOrder?.side, 'buy');
    assert.equal(w.cash('swing'), 200000, '확인하기 전에는 현금을 줄이지 않는다');
    assert.equal((await press(w, 't1')).status, 200);
    assert.equal(Number(asks(w)[0].volume), t);
    await w.go(w.ex.clock + 2 * MIN, { [BTC]: UP_TARGET }, 5 * SEC);
    assert.deepEqual([w.st('s1').pendingOrder, !!w.st('s1').position, w.ex.count('bid')], [null, got, 3]);
    await same(w);
  }));
}

test('다른 몫의 결과를 모르는 동안 같은 코인은 새로 사지 않는다', inWorld({ clock: D0 + 5 * SEC, over: {} }, async (w) => {
  await w.live();
  await w.go(w.ex.clock + 20 * SEC, {}, 5 * SEC);
  await unknownSell(w, 't1', 'dropped');
  await w.step({ [BTC]: UP_TARGET });
  assert.deepEqual([w.st('s1').position, w.st('s1').day.status, w.st('s1').day.why], [null, 'passed', 'blocked']);
  await w.step({ [ETH]: UP_TARGET });
  assert.ok(w.st('s2').position, '다른 코인은 산다');
}));

test('업비트에 없다는 답은 보낸 지 30초와 60초에 두 번 들어야 나가지 않은 것으로 본다', inWorld({ clock: D0 + 5 * SEC, over: {} }, async (w) => {
  await w.live();
  await w.go(w.ex.clock + 20 * SEC, {}, 5 * SEC);
  w.ex.fault = () => 'dropped';
  await w.step({ [BTC]: UP_TARGET });
  w.ex.fault = null;
  const { at } = w.st('s1').pendingOrder;
  await w.go(at + 29 * SEC, {}, SEC);
  assert.equal(w.st('s1').pendingOrder.missedAt, undefined);
  await w.go(at + 59 * SEC, {}, SEC);
  assert.ok(w.st('s1').pendingOrder.missedAt >= at + 30 * SEC);
  await w.go(at + 70 * SEC, {}, SEC);
  assert.equal(w.st('s1').pendingOrder, null);
  assert.equal(w.ex.count('bid'), 3, '그날은 다시 사지 않는다');
  await same(w);
}));

test('늦게 접수된 주문: 처음에는 없다고 하다가 나중에 체결된 것이 나오면 적는다', inWorld({ clock: D0 + 5 * SEC, over: {} }, async (w) => {
  await w.live();
  await w.go(w.ex.clock + 20 * SEC, {}, 5 * SEC);
  const real = w.ex.handle;
  let hide = true;
  w.ex.handle = (m, u, b) => (hide && u.pathname === '/v1/order' ? { status: 404, body: { error: { name: 'order_not_found' } } } : real(m, u, b));
  w.ex.fault = () => 'lost';
  await w.step({ [BTC]: UP_TARGET });
  w.ex.fault = null;
  const { at } = w.st('s1').pendingOrder;
  await w.go(at + 40 * SEC, {}, SEC);
  assert.ok(w.st('s1').pendingOrder);
  hide = false;
  await w.go(at + 65 * SEC, {}, SEC);
  assert.ok(w.st('s1').position && !w.st('s1').pendingOrder);
  await same(w);
}));

test('체결 목록이 없으면 업비트의 체결 수량과 보낼 때의 값으로 적고 추정이라고 남긴다', inWorld({ clock: D0 + 5 * SEC, over: {} }, async (w) => {
  await w.live();
  await w.go(w.ex.clock + 20 * SEC, {}, 5 * SEC);
  w.ex.fault = () => 'notrades';
  await w.step({ [BTC]: UP_TARGET });
  w.ex.fault = null;
  assert.ok(w.st('s1').pendingOrder, '목록이 늦게 올 수 있어 기다린다');
  await w.go(w.ex.clock + 40 * SEC, {}, SEC);
  const pos = w.st('s1').position;
  assert.ok(Math.abs(pos.avgPrice - UP_TARGET) < 1);
  assert.match(w.fills('buy').at(-1).msg, /가격은 추정/);
  await same(w, '', { cash: false });
  assert.ok(Math.abs(w.cash('swing') + w.cash('trend') - w.ex.krw) < 5);
}));

// ---------- 6. 기록과 실제가 다름 ----------
test('두 몫이 든 코인을 직접 팔면: 한 번 알리고, 그 코인을 새로 사지 않고, 고르기 전에는 있는 만큼까지만 판다', both(async (w) => {
  const [s, t] = [w.qty('s1'), w.qty('t1')];
  userSells(w, 'BTC', 0.0004);
  await w.go(w.ex.clock + 2 * MIN, {}, 10 * SEC);
  const { short } = w.m.data.account;
  assert.ok(Math.abs(short.BTC.qty - 0.0004) < 1e-8);
  assert.equal(w.notices('short').length, 1);
  assert.equal(w.kakao.filter((k) => /업비트 수량이 기록보다 적어요/.test(k.text)).length, 1);
  assert.deepEqual([w.qty('s1'), w.qty('t1')], [s, t], '누구 것인지 봇이 정하지 않는다');
  assert.equal(w.m.data.account.short.ETH, undefined);
  // 손절: 추세의 수량을 남기고 있는 만큼만 판다
  await w.step({ [BTC]: UP_STOP });
  assert.equal(Number(asks(w).at(-1).volume), Number((s - 0.0004).toFixed(8)));
  assert.ok(Math.abs(w.qty('s1') - 0.0004) < 1e-8);
  assert.equal(w.qty('t1'), t);
  // 단타에서 빼기: 봇과 서버 장부를 함께 줄인다
  const r = await w.call('POST', '/api/engine/short', { market: BTC, part: 'swing' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([w.qty('s1'), w.st('s1').position, w.m.data.account.short], [0, null, {}]);
  await same(w, '고른 뒤', { cash: false });
  // 판 돈은 다음 9시에 입금처럼 반씩 들어간다
  await w.go(D0 + DAY + 20 * SEC, {}, 60 * SEC);
  await same(w, '다음 날');
}, { hold: { swing: [BTC] } }));

test('추세에서 빼기: 추세만 줄고 단타는 그대로 팔 수 있다', both(async (w) => {
  const [s, t] = [w.qty('s1'), w.qty('t1')];
  userSells(w, 'BTC', 0.0002);
  await w.go(w.ex.clock + 90 * SEC, {}, 10 * SEC);
  assert.equal((await w.call('POST', '/api/engine/short', { market: BTC, part: 'trend' })).status, 200);
  assert.deepEqual([w.qty('s1'), w.qty('t1')], [s, Number((t - 0.0002).toFixed(8))]);
  assert.ok(Math.abs(w.st('t1').position.cost - 99999.975 * (t - 0.0002) / t) < 1, '산 돈도 수량만큼 줄인다');
  await w.step({ [BTC]: UP_STOP });
  assert.equal(w.qty('s1'), 0);
  await same(w, '', { cash: false });
}));

test('고른 몫이 든 것보다 많이 모자라면 나머지를 다시 고르게 둔다. 모자란 것이 없거나 엉뚱한 요청은 거부한다', both(async (w) => {
  for (const body of [{ market: BTC, part: 'swing' }, { market: 'KRW-XRP', part: 'swing' }, { market: BTC, part: 'x' }, {}]) assert.ok((await w.call('POST', '/api/engine/short', body)).status >= 400);
  const [s, t] = [w.qty('s1'), w.qty('t1')];
  userSells(w, 'BTC', s + t);
  await w.go(w.ex.clock + 90 * SEC, {}, 10 * SEC);
  await w.call('POST', '/api/engine/short', { market: BTC, part: 'swing' });
  assert.deepEqual([w.qty('s1'), w.qty('t1')], [0, t]);
  assert.ok(Math.abs(w.m.data.account.short.BTC.qty - t) < 1e-8);
  assert.equal((await w.call('POST', '/api/engine/short', { market: BTC, part: 'swing' })).status, 409);
  assert.equal((await w.call('POST', '/api/engine/short', { market: BTC, part: 'trend' })).status, 200);
  assert.deepEqual([w.qty('t1'), w.m.data.account.short], [0, {}]);
  await same(w, '', { cash: false });
}));

test('한 몫만 들었으면 있는 만큼만 팔고 두 장부를 맞춘 뒤 그 몫만 멈추고 알린다', both(async (w) => {
  await press(w, 's1');
  userSells(w, 'BTC', 0.0003);
  const left = Number((w.qty('t1') - 0.0003).toFixed(8));
  assert.equal((await press(w, 't1')).status, 200);
  assert.equal(Number(asks(w).at(-1).volume), left);
  // 잔고가 늦게 바뀐 것이 아닌지 두 번 확인한 뒤에 기록을 맞춘다
  await w.go(w.ex.clock + 30 * SEC, {}, 5 * SEC);
  assert.deepEqual([w.qty('t1'), w.e('t1').running, w.e('s1').running], [0, false, true]);
  assert.match(w.st('t1').error, /잔고가 봇 기록과 달라/);
  await same(w, '', { cash: false });
}));

test('사용자의 코인이 섞여 있으면 팔지도 세지도 않는다', both(async (w) => {
  assert.equal(w.st('t1').position.qty, 0.0009995, '사용자의 코인은 몫에 세지 않는다');
  await press(w, 's1');
  await press(w, 't1');
  assert.equal(w.ex.coins.BTC, 5e7);
  await same(w, '', { mine: { BTC: 0.5 } });
}, { coins: { BTC: 0.5 } }));

test('서버 장부만 적으면 그 몫의 기록만 장부에 맞춰 판다', both(async (w) => {
  const t = w.qty('t1');
  const book = path.join(w.dir, 'positions.json');
  w.close();
  const d = JSON.parse(fs.readFileSync(book, 'utf8'));
  d.live.s1 -= 20000;
  fs.writeFileSync(book, JSON.stringify(d));
  await w.boot();
  await w.step();
  await w.checked();
  assert.match(w.st('s1').error, /서버 장부의 보유 수량/, '다시 켜진 뒤에는 그 몫만 팔지 않고 멈춰 알린다');
  assert.deepEqual([w.e('t1').running, w.st('t1').sellOnly], [true, 'on']);
  assert.equal((await press(w, 's1')).status, 409);
  assert.equal(w.qty('s1'), d.live.s1 / 1e8, '장부에 맞췄다');
  assert.equal((await press(w, 's1')).status, 200);
  assert.deepEqual([w.qty('s1'), w.qty('t1')], [0, t]);
}));

test('positions.json이 깨졌으면 따로 남기고 빈 장부로 켠다: 봇은 팔지 않고 멈춰 알린다', both(async (w) => {
  w.close();
  fs.writeFileSync(path.join(w.dir, 'positions.json'), '{ 깨짐');
  await w.boot();
  await w.step();
  await w.checked();
  assert.ok(fs.readdirSync(w.dir).some((n) => n.startsWith('positions.json.bad-')));
  for (const id of ALL) assert.match(w.st(id).error, /서버 장부의 보유 수량\(0\)/);
  assert.equal(asks(w).length, 0);
  // 04호의 장부(version 1, 종목별)도 이 봇의 장부로 읽지 않는다
  w.close();
  fs.writeFileSync(path.join(w.dir, 'positions.json'), JSON.stringify({ version: 1, live: { 'KRW-BTC': 1e8 }, dry: {}, pending: {} }));
  await w.boot();
  assert.deepEqual((await w.ledger()).live, {});
}));

test('합계가 모자란 채 다시 켜지면 그 코인의 두 몫은 팔지 않고 멈추고, 다른 코인은 이어 간다', both(async (w) => {
  w.close();
  userSells(w, 'BTC', 0.0005);
  await w.boot();
  await w.step();
  await w.checked();
  assert.deepEqual(ALL.map((id) => w.e(id).running), [false, true, false, true]);
  assert.match(w.st('s1').error, /업비트 잔고/);
  await w.step({ [BTC]: UP_STOP });
  assert.equal(asks(w).length, 0);
}));
