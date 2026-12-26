// 전략: 같은 입력 → 같은 출력인 순수 함수 (DOM·시간·네트워크 의존 없음)
import { DAY_MS, dayStartUtc, nextCloseTime, unitMs } from './candles.js';
import { FEE_RATE, MIN_ORDER_KRW, canSell } from './market-rules.js';

export const STRATEGIES = {
  infinite: {
    id: 'infinite',
    name: '눌림목',
    // trailPct·splits·takePct·dropPct·maDays는 옛 규칙으로 산 보유분이 다 팔릴 때까지만 쓴다(화면에는 없다)
    defaults: { budgetKrw: 500000, stopPct: 5, trailPct: 5, splits: 40, takePct: 1.5, dropPct: 2, maDays: 20 },
    desc: '하루 봉이 20일 평균 위로 마감했고 막 마감된 15분봉도 20일 평균보다 높을 때, 앞 15분봉은 1일 평균(최근 24시간 종가의 평균)과 같거나 아래였다가 막 마감된 15분봉이 1일 평균을 넘으면 쓸 돈을 한 번에 모두 삽니다. 평균 매입가에서 정한 만큼 내려오면 손절하고, 하루 봉이 20일 평균과 같거나 아래로 마감하면(이탈 신호) 손익과 상관없이 모두 시장가로 팝니다.'
  }
};
/** 지금 설정값으로 쓴 한 줄 설명 */
export const strategySummary = ({ stopPct }) => `${MA_DAYS}일 평균 위에서 1일 평균까지 눌렸다가 15분봉이 다시 넘어 마감하면 쓸 돈을 한 번에 모두 사요. 산 가격에서 ${stopPct}% 내려오거나 하루 봉이 ${MA_DAYS}일 평균 아래로 마감하면 손해여도 모두 팔아요.`;
export const DEFAULT_STRATEGY = 'infinite';

// 전략이 쓰는 캔들: 이탈 신호는 하루 봉, 매수 시점은 15분봉
export const TREND_UNIT = 'days';
export const BAR_UNIT = 'minutes/15';
export const BAR_MS = unitMs(BAR_UNIT);
export const STRATEGY_UNITS = [TREND_UNIT, BAR_UNIT];
/** 이 전략이 판단에 쓰는 캔들 */
export function strategyUnits() {
  return STRATEGY_UNITS;
}

/** 마감된 지 이만큼 넘은 15분봉으로는 사지 않는다(꺼졌다 켜졌을 때 몰아 사지 않게) */
export const BAR_LATE_MS = 5 * 60 * 1000;
/** 새로 살 때 보는 평균의 날수 */
export const MA_DAYS = 20;
/** 1일 평균에 넣는 15분봉 칸 수(24시간) */
export const AVG_BARS = DAY_MS / BAR_MS;
/** 최소 금액: 수수료를 빼고 업비트 최소 주문(5,000원)이 되는 돈 */
export const MIN_UNIT_KRW = MIN_ORDER_KRW * (1 + FEE_RATE);
/** 최소 주문보다 작은 보유분의 안내. 기록은 지우지 않는다 */
export const TOO_SMALL_MSG = '보유분이 5,000원보다 작아 아직 못 팔아요';
/** 매도 이유와 직접 매수를 막는 안내 */
export const EXIT_REASON = '이탈 매도';
export const SIGNAL_BUY_MSG = '이탈 신호 중에는 사지 않아요';
export const STOP_REASON = '손절';
export const BUY_REASON = '눌림 뒤 1일 평균 회복';
/** [옛 규칙: 신고가 돌파] */
export const TRAIL_REASON = '고점 대비 매도';
/** [옛 규칙] 추가 매수 = 지금까지 산 돈의 몇 배 */
export const ADD_TIMES = 2;
/** [옛 규칙] 시간 손절: 쓸 돈을 다 쓴 시각부터 이만큼 지나도 못 팔았으면 모두 판다 */
export const CUT_MS = 60 * 60 * 1000;
export const CUT_REASON = '시간 손절';
/**
 * 사이클의 규칙 표시(cycle.rule). 보유분은 산 때의 규칙으로 끝까지 처리한다
 * pullback: 눌림목(지금 규칙), breakout: 신고가 돌파(고점 대비 매도만), double: 2배 물타기, 없음: 그보다 옛 규칙(더 사지 않고 익절·이탈 매도만)
 */
