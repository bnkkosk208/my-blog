// 두 몫의 돈: 처음 나누기, 입금·출금, 30일마다 반반, 최소·최대 금액과 하루 횟수, 시험 모드
import test from 'node:test';
import assert from 'node:assert/strict';
import { ALL, BTC, D0, DAY, ETH, HOUR, MIN, P0, SEC, UP_STOP, UP_TARGET, both, day30, inWorld, press, same } from './world.js';

const day9 = (o = {}) => ({ clock: D0 + 5 * SEC, over: {}, ...o });
const bids = (w) => w.ex.posts.filter((p) => p.side === 'bid').map((p) => Number(p.price));
const near = (a, b, d = 1) => assert.ok(Math.abs(a - b) <= d, `${a} ≈ ${b}`);
const late = { clock: D0 + 3 * HOUR, over: {} };

test('처음 나누기: 묶인 원화까지 반씩, 1원이 남으면 단타에 둔다. 추세의 첫 판단은 9시 30분이 지났으면 다음 9시다', inWorld({ ...late, krw: 195001 }, async (w) => {
  await w.live();
  assert.deepEqual([w.cash('swing'), w.cash('trend')], [97501, 97500]);
  assert.deepEqual(w.m.data.account.split, { startDay: D0, lastDay: D0, due: false });
  await w.go(w.ex.clock + 2 * MIN, {}, 10 * SEC);
  assert.deepEqual([w.st('t1').trend.act, w.st('t1').trend.why, w.ex.count('bid')], ['rest', 'late', 0]);
  await w.step({ [BTC]: UP_TARGET });
  near(bids(w)[0], 48726);
  await w.jump(D0 + DAY, { [BTC]: P0 });
  await w.go(D0 + DAY + 30 * SEC, {}, 5 * SEC);
  assert.ok(w.st('t1').position && w.st('t2').position, '다음 9시에 산다');
  await same(w);
}));

test('입금: 낮에는 쓰지 않고 다음 9시에 반씩 더해 그날부터 쓴다. 5만 원 이상이면 카톡, 100원 이하는 조용히', inWorld(late, async (w) => {
  await w.live();
  w.ex.krw += 100000;
  await w.go(w.ex.clock + 5 * MIN, {}, 10 * SEC);
  assert.deepEqual([w.cash('swing'), w.cash('trend')], [200000, 200000]);
  await w.step({ [BTC]: UP_TARGET });
  near(bids(w)[0], 99950);
  await w.jump(D0 + DAY + 3 * SEC, { [BTC]: P0 });
  await w.go(w.ex.clock + 10 * SEC, {}, SEC);
  await same(w);
  assert.equal(w.kakao.filter((k) => /입금 100,000원을 두 몫에 반씩 더했어요/.test(k.text)).length, 1);
  assert.ok(w.st('t1').position.cost > 99999, '1회 최대까지');
  w.ex.krw += 80;
  const logs = w.logs.length;
  await w.jump(D0 + 2 * DAY + 10 * SEC, {});
  await same(w);
  assert.ok(!w.logs.slice(logs).some((l) => /입금/.test(l.msg)));
}));

test('출금: 30초 간격으로 두 번 같으면 바로 반씩 뺀다. 한 몫이 모자라면 나머지는 다른 몫에서 뺀다', inWorld(late, async (w) => {
  await w.live();
  w.ex.krw -= 60000;
  await w.step({}, 30 * SEC);
  assert.equal(w.cash('swing'), 200000, '한 번으로는 빼지 않는다');
  await w.go(w.ex.clock + 40 * SEC, {}, 10 * SEC);
  assert.deepEqual([w.cash('swing'), w.cash('trend')], [170000, 170000]);
  assert.equal(w.kakao.filter((k) => /출금 60,000원을 두 몫에서 반씩 뺐어요/.test(k.text)).length, 1);
  await w.step({ [BTC]: UP_TARGET, [ETH]: UP_TARGET });
  near(w.cash('swing'), 0, 5);
  w.ex.krw -= 100000;
  await w.go(w.ex.clock + 80 * SEC, {}, 10 * SEC);
  near(w.cash('swing') + w.cash('trend'), w.ex.krw, 0.01);
  assert.ok(w.cash('swing') >= 0 && w.cash('trend') > 69000);
  await same(w);
}));

