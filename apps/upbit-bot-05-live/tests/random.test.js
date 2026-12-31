// 무작위 시험: 주문, 일부 체결, 응답 끊김, 거부, 재시작을 1,000가지로 섞는다. 확인이 끝나면 늘 업비트 = 두 몫의 기록 = 서버 장부이고, 하루에 두 번 사지 않는다
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { ALL, BTC, D0, DAY, ETH, MIN, P0, SEC, UP_TARGET, press, same, world } from './world.js';

/** 되풀이할 수 있는 난수 */
const rng = (seed) => () => {
  seed = (seed + 0x6D2B79F5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const dayKey = (o) => `${o.identifier.split('-')[1]} ${Math.floor(o.at / DAY)}`;
const WORLDS = 10;
const CASES = 100;

async function run(seed, count) {
  const rand = rng(seed);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const w = await world({ clock: D0 + 5 * SEC, over: {}, krw: 380000 + Math.floor(rand() * 60000) });
  const trail = [];
  const kinds = {};
  const faults = ['lost', 'dropped', 0.3, 0.6, 0.97, { status: 400, name: 'validation_error' }, { status: 429, name: 'too_many_requests' }, { status: 500, name: 'server_error' }];
  const bids = new Map();
  const wrong = [];
  try {
    await w.live();
    const ops = {
      async price() { await w.step({ [pick([BTC, ETH])]: P0 * pick([0.7, 0.93, 0.96, 0.99, 1, 1.013, 1.02, 1.1]) }); },
      async target() { await w.step({ [BTC]: UP_TARGET, [ETH]: UP_TARGET }); },
      async fault() {
        const list = Array.from({ length: 1 + Math.floor(rand() * 4) }, () => pick(faults));
        w.ex.fault = () => list.shift() ?? null;
      },
      async sell() { await press(w, pick(ALL)); },
      async sellMany() { await Promise.all([press(w, 's1'), press(w, 't1'), press(w, pick(ALL))]); },
      /** 직접 판 날의 [바로 매수]는 사용자가 한 번 더 사는 것이라(04호와 같음) 오늘 산 적이 없을 때만 누른다 */
      async buyNow() {
        const id = pick(['s1', 's2']);
        if (w.ex.orders.some((o) => o.side === 'bid' && dayKey(o) === `${id} ${Math.floor(w.ex.clock / DAY)}`)) return;
        await w.call('POST', '/api/engine/buy', { id, mode: 'live', price: w.ex.prices[id === 's1' ? BTC : ETH] });
      },
      async sellAll() { await w.call('POST', '/api/engine/liquidate', { mode: 'live', items: ALL.filter((id) => w.st(id).position).map((id) => ({ id, tradeNo: w.st(id).tradeNo })) }); },
      async crash() { await w.crash({ later: pick([SEC, 40 * SEC, 5 * MIN]) }); },
      /** 주문이 오가는 도중에 꺼진다 */
      async crashMid() {
        const going = pick([() => press(w, pick(ALL)), () => w.step({ [BTC]: pick([UP_TARGET, P0 * 0.93]), [ETH]: UP_TARGET })])().catch(() => {});
        for (let i = Math.floor(rand() * 60); i > 0; i--) await (i % 7 ? Promise.resolve() : new Promise((r) => setImmediate(r)));
        await w.crash();
        going.catch?.(() => {});
      },
      async down() { w.ex.down = true; await w.step(); await w.step({}, 10 * SEC); w.ex.down = false; },
      /** 체결보다 잔고가 0~10초 늦게 바뀐다 */
      async lag() { w.ex.lag = pick([0, SEC, 2 * SEC, 4 * SEC, 7 * SEC, 10 * SEC]); },
      async start() { await w.start(); },
      async nextDay() {
        const today = Math.floor(w.ex.clock / DAY) * DAY;
        for (const m of [BTC, ETH]) {
          const c = P0 * pick([0.85, 0.97, 1, 1.03, 1.05]);
          w.over[`${m}|${today}`] = { o: P0, h: Math.max(P0, c) * 1.005, l: Math.min(P0, c) * 0.995, c };
        }
        const jump = rand() < 0.3; // 꺼진 채 하루가 지나기도 한다
        if (jump) await w.crash({ later: today + DAY + Math.floor(rand() * 40 * MIN) - w.ex.clock });
        else await w.step({}, today + DAY - w.ex.clock);
        await w.go(w.ex.clock + 15 * SEC, {}, 5 * SEC);
      }
    };
    const names = ['price', 'price', 'target', 'target', 'fault', 'fault', 'fault', 'sell', 'sellMany', 'buyNow', 'sellAll', 'crash', 'crashMid', 'crashMid', 'down', 'lag', 'lag', 'start', 'nextDay', 'nextDay'];
    for (let c = 0; c < count; c++) {
      const steps = Array.from({ length: 3 + Math.floor(rand() * 5) }, () => pick(names));
      trail.push(steps.join(' '));
      for (const s of steps) {
        kinds[s] = (kinds[s] || 0) + 1;
        await ops[s]();
      }
      w.ex.fault = null;
      // 확인이 끝날 때까지
      await w.go(w.ex.clock + 2 * MIN, {}, 5 * SEC);
      if (ALL.some((id) => !w.e(id).running || w.st(id).sellOnly)) await w.start();
      await w.go(w.ex.clock + 40 * SEC, {}, 5 * SEC);
      const at = `씨앗 ${seed}, ${c}번째 [${trail.slice(-3).join(' | ')}]`;
      assert.deepEqual(ALL.filter((id) => w.st(id).pendingOrder), [], `${at} 결과를 모르는 주문이 남음`);
      assert.deepEqual(w.m.data.account.short, {}, `${at} 코인 모자람`);
      await same(w, at);
      // 돈이나 코인을 직접 빼거나 넣은 적이 없다: 늦은 잔고를 그렇게 읽으면 안 된다
      wrong.push(...w.logs.splice(0).filter((l) => /출금|입금|직접 파셨|기록보다 적어요|더 썼어요/.test(l.msg)).map((l) => l.msg));
      assert.deepEqual(wrong, [], at);
    }
    // 하루에 한 봇이 두 번 사지 않는다
    for (const o of w.ex.orders.filter((x) => x.side === 'bid')) {
      const key = dayKey(o);
      bids.set(key, (bids.get(key) || 0) + 1);
    }
    assert.deepEqual([...bids].filter(([, n]) => n > 1), [], `씨앗 ${seed}: 하루에 두 번 삼`);
    return { kinds, orders: w.ex.orders.length };
  } finally {
    w.end();
  }
}

describe(`무작위 ${WORLDS * CASES}가지`, { concurrency: WORLDS }, () => {
  for (let i = 0; i < WORLDS; i++) {
    test(`씨앗 ${i + 1}`, async (t) => {
      const { kinds, orders } = await run(i + 1, CASES);
      t.diagnostic(`주문 ${orders}건, ${JSON.stringify(kinds)}`);
      assert.ok(orders > 30, '실제로 사고팔았다');
    });
  }
});
