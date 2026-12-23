// v2.16 종목 검색 콤보박스: 검색 순서·Enter·닫기·목록 시세 요청 규칙·매매 분리(spec-market-search.md 6.1)
// 네트워크 없음(가짜 응답·가짜 DOM). 실행: node --test tests/market-search.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, ORIGIN_INTERVAL_MS } from '../lib/upbit-public.js';
import {
  chosungOf, searchMarkets, pickQuote, quotePlan, createQuoteStore, createMarketPicker,
  QUOTE_REUSE_MS, QUOTE_STALE_MS, QUOTE_FAIL_MS, QUOTE_BLOCK_MS
} from '../ui/market-picker.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const M = (code, korean, english, warning = false) => ({ market: `KRW-${code}`, korean, english, warning });
const MARKETS = [
  M('BTC', '비트코인', 'Bitcoin'), M('ETC', '이더리움클래식', 'Ethereum Classic'), M('ETH', '이더리움', 'Ethereum'),
  M('BCH', '비트코인캐시', 'Bitcoin Cash'), M('XRP', '엑스알피(리플)', 'XRP'), M('ETHFI', '이더파이', 'Ether.fi', true)
];
const codes = (list) => list.map((m) => m.market.slice(4));

// ---- 검색 ----
test('검색: 한글·영문·코드·대소문자·공백, 완전히 같음 → 앞부분 → 포함, 짧은 이름 먼저', () => {
  assert.deepEqual(codes(searchMarkets(MARKETS, '이더')), ['ETH', 'ETHFI', 'ETC']);
  assert.deepEqual(codes(searchMarkets(MARKETS, ' 이더 리움 ')), ['ETH', 'ETC']);
  assert.deepEqual(codes(searchMarkets(MARKETS, 'ETHEREUM classic')), ['ETC']);
  assert.equal(codes(searchMarkets(MARKETS, 'eth'))[0], 'ETH', '코드가 똑같은 종목이 먼저');
  assert.deepEqual(codes(searchMarkets(MARKETS, 'krw-btc')), ['BTC']);
  assert.deepEqual(codes(searchMarkets(MARKETS, '리플')), ['XRP']);
  assert.deepEqual(searchMarkets(MARKETS, 'w'), [], "모든 코드에 있는 'KRW-'로는 맞지 않음");
  assert.deepEqual(searchMarkets(MARKETS, '없는종목'), []);
  assert.deepEqual(codes(searchMarkets(MARKETS, '')), codes(MARKETS), '빈 검색어는 업비트 순서');
});

test('초성 검색: 초성만일 때, 겹받침으로 묶인 글자도 나눠서', () => {
  assert.equal(chosungOf('비트코인'), 'ㅂㅌㅋㅇ');
  assert.deepEqual(codes(searchMarkets(MARKETS, 'ㅂㅌㅋㅇ')), ['BTC', 'BCH']);
  assert.deepEqual(codes(searchMarkets(MARKETS, 'ㅇㄷㄹ')), ['ETH', 'ETC']);
  assert.deepEqual(codes(searchMarkets([M('BSV', '비트코인에스브이', 'Bitcoin SV'), M('X', '보상', 'X')], 'ㅄ')), ['X']);
  assert.deepEqual(searchMarkets(MARKETS, 'ㅂ트'), []);
});

// ---- 시세 값 ----
test('pickQuote: 실시간은 목록 시세보다 오래되지 않았을 때만, 3분 넘으면 없음', () => {
  const now = 10_000_000;
  const snap = { price: 100, changeRate: 0.01, ts: now - 5000 };
  assert.equal(pickQuote({ live: { price: 101, changeRate: 0, ts: now - 1000 }, snap, snapAt: now, now }).price, 101);
  assert.equal(pickQuote({ live: { price: 90, changeRate: 0, ts: now - 6000 }, snap, snapAt: now, now }).price, 100, '옛 실시간 값');
  assert.equal(pickQuote({ live: { price: 90, ts: now - QUOTE_STALE_MS - 1 }, now }), null);
  assert.equal(pickQuote({ snap: { ...snap, ts: 1 }, snapAt: now - 1000, now }).price, 100, '거래가 뜸한 종목은 받은 시각 기준');
  assert.equal(pickQuote({ snap, snapAt: now - QUOTE_STALE_MS - 1, now }), null);
  assert.equal(pickQuote({ now }), null);
});

