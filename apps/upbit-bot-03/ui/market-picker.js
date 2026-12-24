// 종목 검색 콤보박스(v2.16): 검색칸 하나 + 아래로 펼쳐지는 목록(현재가·전일 대비 등락률)
// 목록 시세는 화면 표시 전용이다. 이 파일 안의 캐시에만 두고 매매 쪽(가격·엔진·저장소)에는 넘기지 않는다
import { normalizeTicker } from '../lib/upbit-public.js';
import { formatKst } from '../lib/candles.js';
import * as V from './views.js';

export const QUOTE_REUSE_MS = 30000; // 이 안에 받은 값은 다시 쓰고, 열린 동안 갱신 간격도 같다(S3)
export const QUOTE_CUT_REUSE_MS = 60000; // 실시간이 끊겼을 때는 이보다 오래된 값만 여는 순간 1회 새로 받는다
export const QUOTE_STALE_MS = 180000; // 이보다 오래된 가격은 '–'
export const QUOTE_FAIL_MS = 60000;
export const QUOTE_BLOCK_MS = 600000; // 418(일시 차단)
const COMPOSE_WAIT_MS = 300;
const NO_VALUE = '–';

// ---------- 검색(순수) ----------
const CHOSUNG = 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ';
// 한글 키보드는 초성만 이어 치면 겹받침으로 묶는다(ㅂㅅ → ㅄ). 찾기 전에 다시 나눈다
const CLUSTERS = { ㄳ: 'ㄱㅅ', ㄵ: 'ㄴㅈ', ㄶ: 'ㄴㅎ', ㄺ: 'ㄹㄱ', ㄻ: 'ㄹㅁ', ㄼ: 'ㄹㅂ', ㄽ: 'ㄹㅅ', ㄾ: 'ㄹㅌ', ㄿ: 'ㄹㅍ', ㅀ: 'ㄹㅎ', ㅄ: 'ㅂㅅ' };

const norm = (s) => String(s || '').normalize('NFC').toLowerCase().replace(/\s+/g, '');

export function chosungOf(text) {
  return [...norm(text)].map((c) => {
    const i = c.charCodeAt(0) - 0xac00;
    return i >= 0 && i < 11172 ? CHOSUNG[Math.floor(i / 588)] : c;
  }).join('');
}

/**
 * 한글·영문 이름과 코드에서 찾는다. 완전히 같음 → 앞부분 → 중간 포함, 같은 등급은 짧은 이름 → 업비트 순서
 * 검색어가 초성뿐이면 한글 이름의 초성에서 찾는다. 빈 검색어는 받은 순서 그대로
 */
export function searchMarkets(markets, query = '') {
  const q = norm(query);
  if (!q) return [...(markets || [])];
  const cho = q.replace(/[ㄳㄵㄶㄺㄻㄼㄽㄾㄿㅀㅄ]/g, (c) => CLUSTERS[c]);
  const onlyCho = [...cho].every((c) => CHOSUNG.includes(c));
  const found = [];
  (markets || []).forEach((m, order) => {
    const code = norm(m.market);
    let fields;
    if (onlyCho) fields = [[chosungOf(m.korean), cho]];
    else {
      fields = [[norm(m.korean), q], [norm(m.english), q], [code.replace(/^krw-/, ''), q]];
      // 'KRW-'는 모든 코드에 있으므로 krw로 시작하는 검색어일 때만 전체 코드와 견준다
      if (q.startsWith('krw')) fields.push([code, q]);
    }
    let rank = 3;
    for (const [text, want] of fields) {
      if (!text) continue;
      if (text === want) rank = 0;
      else if (text.startsWith(want)) rank = Math.min(rank, 1);
      else if (text.includes(want)) rank = Math.min(rank, 2);
    }
    if (rank < 3) found.push({ m, rank, len: (m.korean || m.english || m.market).length, order });
  });
  return found.sort((a, b) => a.rank - b.rank || a.len - b.len || a.order - b.order).map((x) => x.m);
}

