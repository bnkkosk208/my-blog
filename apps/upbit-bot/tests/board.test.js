// v2.1 종목 보드(spec-board.md) 테스트: 카드용 포인트 문구, 정지 종목 캔들 로드 순서·중복 제거·요청 간격
// 가짜 시계·가짜 fetch(실제 네트워크 없음). 실행: node --test tests/board.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicClient } from '../lib/upbit-public.js';
import { createCandleCache } from '../lib/candle-cache.js';
import { tradePoints, cardPointLines } from '../ui/points.js';
import { planCandleLoads, previewBackoff, PREVIEW_RETRY_MS } from '../ui/board.js';

const H = 3600 * 1000;
const D = 24 * H;
const T0 = Date.UTC(2026, 10, 9); // KST 09:00

// ---------- 카드용 포인트 문구 ----------
test('board-1 카드 포인트: 조정 매수 매수선(가격·거리·도달)', () => {
  const now = T0 + D + 3 * H;
  const candles = [{ t: T0, o: 1, h: 1, l: 1, c: 100000000 }, { t: T0 + D, o: 1, h: 1, l: 1, c: 99000000 }];
  const points = tradePoints({ strategyId: 'dip', params: { dropPct: 10, risePct: 5, stopPct: 30 }, safety: {}, candles, now });
  const far = cardPointLines({ points, price: 91000000, strategyId: 'dip' });
  assert.equal(far.state, 'lines');
  assert.deepEqual(far.lines, [{ kind: 'buy', name: '매수선', price: 90000000, gapText: '−1.1%', hit: false }]);
  assert.equal(far.text, '매수선까지 −1.1%');
  const hit = cardPointLines({ points, price: 89500000, strategyId: 'dip' });
  assert.equal(hit.lines[0].hit, true);
  assert.equal(hit.lines[0].gapText, '도달');
  assert.equal(hit.text, '매수선 도달');
});

test('board-2 카드 포인트: 보유 중이면 가까운 2개만, 매수→익절→손절 순', () => {
  const pos = { market: 'KRW-BTC', qty: 0.001, avgPrice: 90000000, cost: 90045 };
  const points = tradePoints({
    strategyId: 'dip', params: { dropPct: 10, risePct: 5, stopPct: 30 },
    safety: { stopLoss: { on: true, pct: 3 }, takeProfit: { on: false, pct: 5 } }, position: pos, now: T0
  });
  // 익절 94.5M, 손절 63M, 손절(설정) 87.3M → 현재가 92M에서 가까운 것은 익절·손절(설정)
  const r = cardPointLines({ points, price: 92000000, strategyId: 'dip', holding: true });
  assert.deepEqual(r.lines.map((l) => [l.kind, l.name, l.price, l.gapText]), [
    ['sell-up', '익절 +5%', 94500000, '+2.7%'],
    ['sell-down', '손절(설정)', 87300000, '−5.1%']
  ]);
  const all = cardPointLines({ points, price: 92000000, strategyId: 'dip', holding: true, max: 3 });
  assert.equal(all.lines.length, 3);
  const stopHit = cardPointLines({ points, price: 87000000, strategyId: 'dip', holding: true });
  assert.ok(stopHit.lines.some((l) => l.name === '손절(설정)' && l.hit && l.gapText === '도달'));
});

test('board-3 카드 포인트: 불러오는 중 · 판정 대기 · 신호 문구 · 없음', () => {
  assert.deepEqual(cardPointLines({ points: [], price: 1, strategyId: 'dip', hasData: false, loading: true }), { state: 'loading', text: '불러오는 중…', lines: [] });
  assert.deepEqual(cardPointLines({ points: [], price: 1, strategyId: 'dip', hasData: false }), { state: 'none', text: '-', lines: [] });
  assert.equal(cardPointLines({ points: [], price: 1, strategyId: 'ma', waiting: true }).text, '판정 대기');
  const ma = tradePoints({ strategyId: 'ma', params: {}, result: { reason: '골든 구간(교차 대기)' }, now: T0 });
  assert.deepEqual(cardPointLines({ points: ma, price: 1, strategyId: 'ma' }), { state: 'note', text: '매수 신호 대기', lines: [] });
  const vbHeld = tradePoints({ strategyId: 'vb', params: { k: 0.5 }, position: { avgPrice: 0 }, now: T0 });
  assert.equal(cardPointLines({ points: vbHeld, price: 1, strategyId: 'vb', holding: true }).text, '09:00 매도');
  // 현재가가 아직 없으면 거리 없이 가격만
  const vb = tradePoints({ strategyId: 'vb', params: { k: 0.5 }, result: { reason: '', indicators: { target: 101000000 } }, now: T0 });
  assert.deepEqual(cardPointLines({ points: vb, price: undefined, strategyId: 'vb' }).lines, [{ kind: 'buy', name: '매수선', price: 101000000, gapText: '', hit: false }]);
});

