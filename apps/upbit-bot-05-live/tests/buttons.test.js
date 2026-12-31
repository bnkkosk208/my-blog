// 추세 카드의 글자(spec 6장 표의 상태마다 하나)와 버튼: 창을 연 사이 바뀐 것, 옛 화면의 요청, 추세 [바로 매수], 새로 사기 켜고 끄기, 모자란 코인
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHORT_TEXT, SPLIT_LATE_TEXT, partLine, trendCardView, trendStartWarning } from '../ui/trend-points.js';
import { freshSlotState, SLOTS } from '../lib/slots.js';
import { RemoteManager } from '../ui/remote.js';
import { defaultSettings2 } from '../lib/slots.js';
import { TREND_RULES } from '../lib/trend.js';
import { BTC, D0, DAY, MIN, P0, SEC, both, press, same } from './world.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const NOW = D0 + 60 * MIN; // 오전 10시
const NEXT = { avg10: 97700, avg50: 92000, high10: 105000 };
const HELD = { market: BTC, qty: 1, avgPrice: 97000, cost: 97400, enteredAt: D0 - 3 * DAY };
const card = ({ trend = {}, position = null, ...o } = {}) => {
  const { state = {}, ...rest } = o;
  return trendCardView({
    state: { ...freshSlotState('trend'), position, trend: { day: D0, act: position ? 'hold' : 'rest', why: position ? '' : 'ma50', lock: false, buyUntil: D0 + 30 * MIN, close: 1e5, m10: 97000, m50: 91000, high10: 105000, next: NEXT, ...trend }, ...state },
    now: NOW, price: 100000, running: true, ...rest
  });
};
const text = (o) => { const v = card(o); return [v.big, v.small.join(' / ')]; };

test('추세 카드 · 보유: 손익, 산 가격, 내일 9시의 기준까지, 파는 때와 손절이 없다는 것', () => {
  const v = card({ position: HELD });
  assert.deepEqual([v.big, v.cls, v.alarm], ['+2,550원 (+2.6%)', 'up', false]);
  assert.deepEqual(v.small, ['산 가격 97,000원', '10일 기준까지 −2.3%, 50일 기준까지 −8.0%', '오늘 종가가 기준 아래면 내일 9시에 팔아요 · 손절은 없어요']);
  const low = card({ position: HELD, price: 95000 });
  assert.deepEqual([low.cls, low.small[1], low.small[2]], ['down', '10일 기준 아래, 50일 기준까지 −3.2%', '이대로 끝나면 내일 9시에 팔아요 · 손절은 없어요']);
  assert.match(card({ position: HELD, now: D0 + 17 * 60 * MIN }).small[2], /오늘 9시에 팔아요/, '새벽 2시에 말하는 다음 9시는 오늘이다');
  assert.deepEqual(text({ position: HELD, price: 0 })[0], '보유 중', '모르는 값은 지어내지 않는다');
  // 5% 넘게 내려도 손절이나 파는 중으로 보이지 않는다
  assert.doesNotMatch(card({ position: HELD, price: 60000 }).aria, /손절가|손절 중|파는 중/);
});

test('추세 카드 · 기다림: 기준까지 남은 폭. 둘 다 넘었으면 내일 산다고 적는다', () => {
  assert.deepEqual(text({ trend: { next: { ...NEXT, avg50: 104000 } } }), ['현금 · 50일 기준까지 +4.0%, 10일 기준 위', '둘 다 넘으면 내일 9시에 사요']);
  assert.deepEqual(text(), ['현금 · 50일 기준 위, 10일 기준 위', '오늘 이대로 끝나면 내일 9시에 사요']);
  assert.deepEqual(text({ price: 92000 }), ['현금 · 50일 기준까지 0.0%, 10일 기준까지 +6.2%', '둘 다 넘으면 내일 9시에 사요'], '50일은 같으면 넘은 것이 아니다');
});

