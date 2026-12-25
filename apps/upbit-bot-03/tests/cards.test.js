// v2.6 종목 카드에서 모든 종목 동작 처리 · 봇 탭 제거(spec-card-actions.md 8장)
// 네트워크 없음. 실행: node --test tests/cards.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cardActionsView, acctDiffView } from '../ui/slots.js';
import { slotLockNote } from '../ui/slot-dialog.js';
import { cardView, kstWhen } from '../ui/points.js';
import { cycleView, freshCycle } from '../lib/strategies.js';
import { bench } from './helpers.js';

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

test('cards-2 종목 설정 창 안에 폼·상태·버튼이 있고 1회 최대 금액은 접는 칸 하나에만', () => {
  const start = html.indexOf('<dialog id="slot-dialog"');
  assert.ok(start > 0, '#slot-dialog 없음');
  const dlg = html.slice(start, html.indexOf('</dialog>', start));
  assert.match(dlg, /aria-labelledby="slot-dialog-title"/);
  for (const id of ['slot-dialog-title', 'slot-edit-name', 'bot-config', 'start-btn', 'stop-btn', 'remove-slot-btn', 'remove-note', 'slot-dialog-close',
    'bot-status', 'bot-rsi', 'next-eval', 'indicator-line', 'queue-wait', 'acct-diff', 'slot-server-note', 'market-search', 'slot-safety', 'live-max-warning']) {
    assert.ok(dlg.includes(`id="${id}"`), `창 안에 ${id} 없음`);
  }
  assert.ok(!html.includes('market-select'), 'v2.16 선택 상자 제거');
  for (const id of ['sl-on', 'tp-on', 'invest-amount', 'dip-price']) assert.ok(!dlg.includes(`id="${id}"`), `옛 칸 ${id} 남음`);
  assert.match(dlg, /<div class="copy-row" hidden>/); // v2.9.4 설정 가져오기 숨김
  assert.equal((dlg.match(/<details/g) || []).length, 1);
  assert.match(dlg, /<details class="slot-safety" id="slot-safety">/, '보이는 접는 칸(처음엔 닫힘)');
});

test('cards-3 cardActionsView: 매도 보임·꺼짐, 삭제 꺼짐 이유', () => {
  const pos = { qty: 0.001, avgPrice: 100000000 };
  let v = cardActionsView({ pos: null, locked: '', slotCount: 2 });
  assert.equal(v.sellVisible, false);
  assert.equal(v.deleteDisabled, false);
  assert.equal(v.deleteReason, '');
  v = cardActionsView({ pos, locked: '', slotCount: 2 });
  assert.equal(v.sellVisible, true);
  assert.equal(v.sellDisabled, false);
  assert.equal(v.deleteDisabled, true);
  assert.match(v.deleteReason, /보유 중엔 삭제할 수 없어요/);
  v = cardActionsView({ pos, locked: '다른 탭에서 실행 중', slotCount: 2 });
  assert.equal(v.sellVisible, true);
  assert.equal(v.sellDisabled, true);
  assert.equal(v.sellReason, '다른 탭에서 실행 중');
  v = cardActionsView({ pos: null, locked: '', slotCount: 1 });
  assert.equal(v.deleteDisabled, true);
  assert.match(v.deleteReason, /하나뿐/);
  v = cardActionsView({ pos: null, locked: '로컬 토큰 필요', slotCount: 3 });
  assert.equal(v.deleteDisabled, true);
  assert.equal(v.deleteReason, '로컬 토큰 필요');
  // 실행 중(미보유)은 삭제 가능(삭제할 때 먼저 정지)
  assert.equal(cardActionsView({ pos: null, running: true, slotCount: 2 }).deleteDisabled, false);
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
  assert.equal(v.text, '계좌 보유(전체) 0.0012 BTC · 봇 보유 0.0007 BTC — 봇은 자기가 산 수량만 매도합니다');
});

test('cards-5 설정 문구: 계좌 한도 설명은 ⚙ 매매설정을 가리키고 봇 탭 표현 없음', () => {
  assert.ok(!html.includes('봇 탭'));
  const acc = html.slice(html.indexOf('id="account-config"'), html.indexOf('</fieldset>', html.indexOf('id="account-config"')));
  assert.ok(acc.includes('⚙ 매매설정'));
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
  assert.ok(fn.indexOf('renderRows()') > fn.indexOf('sellPosition'), '매도 뒤 renderRows 없음');
  assert.ok(fn.indexOf('sellFocusFallback(id)') > fn.indexOf('renderRows()'), '포커스 보정이 렌더 뒤에 있어야 함');
  assert.match(fn, /function sellFocusFallback\(id\)[\s\S]*\.card-settings[\s\S]*\.card-main/);
});

