// 하루 돌파 규칙: 같은 입력 → 같은 출력인 순수 함수(DOM·시계·네트워크 없음). 엔진·화면·알림·백테스트가 모두 이 파일로 판단한다
// 하루 = 오전 9시(KST) ~ 다음 날 오전 9시 = UTC 0시에 시작하는 업비트 하루 봉
import { DAY_MS, dayStartUtc, unitMs } from './candles.js';
import { FEE_RATE, MIN_ORDER_KRW } from './market-rules.js';

/** 새로 살 때 보는 평균의 날수 */
export const MA_DAYS = 20;
/** 목표가: 어제 움직인 폭(고가 − 저가)에 곱하는 배수. 설명 글자와 백테스트도 이 값을 쓴다 */
export const TARGET_RATIO = 0.6;
export const TARGET_TEXT = `오늘 시가 + 어제 움직인 폭의 ${Math.round(TARGET_RATIO * 100)}%`;
/** 손절: 산 가격(수수료를 뺀 평균 체결가)에서 내려온 비율(%) */
export const STOP_PCT = 5;
/** 하루가 시작되고 이만큼 지나면(오전 8시 30분) 그날은 사지 않는다 */
export const CUTOFF_MS = DAY_MS - 30 * 60 * 1000;
/** 봇이나 시세가 이보다 오래 끊겼다 돌아오면 오늘 봉을 다시 확인한다 */
export const GAP_MS = 90 * 1000;
/** 거래소에 닿지 않은 것이 확실한 매수는 목표가에 처음 닿은 때부터 이만큼까지만 다시 낸다 */
export const BUY_WINDOW_MS = 5 * 60 * 1000;
/** 오전 9시가 지난 뒤 첫 새 시세부터 이만큼 기다려도 지난 하루 봉을 못 받으면 판다 */
export const REVIEW_WAIT_MS = 5 * 60 * 1000;
/** 종목마다 쓸 돈의 최솟값(손절 때 업비트 최소 주문보다 작아지지 않게) */
export const MIN_BUDGET_KRW = 6000;

/** 오전 9시마다 하는 판단의 설명 */
export const REVIEW_TEXT = '오전 9시마다 봐요. 손해이거나 지난 하루 내렸으면 팔고, 이익이고 지난 하루도 올랐으면 하루 더 들고 가요';

/** 규칙 설명에 붙이는 [바로 매수] 안내 */
export const BUY_NOW_TEXT = '직접 [바로 매수]를 누르면 목표가와 관계없이 사요';

export const STRATEGY = {
  id: 'dayBreak',
  name: '하루 돌파',
  desc: `어제 종가가 ${MA_DAYS}일 평균보다 높은 날, 목표가(${TARGET_TEXT})에 닿으면 한 번에 사요. 산 가격에서 ${STOP_PCT}% 내려오면 손절해요. ${REVIEW_TEXT}. 하루에 종목당 한 번만 사고 오전 8시 30분부터 9시까지는 사지 않아요. ${BUY_NOW_TEXT}.`
};

/** 설정 창과 시작 확인 창에 보이는 규칙 [이름, 내용] */
export const RULES = [
  ['살 수 있는 날', `어제 종가가 최근 ${MA_DAYS}일 평균보다 높은 날`],
  ['사는 때', `목표가(${TARGET_TEXT})에 닿으면 한 번에 사요. 하루에 종목당 한 번이에요. ${BUY_NOW_TEXT}`],
  ['손절', `산 가격에서 ${STOP_PCT}% 내려오면 모두 팔고, 그날은 다시 사지 않아요`],
  ['파는 때', REVIEW_TEXT],
  ['안 사는 시간', '오전 8시 30분부터 9시까지'],
  ['쓰는 돈', '단타 몫(처음엔 총자산의 반)을 비트코인과 이더리움에 반씩. 매일 오전 9시에 다시 나눠요']
];

export const TREND_UNIT = 'days';
/** 백테스트에만 쓰는 15분봉 */
export const BAR_UNIT = 'minutes/15';
export const BAR_MS = unitMs(BAR_UNIT);