test('추세 카드 · 다시 사기 조건: 10일 평균 때문인지 직접 팔았는지', () => {
  assert.deepEqual(text({ trend: { lock: true, act: 'sell', why: 'ma10' } }), ['10일 평균 때문에 팔았어요', '최근 10일 최고 종가 105,000원 이상이면 다시 사요']);
  assert.deepEqual(text({ trend: { lock: true, why: 'manual' }, state: { last: { day: D0, kind: 'manual', manual: true } } }), ['직접 팔았어요', '최근 10일 최고 종가 105,000원 이상이면 다시 사요']);
});

test('추세 카드 · 9시 판단 중과 봉을 못 받음: 들고 있을 때도 아닐 때도 같다', () => {
  const next = { now: D0 + DAY + 10 * SEC };
  for (const position of [HELD, null]) {
    assert.deepEqual(text({ ...next, position }), ['9시 판단 중', '어제 값을 받고 있어요']);
    assert.deepEqual(text({ ...next, position, barLate: true }), ['9시 판단 중', '어제 값을 못 받았어요 · 받을 때까지 사고팔지 않아요']);
  }
});

test('추세 카드 · 파는 중과 실패, 매수 놓침, 새로 사기 꺼짐, 정지, 코인 모자람', () => {
  const EXIT = { ...HELD, exit: { kind: 'trend', at: D0, why: 'ma10' } };
  assert.deepEqual(text({ position: EXIT }), ['추세 정리 중', '모두 파는 중이에요']);
  const failed = card({ position: { ...EXIT, failTold: true } });
  assert.deepEqual([failed.big, failed.small[0], failed.alarm], ['추세 정리 중', '팔지 못했어요 · 다시 시도해요', true]);
  assert.deepEqual(text({ trend: { why: 'late' } }), ['오늘은 안 샀어요', '9시 30분이 지났어요 · 다음 오전 9시에 다시 봐요']);
  assert.deepEqual(text({ trendBuy: false }), ['새로 사지 않아요', '파는 것은 계속해요']);
  assert.match(text({ trendBuy: false, position: HELD })[0], /\+2,550원/, '새로 사기를 꺼도 보유는 그대로 보인다');
  const off = card({ position: HELD, running: false });
  assert.deepEqual([off.big, off.small[0], off.alarm], ['정지 중 · 팔지 않아요', '시작하면 놓친 9시부터 봐요', false]);
  assert.equal(card({ position: HELD, running: false, now: D0 + 2 * DAY }).alarm, true, '9시를 놓친 채 멈춰 있으면 강조한다');
  assert.deepEqual(text({ running: false }), ['정지 중', '시작하면 놓친 9시부터 봐요']);
  assert.deepEqual(text({ position: HELD, short: true }), ['업비트 수량이 기록보다 적어요', '어느 몫에서 뺄지 골라 주세요 · 고를 때까지 덜 팔릴 수 있어요']);
  assert.deepEqual(SHORT_TEXT.length, 2);
  assert.deepEqual(text({ trend: { act: 'buy', why: '' }, now: D0 + MIN, plan: { ok: true, order: 48000 } }), ['오늘 사는 날', '9시 30분까지 사요 · 약 48,000원어치']);
  assert.deepEqual(text({ halted: true })[0], '새로 사지 않아요');
  assert.deepEqual(text({ position: HELD, state: { pendingOrder: { side: 'sell' } } })[0], '주문 결과를 확인하는 중');
  assert.equal(SPLIT_LATE_TEXT, '반반 맞추기를 다음 오전 9시로 미뤘어요 · 네 개가 모두 켜져 있어야 해요');
});

test('추세 시작 경고: 놓친 9시가 있거나 팔던 것이 남았으면 바로 팔 수 있다고 알린다', () => {
  const st = (o) => ({ ...freshSlotState('trend'), position: HELD, trend: { day: D0 }, ...o });
  assert.equal(trendStartWarning({ state: st(), now: NOW }), '');
  assert.match(trendStartWarning({ state: st(), now: D0 + DAY }), /놓친 오전 9시 판단부터/);
  assert.match(trendStartWarning({ state: st({ position: { ...HELD, exit: { kind: 'trend' } } }), now: NOW }), /바로 팔아요/);
  assert.equal(trendStartWarning({ state: st({ position: null }), now: D0 + DAY }), '');
});