export const CYCLE_RULE = 'pullback';
export const BREAKOUT_RULE = 'breakout';
export const DOUBLE_RULE = 'double';
/** 한 번에 모두 사고 스스로 더 사지 않는 규칙인지 */
export const isOneShot = (rule) => rule === CYCLE_RULE || rule === BREAKOUT_RULE;
/** 종목마다 쓸 돈의 최솟값: 손절 때 업비트 최소 주문보다 작아지지 않게 여유를 둔다 */
export const MIN_BUDGET_KRW = 6000;
export const minBudgetKrw = ({ stopPct } = {}) => Math.max(MIN_BUDGET_KRW, Math.ceil((MIN_UNIT_KRW * 1.01) / (1 - (stopPct >= 1 && stopPct <= 20 ? stopPct : 0) / 100)));
export const budgetOk = (params) => params.budgetKrw >= minBudgetKrw(params);
/** 쓸 돈 방식: total = 사이클을 시작할 때 총자산으로, fixed = 정한 돈 + 번 돈 */
export const BUDGET_MODES = ['total', 'fixed'];
export const TOTAL_UNKNOWN_MSG = '총자산을 확인하지 못했어요';
const won = (n) => `${Math.round(n).toLocaleString('ko-KR')}원`;
/** 새 사이클을 시작할 돈이 모자란 까닭 */
export function poorMsg(params) {
  const min = won(minBudgetKrw(params));
  if (params?.budgetMode !== 'total') return `돈이 모자라요 · 쓸 돈을 늘리세요(${min} 이상)`;
  if (params.plan?.capped === 'order') return `1회 최대 주문금액이 작아 살 수 없어요 · ${min} 이상으로 올리세요`;
  if (params.plan?.capped === 'market') return `서버의 종목당 한도가 작아 살 수 없어요 · ${min} 이상으로 올리세요`;
  return `돈이 모자라요 · 업비트 원화를 늘리세요(종목마다 ${min} 이상)`;
}

/** 옛 규칙 보유분이 쓰는 값의 범위. 저장된 값이 잘못됐을 때만 기본값으로 바꾼다(slots.js) */
export const OLD_PARAM_RANGE = { trailPct: [1, 20], splits: [1, 100], takePct: [0.5, 20], dropPct: [0.5, 10], maDays: [5, 100] };

// 숫자 파라미터 범위 (UI 입력과 검증에 같이 사용)
export const PARAM_SPECS = {
  infinite: [
    { key: 'budgetKrw', label: '이 종목에 쓸 돈(원)', min: MIN_BUDGET_KRW, max: 1000000000, int: true },
    { key: 'stopPct', label: '손절(%)', min: 1, max: 20, decimals: 2 }
  ]
};

/** budgetMode가 'total'이면 정한 돈(budgetKrw)은 쓰지 않으므로 검사하지 않는다 */
export function validateParams(strategyId, params = {}, budgetMode = 'fixed') {
  const auto = budgetMode === 'total';
  const errors = [];
  const specs = Object.hasOwn(PARAM_SPECS, strategyId) ? PARAM_SPECS[strategyId] : null;
  if (!specs) return { ok: false, errors: ['알 수 없는 전략'] };
  for (const s of specs) {
    if (auto && s.key === 'budgetKrw') continue;
    const v = params[s.key];
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      errors.push(`${s.label} 값을 입력하세요`);
    } else if (v < s.min || v > s.max) {
      errors.push(`${s.label}은(는) ${s.min.toLocaleString('ko-KR')}~${s.max.toLocaleString('ko-KR')} 사이여야 합니다`);
    } else if (s.int && !Number.isInteger(v)) {
      errors.push(`${s.label}은(는) 정수여야 합니다`);
    } else if (s.decimals != null) {
      const f = 10 ** s.decimals;
      if (Math.abs(v * f - Math.round(v * f)) > 1e-6) errors.push(`${s.label}은(는) 소수 ${s.decimals === 2 ? '둘째' : `${s.decimals}번째`} 자리까지`);
    }
  }
  if (!auto && !errors.length && !budgetOk(params)) errors.push(`이 종목에 쓸 돈(원)은 ${won(minBudgetKrw(params))} 이상이어야 합니다(손절 때 업비트 최소 주문 ${won(MIN_ORDER_KRW)}보다 작아지지 않게)`);
  return { ok: errors.length === 0, errors };
}

// ---------- 돈 ----------
/** 쓸 돈(수수료 포함) → 주문 금액(업비트는 수수료를 따로 더 뺀다) */
export const orderKrwOf = (spend, feeRate = FEE_RATE) => Math.floor(spend / (1 + feeRate) + 1e-9);
const minSpend = (feeRate) => MIN_ORDER_KRW * (1 + Math.max(feeRate, FEE_RATE));
/**
 * [옛 규칙: 2배 물타기] 다음에 쓸 돈(수수료 포함). 첫 매수는 1회분, 그 뒤는 지금까지 산 돈의 2배. 남은 돈이 그보다 적거나
 * 사고 나서 남을 돈이 최소 1회분보다 적으면 남은 돈 전부. 0 = 남은 돈이 최소 주문보다 작아 다 씀
 */
export function nextSpend({ budget, unit, spent = 0, feeRate = FEE_RATE }) {
  const min = minSpend(feeRate);
  const left = budget - spent;
  if (!(left >= min - 1e-6)) return 0;
  const want = Math.max(min, spent > 0 ? spent * ADD_TIMES : unit);
  return left - want < min - 1e-6 ? left : want;
}
/**
 * [옛 규칙: 2배 물타기] 단계마다 살 주문 금액(원)
 * @param {{budgetKrw:number, splits:number}} params
 * @returns {{orders:number[], reached:number[], count:number, max:number}} reached: 그 단계까지 쓴 돈(수수료 포함), max: 가장 큰 주문
 */
