// 서버 실거래의 재시작(spec 9장): 실제 서버와 엔진을 가짜 업비트에 붙여 껐다 켠다. 새로 사지 않고 파는 것만 이어 가는지 본다
// 실행: node --test tests/restart.test.js
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createApp, loadConfig } from '../server/server.js';
import { defaultSettings2 } from '../lib/slots.js';
import { formatDailyText } from '../lib/notify-format.js';
import { cardView } from '../ui/points.js';
import { fakeExchange, OPEN, TARGET } from './fake-exchange.js';
import { T0, DAY, HOUR, MIN, SEC, D0, bench, fakeLive, BTC } from './helpers.js';

const STOP = 0.94 * TARGET;
const PHRASE = '실거래 시작';
const SELL_ONLY = '서버가 다시 켜졌어요 · 파는 것은 이어서 하고, 새로 사지는 않아요';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** 서버 하나와 그 자료 폴더. boot()는 server.js start()와 같은 순서로 켠다. restart()는 정상 종료, crash()는 지금 디스크에 있는 것만 남기고 다시 켠다 */
/** krw: 단타 몫의 돈. 계좌에는 추세 몫까지 그 두 배가 있다 */
async function world({ coins = {}, krw = 200000, env = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'upbit-05-restart-'));
  const w = { ex: fakeExchange({ clock: T0, krw: krw * 2, coins }), kakao: [], n: 0, dir: path.join(root, '0'), env: { UPBIT_ACCESS_KEY: 'FAKE-A', UPBIT_SECRET_KEY: 'FAKE-S', DRY_RUN: 'false', ...env } };
  w.boot = async () => {
    const port = await freePort();
    const config = loadConfig({ PORT: String(port), LOCAL_TOKEN: 'tok', MAX_ORDER_KRW: '100000', ...w.env }, { processEnv: {} });
    const server = createApp(config, {
      fetchImpl: w.ex.fetch, publicFetch: w.ex.fetch, WebSocketImpl: null, engineTickMs: 0, enginePollMs: 5, log: () => {}, now: () => w.ex.clock, pollMs: 1, pollMax: 5,
      ledgerFile: path.join(w.dir, 'positions.json'), envFile: path.join(w.dir, '.env'),
      kakaoImpl: { configured: true, send: async (p) => { w.kakao.push(p); return { ok: true }; } }
    });
    await new Promise((r) => server.listen(port, '127.0.0.1', r));
    w.server = server;
    w.call = async (method, p, body) => {
      const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { 'X-Local-Token': 'tok', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      return { status: r.status, body: await r.json() };
    };
    server.checkAccountAtStart();
    server.confirmPending().catch(() => {});
    w.booted = await server.engine.boot();
  };
  w.st = (id = 's1') => w.server.engine.manager.get(id).state;
  w.idle = async () => {
    for (let i = 0, calm = 0; i < 3000 && calm < 5; i++) {
      await sleep(3);
      calm = [...w.server.engine.manager.engines.values()].some((e) => e.busy || e.refreshing || e.resuming) ? 0 : calm + 1;
    }
  };
  /** ms 뒤에 BTC 가격이 price인 시세를 받고 1초 주기 일을 한 번 한다 */
  w.step = async (price = w.ex.prices[BTC], ms = SEC) => {
    w.ex.clock += ms;
    w.ex.prices[BTC] = price;
    const { quotes } = w.server.engine.manager;
    const seen = (m) => quotes.fresh(m)?.at === w.ex.clock && quotes.price(m) === w.ex.prices[m];
    for (let i = 0; i < 400 && !Object.keys(w.ex.prices).every(seen); i++) await sleep(5);
    w.server.engine.tick();
    await w.idle();
  };
  /** 다시 켜진 뒤 확인이 끝날 때까지 */
  w.checked = async (id = 's1') => {
    for (let i = 0; i < 20 && w.st(id).sellOnly === 'check'; i++) await w.step(undefined, 10 * SEC);
    await w.step(); // 알림까지
  };
  w.restarts = () => w.kakao.filter((k) => k.id.startsWith('live:restart'));
  w.off = () => new Promise((r) => { w.server.close(r); w.server.closeAllConnections?.(); });
  w.restart = async ({ later = SEC } = {}) => {
    await w.off();
    w.ex.clock += later;
    await w.boot();
  };
  w.crash = async ({ later = SEC } = {}) => {
    const next = path.join(root, String(w.n += 1));
    fs.cpSync(w.dir, next, { recursive: true });
    const old = w.server;
    w.dir = next;
    w.ex.clock += later;
    await w.boot();
    old.close();
    old.closeAllConnections?.();
  };
  w.start = (ids) => w.call('POST', '/api/engine/start', { ids, confirmPhrase: PHRASE });
  /** 실거래로 켜서 오늘 목표가까지 확인 */
  w.live = async (ids = ['s1', 's2']) => {
    await w.boot();
    const settings2 = { ...defaultSettings2(), notify: { on: true, paper: true, alerts: true, daily: false } };
    const r = await w.call('POST', '/api/engine/import', { mode: 'live', settings2, confirmPhrase: PHRASE });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await w.step();
    assert.ok((await w.start(ids)).body.results.every((x) => x.ok));
    await w.step();
    assert.equal(w.st().day.status, 'ready');
  };
  w.bought = async (ids) => {
    await w.live(ids);
    await w.step(TARGET);
    assert.ok(w.st().position, '샀다');
  };
  w.end = async () => { await w.off(); fs.rmSync(root, { recursive: true, force: true }); };
  return w;
}