// ---------- 03호 카드: spec 3장 상태표 ----------
// 하루 봉 20개 종가 100 → 평균 100(신호 봉만 102·98). 쓸 돈 250,000원: 6,250 → 12,500 → 37,500 → 112,500 → 81,250원(5단계), 지금은 12/24 14:05(KST)
const NOW = Date.UTC(2026, 11, 24, 5, 5);
const NINE = Date.UTC(2026, 11, 24);
const P = { budgetKrw: 250000, trailPct: 5, splits: 40, takePct: 5, dropPct: 2, maDays: 20 };
const SPENT = [0, 6250, 18750, 56250, 168750, 250000]; // 단계마다 산 돈의 합
const sigOf = (on, o = {}) => ({ on, since: NINE, day: NINE - 86400000, ma: 100000000, close: on ? 98000000 : 103000000, maDays: 20, ...o });
const posOf = (rounds, avgPrice = 100000000) => ({ market: 'KRW-BTC', qty: SPENT[rounds] / 1.0005 / avgPrice, avgPrice, cost: SPENT[rounds], buys: rounds });
/** 24시간 최고가 104,000,000원 */
const BARS = Array.from({ length: 120 }, (_, i) => ({ t: Math.floor(NOW / 900000) * 900000 - (120 - i) * 900000, o: 1e8, h: i === 60 ? 104000000 : 1.01e8, l: 1e8, c: 1e8 }));
/** 옛 규칙 보유분 안내 */
const OLD_NOTE = { cls: 'warn', text: '2배 물타기로 산 보유분 · 다 팔릴 때까지 그 규칙대로 하고, 그 뒤 신고가 돌파로 시작해요' };
function card({ on = false, price = 103100000, rounds = 0, no = 3, ready = true, signal = sigOf(on), params = P, legacy = false, bars = BARS, fullAt = NOW - 30 * 60000, ...o } = {}) {
  const position = rounds ? posOf(rounds) : null;
  const cycle = { ...freshCycle(), no, ...(rounds ? { budget: 250000, unit: 6250, splits: 40, ...(legacy ? {} : { rule: 'double' }), ...(rounds === 5 ? { fullAt } : {}) } : {}) };
  return cardView({ view: cycleView({ signal, ready, price, now: NOW, bars, position, cycle, params }), held: !!position, running: true, ...o });
}

test('상태표 1 평균 위, 사는 중', () => {
  const v = card({ rounds: 3 });
  assert.deepEqual([v.tone, v.sig, v.sub], ['ok', '✓ 20일 평균 위 · +3.1%', ['20일 평균 100,000,000원']]);
  assert.deepEqual([v.round, v.steps, v.next, v.cycle], [3, 5, '다음 매수: 98,000,000원 아래에서 112,443원', '3번째 사이클']);
  assert.deepEqual([v.spent, v.left, v.avgPrice, v.takeLine, v.takeGapText], [56250, 193750, 100000000, 105000000, '+1.8%']);
  assert.deepEqual([v.alarm, v.notes], [false, [OLD_NOTE]]);
});

test('상태표 2 이탈 주의', () => {
  const v = card({ rounds: 3, price: 99000000 });
  assert.deepEqual([v.tone, v.sig, v.round, v.next, v.alarm], ['warn', '이탈 주의 · 지금 20일 평균 아래예요(오전 9시에 확정)', 3, '다음 매수: 98,000,000원 아래에서 112,443원', false], '이탈 주의는 추가 매수를 막지 않는다');
  assert.equal(card({ price: 99000000 }).next, '평균 위로 올라와야 사요', '첫 매수는 막는다');
});

test('상태표 3 이탈 신호, 보유: 모두 파는 중(강조 없음)', () => {
  const v = card({ on: true, rounds: 3, price: 97100000 });
  assert.deepEqual([v.tone, v.alarm, v.sig, v.sub], ['bad', false, '⚠ 이탈 신호 · 모두 파는 중', ['20일 평균 100,000,000원 (지금 −2.9%)']]);
  assert.deepEqual([v.round, v.next], [3, '쉬는 중(이탈 신호)']);
  assert.match(v.aria, /3번째 사이클, .*⚠ 이탈 신호.*3\/5단계, 쉬는 중/);
});

test('상태표 4 이탈 신호인데 현재가는 평균 위', () => {
  const v = card({ on: true, rounds: 3, price: 101000000 });
  assert.deepEqual([v.tone, v.alarm, v.next], ['bad', false, '쉬는 중(이탈 신호)']);
  assert.ok(v.sub.includes('오늘 이대로 마감하면 풀려요'));
  assert.ok(!card({ on: true, rounds: 3, price: 100000000 }).sub.includes('오늘 이대로 마감하면 풀려요'), '평균과 같으면 풀리지 않는다');
});

