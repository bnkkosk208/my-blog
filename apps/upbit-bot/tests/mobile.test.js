// v2.7 모바일 기준 레이아웃: 정적 구조(index.html·style.css)와 순수 함수 검사
// 실행: node --test tests/mobile.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderAccountSummary, barRunView } from '../ui/slots.js';
import { keyboardLikelyOpen } from '../ui/slot-dialog.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(root, 'style.css'), 'utf8');

// id로 시작 태그부터 짝이 맞는 닫는 태그까지 잘라 낸다(같은 이름 태그 중첩 고려)
function block(id) {
  const at = html.indexOf(`id="${id}"`);
  assert.ok(at >= 0, `${id} 없음`);
  const open = html.lastIndexOf('<', at);
  const tag = html.slice(open + 1).match(/^[a-z0-9]+/)[0];
  const re = new RegExp(`<${tag}\\b|</${tag}>`, 'g');
  re.lastIndex = open;
  let depth = 0;
  let m;
  while ((m = re.exec(html))) {
    depth += m[0].startsWith('</') ? -1 : 1;
    if (depth === 0) return html.slice(open, m.index + m[0].length);
  }
  throw new Error(`${id} 닫는 태그 없음`);
}

// @media (조건) { ... } 블록 본문들
function mediaBodies(cond) {
  const out = [];
  let i = 0;
  while ((i = css.indexOf(`@media (${cond})`, i)) >= 0) {
    const start = css.indexOf('{', i);
    let depth = 0;
    for (let j = start; j < css.length; j++) {
      if (css[j] === '{') depth++;
      else if (css[j] === '}' && --depth === 0) { out.push(css.slice(start + 1, j)); i = j; break; }
    }
  }
  return out.join('\n');
}

test('viewport: viewport-fit=cover, 확대 막지 않음', () => {
  const m = html.match(/<meta name="viewport" content="([^"]+)">/);
  assert.ok(m);
  assert.match(m[1], /viewport-fit=cover/);
  assert.ok(!/maximum-scale/.test(m[1]));
  assert.ok(!/user-scalable=no/.test(m[1]));
});

test('계좌 접기: 펼치기 버튼 aria, 상세는 처음 hidden, 안전 상태·진행은 상세 밖', () => {
  assert.match(html, /<button type="button" class="acct-toggle" id="acct-toggle" aria-expanded="false" aria-controls="acct-detail">/);
  assert.match(html, /<div class="acct-detail" id="acct-detail" hidden>/);
  const detail = block('acct-detail');
  for (const id of ['halt-band', 'start-progress']) assert.ok(!detail.includes(`id="${id}"`), `${id}가 접힌 상세 안에 있음`);
  for (const id of ['account-summary', 'refresh-balance-btn', 'run-hint', 'bg-help']) assert.ok(detail.includes(`id="${id}"`), `${id}가 상세에 없음`);
  // 제목 안에 버튼(버튼 안에 제목 아님), 모드 표시 id 유지
  assert.ok(block('acct-title').includes('id="acct-toggle"'));
  assert.ok(block('acct-toggle').includes('id="account-mode"'));
});

test('청산은 시작 버튼 묶음과 분리, 하단 바에는 청산 없음', () => {
  const groups = [...html.matchAll(/<div class="bot-buttons([^"]*)"[^>]*>([\s\S]*?)<\/div>/g)];
  const startGroup = groups.find((g) => g[2].includes('id="start-all-btn"'));
  const liqGroup = groups.find((g) => g[2].includes('id="liquidate-btn"'));
  assert.ok(startGroup && liqGroup);
  assert.notEqual(startGroup, liqGroup);
  assert.ok(!startGroup[2].includes('liquidate'));
  assert.match(liqGroup[1], /liquidate-row/);
  assert.ok(!block('risk-bar').includes('liquidate'));
});

