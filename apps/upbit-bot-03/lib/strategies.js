// 전략: 같은 입력 → 같은 출력인 순수 함수 (DOM·시간·네트워크 의존 없음)
import { DAY_MS, dayStartUtc, kstDateKey, nextCloseTime, unitMs } from './candles.js';
import { FEE_RATE, MIN_ORDER_KRW, canSell } from './market-rules.js';

export const STRATEGIES = {
  infinite: {
    id: 'infinite',
    name: '무한매수',
    defaults: { budgetKrw: 250000, splits: 40, takePct: 5, maDays: 20 },
    summary: '20일 평균 위에 있을 때 15분마다 조금씩 사고, 평균 매입가보다 5% 오르면 모두 팔아요. 평균 아래로 내려가면 알리기만 하고 팔지 않아요.',
    desc: '하루 봉이 20일 평균 위로 마감했고 막 마감된 15분봉도 평균 위면 1회분을 삽니다. 평균 매입가보다 정한 만큼 오르면 모두 팔고 다음 15분봉부터 새 사이클을 시작합니다. 하루 봉이 평균과 같거나 아래로 마감하면 이탈 신호를 알리고 새로 사는 것만 쉽니다. 이때 팔지는 사용자가 정합니다. 손실을 막는 자동 매도는 없습니다.'
  }
};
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
/** 1회분 최소 금액: 수수료를 빼고 업비트 최소 주문(5,000원)이 되는 돈 */
export const MIN_UNIT_KRW = MIN_ORDER_KRW * (1 + FEE_RATE);
export const SPLIT_CHOICES = [40, 10];
export const POOR_MSG = '돈이 모자라요 · 10회로 바꾸거나 쓸 돈을 늘리세요';

// 숫자 파라미터 범위 (UI 입력과 검증에 같이 사용)
export const PARAM_SPECS = {
  infinite: [
    { key: 'budgetKrw', label: '이 종목에 쓸 돈(원)', min: Math.ceil(MIN_UNIT_KRW * 10), max: 1000000000, int: true },
    { key: 'splits', label: '나눠 사는 횟수', min: 10, max: 40, int: true, choices: SPLIT_CHOICES },
    { key: 'takePct', label: '익절(%)', min: 1, max: 20, decimals: 2 },
    { key: 'maDays', label: '평균을 내는 날수', min: 5, max: 100, int: true }
  ]
};

const won = (n) => `${Math.round(n).toLocaleString('ko-KR')}원`;

export function validateParams(strategyId, params = {}) {
  const errors = [];
  const specs = Object.hasOwn(PARAM_SPECS, strategyId) ? PARAM_SPECS[strategyId] : null;
  if (!specs) return { ok: false, errors: ['알 수 없는 전략'] };
  for (const s of specs) {
    const v = params[s.key];
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      errors.push(`${s.label} 값을 입력하세요`);
    } else if (s.choices && !s.choices.includes(v)) {
      errors.push(`${s.label}은(는) ${s.choices.join(' 또는 ')}이어야 합니다`);
    } else if (v < s.min || v > s.max) {
      errors.push(`${s.label}은(는) ${s.min.toLocaleString('ko-KR')}~${s.max.toLocaleString('ko-KR')} 사이여야 합니다`);
    } else if (s.int && !Number.isInteger(v)) {
      errors.push(`${s.label}은(는) 정수여야 합니다`);
    } else if (s.decimals != null) {
      const f = 10 ** s.decimals;
      if (Math.abs(v * f - Math.round(v * f)) > 1e-6) errors.push(`${s.label}은(는) 소수 ${s.decimals === 2 ? '둘째' : `${s.decimals}번째`} 자리까지`);
    }
  }
  if (!errors.length && !unitOk(unitKrw(params))) {
    errors.push(`이 종목에 쓸 돈(원)은 ${won(Math.ceil(MIN_UNIT_KRW * params.splits - 1e-6))} 이상이어야 합니다(${params.splits}번이면 1회분이 수수료를 빼고 ${won(MIN_ORDER_KRW)} 이상)`);
  }
  return { ok: errors.length === 0, errors };
}