test('몫 묶음의 줄: 나누기 전, 시세를 기다릴 때, 손익', () => {
  assert.deepEqual(partLine({ cash: null, value: null, pnl: 0 }), { value: '-', cash: '첫 시작 때 반씩 나눠요', pnl: '0원', cls: 'flat' });
  assert.deepEqual(partLine({ cash: 1000, value: null, pnl: 0 }).value, '시세 기다리는 중');
  assert.deepEqual(partLine({ cash: 1000.4, value: 97500.6, pnl: -1240.2 }), { value: '97,501원', cash: '현금 1,000원', pnl: '−1,240원', cls: 'down' });
});

test('화면: 총자산 → 단타 몫 → 추세 몫 → 기록 순서이고, 백테스트는 단타 규칙만이라고 적는다', () => {
  const html = read('index.html');
  const at = ['id="account-card"', 'id="part-swing"', 'id="slot-list"', 'id="part-trend"', 'id="trend-buy-btn"', 'id="slot-list-trend"', 'id="panel-log"'].map((s) => html.indexOf(s));
  assert.ok(at.every((x, i) => x > (at[i - 1] ?? 0)), at.join());
  assert.match(html, /백테스트\(단타 규칙만\)/);
  assert.match(html, /data-trend-rules/);
  assert.match(TREND_RULES.flat().join(' '), /50일 평균.*10일 평균.*9시 30분.*손절 없어요/);
  const main = read('main.js');
  for (const s of ['몫은 그대로예요', '추세 몫에는 손절이 없어요', "buyVisible: partOf(slot.id) === 'swing'"]) assert.ok(main.includes(s), s);
});

// ---------- 서버로 직접 보낸 요청 ----------
test('확인 창을 연 사이 모드나 보유가 바뀌었거나, 옛 화면이 값을 빼고 보내면 팔지 않는다', both(async (w) => {
  const seen = { id: 't1', mode: 'live', tradeNo: w.st('t1').tradeNo };
  for (const body of [{ id: 't1' }, { id: 't1', mode: 'live' }, { ...seen, mode: 'paper' }, { ...seen, tradeNo: seen.tradeNo + 1 }, { id: 't1', tradeNo: seen.tradeNo }]) {
    const r = await w.call('POST', '/api/engine/sell', body);
    assert.deepEqual([r.status, r.body.code], [409, 'changed'], JSON.stringify(body));
  }
  assert.equal(w.ex.orders.filter((o) => o.side === 'ask').length, 0);
  // 그 사이 팔고 다시 산 것(다른 매매)도 팔지 않는다
  const s1 = { id: 's1', mode: 'live', tradeNo: w.st('s1').tradeNo };
  await press(w, 's1');
  w.st('s1').position = { ...HELD, qty: 0.001 };
  assert.equal((await w.call('POST', '/api/engine/sell', s1)).body.code, 'changed');
  w.st('s1').position = null;
  assert.equal((await w.call('POST', '/api/engine/sell', seen)).status, 200);
  await same(w);
}));

test('추세 [바로 매수]를 직접 요청하면 거부하고, 주문이 나가지 않는다', both(async (w) => {
  await press(w, 't1');
  const n = w.ex.orders.length;
  const r = await w.call('POST', '/api/engine/buy', { id: 't1', mode: 'live', price: w.ex.prices[BTC] });
  assert.deepEqual([r.status, r.body.message, w.ex.orders.length], [409, '추세 몫에는 바로 매수가 없어요', n]);
}));

test('원격(휴대폰) 실거래: 새로 사기 켜기와 코인 빼기는 PIN을 묻고, 끄기는 묻지 않는다', both(async (w) => {
  const ctx = { channel: 'remote', pinConfigured: true, checkPin: (p) => (p === '123456' ? 'ok' : 'wrong') };
  const call = (p, body) => w.server.engine.handle('POST', p, body, null, ctx);
  for (const [p, body, pin] of [['/api/engine/trend-buy', { on: false }, false], ['/api/engine/trend-buy', { on: true }, true], ['/api/engine/short', { market: BTC, part: 'swing' }, true], ['/api/engine/sell', { id: 't1', mode: 'live', tradeNo: w.st('t1').tradeNo }, true]]) {
    const r = await call(p, body);
    if (pin) assert.ok(r.status === 403 && r.body.code === 'pin_required', `${p} ${JSON.stringify(r.body)}`);
    else assert.equal(r.status, 200, p);
  }
  assert.equal(w.m.data.account.trendBuy, false, 'PIN 없이는 다시 켜지지 않는다');
  assert.ok(w.st('t1').position);
  assert.equal((await call('/api/engine/trend-buy', { on: true, pin: '999999' })).status, 401);
  assert.equal(w.m.data.account.trendBuy, false);
  assert.equal((await call('/api/engine/trend-buy', { on: true, pin: '123456' })).body.trendBuy, true);
}));

