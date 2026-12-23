// v2.6 종목 카드에서 모든 종목 동작 처리 · 봇 탭 제거(spec-card-actions.md 8장)
// 네트워크 없음. 실행: node --test tests/cards.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cardActionsView, acctDiffView } from '../ui/slots.js';
import { slotLockNote } from '../ui/slot-dialog.js';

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

test('cards-2 종목 설정 창 안에 폼·상태·버튼이 있고 안전장치는 접기가 아님', () => {
  const start = html.indexOf('<dialog id="slot-dialog"');
  assert.ok(start > 0, '#slot-dialog 없음');
  const dlg = html.slice(start, html.indexOf('</dialog>', start));
  assert.match(dlg, /aria-labelledby="slot-dialog-title"/);
  for (const id of ['slot-dialog-title', 'slot-edit-name', 'bot-config', 'start-btn', 'stop-btn', 'remove-slot-btn', 'remove-note', 'slot-dialog-close',
    'bot-status', 'bot-rsi', 'next-eval', 'indicator-line', 'queue-wait', 'acct-diff', 'slot-server-note', 'market-search', 'sl-on', 'tp-on', 'live-max-warning']) {
    assert.ok(dlg.includes(`id="${id}"`), `창 안에 ${id} 없음`);
  }
  assert.ok(!html.includes('market-select'), 'v2.16 선택 상자 제거');
  assert.ok(!/<details[^>]*slot-safety/.test(html), '안전장치가 <details>');
  assert.match(dlg, /<section class="slot-safety" id="slot-safety"[^>]*hidden>/); // v2.9.4 화면에서 숨김
  assert.match(dlg, /<div class="copy-row" hidden>/); // v2.9.4 설정 가져오기 숨김
  assert.ok(!dlg.includes('<details'), '창 안에 접는 칸 없음');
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

test('cards-8 매수선 도달인데 사지 않는 이유(buyHitNote)', async () => {
  const { buyHitNote } = await import('../ui/points.js');
  assert.equal(buyHitNote({ running: true }), null, '실행 중이고 막힌 게 없으면 그냥 도달');
  assert.equal(buyHitNote({ running: false }).text, '정지 중');
  assert.equal(buyHitNote({ running: true, enteredToday: true }).text, '오늘 매수함');
  assert.equal(buyHitNote({ running: false, enteredToday: true }).text, '오늘 매수함', '정지여도 오늘 진입이 먼저');
  assert.equal(buyHitNote({ running: true, exitOnly: true }).text, '한도로 중단');
  assert.equal(buyHitNote({ running: true, halted: true }).text, '한도로 중단');
});