const run = (name, opts, fn) => test(name, async () => {
  const w = await world(opts);
  try {
    await fn(w);
  } finally {
    await w.end();
  }
});

/** 이 봇이 사기 전부터 있던 다른 봇의 코인 */
const OTHERS = { coins: { BTC: 0.01234567, ETH: 0.5 } };

// 서버를 저마다 따로 띄우므로 함께 돌려도 된다(주문마다 체결 확인을 1초 기다린다)
describe('실제 서버와 가짜 업비트', { concurrency: 8 }, () => {
run('바로 매수: 서버로 직접 요청해도 막는 때는 0건, 동시에 두 번 보내도 1건. 재시작한 뒤에는 [시작] 전까지 막힌다', { env: { DAILY_MAX_ORDERS: '1' } }, async (w) => {
  const press = (body) => w.call('POST', '/api/engine/buy', { mode: 'live', ...body });
  await w.live();
  await w.call('POST', '/api/engine/stop', { ids: ['s1'] });
  assert.deepEqual([(await press({ id: 's1', price: OPEN })).body.message, (await press({ id: 'x', price: OPEN })).status], ['먼저 [시작]을 누르세요', 400]);
  await w.start(['s1']);
  await w.step();
  assert.equal((await press({ id: 's1' })).status, 409, '확인한 가격이 없음');
  const moved = await press({ id: 's1', price: OPEN * 0.98 });
  assert.deepEqual([moved.status, moved.body.code, moved.body.price], [409, 'price_moved', OPEN]);
  assert.equal(moved.body.buyNow.why, '', '새 값으로 바로 다시 물을 수 있다');
  for (const mode of ['paper', undefined]) assert.equal((await press({ id: 's1', price: OPEN, mode })).body.code, 'mode_changed', '모의 확인 창으로 실제 돈을 쓰지 않는다');
  assert.equal(w.ex.posts.length, 0);
  const two = await Promise.all([press({ id: 's1', price: OPEN }), press({ id: 's1', price: OPEN })]);
  assert.deepEqual(two.map((r) => r.status).sort(), [200, 409]);
  assert.deepEqual([w.ex.count('bid'), w.st().day.why], [1, 'bought']);
  await w.step(OPEN);
  assert.equal(w.kakao.filter((k) => /바로 매수 · 단타 비트코인/.test(k.text)).length, 1);
  assert.equal((await w.call('GET', '/api/engine/state')).body.slots.s2.buyNow.why, '서버 일일 최대 주문 횟수 초과');
  assert.equal((await press({ id: 's2', price: OPEN })).status, 409);
  await w.restart();
  await w.checked();
  await w.checked('s2');
  assert.equal((await press({ id: 's2', price: OPEN })).body.message, '먼저 [시작]을 누르세요');
  await w.step(OPEN * 0.95);
  assert.deepEqual([w.ex.count('bid'), w.ex.count('ask'), w.st().position], [1, 1, null]);
});

run('보유 중 재시작 → 손절: 봇이 산 수량만 한 번 팔고, 그 뒤 날이 바뀌고 목표가를 넘어도 사지 않는다. 카톡은 하나', OTHERS, async (w) => {
  await w.bought();
  const { qty } = w.st().position;
  assert.deepEqual([w.ex.posts[0].price, w.ex.count('bid')], ['99950', 1], '몫은 원화의 반(다른 코인은 세지 않음)');
  await w.restart();
  assert.deepEqual(w.booted, { resumed: [], selling: ['s1', 's2'], stopped: [] });
  assert.deepEqual([w.st().running, w.st().sellOnly, w.server.engine.armed], [true, 'check', false]);
  await w.checked();
  assert.deepEqual([w.st().sellOnly, w.st('s2').sellOnly, w.ex.count('ask')], ['on', 'on', 0]);
  await w.step(STOP);
  assert.equal(w.st().position, null);
  assert.deepEqual([w.ex.count('ask'), Number(w.ex.posts.at(-1).volume)], [1, qty]);
  assert.deepEqual([w.ex.coins.BTC, w.ex.coins.ETH], [1234567, 50000000], '다른 코인은 그대로');
  await w.step(OPEN, D0 + DAY + 10 * SEC - w.ex.clock);
  for (const p of [OPEN, OPEN, TARGET, TARGET * 1.01]) await w.step(p, 20 * SEC);
  await w.step(OPEN, D0 + 2 * DAY + MIN - w.ex.clock);
  await w.step(TARGET);
  assert.deepEqual([w.ex.count('bid'), w.st().sellOnly, w.st().running], [1, 'on', true], '밤 12시와 9시를 지나도 새로 사지 않는다');
  assert.equal(w.restarts().length, 1);
  assert.equal(w.restarts()[0].text.split('\n')[0], `[실거래] ${SELL_ONLY}`);
});

run('보유 중 꺼졌다가 9시를 넘겨 켜지면 확인한 뒤 놓친 9시를 판단해 판다', OTHERS, async (w) => {
  await w.bought();
  await w.crash({ later: D0 + DAY + 5 * MIN - w.ex.clock });
  await w.checked();
  assert.deepEqual([w.st().position, w.st().last.kind, w.ex.count('ask'), w.ex.count('bid'), w.ex.coins.BTC], [null, 'day', 1, 1, 1234567]);
});

run('보유 중 재시작 → 켜진 채 9시를 맞아도 9시 판단을 하고 판다', {}, async (w) => {
  await w.bought();
  await w.restart();
  await w.checked();
  await w.step(TARGET, D0 + DAY - SEC - w.ex.clock);
  assert.equal(w.ex.count('ask'), 0, '8:59:59');
  await w.step(TARGET, 4 * SEC);
  assert.deepEqual([w.ex.count('ask'), w.st().last.kind], [1, 'day']);
});

run('파는 것만 하는 중에도 9시마다 정한다: 하루 더 → 갑자기 꺼짐 → 그대로 보유 → 내린 날 매도. 카톡은 하루 한 번', OTHERS, async (w) => {
  const real = w.ex.handle;
  const closes = { [D0]: [OPEN, 1.1e8], [D0 + DAY]: [1.2e8, 1.1e8] };
  w.ex.handle = (m, u, b) => {
    const r = real(m, u, b);
    if (u.pathname !== '/v1/candles/days') return r;
    const today = Math.floor(w.ex.clock / DAY) * DAY;
    return { ...r, body: r.body.map((c) => { const t = Date.parse(`${c.candle_date_time_utc}Z`); const x = t < today && closes[t]; return x ? { ...c, opening_price: x[0], trade_price: x[1] } : c; }) };
  };
  const keeps = () => w.kakao.filter((k) => /하루 더 들고 가요/.test(k.text)).length;
  await w.bought(['s1']);
  await w.restart();
  await w.checked();
  await w.step(1.1e8, D0 + DAY + 4 * SEC - w.ex.clock);
  await w.step();
  assert.deepEqual([w.st().position.kept, w.st().sellOnly, w.ex.count('ask'), keeps()], [D0 + DAY, 'on', 0, 1]);
  await w.crash();
  await w.checked();
  assert.deepEqual([w.st().position.kept, w.ex.count('ask'), keeps()], [D0 + DAY, 0, 1]);
  await w.step(1.1e8, D0 + 2 * DAY + 4 * SEC - w.ex.clock);
  await w.step();
  assert.deepEqual([w.st().position, w.st().last.kind, w.ex.count('ask'), w.ex.count('bid'), w.ex.coins.BTC, keeps()], [null, 'day', 1, 1, 1234567, 1]);
});

run('보유 없이 재시작: 목표가를 넘어도 주문 0건. [시작]은 확인 문구가 있어야 하고, 누르면 다시 산다', {}, async (w) => {
  await w.live();
  await w.restart();
  await w.checked();
  assert.equal(w.st().sellOnly, 'on');
  await w.step(TARGET);
  await w.step(OPEN);
  assert.equal(w.ex.posts.length, 0);
  assert.equal((await w.call('POST', '/api/engine/start', { ids: ['s1'] })).status, 403);
  assert.equal(w.st().sellOnly, 'on');
  assert.deepEqual((await w.start(['s1'])).body.results, [{ id: 's1', ok: true }]);
  await w.step(OPEN);
  assert.deepEqual([w.st().sellOnly, w.st().day.status, w.st('s2').sellOnly], ['', 'passed', 'on'], '그사이 넘은 날은 늦게 따라 사지 않는다');
  await w.step(OPEN, D0 + DAY + 10 * SEC - w.ex.clock);
  await w.step(OPEN);
  await w.step(TARGET);
  assert.deepEqual([w.ex.count('bid'), !!w.st().position], [1, true]);
});

run('보유 중 재시작 → [시작]: 판 뒤 다음 날 다시 산다', {}, async (w) => {
  await w.bought(['s1']);
  await w.restart();
  await w.checked();
  assert.ok((await w.start(['s1'])).body.results[0].ok);
  await w.step(OPEN * 1.02, D0 + DAY + 10 * SEC - w.ex.clock);
  assert.equal(w.ex.count('ask'), 1);
  await w.step(OPEN);
  await w.step(OPEN);
  await w.step(TARGET);
  assert.equal(w.ex.count('bid'), 2);
});

run('직접 정지한 종목은 재시작 뒤에도 정지: 손절가 아래에서도, 다음 날에도 팔지 않고 카톡도 없다', {}, async (w) => {
  await w.bought();
  await w.call('POST', '/api/engine/stop', { all: true });
  await w.restart();
  for (const ms of [SEC, MIN, DAY]) await w.step(STOP, ms);
  assert.deepEqual([w.ex.count('ask'), w.st().running, w.st().sellOnly, w.restarts().length], [0, false, '', 0]);
});

run('두 번 재시작(확인 중에 꺼진 것 포함)해도 파는 것만 하는 상태. [정지]를 누르면 완전히 멈추고 재시작 뒤에도 그대로', {}, async (w) => {
  await w.bought();
  await w.restart();
  await w.restart(); // 확인도 하기 전
  await w.checked();
  await w.crash();
  await w.checked();
  assert.deepEqual([w.st().sellOnly, w.st().running, w.restarts().length], ['on', true, 1], '10분 안의 같은 알림은 한 번만');
  await w.call('POST', '/api/engine/stop', { ids: ['s1'] });
  assert.deepEqual([w.st().sellOnly, w.st().running, w.st('s2').sellOnly], ['', false, 'on']);
  await w.step(STOP);
  await w.restart();
  await w.step(STOP);
  assert.deepEqual([w.st().running, w.st('s2').running, w.ex.count('ask'), w.ex.count('bid')], [false, true, 0, 1]);
});

for (const [fault, sold] of [['lost', true], ['dropped', false]]) {
  run(`매수 결과를 모른 채 꺼짐(${sold ? '실제로는 체결' : '닿지 않음'}): 확인한 뒤 ${sold ? '손절까지 한다' : '아무 주문도 내지 않는다'}`, OTHERS, async (w) => {
    await w.live(['s1']);
    w.ex.fault = () => fault;
    await w.step(TARGET);
    assert.ok(w.st().pendingOrder);
    w.ex.fault = null;
    await w.crash();
    await w.step(STOP);
    // 05호: 주문 식별자로 묻기 때문에 체결된 것은 바로 확인된다. 확인되지 않은 동안에는 팔지 않는다
    assert.equal(w.ex.count('ask') > 0 && !!w.st().pendingOrder, false, '확인하기 전에는 팔지 않는다');
    assert.equal(w.ex.count('ask'), sold ? 1 : 0);
    await w.checked();
    await w.step(STOP);
    assert.deepEqual([w.st().position, w.st().pendingOrder, w.ex.count('bid'), w.ex.count('ask'), w.ex.coins.BTC], [null, null, 1, sold ? 1 : 0, 1234567]);
    if (sold) assert.equal(w.st().last.kind, 'stop');
  });

  run(`매도 결과를 모른 채 꺼짐(${sold ? '실제로는 체결' : '닿지 않음'}): ${sold ? '다시 팔지 않는다' : '확인한 뒤 다시 판다'}`, OTHERS, async (w) => {
    await w.bought(['s1']);
    w.ex.fault = () => fault;
    await w.step(STOP);
    assert.equal(w.st().pendingOrder.side, 'sell');
    w.ex.fault = null;
    await w.crash();
    await w.checked();
    await w.step(STOP);
    assert.deepEqual([w.st().position, w.st().pendingOrder, w.ex.count('ask'), w.ex.coins.BTC, w.ex.count('bid')], [null, null, sold ? 1 : 2, 1234567, 1]);
  });
}

/** 팔지 않고 멈춘 뒤 카톡 하나로 까닭을 알리는지 */
async function refuses(w, why, asks = 0) {
  await w.checked();
  await w.step(STOP);
  await w.step(STOP, DAY);
  assert.deepEqual([w.st().running, w.st().sellOnly, !!w.st().position, w.ex.count('ask')], [false, '', true, asks]);
  assert.match(w.st().error, why);
  assert.equal(w.kakao.filter((k) => why.test(k.text)).length, 1);
  assert.match(w.restarts()[0].text, /팔지 않고 멈췄어요/);
  assert.ok(w.server.engine.restored.includes('s1'));
}

run('키가 없으면 팔지 않고 정지한 채 알린다', {}, async (w) => {
  await w.bought(['s1']);
  Object.assign(w.env, { UPBIT_ACCESS_KEY: '', UPBIT_SECRET_KEY: '' });
  await w.restart();
  await refuses(w, /업비트 키가 없어요/);
  assert.doesNotMatch(w.restarts()[0].text, /이어서 하고/);
});

run('다른 계정의 키면 팔지 않고 정지한 채 알린다', {}, async (w) => {
  await w.bought(['s1']);
  Object.assign(w.env, { UPBIT_ACCESS_KEY: 'OTHER-A', UPBIT_SECRET_KEY: 'OTHER-S' });
  await w.restart();
  await refuses(w, /계정의 키와 달라요/);
});

run('업비트 수량이 봇 기록보다 적으면 팔지 않고 정지한 채 알린다. 다른 종목은 파는 것을 이어 간다', {}, async (w) => {
  await w.bought();
  w.ex.coins.BTC = Math.floor(w.ex.coins.BTC / 2);
  await w.restart();
  await refuses(w, /업비트 잔고\(.*보다 적어요/);
  assert.deepEqual([w.st('s2').running, w.st('s2').sellOnly], [true, 'on']);
  assert.ok(w.restarts()[0].text.includes(SELL_ONLY));
});

run('서버 장부가 봇 기록과 다르면 팔지 않고 정지한 채 알린다', {}, async (w) => {
  await w.bought(['s1']);
  await w.off();
  const file = path.join(w.dir, 'positions.json');
  const d = JSON.parse(fs.readFileSync(file, 'utf8'));
  d.live.s1 -= 1000;
  fs.writeFileSync(file, JSON.stringify(d));
  await w.boot();
  await refuses(w, /서버 장부의 보유 수량/);
});

run('업비트가 답하지 않으면 확인될 때까지 팔지 않고, 그사이 닿은 손절은 확인되자마자 판다. 오래 걸리면 알린다', {}, async (w) => {
  await w.bought(['s1']);
  w.ex.down = true;
  await w.restart();
  await w.step(STOP);
  for (let i = 0; i < 5; i++) await w.step(TARGET, 20 * SEC);
  assert.deepEqual([w.st().sellOnly, w.st().running, w.ex.count('ask'), w.restarts().length], ['check', true, 0, 1]);
  assert.match(w.restarts()[0].text, /아직 팔지 않아요/);
  w.ex.down = false;
  await w.step(TARGET, MIN);
  await w.step(TARGET);
  assert.deepEqual([w.st().position, w.st().last.kind, w.ex.count('ask'), w.restarts().length], [null, 'stop', 1, 2]);
});

run('DRY_RUN: 이어 가도 업비트로 주문이 나가지 않는다. 실주문으로 바꿔 켜면 시험으로 산 기록을 비우고 팔지 않는다', { env: { DRY_RUN: 'true' }, ...OTHERS }, async (w) => {
  await w.bought(['s1']);
  await w.restart();
  await w.checked();
  assert.match(w.restarts()[0].text, /^\[실거래·DRY-RUN\]/);
  await w.step(STOP);
  assert.deepEqual([w.st().position, w.st().last.kind], [null, 'stop'], '흐름은 이어진다');
  await w.start(['s1']);
  await w.step(OPEN, D0 + DAY + 10 * SEC - w.ex.clock);
  await w.step(OPEN);
  await w.step(TARGET);
  assert.equal(w.st().position.dryRun, true);
  w.env.DRY_RUN = 'false';
  await w.restart();
  assert.equal(w.st().position, null);
  const { guard, perf, dailyPnl, dailyCount } = w.server.engine.manager.data.account;
  assert.deepEqual([guard.realized, perf.realized, dailyPnl.pnl, dailyCount.count, w.st().realizedPnl].map(Math.round), [0, 0, 0, 0, 0], '시험 손익은 실거래 한도에 남지 않는다');
  await w.checked();
  await w.step(STOP);
  await w.step(STOP, DAY);
  assert.deepEqual([w.st().sellOnly, w.ex.posts.length, w.ex.coins.BTC], ['on', 0, 1234567]);
});

run('실제로 산 코인을 들고 DRY_RUN=true로 켜면 판 것으로 적지 않고 멈춰 알린다', {}, async (w) => {
  await w.bought(['s1']);
  w.env.DRY_RUN = 'true';
  await w.restart();
  await refuses(w, /시험 모드/);
});

run('돈: 원화가 몫보다 모자라면 수수료까지 있는 만큼만 사고, 6,000원이 안 되면 사지 않는다', { krw: 200000 }, async (w) => {
  await w.live();
  // 두 몫에서 반씩 빠지므로 단타 몫에 남는 돈은 90,000.7원의 반이다
  w.ex.krw = 180001.4;
  await w.step(TARGET);
  assert.deepEqual([w.ex.posts[0].price, w.ex.krw >= 90000 && w.ex.krw < 90002], ['89955', true]);
  w.ex.prices['KRW-ETH'] = TARGET;
  // 앞 매수가 잔고에 다 보일 때까지 기다렸다가 정한다
  for (let i = 0; i < 6; i++) await w.step(undefined, 5000);
  assert.deepEqual([w.ex.count('bid'), w.st('s2').day.why], [1, 'poor']);
});

run('돈: 총자산이 20만 원을 넘어도 서버 한도 10만 원까지만 산다', { krw: 1000000 }, async (w) => {
  await w.bought();
  assert.equal(w.ex.posts[0].price, '100000');
});

run('매도가 닿지 않은 채 업비트가 한참 답하지 않아도, 돌아오면 재시작 없이 판다', OTHERS, async (w) => {
  await w.bought(['s1']);
  w.ex.fault = () => 'dropped';
  w.ex.down = false;
  const sold = w.step(OPEN, D0 + DAY + 4 * SEC - w.ex.clock);
  for (let i = 0; i < 400 && !w.ex.count('ask'); i++) await sleep(5);
  w.ex.down = true; // 서버가 결과를 확인하다 포기할 때까지
  await sold;
  await sleep(100);
  await w.step(OPEN, 6 * MIN);
  assert.equal(w.kakao.filter((k) => /팔지 못했어요/.test(k.text)).length, 1, '오래 못 팔면 알린다');
  await w.step(OPEN, 20 * SEC);
  Object.assign(w.ex, { fault: null, down: false });
  for (let i = 0; i < 6; i++) await w.step(OPEN, 30 * SEC);
  assert.deepEqual([w.st().position, w.st().last.kind, w.ex.count('ask'), w.ex.coins.BTC], [null, 'day', 2, 1234567]);
});

run('잔고 답이 비어 와도 보유 기록을 지우거나 멈추지 않는다. 체결 목록이 비어 와도 산 가격을 0원으로 적지 않는다', {}, async (w) => {
  const real = w.ex.handle;
  w.ex.handle = (m, u, b) => {
    const r = real(m, u, b);
    if (w.cut && u.pathname === '/v1/accounts') return { status: 200, body: null };
    if (w.bare && u.pathname === '/v1/order' && r.status === 200) return { status: 200, body: { ...r.body, trades: [] } };
    return r;
  };
  await w.live(['s1']);
  w.bare = true;
  await w.step(TARGET);
  for (let i = 0; i < 3; i++) await w.step(TARGET, 31 * SEC);
  w.bare = false;
  assert.ok(w.st().position.avgPrice > 0.99 * TARGET);
  w.cut = true;
  await w.step(STOP);
  assert.deepEqual([w.st().running, !!w.st().position, w.ex.count('ask')], [true, true, 0]);
  w.cut = false;
  await w.step(STOP, 10 * SEC);
  assert.deepEqual([w.st().position, w.ex.count('ask')], [null, 1]);
});

run('키에 주문조회 권한이 없으면 실거래를 시작하지 않는다(사고 나서 체결을 확인할 수 없다)', {}, async (w) => {
  const real = w.ex.handle;
  w.ex.handle = (m, u, b) => (m === 'GET' && u.pathname.startsWith('/v1/order') ? { status: 403, body: { error: { name: 'out_of_scope', message: 'x' } } } : real(m, u, b));
  await w.boot();
  await w.call('POST', '/api/engine/import', { mode: 'live', settings2: defaultSettings2(), confirmPhrase: PHRASE });
  await w.step();
  const [r] = (await w.start(['s1'])).body.results;
  assert.deepEqual([r.ok, w.st().running], [false, false]);
  assert.match(r.error, /주문조회/);
});

run('파는 것만 하는 중 일부만 팔리면 나머지도 판다', OTHERS, async (w) => {
  await w.bought(['s1']);
  await w.restart();
  await w.checked();
  w.ex.fault = () => 0.5;
  await w.step(STOP);
  w.ex.fault = null;
  assert.ok(w.st().position);
  await w.step(TARGET, 10 * SEC);
  assert.deepEqual([w.st().position, w.ex.count('ask'), w.ex.coins.BTC], [null, 2, 1234567]);
});
});

// ---------- 엔진 ----------
function held() {
  const broker = fakeLive();
  broker.ledger = async () => ({ dryRun: false, pending: false, qty: broker.coins.BTC?.qty || 0 });
  return { broker, c: bench({ mode: 'live', broker, markets: [BTC] }) };
}

test('다시 사기에 실패해도 파는 것은 멈추지 않는다. 시작하는 사이 [모두 정지]를 누르면 멈춘 채로 있다', async () => {
  const { broker, c } = held();
  await c.start();
  await c.tick(104000);
  c.reopen();
  c.m.resumeSelling(c.m.restored);
  for (let i = 0; i < 3; i++) await c.beat();
  assert.equal(c.st().sellOnly, 'on');
  c.st().pendingOrder = { side: 'sell', market: BTC, at: c.now, qty: 1, price: 104000, coinBefore: 1 };
  await assert.rejects(c.m.start('s1'), /확인하는 중/);
  assert.deepEqual([c.e().running, c.st().sellOnly, c.st().error], [true, 'on', null]);
  c.st().pendingOrder = null;
  let go;
  broker.getChance = () => new Promise((r) => { go = () => r({ bidFee: 0.0005 }); });
  const starting = c.m.startAll(['s1']);
  while (!go) await new Promise((r) => setTimeout(r, 1));
  await c.m.emergencyStop();
  go();
  assert.equal((await starting)[0].ok, false);
  assert.deepEqual([c.e().running, c.st().sellOnly], [false, '']);
  await c.tick(90000);
  assert.equal(broker.count('sell'), 0);
});

test('시세가 끊겨 9시 매도를 못 하면 5분 뒤 한 번 알리고, 시세가 돌아오면 바로 판다', async () => {
  const { broker, c } = held();
  await c.start();
  await c.tick(104000);
  await c.go(D0 + DAY - 40 * SEC);
  for (let i = 0; i < 40; i++) await c.beat(20 * SEC, { quiet: [BTC] });
  assert.deepEqual([c.notices('sell-fail').length, broker.count('sell')], [1, 0]);
  assert.match(c.notices('sell-fail')[0].msg, /시세/);
  await c.beat();
  assert.deepEqual([c.pos(), broker.count('sell')], [null, 1]);
});

test('카드와 아침 요약: 파는 것만 하는 중', () => {
  const day = { day: D0, status: 'ready', target: 104000 };
  const position = { market: BTC, qty: 1, avgPrice: 104000, cost: 104052, enteredAt: T0 };
  const card = (state) => cardView({ state: { day, ...state }, now: T0 + HOUR, price: 104000, running: true });
  assert.equal([card({ sellOnly: 'on' }).big, ...card({ sellOnly: 'on' }).small].join(' · '), '파는 것만 하고 있어요 · 다시 사려면 [시작]을 누르세요');
  assert.match(card({ sellOnly: 'on', position }).small.join(' · '), /손절가 .*파는 것만 하고 있어요 · 다시 사려면 \[시작\]을 누르세요$/);
  assert.equal(card({ sellOnly: 'check', position }).big, '산 수량을 확인하는 중');
  const text = formatDailyText({ mode: 'live', markets: [{ market: BTC, running: true, sell_only: true, day }], trades: [], total: {} }, { now: T0 });
  assert.match(text, /파는 것만 해요[\s\S]*BTC 어제 안 삼 · 파는 것만/);
});