// ---- 요청 규칙 ----
test('quotePlan: 30초 재사용, 끊기면 여는 순간만(60초 초과), 숨김·닫힘·대기 중·쉬는 중엔 없음', () => {
  const now = 1_000_000;
  const base = { open: true, live: true, now };
  assert.equal(quotePlan(base), true);
  assert.equal(quotePlan({ ...base, at: now - QUOTE_REUSE_MS + 1, opening: true }), false);
  assert.equal(quotePlan({ ...base, at: now - QUOTE_REUSE_MS }), true);
  for (const x of [{ open: false }, { visible: false }, { pending: true }, { blockedUntil: now + 1 }]) assert.equal(quotePlan({ ...base, opening: true, ...x }), false);
  const cut = { ...base, live: false };
  assert.equal(quotePlan({ ...cut, at: now - 500_000 }), false, '자동 갱신 없음');
  assert.equal(quotePlan({ ...cut, opening: true, at: now - 59_000 }), false);
  assert.equal(quotePlan({ ...cut, opening: true, at: now - 61_000 }), true);
  assert.equal(quotePlan({ ...cut, opening: true }), true);
});

const row = (market, price = 100, rate = 0.0124) => ({ market, trade_price: price, signed_change_rate: rate, signed_change_price: 1, prev_closing_price: 99, trade_timestamp: Date.now() });

test('목록 시세 저장소: 실패 60초·418 10분 쉼, 예외를 밖으로 내지 않음, 다시 성공하면 회복', async () => {
  for (const [status, rest] of [[0, QUOTE_FAIL_MS], [429, QUOTE_FAIL_MS], [418, QUOTE_BLOCK_MS]]) {
    let t = 5_000_000;
    let calls = 0;
    let fail = true;
    const store = createQuoteStore({ now: () => t, fetchAll: async () => { calls += 1; if (fail) throw Object.assign(new Error('x'), { status }); return [row('KRW-BTC')]; } });
    assert.equal(store.check({ open: true, live: true }), true);
    assert.equal(store.check({ open: true, live: true }), false, '진행 중에는 하나만');
    assert.match(store.note(), /받는 중/);
    await wait(1);
    assert.match(store.note(), /못 받았어요 · 검색과 선택은 돼요/);
    t += rest - 1;
    assert.equal(store.check({ open: true, live: true, opening: true }), false, `${status} 쉬는 중`);
    t += 1;
    fail = false;
    assert.equal(store.check({ open: true, live: true }), true);
    await wait(1);
    assert.equal(calls, 2);
    assert.equal(store.quote('KRW-BTC').price, 100);
    assert.match(store.note(), /업비트 원화 시세 · \d\d:\d\d:\d\d 기준/);
  }
});

test('getAllTickers: 1건·KRW·P1과 미리보기 캔들(P2)보다 뒤·전송 간격 10.5초 이상', async () => {
  let t = 1_000_000;
  const sent = [];
  const client = createPublicClient({
    minIntervalMs: ORIGIN_INTERVAL_MS,
    now: () => t,
    sleep: async (ms) => { t += ms; },
    fetchImpl: async (url) => { sent.push([url, t]); return { ok: true, status: 200, headers: { get: () => null }, json: async () => [] }; }
  });
  await Promise.all([
    client.getMarkets(),
    client.getAllTickers(),
    client.getAllTickers(),
    client.getCandles('days', 'KRW-XRP', 200, undefined, { priority: 2 }),
    client.getCandles('days', 'KRW-BTC', 200, undefined, { priority: 1 })
  ]);
  assert.equal(sent.length, 4, '같은 목록 시세 요청은 1건');
  assert.match(sent[1][0], /candles\/days\?market=KRW-BTC/);
  assert.match(sent[2][0], /candles\/days\?market=KRW-XRP/);
  assert.match(sent[3][0], /\/v1\/ticker\/all\?quote_currencies=KRW$/);
  for (let i = 1; i < sent.length; i++) assert.ok(sent[i][1] - sent[i - 1][1] >= ORIGIN_INTERVAL_MS);
});