export const STOP_REASON = '손절';
export const DAY_REASON = '9시 매도';
export const BUY_REASON = '목표가 도달';
export const BUY_NOW_REASON = '바로 매수';
export const MANUAL_REASON = '수동 매도';
export const TREND_REASON = '추세 정리';
/** 매도 이유의 이름 */
export const sellName = (kind) => ({ stop: STOP_REASON, day: DAY_REASON, trend: TREND_REASON })[kind] || MANUAL_REASON;
/** 지난 하루 봉을 받지 못했거나 빠져 있어 판 까닭 */
export const NO_BAR_REASON = '지난 하루 값을 못 받아 팔았어요';
export const TOTAL_UNKNOWN_MSG = '총자산을 확인하지 못했어요';
export const LOSS_HALT_MSG = '전체 손실 한도에 닿았어요 · 파는 것은 계속해요';
export const DAY_LIMIT_MSG = '하루 한도에 닿았어요 · 밤 12시에 풀려요';
export const ledgerMsg = (why) => `${why} · 확인한 뒤 정지했다 다시 시작하세요`;
export const TOO_SMALL_MSG = '보유분이 5,000원보다 작아 아직 못 팔아요';

const positive = (x) => typeof x === 'number' && Number.isFinite(x) && x > 0;
const won = (n) => `${Math.round(n).toLocaleString('ko-KR')}원`;

// ---------- 하루와 살 수 있는 날 ----------
/** 그 시각이 속한 하루의 시작(오전 9시) */
export const dayOf = dayStartUtc;

/** 그날 새로 살 수 있는 시각인지: 같은 하루이고 오전 8시 30분 전 */
export const canBuyAt = (now, day) => dayOf(now) === day && now < day + CUTOFF_MS;

/** 소수 가격은 더하면서 생긴 반올림 오차로 '값 = 평균'이 살짝 위로 보일 수 있어 그만큼은 같다고 본다 */
export const aboveMa = (value, ma) => value - ma > ma * 1e-12;

/** end번째 일봉까지(포함)의 추세: 종가 > 최근 maDays개 종가 평균. 봉이 모자라거나 종가가 잘못됐으면(0 등) null */
export function dailyTrend(days, maDays = MA_DAYS, end = days.length - 1) {
  if (!(maDays >= 1) || end < maDays - 1 || end >= days.length) return null;
  let sum = 0;
  for (let i = end - maDays + 1; i <= end; i++) {
    if (!positive(days[i].c)) return null;
    sum += days[i].c;
  }
  const ma = sum / maDays;
  return { up: aboveMa(days[end].c, ma), ma, close: days[end].c };
}

/** 마지막 일봉이 어제(09:00 KST 기준) 것인지 */
export function daysFresh(days, now) {
  const last = days[days.length - 1];
  return !!last && last.t + DAY_MS === dayOf(now);
}

/**
 * day에 살 수 있는지. days: day보다 앞의 마감된 하루 봉(과거→최신)
 * @returns {null|{ok:boolean, why:''|'trend'|'flat', ma:number, close:number, range:number}} 어제까지 20일이 빠짐없이 없거나 값이 잘못됐으면 null
 *   why: trend = 어제 종가가 평균보다 높지 않음, flat = 어제 고가가 저가보다 높지 않음
 */
export function dayPlan(days, day) {
  const t = daysFresh(days, day) ? dailyTrend(days) : null;
  if (!t || days[days.length - MA_DAYS].t !== day - MA_DAYS * DAY_MS) return null;
  const { h, l } = days[days.length - 1];
  if (!positive(h) || !positive(l)) return null;
  const range = h - l;
  const why = !t.up ? 'trend' : range > 0 ? '' : 'flat';
  return { ok: !why, why, ma: t.ma, close: t.close, range };
}

/** 목표가 = 오늘 시가 + 어제 움직인 폭 × TARGET_RATIO. 반올림하지 않는다 */
export const targetPrice = (open, range) => open + range * TARGET_RATIO;
/** 목표가에 닿았는지. 같아도 닿은 것이고, 잘못된 값(0 등)은 아니다 */
export const reached = (price, target) => positive(price) && positive(target) && price >= target * (1 - 1e-12);

// ---------- 그날의 상태 ----------
/**
 * 종목마다 저장하는 그날의 상태
 * status: checking(확인 중) | ready(준비됨) | passed(지나감) | rest(쉬는 날) | done(끝남). ready일 때만 산다
 * why: passed 'over'(확인했을 때 이미 목표가 이상) · 'blocked'(닿았지만 살 수 없는 때였음), rest dayPlan의 why,
 *   done 'bought'(매수 주문을 냄) · 'late'(8시 30분) · 'refused'(거부됨) · 'failed'(5분 안에 못 삼) · 'poor'(돈 부족) · 'manual'(직접 팜) · 'stop'(손절) · 'kept'(전에 산 것을 하루 더 들고 감),
 *   checking 'short'(하루 봉이 모자람)
 * ratio: 목표가를 정할 때 쓴 배수(v0.3.0까지는 없음)
 * touchedAt: 목표가에 처음 닿은 시각
 */
