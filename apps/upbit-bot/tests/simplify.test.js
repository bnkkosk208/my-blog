// v2.3 전략 간소화 · RSI 지수 표시(spec-simplify.md) 테스트. 가짜 저장소·가짜 fetch(실제 네트워크 없음)
// 실행: node --test tests/simplify.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from '../lib/store.js';
import { PaperBroker } from '../lib/brokers.js';
import { BotManager, candleRank } from '../lib/bot-manager.js';
import { createCandleCache } from '../lib/candle-cache.js';
import { liveRsi } from '../lib/indicators.js';
import {
  SETTINGS_KEY, STRATEGY_NOTICE_KEY, botKey, loadSlotsSettings, planStrategyMigration, migrateStrategies,
  strategyMigrationMessage, defaultSlot, defaultSettings2, normalizeSlot
} from '../lib/slots.js';
import { rsiView, OVERSOLD_RSI, startSellWarning } from '../ui/points.js';

const H = 3600 * 1000;
const D = 24 * H;
const T0 = Date.UTC(2026, 10, 9); // KST 09:00
const NOW = T0 + 20 * D + 3 * H;
const memStore = () => createStore({ storage: null });
const POS = { market: 'KRW-ETH', qty: 0.1, avgPrice: 5000000, enteredAt: T0, cost: 500250, dryRun: false, buys: 1 };

// v2.2 저장값: s1 dip(기준), s2 변동성 돌파(보유·실행 중), s3 RSI(잘못된 dip 값), s4 이동평균(dip 값 없음), s5 모르는 값
function v22Store() {
  const st = memStore();
  const slot = (id, market, strategyId, params) => ({ ...defaultSlot(id, market), strategyId, params });
  st.set(SETTINGS_KEY, {
    version: 2,
    slots: [
      slot('s1', 'KRW-BTC', 'dip', { dip: { dropPct: 7, risePct: 4, stopPct: 20 } }),
      { ...slot('s2', 'KRW-ETH', 'vb', { dip: { dropPct: 12.5, risePct: 6, stopPct: 25 }, vb: { k: 0.4, maFilter: true } }), invest: { type: 'ratio', amount: 100000, ratio: 30 } },
      slot('s3', 'KRW-XRP', 'rsi', { dip: { dropPct: 80, risePct: 5, stopPct: 30 }, rsi: { period: 9, low: 25, high: 75, unit: 'minutes/15' } }),
      slot('s4', 'KRW-SOL', 'ma', { ma: { short: 5, long: 20, unit: 'minutes/60' } }),
      slot('s5', '', 'xyz', {})
    ],
    nextSlotNo: 6,
    selectedSlotId: 's2',
    account: { dailyMaxOrders: 15, dailyLossLimit: { on: false, pct: 5 } },
    slippage: 0,
    serverBase: ''
  });
  st.set(botKey('paper'), {
    version: 2,
    slots: {
      s1: { running: true, position: null, memo: { enteredDay: T0 }, realizedPnl: 0 },
      s2: { running: true, position: { ...POS }, memo: { enteredDay: T0 + D, lastT: 9 }, realizedPnl: 777 },
      s4: { running: false, position: null, memo: { lastT: 5 }, realizedPnl: -10 }
    },
    account: { dailyCount: { date: '', count: 0 }, dailyPnl: { date: '', pnl: 0, base: 0 }, buyHalt: null },
    wasRunning: ['s1', 's2', 's4']
  });
  st.set(botKey('live'), {
    version: 2,
    slots: { s3: { running: true, position: { ...POS, market: 'KRW-XRP', avgPrice: 1000 }, memo: { lastT: 7 }, realizedPnl: 0 } },
    account: {},
    wasRunning: ['s3']
  });
  st.set('logs:paper', [{ at: 1, mode: 'paper', kind: 'info', market: '', msg: '옛 로그' }]);
  return st;
}

