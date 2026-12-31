// 종목 보드(카드)·계좌 요약 렌더(v2.1). 외부 데이터는 textContent로만 넣는다
import { qtyTolerance } from '../lib/market-rules.js';
import { el, clear, fmtKrw, fmtSignedKrw, fmtPct, fmtPrice, trendClass } from './views.js';

/**
 * 실거래에서 계좌 실제 보유와 이 종목 봇 보유가 다른지(v2.6, 순수). 카드 배지와 설정 창 문장이 같이 쓴다
 * @param {{mode:string, acctQty:number|null, botQty:number, coin:string}} o acctQty: 잔고를 아직 못 받았으면 null
 */
export function acctDiffView({ mode, acctQty = null, botQty = 0, coin = '' } = {}) {
  const none = { diff: false, text: '', badge: null };
  if (mode !== 'live' || acctQty == null || !Number.isFinite(acctQty)) return none;
  const bq = Number.isFinite(botQty) ? botQty : 0;
  if (Math.abs(acctQty - bq) <= qtyTolerance(bq, 1e-8)) return none;
  const q = (n) => new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 8 }).format(n);
  return {
    diff: true,
    text: `계좌 보유(전체) ${q(acctQty)} ${coin} · 봇 보유 ${q(bq)} ${coin} — 봇은 자기가 산 수량만 매도해요`,
    badge: { text: '계좌≠봇', cls: 'warn', aria: '계좌 보유와 봇 보유가 다름' }
  };
}

/**
 * 종목 보드. 같은 슬롯 구성이면 카드를 다시 만들지 않고 바뀐 글자만 바꾼다(포커스 유지, 초당 최대 2회 호출)
 * cards: [{ id, name, code, price, changeRate, view: points.js cardView() 결과,
 *   badges:[{text,cls}], running(정지 버튼을 보일지), sellOnly(파는 것만 함: 시작과 정지를 함께 보인다), toggleDisabled, toggleTitle, selected, ariaLabel, sellVisible, sellDisabled, sellTitle, buyVisible, buyWhy(살 수 없는 까닭) }]
 * 매도 버튼은 꺼져도 disabled 대신 aria-disabled(터치로 눌러도 이유가 보이게 — 콜백이 이유 창을 띄운다)
 */
export function renderBoard(ul, cards, { onSelect, onToggle, onSettings, onSell, onStop, onBuyNow } = {}) {
  const ids = cards.map((r) => r.id).join(',');
  if (ul.dataset.ids !== ids) {
    clear(ul);
    ul.dataset.ids = ids;
    for (const r of cards) ul.append(buildCard(r, { onSelect, onToggle, onSettings, onSell, onStop, onBuyNow }));
  }
  cards.forEach((r, i) => updateCard(ul.children[i], r));
}

