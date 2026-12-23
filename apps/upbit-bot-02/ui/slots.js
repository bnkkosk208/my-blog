// 종목 보드(카드)·계좌 요약 렌더(v2.1). 외부 데이터는 textContent로만 넣는다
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
  const avgAria = `, 평단 ${fmtPrice(pos.avgPrice)}원${pos.core || pos.swing ? `, 추세 몫 ${fmtKrw(pos.core?.cost || 0)}, 단타 몫 ${fmtKrw(pos.swing?.cost || 0)}` : ''}`;
  const realAria = r ? `, ${realizedText}` : '';
  const partsText = pos.core || pos.swing ? `추세 몫 ${fmtKrw(pos.core?.cost || 0)} / 단타 몫 ${fmtKrw(pos.swing?.cost || 0)}` : '';
  const base = { empty: false, ...(partsText ? { partsText } : {}), costText, avgText, qtyText, realizedText, realizedCls };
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
  if (Math.abs(acctQty - bq) <= 1e-8) return none;
  const q = (n) => new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 8 }).format(n);
  return {
    diff: true,
    text: `계좌 보유(전체) ${q(acctQty)} ${coin} · 봇 보유 ${q(bq)} ${coin} — 봇은 자기가 산 수량만 매도합니다`,
    badge: { text: '계좌≠봇', cls: 'warn', aria: '계좌 보유와 봇 보유가 다름' }
  };
}