export function ladder({ budgetKrw, splits }, feeRate = FEE_RATE) {
  const orders = [];
  const reached = [];
  let spent = 0;
  while (orders.length < 30) {
    const order = orderKrwOf(nextSpend({ budget: budgetKrw, unit: budgetKrw / splits, spent, feeRate }), feeRate);
    if (!(order >= MIN_ORDER_KRW)) break;
    spent += order * (1 + feeRate);
    orders.push(order);
    reached.push(spent);
  }
  return { orders, reached, count: orders.length, max: Math.max(0, ...orders) };
}
/** 주문이 1회 최대를 넘지 않는 가장 큰 쓸 돈(수수료 포함) */
const budgetForOrder = (maxOrderKrw, feeRate) => Math.ceil(maxOrderKrw * (1 + feeRate) - 1e-6);
/**
 * 번 돈 다시 투자: 쓸 돈 = 정한 돈 + gain(그 뒤 번 돈, 잃었으면 음수)
 * 늘어난 돈은 1회 최대·종목당 한도에 걸리는 금액까지만 쓴다(넘기면 주문이 거부돼 매매가 멈춘다). 정한 돈보다 줄이지는 않는다
 * @param {{maxOrderKrw?:number, maxMarketKrw?:number}} caps 0·없음 = 제한 없음
 */
export function reinvestedParams(params, gain, { maxOrderKrw = 0, maxMarketKrw = 0 } = {}, feeRate = FEE_RATE) {
  const base = Number(params?.budgetKrw);
  if (!Number.isFinite(base) || !Number.isFinite(gain) || gain === 0) return params;
  let budgetKrw = Math.max(0, Math.floor(base + gain));
  if (gain > 0) {
    if (maxMarketKrw > 0) budgetKrw = Math.min(budgetKrw, Math.floor(maxMarketKrw));
    if (maxOrderKrw > 0) budgetKrw = Math.min(budgetKrw, budgetForOrder(maxOrderKrw, feeRate));
    budgetKrw = Math.max(base, budgetKrw);
  }
  return { ...params, budgetKrw };
}
/**
 * 총자산으로 자동: 새 사이클에 쓸 돈. 엔진·화면·요약이 모두 이 함수로 계산한다
 * 종목마다 (총자산 − 직접 정한 종목들의 쓸 돈) ÷ 자동 종목 수. 종목당 한도나 1회 최대에 걸리면 그 금액까지만 쓴다
 * @param {{total:number, count?:number, fixedKrw?:number, freeKrw?:number, stopPct?:number, maxOrderKrw?:number, maxMarketKrw?:number, feeRate?:number}} o 한도 0·없음 = 제한 없음
 *   freeKrw: 다른 종목이 더 살 돈을 뺀, 이 종목이 쓸 수 있는 원화(없으면 보지 않음)
 * @returns {null|{ok:boolean, total:number, share:number, budget:number, order:number, capped:''|'market'|'order', needOrder:number}}
 *   null = 총자산을 모름, ok false = 돈이나 한도가 모자라 시작하지 않음, order = 한 번에 살 주문 금액, needOrder = 1회 최대에 걸리지 않을 때의 주문 금액
 */
export function totalPlan({ total, count = 1, fixedKrw = 0, freeKrw = Infinity, stopPct = STRATEGIES.infinite.defaults.stopPct, maxOrderKrw = 0, maxMarketKrw = 0, feeRate = FEE_RATE }) {
  if (typeof total !== 'number' || !Number.isFinite(total) || total < 0 || !(count >= 1)) return null;
  const share = Math.max(0, Math.floor(Math.min((total - fixedKrw) / count, freeKrw) + 1e-6));
  const min = minBudgetKrw({ stopPct });
  let budget = share;
  let capped = '';
  if (maxMarketKrw > 0 && budget > Math.floor(maxMarketKrw)) {
    budget = Math.floor(maxMarketKrw);
    capped = 'market';
  }
  const needOrder = orderKrwOf(budget, feeRate);
  if (maxOrderKrw > 0 && needOrder > maxOrderKrw && budget >= min) {
    budget = budgetForOrder(maxOrderKrw, feeRate);
    capped = 'order';
  }
  return { ok: budget >= min, total, share, budget, order: orderKrwOf(budget, feeRate), capped: share < min ? '' : capped, needOrder };
}
/** 총자산으로 정한 돈을 넣은 매개변수. plan이 없으면(총자산을 모름) known false */
export function totalParams(params, plan) {
  return { ...params, budgetMode: 'total', known: !!plan, plan: plan || null, budgetKrw: plan ? plan.budget : 0 };
}
/** 지금 설정(마켓·정한 돈)으로 쌓인 손익. 설정이 달라졌으면 0부터 다시 센다 */
export function reinvestGain(record, market, params) {
  return record && record.market === market && record.base === params?.budgetKrw && Number.isFinite(record.gain) ? record.gain : 0;
}
/** 살 돈이 1회 최대 주문 금액보다 커서 시작하면 안 되는지(잘라 사지 않는다). 아니면 '' */
export function orderCapError(params, capKrw, capName, feeRate = FEE_RATE) {
  if (!(capKrw > 0)) return '';
  const order = orderKrwOf(params.budgetKrw, feeRate);
  if (order <= capKrw) return '';
  return `한 번에 살 돈 ${won(order)}이 ${capName} ${won(capKrw)}보다 큽니다. ${capName}을 ${won(order)} 이상으로 올리거나 "이 종목에 쓸 돈"을 줄이세요`;
}