// ---------- 로드 시 캔들 예약 순서 ----------
const unitOf = (s) => s.unit;
const slots = [
  { id: 'a', market: 'KRW-BTC', unit: 'days' },
  { id: 'b', market: 'KRW-ETH', unit: 'minutes/60' },
  { id: 'c', market: 'KRW-XRP', unit: 'days' },
  { id: 'd', market: '', unit: 'days' },
  { id: 'e', market: 'KRW-SOL', unit: 'days' }
];

test('board-4 예약 순서: 선택 종목 먼저, 나머지는 슬롯 순서. 마켓 없음·실행 중·파라미터 오류 제외', () => {
  const plan = planCandleLoads({
    slots, selectedId: 'c', unitOf,
    isRunning: (s) => s.id === 'b',
    isValid: (s) => s.id !== 'e'
  });
  assert.deepEqual(plan.map((p) => p.slotId), ['c', 'a']);
  assert.deepEqual(plan[0], { slotId: 'c', market: 'KRW-XRP', unit: 'days', key: 'KRW-XRP|days' });
});

test('board-5 예약 중복 제거: 캐시 신선·요청 진행 중은 빼고, 같은 마켓|단위는 한 번만', () => {
  const dup = [...slots, { id: 'f', market: 'KRW-BTC', unit: 'days' }];
  const plan = planCandleLoads({
    slots: dup, selectedId: 'f', unitOf,
    isFresh: (m, u) => m === 'KRW-ETH' && u === 'minutes/60',
    isPending: (m) => m === 'KRW-XRP'
  });
  assert.deepEqual(plan.map((p) => p.key), ['KRW-BTC|days', 'KRW-SOL|days']);
  assert.equal(plan[0].slotId, 'f', '선택 종목이 같은 캔들의 대표');
  assert.deepEqual(planCandleLoads({ slots: [], selectedId: null, unitOf }), []);
  assert.deepEqual(planCandleLoads({ slots, selectedId: 'a', unitOf, isFresh: () => true }), []);
});

// 가짜 시계 클라이언트 + 캔들 캐시 + main.js의 pumpCandleLoads와 같은 "한 건씩" 루프
function setup() {
  let t = T0 + 3 * H;
  const sent = [];
  const fetchImpl = async (url) => {
    const u = decodeURIComponent(url);
    sent.push({ t, url: u });
    const day = Math.floor(t / D) * D;
    const body = u.includes('/candles/') ? [{ t: day, o: 1, h: 1, l: 1, c: 1 }] : [];
    return { status: 200, ok: true, headers: { get: () => null }, json: async () => body };
  };
  const client = createPublicClient({ fetchImpl, minIntervalMs: 10500, now: () => t, sleep: async (ms) => { t += ms; } });
  const cache = createCandleCache({ fetchCandles: (unit, market, opts) => client.getCandles(unit, market, 200, undefined, opts), now: () => t });
  const plan = (sl, selectedId, running = () => false) => planCandleLoads({
    slots: sl, selectedId, unitOf, isRunning: running,
    isFresh: (m, u) => cache.isFresh(m, u), isPending: (m, u) => cache.isPending(u, m)
  });
  return { client, cache, sent, plan, now: () => t, advance: (ms) => { t += ms; } };
}

