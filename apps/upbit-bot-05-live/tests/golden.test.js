// 정답 비교: 모의 05호의 정답 자료 5개를 서버 엔진 전체(주문 API·서버 장부 포함)에 가짜 업비트와 가짜 시계로 흘려 보내, 거래와 평가금액이 정답 계산기(ref05.py)와 같은지 본다
// 9시에는 판단이 끝날 때까지 시가를 유지하고, 그 뒤 15분봉마다 시가 → 닿은 목표가나 손절가 → 종가 순서로 시세를 넣는다
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { defaultSettings2 } from '../lib/slots.js';
import { world, DAY, MIN, SEC, BTC, ETH, MARKETS } from './world.js';

const fixtures = JSON.parse(gunzipSync(readFileSync(new URL('./fixtures.json.gz', import.meta.url))));
const FEE = 0.001;
const SLOT = 15 * MIN;
const START = Date.UTC(2026, 0, 1);
const SWING_IDS = ['s1', 's2'];
const NAMES = { s1: ['단타', 0], s2: ['단타', 1], t1: ['추세', 0], t2: ['추세', 1] };
const ACTS = { stop: '손절', day: '9시매도', trend: '정리' };

async function play(f) {
  const bars = (d, i) => [0, 1].map((k) => f.m15[k][d * 96 + i]);
  const daily = MARKETS.map((_, k) => f.daily[k].map(([o, h, l, c], i) => ({ t: START - (f.daily[k].length - i) * DAY, o, h, l, c })));
  const today = [null, null];
  const first = bars(0, 0).map((b) => b[0]);
  let w = null;
  const days = (market) => {
    const k = MARKETS.indexOf(market);
    const list = [...daily[k], today[k]];
    return list.map((x, i) => ({ ...x, ...(i ? { prev: list[i - 1].c } : {}) }));
  };
  const open = (d) => {
    const day = START + d * DAY;
    bars(d, 0).forEach(([o], k) => { today[k] = { t: day, o, h: o, l: o, c: o }; });
  };
  open(0);
  w = await world({ krw: f.startKrw, clock: START, feeRate: FEE, days, prices: { [BTC]: first[0], [ETH]: first[1] }, env: { DAILY_MAX_ORDERS: '8' } });
  const log = [];
  const equity = [];
  let slot = 0;
  let day = 0;
  const feed = async (prices, ms) => {
    prices.forEach((p, k) => {
      const t = today[k];
      t.h = Math.max(t.h, p);
      t.l = Math.min(t.l, p);
      t.c = p;
    });
    await w.step({ [BTC]: prices[0], [ETH]: prices[1] }, ms);
  };
  /** at까지 끊김 없이 같은 값으로 */
  const hold = async (prices, at) => { while (w.ex.clock < at) await feed(prices, Math.min(75 * SEC, at - w.ex.clock)); };
  const slots = { s1: BTC, s2: ETH, t1: BTC, t2: ETH };
  try {
    await w.boot();
    const note = ({ detail: l }) => {
      if (l.kind === 'buy') log.push([day, slot, ...NAMES[l.slotId], '매수', l.price]);
      if (l.kind === 'sell') log.push([day, slot, ...NAMES[l.slotId], ACTS[l.sell], l.price]);
      if (/^반반 맞추기 —/.test(l.msg)) log.push([day, slot, '반반', -1, '옮김', l.moved ?? 0]);
    };
    const r = await w.call('POST', '/api/engine/import', { mode: 'live', settings2: defaultSettings2(), confirmPhrase: '실거래 시작' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    w.m.addEventListener('log', note);
    w.m.addEventListener('log', ({ detail: l }) => { if (l.kind === 'error') throw new Error(l.msg); });
    await feed(first, 0);
    assert.ok((await w.start()).body.results.every((x) => x.ok));
    for (day = 0; day < f.days; day++) {
      const at = START + day * DAY;
      slot = 0;
      if (day) open(day);
      const opens = bars(day, 0).map((b) => b[0]);
      await feed(opens, Math.max(0, at - w.ex.clock));
      const settled = () => !w.m.swingBusy && !w.m.trendBusy && !w.m.splitWaiting && w.m.shareOf('swing') && Object.keys(slots).every((id) => (SWING_IDS.includes(id) ? w.st(id).day.status !== 'checking' : !w.e(id).due && !w.e(id).wantsBuy));
      for (let i = 0; i < 120 && !settled(); i++) await feed(opens, SEC);
      assert.ok(settled(), `${day}일 9시 판단이 2분 안에 끝난다`);
      for (slot = 0; slot < 96; slot++) {
        const from = at + slot * SLOT;
        const now = bars(day, slot);
        const o = now.map((b) => b[0]);
        let cur = o;
        if (slot) await feed(cur, Math.max(0, from - w.ex.clock));
        for (const [k, id] of SWING_IDS.entries()) {
          const st = w.st(id);
          const [, h, l] = now[k];
          let price = 0;
          if (st.position && !st.position.exit) {
            const line = st.position.avgPrice * 0.95;
            if (l <= line && cur[k] > line) price = line;
          } else if (st.day.status === 'ready' && slot <= 93 && h >= st.day.target && cur[k] < st.day.target) price = st.day.target;
          if (!price) continue;
          cur = cur.map((x, j) => (j === k ? price : x));
          await feed(cur, SEC);
          // 산 칸에서는 종가만 다시 본다(정답 계산기와 같은 순서)
        }
        const close = now.map((b) => b[3]);
        // 손절선 아래에서 끝난 칸은 손절선에 닿은 값으로 판다
        for (const [k, id] of SWING_IDS.entries()) {
          const pos = w.st(id).position;
          const line = pos && !pos.exit ? pos.avgPrice * 0.95 : 0;
          if (line && close[k] <= line && cur[k] > line) {
            cur = cur.map((x, j) => (j === k ? line : x));
            await feed(cur, SEC);
          }
        }
        await feed(close, SEC);
        now.forEach(([, h, l], k) => Object.assign(today[k], { h: Math.max(today[k].h, h), l: Math.min(today[k].l, l) }));
        await hold(close, from + SLOT - SEC);
      }
      equity.push(w.cash('swing') + w.cash('trend') + ['s1', 's2', 't1', 't2'].reduce((a, id) => a + w.qty(id) * w.ex.prices[slots[id]], 0));
      today.forEach((t, k) => daily[k].push({ ...t }));
    }
    // 업비트의 돈·코인, 몫마다의 기록, 서버 장부가 모두 같다
    const book = (await w.ledger()).live;
    assert.ok(Math.abs(w.ex.krw - w.cash('swing') - w.cash('trend')) < 1, `원화 ${w.ex.krw}`);
    for (const id of Object.keys(slots)) assert.equal(Number(book[id] || 0), w.qty(id), id);
    for (const [coin, a, b] of [['BTC', 's1', 't1'], ['ETH', 's2', 't2']]) assert.equal(Math.round((w.qty(a) + w.qty(b)) * 1e8), w.ex.coins[coin] || 0, coin);
    return { log, equity };
  } finally {
    w.end();
  }
}

// 자료마다 45~70일을 1분 남짓 간격으로 돌려 오래 걸린다. 스레드 다섯 개로 나란히 한다
const inWorker = (name) => new Promise((resolve, reject) => {
  const worker = new Worker(new URL(import.meta.url), { workerData: { golden: name } });
  worker.on('message', resolve);
  worker.on('error', reject);
});

if (!isMainThread && workerData?.golden) parentPort.postMessage(await play(fixtures.find((f) => f.name === workerData.golden)));
else describe('정답 비교(서버 엔진 전체)', { concurrency: 5 }, () => {
  for (const f of fixtures) test(f.name, async (t) => {
    const got = await inWorker(f.name);
    const want = f.expect.half;
    assert.deepEqual(got.log.map((x) => x.slice(0, 5)), want.log.map((x) => x.slice(0, 5)));
    want.log.forEach((x, i) => {
      if (x[2] === '반반') assert.ok(Math.abs(got.log[i][5] - x[5]) < f.startKrw * 0.001, `옮긴 돈 ${got.log[i][5]} ≠ ${x[5]}`);
      else assert.ok(Math.abs(got.log[i][5] - x[5]) < 0.01, `${x} ≠ ${got.log[i]}`);
    });
    const worst = Math.max(...want.equity.map((v, d) => Math.abs(got.equity[d] - v)));
    assert.equal(got.equity.length, f.days);
    assert.ok(worst < f.startKrw * 0.001, `평가금액 차이 ${worst}`);
    t.diagnostic(`${f.name}: 평가금액 최대 차이 ${worst.toFixed(2)}원`);
  });
});
