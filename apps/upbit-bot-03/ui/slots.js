// 종목 보드(카드)·계좌 요약 렌더(v2.1). 외부 데이터는 textContent로만 넣는다
import { qtyTolerance } from '../lib/market-rules.js';
import { el, clear, fmtKrw, fmtSignedKrw, fmtPct, fmtPrice, fmtQty, trendClass } from './views.js';
import { coinOf } from '../lib/brokers.js';

const minus = (t) => String(t).replace(/^-/, '−');

/**
 * 종목 카드 보유 줄 글자(v2.5). 매입 = pos.cost(매수 수수료 포함), 평가 = 수량 × 현재가(매도 수수료 차감 전)
 * 1줄: 매입·평가 + 오른쪽 손익, 2줄: 평단·수량·매수 횟수(+ 이 종목 실현손익이 0이 아니면 "실현 …")
 * 보유가 없고 실현손익만 있으면 { empty: true, realizedText }만(카드에 한 줄). 둘 다 없으면 null
 * 현재가가 없으면 평가·손익은 '-'. aria는 카드 aria-label에 붙일 문구
 */
export function holdingView(pos, price, market, realized = 0) {
  const r = Number.isFinite(realized) && Math.round(realized) !== 0 ? realized : 0;
  const realizedText = r ? `실현 ${minus(fmtSignedKrw(r))}` : '';
  const realizedCls = r ? trendClass(r) : '';
  if (!pos || !(pos.qty > 0)) {
    if (!r) return null;
    return { empty: true, costText: '', valueText: '', pnlText: '', pnlCls: '', avgText: '', qtyText: '', realizedText, realizedCls, aria: `, 이 종목 ${realizedText}` };
  }
  const coin = coinOf(pos.market || market);
  const buys = pos.buys || 1;
  const avgText = `평단 ${fmtPrice(pos.avgPrice)}`;
  const qtyText = `${avgText} · ${fmtQty(pos.qty)} ${coin}${buys >= 2 ? ` · ${buys}회 매수` : ''}${pos.dryRun ? ' (가상)' : ''}`;
  const cost = pos.cost > 0 ? pos.cost : null;
  const costText = `매입 ${fmtKrw(cost, false)}`;
  const avgAria = `, 평단 ${fmtPrice(pos.avgPrice)}원`;
  const realAria = r ? `, ${realizedText}` : '';
  const base = { empty: false, costText, avgText, qtyText, realizedText, realizedCls };
  if (!(price > 0) || cost == null) {
    return { ...base, valueText: '평가 -', pnlText: '-', pnlCls: '', aria: `, 매입 ${fmtKrw(cost)}, 평가 -${avgAria}${realAria}` };
  }
  const value = pos.qty * price;
  const pnl = value - cost;
  const pct = pnl / cost;
  return {
    ...base,
    valueText: `평가 ${fmtKrw(value, false)}`,
    pnlText: `${minus(fmtSignedKrw(pnl))} (${minus(fmtPct(pct))})`,
    pnlCls: trendClass(pnl),
    aria: `, 매입 ${fmtKrw(cost)}, 평가 ${fmtKrw(value)}, 평가손익 ${minus(fmtPct(pct))}${avgAria}${realAria}`
  };
}

/**
 * 카드 아래 버튼 줄(매도)·설정 창 삭제 버튼 상태(v2.6, 순수)
 * @param {{pos:object|null, locked?:string|boolean, running?:boolean, slotCount:number}} o locked: 잠금 이유(lockReason)
 * @returns {{sellVisible:boolean, sellDisabled:boolean, sellReason:string, deleteDisabled:boolean, deleteReason:string}}
 */
export function cardActionsView({ pos = null, locked = '', running = false, slotCount = 1 } = {}) {
  const held = !!(pos && pos.qty > 0);
  const lockText = locked ? (typeof locked === 'string' ? locked : '지금은 조작할 수 없어요') : '';
  let deleteReason = '';
  if (lockText) deleteReason = lockText;
  else if (held) deleteReason = '보유 중엔 삭제할 수 없어요 — 먼저 매도하세요';
  else if (slotCount <= 1) deleteReason = '종목이 하나뿐이라 삭제할 수 없어요';
  void running; // 실행 중(미보유)이면 삭제할 때 먼저 정지한다(확인 창에서 안내)
  return {
    sellVisible: held,
    sellDisabled: held && !!lockText,
    sellReason: held ? lockText : '',
    deleteDisabled: !!deleteReason,
    deleteReason
  };
}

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
    text: `계좌 보유(전체) ${q(acctQty)} ${coin} · 봇 보유 ${q(bq)} ${coin} — 봇은 자기가 산 수량만 매도합니다`,
    badge: { text: '계좌≠봇', cls: 'warn', aria: '계좌 보유와 봇 보유가 다름' }
  };
}

