// 시험 도우미: 진짜 서버 엔진·주문 API·서버 장부 전체를 가짜 업비트와 가짜 시계 위에서 돌린다. 소켓 없이 요청 처리 함수를 바로 부른다(네트워크 없음)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createApp, loadConfig } from '../server/server.js';
import { defaultSettings2, SLOTS } from '../lib/slots.js';
import { fakeExchange } from './fake-exchange.js';
import { SEC, DAY, D0, T0, BTC, ETH } from './helpers.js';

export { SEC, MIN, HOUR, DAY, D0, T0, BTC, ETH } from './helpers.js';
export const PHRASE = '실거래 시작';
export const ALL = SLOTS.map((s) => s.id);
const PORT = 8787;

/** fetch처럼 부르면 서버의 요청 처리 함수를 바로 돌려 답을 받는다 */
export function direct(server, headersOf = () => ({})) {
  return (url, opt = {}) => new Promise((resolve) => {
    const u = new URL(url, `http://127.0.0.1:${PORT}`);
    const req = new EventEmitter();
    Object.assign(req, { method: opt.method || 'GET', url: u.pathname + u.search, socket: { remoteAddress: '127.0.0.1' }, resume() {}, destroy() {} });
    req.headers = Object.fromEntries(Object.entries({ host: `127.0.0.1:${PORT}`, ...headersOf(), ...(opt.body ? { 'content-length': String(Buffer.byteLength(opt.body)) } : {}), ...(opt.headers || {}) }).map(([k, v]) => [k.toLowerCase(), v]));
    // 본문은 처리 함수가 읽기 시작할 때 준다
    const on = req.on.bind(req);
    req.on = (name, fn) => {
      on(name, fn);
      if (name === 'end') queueMicrotask(() => { if (opt.body) req.emit('data', Buffer.from(opt.body)); req.emit('end'); });
      return req;
    };
    const res = new EventEmitter();
    Object.assign(res, { statusCode: 200, headersSent: false, setHeader() {}, getHeader() {}, writeHead(s) { res.statusCode = s; res.headersSent = true; return res; } });
    res.end = (data) => {
      const status = res.statusCode;
      resolve({ ok: status < 400, status, json: async () => JSON.parse(String(data)) });
    };
    server.emit('request', req, res);
  });
}

/** 규칙 시험용 하루 봉: 과거 60일과 오늘. closes(마지막이 어제 종가)를 주면 끝부분을 그 값으로 바꾼다 */
export function flatDays(clock, price, { closes = [], n = 60, base = price } = {}) {
  const day = Math.floor(clock / DAY) * DAY;
  const list = Array.from({ length: n }, (_, i) => {
    const c = closes[closes.length - n + i] ?? base;
    return { t: day - (n - i) * DAY, o: c, h: c * 1.01, l: c * 0.99, c };
  });
  list.push({ t: day, o: price, h: price, l: price, c: price });
  return list.map((d, i) => ({ ...d, ...(i ? { prev: list[i - 1].c } : {}) }));
}

/**
 * w.ex 가짜 업비트, w.m 매니저, w.step(prices, ms) 시간을 보내고 시세를 준 뒤 1초 주기 일 한 번, w.crash() 디스크에 있는 것만 남기고 다시 켬
 * over: 추세가 사는 하루 봉(upDays)을 쓰고 그 날들을 바꾼다
 * @param {{krw?:number, coins?:object, clock?:number, days?:Function, feeRate?:number, env?:object, prices?:object}} o
 */