// ---- 화면(가짜 DOM 최소 구현) ----
class FakeText { constructor(t) { this.textContent = t; } }
class FakeEl {
  constructor(tag, id = '') {
    Object.assign(this, { tagName: tag.toUpperCase(), id, children: [], parent: null, attrs: {}, dataset: {}, on: {}, _text: '', value: '', placeholder: '', hidden: false, disabled: false, scrollTop: 0, offsetTop: 0, offsetHeight: 52, clientHeight: 360 });
    const set = new Set();
    this.classList = { add: (...c) => c.forEach((x) => set.add(x)), remove: (...c) => c.forEach((x) => set.delete(x)), contains: (c) => set.has(c), toggle: (c, on) => (on ? set.add(c) : set.delete(c)) };
  }
  set className(v) { String(v).split(' ').filter(Boolean).forEach((c) => this.classList.add(c)); }
  get firstChild() { return this.children[0] || null; }
  removeChild(c) { this.children.splice(this.children.indexOf(c), 1); c.parent = null; }
  append(...cs) { for (const c of cs) { c.parent = this; this.children.push(c); } }
  setAttribute(k, v) { if (k === 'id') this.id = v; this.attrs[k] = v; }
  removeAttribute(k) { delete this.attrs[k]; }
  set textContent(t) { this.children = []; this._text = String(t); }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(' '); }
  contains(n) { for (let x = n; x; x = x.parent) if (x === this) return true; return false; }
  closest() { for (let x = this; x; x = x.parent) if (x.dataset?.market) return x; return null; }
  matches() { return this.disabled; }
  addEventListener(t, fn) { (this.on[t] ||= []).push(fn); }
  removeEventListener(t, fn) { this.on[t] = (this.on[t] || []).filter((x) => x !== fn); }
  fire(type, props = {}) {
    const e = { type, target: this, defaultPrevented: false, stopped: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; }, ...props };
    if (type === 'click') for (const fn of [...(document.on.click || [])]) fn(e);
    for (let x = this; x && !e.stopped; x = x.parent) for (const fn of [...(x.on[type] || [])]) fn(e);
    return e;
  }
  focus() { if (document.activeElement === this) return; document.activeElement = this; this.fire('focus'); }
  blur() { if (document.activeElement !== this) return; document.activeElement = null; this.fire('blur'); }
}

function setup(t, { slots, fetchAll = async () => MARKETS.map((m) => row(m.market)), live = {}, feedLive = true, coarse = false, onPick } = {}) {
  globalThis.Node = FakeEl;
  globalThis.document = Object.assign(new FakeEl('document'), { activeElement: null, visibilityState: 'visible', createElement: (x) => new FakeEl(x), createTextNode: (x) => new FakeText(x) });
  globalThis.matchMedia = () => ({ matches: coarse });
  const els = {};
  for (const k of ['dlg', 'root', 'input', 'go', 'current', 'panel', 'note', 'list', 'empty', 'count']) els[k] = new FakeEl('div', k);
  els.panel.hidden = true;
  els.dlg.append(els.root);
  els.root.append(els.input, els.go, els.panel);
  els.panel.append(els.note, els.list, els.empty);
  const state = { slots: slots || [{ id: 's1', market: 'KRW-BTC' }, { id: 's2', market: 'KRW-ETHFI' }], sel: 0 };
  const picks = [];
  const picker = createMarketPicker({
    els, fetchAll,
    getMarkets: () => MARKETS,
    getState: () => ({ slot: state.slots[state.sel], slots: state.slots }),
    getLive: (m) => live[m] || null,
    isFeedLive: () => feedLive,
    onPick: (m) => { picks.push(m); if (onPick) onPick(m); else { state.slots[state.sel].market = m; picker.refresh(); } }
  });
  picker.refresh();
  t.after(() => picker.close());
  const type = (text) => { els.input.focus(); els.input.value = text; els.input.fire('input'); };
  const key = (k, props = {}) => els.input.fire('keydown', { key: k, ...props });
  const rowsNow = () => els.list.children.map((n) => n.dataset.market.slice(4));
  return { els, state, picks, picker, type, key, rowsNow, rowOf: (c) => els.list.children.find((n) => n.dataset.market === `KRW-${c}`) };
}

test('열기: 포커스만으로는 안 열리고, 칸은 비어 검색 안내만 보이며 현재 종목은 위에 따로 보임', (t) => {
  const { els, picker, key, rowsNow, rowOf } = setup(t);
  assert.equal(els.input.value, '');
  assert.equal(els.current.textContent, '현재 비트코인 KRW-BTC');
  els.input.focus();
  assert.equal(picker.isOpen, false);
  els.input.blur();
  assert.equal(els.input.value, '');
  els.input.focus();
  key('ArrowDown');
  assert.equal(picker.isOpen, true);
  assert.equal(els.input.attrs['aria-expanded'], 'true');
  assert.deepEqual(rowsNow(), codes(MARKETS));
  assert.match(rowOf('BTC').textContent, /✓ 선택됨/);
  assert.match(rowOf('ETHFI').textContent, /유의.*슬롯 2 사용 중/);
  assert.equal(rowOf('ETHFI').attrs['aria-disabled'], 'true');
});