function buildCard(r, { onSelect, onToggle, onSettings, onSell, onStop, onBuyNow }) {
  const main = el('button', { type: 'button', class: 'card-main', dataset: { id: r.id } }, [
    // 윗부분(이름·가격)은 오른쪽 버튼만큼 자리를 비운다
    el('span', { class: 'card-top' }, [
      el('span', { class: 'card-head' }, [
        el('span', { class: 'slot-name' }),
        el('span', { class: 'slot-badges' })
      ]),
      el('span', { class: 'card-price-row' }, [
        el('span', { class: 'slot-price num' }),
        el('span', { class: 'slot-chg num' })
      ])
    ]),
    el('span', { class: 'card-error', hidden: true }),
    el('span', { class: 'card-big num' }),
    el('span', { class: 'card-small num' })
  ]);
  main.addEventListener('click', () => onSelect?.(r.id));
  main.addEventListener('keydown', (e) => {
    const back = e.key === 'ArrowUp' || e.key === 'ArrowLeft';
    if (!back && e.key !== 'ArrowDown' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const li = main.closest('li');
    const sib = back ? li.previousElementSibling : li.nextElementSibling;
    const next = sib?.querySelector('.card-main');
    if (next) {
      next.focus();
      onSelect?.(next.dataset.id);
    }
  });
  const toggle = el('button', { type: 'button', class: 'slot-toggle' });
  toggle.addEventListener('click', () => onToggle?.(r.id));
  // v2.6 카드 아래 버튼 줄: ⚙ 설정(종목 설정 창), 매도(보유 중일 때만). 본문 버튼 밖에 둔다(버튼 안 버튼 금지)
  const settingsBtn = el('button', { type: 'button', class: 'btn small card-settings', text: '⚙ 설정' });
  settingsBtn.addEventListener('click', () => onSettings?.(r.id, settingsBtn));
  const sell = el('button', { type: 'button', class: 'btn small card-sell', text: '매도', hidden: true });
  sell.addEventListener('click', () => onSell?.(r.id, sell));
  const stop = el('button', { type: 'button', class: 'btn small card-stop', text: '정지', hidden: true });
  stop.addEventListener('click', () => onStop?.(r.id));
  const actions = el('div', { class: 'card-actions' }, [settingsBtn, stop, sell]);
  // [바로 매수]는 [설정]·[정지]와 다른 줄에 둔다. 살 수 없으면 까닭을 버튼 아래에 보인다
  const buy = el('button', { type: 'button', class: 'btn card-buy', text: '바로 매수', 'aria-describedby': `buy-why-${r.id}` });
  buy.addEventListener('click', () => { if (buy.getAttribute('aria-disabled') !== 'true') onBuyNow?.(r.id); });
  const buyRow = el('div', { class: 'card-buy-row', hidden: true }, [buy, el('p', { class: 'card-buy-why', id: `buy-why-${r.id}` })]);
  return el('li', { class: 'slot-card', dataset: { id: r.id } }, [main, toggle, buyRow, actions]);
}

function setText(node, text) {
  if (node && node.textContent !== text) node.textContent = text;
}

function setClass(node, cls) {
  if (node && node.className !== cls) node.className = cls;
}

function updateCard(li, r) {
  if (!li) return;
  li.classList.toggle('selected', !!r.selected);
  li.classList.toggle('running', !!(r.running || r.sellOnly));
  const main = li.querySelector('.card-main');
  main.setAttribute('aria-pressed', String(!!r.selected));
  if (r.selected) main.setAttribute('aria-current', 'true');
  else main.removeAttribute('aria-current');
  if (main.getAttribute('aria-label') !== r.ariaLabel) main.setAttribute('aria-label', r.ariaLabel);
  setText(li.querySelector('.slot-name'), r.name ? `${r.name} ${r.code}` : r.code);

  // 현재가: 바뀌면 잠깐 색을 깜빡인다
  const priceEl = li.querySelector('.slot-price');
  const priceText = r.price > 0 ? `${fmtPrice(r.price)}원` : '-';
  const prev = Number(priceEl.dataset.p || 0);
  if (priceEl.textContent !== priceText) {
    priceEl.textContent = priceText;
    if (prev > 0 && r.price > 0 && prev !== r.price) {
      const f = r.price > prev ? 'flash-up' : 'flash-down';
      priceEl.classList.add(f);
      setTimeout(() => priceEl.classList.remove(f), 150);
    }
  }
  priceEl.dataset.p = r.price > 0 ? String(r.price) : '';

  const chg = li.querySelector('.slot-chg');
  const cr = r.changeRate;
  setText(chg, Number.isFinite(cr) ? `${cr > 0 ? '▲' : cr < 0 ? '▼' : ''}${(Math.abs(cr) * 100).toFixed(2)}%` : '');
  setClass(chg, `slot-chg num ${Number.isFinite(cr) ? trendClass(cr) : ''}`.trim());

  const badges = li.querySelector('.slot-badges');
  const btext = (r.badges || []).map((b) => b.text).join('|');
  if (badges.dataset.b !== btext) {
    badges.dataset.b = btext;
    clear(badges);
    for (const b of r.badges || []) badges.append(el('span', { class: `badge ${b.cls || ''}`, text: b.text }));
  }

  updateState(li, r.view);

  const t = li.querySelector('.slot-toggle');
  setText(t, r.running ? '■ 정지' : '▶ 시작');
  t.setAttribute('aria-label', `${r.name || r.code} ${r.running ? '정지' : '시작'}`);
  t.title = r.toggleTitle || '';
  t.disabled = !!r.toggleDisabled;
  t.classList.toggle('stop', !!r.running);

  const who = r.name || r.code;
  const gear = li.querySelector('.card-settings');
  if (gear) setAria(gear, 'aria-label', `${who} 설정 열기`);
  const stop = li.querySelector('.card-stop');
  if (stop) {
    if (stop.hidden !== !r.sellOnly) stop.hidden = !r.sellOnly;
    stop.disabled = !!r.sellDisabled;
    setAria(stop, 'aria-label', `${who} 정지(파는 것도 멈춤)`);
  }
  const buyRow = li.querySelector('.card-buy-row');
  if (buyRow) {
    if (buyRow.hidden !== !r.buyVisible) buyRow.hidden = !r.buyVisible;
    const buy = buyRow.querySelector('.card-buy');
    setAria(buy, 'aria-label', `${who} 바로 매수`);
    setAria(buy, 'aria-disabled', r.buyWhy ? 'true' : null);
    setText(buyRow.querySelector('.card-buy-why'), r.buyWhy || '');
  }
  const sell = li.querySelector('.card-sell');
  if (sell) {
    if (sell.hidden !== !r.sellVisible) sell.hidden = !r.sellVisible;
    sell.classList.toggle('hot', !!r.view.alarm);
    setAria(sell, 'aria-label', `${who} 보유분 시장가 매도`);
    setAria(sell, 'aria-disabled', r.sellDisabled ? 'true' : null);
    sell.title = r.sellTitle || '';
  }
}

function setAria(node, name, value) {
  if (value == null) {
    if (node.hasAttribute(name)) node.removeAttribute(name);
  } else if (node.getAttribute(name) !== value) {
    node.setAttribute(name, value);
  }
}

// 지금 상태의 큰 글자와 작은 글자(points.js cardView)
function updateState(li, v) {
  li.classList.toggle('alarm', v.alarm);
  const err = li.querySelector('.card-error');
  err.hidden = !v.error;
  setText(err, v.error);
  const big = li.querySelector('.card-big');
  setText(big, v.big);
  setClass(big, `card-big num ${v.cls}`.trim());
  setText(li.querySelector('.card-small'), v.small.join(' · '));
}

/**
 * 계좌 요약 띠(v2.4): 모바일은 총자산 / 총매입·총평가·평가손익 / KRW·오늘·실현·실행 3줄, 넓은 화면은 가로 한 줄
 * s: computeAccountSummary 결과 + { dailyCount, dailyMax, running, slotCount, note, warn }
 * v2.7 compact { totalEl, subEl }: 접힌 요약 두 줄(총자산·수익률 / 실행·오늘·평가손익)을 채우고, 상세에서는 총자산 줄을 뺀다.
 * compact가 없으면 예전과 같은 출력
 */
export function renderAccountSummary(container, s, compact = null) {
  clear(container);
  const totalBase = s.total != null
    ? `${fmtKrw(s.total)}${s.totalReturn != null ? ` (${fmtPct(s.totalReturn)})` : ''}`
    : '-';
  const totalText = `${totalBase}${s.total != null && s.priceWaiting ? ' · 일부 가격 대기' : ''}`;
  const row = (label, value, cls, extra = '', title = '') => el('div', { class: `stat ${extra}`.trim() }, [
    el('dt', { text: label, title: title || null }),
    el('dd', { class: cls || '', text: value })
  ]);
  const cost = s.totalCost || 0;
  const held = (s.holdingCount || 0) > 0;
  const pnlText = held ? `${fmtSignedKrw(s.totalPnl)}${s.totalPnlPct != null ? ` (${fmtPct(s.totalPnlPct)})` : ''}` : '-';
  const lines = [];
  if (!compact) {
    lines.push(el('dl', { class: 'acct-line' }, [
      row('총자산', totalText, s.totalReturn != null ? trendClass(s.totalReturn) : '', 'total', 'KRW + 보유 코인 평가')
    ]));
  }
  lines.push(
    el('dl', { class: 'acct-line acct-hold' }, [
      row('총매입', fmtKrw(cost, false), '', 'cost', '봇이 산 코인에 쓴 원화 합(매수 수수료 포함)'),
      row('총평가', `${fmtKrw(held ? s.totalValue : 0, false)}${s.valueEstimated ? ' · 일부 가격 대기' : ''}`, '', 'value', '봇이 산 코인의 현재 가치 합'),
      row('평가손익', pnlText, held ? trendClass(s.totalPnl) : '', 'unreal')
    ]),
    el('dl', { class: 'acct-line' }, [
      row('KRW', fmtKrw(s.krw)),
      row('오늘', `${s.dailyCount}/${s.dailyMax}회`),
      row('실현', fmtSignedKrw(s.realized || 0), trendClass(s.realized || 0)),
      row('실행', `${s.running}/${s.slotCount}`)
    ])
  );
  container.append(el('div', { class: 'acct-stats' }, lines));
  if (s.note) container.append(el('p', { class: 'muted small acct-note', text: s.note }));
  if (compact) renderAccountCompact(compact, s, { totalBase, held, pnlText });
}

// 접힌 요약 두 줄. 값은 상세와 같은 계산을 쓴다
function renderAccountCompact({ totalEl, subEl }, s, { totalBase, held, pnlText }) {
  if (totalEl) {
    totalEl.textContent = `${totalBase}${s.total != null && s.priceWaiting ? '*' : ''}`;
    totalEl.className = `acct-total num ${s.totalReturn != null ? trendClass(s.totalReturn) : ''}`.trim();
    totalEl.title = s.priceWaiting ? '* 일부 가격 대기' : '';
  }
  if (subEl) {
    clear(subEl);
    if (s.running > 0) subEl.append(el('span', { class: 'acct-dot', 'aria-hidden': 'true', text: '● ' }));
    subEl.append(`실행 ${s.running}/${s.slotCount} · 오늘 ${s.dailyCount}/${s.dailyMax}회 · `);
    if (held) subEl.append('평가손익 ', el('span', { class: trendClass(s.totalPnl), text: pnlText }));
    else subEl.append('실현 ', el('span', { class: trendClass(s.realized || 0), text: fmtSignedKrw(s.realized || 0) }));
    if (s.warn) subEl.append(el('span', { class: 'acct-warn', text: ` · ⚠ ${s.warn}` }));
  }
}

/**
 * 하단 바 시작↔정지 버튼 표시(v2.7, 순수). 원래 버튼(#start-all-btn·#stop-all-btn)의 disabled를 따라간다
 * @returns {{label:string, sub:string, action:'start'|'stop', disabled:boolean, primary:boolean}}
 */
export function barRunView({ anyRunning = false, running = 0, slotCount = 0, starting = false, startDisabled = false, stopDisabled = false } = {}) {
  if (starting) return { label: '시작 중…', sub: '', action: 'start', disabled: true, primary: true };
  if (anyRunning) {
    return {
      label: '■ 전체 정지',
      sub: running < slotCount ? `실행 ${running}/${slotCount}` : '',
      action: 'stop',
      disabled: !!stopDisabled,
      primary: false
    };
  }
  return { label: '▶ 전체 시작', sub: '', action: 'start', disabled: !!startDisabled, primary: true };
}