test('상태표 5 이탈 신호, 미보유', () => {
  const v = card({ on: true, price: 97000000 });
  assert.deepEqual([v.tone, v.alarm, v.sig, v.round, v.steps, v.next], ['wait', false, '이탈 신호 · 기다리는 중', 0, 1, '신호가 풀리면 시작해요']);
  assert.ok(!v.sub.some((t) => /팔/.test(t)), '봇이 판 것이 아니면 팔았다고 하지 않는다');
});

test('이탈 매도를 마친 카드: 기다리는 중과 신호가 뜬 시각', () => {
  const v = card({ signal: sigOf(true, { sold: true }), price: 97000000, no: 4 });
  assert.deepEqual([v.tone, v.alarm, v.sig, v.sub[0], v.next], ['wait', false, '이탈 신호 · 기다리는 중', '12/24 오전 9시에 신호가 떠서 모두 팔았어요', '신호가 풀리면 시작해요']);
  assert.ok(!card({ signal: sigOf(false, { sold: true }) }).sub.some((t) => /팔/.test(t)));
});

test('이탈 신호인데 못 파는 때: 실패와 정지만 [매도]를 강조한다', () => {
  const at = (o, s = {}) => { const v = card({ signal: sigOf(true, s), rounds: 3, price: 97000000, ...o }); return [v.sig, v.alarm]; };
  assert.deepEqual(at({}, { exitFail: true }), ['⚠ 이탈 매도에 실패했어요 · 다시 시도해요', true]);
  assert.deepEqual(at({ running: false }, { exitFail: true }), ['⚠ 이탈 신호 · 정지 중이라 자동으로 팔지 않아요', true]);
  assert.deepEqual(at({ price: 4000000, rounds: 1 }), ['⚠ 이탈 신호 · 보유분이 5,000원보다 작아 아직 못 팔아요', false]);
  assert.deepEqual(at({ ready: false }), ['⚠ 이탈 신호 · 새 하루 봉을 확인하는 중', false]);
});

test('상태표 6 다 삼: 신호 줄은 그대로, 언제까지 못 팔면 손절하는지 보인다. 때가 지나면 파는 중', () => {
  assert.equal(card({ rounds: 5, on: true, price: 97000000 }).next, '쉬는 중(이탈 신호)');
  for (const [o, sig] of [[{}, /평균 위/], [{ price: 99000000 }, /이탈 주의/], [{ ready: false }, /확인하는 중/]]) {
    const v = card({ rounds: 5, ...o });
    assert.deepEqual([v.round, v.steps, v.left, v.next, v.alarm], [5, 5, 0, '오후 2:35까지 못 팔면 손절', false]);
    assert.match(v.sig, sig);
  }
  const late = { rounds: 5, fullAt: NOW - 60 * 60000, price: 99000000 };
  assert.deepEqual([card(late).next, card(late).alarm], ['시간 손절 · 모두 파는 중', false]);
  assert.deepEqual([card({ ...late, running: false }).next, card({ ...late, running: false }).alarm], ['정지 중 · 시작하면 바로 손절해요', true]);
});

test('카드: 옛 규칙으로 산 보유분은 더 사지 않는다고 알리고, 한도에 걸린 다음 매수도 알린다', () => {
  const v = card({ rounds: 3, legacy: true });
  assert.deepEqual([v.legacy, v.next], [true, '익절 대기 · 더 사지 않아요']);
  assert.match(v.notes[0].text, /옛 규칙으로 산 보유분/);
  assert.match(v.aria, /옛 규칙 보유분/);
  const view = cycleView({ signal: sigOf(false), ready: true, price: 99000000, now: NOW, position: posOf(3), cycle: { ...freshCycle(), budget: 250000, unit: 6250, splits: 40, rule: 'double' }, params: P, maxOrderKrw: 70000 });
  const c = cardView({ view, held: true, running: true });
  assert.equal(c.next, '1회 최대에 걸려 더 사지 않아요');
  assert.match(c.notes[0].text, /다음 매수 112,443원이 1회 최대 주문금액 70,000원보다 커서/);
});

test('상태표 7 익절 직후: 0단계로 돌아가고 사이클 번호가 늘어난다', () => {
  const v = card({ no: 4 });
  assert.deepEqual([v.round, v.steps, v.cycle, v.next], [0, 1, '4번째 사이클', '다음 확인 14:15 · 약 249,875원']);
  assert.match(v.sig, /20일 평균 위/);
  assert.deepEqual([v.spent, v.left, v.avgPrice, v.takeLine], [0, 250000, null, null]);
});

