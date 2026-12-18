// 종목 보드(카드)·계좌 요약 렌더(v2.1). 외부 데이터는 textContent로만 넣는다
import { el, clear, fmtKrw, fmtSignedKrw, fmtPct, fmtPrice, fmtQty, trendClass } from './views.js';
import { coinOf } from '../lib/brokers.js';

const minus = (t) => String(t).replace(/^-/, '−');

/**
 * 종목 카드 보유 줄 글자(v2.4). 매입 = pos.cost(매수 수수료 포함), 평가 = 수량 × 현재가(매도 수수료 차감 전)
 * 현재가가 없으면 평가·손익은 '-'. aria는 카드 aria-label에 붙일 문구
 */
export function holdingView(pos, price, market) {
  if (!pos || !(pos.qty > 0)) return null;
  const coin = coinOf(pos.market || market);
  const buys = pos.buys || 1;
  const qtyText = `${fmtQty(pos.qty)} ${coin}${buys >= 2 ? ` · ${buys}회 매수` : ''}${pos.dryRun ? ' (가상)' : ''}`;
  const cost = pos.cost > 0 ? pos.cost : null;
  const costText = `매입 ${fmtKrw(cost, false)}`;
  if (!(price > 0) || cost == null) {
    return { costText, valueText: '평가 -', pnlText: '-', pnlCls: '', qtyText, aria: `, 매입 ${fmtKrw(cost)}, 평가 -` };
  }
  const value = pos.qty * price;
  const pnl = value - cost;
  const pct = pnl / cost;
  return {
    costText,
    valueText: `평가 ${fmtKrw(value, false)}`,
    pnlText: `${minus(fmtSignedKrw(pnl))} ${minus(fmtPct(pct))}`,
    pnlCls: trendClass(pnl),
    qtyText,
    aria: `, 매입 ${fmtKrw(cost)}, 평가 ${fmtKrw(value)}, 평가손익 ${minus(fmtPct(pct))}`
  };
}

/**
 * 종목 보드. 같은 슬롯 구성이면 카드를 다시 만들지 않고 바뀐 글자만 바꾼다(포커스 유지, 초당 최대 2회 호출)
 * cards: [{ id, name, code, price, changeRate, volumeText, rsi:{text, oversold}, status, statusCls,
 *   point:{state, text, lines:[{kind,name,price,gapText,hit}]}, holding:{costText, valueText, pnlText, pnlCls, qtyText}|null,
 *   badges:[{text,cls}], running, toggleDisabled, toggleTitle, buyLabel, buyDisabled, buyTitle, selected, ariaLabel }]
 * tail: 보드 끝 칸(＋ 종목 추가). 카드를 다시 만들 때도 맨 끝에 둔다
 */
export function renderBoard(ul, cards, { onSelect, onToggle, onBuy, tail = null } = {}) {
  const ids = cards.map((r) => r.id).join(',');
  if (ul.dataset.ids !== ids) {
    clear(ul);
    ul.dataset.ids = ids;
    for (const r of cards) ul.append(buildCard(r, { onSelect, onToggle, onBuy }));
    if (tail) ul.append(tail);
  }
  cards.forEach((r, i) => updateCard(ul.children[i], r));
}

function buildCard(r, { onSelect, onToggle, onBuy }) {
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
  return el('li', { class: 'slot-card', dataset: { id: r.id } }, [main, toggle, buy]);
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
    // v2.4: 1줄째 "매입 … · 평가 …" + 오른쪽 손익, 2줄째 작게 수량·매수 횟수. 숫자 덩어리는 줄바꿈으로 쪼개지지 않는다
    const h = r.holding;
    const sig = `${h.costText}|${h.valueText}|${h.pnlText}|${h.pnlCls}|${h.qtyText}`;
    if (hold.dataset.s !== sig) {
      hold.dataset.s = sig;
      clear(hold);
      hold.append(
        el('span', { class: 'hold-main' }, [
          el('span', { class: 'hold-amt' }, [
            el('span', { class: 'hold-cost', text: h.costText }),
            el('span', { class: 'hold-sep', text: '·', 'aria-hidden': 'true' }),
            el('span', { class: 'hold-value', text: h.valueText })
          ]),
          el('span', { class: `hold-pnl ${h.pnlCls || ''}`.trim(), text: h.pnlText })
        ]),
        el('span', { class: 'hold-qty muted', text: h.qtyText })
      );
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
    b.disabled = !!r.buyDisabled;
    b.classList.toggle('add', r.buyLabel === '추가매수');
  }
}

