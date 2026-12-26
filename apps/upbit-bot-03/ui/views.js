// 렌더링 도우미. 외부 데이터·사용자 입력은 textContent로만 넣는다(innerHTML 사용 안 함)
import { roundToTick, tickSize, decimalsOf } from '../lib/market-rules.js';
import { formatKst, kstDateKey } from '../lib/candles.js';
import { paramsText } from '../lib/bot.js';

export function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, String(v));
  }
  for (const c of [].concat(children)) {
    if (c == null || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

const nf = (max, min = 0) => new Intl.NumberFormat('ko-KR', { maximumFractionDigits: max, minimumFractionDigits: min });
const nf0 = nf(0);

export function fmtKrw(n, withUnit = true) {
  if (n == null || !Number.isFinite(n)) return '-';
  const s = Math.abs(n) >= 100 ? nf0.format(Math.round(n)) : nf(2).format(n);
  return withUnit ? `${s}원` : s;
}

export function fmtSignedKrw(n) {
  if (n == null || !Number.isFinite(n)) return '-';
  return `${n > 0 ? '+' : ''}${fmtKrw(n)}`;
}

// 호가 단위 기준 가격 표시
export function fmtPrice(p) {
  if (p == null || !Number.isFinite(p) || p <= 0) return '-';
  const d = decimalsOf(tickSize(p));
  return nf(d, d).format(roundToTick(p));
}

export function fmtPct(r, digits = 2) {
  if (r == null || !Number.isFinite(r)) return '-';
  const v = r * 100;
  return `${v > 0 ? '+' : ''}${v.toFixed(digits)}%`;
}

export function fmtQty(q) {
  if (q == null || !Number.isFinite(q)) return '-';
  return nf(8).format(q);
}

// 거래대금 축약(억/조)
export function fmtBigKrw(n) {
  if (!Number.isFinite(n)) return '-';
  if (n >= 1e12) return `${nf(2).format(n / 1e12)}조`;
  if (n >= 1e8) return `${nf0.format(n / 1e8)}억`;
  return `${nf0.format(n / 1e4)}만`;
}

// 상태 줄용 등락률(예: −3.2%)
export function fmtSignedPct(r, digits = 1) {
  return fmtPct(r, digits).replace(/^-/, '−');
}

export function trendClass(v) {
  return v > 0 ? 'up' : v < 0 ? 'down' : 'flat';
}

export function setText(node, text, cls) {
  if (!node) return;
  node.textContent = text;
  if (cls !== undefined) {
    node.classList.remove('up', 'down', 'flat');
    if (cls) node.classList.add(cls);
  }
}

const KIND_LABEL = { buy: '매수', sell: '매도', signal: '신호', warn: '경고', error: '오류', info: '정보' };
const FILTERS = {
  all: () => true,
  trade: (l) => l.kind === 'buy' || l.kind === 'sell',
  signal: (l) => l.kind === 'signal',
  warn: (l) => l.kind === 'warn' || l.kind === 'error'
};

// 종목(슬롯) 필터: slotId가 같거나, slotId가 없는 옛 로그는 마켓으로 맞춘다
export function logMatchesSlot(l, slot) {
  if (!slot) return true;
  if (l.slotId) return l.slotId === slot.id;
  return !!l.market && l.market === slot.market;
}

// 로그의 매개변수 JSON({"budgetKrw":60000,...})을 사람이 읽는 문장으로(표시용, 저장값은 그대로)
export function logMsgText(msg) {
  if (!msg) return '';
  return String(msg).replace(/\{[^{}]*\}/g, (m) => {
    try {
      const o = JSON.parse(m);
      if (o && typeof o === 'object' && !Array.isArray(o)) return paramsText(o) || m;
    } catch { /* JSON이 아니면 그대로 */ }
    return m;
  });
}

// 로그 시각: 오늘(KST)이면 14:15:55, 아니면 12-17 14:15
export function logTimeText(at, now = Date.now()) {
  if (!Number.isFinite(at)) return '';
  if (kstDateKey(at) === kstDateKey(now)) return formatKst(at, 'time');
  return formatKst(at, 'datetime').replace('/', '-');
}

const coinOfMarket = (market) => (market || '').split('-')[1] || '';

// 종목 표시: 한글 이름이 있으면 '비트코인 BTC', 없으면 마켓 코드
export function logMarketText(market, korean) {
  if (!market) return '';
  if (!korean) return market;
  return market.startsWith('KRW-') ? `${korean} ${coinOfMarket(market)}` : `${korean} ${market}`;
}

// 매매 줄 항목(값이 없는 항목은 뺀다). 매도 손익은 따로
export function logTradeParts(l) {
  if (l.kind !== 'buy' && l.kind !== 'sell') return { parts: [], pnl: null };
  const ok = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;
  const coin = coinOfMarket(l.market);
  const parts = [];
  if (ok(l.price)) parts.push(`가격 ${fmtPrice(l.price)}`);
  if (ok(l.qty)) parts.push(`수량 ${fmtQty(l.qty)}${coin ? ` ${coin}` : ''}`);
  if (ok(l.krw)) parts.push(`금액 ${fmtKrw(l.krw)}`);
  if (ok(l.fee)) parts.push(`수수료 ${fmtKrw(l.fee)}`);
  let pnl = null;
  if (l.kind === 'sell' && typeof l.pnl === 'number' && Number.isFinite(l.pnl)) {
    pnl = { text: `${fmtSignedKrw(l.pnl)}${Number.isFinite(l.pnlPct) ? ` (${fmtPct(l.pnlPct, 1)})` : ''}`, cls: trendClass(l.pnl) };
  }
  return { parts, pnl };
}

// 로그 목록(모바일·PC 공통 카드). 최신이 위. opts.slot = { id, market }이면 그 종목만, opts.nameOf(market) → 한글 이름
export function renderLogs(listNode, logs, filter = 'all', emptyNode, opts = {}) {
  clear(listNode);
  const list = logs.filter((l) => (FILTERS[filter] || FILTERS.all)(l) && logMatchesSlot(l, opts.slot));
  if (emptyNode) emptyNode.hidden = list.length > 0;
  const now = opts.now ?? Date.now();
  for (const l of list) {
    const market = logMarketText(l.market, l.market && opts.nameOf ? opts.nameOf(l.market) : '');
    const head = el('div', { class: 'log-head' }, [
      el('time', { class: 'log-time', datetime: Number.isFinite(l.at) ? new Date(l.at).toISOString() : null, title: Number.isFinite(l.at) ? `${formatKst(l.at, 'full')} KST` : null, text: logTimeText(l.at, now) }),
      el('span', { class: `log-kind kind kind-${l.kind}`, text: KIND_LABEL[l.kind] || l.kind }),
      market ? el('span', { class: 'log-market', text: market }) : null,
      l.mode === 'live' ? el('span', { class: 'badge live', text: `실거래${l.dryRun ? '·DRY' : ''}` }) : null
    ]);
    const item = el('li', { class: `log-item log-${l.kind}` }, [head, el('p', { class: 'log-msg', text: logMsgText(l.msg) })]);
    const { parts, pnl } = logTradeParts(l);
    if (parts.length || pnl) {
      const trade = el('p', { class: 'log-trade' }, parts.join(' · '));
      if (pnl) {
        if (parts.length) trade.append(' · ');
        trade.append('손익 ', el('strong', { class: `log-pnl ${pnl.cls}`, text: pnl.text }));
      }
      item.append(trade);
    }
    listNode.append(item);
  }
}

export function logsToCsv(logs) {
  const head = ['시각(KST)', '모드', '구분', '슬롯', '마켓', '가격', '수량', '금액', '수수료', '손익', '내용'];
  const esc = (v) => {
    const s = v == null ? '' : String(v);
    // 스프레드시트 수식 주입 방지
    const safe = /^[=+\-@]/.test(s) && !/^-?\d/.test(s) ? `'${s}` : s;
    return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const rows = logs.map((l) => [formatKst(l.at, 'full'), l.mode, KIND_LABEL[l.kind] || l.kind, l.slotId || '', l.market, l.price ?? '', l.qty ?? '', l.krw ?? '', l.fee ?? '', l.pnl ?? '', l.msg]);
  return '﻿' + [head, ...rows].map((r) => r.map(esc).join(',')).join('\n');
}

// 내 계좌 요약
export function renderAccount(container, a) {
  clear(container);
  const row = (label, value, cls) => el('div', { class: 'stat' }, [
    el('dt', { text: label }),
    el('dd', { class: cls || '', text: value })
  ]);
  const items = [
    row('총자산', a.total != null ? `${fmtKrw(a.total)}${a.totalReturn != null ? ` (${fmtPct(a.totalReturn)})` : ''}` : '-', a.totalReturn != null ? trendClass(a.totalReturn) : ''),
    row('KRW 잔고', fmtKrw(a.krw)),
    row('보유 수량', a.qty ? `${fmtQty(a.qty)} ${a.coin}` : `0 ${a.coin || ''}`),
    row('평균 매수가', a.avgPrice ? fmtPrice(a.avgPrice) : '-'),
    row('평가금액', a.value ? fmtKrw(a.value) : '-'),
    row('평가손익', a.unrealized != null ? `${fmtSignedKrw(a.unrealized)} (${fmtPct(a.unrealizedPct)})` : '-', a.unrealized != null ? trendClass(a.unrealized) : ''),
    row('누적 실현손익', fmtSignedKrw(a.realized || 0), trendClass(a.realized || 0))
  ];
  container.append(el('dl', { class: 'stats' }, items));
  if (a.note) container.append(el('p', { class: 'muted small', text: a.note }));
}

// 백테스트 결과
export function renderBacktest(container, r) {
  clear(container);
  if (!r) return;
  const stat = (label, value, cls) => el('div', { class: 'stat' }, [el('dt', { text: label }), el('dd', { class: cls || '', text: value })]);
  container.append(
    el('p', { class: 'muted small', text: `${formatKst(r.from, 'datetime')} ~ ${formatKst(r.to, 'datetime')} · 15분봉 ${r.equity.length.toLocaleString('ko-KR')}개 · 처음 돈 ${fmtKrw(r.initialKrw)}` }),
    el('dl', { class: 'stats' }, [
      stat('총 수익률', fmtPct(r.totalReturn), trendClass(r.totalReturn)),
      stat('단순 보유', fmtPct(r.buyHoldReturn), trendClass(r.buyHoldReturn)),
      stat('끝난 매매', `${r.cycles}번`),
      stat('승률', r.winRate == null ? '-' : `${(r.winRate * 100).toFixed(0)}%`),
      stat('평균 이익', r.avgWin == null ? '-' : fmtPct(r.avgWin), 'up'),
      stat('평균 손실', r.avgLoss == null ? '-' : fmtPct(r.avgLoss), 'down'),
      stat('손익비', r.payoff == null ? '-' : `${r.payoff.toFixed(2)}`),
      stat('가장 오래 든 기간', r.longestMs ? `${(r.longestMs / 86400000).toFixed(1)}일` : '-'),
      stat('최대 낙폭(MDD)', r.mdd ? `-${(r.mdd * 100).toFixed(2)}%` : '0%'),
      stat('마지막 돈', fmtKrw(r.finalEquity)),
      stat('코인에 묶인 비율', `${(r.exposure * 100).toFixed(0)}%`)
    ])
  );
  if (r.assumptions?.length) {
    container.append(el('p', { class: 'muted small', text: '체결 가정' }), el('ul', { class: 'muted small bt-assumptions' }, r.assumptions.map((t) => el('li', { text: t }))));
  }
  if (!r.trades.length) {
    container.append(el('p', { class: 'muted', text: '이 기간에는 산 적이 없어요(20일 평균 위에서 1일 평균까지 눌렸다가 다시 넘을 때만 삼).' }));
    return;
  }
  const tbody = el('tbody');
  for (const t of r.trades) {
    tbody.append(el('tr', {}, [
      el('td', { 'data-label': '매수', text: `${formatKst(t.entryT, 'datetime')} · ${fmtPrice(t.entryPrice)}` }),
      el('td', { 'data-label': '매도', text: t.open ? `보유 중 · 종가 ${fmtPrice(t.exitPrice)}` : `${formatKst(t.exitT, 'datetime')} · ${fmtPrice(t.exitPrice)}` }),
      el('td', { 'data-label': '손익', class: `num ${trendClass(t.pnl)}`, text: `${fmtSignedKrw(t.pnl)} (${fmtPct(t.pnlPct)})` })
    ]));
  }
  container.append(el('div', { class: 'table-wrap' }, el('table', { class: 'table cards' }, [
    el('thead', {}, el('tr', {}, [el('th', { text: '매수' }), el('th', { text: '매도' }), el('th', { text: '손익' })])),
    tbody
  ])));
}