export const freshDay = (day = 0) => ({ day, status: 'checking', why: '', open: 0, target: 0, ratio: 0, ma: 0, close: 0, touchedAt: 0 });

/** 시각만으로 바뀌는 것: 새 날이면 새로 시작하고, 8시 30분이 되면 끝난다. 날짜가 뒤로 가면 그대로 둔다 */
export function rollDay(prev, now) {
  const today = dayOf(now);
  const d = !prev || today > prev.day ? freshDay(today) : prev;
  const open = d.status === 'checking' || d.status === 'ready';
  return open && now >= d.day + CUTOFF_MS ? endDay(d, 'late') : d;
}

/** 준비됨이면 오늘 봉을 다시 확인하게 한다. 지나감·쉬는 날·끝남은 다음 9시까지 바뀌지 않는다 */
export const recheckDay = (d) => (d.status === 'ready' ? { ...d, status: 'checking' } : d);

/** 그날은 더 사지 않는다. 이미 산 날이면 까닭을 바꾸지 않는다 */
export const endDay = (d, why) => (d.status === 'done' && d.why === 'bought' ? d : { ...d, status: 'done', why });
/** 목표가에 닿았지만 살 수 없는 때였다(늦게 따라 사지 않는다) */
export const passDay = (d, why) => ({ ...d, status: 'passed', why });

/**
 * 새로 받은 하루 봉으로 확인 중을 끝낸다. 자료가 모자라면 확인 중 그대로
 * @param {{days:Array, today:{t,o,h}|undefined, price:number, high?:number}} o days: 어제까지의 봉, today: 방금 받은 오늘 봉, high: 확인하는 사이 본 가장 높은 시세
 */
export function checkDay(d, { days, today, price, high = 0 }) {
  if (d.status !== 'checking' || !positive(price) || today?.t !== d.day || !positive(today.o) || !positive(today.h)) return d;
  const plan = dayPlan(days, d.day);
  if (!plan) return { ...d, why: 'short' };
  // 시가와 목표가는 한 번 정하면 다음 9시까지 바꾸지 않는다. 옛 배수로 정한 목표가만 저장한 시가로 다시 정한다
  const open = d.open || today.o;
  const next = { ...d, why: '', open, ma: plan.ma, close: plan.close };
  if (!plan.ok) return { ...next, status: 'rest', why: plan.why };
  if (!d.target || d.ratio !== TARGET_RATIO) Object.assign(next, { target: targetPrice(open, plan.range), ratio: TARGET_RATIO });
  return reached(Math.max(today.h, high || 0, price), next.target) ? passDay(next, 'over') : { ...next, status: 'ready' };
}

/** 하루 봉 목록을 어제까지와 오늘로 나눈다 */
export function splitDays(list, day) {
  return { days: list.filter((x) => x.t < day), today: list.find((x) => x.t === day) };
}

// ---------- 매도 ----------
/** 손절선 = 산 가격 × 0.95 */
export const stopLine = (avgPrice) => (avgPrice * (100 - STOP_PCT)) / 100;
/** 손절선에 닿았는지. 같아도 닿은 것이고, 잘못된 값(0 등)은 아니다 */
export const stopHit = (avgPrice, price) => positive(price) && positive(avgPrice) && price <= stopLine(avgPrice) * (1 + 1e-12);

// ---------- 오전 9시 판단 ----------
/** 들고 있기로 한 마지막 하루: 산 날, 또는 하루 더 들고 가기로 정한 날(position.kept) */
const heldDay = ({ enteredAt, kept }) => Math.max(dayOf(enteredAt), Number.isFinite(kept) ? kept : 0);
/** 다음 9시 판단의 시각 */
export const nextReviewAt = (position) => heldDay(position) + DAY_MS;
/** 9시 판단을 할 때인지(아직 정하지 않은 9시가 지났는지) */
export const reviewDue = (position, now) => dayOf(now) > heldDay(position);
/** 며칠째 들고 있는지. 산 날이 1일째 */
export const heldDays = (position, now) => Math.max(0, dayOf(now) - dayOf(position.enteredAt)) / DAY_MS + 1;

