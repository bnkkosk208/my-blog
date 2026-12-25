// v2.11 모두 삭제(removeAllSlots) + 하단 바·계좌 카드 버튼
// 실행: node --test tests/delete-all.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { addSlot, removeAllSlots } from '../lib/slots.js';
import { oneSlotSettings } from './helpers.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function three() {
  const s = oneSlotSettings();
  addSlot(s, { market: 'KRW-ETH', max: 10 });
  addSlot(s, { market: 'KRW-XRP', max: 10 });
  return s;
}

test('보유 없으면 전부 지우고 기본 종목 하나를 새로 만든다(ID는 재사용 안 함)', () => {
  const s = three();
  const before = s.slots.map((x) => x.id);
  const r = removeAllSlots(s, { paper: { [before[1]]: { running: true, position: null } }, live: {} });
  assert.equal(r.ok, true);
  assert.deepEqual(r.removed, before);
  assert.deepEqual(r.kept, []);
  assert.ok(r.fresh);
  assert.deepEqual(s.slots.map((x) => x.market), ['KRW-BTC']);
  assert.ok(s.slots.every((x) => !before.includes(x.id)), '새 ID');
  assert.equal(s.selectedSlotId, s.slots[0].id);
});

test('보유 종목(두 모드 모두 확인)은 남기고 나머지만 지운다', () => {
  const s = three();
  const [a, b, c] = s.slots.map((x) => x.id);
  s.selectedSlotId = a;
  const r = removeAllSlots(s, { paper: { b: null, [b]: { position: { qty: 1 } } }, live: { [c]: { position: { qty: 2 } } } });
  assert.equal(r.ok, true);
  assert.deepEqual(r.removed, [a]);
  assert.deepEqual(r.kept, [b, c]);
  assert.equal(r.fresh, null);
  assert.deepEqual(s.slots.map((x) => x.id), [b, c]);
  assert.equal(s.selectedSlotId, b, '선택 종목이 지워지면 남은 첫 종목');
});

test('전부 보유 중이면 아무것도 안 지우고 이유를 알려 준다', () => {
  const s = three();
  const st = { paper: Object.fromEntries(s.slots.map((x) => [x.id, { position: { qty: 1 } }])), live: {} };
  const n = s.slots.length;
  const r = removeAllSlots(s, st);
  assert.equal(r.ok, false);
  assert.match(r.error, /매도한 뒤/);
  assert.equal(s.slots.length, n);
});

test('화면: 하단 바 모두 정지 옆에 모두 삭제, 계좌 카드는 청산 줄, 하단 바는 원래 버튼을 대신 누른다', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(html, /<div class="bot-buttons liquidate-row">\s*<button[^>]*id="del-all-btn"[^>]*>모두 삭제<\/button>/, '계좌 카드: 매도 없는 위험 버튼 줄');
  assert.match(html, /id="bar-halt-btn"[^>]*>모두 정지<\/button>\s*<button[^>]*id="bar-del-btn"[^>]*>모두 삭제<\/button>/);
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  assert.match(main, /\$\('bar-del-btn'\)\.addEventListener\('click', \(\) => \$\('del-all-btn'\)\.click\(\)\)/);
  assert.match(main, /confirmDialog\('모두 삭제'/, '확인 창을 거친다');
  assert.match(main, /\$\('bar-del-btn'\)\.disabled = \$\('del-all-btn'\)\.disabled/);
});
