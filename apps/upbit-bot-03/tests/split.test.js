// 03호 분리(이름·저장소), 종목당 총 한도(서버), 하루 요약 파일과 올리기 스크립트. 가짜 업비트만 쓴다
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createStore } from '../lib/store.js';
import { createApp, loadConfig } from '../server/server.js';
import { COOKIE_NAME } from '../server/devices.js';
import { buildReport, reportDue, writeReport, REPORT_KEEP } from '../server/report.js';
import { defaultSettings2, defaultSlot, freshAccountState } from '../lib/slots.js';
import { pairSettings } from './helpers.js';
import { makeDays, makeBars } from './helpers.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'upbit-bot-03-split-'));
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** 가짜 업비트. hold를 켜면 주문 응답을 release()까지 붙잡는다 */
function fakeUpbit() {
  const st = { n: 0, price: 1e8, orders: new Map(), hold: null, posts: 0 };
  const json = (status, body) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => body });
  st.fetch = async (url, opt = {}) => {
    const u = new URL(url);
    if (u.pathname === '/v1/ticker') return json(200, [{ market: 'KRW-BTC', trade_price: st.price, signed_change_rate: 0, acc_trade_price_24h: 1 }]);
    if (u.pathname.startsWith('/v1/candles/')) {
      const now = Date.now();
      return json(200, (u.pathname.endsWith('/days') ? makeDays(now, { price: 1e8 }) : makeBars(now, { price: 1e8, rise: true })).reverse()
        .map((c) => ({ candle_date_time_utc: new Date(c.t).toISOString().slice(0, 19), opening_price: c.o, high_price: c.h, low_price: c.l, trade_price: c.c, candle_acc_trade_volume: 1 })));
    }
    if (u.pathname === '/v1/market/all') return json(200, [{ market: 'KRW-BTC', korean_name: '비트코인', english_name: 'Bitcoin' }]);
    if (u.pathname === '/v1/accounts') return json(200, [{ currency: 'KRW', balance: '1000000', locked: '0', avg_buy_price: '0' }]);
    if (u.pathname === '/v1/orders/chance') return json(200, { bid_fee: '0.0005', ask_fee: '0.0005', market: { bid: { min_total: '5000' } } });
    if (u.pathname === '/v1/orders' && opt.method === 'POST') {
      st.posts += 1;
      if (st.hold) await st.hold;
      const b = JSON.parse(opt.body);
      const uuid = `00000000-0000-0000-0000-${String(++st.n).padStart(12, '0')}`;
      const vol = b.side === 'bid' ? Number(b.price) / st.price : Number(b.volume);
      const funds = vol * st.price;
      st.orders.set(uuid, { uuid, side: b.side, state: 'done', executed_volume: vol.toFixed(8), paid_fee: String(funds * 0.0005), trades: [{ funds: String(funds), volume: vol.toFixed(8) }] });
      return json(201, { uuid, side: b.side, state: 'wait' });
    }
    if (u.pathname === '/v1/order') {
      const o = st.orders.get(u.searchParams.get('uuid'));
      return o ? json(200, o) : json(404, { error: { name: 'order_not_found' } });
    }
    return json(404, { error: { name: 'not_found' } });
  };
  return st;
}