/**
 * 오전 9시 판단. 정하지 않은 9시를 오래된 것부터 하나씩 본다
 * 끝난 하루의 종가에 팔았을 때 수수료를 빼고 이익이고(0원은 아님) 그 하루도 올랐으면(종가 > 시가) 하루 더, 아니면 판다
 * @param {{position:object, days:Array, now:number, feeRate?:number}} o days: 방금 받은 하루 봉.
 *   오늘 봉이 있어야 어제 봉이 끝난 값이다. 오늘 봉이 없거나, 오늘 봉에 적힌 앞날의 종가(prev)가 어제 봉의 종가와 다르면 아직 정하지 않는다
 * @returns {{action:'wait'|'keep'|'sell', why:''|'loss'|'down'|'missing', day:number}} day: 하루 더 들고 갈 날(keep). why: missing = 봉이 빠졌거나 값이 잘못됨
 */
export function reviewHold({ position, days, now, feeRate = FEE_RATE }) {
  const today = dayOf(now);
  const todayBar = days.find((d) => d.t === today);
  const last = days.find((d) => d.t === today - DAY_MS);
  if (!todayBar || (positive(todayBar.prev) && positive(last?.c) && Math.abs(todayBar.prev - last.c) > last.c * 1e-9)) return { action: 'wait', why: '', day: 0 };
  for (let t = heldDay(position); t < today; t += DAY_MS) {
    const d = days.find((x) => x.t === t);
    if (!positive(d?.o) || !positive(d?.c)) return { action: 'sell', why: 'missing', day: 0 };
    // 소수 계산 오차로 0원이 이익으로 보이지 않게 한다
    if (!(position.qty * d.c * (1 - feeRate) - position.cost > position.cost * 1e-12)) return { action: 'sell', why: 'loss', day: 0 };
    if (!(d.c > d.o)) return { action: 'sell', why: 'down', day: 0 };
  }
  return { action: 'keep', why: '', day: today };
}

/**
 * 지금 팔아야 하는 까닭
 * position.exit: 9시 판단에서 팔기로 정했거나 손절선에 닿았거나 일부만 팔려, 값이 되올라도 다 팔 때까지 파는 중
 * @returns {''|'day'|'stop'|'manual'}
 */
export function sellKind({ position, price }) {
  if (!position) return '';
  if (position.exit) return position.exit.kind;
  return stopHit(position.avgPrice, price) ? 'stop' : '';
}

/**
 * 지금 할 일 하나. 시세가 없으면 사지도 팔지도 않는다
 * @returns {{action:'hold'|'buy'|'sell', kind:string}}
 */
export function decide({ day, now, price, position = null }) {
  if (!positive(price)) return { action: 'hold', kind: '' };
  const kind = sellKind({ position, price });
  if (kind) return { action: 'sell', kind };
  if (!position && day.status === 'ready' && canBuyAt(now, day.day) && reached(price, day.target)) return { action: 'buy', kind: '' };
  return { action: 'hold', kind: '' };
}

// ---------- 돈 ----------
/** 쓸 돈(수수료 포함) → 주문 금액(업비트는 수수료를 따로 더 뺀다) */
export const orderKrwOf = (spend, feeRate = FEE_RATE) => Math.floor(spend / (1 + feeRate) + 1e-9);

/** 하루의 몫 = 총자산 ÷ 종목 수 */
export const dayShare = (total, count) => Math.max(0, Math.floor(total / count + 1e-6));

/**
 * 이번에 쓸 돈. 엔진과 화면이 같이 쓴다. 원화가 조금 모자라면 있는 만큼, 한도에 걸리면 그 금액까지만 산다
 * @param {{share:number, krw?:number, maxOrderKrw?:number, maxMarketKrw?:number, feeRate?:number}} o krw: 쓸 수 있는 원화, 한도 0 = 제한 없음
 * @returns {{ok:boolean, share:number, budget:number, order:number, capped:''|'krw'|'market'|'order'}} budget은 수수료 포함, order는 주문 금액, capped: 줄인 까닭
 */
