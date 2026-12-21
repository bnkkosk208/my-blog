// 매수·매도 포인트(v2): v1.2.2 main.js의 tradePoints·dipPrevClose·renderPoints 거리 계산을 순수 함수로 옮김
// DOM·전역 상태·네트워크 없음 — 이미 받은 전략 캔들과 실시간 가격만으로 계산한다(업비트 요청을 만들지 않음)
import { dipBuyLine, dipTakeProfit, dipStopLine, atOrAbove, atOrBelow, PARAM_SPECS } from '../lib/strategies.js';
import { roundToTick, FEE_RATE } from '../lib/market-rules.js';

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
 * 조정 매수의 매수·매도 가격선(v2.3: 전략은 조정 매수 하나)
 * @param {{ slot?, params?, safety?, result, position, candles, now }} o
 *   safety: 슬롯 안전장치 { stopLoss:{on,pct}, takeProfit:{on,pct} }
 *   candles: 일봉(형성 중 포함). 판정 결과(result)가 없을 때 매수선 계산에만 쓴다
 * @returns {Array<{kind:'buy'|'sell-up'|'sell-down', label, price}>}
 */
export function tradePoints({ slot = null, params, safety, result = null, position = null, candles = [], now = Date.now() }) {
  // slot을 주면 그 슬롯의 파라미터·안전장치를 쓴다
  params = params || slot?.params?.dip || {};
  safety = safety || slot?.safety || {};
  const i = result?.indicators || {};
  const pos = position;
  const list = [];
  // 입력 중인 하락폭·익절폭·손절폭을 바로 반영한다(판정 결과를 기다리지 않음)
  const p = params;
  const ok = (v, max) => Number.isFinite(v) && v > 0 && v <= max;
  const entry = pos?.avgPrice || i.entry;
  if (entry > 0) {
    if (ok(p.risePct, 100)) list.push({ kind: 'sell-up', label: `익절 +${p.risePct}%`, price: dipTakeProfit(entry, p.risePct) });
    if (ok(p.stopPct, 100)) list.push({ kind: 'sell-down', label: `손절 −${p.stopPct}%`, price: dipStopLine(entry, p.stopPct) });
  } else {
    // v2.9: 판정 결과의 기준가(basePrice)를 먼저 쓴다. 현재가(시작가) 기준인데 기준가가 아직 없으면(정지 중) 매수선을 만들지 않는다
    const startBase = i.base ? i.base === 'start' : p.dropBase === 'start';
    const base = i.basePrice || i.prevClose || (startBase ? 0 : dipPrevClose(candles, now));
    if (base > 0 && ok(p.dropPct, 100)) {
      list.push({ kind: 'buy', label: `매수 −${p.dropPct}%`, price: dipBuyLine(base, p.dropPct), ...(startBase ? { base: 'start' } : {}) });
    }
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
 * 내려가서 닿는 선(매수선·손절선)과 올라가서 닿는 선(익절선)
 */
export function pointGap(point, price) {
  if (!point || !(point.price > 0) || !(price > 0)) return { gap: null, hit: false };
  const gap = point.price / price - 1;
  const fromAbove = point.kind === 'sell-down' || point.kind === 'buy';
  return { gap, hit: fromAbove ? gap >= 0 : gap <= 0 };
}

/** 가격선 중 현재가에서 가장 가까운 1개(없으면 null) */
export function nearestPoint(points, price) {
  let best = null;
  let bestAbs = Infinity;
  for (const pt of points || []) {
    if (!(pt.price > 0)) continue;
    const g = pointGap(pt, price);
    const abs = g.gap == null ? Infinity : g.hit ? 0 : Math.abs(g.gap);
    if (best == null || abs < bestAbs) {
      best = { ...pt, ...g };
      bestAbs = abs;
    }
  }
  return best;
}

function lineName(pt) {
  if (pt.kind === 'buy') return '매수선';
  if (pt.kind === 'sell-up') return '익절';
  return '손절';
}

/**
 * 슬롯 행 2줄째의 "다음 포인트까지 거리" 문구
 * @param {{ points, price, waiting, hasData }} o
 *   waiting: 캔들 대기 중(판정 대기) / hasData: 캔들이나 판정 결과가 있음(정지 슬롯은 없으면 '-')
 */
export function slotPointText({ points, price, waiting = false, hasData = true }) {
  if (waiting && !(points && points.length)) return '판정 대기';
  if (!hasData) return '-';
  const pt = nearestPoint(points, price);
  if (!pt) return '-';
  const name = lineName(pt);
  if (pt.hit) return name === '매수선' ? '매수선 도달' : `${name}선 도달`;
  if (pt.gap == null) return `${name} ${Math.round(pt.price).toLocaleString('ko-KR')}`;
  return `${name}까지 ${fmtGapPct(pt.gap)}`;
}

const KIND_ORDER = { buy: 0, 'sell-up': 1, 'sell-down': 2 };

/**
 * 종목 카드(v2.1)의 매수·매도 포인트 줄. 가격선은 현재가에서 가까운 순으로 최대 max개를 고른 뒤 매수→익절→손절 순으로 보여 준다
 * @param {{ points, price, waiting?, loading?, empty?, hasData?, max? }} o
 *   loading: 정지 종목의 캔들을 아직 받지 못함(로드 예약 중) / empty: 받았는데 캔들이 0개 / waiting: 실행 중인데 아직 판정 전
 * @returns {{ state:'loading'|'waiting'|'none'|'lines', text:string,
 *   lines:Array<{kind, name, price, gapText, hit}> }}
 *   text: 한 줄 요약(스크린리더·좁은 자리용). lines: 가격선 줄(state가 'lines'일 때만)
 */
export function cardPointLines({ points, price, waiting = false, loading = false, empty = false, hasData = true, max = 2 }) {
  const list = points || [];
  if (waiting && !list.length) return { state: 'waiting', text: '판정 대기', lines: [] };
  if (!hasData) {
    if (loading) return { state: 'loading', text: '불러오는 중…', lines: [] };
    // (Review) 받았지만 캔들이 0개(신규 상장 등) — '불러오는 중'에 머물지 않게
    return empty ? { state: 'none', text: '캔들 없음', lines: [] } : { state: 'none', text: '-', lines: [] };
  }
  const priced = list
    .filter((pt) => pt.price > 0)
    .map((pt, i) => ({ pt, i, ...pointGap(pt, price) }));
  if (!priced.length) return { state: 'none', text: '-', lines: [] };
  const dist = (x) => (x.gap == null ? Infinity : x.hit ? 0 : Math.abs(x.gap));
  const chosen = [...priced].sort((a, b) => dist(a) - dist(b) || a.i - b.i).slice(0, Math.max(1, max));
  chosen.sort((a, b) => KIND_ORDER[a.pt.kind] - KIND_ORDER[b.pt.kind] || a.i - b.i);
  const lines = chosen.map(({ pt, gap, hit }) => ({
    kind: pt.kind,
    name: pt.kind === 'buy' ? (pt.base === 'start' ? '매수선(시작가)' : '매수선') : pt.label,
    price: pt.price,
    gapText: hit ? '도달' : gap == null ? '' : fmtGapPct(gap),
    hit
  }));
  return { state: 'lines', text: slotPointText({ points: list, price, waiting, hasData }), lines };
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
 * v2.9 현재가(시작가) 기준인데 아직 기준가가 없는 카드(정지 중)의 한 줄. 아니면 ''
 * 지금 가격으로 미리 계산하면 거리가 늘 −N%로 고정돼 뜻이 없으므로 거리·도달 대신 이 문구만 보여 준다
 * @param {{ params, running?:boolean, position?:object|null, basePrice?:number }} o
 */
export function startBaseCardText({ params = {}, running = false, position = null, basePrice = 0 }) {
  if (params.dropBase !== 'start' || position || basePrice > 0) return '';
  const d = Number.isFinite(params.dropPct) ? params.dropPct : null;
  if (running) return '기준가 대기(현재가 수신 전)';
  return d == null ? '시작하면 현재가 기준' : `시작하면 현재가 −${d}%`;
}

/**
 * 매수가 칸 입력 검증. ok면 저장할 하락폭(dropPct)과 실제 매수선(line)을 돌려준다
 * @returns {{ok:true, dropPct:number, line:number}|{ok:false, error:string}}
 */
export function dipPriceCheck(prevClose, price, baseName = '전일 종가') {
  if (!(prevClose > 0)) return { ok: false, error: `${baseName}를 아직 받지 못했습니다` };
  if (!Number.isFinite(price) || price <= 0) return { ok: false, error: '매수가를 숫자로 입력하세요' };
  if (price >= prevClose) return { ok: false, error: `매수가는 ${baseName}(${won(prevClose)})보다 낮아야 합니다` };
  const dropPct = dipDropFromPrice(prevClose, price);
  if (!(dropPct >= DROP_SPEC.min && dropPct <= DROP_SPEC.max)) {
    const b = dipPriceBounds(prevClose);
    return { ok: false, error: `매수가는 ${won(b.min)}~${won(b.max)} 사이여야 합니다(하락폭 ${DROP_SPEC.min}~${DROP_SPEC.max}%)` };
  }
  return { ok: true, dropPct, line: dipPriceFromDrop(prevClose, dropPct) };
}

// ---------- RSI 지수 표시(v2.3, 참고용 — 매매 판정에 안 씀) ----------
// 과매도 기준(결정 S4: 45 고정). 화면에 보이는 값(소수 첫째 자리 반올림)으로 판정해 숫자와 배지가 항상 맞는다
export const OVERSOLD_RSI = 45;

/**
 * @param {number|null} rsi liveRsi 결과
 * @returns {{ text:string, value:number|null, oversold:boolean, label:string }}
 *   text: 화면 글자('RSI 38.2' / 'RSI —'), label: 스크린리더 문구
 */
export function rsiView(rsi) {
  if (typeof rsi !== 'number' || !Number.isFinite(rsi)) return { text: 'RSI —', value: null, oversold: false, label: 'RSI 데이터 없음' };
  const value = Math.round(rsi * 10) / 10;
  const oversold = value <= OVERSOLD_RSI;
  const text = `RSI ${value.toFixed(1)}`;
  return { text, value, oversold, label: oversold ? `${text} 과매도` : text };
}

// ---------- 시작 확인 창 경고(v2.3) ----------
/**
 * 보유 중인 슬롯을 시작하면 첫 판정에서 바로 시장가 매도되는지(현재가가 이미 익절선 이상 또는 손절선 이하)
 * 엔진과 같은 순서로 본다: 슬롯 안전장치 손절·익절 → 조정 매수 익절·손절
 * @param {{ position, price, params, safety? }} o
 * @returns {string} 경고 문구(없으면 '')
 */
export function startSellWarning({ position, price, params = {}, safety = {} }) {
  const entry = position?.avgPrice;
  if (!(entry > 0) || !(price > 0)) return '';
  const change = price / entry - 1;
  const why = [];
  if (safety?.stopLoss?.on && change <= -safety.stopLoss.pct / 100) why.push(`안전장치 손절 −${safety.stopLoss.pct}%`);
  if (safety?.takeProfit?.on && change >= safety.takeProfit.pct / 100) why.push(`안전장치 익절 +${safety.takeProfit.pct}%`);
  if (Number.isFinite(params.risePct) && atOrAbove(price, dipTakeProfit(entry, params.risePct))) why.push(`익절선 +${params.risePct}% 이상`);
  if (Number.isFinite(params.stopPct) && atOrBelow(price, dipStopLine(entry, params.stopPct))) why.push(`손절선 −${params.stopPct}% 이하`);
  if (!why.length) return '';
  return `⚠ 시작하면 바로 시장가 매도됩니다 — 현재가가 매수가 대비 ${fmtGapPct(change, 2)}로 이미 ${why[0]}입니다.`;
}

// ---------- v2.5 작은 익절·하락폭 안내(오류 아님 — 저장·시작은 된다) ----------
const pctText = (v) => String(Math.round(v * 100) / 100);

/**
 * 익절폭이 왕복 수수료(매수·매도 각 feeRate)에 비해 너무 작으면 경고 문구, 아니면 ''
 * 익절선은 수수료를 빼기 전 가격 기준이라 왕복 수수료(약 0.1%)만큼은 남지 않는다
 * @param {number} risePct 익절 상승폭(%)
 * @param {number} [feeRate=FEE_RATE] 한쪽 수수료율(0.0005 = 0.05%)
 */
export function feeWarning(risePct, feeRate = FEE_RATE) {
  if (typeof risePct !== 'number' || !Number.isFinite(risePct) || !(risePct > 0)) return '';
  const round = feeRate * 2 * 100; // 왕복 수수료(%)
  const eps = 1e-9;
  if (risePct <= round + eps) return `⚠ 익절 ${pctText(risePct)}%는 왕복 수수료(약 ${pctText(round)}%)와 같거나 작아 익절해도 손해예요.`;
  if (risePct <= round * 2 + eps) {
    return `⚠ 익절 ${pctText(risePct)}%는 왕복 수수료(약 ${pctText(round)}%)를 빼면 약 ${pctText(risePct - round)}%만 남아요. 슬리피지가 있으면 손해일 수 있어요.`;
  }
  return '';
}

/** 매수 하락폭이 1% 미만이면 안내 한 줄(거의 매일 매수할 수 있음), 아니면 '' */
export function smallDropNote(dropPct) {
  if (typeof dropPct !== 'number' || !Number.isFinite(dropPct) || !(dropPct > 0) || dropPct >= 1) return '';
  return `하락폭 ${pctText(dropPct)}%는 작아서 거의 매일 매수할 수 있어요(하루 1회).`;
}

/** % 입력칸에 쉼표가 있으면 오류 문구(천 단위 쉼표로 읽혀 값이 크게 바뀌는 것을 막는다) */
export function pctCommaError(raw) {
  return String(raw ?? '').includes(',') ? '소수점은 . 으로 입력하세요(예: 0.5)' : '';
}

/**
 * (v2.6) 매수선에 닿았는데 봇이 사지 않는 이유를 카드 배지에 쓴다. 사는 상황이면 null(그냥 "도달")
 * @param {{ running:boolean, exitOnly?:boolean, enteredToday?:boolean, halted?:boolean }} o
 * @returns {{ text:string, title:string }|null}
 */
export function buyHitNote({ running, exitOnly = false, enteredToday = false, halted = false }) {
  if (enteredToday) return { text: '오늘 매수함', title: '조정 매수는 하루 한 번만 들어가요. 내일 오전 9시(새 일봉)부터 다시 매수해요' };
  if (!running) return { text: '정지 중', title: '봇이 정지 상태라 자동으로 사지 않아요. ▶로 시작하거나 바로매수를 누르세요' };
  if (exitOnly || halted) return { text: '한도로 중단', title: '오늘 계좌 한도에 닿아 신규 매수를 멈췄어요(KST 자정에 풀림)' };
  return null;
}