/**
 * 종목 보드. 같은 슬롯 구성이면 카드를 다시 만들지 않고 바뀐 글자만 바꾼다(포커스 유지, 초당 최대 2회 호출)
 * cards: [{ id, name, code, price, changeRate, view: points.js cardView() 결과, holding: holdingView() 결과|null,
 *   badges:[{text,cls}], running, toggleDisabled, toggleTitle, buyLabel, buyDisabled, buyTitle, selected, ariaLabel,
 *   sellVisible, sellDisabled, sellTitle }]
 * 매수·매도 버튼은 꺼져도 disabled 대신 aria-disabled(터치로 눌러도 이유가 보이게 — 콜백이 이유 창을 띄운다)
 * tail: 보드 끝 칸(＋ 종목 추가). 카드를 다시 만들 때도 맨 끝에 둔다
 */
export function renderBoard(ul, cards, { onSelect, onToggle, onBuy, onSettings, onSell, tail = null } = {}) {
  const ids = cards.map((r) => r.id).join(',');
  if (ul.dataset.ids !== ids) {
    clear(ul);
    ul.dataset.ids = ids;
    for (const r of cards) ul.append(buildCard(r, { onSelect, onToggle, onBuy, onSettings, onSell }));
    if (tail) ul.append(tail);
  }
  cards.forEach((r, i) => updateCard(ul.children[i], r));
}