// ---------- 사이클 ----------
/**
 * no: 사이클 번호, budget·unit·splits·rule: 첫 매수 때 정해 끝까지 고정, lastBar: 마지막으로 쓴 15분봉의 시작 시각
 * boughtAt: 산 시각, trailAt: 손절선(신고가 돌파는 매도선)에 닿은 시각. 한 번 닿으면 값이 되올라도 다 팔 때까지 판다
 * [신고가 돌파] high: 고점(내려가지 않는다). boughtAt 뒤에 시작된 봉의 고가만 고점에 넣는다
 * [2배 물타기] fullAt: 쓸 돈을 다 쓴 시각(마지막 매수 체결)
 * cutFail·cutTold: 손절, 고점 대비 매도나 시간 손절이 실패해 다시 시도 중, 실패를 이미 알림
 * rule이 없는 보유분은 더 옛 규칙으로 산 것이라 여기에는 rule을 넣지 않는다
 */
export function freshCycle() {
  return { no: 1, budget: 0, unit: 0, splits: 0, lastBar: 0, doneNotified: false };
}
/** 지금 설정으로 새 사이클을 시작할 때의 돈. 한 번에 모두 사므로 1회분이 쓸 돈 전부다 */
export const cyclePlan = (params) => ({ budget: params.budgetKrw, unit: params.budgetKrw, splits: 1, rule: CYCLE_RULE, boughtAt: 0, high: 0, trailAt: 0 });
/** 지금 따를 규칙. 보유가 없으면 늘 새 규칙, 보유 중이면 산 때의 규칙('' = 표시 없는 옛 규칙) */
export const ruleOf = (position, cycle) => (position ? cycle?.rule || '' : CYCLE_RULE);
/** 이탈 신호에 쓰는 평균의 날수. 옛 규칙 보유분만 저장된 값을 쓴다 */
export const maDaysOf = (position, cycle, params) => (isOneShot(ruleOf(position, cycle)) ? MA_DAYS : params.maDays);
/** [2배 물타기] 시간 손절을 하는 시각. 아직 돈을 다 쓰지 않았거나 다른 규칙이면 null */
export const cutTime = (position, cycle) => (position && cycle?.rule === DOUBLE_RULE && cycle.fullAt > 0 ? cycle.fullAt + CUT_MS : null);
/**
 * 쓴 돈과 남은 돈. 보유 중이면 사이클에 고정된 값, 비어 있으면 지금 설정으로 본다
 * order: 다음에 살 주문 금액(0 = 더 사지 않음). 눌림목과 신고가 돌파는 한 번에 모두 사고 더 사지 않는다
 * round/steps·done: 2배 물타기의 단계와 쓸 돈을 다 썼는지(일부만 팔려 산 돈이 줄어도 사이클이 끝날 때까지 그대로다), legacy: 규칙 표시가 없는 옛 보유분
 */
export function cycleProgress({ position = null, cycle = null, params, feeRate = FEE_RATE }) {
  const rule = ruleOf(position, cycle);
  const spent = position?.cost || 0;
  if (isOneShot(rule)) {
    const { budget } = position && cycle?.unit > 0 ? cycle : cyclePlan(params);
    const want = position ? 0 : orderKrwOf(budget, feeRate);
    return { rule, budget, unit: budget, splits: 1, spent, left: Math.max(0, budget - spent), round: position ? 1 : 0, steps: 1, done: false, order: want >= MIN_ORDER_KRW ? want : 0, legacy: false };
  }
  const fixed = cycle?.unit > 0 ? cycle : { budget: params.budgetKrw, unit: params.budgetKrw / params.splits, splits: params.splits };
  const legacy = rule !== DOUBLE_RULE;
  const left = Math.max(0, fixed.budget - spent);
  const full = !legacy && cycle.fullAt > 0;
  const want = legacy || full ? 0 : orderKrwOf(nextSpend({ budget: fixed.budget, unit: fixed.unit, spent, feeRate }), feeRate);
  const order = want >= MIN_ORDER_KRW ? want : 0;
  const done = !legacy && !order;
  // 돈이 모자라면 단계 수만 큰 돈으로 계산한다
  const { reached, count: steps } = ladder({ budgetKrw: fixed.unit >= MIN_UNIT_KRW - 1e-6 ? fixed.budget : 1e10, splits: fixed.splits }, feeRate);
  // 조금 덜 체결됐어도 그 단계를 산 것으로 본다
  const got = reached.filter((x) => spent >= x * 0.95).length;
  const round = done ? steps : Math.max(1, Math.min(steps - 1, got));
  return { rule, budget: fixed.budget, unit: fixed.unit, splits: fixed.splits, spent, left, round, steps, done, order, legacy };
}
// ---------- 1일 평균과 손절선 ----------
const okPrice = (x) => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : 0);
/**
 * end(봉의 시작 시각)까지의 1일 평균: 그 봉을 포함한 24시간(96칸) 종가의 평균과 end 칸의 종가. 엔진·화면·알림·백테스트가 모두 이 계산을 쓴다
 * 개수가 아니라 시각으로 재고, 거래가 없어 빠진 칸은 앞 봉의 종가로 채운다. 받은 봉이 첫 칸까지 닿지 않거나 쓰는 종가가 잘못됐으면(0 등) null
 */