// ---------- 시세(순수 + 캐시) ----------
/**
 * 줄에 보여 줄 시세. 실시간 값(live)은 목록 시세보다 오래되지 않았을 때만 우선한다
 * (종목을 바꿔도 옛 실시간 값이 남아 있기 때문). 둘 다 없거나 오래됐으면 null
 */
export function pickQuote({ live = null, snap = null, snapAt = 0, now }) {
  const liveOk = live?.price > 0 && now - live.ts <= QUOTE_STALE_MS && !(snap && live.ts < snap.ts);
  if (liveOk) return { price: live.price, changeRate: live.changeRate };
  // 거래가 뜸한 종목은 체결 시각이 오래될 수 있어, 목록 시세는 받은 시각으로 신선도를 본다
  if (snap?.price > 0 && now - snapAt <= QUOTE_STALE_MS) return { price: snap.price, changeRate: snap.changeRate };
  return null;
}

/** 지금 목록 시세를 요청할지. opening: 목록을 연 뒤 첫 판단인지 */
export function quotePlan({ open, opening = false, visible = true, live = false, pending = false, at = 0, blockedUntil = 0, now }) {
  if (!open || !visible || pending || now < blockedUntil) return false;
  const age = at ? now - at : Infinity;
  if (live) return age >= QUOTE_REUSE_MS;
  // 실시간이 끊긴 동안은 손절 판정용 폴링과 줄을 다투지 않게 자동 갱신하지 않는다
  return opening && age > QUOTE_CUT_REUSE_MS;
}

/** 목록 시세 캐시. fetchAll: 원화 종목 전체 시세를 1건으로 받는 함수 */
export function createQuoteStore({ fetchAll, now = () => Date.now(), onChange = () => {} }) {
  const st = { rows: new Map(), at: 0, pending: false, failed: false, blockedUntil: 0 };

  function check(cond) {
    if (!quotePlan({ ...cond, pending: st.pending, at: st.at, blockedUntil: st.blockedUntil, now: now() })) return false;
    st.pending = true;
    Promise.resolve().then(fetchAll).then((list) => {
      const rows = new Map();
      for (const x of Array.isArray(list) ? list : []) {
        const t = normalizeTicker(x);
        if (t.price > 0) rows.set(t.market, t);
      }
      if (!rows.size) throw new Error('빈 응답');
      st.rows = rows;
      st.at = now();
      st.failed = false;
    }).catch((e) => {
      // 표시용 요청이라 여기서 쉬기만 한다(매매를 멈추는 오류 처리로 넘기지 않음)
      st.failed = true;
      st.blockedUntil = now() + (e?.status === 418 ? QUOTE_BLOCK_MS : QUOTE_FAIL_MS);
    }).then(() => {
      st.pending = false;
      onChange();
    });
    return true;
  }

  function note() {
    if (st.at && now() - st.at <= QUOTE_STALE_MS) return `업비트 원화 시세 · ${formatKst(st.at)} 기준`;
    if (st.pending || (!st.at && !st.failed)) return '시세 받는 중…';
    return '시세를 못 받았어요 · 검색과 선택은 돼요';
  }

  return {
    check,
    note,
    quote: (market, live) => pickQuote({ live, snap: st.rows.get(market) || null, snapAt: st.at, now: now() })
  };
}

// ---------- 화면 ----------
/**
 * @param {object} o
 * @param {Record<string, HTMLElement>} o.els { dlg, root, input, go, panel, note, list, empty, count }
 * @param {()=>Array} o.getMarkets 원화 종목 목록
 * @param {()=>{slot:object, slots:Array}} o.getState 선택 슬롯과 전체 슬롯
 * @param {(market:string)=>object|null} o.getLive 이미 받은 실시간 시세(읽기만)
 * @param {()=>boolean} o.isFeedLive 실시간 연결 중인지
 * @param {()=>Promise<Array>} o.fetchAll 원화 종목 전체 시세
 * @param {(market:string)=>void} o.onPick 다른 종목을 골랐을 때
 * @param {()=>void} [o.align] 입력칸을 창 위쪽으로 맞추기
 */