/**
 * 종목 보드. 같은 슬롯 구성이면 카드를 다시 만들지 않고 바뀐 글자만 바꾼다(포커스 유지, 초당 최대 2회 호출)
 * cards: [{ id, name, code, price, changeRate, volumeText, rsi:{text, oversold}, status, statusCls,
 *   point:{state, text, head?(선 위에 보이는 한 줄), lines:[{kind,name,price,gapText,hit}]}, holding: holdingView() 결과|null,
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
    // 윗부분(이름·가격·상태)은 오른쪽 버튼 2개(시작/정지, 매수/추가) 높이만큼 자리를 잡아 아래 포인트 줄과 겹치지 않게 한다
    el('span', { class: 'card-top' }, [
      el('span', { class: 'card-head' }, [
        el('span', { class: 'slot-name' }),
        el('span', { class: 'slot-badges' })
      ]),
      el('span', { class: 'card-price-row' }, [
        el('span', { class: 'slot-price num' }),
        el('span', { class: 'slot-chg num' }),
        // v2.3 RSI 지수(참고용). 좁으면 숫자·배지가 통째로 다음 줄로 넘어간다
        el('span', { class: 'slot-rsi' }, [
          el('span', { class: 'rsi-num num' }),
          el('span', { class: 'rsi-badge', text: '과매도', hidden: true })
        ])
      ]),
      el('span', { class: 'card-meta' }, [
        el('span', { class: 'slot-meta' }),
        el('span', { class: 'slot-vol muted' })
      ])
    ]),
    el('span', { class: 'card-points' }),
    el('span', { class: 'card-hold num' })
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
  setText(li.querySelector('.slot-name'), `${r.name} ${r.code}`.trim());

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

  const rsi = li.querySelector('.slot-rsi');
  setText(rsi.querySelector('.rsi-num'), r.rsi?.text || 'RSI —');
  rsi.classList.toggle('oversold', !!r.rsi?.oversold);
  const badge = rsi.querySelector('.rsi-badge');
  if (badge.hidden !== !r.rsi?.oversold) badge.hidden = !r.rsi?.oversold;

  // v2.3: 전략이 하나라 상태 줄에 전략 이름("조정 · ")을 붙이지 않는다
  const meta = li.querySelector('.slot-meta');
  setText(meta, r.status || '');
  setClass(meta, `slot-meta ${r.statusCls || ''}`.trim());
  setText(li.querySelector('.slot-vol'), r.volumeText || '');

  const badges = li.querySelector('.slot-badges');
  const btext = (r.badges || []).map((b) => b.text).join('|');
  if (badges.dataset.b !== btext) {
    badges.dataset.b = btext;
    clear(badges);
    for (const b of r.badges || []) badges.append(el('span', { class: `badge ${b.cls || ''}`, text: b.text }));
  }

  updatePoints(li.querySelector('.card-points'), r.point);

  const hold = li.querySelector('.card-hold');
  if (r.holding) {
    // (Review) 여기서 글자를 비우면 두 번째 갱신부터 수량·평가손익이 지워지므로 서명이 바뀔 때만 다시 만든다
    // v2.5: 1줄째 "매입 … · 평가 …" + 오른쪽 손익, 2줄째 작게 평단·수량·매수 횟수(+ 실현). 숫자 덩어리는 줄바꿈으로 쪼개지지 않는다
    const h = r.holding;
    const sig = `${h.empty ? 'e' : ''}|${h.costText}|${h.valueText}|${h.pnlText}|${h.pnlCls}|${h.partsText || ''}|${h.qtyText}|${h.realizedText}|${h.realizedCls}`;
    if (hold.dataset.s !== sig) {
      hold.dataset.s = sig;
      clear(hold);
      const real = h.realizedText ? el('span', { class: `hold-real ${h.realizedCls || ''}`.trim(), text: h.realizedText }) : null;
      if (h.empty) {
        hold.append(el('span', { class: 'hold-sub' }, [real]));
      } else {
        hold.append(
          el('span', { class: 'hold-main' }, [
            el('span', { class: 'hold-amt' }, [
              el('span', { class: 'hold-cost', text: h.costText }),
              el('span', { class: 'hold-sep', text: '·', 'aria-hidden': 'true' }),
              el('span', { class: 'hold-value', text: h.valueText })
            ]),
            el('span', { class: `hold-pnl ${h.pnlCls || ''}`.trim(), text: h.pnlText })
          ]),
          ...(h.partsText ? [el('span', { class: 'hold-parts', text: h.partsText })] : []),
          el('span', { class: 'hold-sub' }, [el('span', { class: 'hold-qty muted', text: h.qtyText }), real].filter(Boolean))
        );
      }
    }
    hold.hidden = false;
  } else {
    hold.dataset.s = '';
    clear(hold);
    hold.hidden = true;
  }

  const t = li.querySelector('.slot-toggle');
  setText(t, r.running ? '■' : '▶');
  t.setAttribute('aria-label', `${r.name || r.code} ${r.running ? '정지' : '시작'}`);
  t.title = r.toggleTitle || '';
  t.disabled = !!r.toggleDisabled;
  t.classList.toggle('stop', !!r.running);

  const b = li.querySelector('.slot-buy');
  if (b) {
    // 44px 버튼 안에 두 줄로: "바로/매수", "추가/매수"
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

// 포인트 줄: 구성이 바뀌면 다시 만들고, 같으면 글자만 바꾼다
function updatePoints(box, p) {
  const pt = p || { state: 'none', text: '-', lines: [] };
  const shape = pt.state === 'lines' ? `${pt.head ? 'h|' : ''}${pt.lines.map((l) => `${l.kind}:${l.name}`).join(',')}` : pt.state;
  if (box.dataset.shape !== shape) {
    box.dataset.shape = shape;
    clear(box);
    if (pt.state === 'lines') {
      if (pt.head) box.append(el('span', { class: 'cp-text note' }));
      for (const _ of pt.lines) {
        box.append(el('span', { class: 'cp-line' }, [
          el('span', { class: 'cp-name' }),
          el('span', { class: 'cp-price num' }),
          el('span', { class: 'cp-gap num' })
        ]));
      }
    } else {
      box.append(el('span', { class: `cp-text ${pt.state}` }));
    }
  }
  if (pt.state === 'lines') {
    if (pt.head) setText(box.firstChild, pt.head);
    pt.lines.forEach((l, i) => {
      const line = box.children[i + (pt.head ? 1 : 0)];
      setClass(line, `cp-line ${l.kind}${l.hit ? ' hit' : ''}${l.blocked ? ' blocked' : ''}`);
      setText(line.children[0], l.name);
      setText(line.children[1], fmtPrice(l.price));
      setText(line.children[2], l.gapText);
      // v2.6: 사지 않는 이유(마우스를 올리면 전체 문장)
      if ((line.title || '') !== (l.title || '')) line.title = l.title || '';
    });
  } else {
    setText(box.firstChild, pt.text);
  }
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