// 포인트 줄: 구성이 바뀌면 다시 만들고, 같으면 글자만 바꾼다
function updatePoints(box, p) {
  const pt = p || { state: 'none', text: '-', lines: [] };
  const shape = pt.state === 'lines' ? pt.lines.map((l) => `${l.kind}:${l.name}`).join(',') : pt.state;
  if (box.dataset.shape !== shape) {
    box.dataset.shape = shape;
    clear(box);
    if (pt.state === 'lines') {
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
    pt.lines.forEach((l, i) => {
      const line = box.children[i];
      setClass(line, `cp-line ${l.kind}${l.hit ? ' hit' : ''}`);
      setText(line.children[0], l.name);
      setText(line.children[1], fmtPrice(l.price));
      setText(line.children[2], l.gapText);
    });
  } else {
    setText(box.firstChild, pt.text);
  }
}

/**
 * 계좌 요약 띠(v2.4): 모바일은 총자산 / 총매입·총평가·평가손익 / KRW·오늘·실현·실행 3줄, 넓은 화면은 가로 한 줄
 * s: computeAccountSummary 결과 + { dailyCount, dailyMax, running, slotCount, note }
 */
export function renderAccountSummary(container, s) {
  clear(container);
  const totalText = s.total != null
    ? `${fmtKrw(s.total)}${s.totalReturn != null ? ` (${fmtPct(s.totalReturn)})` : ''}${s.priceWaiting ? ' · 일부 가격 대기' : ''}`
    : '-';
  const row = (label, value, cls, extra = '', title = '') => el('div', { class: `stat ${extra}`.trim() }, [
    el('dt', { text: label, title: title || null }),
    el('dd', { class: cls || '', text: value })
  ]);
  const cost = s.totalCost || 0;
  const held = (s.holdingCount || 0) > 0;
  const pnlText = held ? `${fmtSignedKrw(s.totalPnl)}${s.totalPnlPct != null ? ` (${fmtPct(s.totalPnlPct)})` : ''}` : '-';
  container.append(el('div', { class: 'acct-stats' }, [
    el('dl', { class: 'acct-line' }, [
      row('총자산', totalText, s.totalReturn != null ? trendClass(s.totalReturn) : '', 'total', 'KRW + 보유 코인 평가')
    ]),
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
  ]));
  if (s.note) container.append(el('p', { class: 'muted small acct-note', text: s.note }));
}

/**
 * 선택 슬롯의 보유·평가손익(봇 탭)
 * h: { coin, market, position, price, realized, accountQty, mode }
 */
export function renderSlotHolding(container, h) {
  clear(container);
  const pos = h.position;
  const row = (label, value, cls) => el('div', { class: 'stat' }, [el('dt', { text: label }), el('dd', { class: cls || '', text: value })]);
  const value = pos && h.price > 0 ? pos.qty * h.price : null;
  const pnl = value != null && pos.cost > 0 ? value - pos.cost : null;
  container.append(el('dl', { class: 'stats' }, [
    row('봇 보유 수량', pos ? `${fmtQtyShort(pos.qty)} ${h.coin}${pos.dryRun ? ' (DRY-RUN 가상)' : ''}` : `0 ${h.coin}`),
    row('평균 매수가', pos ? fmtPrice(pos.avgPrice) : '-'),
    row('매입금액(수수료 포함)', pos && pos.cost > 0 ? fmtKrw(pos.cost) : '-'),
    row('평가금액', value != null ? fmtKrw(value) : '-'),
    row('평가손익', pnl != null ? `${fmtSignedKrw(pnl)} (${fmtPct(pnl / pos.cost)})` : '-', pnl != null ? trendClass(pnl) : ''),
    row('매수 횟수', pos ? `${pos.buys || 1}회` : '-'),
    row('이 종목 실현손익', fmtSignedKrw(h.realized || 0), trendClass(h.realized || 0)),
    row('계좌 보유(전체)', h.accountQty != null ? `${fmtQtyShort(h.accountQty)} ${h.coin}` : '-')
  ]));
  if (pos) container.append(el('p', { class: 'muted small', text: '매입금액은 수수료 포함 · 업비트 앱과 수수료만큼 다를 수 있어요' }));
  if (h.mode === 'live') {
    container.append(el('p', { class: 'muted small', text: '봇은 이 슬롯이 산 수량만 매도합니다. 원래 갖고 있던 코인은 "계좌 보유(전체)"에만 보입니다.' }));
  }
}

function fmtQtyShort(q) {
  if (!Number.isFinite(q)) return '-';
  return new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 8 }).format(q);
}