export function createMarketPicker({ els, getMarkets, getState, getLive, isFeedLive, fetchAll, onPick, align = () => {}, now = () => Date.now() }) {
  const { dlg, root, input, go, current: nowName, panel, note, list, empty, count } = els;
  let open = false;
  let opening = false;
  let query = ''; // 칸에 보이는 종목 이름과 섞이지 않게 검색어는 따로 둔다
  let slotId = null;
  let rows = []; // { market, usedBy, node, price, chg, last }
  let signature = '';
  let active = null; // 강조한 종목 코드
  let composing = false;
  let enterWaiting = false;
  let commitTimer = null;
  let ignoreInput = false;
  let lateText = false; // 조합을 끊고 닫은 뒤, 키보드가 늦게 보내는 확정 글자를 기다리는 중
  let ticker = null;
  let countTimer = null;
  let pointerAt = -Infinity;

  const store = createQuoteStore({ fetchAll, now, onChange: () => { if (open) paintQuotes(); } });
  const coarse = () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  const locked = () => input.matches(':disabled');
  const visible = () => document.visibilityState !== 'hidden';

  // v2.16.2 칸은 늘 검색 안내만 보여 '찾는 칸'임을 분명히 하고, 현재 종목은 칸 위 오른쪽에 따로 쓴다
  function showName() {
    const { slot } = getState();
    const info = getMarkets().find((m) => m.market === slot.market);
    const name = `${info?.korean ? `${info.korean} ` : ''}${slot.market || ''}`;
    const text = name ? `현재 ${name}` : '아직 고르지 않았어요';
    if (nowName.textContent !== text) nowName.textContent = text;
    if (!open && input.value) input.value = '';
  }

  function buildRows() {
    const { slot, slots } = getState();
    const markets = getMarkets();
    const found = searchMarkets(markets, query).map((m) => ({ m, usedBy: slots.findIndex((s) => s.id !== slot.id && s.market === m.market), current: m.market === slot.market }));
    // 내용이 그대로면 다시 그리지 않는다(스크롤과 누르려던 줄을 지킴)
    const sig = JSON.stringify([query, found.map(({ m, usedBy, current }) => [m.market, m.korean, m.warning, usedBy, current])]);
    if (sig !== signature) {
      signature = sig;
      V.clear(list);
      rows = found.map(({ m, usedBy, current }) => {
        const price = V.el('span', { class: 'mk-price num', text: NO_VALUE });
        const chg = V.el('span', { class: 'mk-chg num' });
        const node = V.el('li', { class: `mk-row${usedBy >= 0 ? ' used' : ''}`, id: `mk-${m.market}`, role: 'option', 'aria-selected': 'false', 'aria-disabled': usedBy >= 0 ? 'true' : null, dataset: { market: m.market } }, [
          V.el('span', { class: 'mk-name' }, [
            V.el('span', { class: 'mk-title', text: m.korean || m.english || m.market }),
            m.warning ? V.el('span', { class: 'mk-warn', text: '유의' }) : null,
            current ? V.el('span', { class: 'mk-current', text: '✓ 선택됨' }) : null
          ]),
          price,
          V.el('span', { class: 'mk-code', text: `${m.market}${usedBy >= 0 ? ` · 슬롯 ${usedBy + 1} 사용 중` : ''}` }),
          chg
        ]);
        return { market: m.market, usedBy, node, price, chg, last: '' };
      });
      list.append(...rows.map((r) => r.node));
    }
    list.hidden = !rows.length;
    empty.hidden = rows.length > 0;
    empty.textContent = rows.length ? '' : markets.length ? `'${query.trim()}'와 맞는 종목이 없어요` : '종목 목록을 받는 중이에요';
  }

  // 가격 글자만 바꾼다(줄 순서·스크롤·강조는 그대로)
  function paintQuotes() {
    const subscribed = new Set(getState().slots.map((s) => s.market));
    for (const r of rows) {
      const q = store.quote(r.market, subscribed.has(r.market) ? getLive(r.market) : null);
      const price = q ? V.fmtPrice(q.price) : NO_VALUE;
      const chg = q && Number.isFinite(q.changeRate) ? V.fmtSignedPct(q.changeRate, 2) : '';
      const cls = chg ? V.trendClass(q.changeRate) : '';
      const key = `${price}|${chg}|${cls}`;
      if (key === r.last) continue;
      r.last = key;
      V.setText(r.price, price, cls);
      V.setText(r.chg, chg, cls);
    }
    const text = store.note();
    if (note.textContent !== text) note.textContent = text;
  }

  const canPick = (r) => r.usedBy < 0;

  function setActive(market, { scroll = false } = {}) {
    active = market;
    let hit = null;
    for (const r of rows) {
      const on = r.market === market;
      if (on) hit = r;
      r.node.classList.toggle('active', on);
      r.node.setAttribute('aria-selected', String(on));
    }
    if (!hit) {
      input.removeAttribute('aria-activedescendant');
      return;
    }
    input.setAttribute('aria-activedescendant', hit.node.id);
    if (!scroll) return;
    // 창 본문은 두고 목록 안에서만 스크롤
    const top = hit.node.offsetTop;
    const bottom = top + hit.node.offsetHeight;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
  }

  const firstActive = () => (query.trim() ? rows.find(canPick)?.market || null : null);

  function setQuery(text) {
    query = text;
    buildRows();
    list.scrollTop = 0;
    setActive(firstActive());
    paintQuotes();
    // 결과 개수는 입력이 멈춘 뒤 한 번만 읽는다
    clearTimeout(countTimer);
    count.textContent = '';
    countTimer = setTimeout(() => { count.textContent = rows.length ? `종목 ${rows.length}개` : empty.textContent; }, 700);
  }

  function tick() {
    if (visible()) {
      store.check({ open, opening, visible: true, live: isFeedLive() });
      opening = false;
    }
    paintQuotes();
  }

  function openList() {
    if (open || locked()) return;
    open = true;
    opening = true;
    slotId = getState().slot.id;
    if (document.activeElement !== input) input.value = '';
    panel.hidden = false;
    dlg.classList.add('picking');
    input.setAttribute('aria-expanded', 'true');
    setQuery('');
    tick();
    ticker = setInterval(tick, 1000);
    document.addEventListener('click', onOutsideClick, true);
    align();
  }

  /** 목록만 닫고 검색어를 지운다. blur=true면 포커스도 빼서 휴대폰 키보드를 닫는다 */
  function close({ blur = false } = {}) {
    if (!open) return;
    open = false;
    clearInterval(ticker);
    clearTimeout(countTimer);
    clearTimeout(commitTimer);
    ticker = countTimer = commitTimer = null;
    document.removeEventListener('click', onOutsideClick, true);
    enterWaiting = false;
    // 조합 중이던 글자가 칸을 비운 뒤 되살아나지 않게 포커스를 뺐다 돌려 조합을 끝낸다
    if (document.activeElement === input && (blur || composing)) {
      lateText = composing;
      ignoreInput = true;
      input.blur();
      if (!blur) input.focus();
      ignoreInput = false;
    }
    composing = false;
    query = '';
    signature = '';
    rows = [];
    active = null;
    V.clear(list);
    count.textContent = '';
    panel.hidden = true;
    dlg.classList.remove('picking');
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    input.value = '';
    showName();
  }

  function pick(market) {
    const r = rows.find((x) => x.market === market);
    if (!open || locked() || !r || !canPick(r)) return;
    const same = getState().slot.market === market;
    close({ blur: coarse() });
    if (!same) onPick(market);
  }

  // Enter·돋보기: 강조한 줄을 고른다. 빈 검색어에 방향키도 안 썼으면 강조가 없어 아무것도 고르지 않는다
  function commit() {
    clearTimeout(commitTimer);
    commitTimer = null;
    enterWaiting = false;
    if (!open) return;
    if (input.value !== query) setQuery(input.value);
    if (active) pick(active);
  }

  function move(step) {
    const usable = rows.filter(canPick);
    if (!usable.length) return;
    const i = usable.findIndex((r) => r.market === active);
    const next = i < 0 ? (step > 0 ? 0 : usable.length - 1) : Math.min(usable.length - 1, Math.max(0, i + step));
    setActive(usable[next].market, { scroll: true });
  }

  function onOutsideClick(e) {
    if (!root.contains(e.target)) close();
  }

  input.addEventListener('focus', showName);
  input.addEventListener('blur', showName);
  input.addEventListener('click', () => { lateText = false; openList(); });
  input.addEventListener('input', () => {
    if (ignoreInput) return;
    // (Review) 고른 뒤 늦게 온 확정 글자: 크롬은 닫힌 칸에 포커스까지 되돌리며 넣는다 — 목록을 다시 열지 않고 지운다
    if (lateText) {
      lateText = false;
      input.value = '';
      if (coarse()) input.blur();
      showName();
      return;
    }
    const text = input.value;
    openList();
    if (open) setQuery(text);
  });
  input.addEventListener('compositionstart', () => { composing = true; lateText = false; });
  input.addEventListener('compositionend', () => {
    composing = false;
    if (!enterWaiting || ignoreInput) return;
    // 마지막 글자까지 칸에 들어온 다음 실행. 그사이 일반 Enter가 또 오면 commit()이 이 예약을 지워 한 번만 실행된다
    enterWaiting = false;
    clearTimeout(commitTimer);
    commitTimer = setTimeout(commit, 0);
  });
  input.addEventListener('keydown', (e) => {
    lateText = false; // 새로 치는 글자는 그대로 받는다
    if (e.key === 'Enter') {
      if (composing || e.isComposing) {
        // 조합이 끝나면(compositionend) 실행. 조합을 끝내지 않는 키보드도 있어 잠시 뒤에는 그냥 실행한다
        enterWaiting = open;
        clearTimeout(commitTimer);
        if (open) commitTimer = setTimeout(commit, COMPOSE_WAIT_MS);
        return;
      }
      e.preventDefault();
      if (!e.repeat) commit();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (composing || e.isComposing) return;
      e.preventDefault();
      if (open) move(e.key === 'ArrowDown' ? 1 : -1);
      else openList();
    } else if (e.key === 'Escape' && open) {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'Tab') close();
  });
  // 다른 칸으로 포커스가 옮겨 가면 닫는다. 눌러서 옮긴 경우는 click에서 닫는다(먼저 닫으면 아래 버튼이 밀려 눌리지 않음)
  // iPhone 키보드 "완료"처럼 갈 곳 없는 blur로는 닫지 않는다
  document.addEventListener('pointerdown', () => { pointerAt = now(); }, true);
  root.addEventListener('focusout', (e) => {
    if (e.relatedTarget && !root.contains(e.relatedTarget) && now() - pointerAt > 1000) close();
  });
  // 누르는 순간 입력칸 포커스가 빠지지 않게(고르기는 click에서 — 목록을 밀 때는 고르지 않음)
  panel.addEventListener('mousedown', (e) => e.preventDefault());
  go.addEventListener('mousedown', (e) => e.preventDefault());
  go.addEventListener('click', () => {
    if (open && query.trim()) {
      commit();
      return;
    }
    if (!coarse()) input.focus();
    openList();
  });
  list.addEventListener('click', (e) => {
    const row = e.target.closest('[data-market]');
    if (row) pick(row.dataset.market);
  });
  // 안드로이드 뒤로 가기는 keydown 없이 cancel만 온다: 목록이 열려 있으면 목록만 닫는다
  dlg.addEventListener('cancel', (e) => {
    if (e.target !== dlg || !open) return;
    e.preventDefault();
    close();
  });
  dlg.addEventListener('close', (e) => { if (e.target === dlg) close(); });

  return {
    get isOpen() { return open; },
    close,
    /** 종목 목록·슬롯이 바뀌었을 때. 열려 있으면 검색어와 강조를 지킨다 */
    refresh() {
      if (open && getState().slot.id !== slotId) close();
      showName();
      if (!open) return;
      const keep = active;
      buildRows();
      setActive(rows.some((r) => r.market === keep && canPick(r)) ? keep : firstActive());
      paintQuotes();
    },
    /** 실행 중·잠금으로 폼이 꺼졌으면 닫고, 칸에 보이는 이름을 맞춘다 */
    syncLock() {
      if (locked()) close();
      showName();
    }
  };
}