function buildCard(r, { onSelect, onToggle, onBuy, onSettings, onSell }) {
  const main = el('button', { type: 'button', class: 'card-main', dataset: { id: r.id } }, [
    // 윗부분(이름·사이클·가격)은 오른쪽 버튼 두 개만큼 자리를 비운다
    el('span', { class: 'card-top' }, [
      el('span', { class: 'card-head' }, [
        el('span', { class: 'slot-name' }),
        el('span', { class: 'slot-cycle' }),
        el('span', { class: 'slot-badges' })
      ]),
      el('span', { class: 'card-price-row' }, [
        el('span', { class: 'slot-price num' }),
        el('span', { class: 'slot-chg num' })
      ])
    ]),
    el('span', { class: 'card-notes' }),
    el('span', { class: 'card-sig' }),
    el('span', { class: 'card-round' }, [
      el('span', { class: 'round-num num' }, [el('strong'), el('span')]),
      el('span', { class: 'round-next num' })
    ]),
    el('span', { class: 'round-bar', 'aria-hidden': 'true' }),
    el('span', { class: 'card-trail num' }),
    el('span', { class: 'card-row num card-money' }, [
      el('span', {}, ['쓴 돈 ', el('b', { class: 'spent' })]),
      el('span', {}, [el('span', { class: 'left-label' }), el('b', { class: 'left' })])
    ]),
    el('span', { class: 'card-row num card-lines' }, [
      el('span', { class: 'avg' }),
      el('span', {}, [el('span', { class: 'take' }), el('small', { class: 'take-gap' })])
    ]),
    el('span', { class: 'card-row num card-hold' }, [
      el('span', {}, ['평가 ', el('b', { class: 'hold-value' })]),
      el('b', { class: 'hold-pnl' })
    ]),
    el('span', { class: 'card-row num card-real' })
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
  // v2.2 지금 매수 / 추가 매수(보유 중이면 "추가")
  const buy = el('button', { type: 'button', class: 'slot-buy' });
  buy.addEventListener('click', () => onBuy?.(r.id));
  // v2.6 카드 아래 버튼 줄: ⚙ 매매설정(종목 설정 창), 매도(보유 중일 때만). 본문 버튼 밖에 둔다(버튼 안 버튼 금지)
  const settingsBtn = el('button', { type: 'button', class: 'btn small card-settings', text: '⚙ 매매설정' });
  settingsBtn.addEventListener('click', () => onSettings?.(r.id, settingsBtn));
  const sell = el('button', { type: 'button', class: 'btn small card-sell', text: '매도', hidden: true });
  sell.addEventListener('click', () => onSell?.(r.id, sell));
  const actions = el('div', { class: 'card-actions' }, [settingsBtn, sell]);
  return el('li', { class: 'slot-card', dataset: { id: r.id } }, [main, toggle, buy, actions]);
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
  li.classList.toggle('running', !!r.running);
  const main = li.querySelector('.card-main');
  main.setAttribute('aria-pressed', String(!!r.selected));
  if (r.selected) main.setAttribute('aria-current', 'true');
  else main.removeAttribute('aria-current');
  if (main.getAttribute('aria-label') !== r.ariaLabel) main.setAttribute('aria-label', r.ariaLabel);
  setText(li.querySelector('.slot-name'), r.code);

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

  updateCycle(li, r.view);
  updateHolding(li, r.holding);

  const t = li.querySelector('.slot-toggle');
  setText(t, r.running ? '■' : '▶');
  t.setAttribute('aria-label', `${r.name || r.code} ${r.running ? '정지' : '시작'}`);
  t.title = r.toggleTitle || '';
  t.disabled = !!r.toggleDisabled;
  t.classList.toggle('stop', !!r.running);

  const b = li.querySelector('.slot-buy');
  if (b) {
    // 버튼 안에 두 줄로: "바로/매수", "추가/매수"
    setText(b, (r.buyLabel || '바로매수').replace(/^(..)/, '$1\n'));
    const label = `${r.name || r.code} ${r.buyLabel === '추가매수' ? '추가매수' : '바로매수'}`;
    if (b.getAttribute('aria-label') !== label) b.setAttribute('aria-label', label);
    b.title = r.buyTitle || '';
    // v2.6: disabled 대신 aria-disabled — 눌렀을 때 이유를 보여 준다(openBuy가 이유 창을 띄움)
    if (b.disabled) b.disabled = false;
    setAria(b, 'aria-disabled', r.buyDisabled ? 'true' : null);
    b.classList.toggle('add', r.buyLabel === '추가매수');
  }

  const who = r.name || r.code;
  const gear = li.querySelector('.card-settings');
  if (gear) setAria(gear, 'aria-label', `${who} 매매설정 열기`);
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

/** 여러 줄 글자. 바뀌었을 때만 다시 만든다 */
function setLines(box, lines) {
  const sig = lines.map((l) => `${l.cls || ''}:${l.text}`).join('|');
  if (box.dataset.s === sig) return;
  box.dataset.s = sig;
  clear(box);
  for (const l of lines) box.append(el('span', { class: l.cls || null, text: l.text }));
}

// 신호 줄, 상태와 다음에 할 일, 가격선, 쓴 돈·쓸 돈. 2배 물타기와 그보다 옛 규칙 보유분은 단계와 막대, 평균 매입가·익절가(points.js cardView)
function updateCycle(li, v) {
  li.classList.toggle('alarm', v.alarm);
  setText(li.querySelector('.slot-cycle'), v.cycle);
  const notes = li.querySelector('.card-notes');
  notes.hidden = !v.notes.length;
  setLines(notes, v.notes);
  const sig = li.querySelector('.card-sig');
  setClass(sig, `card-sig ${v.tone}`);
  setLines(sig, [{ cls: 'sig-main', text: v.sig }, ...v.sub.map((text) => ({ cls: 'sig-sub', text }))]);
  setText(li.querySelector('.round-num strong'), v.oneShot ? v.state : v.legacy ? '옛 규칙' : String(v.round));
  li.querySelector('.round-num').classList.toggle('word', v.oneShot || v.legacy);
  setText(li.querySelector('.round-num span'), v.oneShot || v.legacy ? '' : `/${v.steps}단계`);
  setText(li.querySelector('.round-next'), v.next);
  const bar = li.querySelector('.round-bar');
  bar.hidden = v.oneShot || v.legacy;
  const trail = li.querySelector('.card-trail');
  trail.hidden = !v.lines.length;
  setLines(trail, v.lines);
  if (bar.children.length !== v.steps) {
    clear(bar);
    for (let k = 0; k < v.steps; k += 1) bar.append(el('i'));
  }
  [...bar.children].forEach((c, k) => setClass(c, k < v.round ? 'f' : ''));
  // 한 번에 모두 사는 규칙은 기다리는 중에는 쓸 돈, 보유 중에는 쓴 돈만 보인다
  const waiting = v.oneShot && !(v.avgPrice > 0);
  li.querySelector('.spent').parentNode.hidden = waiting;
  li.querySelector('.left').parentNode.hidden = v.oneShot && !waiting;
  setText(li.querySelector('.left-label'), waiting ? '쓸 돈 ' : '남은 돈 ');
  setText(li.querySelector('.spent'), fmtKrw(Math.round(v.spent)));
  setText(li.querySelector('.left'), v.unknown ? '확인 중' : `${v.expected ? '예상 ' : ''}${fmtKrw(Math.round(v.left))}`);
  const old = !v.oneShot && v.avgPrice > 0;
  li.querySelector('.card-lines').hidden = !old;
  if (old) {
    setText(li.querySelector('.avg'), `평균 매입가 ${fmtPrice(v.avgPrice)}`);
    setText(li.querySelector('.take'), `익절가 ${fmtPrice(v.takeLine)}`);
    setText(li.querySelector('.take-gap'), v.takeGapText ? ` (${v.takeGapText})` : '');
  }
}

function updateHolding(li, h) {
  const row = li.querySelector('.card-hold');
  row.hidden = !h || h.empty;
  if (!row.hidden) {
    setText(row.querySelector('.hold-value'), h.valueText.replace(/^평가 /, '') === '-' ? '-' : `${h.valueText.replace(/^평가 /, '')}원`);
    setText(row.querySelector('.hold-pnl'), h.pnlText);
    setClass(row.querySelector('.hold-pnl'), `hold-pnl ${h.pnlCls || ''}`.trim());
  }
  const real = li.querySelector('.card-real');
  real.hidden = !h?.realizedText;
  setText(real, h?.realizedText ? `이 종목 ${h.realizedText}` : '');
  setClass(real, `card-row num card-real ${h?.realizedCls || ''}`.trim());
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