// ---------- 돈 ----------
/** 1회분 = 쓸 돈 ÷ 횟수. 매수 수수료까지 포함해 쓰는 돈이다 */
export function unitKrw({ budgetKrw, splits = 1 }) {
  return budgetKrw / splits;
}
export const unitOk = (unit) => unit >= MIN_UNIT_KRW - 1e-6;
/** 쓸 돈(수수료 포함) → 주문 금액(업비트는 수수료를 따로 더 뺀다) */
export const orderKrwOf = (spend, feeRate = FEE_RATE) => Math.floor(spend / (1 + feeRate) + 1e-9);
/** 1회분을 넘지 않는 주문 금액 */
export function unitOrderKrw(params, feeRate = FEE_RATE) {
  return orderKrwOf(unitKrw(params), feeRate);
}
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
    if (maxOrderKrw > 0) budgetKrw = Math.min(budgetKrw, Math.floor(maxOrderKrw * (1 + feeRate) * params.splits));
    budgetKrw = Math.max(base, budgetKrw);
  }
  return { ...params, budgetKrw };
}
/** 지금 설정(마켓·정한 돈)으로 쌓인 손익. 설정이 달라졌으면 0부터 다시 센다 */
export function reinvestGain(record, market, params) {
  return record && record.market === market && record.base === params?.budgetKrw && Number.isFinite(record.gain) ? record.gain : 0;
}
/** 1회분이 1회 최대 주문 금액보다 커서 시작하면 안 되는지(잘려 사지면 정한 횟수가 깨진다). 아니면 '' */
export function orderCapError(params, capKrw, capName, feeRate = FEE_RATE) {
  if (!(capKrw > 0)) return '';
  const order = unitOrderKrw(params, feeRate);
  if (order <= capKrw) return '';
  return `한 번에 살 돈 ${won(order)}이 ${capName} ${won(capKrw)}보다 큽니다. ${capName}을 ${won(order)} 이상으로 올리거나, "이 종목에 쓸 돈"을 줄이거나 나눠 사는 횟수를 늘리세요`;
}

// ---------- 사이클·회차 ----------
/** no: 사이클 번호, budget·unit·splits: 첫 매수 때 정해 끝까지 고정, lastBar: 마지막으로 쓴 15분봉의 시작 시각 */
export function freshCycle() {
  return { no: 1, budget: 0, unit: 0, splits: 0, lastBar: 0, doneNotified: false };
}
/** 지금 설정으로 새 사이클을 시작할 때의 돈 */
export const cyclePlan = (params) => ({ budget: params.budgetKrw, unit: unitKrw(params), splits: params.splits });
/**
 * 회차와 남은 돈. 보유 중이면 사이클에 고정된 값, 비어 있으면 지금 설정으로 본다
 * order: 다음에 살 주문 금액(0 = 다 삼)
 */
export function cycleProgress({ position = null, cycle = null, params, feeRate = FEE_RATE }) {
  const fixed = position && cycle?.unit > 0 ? cycle : cyclePlan(params);
  const spent = position?.cost || 0;
  const left = Math.max(0, fixed.budget - spent);
  const want = orderKrwOf(Math.min(fixed.unit, left), feeRate);
  const order = want >= MIN_ORDER_KRW ? want : 0;
  const done = !!position && !order;
  const round = !position ? 0 : done ? fixed.splits : Math.min(fixed.splits, Math.max(1, Math.round(spent / fixed.unit)));
  return { budget: fixed.budget, unit: fixed.unit, splits: fixed.splits, spent, left, round, done, order };
}
/** 익절가 = 평균 매입가(수수료를 뺀 체결가 평균) × (1 + 익절%) */
export const takeLine = (avgPrice, takePct) => (avgPrice * (100 + takePct)) / 100;
/** 원가 평단 = 매수에 쓴 돈(수수료 포함) ÷ 수량 */
export function costAvg(position) {
  return position && position.qty > 0 ? position.cost / position.qty : 0;
}