export async function world({ krw = 400000, coins = {}, clock = T0, over = null, days = null, feeRate = 0.0005, env = {}, prices = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'upbit-05-world-'));
  const w = { n: 0, dir: path.join(root, '0'), kakao: [], logs: [], server: null, env: { UPBIT_ACCESS_KEY: 'FAKE-A', UPBIT_SECRET_KEY: 'FAKE-S', DRY_RUN: 'false', ...env } };
  w.over = over;
  const up = over && upDays(over);
  w.ex = fakeExchange({ clock, krw, coins, feeRate, days: days || (up ? (market, at) => up(market, at, w.ex.prices) : (market, at) => flatDays(at, w.ex.prices[market])) });
  Object.assign(w.ex.prices, prices);
  w.boot = async () => {
    const config = loadConfig({ PORT: String(PORT), LOCAL_TOKEN: 'tok', MAX_ORDER_KRW: '100000', ...w.env }, { processEnv: {} });
    let server = null;
    // 갑자기 꺼진 서버가 하던 일은 업비트에 닿지 않는다
    const net = async (...a) => { if (w.server && w.server !== server) throw new Error('꺼짐'); return w.ex.fetch(...a); };
    server = createApp(config, {
      fetchImpl: net, publicFetch: w.ex.fetch, WebSocketImpl: null, engineTickMs: 0, enginePollMs: 1e9, log: () => {}, now: () => w.ex.clock,
      sleep: () => new Promise((r) => setImmediate(r)), pollMs: 0, pollMax: 3,
      ordersFetch: (url, opt) => direct(server)(url, opt), orderPoll: { pollMs: 0, pollMax: 3, sleep: () => Promise.resolve() },
      ledgerFile: path.join(w.dir, 'positions.json'), envFile: path.join(w.dir, '.env'),
      kakaoImpl: { configured: true, send: async (p) => { w.kakao.push(p); return { ok: true }; } }
    });
    w.server = server;
    const request = direct(server, () => ({ 'x-local-token': 'tok', 'content-type': 'application/json' }));
    w.call = async (method, p, body) => {
      const r = await request(p, { method, body: body ? JSON.stringify(body) : undefined });
      return { status: r.status, body: await r.json() };
    };
    server.checkAccountAtStart();
    server.confirmPending().catch(() => {});
    w.booted = await server.engine.boot();
    w.watch();
  };
  w.watch = () => { w.m?.addEventListener('log', (e) => w.logs.push(e.detail)); };
  Object.defineProperty(w, 'm', { get: () => w.server?.engine.manager });
  w.e = (id) => w.m.get(id);
  w.st = (id) => w.e(id).state;
  w.qty = (id) => w.e(id).botQty;
  w.cash = (part) => w.m.parts[part].cash;
  /** 하던 일이 끝날 때까지 */
  w.idle = async () => {
    for (let calm = 0, i = 0; w.m && i < 5000 && calm < 2; i++) {
      // 하루 봉은 요청 줄(초당 횟수 제한)을 진짜 시간으로 기다린다
      await new Promise((r) => (i < 50 ? setImmediate(r) : setTimeout(r, 2)));
      if (!w.m) return;
      calm = w.m.settling || [...w.m.engines.values()].some((e) => e.busy || e.refreshing || e.resuming || e.sending) ? 0 : calm + 1;
      if (calm) await w.m.lock(() => {});
    }
  };
  w.quote = () => {
    for (const [market, price] of Object.entries(w.ex.prices)) if (w.m.quotes.note({ market, price, sentAt: w.ex.clock })) w.m.onPrice(market);
  };
  w.step = async (prices = {}, ms = SEC) => {
    w.ex.clock += ms;
    Object.assign(w.ex.prices, prices);
    w.quote();
    w.server.engine.tick();
    await w.idle();
  };
  /** at까지 끊김 없이 */
  w.go = async (at, prices = {}, every = 20 * SEC) => {
    while (w.ex.clock < at) await w.step(prices, Math.min(every, at - w.ex.clock));
  };
  /** 시세 없이 한 번에 at까지 건너뛴다 */
  w.jump = (at, prices = {}) => w.step(prices, at - w.ex.clock);
  w.close = () => w.server.engine.shutdown();
  /** 정상 종료 뒤 다시 켬 */
  w.restart = async ({ later = SEC } = {}) => {
    w.close();
    w.ex.clock += later;
    await w.boot();
  };
  /** 갑자기 꺼짐: 지금 디스크에 있는 것만 남긴다 */
  w.crash = async ({ later = SEC } = {}) => {
    const old = w.server?.engine.shutdown ? w.die() : w.dead;
    w.dead = null;
    w.ex.clock += later;
    await w.boot();
    old.engine.shutdown();
  };
  /** 바로 지금 꺼진다: 그 뒤 옛 서버가 하는 일은 디스크에도 업비트에도 남지 않는다. crash()로 다시 켠다 */
  w.die = () => {
    const next = path.join(root, String(w.n += 1));
    fs.cpSync(w.dir, next, { recursive: true });
    w.dir = next;
    w.dead = w.server;
    w.server = { engine: {} };
    return w.dead;
  };
  /** 다시 켜진 뒤 확인이 끝날 때까지 */
  w.checked = async () => {
    for (let i = 0; i < 20 && [...w.m.engines.values()].some((e) => e.state.sellOnly === 'check'); i++) await w.step({}, 10 * SEC);
  };
  w.start = async (ids = ALL) => {
    const r = await w.call('POST', '/api/engine/start', { ids, confirmPhrase: PHRASE });
    await w.idle();
    return r;
  };
  /** 실거래로 켜서 시작한다 */
  w.live = async (ids = ALL, settings = {}) => {
    await w.boot();
    const settings2 = { ...defaultSettings2(), notify: { on: true, paper: true, alerts: true, daily: false }, ...settings };
    const r = await w.call('POST', '/api/engine/import', { mode: 'live', settings2, confirmPhrase: PHRASE });
    if (r.status !== 200) throw new Error(JSON.stringify(r.body));
    w.watch();
    await w.step();
    const s = await w.start(ids);
    if (!s.body.results?.every((x) => x.ok)) throw new Error(JSON.stringify(s.body));
    await w.step();
  };
  w.ledger = async () => (await w.call('GET', '/api/positions')).body;
  w.notices = (type) => w.logs.filter((l) => l.notice === type);
  w.fills = (kind) => w.logs.filter((l) => l.kind === kind);
  w.end = () => { w.close(); fs.rmSync(root, { recursive: true, force: true }); };
  return w;
}