test('simplify-1 이전: 설정(dip만·유효한 dip 값 유지·나머지 기본값), market·invest·safety 유지', () => {
  const st = v22Store();
  const s = loadSlotsSettings(st, { now: NOW });
  assert.deepEqual(s.slots.map((x) => x.strategyId), ['dip', 'dip', 'dip', 'dip', 'dip']);
  assert.deepEqual(s.slots.map((x) => x.market), ['KRW-BTC', 'KRW-ETH', 'KRW-XRP', 'KRW-SOL', '']);
  assert.deepEqual(s.slots[0].params, { dip: { dropPct: 7, risePct: 4, stopPct: 20, dropBase: 'prevClose' } }, 'dip 슬롯은 그대로(v2.9 기준 채움)');
  assert.deepEqual(s.slots[1].params, { dip: { dropPct: 12.5, risePct: 6, stopPct: 25, dropBase: 'prevClose' } }, '저장된 유효 dip 값');
  assert.deepEqual(s.slots[2].params, { dip: { dropPct: 10, risePct: 5, stopPct: 30, dropBase: 'prevClose' } }, '잘못된 dip(하락 80%) → 기본값');
  assert.deepEqual(s.slots[3].params, { dip: { dropPct: 10, risePct: 5, stopPct: 30, dropBase: 'prevClose' } }, 'dip 값 없음 → 기본값');
  assert.equal(s.slots[1].invest.ratio, 30);
  assert.equal(s.account.dailyMaxOrders, 15);
  assert.equal(s.selectedSlotId, 's2');
  const raw = st.get(SETTINGS_KEY);
  assert.ok(raw.slots.every((x) => x.strategyId === 'dip' && Object.keys(x.params).join() === 'dip'), '저장값에서도 vb/ma/rsi 매개변수 삭제');
});

test('simplify-2 이전: 엔진 상태 정지·wasRunning 제외(dip 슬롯은 유지)·memo는 enteredDay만·포지션·손익 그대로', () => {
  const st = v22Store();
  loadSlotsSettings(st, { now: NOW });
  const bp = st.get(botKey('paper'));
  const bl = st.get(botKey('live'));
  assert.deepEqual(bp.wasRunning, ['s1'], 'dip 슬롯만 재개 배너에 남음');
  assert.equal(bp.slots.s1.running, true, 'dip 슬롯 상태는 건드리지 않음');
  assert.equal(bp.slots.s2.running, false);
  assert.deepEqual(bp.slots.s2.memo, { enteredDay: T0 + D });
  assert.deepEqual(bp.slots.s2.position, POS);
  assert.equal(bp.slots.s2.realizedPnl, 777);
  assert.deepEqual(bp.slots.s4.memo, {});
  assert.equal(bp.slots.s4.realizedPnl, -10);
  assert.deepEqual(bl.wasRunning, []);
  assert.equal(bl.slots.s3.running, false);
  assert.deepEqual(bl.slots.s3.memo, {});
  assert.equal(bl.slots.s3.position.market, 'KRW-XRP');
  // 매니저가 읽으면: 재개 대상은 s1뿐, 이전된 슬롯은 정지 + 보유 유지
  const s = loadSlotsSettings(st, { now: NOW });
  const m = new BotManager({ mode: 'paper', broker: new PaperBroker({ getPrice: () => 1 }), getCandles: async () => [], getPrice: () => 1, load: () => st.get(botKey('paper')), save: () => {}, saveDebounceMs: 0 });
  m.sync(s.slots);
  assert.deepEqual(m.restored, ['s1']);
  assert.equal(m.runningCount, 0);
  assert.equal(m.get('s2').status, 'stopped');
  assert.deepEqual(m.get('s2').state.position, POS);
  assert.equal(m.get('s2').config.strategyId, 'dip');
});