// ---------- 20일 평균과 이탈 신호 ----------
/** 소수 가격은 더하면서 생긴 반올림 오차로 '값 = 평균'이 살짝 위로 보일 수 있어 그만큼은 같다고 본다 */
export const aboveMa = (value, ma) => value - ma > ma * 1e-12;

/** end번째 일봉까지(포함)의 추세: 종가 > 최근 maDays개 종가 평균. 봉이 모자라면 null */
export function dailyTrend(days, maDays, end = days.length - 1) {
  if (!(maDays >= 1) || end < maDays - 1 || end >= days.length) return null;
  let sum = 0;
  for (let i = end - maDays + 1; i <= end; i++) sum += days[i].c;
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
 * decidedDay: '팔지 정할 때'(2일째 이상)를 마지막으로 다룬 하루 봉(엔진이 바꾼다)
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
  return { on, since, day, ma: t.ma, close: t.close, maDays, notifiedOn: !!prev?.notifiedOn, notifiedDay: prev?.notifiedDay ?? null, decidedDay: prev?.decidedDay ?? null };
}

/** 이탈 신호 일째: 신호가 시작된 마감부터 마지막으로 확인한 마감까지 센 수(새 하루 봉이 없으면 늘지 않는다). 신호가 없으면 0 */
export function signalDays(signal) {
  if (!signal?.on) return 0;
  const n = Math.round((signal.day + DAY_MS - signal.since) / DAY_MS) + 1;
  return n >= 1 ? n : 1;
}
/** 이번 신호의 '팔지 정할 때'를 이미 다뤘는지. 예전 저장 상태에는 decidedDay가 없다(아직으로 본다) */
export const signalDecided = (signal) => signal.decidedDay != null && signal.decidedDay + DAY_MS >= signal.since;
/** 신호 첫날의 안내. 다음 마감은 자정이 지나면 '오늘' 오전 9시다 */
export function firstDayText(day, now) {
  const word = kstDateKey(now) < kstDateKey(day + 2 * DAY_MS) ? '내일' : '오늘';
  return `${word} 오전 9시 마감을 보고 팔지 정하세요`;
}
/** 2일째부터의 안내 */
export const decideText = (n, maDays) => `${n === 2 ? '이틀' : `${n}일`} 연속 ${maDays}일 평균 아래로 마감했어요. 봇은 팔지 않아요`;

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
 * 신호·회차·돈·다음 매수·익절가를 한 번에 계산한다. 판단(evaluate)과 화면이 같이 쓴다
 * 판단 뒤에 체결돼도 화면이 옛 회차를 보이지 않게, 화면은 지금 보유분·사이클로 다시 부른다
 * ready: 오늘 쓸 하루 봉이 확인됐는지. wait: 사지 않는 까닭
 *   'nodata' | 'signal' | 'poor' | 'done' | 'caution' | ''(때가 되면 삼)
 */
export function cycleView({ signal = null, ready = false, price, now, position = null, cycle = null, params, feeRate = FEE_RATE }) {
  const priced = price > 0;
  const c = cycle || freshCycle();
  const p = cycleProgress({ position, cycle: c, params, feeRate });
  const below = !!signal && priced && !aboveMa(price, signal.ma);
  const poor = !position && !unitOk(p.unit);
  const wait = !ready ? 'nodata' : signal.on ? 'signal' : poor ? 'poor' : p.done ? 'done' : below ? 'caution' : '';
  const line = position ? takeLine(position.avgPrice, params.takePct) : null;
  return {
    ready,
    ma: signal?.ma ?? null,
    dayClose: signal?.close ?? null,
    maGap: signal && priced ? price / signal.ma - 1 : null,
    signal: !signal ? null : signal.on ? 'on' : below ? 'caution' : 'off',
    signalSince: signal?.since ?? null,
    signalDay: signal?.day ?? null,
    signalDays: signalDays(signal),
    signalNote: !signal?.on ? '' : signalDays(signal) >= 2 ? decideText(signalDays(signal), signal.maDays) : firstDayText(signal.day, now),
    releasing: !!signal?.on && priced && !below,
    cycleNo: c.no,
    round: p.round,
    splits: p.splits,
    done: p.done,
    spent: p.spent,
    left: p.left,
    unit: p.unit,
    budget: p.budget,
    order: p.order,
    wait,
    nextBuyAt: wait ? null : nextCloseTime(now, BAR_UNIT),
    nextBuyKrw: wait ? null : Math.min(p.unit, p.left),
    avgPrice: position?.avgPrice ?? null,
    takeLine: line,
    takeGap: line && priced ? line / price - 1 : null
  };
}

