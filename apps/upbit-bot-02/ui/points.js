// 매수·매도 가격선(카드·설정 창 표시용). 전략 판단(evaluate)이 준 값만 보여 준다
// DOM·전역 상태·네트워크 없음
import { dayStartUtc } from '../lib/candles.js';
import { hasParts, swingOf } from '../lib/strategies.js';

// 상태 줄용 등락률(예: −3.2%)
export function fmtGapPct(r, digits = 1) {
  if (r == null || !Number.isFinite(r)) return '-';
  const v = r * 100;
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(digits)}%`;
}

/** 전일 종가: 일봉 목록에서 오늘 봉 바로 앞 봉의 종가 */
export function prevDayClose(candles, now) {
  const cs = candles || [];
  const last = cs[cs.length - 1];
  if (!last) return 0;
  return last.t === dayStartUtc(now) ? cs[cs.length - 2]?.c || 0 : last.c;
}

/**
 * 지금 상황에서 닿으면 주문이 나가는 가격선
 * @param {{ result, position }} o result: evaluate 결과
 * @returns {Array<{kind:'buy'|'sell-up'|'sell-down', label, price}>}
 */
export function tradePoints({ result = null, position = null }) {
  const i = result?.indicators || {};
  const list = [];
  // 추세 + 단타의 가격선은 모두 단타 몫의 것(추세 몫은 가격선 없이 하루 한 번 추세로만 정한다)
  const head = hasParts(position) ? '단타 ' : '';
  const add = (kind, label, price) => { if (price > 0) list.push({ kind, label: head + label, price }); };
  if (swingOf(position)) {
    add('buy', '추가 매수선', i.addLine);
    add('sell-up', '절반 매도선', i.halfLine);
    add('sell-down', '나머지 매도선', i.trailLine);
  } else if (i.trend === 'up') {
    add('buy', '매수선', i.buyLine);
  }
  return list;
}

/**
 * 비어 있는 종목에서 가격선 대신 보여 줄 한 줄. 가격선을 보여 줄 때는 ''
 * 정지 중이면 기준 고점이 없어(시작할 때 가격부터 다시 봄) 거리 대신 얼마나 내려야 사는지만 알려 준다
 * @param {{ result, position?:object|null, running?:boolean, price?:number, strategyId?:string }} o
 */
export function idleText({ result = null, position = null, running = false, price = 0, strategyId = '' }) {
  if (position || !result) return '';
  const i = result.indicators || {};
  if (strategyId === 'trend' || strategyId === 'hybrid') {
    if (!i.ready) return running ? result.reason : i.trend ? '새 일봉을 기다리는 중' : '봉 데이터가 아직 부족해요';
    if (i.trend === 'down') return running ? '추세 아래라 기다리는 중' : '지금은 추세가 아래예요';
    return running ? '추세 위 · 살 차례예요' : '추세 위 · 시작하면 바로 사요';
  }
  if (i.trend === 'down') return running ? '추세가 아래라 기다리는 중' : '지금은 추세가 아래예요';
  if (!i.ready) return running ? '봉 데이터를 기다리는 중' : '봉 데이터가 아직 부족해요';
  if (running) return '';
  return price > 0 ? `시작하면 현재가 ${fmtGapPct(-i.gap / price)}부터` : '시작하면 현재가 기준';
}

/**
 * 추세 따라가기 카드: 지금 추세(위·아래)와 평균값, 평균까지 남은 비율. 자료가 없으면 null
 * 평균은 닿는다고 바로 주문이 나가는 선이 아니라 하루 한 번 종가와 견주는 값이라 '도달'로 표시하지 않는다
 */
export function trendCardPoint({ result = null, position = null, running = false, maDays = 0 }) {
  const i = result?.indicators || {};
  if (!i.trend || !(i.ma > 0)) return null;
  const head = position ? (i.ready ? (i.trend === 'up' ? '추세 위 · 들고 있어요' : '추세 아래 · 팔 차례예요') : result.reason) : idleText({ result, running, strategyId: 'trend' });
  const gapText = Number.isFinite(i.maGap) ? `평균까지 ${fmtGapPct(i.maGap)}` : '';
  const line = { kind: i.trend === 'up' ? 'trend-up' : 'trend-down', name: `${maDays}일 평균`, price: i.ma, gapText, hit: false };
  return { state: 'lines', head, text: [head, gapText].filter(Boolean).join(' · '), lines: [line] };
}

/** 단타 몫의 지금 상태 한마디 */
export function swingText(position) {
  const s = position?.swing;
  return !s ? '단타 대기' : s.stage === 2 ? '단타 절반 팔고 나머지 보유' : `단타 ${s.buys}번 삼`;
}

/**
 * 추세 + 단타 카드. 비어 있으면 추세 따라가기와 같은 모양, 들고 있으면 추세·단타 상태 한 줄과 단타 가격선
 * @param {object} o point: 단타 가격선(cardPointLines 결과)
 */
export function hybridCardPoint({ result = null, position = null, running = false, price = 0, maDays = 0, point = null }) {
  if (!position) return trendCardPoint({ result, running, maDays });
  const i = result?.indicators || {};
  if (!i.trend) return null;
  if (result.leg === 'all') return { state: 'start', text: '추세 아래 · 모두 팔 차례예요', lines: [] };
  const head = `추세 ${i.trend === 'up' ? '위' : '아래'} · ${swingText(position)}`;
  if (!running && !position.swing) return { state: 'start', text: i.gap > 0 && price > 0 ? `${head} · 시작하면 현재가 ${fmtGapPct(-i.gap / price)}부터` : head, lines: [] };
  if (point?.state !== 'lines') return { state: 'start', text: `${head}${i.gap > 0 ? '' : ' · 1시간 봉을 기다리는 중'}`, lines: [] };
  return { ...point, head, text: `${head} · ${point.text}` };
}

/**
 * 현재가에서 이 선까지 남은 거리(+면 더 올라야, −면 더 내려야 닿음)와 도달 여부
 * 내려가서 닿는 선(매수선·나머지 매도선)과 올라가서 닿는 선(절반 매도선)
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
  const name = pt.label;
  if (pt.hit) return `${name} 도달`;
  if (pt.gap == null) return `${name} ${Math.round(pt.price).toLocaleString('ko-KR')}`;
  return `${name}까지 ${fmtGapPct(pt.gap)}`;
}

const KIND_ORDER = { buy: 0, 'sell-up': 1, 'sell-down': 2 };

/**
 * 종목 카드(v2.1)의 매수·매도 포인트 줄. 가격선은 현재가에서 가까운 순으로 최대 max개를 고른 뒤 매수→위쪽 매도→아래쪽 매도 순으로 보여 준다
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
    name: pt.label,
    price: pt.price,
    gapText: hit ? '도달' : gap == null ? '' : fmtGapPct(gap),
    hit
  }));
  return { state: 'lines', text: slotPointText({ points: list, price, waiting, hasData }), lines };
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

/** 보유 중인 종목을 시작하면 첫 판단에서 바로 팔리는지. evaluate 결과로 본다(아니면 '') */
export function startSellWarning({ position = null, result = null }) {
  if (!position || result?.action !== 'sell') return '';
  return `⚠ 시작하면 바로 시장가로 ${result.ratio < 1 ? '절반을' : '모두'} 팔아요 — ${result.reason}`;
}

/** 숫자 칸(간격 등 소수)에 쉼표가 있으면 오류 문구(천 단위 쉼표로 읽혀 값이 크게 바뀌는 것을 막는다) */
export function pctCommaError(raw) {
  return String(raw ?? '').includes(',') ? '소수점은 . 으로 입력하세요(예: 0.5)' : '';
}

/**
 * (v2.6) 매수선에 닿았는데 봇이 사지 않는 이유를 카드 배지에 쓴다. 사는 상황이면 null(그냥 "도달")
 * @param {{ running:boolean, exitOnly?:boolean, halted?:boolean }} o
 * @returns {{ text:string, title:string }|null}
 */
export function buyHitNote({ running, exitOnly = false, halted = false, buyBlock = '' }) {
  if (!running) return { text: '정지 중', title: '봇이 정지 상태라 자동으로 사지 않아요. ▶로 시작하거나 바로매수를 누르세요' };
  if (buyBlock) return { text: '매수 멈춤', title: `${buyBlock} — 새 매수를 멈췄어요` };
  if (exitOnly || halted) return { text: '한도로 중단', title: '오늘 계좌 한도에 닿아 신규 매수를 멈췄어요(KST 자정에 풀림)' };
  return null;
}