test('매수 직전에 모자란 것을 보면 그 자리에서 맞추고 산다', inWorld(late, async (w) => {
  await w.live();
  await w.step({}, 40 * SEC);
  w.ex.krw = 100000;
  await w.step({ [BTC]: UP_TARGET });
  near(bids(w)[0], 49975);
  // 장부에서는 잔고를 두 번 확인한 뒤에 뺀다
  await w.go(w.ex.clock + 70 * SEC, {}, 10 * SEC);
  near(w.cash('trend'), 50000);
  await same(w);
}));

test('매수 결과를 모르는 동안에는 입출금으로 보지 않는다', inWorld(late, async (w) => {
  await w.live();
  w.ex.fault = () => 'lost';
  await w.step({ [BTC]: UP_TARGET });
  w.ex.fault = null;
  const real = w.ex.handle;
  w.ex.handle = (m, u, b) => (u.pathname === '/v1/order' ? { status: 503, body: { error: { name: 'x' } } } : real(m, u, b));
  await w.go(w.ex.clock + 3 * MIN, {}, 10 * SEC);
  assert.deepEqual([w.cash('swing'), w.cash('trend')], [200000, 200000], '산 돈을 출금으로 반씩 빼지 않는다');
  // 다른 종목의 매수는 이 몫의 현금에서 쓰되 모르는 매수를 이미 쓴 것으로 본다
  w.ex.handle = real;
  await w.go(w.ex.clock + MIN, {}, 10 * SEC);
  assert.ok(w.st('s1').position);
  assert.equal(w.cash('trend'), 200000);
  await same(w);
}));

test('추세의 결과를 모르는 매수가 있어도 단타는 자기 돈으로만 산다', inWorld(day9(), async (w) => {
  await w.live();
  w.ex.fault = (b) => (b.identifier.includes('-t1-') ? 'lost' : null);
  const real = w.ex.handle;
  w.ex.handle = (m, u, b) => (u.pathname === '/v1/order' && (u.searchParams.get('identifier') || '').includes('-t1-') ? { status: 503, body: { error: { name: 'x' } } } : real(m, u, b));
  await w.go(w.ex.clock + 20 * SEC, {}, 5 * SEC);
  assert.ok(w.st('t1').pendingOrder);
  await w.step({ [ETH]: UP_TARGET });
  near(w.st('s2').position.cost, 100000, 2);
  near(w.cash('swing'), 100000, 2);
  w.ex.handle = real;
  await w.go(w.ex.clock + 40 * SEC, {}, 5 * SEC);
  await same(w);
}));

// ---------- 반반 ----------
test('30일째: 매도가 끝난 뒤 추세를 사기 전에 평가금액 차이의 반을 큰 쪽 현금에서 옮긴다. 카톡은 하나, 주문은 없다', inWorld(day9(), async (w) => {
  await w.live();
  await w.go(w.ex.clock + 20 * SEC, {}, 5 * SEC);
  day30(w, D0 + DAY);
  w.over[D0] = { o: P0, h: P0, l: P0 * 0.9, c: P0 * 0.9 };
  const n = w.ex.posts.length;
  await w.jump(D0 + DAY - SEC, { [BTC]: P0 * 0.9, [ETH]: P0 * 0.9 });
  await w.go(D0 + DAY + 20 * SEC, {}, SEC);
  // 추세가 10% 잃고 팔린 뒤 두 몫이 같아졌다
  assert.equal(w.ex.posts.length, n + 2);
  near(w.cash('swing'), w.cash('trend'), 0.01);
  assert.ok(w.cash('trend') > 189000);
  assert.equal(w.kakao.filter((k) => /단타 몫 → 추세 몫 [\d,]+원/.test(k.text)).length, 1);
  assert.deepEqual([w.m.data.account.split.lastDay, w.m.data.account.split.due], [D0 + DAY, false]);
  // 몫의 손익에는 옮긴 돈이 들어가지 않는다
  near(w.m.partView('swing').pnl, 0, 0.01);
  assert.ok(w.m.partView('trend').pnl < -19000);
  await same(w);
}));

test('반반: 큰 쪽의 현금이 모자라면 있는 만큼만 옮기고 코인은 팔지 않는다', both(async (w) => {
  // 추세만 코인을 든 채 크게 올랐다: 추세 현금이 거의 없다
  day30(w, D0 + DAY);
  w.over[D0] = { o: P0, h: P0 * 1.3, l: P0, c: P0 * 1.3 };
  const coins = [w.qty('t1'), w.qty('t2')];
  const cash = w.cash('trend');
  await w.jump(D0 + DAY - SEC, { [BTC]: P0 * 1.3, [ETH]: P0 * 1.3 });
  await press(w, 's1');
  await press(w, 's2');
  await w.go(D0 + DAY + 20 * SEC, { [BTC]: P0 * 1.35, [ETH]: P0 * 1.35 }, SEC);
  assert.deepEqual([w.qty('t1'), w.qty('t2')], coins);
  assert.ok(cash < 1 && w.cash('trend') < 0.01);
  assert.equal(w.m.data.account.split.lastDay, D0 + DAY);
  await same(w);
}));