/** world 하나를 만들어 돌리고 치운다 */
export const inWorld = (opts, fn) => async () => {
  const w = await world(opts);
  try {
    await fn(w);
  } finally {
    w.end();
  }
};
export const MARKETS = [BTC, ETH];

// ---------- 두 몫이 함께 사는 날 ----------
export const P0 = 1e8;
/** 추세 봇이 사는 하루 봉이고 단타도 살 수 있는 날이다: 50일 평균 9,200만, 10일 평균과 어제 종가 1억, 목표가 1억 120만 */
export const UP_TARGET = P0 + 0.6 * 0.02 * P0;
export const UP_STOP = P0 * 1.012 * 0.95 - 1;
/** over[시작 시각 또는 '종목|시작 시각'] = { o, h, l, c }로 끝난 날의 봉을 바꾼다. drop(market, at)이 참이면 봉 조회가 실패한다 */
export const upDays = (over = {}) => (market, at, prices) => {
  const day = Math.floor(at / DAY) * DAY;
  const list = Array.from({ length: 61 }, (_, i) => {
    const t = day - (60 - i) * DAY;
    const c = t >= D0 - 10 * DAY ? P0 : 0.9 * P0;
    return { t, o: c, h: c * 1.01, l: c * 0.99, c, ...(i < 60 ? over[t] : {}), ...(i < 60 ? over[`${market}|${t}`] : {}) };
  });
  Object.assign(list[60], { o: P0, h: Math.max(P0, prices?.[market] || 0), l: P0, c: P0 }, over[`today|${day}`]);
  return list.map((d, i) => ({ ...d, ...(i ? { prev: list[i - 1].c } : {}) }));
};
/** 오전 9시 5초에 시작해 추세 둘이 사고, 이어 단타도 목표가에서 산 세계. swing: 단타로 살 종목 */
export const bothHold = async (w, { ids = ALL, swing = [BTC, ETH] } = {}) => {
  await w.live(ids);
  await w.go(w.ex.clock + 20 * SEC, {}, 5 * SEC);
  for (const m of swing) await w.step({ [m]: UP_TARGET });
  for (const m of swing) await w.step({ [m]: P0 });
};
/** 두 몫이 같은 코인을 든 세계에서 시작하는 시험 */
export const both = (fn, { over = {}, hold = {}, ...opts } = {}) => inWorld({ clock: D0 + 5 * SEC, days: null, ...opts, over }, async (w) => {
  await bothHold(w, hold);
  await fn(w);
});

/** 업비트 = 두 몫의 기록 = 서버 장부. mine: 봇과 상관없는 사용자의 코인, short: 일부러 빼돌린 수량 */
export async function same(w, msg = '', { mine = {}, cash = true } = {}) {
  const book = (await w.ledger()).live;
  for (const [coin, a, b] of [['BTC', 's1', 't1'], ['ETH', 's2', 't2']]) {
    const real = (w.ex.coins[coin] || 0) - Math.round((mine[coin] || 0) * 1e8);
    assert.equal(Math.round((w.qty(a) + w.qty(b)) * 1e8), real, `${msg} ${coin} 수량`);
  }
  for (const id of ALL) {
    assert.equal(Number(book[id] || 0), w.qty(id), `${msg} ${id} 서버 장부`);
    assert.ok(w.qty(id) >= 0);
  }
  assert.ok(w.cash('swing') >= 0 && w.cash('trend') >= 0, `${msg} 음수 없음`);
  if (cash) assert.ok(Math.abs(w.cash('swing') + w.cash('trend') - w.ex.krw) < 0.01, `${msg} 현금 ${w.cash('swing')} + ${w.cash('trend')} ≠ ${w.ex.krw}`);
}
/** 화면의 [매도]: 지금 본 매매 번호를 함께 보낸다 */
export const press = (w, id, o = {}) => w.call('POST', '/api/engine/sell', { id, mode: 'live', tradeNo: w.st(id).tradeNo, ...o });
/** 사용자가 업비트 앱에서 직접 판 것 */
export function userSells(w, coin, qty) {
  const u = Math.round(qty * 1e8);
  w.ex.coins[coin] -= u;
  w.ex.krw += (u / 1e8) * w.ex.prices[`KRW-${coin}`] * 0.9995;
}
/** at의 9시가 30일째가 되게 첫날을 당긴다 */
export function day30(w, at) {
  const day = at - 30 * DAY;
  Object.assign(w.m.data.account.split, { startDay: day, lastDay: day, due: false });
}