export function dayAverage(bars, end) {
  let i = bars.length - 1;
  while (i >= 0 && bars[i].t > end) i -= 1;
  let sum = 0;
  let close = 0;
  for (let k = 0; k < AVG_BARS; k += 1) {
    const t = end - k * BAR_MS;
    while (i >= 0 && bars[i].t > t) i -= 1;
    const c = i >= 0 ? okPrice(bars[i].c) : 0;
    if (!c) return null;
    if (!k) close = c;
    sum += c;
  }
  return { ma: sum / AVG_BARS, close };
}
/**
 * 마지막 봉의 1일 평균과 눌림 상태. 앞 봉은 앞 봉 때의 평균과 견준다. 둘 중 하나라도 낼 수 없으면 null
 * @returns {null|{ma:number, above:boolean, recovered:boolean}} above: 마지막 봉이 평균 위로 마감, recovered: 앞 봉은 평균과 같거나 아래였다가 마지막 봉이 넘음
 */
export function pullState(bars) {
  const last = bars[bars.length - 1];
  const now = last ? dayAverage(bars, last.t) : null;
  const prev = now ? dayAverage(bars, last.t - BAR_MS) : null;
  if (!prev) return null;
  const above = aboveMa(now.close, now.ma);
  return { ma: now.ma, above, recovered: above && !aboveMa(prev.close, prev.ma) };
}
/** 손절선 = 평균 매입가 × (1 − 정한 %) */
export const stopLine = (avgPrice, stopPct) => (avgPrice * (100 - stopPct)) / 100;
/** 그 가격에 모두 팔릴 때의 손익(수수료 포함) */
function pnlAt(position, line, feeRate) {
  const pnl = position.qty * line * (1 - feeRate) - position.cost;
  return { pnl, pnlPct: pnl / position.cost };
}
/** 값이 선에 닿았거나 이미 닿은 적이 있는지. 잘못된 값(0 등)은 닿은 것으로 보지 않는다 */
const touched = (cycle, price, line) => cycle.trailAt > 0 || (okPrice(price) > 0 && price <= line * (1 + 1e-12));
/**
 * 눌림목 보유분의 손절선. 엔진·화면·알림·백테스트가 모두 이 계산을 쓴다. 다른 규칙의 보유분이면 null
 * @returns {null|{line:number, due:boolean, pnlPct:number, pnl:number}} due: 지금 손절할 때인지, pnl·pnlPct: 손절선에서 팔릴 때의 손익(수수료 포함)
 */
export function stopState({ position = null, cycle = null, stopPct, price = 0, feeRate = FEE_RATE }) {
  if (!position || cycle?.rule !== CYCLE_RULE) return null;
  const line = stopLine(position.avgPrice, stopPct);
  return { line, due: touched(cycle, price, line), ...pnlAt(position, line, feeRate) };
}
// ---------- [옛 규칙: 신고가 돌파] 고점과 매도선 ----------
/** 매도선 = 고점 × (1 − 정한 %) */
export const trailLine = (high, trailPct) => (high * (100 - trailPct)) / 100;
/**
 * 신고가 돌파 보유분의 고점과 매도선. 엔진·화면·알림이 모두 이 계산을 쓴다
 * 고점 = 평균 매입가, 저장된 고점, 지금 가격, 산 뒤에 시작된 15분봉의 고가 중 가장 높은 값(잘못된 값은 뺀다)
 * @returns {null|{high:number, line:number, due:boolean, pnlPct:number, pnl:number}} due: 지금 팔 때인지, pnl·pnlPct: 매도선에서 팔릴 때의 손익(수수료 포함)
 */
export function trailState({ position = null, cycle = null, trailPct, bars = [], price = 0, feeRate = FEE_RATE }) {
  if (!position || cycle?.rule !== BREAKOUT_RULE) return null;
  const since = cycle.boughtAt > 0 ? cycle.boughtAt : position.enteredAt;
  let high = Math.max(okPrice(position.avgPrice), okPrice(cycle.high), okPrice(price));
  for (let i = bars.length - 1; i >= 0 && bars[i].t >= since; i -= 1) high = Math.max(high, okPrice(bars[i].h));
  const line = trailLine(high, trailPct);
  return { high, line, due: touched(cycle, price, line), ...pnlAt(position, line, feeRate) };
}
/** [옛 규칙] 익절가 = 평균 매입가(수수료를 뺀 체결가 평균) × (1 + 익절%) */
export const takeLine = (avgPrice, takePct) => (avgPrice * (100 + takePct)) / 100;
/** [2배 물타기] 추가 매수선 = 평균 매입가 × (1 − 간격%). 15분봉이 이보다 아래로 마감하면 더 산다 */
export const addLine = (avgPrice, dropPct) => (avgPrice * (100 - dropPct)) / 100;
/** 원가 평단 = 매수에 쓴 돈(수수료 포함) ÷ 수량 */
export function costAvg(position) {
  return position && position.qty > 0 ? position.cost / position.qty : 0;
}

// ---------- 20일 평균과 이탈 신호 ----------
/** 소수 가격은 더하면서 생긴 반올림 오차로 '값 = 평균'이 살짝 위로 보일 수 있어 그만큼은 같다고 본다 */
export const aboveMa = (value, ma) => value - ma > ma * 1e-12;