test('하단 바: 고지·대리 버튼이 있고 기존 id는 모두 남음', () => {
  const bar = block('risk-bar');
  for (const id of ['risk-more', 'risk-line', 'bar-run-btn', 'bar-halt-btn', 'app-version']) assert.ok(bar.includes(`id="${id}"`), `${id} 없음`);
  assert.ok(block('risk-line').includes('수익 보장 없음'));
  assert.match(bar, /id="bar-halt-btn" aria-label="모두 정지 \(매도하지 않음\)"/);
  for (const id of ['start-all-btn', 'stop-all-btn', 'halt-btn', 'liquidate-btn', 'app-version', 'app-version-2', 'acct-title', 'account-mode', 'risk-more']) {
    assert.equal(html.split(`id="${id}"`).length, 2, `${id}가 정확히 하나여야 함`);
  }
});

test('style.css: 599px 이하 하단 바 버튼·safe-area 여백, 넓으면 바 버튼 숨김', () => {
  const narrow = mediaBodies('max-width: 599px');
  assert.match(narrow, /\.bar-actions\s*\{\s*display:\s*flex/);
  assert.match(narrow, /\.layout\s*\{[^}]*padding-bottom:\s*calc\([^}]*env\(safe-area-inset-bottom\)/);
  assert.match(narrow, /\.risk-bar\s*\{[^}]*env\(safe-area-inset-bottom\)/);
  // 기본(600px 이상)은 숨김
  const outside = css.replace(/@media[^{]*\{(?:[^{}]*\{[^}]*\})*[^{}]*\}/g, '');
  assert.match(outside, /\.bar-actions\s*\{\s*display:\s*none/);
  // 959px 이하에서는 접혀 있으면 버튼 묶음 숨김
  assert.match(mediaBodies('max-width: 959px'), /\.account-card:not\(\.open\) \.acct-buttons\s*\{\s*display:\s*none/);
});

// ---- 가짜 DOM(renderAccountSummary용 최소 구현) ----
class FakeNode {
  constructor(tag) { this.tagName = tag; this.children = []; this.attrs = {}; this.className = ''; this.dataset = {}; this._text = ''; this.title = ''; }
  get firstChild() { return this.children[0] || null; }
  removeChild(c) { this.children.splice(this.children.indexOf(c), 1); }
  append(...cs) { for (const c of cs) this.children.push(typeof c === 'string' ? new FakeText(c) : c); }
  setAttribute(k, v) { this.attrs[k] = v; }
  addEventListener() {}
  set textContent(t) { this.children = []; this._text = String(t); }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
}
class FakeText { constructor(t) { this.textContent = t; } }
globalThis.Node = FakeNode;
globalThis.document = { createElement: (t) => new FakeNode(t), createTextNode: (t) => new FakeText(t) };

const sum = { total: 1_000_000, totalReturn: 0, krw: 1_000_000, totalCost: 0, holdingCount: 0, totalValue: 0, totalPnl: 0, realized: 0, dailyCount: 3, dailyMax: 20, running: 1, slotCount: 2, note: '' };

test('renderAccountSummary: compact 대상에 총자산·실행·오늘, 상세에서 총자산 줄 제외', () => {
  const box = new FakeNode('div');
  const totalEl = new FakeNode('span');
  const subEl = new FakeNode('span');
  renderAccountSummary(box, sum, { totalEl, subEl });
  assert.match(totalEl.textContent, /1,000,000원/);
  assert.match(subEl.textContent, /실행 1\/2/);
  assert.match(subEl.textContent, /오늘 3\/20회/);
  assert.match(subEl.textContent, /실현/, '보유가 없으면 실현');
  assert.match(subEl.textContent, /●/, '실행 중이면 점');
  assert.ok(!box.textContent.includes('총자산'));
  // 보유가 있으면 평가손익, 경고 표시
  renderAccountSummary(box, { ...sum, holdingCount: 1, totalCost: 10_000, totalValue: 11_000, totalPnl: 1_000, totalPnlPct: 0.1, running: 0, warn: '잔고 확인', priceWaiting: true }, { totalEl, subEl });
  assert.match(subEl.textContent, /평가손익 \+1,000원/);
  assert.match(subEl.textContent, /⚠ 잔고 확인/);
  assert.ok(!subEl.textContent.includes('●'));
  assert.match(totalEl.textContent, /\*$/);
});

test('renderAccountSummary: compact가 없으면 예전 출력(총자산 줄 포함)', () => {
  const box = new FakeNode('div');
  renderAccountSummary(box, { ...sum, priceWaiting: true });
  assert.match(box.textContent, /총자산1,000,000원/);
  assert.match(box.textContent, /일부 가격 대기/);
  assert.match(box.textContent, /실행1\/2/);
});

test('barRunView: 정지·부분 실행·시작 중·잠금', () => {
  assert.deepEqual(barRunView({ anyRunning: false, running: 0, slotCount: 3 }), { label: '▶ 전체 시작', sub: '', action: 'start', disabled: false, primary: true });
  const part = barRunView({ anyRunning: true, running: 2, slotCount: 5 });
  assert.equal(part.label, '■ 전체 정지');
  assert.equal(part.sub, '실행 2/5');
  assert.equal(part.action, 'stop');
  assert.equal(barRunView({ anyRunning: true, running: 5, slotCount: 5 }).sub, '');
  const st = barRunView({ starting: true, anyRunning: true, running: 1, slotCount: 2 });
  assert.equal(st.label, '시작 중…');
  assert.equal(st.disabled, true);
  assert.equal(barRunView({ anyRunning: false, startDisabled: true }).disabled, true);
  assert.equal(barRunView({ anyRunning: true, running: 1, slotCount: 1, stopDisabled: true }).disabled, true);
});

test('정적 숫자 칸(inputmode=decimal)에는 모두 enterkeyhint="done"', () => {
  const inputs = [...html.matchAll(/<input[^>]*inputmode="decimal"[^>]*>/g)].map((m) => m[0]);
  assert.ok(inputs.length >= 9);
  for (const t of inputs) assert.match(t, /enterkeyhint="done"/, t);
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  const dyn = [...main.matchAll(/V\.el\('input', \{[^}]*inputmode: 'decimal'[^}]*\}/g)].map((m) => m[0]);
  assert.equal(dyn.length, 2);
  for (const t of dyn) assert.match(t, /enterkeyhint: 'done'/);
});

test('keyboardLikelyOpen: 보이는 높이 75% 미만 + 입력 칸 포커스일 때만', () => {
  assert.equal(keyboardLikelyOpen(400, 844, true), true);
  assert.equal(keyboardLikelyOpen(400, 844, false), false);
  assert.equal(keyboardLikelyOpen(800, 844, true), false);
  assert.equal(keyboardLikelyOpen(0, 844, true), false);
});


test('v2.7 모의 계좌 10억: 예전 100만 원 계좌는 차액만 채우고 포지션 유지', async () => {
  const { PaperBroker, PAPER_INITIAL_KRW, topUpPaperAccount } = await import('../lib/brokers.js');
  assert.equal(PAPER_INITIAL_KRW, 1000000000);
  const old = { krw: 900000, coins: { BTC: { qty: 0.001, avgPrice: 100000000 } }, initialKrw: 1000000, createdAt: 1 };
  let saved = null;
  const b = new PaperBroker({ load: () => structuredClone(old), save: (a) => { saved = a; }, getPrice: () => 0, initialKrw: PAPER_INITIAL_KRW, topUp: true });
  assert.equal(b.account.krw, 900000 + 999000000);
  assert.equal(b.account.initialKrw, PAPER_INITIAL_KRW);
  assert.deepEqual(b.account.coins, old.coins);
  assert.ok(saved, '채우면 바로 저장');
  assert.equal(topUpPaperAccount(b.account, PAPER_INITIAL_KRW), false, '두 번 채우지 않음');
  const fresh = new PaperBroker({ load: () => null, getPrice: () => 0, initialKrw: PAPER_INITIAL_KRW, topUp: true });
  assert.equal(fresh.account.krw, PAPER_INITIAL_KRW);
});

test('Review v2.7 서버 엔진(모의): 예전 100만 원 계좌 import → 10억으로 한 번만 채움, 초기화하면 10억(업비트 요청 없음)', async () => {
  const fs2 = await import('node:fs');
  const os = await import('node:os');
  const { createEngineHost } = await import('../server/engine-host.js');
  const { defaultSettings2 } = await import('../lib/slots.js');
  const dir = fs2.mkdtempSync(path.join(os.tmpdir(), 'upbit-bot-mob-'));
  const file = path.join(dir, 'engine.json');
  const fake = async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => [], text: async () => '[]' });
  const mk = () => createEngineHost({ file, fetchImpl: fake, ordersFetch: fake, WebSocketImpl: null, log: () => {}, saveIntervalMs: 0, setTimer: () => 0 });
  const s2 = defaultSettings2();
  if (!s2.slots.length) s2.slots.push({ ...(await import('../lib/slots.js')).defaultSlot('s1'), market: 'KRW-BTC' });
  s2.slots[0].market = 'KRW-BTC';
  let host = mk();
  try {
    const imp = await host.handle('POST', '/api/engine/import', {
      mode: 'paper', settings2: s2,
      paper: { krw: 900000, coins: { BTC: { qty: 0.001, avgPrice: 100000000 } }, initialKrw: 1000000, createdAt: 1 }
    });
    assert.equal(imp.status, 200, JSON.stringify(imp.body));
    const acc = host.manager.broker.account;
    assert.equal(acc.krw, 900000 + 999000000);
    assert.equal(acc.initialKrw, 1000000000);
    assert.deepEqual(acc.coins, { BTC: { qty: 0.001, avgPrice: 100000000 } });
    host.shutdown();
    // 다시 켜도 두 번 채우지 않음
    host = mk();
    await host.boot();
    const again = host.manager ? host.manager.broker.account : null;
    assert.ok(again, "재시작 후 엔진"); assert.equal(again.krw, 900000 + 999000000);
    const r = await host.handle('POST', '/api/engine/paper/reset', {});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const b = host.manager.broker.account;
    assert.equal(b.krw, 1000000000);
    assert.deepEqual(b.coins, {});
  } finally {
    host.shutdown();
    fs2.rmSync(dir, { recursive: true, force: true });
  }
});