test('상태표 8 손실 한도 닿음: 신호 줄 위에 알리고 단계는 그대로', () => {
  const v = card({ rounds: 3, halted: true });
  assert.deepEqual(v.notes, [{ cls: 'bad', text: '손실 한도 도달 · 새 매수 멈춤' }, OLD_NOTE]);
  assert.deepEqual([v.round, v.next], [3, '쉬는 중(손실 한도)']);
});

test('상태표 9 정지, 보유: 신호는 계속 보인다', () => {
  const v = card({ on: true, rounds: 3, price: 97000000, running: false });
  assert.deepEqual([v.alarm, v.next], [true, '정지 중 · 봇이 팔지 않아요']);
  assert.equal(v.sig, '⚠ 이탈 신호 · 정지 중이라 자동으로 팔지 않아요');
  assert.equal(card({ rounds: 5, running: false }).next, '정지 중 · 봇이 팔지 않아요', '다 산 뒤 정지해도 손절한다고 하지 않는다');
  assert.equal(card({ running: false }).next, '정지 중 · ▶를 누르면 시작해요');
});

test('상태표 10 자료 없음: 확인 중. 확정된 신호는 새 봉을 기다리는 동안에도 남는다', () => {
  for (const o of [{ ready: false, signal: null }, { ready: false }]) {
    const v = card({ rounds: 3, ...o });
    assert.deepEqual([v.tone, v.sig, v.next, v.sub], ['wait', '20일 평균을 확인하는 중', '확인될 때까지 사지 않아요', []]);
  }
  assert.match(card({ on: true, ready: false, rounds: 3 }).sig, /⚠ 이탈 신호/);
  assert.equal(card({ ready: false, signal: null, empty: true }).sig, '봉이 모자라 20일 평균을 낼 수 없어요');
  assert.match(card({ price: null, rounds: 3 }).sig, /^✓ 20일 평균 위$/, '현재가가 아직 없으면 차이를 적지 않는다');
});

test('카드: 돈 부족·하루 한도·기록 확인·오류는 신호 줄 위에 한 줄로', () => {
  const poor = card({ params: { ...P, budgetKrw: 5999 } });
  assert.deepEqual([poor.notes[0].text, poor.next], ['돈이 모자라요 · 쓸 돈을 늘리세요(6,000원 이상)', '쉬는 중(돈 부족)']);
  assert.equal(card({ rounds: 3, exitOnly: true }).next, '쉬는 중(하루 한도)');
  assert.equal(card({ rounds: 3, buyBlock: '장부가 다릅니다' }).notes[0].text, '새 매수 멈춤 · 장부가 다릅니다');
  assert.equal(card({ rounds: 3, running: false, error: '주문 실패' }).notes[0].text, '오류 · 주문 실패');
});

test('카드: 체결 직후 판단이 옛 단계를 갖고 있어도 지금 보유분으로 다시 세면 맞는다', async () => {
  const b = bench();
  await b.m.start('s1');
  await b.bar();
  const e = b.e();
  assert.equal(e.lastResult.indicators.round, 0, '판단은 매수 전 값');
  const v = cycleView({ signal: e.lastResult.signal, ready: true, price: 100000, now: b.now, position: e.state.position, cycle: e.state.cycle, params: e.params });
  assert.deepEqual([v.round, Math.round(v.spent), v.cycleNo, v.high], [1, 100000, 1, e.state.position.avgPrice]);
  await b.tick(95000);
  assert.equal(b.pos(), null);
  const after = cycleView({ signal: e.lastResult.signal, ready: true, price: 106000, now: b.now, position: e.state.position, cycle: e.state.cycle, params: e.params });
  assert.deepEqual([after.round, after.cycleNo, after.spent, after.trailLine], [0, 2, 0, null]);
});

test('kstWhen: 오전·오후·분', () => {
  assert.equal(kstWhen(Date.UTC(2026, 11, 24)), '12/24 오전 9시');
  assert.equal(kstWhen(Date.UTC(2026, 11, 24, 3, 15)), '12/24 오후 12:15');
  assert.equal(kstWhen(Date.UTC(2026, 11, 24, 15)), '12/25 오전 12시');
});

test('설정 창: 수익 보장 없음과 손해여도 모두 판다는 안내가 접히지 않은 채 보인다', () => {
  const dlg = html.slice(html.indexOf('<dialog id="slot-dialog"'));
  const at = dlg.indexOf('id="no-stop-note"');
  assert.ok(at > 0 && at < dlg.indexOf('<details'));
  const text = dlg.slice(at, dlg.indexOf('</p>', at));
  assert.match(text, /수익 보장 없음/);
  assert.match(text, /최고가에서 정한 만큼 내려오면 손해여도 모두 팔아요/);
});