test('Enter: 첫 선택 가능 항목, 안 맞는 현재 종목은 빠짐, 고른 뒤 검색어 지움, 터치는 포커스 뺌', (t) => {
  const { els, picks, picker, type, key, rowsNow } = setup(t, { coarse: true });
  type('이더파');
  assert.deepEqual(rowsNow(), ['ETHFI']);
  key('Enter');
  assert.deepEqual(picks, [], '사용 중인 종목은 고르지 않음');
  type('이더');
  assert.deepEqual(rowsNow(), ['ETH', 'ETHFI', 'ETC']);
  key('ArrowDown');
  assert.equal(els.input.attrs['aria-activedescendant'], 'mk-KRW-ETC', '사용 중인 줄은 건너뜀');
  key('ArrowUp');
  key('Enter');
  assert.deepEqual(picks, ['KRW-ETH']);
  assert.equal(picker.isOpen, false);
  assert.equal(document.activeElement, null);
  assert.equal(els.input.value, '');
  assert.equal(els.current.textContent, '현재 이더리움 KRW-ETH');
  els.input.fire('click');
  assert.deepEqual(rowsNow(), codes(MARKETS), '다시 열면 이전 검색어 없음');
});

test('Enter: 빈 검색어는 선택 안 함, 방향키로 고르면 선택, 현재 종목은 닫기만, 결과 없음 안내', (t) => {
  const { els, picks, picker, type, key, rowOf } = setup(t);
  els.input.focus();
  els.input.fire('click');
  key('Enter');
  assert.deepEqual(picks, []);
  assert.equal(picker.isOpen, true);
  key('ArrowDown');
  key('Enter');
  assert.deepEqual(picks, [], '첫 줄은 현재 종목');
  assert.equal(picker.isOpen, false);
  type('없는것');
  assert.equal(els.empty.textContent, "'없는것'와 맞는 종목이 없어요");
  assert.equal(els.list.hidden, true);
  key('Enter');
  assert.deepEqual(picks, []);
  type('');
  rowOf('ETHFI').fire('click');
  assert.deepEqual(picks, []);
  rowOf('XRP').children[0].fire('click');
  assert.deepEqual(picks, ['KRW-XRP']);
  assert.equal(document.activeElement, els.input, 'PC는 칸에 포커스 유지');
});

test('한글 조합 중 Enter: 조합이 끝난 뒤 최신 검색어로 정확히 한 번', async (t) => {
  for (const after of ['none', 'enter']) {
    const { els, picks, type, key } = setup(t);
    els.input.focus();
    els.input.fire('compositionstart');
    type('이');
    key('Enter', { isComposing: true });
    assert.deepEqual(picks, []);
    els.input.value = '이더';
    els.input.fire('compositionend');
    if (after === 'enter') key('Enter');
    await wait(10);
    key('Enter');
    await wait(350);
    assert.deepEqual(picks, ['KRW-ETH'], after);
  }
  // 조합을 끝내지 않는 키보드에서도 반응한다
  const { els, picks, type, key } = setup(t);
  els.input.fire('compositionstart');
  type('이더');
  key('Enter', { isComposing: true });
  await wait(350);
  assert.deepEqual(picks, ['KRW-ETH']);
  // (Review) 대신 실행한 뒤 늦게 온 확정 글자로 목록이 다시 열리거나 두 번 고르지 않는다
  type('이더');
  els.input.fire('compositionend');
  await wait(10);
  assert.equal(els.input.attrs['aria-expanded'], 'false');
  assert.equal(els.input.value, '');
  assert.deepEqual(picks, ['KRW-ETH']);
  // 그다음 새로 치는 글자는 그대로 검색한다
  key('ㅅ');
  type('비트');
  assert.equal(els.input.attrs['aria-expanded'], 'true');
});