/**
 * 무한매수. 한 번에 주문 하나만 낸다. 우선순위: 익절 → 매수
 * 매도는 익절뿐이다: 이탈 신호·손실 한도는 여기서 매도를 만들지 않는다
 */
function evalInfinite({ days, bars, price, now, position, cycle, signal: prevSignal, params, feeRate }) {
  const signal = nextSignal(prevSignal, days, params.maDays);
  const ready = !!signal && signal.maDays === params.maDays && daysFresh(days, now);
  const ind = cycleView({ signal, ready, price, now, position, cycle, params, feeRate });
  const { wait, takeLine: line } = ind;
  const out = (action, reason, extra = {}) => ({ action, reason, signal, indicators: ind, ...extra });
  if (!(price > 0)) return out('hold', '현재가를 기다리는 중');
  if (position && price >= line * (1 - 1e-12)) {
    // 5,000원보다 작으면 업비트가 받지 않는다. 막혀 있지 않게 아래 매수 판단으로 넘어간다
    if (canSell(position.qty, price)) return out('sell', `평균 매입가보다 ${params.takePct}% 올라 익절`, { kind: 'take' });
  }
  if (wait === 'nodata') return out('hold', signal ? '새 하루 봉을 기다리는 중' : `하루 봉 ${params.maDays}개를 기다리는 중`);
  if (wait === 'signal') return out('hold', position ? '이탈 신호 · 새로 사지 않고 쉬는 중' : '이탈 신호 · 풀릴 때까지 기다리는 중');
  if (wait === 'poor') return out('hold', POOR_MSG);
  if (wait === 'done') return out('hold', '다 샀어요 · 익절을 기다리는 중');
  if (wait === 'caution') return out('hold', `이탈 주의 · 지금 ${params.maDays}일 평균 아래라 사지 않음`);
  const bar = freshBar(bars, now);
  if (!bar || bar.t <= (cycle?.lastBar || 0)) return out('hold', '다음 15분봉을 기다리는 중');
  if (!aboveMa(bar.c, signal.ma)) return out('hold', `15분봉이 ${params.maDays}일 평균 아래로 마감해 사지 않음`);
  return out('buy', `${Math.min(ind.round + 1, ind.splits)}/${ind.splits}회 매수`, { kind: 'round', amount: ind.order, bar: bar.t });
}

const EVAL = { infinite: evalInfinite };

/**
 * @param {'infinite'} strategyId 다른 값이면 throw
 * @param {{days, bars, price, now, position, cycle, signal, params, feeRate?}} input
 *   days·bars: 과거→최신, 마감이 확인된 봉만(형성 중인 봉은 넣지 않는다)
 * @returns {{action:'buy'|'sell'|'hold', reason:string, signal:object|null, indicators:object,
 *   kind?:'round'|'take', amount?:number, bar?:number}}
 *   amount: 매수 주문 금액(원), bar: 이 매수에 쓴 15분봉. 매도는 늘 전량이다
 */
export function evaluate(strategyId, input) {
  if (!Object.hasOwn(STRATEGIES, strategyId)) throw new Error(`알 수 없는 전략: ${strategyId}`);
  return EVAL[strategyId]({
    days: [], bars: [], position: null, cycle: null, signal: null, feeRate: FEE_RATE, ...input,
    params: { ...STRATEGIES[strategyId].defaults, ...(input.params || {}) }
  });
}