/** end번째 일봉까지(포함)의 추세: 종가 > 최근 maDays개 종가 평균. 봉이 모자라거나 종가가 잘못됐으면(0 등) null */
export function dailyTrend(days, maDays, end = days.length - 1) {
  if (!(maDays >= 1) || end < maDays - 1 || end >= days.length) return null;
  let sum = 0;
  for (let i = end - maDays + 1; i <= end; i++) {
    if (!(days[i].c > 0 && days[i].c < Infinity)) return null;
    sum += days[i].c;
  }
  const ma = sum / maDays;
  return { up: aboveMa(days[end].c, ma), ma, close: days[end].c };
}

/** 마지막 마감 일봉이 어제(09:00 KST 기준) 것인지 */
export function daysFresh(days, now) {
  const last = days[days.length - 1];
  return !!last && last.t + DAY_MS === dayStartUtc(now);
}

/**
 * 이탈 신호: 마감된 하루 봉만 본다(순수 함수). 종가가 평균과 같거나 아래면 on
 * 새 하루 봉이 없으면 앞 상태(prev)를 그대로 돌려준다(같은 객체) — 자료가 오래돼도 마지막 확정 상태가 남는다
 * since: 지금 상태가 확정된 시각(오전 9시), day: 판단에 쓴 하루 봉의 시작 시각
 * notifiedOn·notifiedDay: 마지막으로 알린 상태와 그때의 하루 봉(엔진이 바꾼다)
 * 같은 신호가 이어지는 동안 남기는 것(엔진이 바꾼다): sold(신호로 모두 팔았음), exitFail(매도가 실패해 다시 시도 중), failTold(실패를 이미 알림)
 */
export function nextSignal(prev, days, maDays) {
  const end = days.length - 1;
  const t = dailyTrend(days, maDays);
  if (!t) return prev || null;
  const day = days[end].t;
  if (prev && (day < prev.day || (day === prev.day && prev.maDays === maDays))) return prev;
  const on = !t.up;
  let i = end;
  let start = true; // 받은 봉의 맨 앞까지 같은 상태가 이어졌는지
  for (; i > 0; i--) {
    const b = dailyTrend(days, maDays, i - 1);
    if (!b) break;
    if (!b.up !== on) { start = false; break; }
  }
  let since = days[i].t + DAY_MS;
  if (start && prev && prev.on === on && prev.maDays === maDays && prev.since > 0) since = Math.min(since, prev.since);
  const same = on && !!prev?.on && since <= prev.day + DAY_MS; // 그사이 풀렸다 다시 뜬 신호가 아님
  return {
    on, since, day, ma: t.ma, close: t.close, maDays, notifiedOn: !!prev?.notifiedOn, notifiedDay: prev?.notifiedDay ?? null,
    ...(same ? { sold: !!prev.sold, exitFail: !!prev.exitFail, failTold: !!prev.failTold } : {})
  };
}

/** 지금 살 수 있는 15분봉(막 마감됐고 늦지 않은 것). 없으면 null */
export function freshBar(bars, now) {
  const last = bars[bars.length - 1];
  if (!last) return null;
  const age = now - (last.t + BAR_MS);
  return age >= 0 && age <= BAR_LATE_MS ? last : null;
}
/** 마지막 15분봉이 직전 봉인지(새 봉을 받는 몇 분은 그 앞 봉도 인정) */
export function barsFresh(bars, now) {
  const last = bars[bars.length - 1];
  const age = last ? now - (last.t + BAR_MS) : -1;
  return age >= 0 && age <= BAR_MS + BAR_LATE_MS;
}
/** 마지막으로 마감된 15분봉의 시작 시각 */
export const lastBarStart = (now) => Math.floor(now / BAR_MS) * BAR_MS - BAR_MS;

// ---------- 실시간 판단 ----------
/**
 * 신호·돈·매수 조건·손절선을 한 번에 계산한다. 판단(evaluate)과 화면이 같이 쓴다
 * 판단 뒤에 체결돼도 화면이 옛 값을 보이지 않게, 화면은 지금 보유분·사이클로 다시 부른다
 * ready: 오늘 쓸 하루 봉이 확인됐는지. wait: 사지 않는 까닭
 *   'hold'(눌림목·신고가 돌파 보유 중: 더 사지 않는다) | 'nodata' | 'signal' | 'legacy' | 'poor' | 'done' | 'cap'(1회 최대보다 큼) | 'short'(1일 평균을 낼 봉이 모자람)
 *   | 'caution'(새 매수만 막는다) | ''(조건이 맞으면 삼)
 * maxOrderKrw: 한 번에 살 수 있는 금액(0 = 제한 없음). 다음 매수가 이보다 크면 잘라 사지 않고 멈춘다
 * bars: 마감이 확인된 15분봉. noBars: 아직 하나도 받지 못함. dayMa·dayAbove: 마지막으로 마감된 봉의 1일 평균과 그 봉이 그 위인지
 */