test('simplify-3 이전 알림: 모드별 warn 로그(보유 문구는 그 모드에서 보유 중일 때만)·배너 키, 멱등', () => {
  const st = v22Store();
  loadSlotsSettings(st, { now: NOW });
  const lp = st.get('logs:paper');
  const ll = st.get('logs:live');
  assert.equal(lp.length, 5, '이전 4건 + 옛 로그');
  assert.equal(lp[4].msg, '옛 로그');
  assert.ok(lp.slice(0, 4).every((l) => l.kind === 'warn' && l.mode === 'paper' && l.at === NOW));
  const eth = lp.find((l) => l.slotId === 's2');
  assert.equal(eth.market, 'KRW-ETH');
  assert.equal(eth.msg, '전략 정리(v2.3): KRW-ETH 슬롯의 변동성 돌파 전략을 조정 매수(하락 12.5%·익절 6%·손절 25%)로 바꿨습니다. 정지 상태입니다. 보유분은 그대로이며, 시작하면 매수가 대비 +6% 익절·−25% 손절선으로 감시합니다.');
  assert.ok(!lp.find((l) => l.slotId === 's3').msg.includes('보유분'), '모의에서는 s3 미보유');
  assert.match(lp.find((l) => l.slotId === 's4').msg, /이동평균 교차 전략을 조정 매수\(하락 10%·익절 5%·손절 30%\)/);
  assert.match(lp.find((l) => l.slotId === 's5').msg, /^전략 정리\(v2\.3\): 마켓 없음 슬롯의 xyz 전략/);
  assert.equal(ll.length, 4);
  assert.match(ll.find((l) => l.slotId === 's3').msg, /RSI 전략을 조정 매수.*보유분은 그대로이며, 시작하면 매수가 대비 \+5% 익절·−30% 손절선/);
  const notice = st.get(STRATEGY_NOTICE_KEY);
  assert.equal(notice.at, NOW);
  assert.deepEqual(notice.items.map((x) => [x.market, x.from, x.fromName]), [['KRW-ETH', 'vb', '변동성 돌파'], ['KRW-XRP', 'rsi', 'RSI'], ['KRW-SOL', 'ma', '이동평균 교차'], ['', 'xyz', 'xyz']]);
  // 멱등: 다시 불러도 저장값·로그·배너가 그대로
  const snap = () => JSON.stringify([SETTINGS_KEY, botKey('paper'), botKey('live'), 'logs:paper', 'logs:live', STRATEGY_NOTICE_KEY].map((k) => st.get(k)));
  const before = snap();
  assert.equal(migrateStrategies(st, { now: NOW + 1 }).migrated, false);
  loadSlotsSettings(st, { now: NOW + 2 });
  assert.equal(snap(), before);
  // 배너를 닫으면(키 삭제) 다시 나타나지 않는다
  st.remove(STRATEGY_NOTICE_KEY);
  loadSlotsSettings(st, { now: NOW + 3 });
  assert.equal(st.get(STRATEGY_NOTICE_KEY), null);
});

test('simplify-4 dip만이면 무변화(로그·배너·저장 없음), 실거래 흔적 없으면 실거래 로그 안 남김', () => {
  const st = memStore();
  const s0 = defaultSettings2();
  st.set(SETTINGS_KEY, s0);
  st.set(botKey('paper'), { version: 2, slots: { s1: { running: true, position: null, memo: { enteredDay: 1, x: 2 } } }, account: {}, wasRunning: ['s1'] });
  const before = JSON.stringify([st.get(SETTINGS_KEY), st.get(botKey('paper'))]);
  assert.deepEqual(migrateStrategies(st, { now: NOW }), { migrated: false, changes: [] });
  assert.equal(JSON.stringify([st.get(SETTINGS_KEY), st.get(botKey('paper'))]), before);
  assert.equal(st.get(STRATEGY_NOTICE_KEY), null);
  assert.equal(st.get('logs:paper'), null);
  // 순수 함수: 입력을 바꾸지 않고, 바뀔 것이 없으면 같은 객체를 돌려준다
  const plan = planStrategyMigration({ settings2: s0, bot2: {} });
  assert.equal(plan.settings2, s0);
  assert.deepEqual(plan.changes, []);
  // 바뀔 슬롯이 있어도 입력 객체는 그대로
  const s1 = { ...s0, slots: [{ ...s0.slots[0], strategyId: 'ma' }] };
  const raw = JSON.stringify(s1);
  const p2 = planStrategyMigration({ settings2: s1, bot2: { paper: null, live: null } });
  assert.equal(JSON.stringify(s1), raw);
  assert.equal(p2.settings2.slots[0].strategyId, 'dip');
  assert.equal(p2.bot2.paper, null);
  // 실거래 저장값·로그가 없으면 실거래 로그는 남기지 않는다
  const st2 = memStore();
  st2.set(SETTINGS_KEY, s1);
  migrateStrategies(st2, { now: NOW });
  assert.equal(st2.get('logs:paper').length, 1);
  assert.equal(st2.get('logs:live'), null);
});