export function buyPlan({ share, krw = Infinity, maxOrderKrw = 0, maxMarketKrw = 0, feeRate = FEE_RATE }) {
  let budget = share;
  let capped = '';
  const cap = (max, name) => {
    if (max < budget) {
      budget = Math.max(0, Math.floor(max + 1e-6));
      capped = name;
    }
  };
  cap(krw, 'krw');
  if (maxMarketKrw > 0) cap(maxMarketKrw, 'market');
  if (maxOrderKrw > 0) cap(Math.ceil(maxOrderKrw * (1 + feeRate) - 1e-6), 'order');
  const order = orderKrwOf(budget, feeRate);
  return { ok: budget >= MIN_BUDGET_KRW && order >= MIN_ORDER_KRW, share, budget, order, capped };
}

/** 돈이 모자라 사지 않는 까닭 */
export function poorMsg({ capped } = {}) {
  const min = won(MIN_BUDGET_KRW);
  if (capped === 'order') return `1회 최대 주문금액이 작아 살 수 없어요 · ${min} 이상으로 올리세요`;
  if (capped === 'market') return `서버의 종목당 한도가 작아 살 수 없어요 · ${min} 이상으로 올리세요`;
  return `돈이 모자라요 · 종목마다 ${min} 이상 있어야 해요`;
}

// ---------- 바로 매수 ----------
/** 확인 창에서 본 값과 이보다 더 달라졌으면 사지 않고 다시 묻는다 */
export const BUY_NOW_MOVE = 0.01;
export const ORDERING_MSG = '주문 결과를 확인하는 중이에요';
export const priceMoved = (seen, price) => Math.abs(price - seen) > seen * (BUY_NOW_MOVE + 1e-12);

/**
 * [바로 매수]로 살 수 없는 까닭. 살 수 있으면 ''. 화면, 엔진, 서버가 같이 쓴다. 목표가와 20일 평균, 그날의 상태는 보지 않는다
 * @param {object} o
 * @param {object} o.state 종목 상태(slots.js freshSlotState)
 * @param {boolean} o.priced 새 시세가 있고 시계도 믿을 수 있음
 * @param {boolean} o.settled 오전 9시 판단과 매도가 끝나 오늘의 몫을 정했음
 * @param {boolean} [o.ordering] 이 종목의 주문이 진행 중
 * @param {boolean} [o.lossHalted] 전체 손실 한도에 닿음
 * @param {string} [o.limit] 하루 횟수 한도에 걸린 까닭
 * @param {object|null} [o.plan] buyPlan 결과. null이면 돈을 모름, 없으면 돈은 아직 보지 않는다
 */
export function buyNowBlock({ state, now, priced, settled, ordering = false, lossHalted = false, limit = '', plan }) {
  if (state.position) return '이미 보유 중이에요';
  if (!state.running || state.sellOnly) return '먼저 [시작]을 누르세요';
  if (state.pendingOrder || ordering) return ORDERING_MSG;
  if (!priced) return '시세를 확인하는 중이에요';
  if (!settled || !canBuyAt(now, dayOf(now))) return '오전 9시 정리가 끝나면 살 수 있어요';
  if (state.buyBlock) return ledgerMsg(state.buyBlock);
  if (lossHalted) return LOSS_HALT_MSG;
  if (state.exitOnly) return DAY_LIMIT_MSG;
  if (limit) return limit;
  if (plan === null) return TOTAL_UNKNOWN_MSG;
  return plan && !plan.ok ? poorMsg(plan) : '';
}

// ---------- 화면·알림용 ----------
/** 화면과 요약이 쓰는 값. 판단과 같은 함수로 계산한다 */
export function dayView({ day, position = null, now, price = 0, feeRate = FEE_RATE }) {
  const priced = positive(price);
  const d = rollDay(day, now); // 멈춰 있는 동안 날이 바뀌었으면 지난 날의 목표가를 보이지 않는다
  const line = position ? stopLine(position.avgPrice) : null;
  return {
    day: d.day,
    status: d.status,
    why: d.why,
    open: d.open || null,
    target: d.target || null,
    targetGap: d.target && priced ? d.target / price - 1 : null,
    ma: d.ma || null,
    close: d.close || null,
    stopLine: line,
    stopGap: line && priced ? line / price - 1 : null,
    reviewAt: position ? nextReviewAt(position) : null,
    days: position ? heldDays(position, now) : 0,
    selling: sellKind({ position, price }),
    reviewing: !!position && !position.exit && reviewDue(position, now),
    pnl: position && priced ? position.qty * price * (1 - feeRate) - position.cost : null,
    pnlPct: position && priced ? (position.qty * price * (1 - feeRate)) / position.cost - 1 : null
  };
}