export function cycleView({ signal = null, ready = false, price, now, bars = [], position = null, cycle = null, params, maxOrderKrw = 0, feeRate = FEE_RATE }) {
  const priced = price > 0;
  const c = cycle || freshCycle();
  const p = cycleProgress({ position, cycle: c, params, feeRate });
  const below = !!signal && priced && !aboveMa(price, signal.ma);
  const total = params.budgetMode === 'total';
  const auto = total && !position; // 아직 정해지지 않은 예상 금액
  const unknown = auto && !params.known;
  const poor = !position && !unknown && (auto ? !params.plan.ok : !budgetOk(params));
  const trail = trailState({ position, cycle: c, trailPct: params.trailPct, bars, price, feeRate });
  const stop = stopState({ position, cycle: c, stopPct: params.stopPct, price, feeRate });
  const pull = position ? null : pullState(bars);
  const wait = trail || stop ? 'hold' : !ready ? 'nodata' : signal.on ? 'signal' : p.legacy ? 'legacy' : poor ? 'poor' : p.done ? 'done'
    : (position || !total) && maxOrderKrw > 0 && p.order > maxOrderKrw ? 'cap' : position ? '' : !pull ? 'short' : below ? 'caution' : '';
  const cutAt = cutTime(position, c);
  const line = position && !trail && !stop ? takeLine(position.avgPrice, params.takePct) : null;
  return {
    ready,
    rule: p.rule,
    maDays: maDaysOf(position, c, params),
    ma: signal?.ma ?? null,
    dayClose: signal?.close ?? null,
    maGap: signal && priced ? price / signal.ma - 1 : null,
    signal: !signal ? null : signal.on ? 'on' : below ? 'caution' : 'off',
    signalSince: signal?.since ?? null,
    signalDay: signal?.day ?? null,
    sold: !!signal?.on && !!signal.sold,
    exitFail: !!signal?.on && !!signal.exitFail,
    tooSmall: !!position && priced && !canSell(position.qty, price),
    releasing: !!signal?.on && priced && !below,
    cycleNo: c.no,
    round: p.round,
    steps: p.steps,
    splits: p.splits,
    legacy: p.legacy,
    done: p.done,
    cutAt,
    cutDue: cutAt != null && now >= cutAt,
    cutFail: (cutAt != null || !!trail || !!stop) && !!c.cutFail,
    spent: p.spent,
    left: p.left,
    unit: p.unit,
    budget: p.budget,
    order: p.order,
    total,
    auto,
    unknown,
    wait,
    poorMsg: poor ? poorMsg(params) : '',
    maxOrderKrw,
    nextBuyAt: wait ? null : nextCloseTime(now, BAR_UNIT),
    noBars: !bars.length,
    dayMa: pull?.ma ?? null,
    dayAbove: !!pull?.above,
    dayMaGap: pull && priced ? pull.ma / price - 1 : null,
    recovered: !!pull?.recovered,
    stopPct: params.stopPct,
    stopLine: stop?.line ?? null,
    stopGap: stop && priced ? stop.line / price - 1 : null,
    stopDue: !!stop?.due,
    stopPnl: stop?.pnl ?? null,
    stopPnlPct: stop?.pnlPct ?? null,
    trailPct: params.trailPct,
    high: trail?.high ?? null,
    trailLine: trail?.line ?? null,
    trailGap: trail && priced ? trail.line / price - 1 : null,
    trailDue: !!trail?.due,
    trailPnl: trail?.pnl ?? null,
    trailPnlPct: trail?.pnlPct ?? null,
    addLine: position && p.order ? addLine(position.avgPrice, params.dropPct) : null,
    avgPrice: position?.avgPrice ?? null,
    takeLine: line,
    takeGap: line && priced ? line / price - 1 : null
  };
}

/** 한 번에 주문 하나만 낸다. 보유 중이면 산 때의 규칙으로, 없으면 눌림목으로 판단한다. 손실 한도는 매도를 만들지 않는다 */
function evalInfinite({ days, bars, price, now, position, cycle, signal: prevSignal, params, maxOrderKrw, feeRate }) {
  const maDays = maDaysOf(position, cycle, params);
  const signal = nextSignal(prevSignal, days, maDays);
  const ready = !!signal && signal.maDays === maDays && daysFresh(days, now) && signal.day === days[days.length - 1].t;
  const ind = cycleView({ signal, ready, price, now, bars, position, cycle, params, maxOrderKrw, feeRate });
  const out = (action, reason, extra = {}) => ({ action, reason, signal, indicators: ind, ...extra });
  if (!(price > 0)) return out('hold', '현재가를 기다리는 중');
  if (!position) return evalPullback({ bars, now, cycle, ind, signal, out });
  const sellAll = (reason, kind) => (canSell(position.qty, price) ? out('sell', reason, { kind }) : out('hold', TOO_SMALL_MSG));
  if (ind.rule === CYCLE_RULE) {
    // 손절은 하루 봉이 없거나 오래돼도 한다. 이탈 매도는 확정된 최신 하루 봉으로만 한다(ready)
    if (ind.stopDue) return sellAll(STOP_REASON, 'stop');
    if (ready && signal.on) return sellAll(EXIT_REASON, 'exit');
    return out('hold', `평균 매입가에서 ${params.stopPct}% 내려오거나 이탈 신호가 뜨면 모두 팔려고 기다리는 중`);
  }
  // 신고가 돌파 보유분은 고점 대비 매도뿐이다. 하루 봉과 이탈 신호는 보지 않는다
  if (ind.rule === BREAKOUT_RULE) return ind.trailDue ? sellAll(TRAIL_REASON, 'trail') : out('hold', `고점에서 ${params.trailPct}% 내려오면 모두 팔려고 기다리는 중`);
  return evalOld({ bars, price, now, position, cycle, params, ind, signal, out });
}