test('simplify-5 v1 저장값의 vb/ma/rsi도 같은 규칙(정지·wasRunning 제외·알림), normalizeSlot은 dip 매개변수만', () => {
  const st = memStore();
  st.set('settings', { market: 'KRW-ETH', strategyId: 'vb', params: { dip: { dropPct: 15, risePct: 8, stopPct: 20 }, vb: { k: 0.3 } } });
  st.set('bot:paper', { running: true, position: { ...POS }, memo: { enteredDay: T0 } });
  const s = loadSlotsSettings(st, { now: NOW });
  assert.equal(s.slots[0].strategyId, 'dip');
  assert.deepEqual(s.slots[0].params, { dip: { dropPct: 15, risePct: 8, stopPct: 20, dropBase: 'prevClose' } });
  const bp = st.get(botKey('paper'));
  assert.deepEqual(bp.wasRunning, []);
  assert.equal(bp.slots.s1.running, false);
  assert.deepEqual(bp.slots.s1.position, POS);
  assert.deepEqual(bp.slots.s1.memo, { enteredDay: T0 });
  assert.match(st.get('logs:paper')[0].msg, /^전략 정리\(v2\.3\): KRW-ETH 슬롯의 변동성 돌파 전략을 조정 매수\(하락 15%·익절 8%·손절 20%\)로 바꿨습니다\. 정지 상태입니다\. 보유분은 그대로/);
  assert.equal(st.get(STRATEGY_NOTICE_KEY).items.length, 1);
  assert.deepEqual(Object.keys(normalizeSlot({ id: 's1', market: 'KRW-BTC', strategyId: 'dip', params: { dip: { dropPct: 5 }, rsi: { period: 9 } } }).params), ['dip']);
  assert.equal(strategyMigrationMessage({ market: 'KRW-BTC', fromName: 'RSI', dip: { dropPct: 10, risePct: 5, stopPct: 30 } }), '전략 정리(v2.3): KRW-BTC 슬롯의 RSI 전략을 조정 매수(하락 10%·익절 5%·손절 30%)로 바꿨습니다. 정지 상태입니다.');
});

test('simplify-6 rsiView: 소수 첫째 자리 반올림, 보이는 값 ≤ 45면 과매도(숫자와 배지 일치), 데이터 부족 "RSI —"', () => {
  assert.equal(OVERSOLD_RSI, 45);
  assert.deepEqual(rsiView(38.24), { text: 'RSI 38.2', value: 38.2, oversold: true, label: 'RSI 38.2 과매도' });
  assert.deepEqual(rsiView(45), { text: 'RSI 45.0', value: 45, oversold: true, label: 'RSI 45.0 과매도' });
  assert.deepEqual(rsiView(45.04), { text: 'RSI 45.0', value: 45, oversold: true, label: 'RSI 45.0 과매도' });
  assert.deepEqual(rsiView(45.06), { text: 'RSI 45.1', value: 45.1, oversold: false, label: 'RSI 45.1' });
  assert.equal(rsiView(44.96).text, 'RSI 45.0');
  assert.equal(rsiView(44.96).oversold, true);
  assert.equal(rsiView(100).text, 'RSI 100.0');
  assert.equal(rsiView(0).oversold, true);
  for (const x of [null, undefined, NaN, Infinity, '40']) {
    assert.deepEqual(rsiView(x), { text: 'RSI —', value: null, oversold: false, label: 'RSI 데이터 없음' });
  }
  // 경계 전수: 보이는 숫자(text)와 배지(oversold)가 어긋나는 값이 없다
  for (let i = 4400; i <= 4600; i++) {
    const v = rsiView(i / 100);
    assert.equal(v.oversold, Number(v.text.slice(4)) <= 45, `${i / 100}`);
  }
});