test('Review v2.7 실거래 브로커는 10억 변경과 무관(topUp 옵션·시작 금액 없음)', async () => {
  const { LiveBroker } = await import('../lib/brokers.js');
  const src = fs.readFileSync(path.join(root, 'lib/brokers.js'), 'utf8');
  const live = src.slice(src.indexOf('export class LiveBroker'));
  assert.ok(!/topUp|PAPER_INITIAL_KRW|initialKrw/.test(live));
  assert.equal(new LiveBroker({ baseUrl: '', getToken: () => '' }).kind, 'live');
});

test('v2.9.2 설정 창 현재가: 스크롤 본문 밖(머리글과 본문 사이)에 있어 항상 보인다', () => {
  const dlg = block('slot-dialog');
  const at = dlg.indexOf('id="dlg-price"');
  assert.ok(at > dlg.indexOf('id="slot-dialog-x"'));
  assert.ok(at < dlg.indexOf('class="slot-dialog-body"'));
  assert.match(css, /\.slot-dialog-price \{ flex: none;/);
});

test('v2.9.3 설정 창 현재가 옆에 전일 종가를 보여 준다', () => {
  const dlg = block('slot-dialog');
  const price = dlg.indexOf('id="dlg-price"');
  const prev = dlg.indexOf('id="dlg-prev-close"');
  assert.ok(prev > price && prev < dlg.indexOf('class="slot-dialog-body"'));
  assert.match(fs.readFileSync(path.join(root, 'lib/upbit-public.js'), 'utf8'), /prevClose: Number\(x\.prev_closing_price\)/);
});