/** 눌림목의 매수: 20일 평균 위에서, 앞 15분봉은 그때의 1일 평균과 같거나 아래였고 막 마감한 15분봉이 지금의 1일 평균을 넘었을 때 */
function evalPullback({ bars, now, cycle, ind, signal, out }) {
  const { wait } = ind;
  if (wait === 'nodata') return out('hold', signal ? '새 하루 봉을 기다리는 중' : `하루 봉 ${ind.maDays}개를 기다리는 중`);
  if (wait === 'signal') return out('hold', '이탈 신호 · 풀릴 때까지 기다리는 중');
  // 총자산으로 자동: 여기 값은 예상일 뿐이라 때가 되면 새로 조회한 잔고로 다시 정한다(bot.js doBuy)
  if (wait === 'poor' && !ind.auto) return out('hold', ind.poorMsg);
  if (wait === 'cap') return out('hold', capMsg(ind));
  if (ind.signal === 'caution') return out('hold', `이탈 주의 · 지금 ${ind.maDays}일 평균 아래라 새로 사지 않음`);
  const bar = freshBar(bars, now);
  if (!bar || bar.t <= (cycle?.lastBar || 0)) return out('hold', '다음 15분봉을 기다리는 중');
  if (wait === 'short') return out('hold', '1일 평균을 낼 15분봉이 모자라 사지 않음');
  if (!aboveMa(bar.c, signal.ma)) return out('hold', `15분봉이 ${ind.maDays}일 평균 아래로 마감해 사지 않음`);
  if (!ind.recovered) return out('hold', ind.dayAbove ? '15분봉이 1일 평균까지 눌리기를 기다리는 중' : '눌리는 중 · 15분봉이 1일 평균을 넘어 마감하기를 기다리는 중');
  return out('buy', BUY_REASON, { kind: 'round', amount: ind.order, bar: bar.t });
}

/**
 * 옛 규칙으로 산 보유분(2배 물타기, 표시 없는 사이클). 우선순위: 익절 → 이탈 매도 → 시간 손절 → 추가 매수
 * 시간 손절은 하루 봉과 상관없이 한다. 이탈 매도는 확정된 최신 하루 봉으로만 한다(ready). 봉이 늦거나 잘못됐으면 기다린다
 */
function evalOld({ bars, price, now, position, cycle, params, ind, signal, out }) {
  const { wait, takeLine: line } = ind;
  if (price >= line * (1 - 1e-12)) {
    // 5,000원보다 작으면 업비트가 받지 않는다. 막혀 있지 않게 아래 매수 판단으로 넘어간다
    if (canSell(position.qty, price)) return out('sell', `평균 매입가보다 ${params.takePct}% 올라 익절`, { kind: 'take' });
  }
  if (wait === 'signal') return canSell(position.qty, price) ? out('sell', EXIT_REASON, { kind: 'exit' }) : out('hold', TOO_SMALL_MSG);
  if (ind.cutDue) return canSell(position.qty, price) ? out('sell', CUT_REASON, { kind: 'cut' }) : out('hold', TOO_SMALL_MSG);
  if (wait === 'nodata') return out('hold', signal ? '새 하루 봉을 기다리는 중' : `하루 봉 ${ind.maDays}개를 기다리는 중`);
  if (wait === 'legacy') return out('hold', '옛 규칙으로 산 보유분 · 더 사지 않고 익절을 기다리는 중');
  if (wait === 'done') return out('hold', '다 샀어요 · 익절이나 시간 손절을 기다리는 중');
  if (wait === 'cap') return out('hold', capMsg(ind));
  const bar = freshBar(bars, now);
  if (!bar || bar.t <= (cycle?.lastBar || 0)) return out('hold', '다음 15분봉을 기다리는 중');
  if (!(bar.c < ind.addLine)) return out('hold', `15분봉이 평균 매입가보다 ${params.dropPct}% 넘게 떨어지기를 기다리는 중`);
  return out('buy', `${Math.min(ind.round + 1, ind.steps)}/${ind.steps}단계 매수`, { kind: 'round', amount: ind.order, bar: bar.t });
}
/** 다음 매수가 1회 최대보다 커서 사지 않을 때 */
export const capMsg = (i) => `다음 매수 ${won(i.order)}이 1회 최대 주문금액 ${won(i.maxOrderKrw)}보다 커서 사지 않아요`;

const EVAL = { infinite: evalInfinite };

/**
 * @param {'infinite'} strategyId 다른 값이면 throw
 * @param {{days, bars, price, now, position, cycle, signal, params, maxOrderKrw?, feeRate?}} input
 *   days·bars: 과거→최신, 마감이 확인된 봉만(형성 중인 봉은 넣지 않는다)
 * @returns {{action:'buy'|'sell'|'hold', reason:string, signal:object|null, indicators:object,
 *   kind?:'round'|'stop'|'trail'|'take'|'exit'|'cut', amount?:number, bar?:number}}
 *   amount: 매수 주문 금액(원), bar: 이 매수에 쓴 15분봉. 매도는 늘 전량이다
 */
export function evaluate(strategyId, input) {
  if (!Object.hasOwn(STRATEGIES, strategyId)) throw new Error(`알 수 없는 전략: ${strategyId}`);
  return EVAL[strategyId]({
    days: [], bars: [], position: null, cycle: null, signal: null, maxOrderKrw: 0, feeRate: FEE_RATE, ...input,
    params: { ...STRATEGIES[strategyId].defaults, ...(input.params || {}) }
  });
}