const SECRETS = { access: 'FAKE-ACCESS-0001', secret: 'FAKE-SECRET-0002', token: 'split-local-token' };
async function boot({ dir = tmp(), upbit = fakeUpbit(), env = {} } = {}) {
  const port = await freePort();
  const config = loadConfig({
    PORT: String(port), DRY_RUN: 'false', UPBIT_ACCESS_KEY: SECRETS.access, UPBIT_SECRET_KEY: SECRETS.secret,
    LOCAL_TOKEN: SECRETS.token, MAX_ORDER_KRW: '50000', MAX_MARKET_KRW: '60000', DAILY_MAX_ORDERS: '20', ALLOWED_MARKETS: 'KRW-BTC', ...env
  });
  const server = createApp(config, {
    fetchImpl: upbit.fetch, publicFetch: upbit.fetch, WebSocketImpl: null, engineTickMs: 0, log: () => {},
    ledgerFile: path.join(dir, 'data', 'positions.json'), pollMs: 1, pollMax: 5
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  let seq = 0;
  const call = async (method, p, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { 'X-Local-Token': SECRETS.token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, headers: r.headers, body: await r.json() };
  };
  return {
    server, upbit, dir, call,
    buy: (krw) => call('POST', '/api/orders', { market: 'KRW-BTC', side: 'bid', ord_type: 'price', price: String(krw), identifier: `b-${seq += 1}` }),
    sell: (vol) => call('POST', '/api/orders', { market: 'KRW-BTC', side: 'ask', ord_type: 'market', volume: String(vol), identifier: `s-${seq += 1}` }),
    settle: () => new Promise((r) => setTimeout(r, 60)),
    close: async (keep = false) => {
      await new Promise((r) => setTimeout(r, 30));
      await new Promise((r) => server.close(r));
      if (!keep) fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

// ---------- 이름 분리 ----------
test('이름 분리: 쿠키·주문 식별자·앱 id·카톡 머리말이 01·02호와 다르고, 01·02호 이름이 코드에 남지 않는다', async () => {
  assert.equal(COOKIE_NAME, '__Host-ubdev03');
  const mf = JSON.parse(read('manifest.webmanifest'));
  assert.match(mf.id, /upbit-bot-03/);
  assert.equal(mf.short_name, '봇 03호');
  assert.equal(mf.theme_color, '#6d3fc0', '02호(청록)와 다른 색');
  assert.ok(!/#0f766e/i.test(read('index.html') + read('style.css')));
  assert.match(read('main.js'), /'upbit-bot-03-engine'/, '탭 잠금');
  assert.match(read('ui/remote.js'), /'X-[A-Za-z-]+': 'upbit-bot-03'|upbit-bot-03/);
  assert.match(read('server/kakao.js'), /\[03호\]/);
  for (const f of ['package.json', 'server/package.json']) assert.deepEqual([JSON.parse(read(f)).name, JSON.parse(read(f)).version].map((x) => /upbit-bot-03|0\.6\.0/.test(x)), [true, true], f);
  const files = ['main.js', 'index.html', ...['lib', 'ui', 'server'].flatMap((d) => fs.readdirSync(path.join(root, d)).filter((f) => f.endsWith('.js')).map((f) => `${d}/${f}`))];
  for (const f of files) {
    const src = read(f);
    for (const re of [/upbit-bot(?!-03)[-:'"/]/, /__Host-ubdev(?!03)/, /upbitbot(?!03)/i, /\[업비트 봇\]/, /0[12]호\]/, /#0f766e/i]) assert.ok(!re.test(src), `${f}: ${re}`);
  }
  const t = await boot();
  try {
    const h = await t.call('GET', '/health');
    assert.equal(h.body.app, 'upbit-bot-03');
    assert.equal(h.body.version, '0.6.0');
  } finally {
    await t.close();
  }
});

test('기본값은 시험 모드: .env.example은 DRY_RUN=true이고 .env·data는 저장소에 올리지 않는다', () => {
  assert.match(read('server/.env.example'), /^DRY_RUN=true$/m);
  assert.match(read('server/.env.example'), /^MAX_MARKET_KRW=500000$/m);
  const ig = read('server/.gitignore').split('\n').map((x) => x.trim());
  assert.ok(ig.includes('.env') && ig.includes('data/'));
});

test('서비스 파일: 01·02호와 한 번에 하나만 켜지고, 시험 모드를 덮는 환경값이나 다른 봇의 .env를 넣지 않는다', () => {
  const lines = read('server/upbit-bot-03.service').split('\n').filter((l) => l && !l.startsWith('#'));
  const val = (k) => lines.filter((l) => l.startsWith(`${k}=`)).map((l) => l.slice(k.length + 1)).join(' ');
  assert.equal(val('Conflicts'), 'upbit-bot.service upbit-bot-02.service');
  for (const u of ['upbit-bot.service', 'upbit-bot-02.service']) assert.ok(val('After').split(' ').includes(u), u);
  assert.match(val('WorkingDirectory'), /apps\/upbit-bot-03\/server$/);
  assert.equal(val('Environment') + val('EnvironmentFile'), '');
  assert.match(read('server/.env.example'), /^PORT=8787$/m, '포트가 같아 함께 돌 수 없다');
});

test('이중 저장소: 같은 브라우저 저장소에 01·02호 값이 있어도 읽지도 지우지도 않는다', () => {
  const others = [['upbit-bot:v1:settings2', '{"version":2}'], ['upbit-bot:token', 'one'], ['upbit-bot-02:v1:settings2', '{"version":2}'], ['upbit-bot-02:token', 'two']];
  const m = new Map(others);
  const storage = {
    get length() { return m.size; }, key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k)
  };
  const st = createStore({ storage });
  assert.equal(st.get('settings2'), null);
  st.set('settings2', { a: 1 });
  assert.equal(m.get('upbit-bot:v1:settings2'), '{"version":2}');
  assert.equal(m.get('upbit-bot-03:v1:settings2'), '{"a":1}');
  st.clearAll();
  assert.deepEqual([...m], others);
});

test('01·02호 설정(모르는 전략)은 서버로 옮길 수 없다', async () => {
  const t = await boot();
  try {
    for (const sid of ['dip', 'hybrid', 'trend', 'pullback']) {
      const s = defaultSettings2();
      s.slots[0].strategyId = sid;
      const r = await t.call('POST', '/api/engine/import', { mode: 'paper', settings2: s });
      assert.equal(r.status, 400);
      assert.match(r.body.message, /알 수 없는 전략/);
    }
    assert.equal(t.server.engine.owner, 'none');
  } finally {
    await t.close();
  }
});

// ---------- 종목당 총 한도 ----------
test('종목당 총 한도(서버): 산 돈을 합쳐 60,000원을 넘는 매수는 거부, 팔면 그만큼 다시 살 수 있고, 다시 켜도 기억한다', async () => {
  const dir = tmp();
  const a = await boot({ dir });
  assert.equal((await a.buy(29000)).status, 200);
  await a.settle();
  assert.equal((await a.buy(29000)).status, 200);
  await a.settle();
  const over = await a.buy(5000);
  assert.equal(over.body.code, 'over_market_budget');
  assert.equal(a.upbit.posts, 2, '업비트로 나가지 않음');
  await a.close(true);

  const b = await boot({ dir });
  try {
    assert.equal((await b.buy(5000)).body.code, 'over_market_budget');
    assert.equal((await b.sell(0.00029)).status, 200, '파는 것은 막지 않음');
    await b.settle();
    assert.equal((await b.buy(29000)).status, 200);
  } finally {
    await b.close();
  }
});

test('종목당 총 한도(서버): 동시에 들어온 매수도 합쳐서 본다', async () => {
  const t = await boot();
  try {
    let release;
    t.upbit.hold = new Promise((r) => { release = r; });
    const first = t.buy(35000);
    while (!t.upbit.posts) await new Promise((r) => setTimeout(r, 2));
    const second = t.buy(30000);
    const early = await Promise.race([second, new Promise((r) => setTimeout(() => r(null), 100))]);
    release();
    assert.equal((await first).status, 200);
    const r2 = early || await second;
    assert.notEqual(r2.status, 200);
    assert.equal(t.upbit.posts, 1);
  } finally {
    await t.close();
  }
});

test('실거래 시작: 화면 설정이 서버 한도보다 크면 시작하지 않고 이유를 알린다', async () => {
  const t = await boot({ env: { MAX_ORDER_KRW: '300000' } });
  try {
    const s = pairSettings();
    s.slots[0].budgetMode = 'fixed';
    s.slots[0].params.infinite.budgetKrw = 210000;
    s.slots[0].safety.maxOrderLive = 300000;
    await t.call('POST', '/api/engine/import', { mode: 'live', settings2: s });
    const r = await t.call('POST', '/api/engine/start', { ids: ['s1'], confirmPhrase: '실거래 시작' });
    assert.match(r.body.results[0].error, /MAX_MARKET_KRW/);
    assert.equal(t.server.engine.runningLive, false);
  } finally {
    await t.close();
  }
});

// ---------- 하루 요약 ----------
const NOW = Date.UTC(2026, 11, 20, 21, 0, 0); // 12-21 06:00 KST
const LEAKS = [/access|secret|token|bearer/i, /\d{1,3}(\.\d{1,3}){3}/, /@/, /https?:/, /ts\.net/, /eyJ/];

test('요약: 정한 항목만 담고, 오류 문장·설정에 섞인 키·토큰·주소·IP는 나오지 않는다', () => {
  const slot = { ...defaultSlot('s1', 'KRW-BTC'), note: 'secret=abc' };
  const bad = 'token eyJhbGciOi 10.0.0.1 https://pc.tail1.ts.net me@example.com';
  const acc = freshAccountState();
  Object.assign(acc.perf, { realized: 500, maxDrawdown: 1200 });
  const r = buildReport({
    mode: 'live', version: '0.6.0', now: NOW, slots: [slot], prices: { 'KRW-BTC': 1.1e8 }, account: acc, maxLossPct: 10,
    states: { s1: { running: false, error: bad, realizedPnl: 500, cycle: { no: 3, budget: 250000, unit: 6250, splits: 40, lastBar: 0 }, signal: { on: true, since: NOW - 1000, day: 0, note: bad }, position: { qty: 0.0002, cost: 20010, buys: 2, enteredAt: NOW - 1000, uuid: bad }, pendingOrder: { uuid: bad } } },
    logs: [
      { at: NOW - 5000, kind: 'sell', market: 'KRW-BTC', price: 1e8, qty: 0.0001, krw: 10000, fee: 5, pnl: 90, pnlPct: 0.009, msg: '매도 체결 (익절)', extra: bad },
      { at: NOW - 5000, kind: 'error', market: 'KRW-BTC', msg: bad },
      { at: NOW - 9 * 86400000, kind: 'buy', market: 'KRW-BTC', price: 1, qty: 1, krw: 1, fee: 0, msg: '옛 매수' }
    ]
  });
  const text = JSON.stringify(r);
  for (const re of LEAKS) assert.ok(!re.test(text), String(re));
  assert.equal(r.total.unrealized, 1990);
  assert.equal(r.total.pnl, 2490);
  assert.equal(r.total.maxDrawdown, 1200);
  assert.equal(r.markets[0].holding.buys, 2);
  assert.equal(r.markets[0].stopped_by_error, true);
  assert.deepEqual(r.trades.map((x) => [x.side, x.reason, x.pnl]), [['sell', '익절', 90]]);
  assert.equal(r.errorCount, 1);
});

test('요약: 06시(KST)부터 하루 한 번, 60개까지만 남긴다', () => {
  const dir = tmp();
  try {
    assert.equal(reportDue(dir, NOW - 1000), false);
    assert.equal(reportDue(dir, NOW), true);
    for (let i = 0; i < REPORT_KEEP + 3; i++) writeReport(dir, { i }, NOW + i * 86400000);
    assert.equal(reportDue(dir, NOW + (REPORT_KEEP + 2) * 86400000), false);
    const names = fs.readdirSync(dir).filter((n) => n.startsWith('report-'));
    assert.equal(names.length, REPORT_KEEP);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'latest.json'), 'utf8')).i, REPORT_KEEP + 2);
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'latest.json')).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('요약: 실거래로 도는 서버가 만든 실제 요약에도 키·토큰·주소가 없다', async () => {
  const t = await boot();
  try {
    await t.call('POST', '/api/engine/import', { mode: 'live', settings2: pairSettings(), confirmPhrase: '실거래 시작' });
    const m = t.server.engine.manager;
    await t.server.engine.client.getTickers(['KRW-BTC']);
    m.getPrice = () => 1e8;
    m.get('s1').getPrice = () => 1e8;
    const r = await m.manualBuy('s1', { krw: 19000 });
    assert.equal(r.ok, true, r.error);
    const rep = t.server.engine.report();
    const text = JSON.stringify(rep);
    assert.equal(rep.markets[0].holding.buys, 1);
    assert.equal(rep.trades.length, 1);
    for (const v of [...Object.values(SECRETS), t.server.engine.engineKey]) assert.ok(!text.includes(v));
    for (const re of LEAKS) assert.ok(!re.test(text), String(re));
  } finally {
    await t.close();
  }
});

test('push-report.sh: 설정이 없거나 on이 아니면 아무것도 하지 않고, my-blog·키 없음·이상한 글자는 네트워크 전에 멈춘다', { skip: process.platform === 'win32' }, () => {
  const dir = tmp();
  const bin = path.join(dir, 'bin');
  const mark = path.join(dir, 'called');
  fs.mkdirSync(bin);
  // git·curl·ssh를 부르면 표시를 남기는 가짜(실제 네트워크 없음). curl은 '공개 저장소'(200)로 답한다
  for (const n of ['git', 'ssh', 'curl']) fs.writeFileSync(path.join(bin, n), `#!/bin/sh\necho ${n} >> '${mark}'\n${n === 'curl' ? 'printf 200' : ''}\n`, { mode: 0o755 });
  const run = () => spawnSync('bash', [path.join(root, 'tools/push-report.sh')], { env: { PATH: `${bin}:${process.env.PATH}`, REPORT_DATA_DIR: dir }, encoding: 'utf8' });
  const conf = (on, repo, key) => fs.writeFileSync(path.join(dir, 'report-push.conf'), `REPORT_PUSH=${on}\nREPORT_REPO=${repo}\nREPORT_KEY=${key}\n`);
  const called = () => (fs.existsSync(mark) ? fs.readFileSync(mark, 'utf8').trim().split('\n') : []);
  try {
    const key = path.join(dir, 'k');
    fs.writeFileSync(key, 'x');
    fs.mkdirSync(path.join(dir, 'report'));
    const latest = path.join(dir, 'report/latest.json');
    fs.writeFileSync(latest, '{\n  "at": "2026-12-21T06:00:00.000+09:00"\n}\n');
    let r = run();
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''], '설정 없음');
    conf('off', 'git@github.com:me/private.git', key);
    r = run();
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''], '꺼짐');
    conf('on', 'git@github.com:me/My-Blog.git', key);
    assert.match(run().stderr, /my-blog/);
    conf('on', 'https://example.com/x.git', key);
    assert.equal(run().status, 1);
    conf('on', 'git@github.com:me/private.git', path.join(dir, 'none'));
    assert.match(run().stderr, /REPORT_KEY/);
    conf('on', 'git@github.com:me/private.git', key);
    fs.writeFileSync(latest, '{\n  "at": "2026-12-21", "x": "10.0.0.1"\n}\n');
    assert.match(run().stderr, /올리면 안 되는/);
    assert.deepEqual(called(), []);
    fs.writeFileSync(latest, '{\n  "at": "2026-12-21T06:00:00.000+09:00"\n}\n');
    r = run();
    assert.match(r.stderr, /비공개 저장소인지/, '로그인 없이 보이는 저장소면 올리지 않음');
    assert.deepEqual(called(), ['curl']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