test('상태 응답: 몫마다의 돈과 손익, 카드가 쓰는 값이 화면까지 간다', both(async (w) => {
  const body = (await w.call('GET', '/api/engine/state')).body;
  const m = new RemoteManager({ call: async () => ({ ok: true, ...body }), getSettings: () => defaultSettings2(), setTimer: () => 0, clearTimer: () => {} });
  await m.load();
  for (const part of ['swing', 'trend']) {
    const v = m.partView(part);
    assert.ok(Math.abs(v.value - v.cash - v.coins) < 1e-6);
    assert.ok(v.coins > 0);
  }
  for (const { id, part } of SLOTS) assert.equal(!!m.get(id).state.trend, part === 'trend');
  const v = trendCardView({ state: m.get('t1').state, now: w.ex.clock, price: P0, running: m.get('t1').running });
  assert.match(v.small.join(), /10일 기준.*50일 기준.*손절은 없어요/);
  assert.equal(m.blankState('t1').trend.day, 0, '아직 받지 못한 추세 카드도 그릴 수 있다');
}));

test('화면의 조작: 본 값을 그대로 보내고, 서버가 거절하면 까닭을 돌려준다', async () => {
  const sent = [];
  let answer = { ok: true, results: [] };
  const m = new RemoteManager({ call: async (method, p, body) => { sent.push([p, body]); return answer; }, getSettings: () => defaultSettings2(), setTimer: () => 0, clearTimer: () => {} });
  await m.sell('t1', { mode: 'live', id: 't1', tradeNo: 7 });
  await m.sellAll({ mode: 'live', items: [{ id: 't1', tradeNo: 7 }] });
  await m.setTrendBuy(false);
  await m.fixShort(BTC, 'trend');
  const got = sent.map(([p, { requestId, ...b }]) => [p, b]);
  assert.deepEqual(got, [
    ['/api/engine/sell', { mode: 'live', id: 't1', tradeNo: 7 }], ['/api/engine/liquidate', { mode: 'live', items: [{ id: 't1', tradeNo: 7 }] }],
    ['/api/engine/trend-buy', { on: false }], ['/api/engine/short', { market: BTC, part: 'trend' }]
  ]);
  answer = { ok: false, code: 'changed', message: '바뀌었어요' };
  assert.equal((await m.sell('t1', {})).error, '바뀌었어요');
  answer = { ok: false, code: 'network' };
  const n = sent.length;
  assert.match((await m.sell('t1', {})).error, /답을 받지 못했어요/);
  assert.equal(sent.length, n + 1, '저절로 다시 보내지 않는다');
});

test('추세 카드 · 한 번도 시작하지 않았으면 놓친 9시 이야기를 하지 않는다', () => {
  const never = { running: false, trend: { day: 0, next: null } };
  assert.deepEqual(text(never), ['정지 중', '시작하면 다음 오전 9시부터 봐요']);
  assert.deepEqual(text({ ...never, now: D0 + 29 * MIN }), ['정지 중', '시작하면 오늘 9시 판단부터 해요']);
  assert.deepEqual(text({ ...never, now: D0 + 30 * MIN }), ['정지 중', '시작하면 다음 오전 9시부터 봐요']);
});

test('제목은 번호가 먼저 보이고, PIN 창에 어색한 조사가 없다', () => {
  assert.match(read('index.html'), /<h1 class="title"><span class="bot-badge" id="bot-badge">05호 실거래<\/span> 업비트 봇<\/h1>/);
  assert.doesNotMatch(read('main.js'), /을\(를\)/);
});