test('board-6 로드 예약: P2로 한 건씩, 실행 중 판정(P1)이 먼저, 간격 ≥10.5초, 신선하면 다시 받지 않음', async () => {
  const { client, cache, sent, plan, now, advance } = setup();
  const sl = [
    { id: 'a', market: 'KRW-BTC', unit: 'days' },
    { id: 'b', market: 'KRW-ETH', unit: 'days' },
    { id: 'c', market: 'KRW-XRP', unit: 'days' },
    { id: 'r', market: 'KRW-DOGE', unit: 'minutes/60' }
  ];
  const running = (s) => s.id === 'r';
  const priorities = [];
  // 실행 중 종목 엔진의 판정 요청(P1)은 첫 P2가 나가는 동안 줄에 들어온다
  let engine = null;
  let n = 0;
  for (;;) {
    const next = plan(sl, 'b', running)[0];
    if (!next) break;
    priorities.push(next.key);
    const p = cache.get(next.unit, next.market, { priority: 2 });
    if (n++ === 0) engine = client.getCandles('minutes/60', 'KRW-DOGE', 200, undefined, { priority: 1 });
    await p; // 앞 건이 끝나야 다음 건을 넣는다
  }
  await engine;
  const markets = sent.map((x) => x.url.match(/market=([A-Z-]+)/)[1]);
  assert.deepEqual(markets, ['KRW-ETH', 'KRW-DOGE', 'KRW-BTC', 'KRW-XRP'], '선택 종목 → P1 판정 → 나머지 순서');
  assert.deepEqual(priorities, ['KRW-ETH|days', 'KRW-BTC|days', 'KRW-XRP|days']);
  for (let i = 1; i < sent.length; i += 1) assert.ok(sent[i].t - sent[i - 1].t >= 10500, `간격 ${sent[i].t - sent[i - 1].t}`);

  // 캐시가 신선한 동안(다음 일봉 마감 전)은 예약할 것이 없다 → 탭 복귀처럼 여러 번 불러도 요청 0건
  const before = sent.length;
  for (let i = 0; i < 5; i += 1) assert.deepEqual(plan(sl, 'a', running), []);
  assert.equal(sent.length, before);

  // 캔들 마감(+3초) 뒤에는 다시 예약되고, 여전히 선택 종목 먼저 한 건씩
  const nextClose = Math.floor(now() / D) * D + D + 3000;
  advance(nextClose - now() + 1);
  assert.deepEqual(plan(sl, 'c', running).map((p) => p.key), ['KRW-XRP|days', 'KRW-BTC|days', 'KRW-ETH|days']);
});

// ---------- Review 추가 ----------
test('Review: 빈 캔들 응답은 "불러오는 중"이 아니라 "캔들 없음"', () => {
  const r = cardPointLines({ points: [], price: 100, strategyId: 'dip', loading: false, empty: true, hasData: false });
  assert.equal(r.state, 'none');
  assert.equal(r.text, '캔들 없음');
  // 아직 받기 전이면 그대로 불러오는 중
  assert.equal(cardPointLines({ points: [], price: 100, strategyId: 'dip', loading: true, hasData: false }).state, 'loading');
});

test('Review: 미리보기 캔들 재시도 대기 — 빈 응답·마감 지난 봉뿐이면 1분, 형성 중인 봉이 있으면 0', () => {
  const now = T0 + 5 * 60000 + 1000;
  assert.equal(previewBackoff([], 60000, now), PREVIEW_RETRY_MS);
  assert.equal(previewBackoff(null, 60000, now), PREVIEW_RETRY_MS);
  assert.equal(previewBackoff([{ t: T0 + 2 * 60000 }], 60000, now), PREVIEW_RETRY_MS); // 거래 없는 분봉(3분 전 봉이 마지막)
  assert.equal(previewBackoff([{ t: T0 + 4 * 60000 }, { t: T0 + 5 * 60000 }], 60000, now), 0);
  assert.equal(previewBackoff([{ t: T0 }], D, T0 + 3 * H), 0);
});

test('Review: 빈 캔들 종목 2개가 앞에 있어도 뒤 종목이 차례를 받는다(10.5초 간격 시뮬레이션)', () => {
  const slots = [{ id: 's1', market: 'A' }, { id: 's2', market: 'B' }, { id: 's3', market: 'C' }];
  const emptyMarkets = new Set(['A', 'B']);
  const fresh = {}; // key → until
  const skip = {};
  const sent = [];
  for (let k = 0; k < 8; k++) {
    const t = k * 10500;
    const next = planCandleLoads({ slots, selectedId: 's1', unitOf: () => 'days', isFresh: (m, u) => (fresh[`${m}|${u}`] || 0) > t || (skip[`${m}|${u}`] || 0) > t })[0];
    if (!next) continue;
    sent.push(next.market);
    const list = emptyMarkets.has(next.market) ? [] : [{ t: Math.floor(t / D) * D }];
    fresh[next.key] = t + (list.length ? D : 15000); // 캐시 규칙: 빈 응답은 15초 뒤 다시
    const w = previewBackoff(list, D, t);
    if (w) skip[next.key] = t + w;
  }
  assert.ok(sent.includes('C'), `C가 한 번도 나가지 않음: ${sent.join(',')}`);
  assert.ok(sent.filter((m) => m === 'A').length <= 2, `A가 너무 자주 나감: ${sent.join(',')}`);
});
