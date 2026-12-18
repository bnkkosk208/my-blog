// 매수·매도 포인트(v2): v1.2.2 main.js의 tradePoints·dipPrevClose·renderPoints 거리 계산을 순수 함수로 옮김
// DOM·전역 상태·네트워크 없음 — 이미 받은 전략 캔들과 실시간 가격만으로 계산한다(업비트 요청을 만들지 않음)
import { dipBuyLine, dipTakeProfit, dipStopLine, PARAM_SPECS } from '../lib/strategies.js';
import { roundToTick } from '../lib/market-rules.js';

const DAY = 86400000;

// 상태 줄용 등락률(예: −3.2%)
export function fmtGapPct(r, digits = 1) {
  if (r == null || !Number.isFinite(r)) return '-';
  const v = r * 100;
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(digits)}%`;
}

/** 조정 매수의 기준(전일 종가): 일봉 목록에서 오늘 봉 바로 앞 봉의 종가 */
export function dipPrevClose(candles, now) {
  const cs = candles || [];
  const day = Math.floor(now / DAY) * DAY;
  const last = cs[cs.length - 1];
  if (!last) return 0;
  return last.t === day ? cs[cs.length - 2]?.c || 0 : last.c;
}

/**
 * @param {{ slot?, strategyId?, params?, safety?, result, position, candles, now }} o
 *   safety: 슬롯 안전장치 { stopLoss:{on,pct}, takeProfit:{on,pct} }
 *   candles: dip은 일봉(형성 중 포함). 판정 결과(result)가 없을 때 매수선 계산에만 쓴다
 * @returns {Array<{kind:'buy'|'sell-up'|'sell-down'|'note', label?, price?, text?}>}
 */
export function tradePoints({ slot = null, strategyId, params, safety, result = null, position = null, candles = [], now = Date.now() }) {
  // slot을 주면 그 슬롯의 전략·파라미터·안전장치를 쓴다
  const sid = strategyId || slot?.strategyId;
  params = params || slot?.params?.[sid] || {};
  safety = safety || slot?.safety || {};
  const i = result?.indicators || {};
  const pos = position;
  const list = [];
  if (sid === 'dip') {
    // 입력 중인 하락폭·익절폭·손절폭을 바로 반영한다(판정 결과를 기다리지 않음)
    const p = params;
    const ok = (v, max) => Number.isFinite(v) && v > 0 && v <= max;
    const entry = pos?.avgPrice || i.entry;
    if (entry > 0) {
      if (ok(p.risePct, 100)) list.push({ kind: 'sell-up', label: `익절 +${p.risePct}%`, price: dipTakeProfit(entry, p.risePct) });
      if (ok(p.stopPct, 100)) list.push({ kind: 'sell-down', label: `손절 −${p.stopPct}%`, price: dipStopLine(entry, p.stopPct) });
    } else {
      const prevClose = i.prevClose || dipPrevClose(candles, now);
      if (prevClose > 0 && ok(p.dropPct, 100)) list.push({ kind: 'buy', label: `매수 −${p.dropPct}%`, price: dipBuyLine(prevClose, p.dropPct) });
    }
  } else if (sid === 'vb') {
    if (pos) list.push({ kind: 'note', text: '내일 09:00에 매도' });
    else if (i.target) list.push({ kind: 'buy', label: '매수', price: i.target });
  } else if (result?.reason) {
    // 이동평균·RSI는 가격선이 없어 지금 신호 상태만 보여 준다
    list.push({ kind: 'note', text: result.reason });
  }
  // 슬롯 안전장치 손절·익절(보유 중일 때)
  if (pos && pos.avgPrice > 0) {
    const sf = safety || {};
    if (sf.takeProfit?.on) list.push({ kind: 'sell-up', label: '익절(설정)', price: pos.avgPrice * (1 + sf.takeProfit.pct / 100) });
    if (sf.stopLoss?.on) list.push({ kind: 'sell-down', label: '손절(설정)', price: pos.avgPrice * (1 - sf.stopLoss.pct / 100) });
  }
  return list;
}

/**
 * 현재가에서 이 선까지 남은 거리(+면 더 올라야, −면 더 내려야 닿음)와 도달 여부
 * 내려가서 닿는 선(조정 매수의 매수선·손절선)과 올라가서 닿는 선(돌파 매수선·익절선)
 */
export function pointGap(point, price, strategyId) {
  if (!point || !(point.price > 0) || !(price > 0)) return { gap: null, hit: false };
  const gap = point.price / price - 1;
  const fromAbove = point.kind === 'sell-down' || (point.kind === 'buy' && strategyId === 'dip');
  return { gap, hit: fromAbove ? gap >= 0 : gap <= 0 };
}

/** 가격선 중 현재가에서 가장 가까운 1개(없으면 첫 note, 그것도 없으면 null) */
export function nearestPoint(points, price, strategyId) {
  let best = null;
  let bestAbs = Infinity;
  for (const pt of points || []) {
    if (pt.kind === 'note' || !(pt.price > 0)) continue;
    const g = pointGap(pt, price, strategyId);
    const abs = g.gap == null ? Infinity : g.hit ? 0 : Math.abs(g.gap);
    if (best == null || abs < bestAbs) {
      best = { ...pt, ...g };
      bestAbs = abs;
    }
  }
  if (best) return best;
  const note = (points || []).find((p) => p.kind === 'note');
  return note ? { ...note, gap: null, hit: false } : null;
}

function lineName(pt) {
  if (pt.kind === 'buy') return '매수선';
  if (pt.kind === 'sell-up') return '익절';
  return '손절';
}

function shortNote(text, holding) {
  if (!text) return '-';
  if (text.includes('09:00')) return '09:00 매도';
  if (text.includes('데이터 부족')) return '데이터 부족';
  return holding ? '매도 신호 대기' : '매수 신호 대기';
}

/**
 * 슬롯 행 2줄째의 "다음 포인트까지 거리" 문구
 * @param {{ points, price, strategyId, holding, waiting, hasData }} o
 *   waiting: 캔들 대기 중(판정 대기) / hasData: 캔들이나 판정 결과가 있음(정지 슬롯은 없으면 '-')
 */
export function slotPointText({ points, price, strategyId, holding = false, waiting = false, hasData = true }) {
  if (waiting && !(points && points.length)) return '판정 대기';
  if (!hasData) return '-';
  const pt = nearestPoint(points, price, strategyId);
  if (!pt) return '-';
  if (pt.kind === 'note') return shortNote(pt.text, holding);
  const name = lineName(pt);
  if (pt.hit) return name === '매수선' ? '매수선 도달' : `${name}선 도달`;
  if (pt.gap == null) return `${name} ${Math.round(pt.price).toLocaleString('ko-KR')}`;
  return `${name}까지 ${fmtGapPct(pt.gap)}`;
}

const KIND_ORDER = { buy: 0, 'sell-up': 1, 'sell-down': 2 };

/**
 * 종목 카드(v2.1)의 매수·매도 포인트 줄. 가격선은 현재가에서 가까운 순으로 최대 max개를 고른 뒤 매수→익절→손절 순으로 보여 준다
 * @param {{ points, price, strategyId, holding?, waiting?, loading?, hasData?, max? }} o
 *   loading: 정지 종목의 캔들을 아직 받지 못함(로드 예약 중) / empty: 받았는데 캔들이 0개 / waiting: 실행 중인데 아직 판정 전
 * @returns {{ state:'loading'|'waiting'|'none'|'note'|'lines', text:string,
 *   lines:Array<{kind, name, price, gapText, hit}> }}
 *   text: 한 줄 요약(스크린리더·좁은 자리용). lines: 가격선 줄(state가 'lines'일 때만)
 */
export function cardPointLines({ points, price, strategyId, holding = false, waiting = false, loading = false, empty = false, hasData = true, max = 2 }) {
  const list = points || [];
  if (waiting && !list.length) return { state: 'waiting', text: '판정 대기', lines: [] };
  if (!hasData) {
    if (loading) return { state: 'loading', text: '불러오는 중…', lines: [] };
    // (Review) 받았지만 캔들이 0개(신규 상장 등) — '불러오는 중'에 머물지 않게
    return empty ? { state: 'none', text: '캔들 없음', lines: [] } : { state: 'none', text: '-', lines: [] };
  }
  const priced = list
    .filter((pt) => pt.kind !== 'note' && pt.price > 0)
    .map((pt, i) => ({ pt, i, ...pointGap(pt, price, strategyId) }));
  if (!priced.length) {
    const note = list.find((pt) => pt.kind === 'note');
    return note ? { state: 'note', text: shortNote(note.text, holding), lines: [] } : { state: 'none', text: '-', lines: [] };
  }
  const dist = (x) => (x.gap == null ? Infinity : x.hit ? 0 : Math.abs(x.gap));
  const chosen = [...priced].sort((a, b) => dist(a) - dist(b) || a.i - b.i).slice(0, Math.max(1, max));
  chosen.sort((a, b) => KIND_ORDER[a.pt.kind] - KIND_ORDER[b.pt.kind] || a.i - b.i);
  const lines = chosen.map(({ pt, gap, hit }) => ({
    kind: pt.kind,
    name: pt.kind === 'buy' ? '매수선' : pt.label,
    price: pt.price,
    gapText: hit ? '도달' : gap == null ? '' : fmtGapPct(gap),
    hit
  }));
  return { state: 'lines', text: slotPointText({ points: list, price, strategyId, holding, waiting, hasData }), lines };
}

// ---------- 조정 매수 매수가 ↔ 하락폭 연동(v2.2) ----------
// 저장·판정은 하락폭(%)만 쓰고, 매수가는 그날의 전일 종가로 다시 계산하는 파생값이다(결정 T1)
const DROP_SPEC = PARAM_SPECS.dip.find((s) => s.key === 'dropPct');

/** 하락폭 → 매수가: 매수선을 호가 단위로 내림(체결가는 호가 단위뿐이라 '가격 ≤ 매수선'과 같은 판정) */
export function dipPriceFromDrop(prevClose, dropPct) {
  if (!(prevClose > 0) || !Number.isFinite(dropPct)) return 0;
  const line = dipBuyLine(prevClose, dropPct);
  if (!(line > 0)) return 0;
  // 부동소수 오차(87,992,999.9999…)로 한 호가 아래로 내려가지 않게 아주 작게 보정
  return roundToTick(line * (1 + 1e-12), 'floor');
}

/** 매수가 → 하락폭: 소수 둘째 자리 올림(결정 T5) — 다시 계산한 매수선이 입력가보다 높아지지 않는다 */
export function dipDropFromPrice(prevClose, price) {
  if (!(prevClose > 0) || !Number.isFinite(price)) return NaN;
  return Math.ceil((1 - price / prevClose) * 100 * 100 - 1e-9) / 100;
}

/** 입력 가능한 매수가 범위: 하락폭 50%(min) ~ 1%(max)의 매수가 */
export function dipPriceBounds(prevClose) {
  return { min: dipPriceFromDrop(prevClose, DROP_SPEC.max), max: dipPriceFromDrop(prevClose, DROP_SPEC.min) };
}

const won = (n) => `${Number(n).toLocaleString('ko-KR', { maximumFractionDigits: 8 })}원`;

/**
 * 매수가 칸 입력 검증. ok면 저장할 하락폭(dropPct)과 실제 매수선(line)을 돌려준다
 * @returns {{ok:true, dropPct:number, line:number}|{ok:false, error:string}}
 */
export function dipPriceCheck(prevClose, price) {
  if (!(prevClose > 0)) return { ok: false, error: '전일 종가를 아직 받지 못했습니다' };
  if (!Number.isFinite(price) || price <= 0) return { ok: false, error: '매수가를 숫자로 입력하세요' };
  if (price >= prevClose) return { ok: false, error: `매수가는 전일 종가(${won(prevClose)})보다 낮아야 합니다` };
  const dropPct = dipDropFromPrice(prevClose, price);
  if (!(dropPct >= DROP_SPEC.min && dropPct <= DROP_SPEC.max)) {
    const b = dipPriceBounds(prevClose);
    return { ok: false, error: `매수가는 ${won(b.min)}~${won(b.max)} 사이여야 합니다(하락폭 ${DROP_SPEC.min}~${DROP_SPEC.max}%)` };
  }
  return { ok: true, dropPct, line: dipPriceFromDrop(prevClose, dropPct) };
}
