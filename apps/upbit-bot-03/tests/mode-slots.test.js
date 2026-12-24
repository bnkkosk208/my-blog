// v2.12 모드별 종목 목록(slotsForMode) + 계좌 펼침 화살표
// 실행: node --test tests/mode-slots.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { addSlot, slotsForMode, normalizeSettings2 } from '../lib/slots.js';
import { oneSlotSettings } from './helpers.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function paperList() {
  const s = oneSlotSettings();
  addSlot(s, { market: 'KRW-ETH', max: 10 });
  addSlot(s, { market: 'KRW-XRP', max: 10 });
  return s;
}

test('예전 공용 목록: 처음 부르면 지금 모드 목록으로 표시만 한다', () => {
  const s = paperList();
  assert.deepEqual(slotsForMode(s, 'paper'), { changed: true });
  assert.equal(s.slotsMode, 'paper');
  assert.equal(s.slots.length, 3);
  assert.deepEqual(slotsForMode(s, 'paper'), { changed: false });
});

test('실거래로 처음 가면 기본 종목 BTC·ETH(새 ID), 모의로 돌아오면 원래 목록 그대로', () => {
  const s = paperList();
  slotsForMode(s, 'paper');
  const ids = s.slots.map((x) => x.id);
  s.selectedSlotId = ids[1];
  slotsForMode(s, 'live');
  assert.equal(s.slotsMode, 'live');
  assert.deepEqual(s.slots.map((x) => [x.market, x.strategyId]), [['KRW-BTC', 'infinite'], ['KRW-ETH', 'infinite']]);
  assert.ok(s.slots.every((x) => !ids.includes(x.id)));
  assert.equal(s.selectedSlotId, s.slots[0].id);
  addSlot(s, { market: 'KRW-SOL', max: 10 });
  const liveIds = s.slots.map((x) => x.id);
  slotsForMode(s, 'paper');
  assert.deepEqual(s.slots.map((x) => x.id), ids);
  assert.equal(s.selectedSlotId, ids[1], '선택 종목도 복원');
  slotsForMode(s, 'live');
  assert.deepEqual(s.slots.map((x) => x.id), liveIds, '실거래 목록도 복원');
});

test('예전 공용 목록에서 실거래로: 실거래로 보유 중인 종목은 옮겨 가고 모의 목록에서는 빠진다', () => {
  const s = paperList();
  slotsForMode(s, 'paper');
  const [a, b, c] = s.slots.map((x) => x.id);
  slotsForMode(s, 'live', { paper: { [c]: { position: { qty: 1 } } }, live: { [b]: { position: { qty: 1 } }, [c]: { position: { qty: 2 } } } });
  assert.deepEqual(s.slots.map((x) => x.id), [b, c]);
  assert.deepEqual(s.parked.slots.map((x) => x.id), [a, c], '모의에서도 보유 중인 c는 양쪽에');
});

test('normalizeSettings2가 slotsMode·parked를 보존하고 nextSlotNo는 두 목록 모두보다 크다', () => {
  const s = paperList();
  slotsForMode(s, 'paper');
  slotsForMode(s, 'live');
  const n = normalizeSettings2(JSON.parse(JSON.stringify(s)));
  assert.equal(n.slotsMode, 'live');
  assert.equal(n.parked.mode, 'paper');
  assert.equal(n.parked.slots.length, 3);
  const all = [...n.slots, ...n.parked.slots].map((x) => Number(x.id.slice(1)));
  assert.ok(n.nextSlotNo > Math.max(...all));
  // 잘못된 parked(같은 모드)는 버린다
  const bad = normalizeSettings2({ ...JSON.parse(JSON.stringify(s)), parked: { mode: 'live', slots: s.parked.slots } });
  assert.equal(bad.parked, undefined);
});

test('화면: 계좌 펼침 화살표는 별도 요소(동그란 버튼), 펼치면 돌아간다', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(html, /id="acct-toggle"[\s\S]*?<span class="acct-chev" aria-hidden="true"><\/span>\s*<\/button>/);
  const css = fs.readFileSync(path.join(root, 'style.css'), 'utf8');
  assert.match(css, /\.acct-chev \{[^}]*border-radius: 50%/);
  assert.match(css, /\[aria-expanded="true"\] \.acct-chev::before/);
  assert.ok(!/\.acct-toggle::after/.test(css), '옛 작은 화살표 제거');
});