test('반반: 하나라도 정지했거나 파는 것만 하거나 추세 새로 사기를 껐으면 다음 9시로 미루고, 되면 그때 한 번 맞춘다', async () => {
  const blocks = [
    [(w) => w.call('POST', '/api/engine/stop', { ids: ['s2'] }), (w) => w.start(['s2'])],
    [(w) => w.call('POST', '/api/engine/trend-buy', { on: false }), (w) => w.call('POST', '/api/engine/trend-buy', { on: true })]
  ];
  for (const [block, undo] of blocks) {
    await inWorld(late, async (w) => {
      await w.live();
      day30(w, D0 + DAY);
      Object.assign(w.m.parts.swing, { cash: 230000 });
      Object.assign(w.m.parts.trend, { cash: 170000 });
      await block(w);
      w.over[D0] = { o: P0, h: P0, l: P0 * 0.8, c: P0 * 0.8 };
      w.over[D0 + DAY] = { o: P0, h: P0, l: P0 * 0.8, c: P0 * 0.8 };
      await w.step({}, D0 + DAY - w.ex.clock);
      await w.go(D0 + DAY + 5 * MIN, {}, 10 * SEC);
      assert.deepEqual([w.m.data.account.split.due, w.cash('swing')], [true, 230000]);
      assert.equal(w.logs.filter((l) => /반반 맞추기를 다음 오전 9시로 미뤘어요/.test(l.msg)).length, 1);
      assert.ok(w.m.shareOf('swing'), '단타는 산다');
      await undo(w);
      await w.go(D0 + DAY + 10 * MIN, {}, 10 * SEC);
      assert.equal(w.cash('swing'), 230000, '그날 낮에는 맞추지 않는다');
      await w.step({}, D0 + 2 * DAY - w.ex.clock);
      await w.go(D0 + 2 * DAY + MIN, {}, 5 * SEC);
      assert.deepEqual([w.m.data.account.split.due, w.cash('swing'), w.cash('trend')], [false, 200000, 200000]);
      await w.step({}, D0 + 3 * DAY - w.ex.clock);
      await w.go(D0 + 3 * DAY + MIN, {}, 5 * SEC);
      assert.equal(w.logs.filter((l) => l.notice === 'split').length, 1);
    })();
  }
});

test('반반: 매도가 9시 3분까지 끝나지 않으면 미루고, 추세는 그 뒤 자기 돈으로 산다', both(async (w) => {
  day30(w, D0 + DAY);
  await press(w, 't1');
  w.st('t1').trend.lock = false;
  w.ex.fault = (b) => (b.identifier.includes('-s1-') ? { status: 400, name: 'validation_error' } : null);
  await w.step({}, D0 + DAY - w.ex.clock);
  await w.go(D0 + DAY + 2 * MIN + 50 * SEC, {}, 5 * SEC);
  assert.equal(w.st('t1').position, null, '3분까지는 단타의 매도를 기다린다');
  await w.go(D0 + DAY + 3 * MIN + 40 * SEC, {}, 5 * SEC);
  assert.ok(w.st('t1').position, '3분이 지나면 산다');
  assert.equal(w.m.data.account.split.due, true);
  w.ex.fault = null;
  await w.go(D0 + DAY + 10 * MIN, {}, 10 * SEC);
  assert.equal(w.st('s1').position, null);
  await same(w);
}, { hold: { swing: [BTC] } }));

// ---------- 한도 ----------
test('최소 6,000원: 앞뒤로 1원', async () => {
  for (const [krw, buys] of [[24008, 4], [23990, 0]]) {
    await inWorld(day9({ krw }), async (w) => {
      await w.live();
      await w.go(w.ex.clock + 20 * SEC, {}, 5 * SEC);
      await w.step({ [BTC]: UP_TARGET });
      await w.step({ [ETH]: UP_TARGET });
      assert.equal(w.ex.count('bid'), buys, `${krw}원`);
      if (!buys) assert.equal(w.logs.filter((l) => l.notice === 'poor').length, 4);
      await same(w);
    })();
  }
});