test('simplify-7 RSI 표시는 업비트 요청 0건(cache.peek만), 캐시 없으면 null → "RSI —"', async () => {
  const realFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => { fetches += 1; throw new Error('no network'); };
  try {
    let calls = 0;
    const days = Array.from({ length: 200 }, (_, i) => ({ t: T0 + i * D, o: 100, h: 100, l: 100, c: 100 + (i % 7) - 3 }));
    const cache = createCandleCache({ fetchCandles: async () => { calls += 1; return days; }, now: () => T0 + 199 * D + H });
    assert.equal(cache.peek('days', 'KRW-BTC'), null);
    assert.equal(rsiView(liveRsi(cache.peek('days', 'KRW-BTC'), 100, T0 + 199 * D + H)).text, 'RSI —');
    await cache.get('days', 'KRW-BTC'); // 조정 매수 판정이 이미 받는 일봉(이 테스트에서만 1건)
    assert.equal(calls, 1);
    for (let k = 0; k < 50; k++) {
      const v = rsiView(liveRsi(cache.peek('days', 'KRW-BTC'), 100 + k, T0 + 199 * D + H));
      assert.match(v.text, /^RSI \d+\.\d$/);
    }
    assert.equal(calls, 1, 'RSI 계산은 새 요청을 만들지 않음');
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('simplify-8 시작 경고: 보유 중이고 이미 익절선 이상/손절선 이하(또는 안전장치)면 즉시 매도 경고', () => {
  const pos = { avgPrice: 100000000, qty: 0.001 };
  const params = { dropPct: 10, risePct: 5, stopPct: 30 };
  assert.equal(startSellWarning({ position: null, price: 200000000, params }), '');
  assert.equal(startSellWarning({ position: pos, price: undefined, params }), '');
  assert.equal(startSellWarning({ position: pos, price: 104999999, params }), '');
  assert.equal(startSellWarning({ position: pos, price: 70000001, params }), '');
  assert.match(startSellWarning({ position: pos, price: 105000000, params }), /^⚠ 시작하면 바로 시장가 매도됩니다 — .*\+5\.00%.*익절선 \+5% 이상/);
  assert.match(startSellWarning({ position: pos, price: 70000000, params }), /손절선 −30% 이하/);
  const safety = { stopLoss: { on: true, pct: 3 }, takeProfit: { on: false, pct: 5 } };
  assert.match(startSellWarning({ position: pos, price: 96900000, params, safety }), /안전장치 손절 −3%/);
  assert.equal(startSellWarning({ position: pos, price: 97100000, params, safety }), '');
});

test('simplify-9 candleRank는 슬롯 순서, 화면·문구에서 돌파·이평 문구 정리, 전략 라디오 없음', () => {
  const s = defaultSlot('s1');
  assert.deepEqual([0, 1, 2, 3].map((i) => candleRank(s, i, i % 2 === 0)), [0, 1, 2, 3]);
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
  const html = read('index.html');
  assert.ok(!/name="strategy"/.test(html), '전략 라디오 삭제');
  assert.ok(html.includes('id="bot-rsi"') && html.includes('id="strategy-banner"'));
  for (const f of ['index.html', 'main.js', 'DISCLAIMER.md', 'ui/points.js', 'ui/slots.js', 'lib/strategies.js', 'lib/bot.js', 'lib/backtest.js']) {
    const src = read(f);
    for (const word of ['돌파', '이평', '이동평균', "'vb'", "'ma'"]) assert.ok(!src.includes(word), `${f}에 "${word}" 남음`);
  }
});
