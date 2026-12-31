// 종목 카드(spec 3장 상태표)와 종목 설정 창의 구성
// 네트워크 없음. 실행: node --test tests/cards.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acctDiffView } from '../ui/slots.js';
import { slotLockNote } from '../ui/slot-dialog.js';
import { VIEW_ONLY_CARD, cardView, leftText } from '../ui/points.js';
import { freshDay } from '../lib/strategies.js';
import { freshSlotState } from '../lib/slots.js';
import { bench, fakeLive, orderError, D0, T0, DAY, MIN, SEC, TARGET } from './helpers.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

test('cards-1 봇 탭 없음, 탭 순서 로그·설정, 패널은 처음엔 접힘(롤업)', () => {
  for (const id of ['tab-bot', 'panel-bot', 'buy-now-btn', 'sell-all-btn', 'buy-now-note', 'safety-sum']) {
    assert.ok(!html.includes(`id="${id}"`), `${id} 남음`);
  }
  const tabs = [...html.matchAll(/role="tab" id="([^"]+)"[^>]*aria-selected="([^"]+)"/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(tabs, [['tab-log', 'false'], ['tab-settings', 'false']]);
  assert.match(html, /<div role="tabpanel" id="panel-log" aria-labelledby="tab-log" hidden>/, '로그 패널도 처음엔 접힘');
  assert.match(html, /id="panel-toggle" aria-expanded="false"/);
  for (const id of ['sec-account', 'sec-paper', 'sec-server', 'sec-notify', 'sec-data', 'sec-risk']) {
    assert.match(html, new RegExp(`<details class="set-sec" id="${id}">`), `${id} 접기 칸(처음 닫힘)`);
  }
  assert.match(html, /<div role="tabpanel" id="panel-settings" aria-labelledby="tab-settings" hidden>/);
});

test('cards-2 종목 설정 창에는 규칙 설명·1회 최대·전체 손실 한도만 있고 접히지 않는다', () => {
  const start = html.indexOf('<dialog id="slot-dialog"');
  assert.ok(start > 0, '#slot-dialog 없음');
  const dlg = html.slice(start, html.indexOf('</dialog>', start));
  assert.match(dlg, /aria-labelledby="slot-dialog-title"/);
  for (const id of ['slot-dialog-title', 'slot-edit-name', 'bot-config', 'start-btn', 'stop-btn', 'slot-dialog-close', 'bot-status', 'acct-diff', 'slot-server-note', 'max-order-paper', 'max-loss-pct', 'loss-error', 'live-max-warning']) {
    assert.ok(dlg.includes(`id="${id}"`), `창 안에 ${id} 없음`);
  }
  for (const id of ['remove-slot-btn', 'market-search', 'bot-rsi', 'add-slot-btn', 'buy-dialog', 'copy-from']) assert.ok(!html.includes(`id="${id}"`), `없앤 ${id} 남음`);
  assert.ok(!dlg.includes('<details'));
  assert.deepEqual([...dlg.matchAll(/<input[^>]*id="([^"]+)"/g)].map((m) => m[1]), ['max-order-paper', 'max-order-live', 'max-loss-pct'], '바꿀 수 있는 값');
  assert.equal(html.split('id="max-loss-pct"').length, 2, '전체 손실 한도는 한 곳에만');
  assert.ok(dlg.includes('data-rules'));
  // 실행 중에도 파는 규칙을 막지 않는 손실 한도는 바꿀 수 있다: 종목 설정 묶음 밖
  assert.ok(dlg.indexOf('id="max-loss-pct"') > dlg.indexOf('</fieldset>'));
});

test('cards-4 acctDiffView: 모의·같은 수량은 없음, 다르면 배지와 문장', () => {
  assert.equal(acctDiffView({ mode: 'paper', acctQty: 1, botQty: 0, coin: 'BTC' }).diff, false);
  assert.equal(acctDiffView({ mode: 'live', acctQty: null, botQty: 0, coin: 'BTC' }).diff, false);
  assert.equal(acctDiffView({ mode: 'live', acctQty: 0.5, botQty: 0.5 + 5e-9, coin: 'BTC' }).diff, false);
  const v = acctDiffView({ mode: 'live', acctQty: 0.0012, botQty: 0.0007, coin: 'BTC' });
  assert.equal(v.diff, true);
  assert.equal(v.badge.text, '계좌≠봇');
  assert.equal(v.badge.cls, 'warn');
  assert.match(v.badge.aria, /계좌 보유와 봇 보유가 다름/);
  assert.equal(v.text, '계좌 보유(전체) 0.0012 BTC · 봇 보유 0.0007 BTC — 봇은 자기가 산 수량만 매도해요');
});

test('cards-5 설정 문구: 없앤 봇 탭과 매매설정을 가리키지 않는다', () => {
  assert.ok(!html.includes('봇 탭'));
  assert.ok(!html.includes('매매설정'), '종목 카드의 버튼 이름은 ⚙ 설정');
  assert.ok(html.includes('aria-label="종목 카드 · 눌러서 로그·백테스트 대상 선택"'));
});

test('cards-6 설정 창 안내 줄: 잠금 > 실행 중 > 없음', () => {
  assert.equal(slotLockNote({ running: false }), '');
  assert.match(slotLockNote({ running: true }), /실행 중에는 바꿀 수 없어요/);
  assert.equal(slotLockNote({ running: true, lockReason: '다른 탭에서 실행 중' }), '지금은 바꿀 수 없어요: 다른 탭에서 실행 중');
});

test('cards-7 (Review) 카드 매도 뒤 숨은 매도 버튼 대신 같은 카드 ⚙ 설정으로 포커스', () => {
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  const fn = main.slice(main.indexOf('async function sellSlot('), main.indexOf('// ---------- 종목 설정 창(v2.6)'));
  assert.ok(fn.length > 0);
  // 매도 뒤 보드를 바로 다시 그려(매도 버튼 숨김) 포커스를 옮긴다
  assert.ok(fn.indexOf('renderRows()') > fn.indexOf('manager.sell('), '매도 뒤 renderRows 없음');
  assert.ok(fn.indexOf('sellFocusFallback(id)') > fn.indexOf('renderRows()'), '포커스 보정이 렌더 뒤에 있어야 함');
  assert.match(fn, /function sellFocusFallback\(id\)[\s\S]*\.card-settings[\s\S]*\.card-main/);
});

// ---------- 05호 카드: spec 3장 상태표 ----------
const NINE = D0 + DAY; // 산 다음 날 오전 9시
const dayOfState = (o) => ({ ...freshDay(D0), status: 'ready', open: 100000, target: TARGET, ma: 99000, close: 99900, ...o });
const PLAN = { ok: true, order: 99950, budget: 100000, share: 100000, capped: '' };
const HELD = { market: 'KRW-BTC', qty: 0.96106, avgPrice: 104000, cost: 100000, enteredAt: T0, dryRun: false };
const card = ({ day, state, ...o } = {}) => cardView({ state: { ...freshSlotState(), day: dayOfState(day), ...state }, now: T0, price: 102000, plan: PLAN, running: true, ...o });
const text = (o) => { const v = card(o); return [v.big, ...v.small]; };

test('상태표: 준비됨 - 목표가와 남은 폭, 닿으면 살 금액', () => {
  assert.deepEqual(text(), ['목표가 104,000원 (2.0% 남음)', '오늘 살 수 있는 날 · 닿으면 약 99,950원어치 사요']);
  assert.equal(card().aria, '목표가 104,000원 (2.0% 남음), 오늘 살 수 있는 날 · 닿으면 약 99,950원어치 사요');
  assert.deepEqual(text({ plan: null, price: 0 }), ['목표가 104,000원', '오늘 살 수 있는 날'], '모르는 값은 지어내지 않는다');
  assert.match(text({ plan: { ok: false, capped: '' } })[1], /돈이 모자라요 · 종목마다 6,000원 이상/);
});

test('상태표: 확인 중·쉬는 날·지나감', () => {
  assert.deepEqual(text({ day: { status: 'checking', target: 0 } }), ['오늘 목표가를 확인하는 중', '확인될 때까지 사지 않아요']);
  assert.deepEqual(text({ day: { status: 'rest', why: 'trend', target: 0 } }), ['오늘은 쉬는 날', '어제 종가가 20일 평균보다 높지 않아요 · 내일 오전 9시에 다시 봐요']);
  assert.match(text({ day: { status: 'rest', why: 'flat', target: 0 } })[1], /^어제 가격이 움직이지 않았어요/);
  assert.deepEqual(text({ day: { status: 'passed', why: 'over' } }), ['오늘은 사지 않아요', '확인했을 때 이미 목표가를 넘었어요 · 늦게 따라 사지 않아요']);
  assert.match(text({ day: { status: 'passed', why: 'blocked' } })[1], /^목표가에 닿았을 때 살 수 없는 상태였어요/);
});

test('상태표: 보유 중 - 손익, 산 가격, 손절가, 9시 판단까지 남은 시간', () => {
  const v = card({ state: { position: HELD }, price: 106000 });
  assert.equal(v.big, '+1,821원 (+1.8%)');
  assert.deepEqual([v.cls, v.alarm], ['up', false]);
  assert.deepEqual(v.small, ['산 가격 104,000원', '손절가 98,800원(지금보다 −6.8%)', '9시 판단까지 20시간 30분']);
  const third = card({ state: { position: { ...HELD, kept: D0 + 2 * DAY } }, now: T0 + 2 * DAY, price: 106000 });
  assert.deepEqual([third.small[0], third.small.at(-1), third.alarm], ['3일째 보유', '9시 판단까지 20시간 30분', false]);
  const down = card({ state: { position: HELD }, price: 100000 });
  assert.match(down.big, /^−[\d,]+원 \(−3\.9%\)$/);
  assert.equal(down.cls, 'down');
  assert.deepEqual(text({ state: { position: HELD }, price: 0 }).slice(0, 3), ['보유 중', '산 가격 104,000원', '손절가 98,800원']);
});

test('상태표: 파는 중과 실패, 정지 중 보유는 [매도]를 강조한다', () => {
  const at = (o) => { const v = card(o); return [v.big, v.small[0], v.alarm]; };
  assert.deepEqual(at({ state: { position: HELD }, price: 98800 }), ['손절 중', '모두 파는 중이에요', false]);
  assert.deepEqual(at({ state: { position: { ...HELD, failTold: true } }, price: 98000 }), ['손절 중', '팔지 못했어요 · 다시 시도해요', true]);
  assert.deepEqual(at({ state: { position: { ...HELD, exit: { kind: 'stop', at: T0 } } }, price: 120000 }), ['손절 중', '모두 파는 중이에요', false], '되올라도 파는 중');
  assert.deepEqual(at({ state: { position: HELD }, now: NINE, price: 120000 }), ['9시 판단 중', '지난 하루 값을 확인하고 있어요', false]);
  assert.deepEqual(at({ state: { position: HELD }, now: NINE, stale: true }), ['9시 판단 중', '시세가 끊겼어요 · 다시 연결되면 정해요', false]);
  assert.deepEqual(at({ state: { position: HELD }, now: NINE, running: false }), ['정지 중 · 팔지 않아요', '시작하면 지난 오전 9시 판단부터 해요 · 바로 팔 수 있어요', true]);
  const DAY_EXIT = { ...HELD, exit: { kind: 'day', at: NINE } };
  assert.deepEqual(at({ state: { position: DAY_EXIT }, now: NINE, price: 120000 }), ['9시 매도 중', '모두 파는 중이에요', false]);
  assert.deepEqual(at({ state: { position: DAY_EXIT }, now: NINE, stale: true }), ['9시 매도 중', '시세가 끊겼어요 · 다시 연결되면 팔아요', false]);
  assert.deepEqual(at({ state: { position: HELD }, running: false }), ['정지 중 · 팔지 않아요', '산 가격 104,000원 · 시작하면 다시 지켜봐요', false]);
  assert.deepEqual(at({ state: { position: HELD }, running: false, price: 90000 }), ['정지 중 · 팔지 않아요', '시작하면 바로 팔아요', true]);
  assert.match(card({ state: { position: HELD }, stale: true }).small.at(-1), /다시 연결될 때까지 팔지 못해요/);
});

test('상태표: 오늘 끝 - 손절·직접 판 날은 손익, 9시 매도는 어제 것이라 오늘의 결과로 적지 않는다', () => {
  const end = (kind, day = D0, why = 'bought') => text({ day: { status: 'done', why }, state: { last: { day, kind, pnl: -5100, pnlPct: -0.051 } } });
  assert.deepEqual(end('stop'), ['오늘 끝 · 손절 −5,100원 (−5.1%)', '다음 오전 9시부터 다시 봐요']);
  assert.match(end('manual')[0], /^오늘 끝 · 수동 매도/);
  assert.equal(end('day')[0], '오늘은 안 샀어요');
  assert.equal(end('stop', D0 - DAY, 'late')[0], '오늘은 안 샀어요', '어제의 손절');
  assert.deepEqual(text({ day: { status: 'done', why: 'late' } }), ['오늘은 안 샀어요', '다음 오전 9시부터 다시 봐요']);
  assert.match(text({ day: { status: 'done', why: 'poor' } })[1], /돈이 모자라요/);
});

test('상태표: 정지·손실 한도·하루 한도·시계·끊김·기록 확인·오류·주문 확인 중', () => {
  assert.deepEqual(text({ running: false }), ['정지 중', '시작하면 오늘 살 수 있는 날인지 확인해요']);
  const why = (o) => { const [big, small] = text(o); assert.equal(big, '새로 사지 않아요'); return small; };
  assert.match(why({ halted: true }), /전체 손실 한도에 닿았어요 · 파는 것은 계속해요/);
  assert.match(why({ state: { exitOnly: true } }), /하루 한도에 닿았어요/);
  assert.match(why({ skewed: true }), /시계/);
  assert.match(why({ stale: true }), /시세가 끊겼어요/);
  assert.match(why({ state: { buyBlock: '장부가 다릅니다' }, halted: true }), /^장부가 다릅니다/, '사람이 확인해야 하는 것이 먼저');
  assert.equal(card({ running: false, state: { error: '주문 실패' } }).error, '오류 · 주문 실패');
  assert.equal(card({ state: { error: '주문 실패' } }).error, '');
  assert.deepEqual(text({ state: { pendingOrder: { side: 'buy' } } }), ['주문 결과를 확인하는 중', '확인될 때까지 사고팔지 않아요']);
});

test('멈춰 있는 동안 날이 바뀌면 지난 날의 목표가를 보이지 않는다', () => {
  assert.deepEqual(text({ now: NINE + MIN }), ['오늘 목표가를 확인하는 중', '확인될 때까지 사지 않아요']);
});

test('카드는 엔진의 상태를 그대로 보여 준다: 준비됨 → 보유 → 손절', async () => {
  const b = bench();
  await b.start(['s1']);
  const view = () => cardView({ state: b.st(), now: b.now, price: b.prices['KRW-BTC'], plan: b.m.planView('s1'), running: b.e().running });
  assert.deepEqual([view().big, view().small[0]], ['목표가 104,000원 (4.0% 남음)', '오늘 살 수 있는 날 · 닿으면 약 99,950원어치 사요']);
  await b.tick(TARGET);
  assert.match(view().small[1], /^손절가 98,800원/);
  await b.tick(98000);
  assert.match(view().big, /^오늘 끝 · 손절 −5,[\d,]+원 \(−5\.\d%\)$/);
});

test('카드: 실제 엔진에서 매도 실패와 결과 모르는 주문이 난 때의 글자', async () => {
  const broker = fakeLive();
  const b = bench({ mode: 'live', broker });
  const view = () => cardView({ state: b.st(), now: b.now, price: b.prices['KRW-BTC'], plan: b.m.planView('s1'), running: b.e().running });
  await b.start(['s1']);
  await b.tick(TARGET);
  broker.next.sell = () => { throw orderError({ status: 400 }); };
  await b.tick(98000);
  assert.deepEqual([view().big, view().small[0], view().alarm], ['손절 중', '팔지 못했어요 · 다시 시도해요', true]);
  broker.next.sell = () => { throw orderError({ code: 'unconfirmed' }); };
  await b.tick(98000, 'KRW-BTC', 6 * SEC);
  assert.deepEqual([view().big, view().small[0]], ['주문 결과를 확인하는 중', '확인될 때까지 사고팔지 않아요']);
  await b.go(b.now + 2 * MIN);
  assert.match(view().big, /^오늘 끝 · 손절/, '팔리지 않은 것을 확인하고 다시 팔았다');
  assert.equal(b.pos(), null);
});

test('보기 전용 탭: 봇이 도는데 정지했다고 적지 않는다', () => {
  assert.doesNotMatch(VIEW_ONLY_CARD.aria, /정지|팔지 않아요/);
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  assert.match(main, /app\.tabRole !== 'primary'\) return VIEW_ONLY_CARD/);
  assert.match(main, /'restore-banner'\)\.hidden = !list\.length \|\| app\.tabRole !== 'primary'/);
});

test('leftText: 분은 올림, 0분 아래로 내려가지 않는다', () => {
  assert.deepEqual([leftText(20.5 * 60 * MIN), leftText(60 * MIN), leftText(1), leftText(0), leftText(-5)], ['20시간 30분', '1시간', '1분', '0분', '0분']);
});

test('설정 창: 수익 보장 없음과 손해여도 모두 판다는 안내가 접히지 않은 채 보인다', () => {
  const dlg = html.slice(html.indexOf('<dialog id="slot-dialog"'));
  const at = dlg.indexOf('id="no-stop-note"');
  assert.ok(at > 0 && at < dlg.indexOf('<fieldset'));
  const text = dlg.slice(at, dlg.indexOf('</p>', at));
  assert.match(text, /수익 보장 없음/);
  assert.match(text, /손해여도 모두 팔아요/);
  assert.match(text, /봇이 꺼져 있으면 팔지 않아요/);
});