test('1회 최대 10만 원, 종목 한도는 두 몫 합계', async () => {
  await inWorld(day9({ krw: 1000000 }), async (w) => {
    await w.live();
    await w.go(w.ex.clock + 20 * SEC, {}, 5 * SEC);
    await w.step({ [BTC]: UP_TARGET });
    assert.deepEqual(bids(w), [100000, 100000, 100000]);
    await same(w);
  })();
  await inWorld(day9({ krw: 1000000, env: { MAX_MARKET_KRW: '150000' } }), async (w) => {
    await w.live();
    await w.go(w.ex.clock + 20 * SEC, {}, 5 * SEC);
    await w.step({ [BTC]: UP_TARGET });
    near(bids(w)[2], 49925, 30);
    assert.ok(w.st('s1').position.cost + w.st('t1').position.cost <= 150001);
    await same(w);
  })();
});

test('달력 하루에 매수 6번과 주문 10번을 해도 서버 8회·앱 18회 한도에 걸리지 않는다', inWorld({ clock: D0 - 5 * HOUR, over: {} }, async (w) => {
  // 새벽에 단타 둘을 사고 → 9시에 팔고 → 추세 둘, 단타 둘을 다시 사고 → 손절
  await w.live();
  await w.step({ [BTC]: UP_TARGET });
  await w.step({ [ETH]: UP_TARGET });
  await w.jump(D0 + 30 * SEC, { [BTC]: P0, [ETH]: P0 });
  await w.step({ [BTC]: UP_TARGET });
  await w.step({ [ETH]: UP_TARGET });
  await w.step({ [BTC]: UP_STOP, [ETH]: UP_STOP });
  assert.deepEqual([w.ex.count('bid'), w.ex.count('ask'), w.m.limits.count], [6, 4, 10]);
  assert.equal(w.m.limits.halted, null);
  await same(w);
}));

test('단타가 하루 손실이나 횟수 한도에 걸려도 추세의 9시 매도는 막지 않는다', both(async (w) => {
  w.m.limits.state.dailyCount.count = 30;
  w.m.guard.tripped = { at: 1, reason: '시험' };
  w.over[D0] = { o: P0, h: P0, l: P0 * 0.9, c: P0 * 0.9 };
  await w.step({}, D0 + DAY - w.ex.clock);
  await w.go(D0 + DAY + MIN, {}, 5 * SEC);
  assert.deepEqual(ALL.map((id) => w.st(id).position), [null, null, null, null]);
  assert.equal(w.ex.count('bid'), 4);
  await same(w);
}));

test('시험 모드(DRY_RUN)의 현금은 따로 적고, 실거래로 바꾸면 버린다', inWorld(day9({ env: { DRY_RUN: 'true' } }), async (w) => {
  await w.live();
  await w.go(w.ex.clock + 20 * SEC, {}, 5 * SEC);
  assert.equal(w.ex.posts.length, 0);
  const { parts } = w.m.data.account;
  assert.equal(parts.live, null);
  near(parts.dry.trend.cash, 0, 5);
  assert.equal(w.st('t1').position.dryRun, true);
  w.env.DRY_RUN = 'false';
  w.close();
  w.ex.krw = 300000;
  await w.boot();
  assert.equal(w.m.data.account.parts.dry, null);
  assert.equal(w.st('t1').position, null);
  await w.step();
  await w.checked();
  await w.start();
  assert.deepEqual([w.cash('swing'), w.cash('trend')], [150000, 150000]);
  await same(w);
}));

test('추세의 살 돈은 사기 전에 한 번 잰 몫의 반이고, 이미 든 종목이 있으면 남은 현금까지만', inWorld(day9({ krw: 160000 }), async (w) => {
  w.over[`${ETH}|${D0 - DAY}`] = { o: P0, h: P0, l: P0 * 0.95, c: P0 * 0.97 }; // 첫날 이더리움은 10일 평균 아래
  await w.live();
  await w.go(w.ex.clock + 20 * SEC, {}, 5 * SEC);
  assert.deepEqual([!!w.st('t1').position, w.st('t2').position, w.st('t2').trend.why], [true, null, 'ma10']);
  near(w.st('t1').position.cost, 40000);
  // 비트코인이 올라 몫의 반보다 커졌다. 이더리움은 남은 현금까지만 산다
  w.over[`${BTC}|${D0}`] = { o: P0, h: P0 * 1.5, l: P0, c: P0 * 1.5 };
  await w.jump(D0 + DAY - SEC, { [BTC]: P0 * 1.5 });
  await w.go(D0 + DAY + 20 * SEC, {}, SEC);
  near(w.st('t2').position.cost, 40000, 5);
  assert.ok(w.cash('trend') >= 0);
  await same(w);
}));