test('닫기: Esc·cancel은 목록만 먼저, 바깥 누르기·Tab, 갈 곳 없는 blur는 유지, 잠금이면 안 열림', (t) => {
  const { els, picker, type, key, state } = setup(t);
  type('이더');
  let e = key('Escape');
  assert.ok(e.defaultPrevented && e.stopped);
  assert.equal(picker.isOpen, false);
  assert.equal(els.input.value, '');
  assert.equal(key('Escape').defaultPrevented, false, '두 번째는 창으로');
  type('이더');
  assert.equal(els.dlg.fire('cancel').defaultPrevented, true);
  assert.equal(picker.isOpen, false);
  assert.equal(els.dlg.fire('cancel').defaultPrevented, false);
  type('이더');
  els.input.blur();
  assert.equal(picker.isOpen, true, 'iPhone 완료');
  assert.equal(els.input.value, '이더');
  els.dlg.fire('click');
  assert.equal(picker.isOpen, false);
  type('이더');
  assert.equal(key('Tab').defaultPrevented, false);
  assert.equal(picker.isOpen, false);
  type('이더');
  state.sel = 1;
  picker.refresh();
  assert.equal(picker.isOpen, false, '다른 슬롯');
  type('이더');
  els.input.disabled = true;
  picker.syncLock();
  assert.equal(picker.isOpen, false);
  assert.equal(els.input.value, '');
  assert.equal(els.current.textContent, '현재 이더파이 KRW-ETHFI');
  els.input.fire('click');
  assert.equal(picker.isOpen, false);
});

test('목록 가격: 1건으로 전부, 부호·색, 구독 중 종목만 실시간, 실패해도 검색·선택 가능, 실시간 원본은 그대로', async (t) => {
  let calls = 0;
  const live = { 'KRW-BTC': { price: 200, changeRate: -0.01, ts: Date.now() + 1000 }, 'KRW-XRP': { price: 1, changeRate: 0, ts: Date.now() + 1000 } };
  const before = JSON.stringify(live);
  const a = setup(t, { live, fetchAll: async () => { calls += 1; return MARKETS.map((m) => row(m.market)); } });
  a.els.input.fire('click');
  assert.match(a.rowOf('ETH').textContent, /–/);
  assert.match(a.els.note.textContent, /받는 중/);
  const node = a.rowOf('ETH');
  await wait(1);
  assert.equal(a.rowOf('ETH'), node, '가격이 와도 줄을 다시 만들지 않음');
  assert.match(node.textContent, /100.*\+1\.24%/);
  assert.ok(node.children[1].classList.contains('up'));
  assert.match(a.rowOf('BTC').textContent, /200.*−1\.00%/);
  assert.match(a.rowOf('XRP').textContent, /100/, '구독하지 않는 종목의 옛 실시간 값은 쓰지 않음');
  for (let i = 0; i < 5; i++) { a.picker.close(); a.els.input.fire('click'); }
  assert.equal(calls, 1);
  assert.equal(JSON.stringify(live), before);

  const b = setup(t, { fetchAll: async () => { throw Object.assign(new Error('x'), { status: 418 }); } });
  b.type('이더');
  await wait(1);
  assert.match(b.els.note.textContent, /못 받았어요/);
  b.key('Enter');
  assert.deepEqual(b.picks, ['KRW-ETH']);
});

// ---- 구조 ----
test('매매 분리: 목록 시세 모듈은 매매 쪽 이름을 모르고, main.js는 getAllTickers를 picker에만 넘긴다', () => {
  const src = read('ui/market-picker.js').replace(/\/\/.*|\/\*[\s\S]*?\*\//g, '');
  assert.ok(!/onDataError|onTicker|onPrice|manager|localStorage|app\.|innerHTML/.test(src));
  const main = read('main.js');
  assert.equal(main.match(/getAllTickers/g).length, 1);
  assert.match(main, /fetchAll: \(\) => client\.getAllTickers\(\)/);
});

test('구조: market-select 없음, 콤보박스 속성, 돋보기 키', () => {
  for (const f of ['index.html', 'main.js', 'style.css', 'ui/slot-dialog.js']) assert.ok(!read(f).includes('market-select'), f);
  const html = read('index.html');
  const input = html.match(/<input id="market-search"[^>]*>/)[0];
  for (const a of ['type="search"', 'role="combobox"', 'aria-expanded="false"', 'aria-controls="market-list"', 'aria-autocomplete="list"', 'enterkeyhint="search"', 'autocomplete="off"']) assert.ok(input.includes(a), a);
  assert.match(html, /id="market-list" role="listbox"/);
  assert.match(html, /<label [^>]*for="market-search">종목 검색<\/label>/);
  assert.ok(html.includes('placeholder="이름·초성·코드로 검색"'));
});
