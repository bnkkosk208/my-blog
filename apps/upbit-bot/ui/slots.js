// 슬롯 목록(행 2줄)·계좌 요약 렌더(v2). 외부 데이터는 textContent로만 넣는다
import { el, clear, fmtKrw, fmtSignedKrw, fmtPct, fmtPrice, trendClass } from './views.js';

/**
 * 슬롯 목록. 같은 슬롯 구성이면 행을 다시 만들지 않고 글자만 바꾼다(포커스 유지, 초당 최대 2회 호출)
 * rows: [{ id, name, code, price, changeRate, strategy, status, statusCls, point, badges:[{text,cls}], running, toggleDisabled, toggleTitle, selected, ariaLabel }]
 */
export function renderSlotList(ul, rows, { onSelect, onToggle } = {}) {
  const ids = rows.map((r) => r.id).join(',');
  if (ul.dataset.ids !== ids) {
    clear(ul);
    ul.dataset.ids = ids;
    for (const r of rows) ul.append(buildRow(r, { onSelect, onToggle }));
  }
  rows.forEach((r, i) => updateRow(ul.children[i], r));
}

function buildRow(r, { onSelect, onToggle }) {
  const main = el('button', { type: 'button', class: 'slot-main', dataset: { id: r.id } }, [
    el('span', { class: 'slot-l1' }, [
      el('span', { class: 'slot-name' }),
      el('span', { class: 'slot-price num' }),
      el('span', { class: 'slot-chg num' })
    ]),
    el('span', { class: 'slot-l2' }, [
      el('span', { class: 'slot-meta' }),
      el('span', { class: 'slot-badges' })
    ])
  ]);
  main.addEventListener('click', () => onSelect?.(r.id));
  main.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const li = main.closest('li');
    const sib = e.key === 'ArrowDown' ? li.nextElementSibling : li.previousElementSibling;
    const next = sib?.querySelector('.slot-main');
    if (next) {
      next.focus();
      onSelect?.(next.dataset.id);
    }
  });
  const toggle = el('button', { type: 'button', class: 'slot-toggle' });
  toggle.addEventListener('click', () => onToggle?.(r.id));
  return el('li', { class: 'slot-row', dataset: { id: r.id } }, [main, toggle]);
}

function setText(node, text) {
  if (node && node.textContent !== text) node.textContent = text;
}

function updateRow(li, r) {
  if (!li) return;
  li.classList.toggle('selected', !!r.selected);
  li.classList.toggle('running', !!r.running);
  const main = li.querySelector('.slot-main');
  main.setAttribute('aria-pressed', String(!!r.selected));
  main.setAttribute('aria-label', r.ariaLabel);
  setText(li.querySelector('.slot-name'), `${r.name} ${r.code}`.trim());
  setText(li.querySelector('.slot-price'), r.price > 0 ? fmtPrice(r.price) : '-');
  const chg = li.querySelector('.slot-chg');
  const cr = r.changeRate;
  setText(chg, Number.isFinite(cr) ? `${cr > 0 ? '▲' : cr < 0 ? '▼' : ''}${(Math.abs(cr) * 100).toFixed(2)}%` : '');
  chg.className = `slot-chg num ${Number.isFinite(cr) ? trendClass(cr) : ''}`;
  const meta = li.querySelector('.slot-meta');
  setText(meta, [r.strategy, r.status, r.point].filter(Boolean).join(' · '));
  meta.className = `slot-meta ${r.statusCls || ''}`;
  const badges = li.querySelector('.slot-badges');
  const btext = (r.badges || []).map((b) => b.text).join('|');
  if (badges.dataset.b !== btext) {
    badges.dataset.b = btext;
    clear(badges);
    for (const b of r.badges || []) badges.append(el('span', { class: `badge ${b.cls || ''}`, text: b.text }));
  }
  const t = li.querySelector('.slot-toggle');
  setText(t, r.running ? '■' : '▶');
  t.setAttribute('aria-label', `${r.name || r.code} 슬롯 ${r.running ? '정지' : '시작'}`);
  t.title = r.toggleTitle || '';
  t.disabled = !!r.toggleDisabled;
  t.classList.toggle('stop', !!r.running);
}

/**
 * 계좌 요약 카드
 * s: computeAccountSummary 결과 + { dailyCount, dailyMax, running, total slots, halt, note }
 */
export function renderAccountSummary(container, s) {
  clear(container);
  const totalText = s.total != null
    ? `${fmtKrw(s.total)}${s.totalReturn != null ? ` (${fmtPct(s.totalReturn)})` : ''}${s.priceWaiting ? ' · 일부 가격 대기' : ''}`
    : '-';
  const row = (label, value, cls) => el('div', { class: 'stat' }, [el('dt', { text: label }), el('dd', { class: cls || '', text: value })]);
  container.append(el('dl', { class: 'stats acct-stats' }, [
    row('총 평가', totalText, s.totalReturn != null ? trendClass(s.totalReturn) : ''),
    row('KRW 잔고', fmtKrw(s.krw)),
    row('평가손익(봇 보유)', fmtSignedKrw(s.unrealized || 0), trendClass(s.unrealized || 0)),
    row('누적 실현손익', fmtSignedKrw(s.realized || 0), trendClass(s.realized || 0)),
    row('오늘 주문', `${s.dailyCount}/${s.dailyMax}회`),
    row('실행 슬롯', `${s.running}/${s.slotCount}`)
  ]));
  if (s.note) container.append(el('p', { class: 'muted small', text: s.note }));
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
    row('평가금액', value != null ? fmtKrw(value) : '-'),
    row('평가손익', pnl != null ? `${fmtSignedKrw(pnl)} (${fmtPct(pnl / pos.cost)})` : '-', pnl != null ? trendClass(pnl) : ''),
    row('이 종목 실현손익', fmtSignedKrw(h.realized || 0), trendClass(h.realized || 0)),
    row('계좌 보유(전체)', h.accountQty != null ? `${fmtQtyShort(h.accountQty)} ${h.coin}` : '-')
  ]));
  if (h.mode === 'live') {
    container.append(el('p', { class: 'muted small', text: '봇은 이 슬롯이 산 수량만 매도합니다. 원래 갖고 있던 코인은 "계좌 보유(전체)"에만 보입니다.' }));
  }
}

function fmtQtyShort(q) {
  if (!Number.isFinite(q)) return '-';
  return new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 8 }).format(q);
}
