// 전략: 같은 입력 → 같은 출력인 순수 함수 (DOM·시간·네트워크 의존 없음)
import { DAY_MS, dayStartUtc } from './candles.js';
import { FEE_RATE, MIN_ORDER_KRW } from './market-rules.js';

const HOUR_MS = 60 * 60 * 1000;

export const STRATEGIES = {
  trend: {
    id: 'trend',
    name: '추세 따라가기',
    defaults: { maDays: 50, budgetKrw: 60000 },
    summary: '값이 오르는 추세면 한 번에 사서 들고 있고, 추세가 꺾이면 모두 팔아요. 하루에 한 번, 오전 9시에 정해요.',
    desc: '어제까지의 일봉 종가가 이동평균보다 높으면 이 종목에 쓸 돈만큼 한 번에 사고, 평균과 같거나 낮아지면 손실이어도 모두 팝니다. 추세가 다시 위로 바뀌면 다시 삽니다. 시작할 때 이미 추세가 위면 바로 삽니다. 하루 중에 가격이 평균을 오르내려도 그날 종가가 정해질 때까지는 사고팔지 않습니다.'
  },
  pullback: {
    id: 'pullback',
    name: '추세 눌림 분할',
    defaults: { maDays: 50, gapMult: 6, splits: 3, budgetKrw: 60000 },
    summary: '오르는 추세에서만, 값이 눌릴 때 나눠 사요. 튀면 절반을 팔고 나머지는 따라가며 팔아요.',
    desc: '어제까지의 일봉 종가가 이동평균보다 높을 때만 삽니다. 기다리는 동안의 최고가에서 간격만큼 내려오면 1회분을 사고, 더 내려오면 남은 횟수만큼 더 삽니다. 산 값의 평균보다 간격만큼 오르면 절반을 팔고, 나머지는 고점에서 간격의 절반만큼 내려오면 팝니다. 추세가 아래로 바뀌면 손실이어도 모두 팝니다. 모두 판 뒤에는 멈추지 않고 다시 기다립니다. 간격은 최근 24시간의 1시간 변동폭으로 매시간 다시 정합니다.'
  }
};
export const DEFAULT_STRATEGY = 'trend';

// 전략이 쓰는 캔들: 추세는 일봉, 간격은 1시간 봉
export const TREND_UNIT = 'days';
export const GAP_UNIT = 'minutes/60';
export const STRATEGY_UNITS = [TREND_UNIT, GAP_UNIT];
/** 이 전략이 판단에 쓰는 캔들 */
export function strategyUnits(strategyId) {
  return strategyId === 'trend' ? [TREND_UNIT] : STRATEGY_UNITS;
}

/** 간격 계산에 쓰는 1시간 봉 수 */
export const RANGE_BARS = 24;
/** 남은 절반의 매도선: 고점 − 간격 × 이 값, 다만 원가 평단 × TRAIL_FLOOR보다 낮아지지 않는다 */
export const TRAIL_RATIO = 0.5;
export const TRAIL_FLOOR = 1.002;
/** 1회분 최소 금액: 절반을 팔아도 업비트 최소 주문(5,000원)을 넘게 */
export const MIN_UNIT_KRW = 12000;
/** 1시간 봉이 마감된 뒤 새 봉을 받을 때까지 기다려 주는 시간. 넘으면 '오래됨' */
export const HOUR_GRACE_MS = 5 * 60 * 1000;

// 숫자 파라미터 범위 (UI 입력과 검증에 같이 사용)
export const PARAM_SPECS = {
  trend: [
    { key: 'budgetKrw', label: '이 종목에 쓸 돈(원)', min: MIN_UNIT_KRW, max: 1000000000, int: true },
    { key: 'maDays', label: '추세를 보는 날수', min: 10, max: 100, int: true }
  ],
  pullback: [
    { key: 'budgetKrw', label: '이 종목에 쓸 돈(원)', min: MIN_UNIT_KRW, max: 1000000000, int: true },
    { key: 'splits', label: '나눠 사는 횟수', min: 1, max: 10, int: true },
    { key: 'gapMult', label: '간격(변동폭의 배수)', min: 1, max: 12, decimals: 2 },
    { key: 'maDays', label: '추세를 보는 날수', min: 10, max: 100, int: true }
  ]
};

const won = (n) => `${Math.round(n).toLocaleString('ko-KR')}원`;

export function validateParams(strategyId, params = {}) {
  const errors = [];
  const specs = PARAM_SPECS[strategyId];
  if (!specs) return { ok: false, errors: ['알 수 없는 전략'] };
  for (const s of specs) {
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
  if (!errors.length && unitKrw(params) < MIN_UNIT_KRW) {
    errors.push(`이 종목에 쓸 돈(원)은 1회분이 ${won(MIN_UNIT_KRW)} 이상이어야 합니다(${params.splits}번이면 ${won(MIN_UNIT_KRW * params.splits)} 이상)`);
  }
  return { ok: errors.length === 0, errors };
}

// ---------- 규칙의 값(실시간 판단과 백테스트가 함께 쓴다) ----------
/** 1회분 = 한도 ÷ 횟수(횟수가 없는 추세 따라가기는 한도 전부). 매수 수수료까지 포함해 쓰는 돈이다 */
export function unitKrw({ budgetKrw, splits = 1 }) {
  return budgetKrw / splits;
}
/** 1회분을 넘지 않는 주문 금액(업비트는 수수료를 따로 더 뺀다) */
export function unitOrderKrw(params, feeRate = FEE_RATE) {
  return Math.floor(unitKrw(params) / (1 + feeRate) + 1e-9);
}
/** 원가 평단 = 매수에 쓴 돈(수수료 포함) ÷ 수량 */
export function costAvg(position) {
  return position && position.qty > 0 ? position.cost / position.qty : 0;
}
export const buyLine = (ref, gap) => ref - gap;
export const halfLine = (avg, gap) => avg + gap;
export const trailLine = (peak, gap, avg) => Math.max(peak - gap * TRAIL_RATIO, avg * TRAIL_FLOOR);

/**
 * 1시간 변동폭 V: end번째 봉까지(포함) 24개의 TR 단순 평균. TR = max(고가, 전 종가) − min(저가, 전 종가)
 * 봉이 모자라면 0. 맨 첫 봉은 전 종가가 없어 자기 종가를 쓴다(참조 구현과 같음)
 */
export function hourlyRange(hours, end = hours.length - 1) {
  if (end < RANGE_BARS - 1 || end >= hours.length) return 0;
  let sum = 0;
  for (let i = end - RANGE_BARS + 1; i <= end; i++) {
    const b = hours[i];
    const pc = i > 0 ? hours[i - 1].c : b.c;
    sum += Math.max(b.h, pc) - Math.min(b.l, pc);
  }
  return sum / RANGE_BARS;
}

/** end번째 일봉까지(포함)의 추세: 종가 > 최근 maDays개 종가 평균. 봉이 모자라면 null */
export function dailyTrend(days, maDays, end = days.length - 1) {
  if (!(maDays >= 1) || end < maDays - 1 || end >= days.length) return null;
  let sum = 0;
  for (let i = end - maDays + 1; i <= end; i++) sum += days[i].c;
  const ma = sum / maDays;
  // 소수 가격은 더하면서 생긴 반올림 오차로 '종가 = 평균'이 살짝 위로 보일 수 있어 그만큼은 같다고 본다
  return { up: days[end].c - ma > ma * 1e-12, ma, close: days[end].c };
}

/** 마지막 마감 일봉이 어제(09:00 KST 기준) 것인지 */
export function daysFresh(days, now) {
  const last = days[days.length - 1];
  return !!last && last.t + DAY_MS === dayStartUtc(now);
}
/** 마지막 마감 1시간 봉이 직전 봉인지(새 봉을 받는 몇 분은 그 앞 봉도 인정) */
export function hoursFresh(hours, now) {
  const last = hours[hours.length - 1];
  if (!last) return false;
  const age = now - (last.t + HOUR_MS);
  return age >= 0 && age < HOUR_MS + HOUR_GRACE_MS;
}

// ---------- 실시간 판단 ----------
/**
 * 추세 따라가기(trend). 마감된 일봉만 보고 정한다: 비어 있고 추세 위면 한도만큼 매수, 보유 중 추세 아래면 전량 매도
 * 어제 일봉이 아직 확인되지 않았으면(09:00 직후·오래된 자료) 사지도 팔지도 않는다
 */
function evalTrend({ days, price, now, position, memo, params, feeRate }) {
  const { maDays } = params;
  const trend = dailyTrend(days, maDays);
  const ready = !!trend && daysFresh(days, now);
  const ind = { trend: trend ? (trend.up ? 'up' : 'down') : null, trendFresh: ready, ma: trend?.ma ?? null, dayClose: trend?.close ?? null, ready };
  if (trend && price > 0) ind.maGap = trend.ma / price - 1;
  if (position) Object.assign(ind, { buys: position.buys || 1, avg: costAvg(position) });
  const out = (action, reason, extra = {}) => ({ action, reason, memo: { ...memo }, indicators: ind, ...extra });
  if (!ready) return out('hold', trend ? '새 일봉을 기다리는 중' : `일봉 ${maDays}개를 기다리는 중`);
  if (!(price > 0)) return out('hold', '현재가를 기다리는 중');
  if (position) {
    return trend.up ? out('hold', '추세 위라 계속 보유 중') : out('sell', `추세가 아래로 바뀜(${maDays}일 평균 아래)`, { kind: 'trend', ratio: 1 });
  }
  if (!trend.up) return out('hold', '추세 아래라 기다리는 중');
  return out('buy', `추세가 위라 매수(${maDays}일 평균 위)`, { kind: 'first', amount: unitOrderKrw(params, feeRate) });
}

/**
 * 추세 눌림 분할(pullback). 한 번에 주문 하나만 낸다
 * 우선순위: (전체 손실 한도는 매니저) → 추세 이탈 → 2단계 매도 → 추가 매수 → 절반 매도
 * - memo.ref: 비어 있는 동안의 기준 고점 R, memo.peak: 2단계의 고점 P
 * - position.stage(1|2)·buys(산 횟수)·lastBuy(마지막 매수가)는 체결이 확인된 뒤 엔진이 바꾼다
 */
function evalPullback({ days, hours, price, now, position, memo, params, feeRate }) {
  const m = { ...memo };
  const { maDays, splits, budgetKrw } = params;
  const trend = dailyTrend(days, maDays);
  const trendOk = !!trend && daysFresh(days, now);
  const v = hourlyRange(hours);
  const gap = v > 0 ? v * params.gapMult : 0;
  const gapOk = gap > 0 && hoursFresh(hours, now);
  const ready = trendOk && gapOk;
  const wait = !trend ? `일봉 ${maDays}개를 기다리는 중` : !trendOk ? '새 일봉을 기다리는 중' : !(gap > 0) ? '1시간 봉을 기다리는 중' : '1시간 봉이 오래돼 새 매수 안 함';
  const ind = { trend: trend ? (trend.up ? 'up' : 'down') : null, trendFresh: trendOk, ma: trend?.ma ?? null, dayClose: trend?.close ?? null, range: v, gap, ready, splits };
  const out = (action, reason, extra = {}) => ({ action, reason, memo: m, indicators: ind, ...extra });

  if (position) {
    const avg = costAvg(position);
    const stage = position.stage === 2 ? 2 : 1;
    const buys = position.buys || 1;
    Object.assign(ind, { stage, buys, avg });
    const priced = price > 0;
    if (stage === 2) {
      m.peak = Math.max(m.peak > 0 ? m.peak : 0, priced ? price : 0);
      ind.peak = m.peak;
      if (gap > 0 && m.peak > 0) ind.trailLine = trailLine(m.peak, gap, avg);
    } else if (gap > 0) {
      ind.halfLine = halfLine(avg, gap);
      const line = buyLine(position.lastBuy || position.avgPrice, gap);
      if (buys < splits && line > 0) ind.addLine = line;
    }
    if (!priced) return out('hold', '현재가를 기다리는 중');
    // 추세가 아래로 바뀌면 단계와 관계없이 모두 매도
    if (trendOk && !trend.up) return out('sell', `추세가 아래로 바뀜(${maDays}일 평균 아래)`, { kind: 'trend', ratio: 1 });
    if (stage === 2) {
      if (ind.trailLine > 0 && price <= ind.trailLine) return out('sell', '고점에서 내려와 나머지 매도', { kind: 'rest', ratio: 1 });
      return out('hold', gap > 0 ? '절반 팔고 나머지 따라가는 중' : wait);
    }
    if (ind.addLine > 0 && price <= ind.addLine) {
      const amount = unitOrderKrw(params, feeRate);
      const fits = position.cost + amount * (1 + feeRate) <= budgetKrw + 1e-6;
      if (ready && fits) return out('buy', `더 내려와 ${buys + 1}번째 매수(최대 ${splits}번)`, { kind: 'add', amount });
      if (!fits) return out('hold', '종목 한도까지 사서 더 사지 않음');
    }
    if (ind.halfLine > 0 && price >= ind.halfLine) {
      // 절반이나 남는 쪽이 최소 주문보다 작으면 모두 판다
      const whole = (position.qty / 2) * price < MIN_ORDER_KRW;
      return out('sell', whole ? '목표까지 올라 모두 매도(금액이 작음)' : '목표까지 올라 절반 매도', { kind: whole ? 'rest' : 'half', ratio: whole ? 1 : 0.5 });
    }
    return out('hold', buys >= splits ? '보유 중 · 오르기를 기다리는 중' : '보유 중 · 더 내리거나 오르기를 기다리는 중');
  }

  delete m.peak;
  if (!(price > 0)) {
    if (m.ref > 0) ind.ref = m.ref;
    return out('hold', '현재가를 기다리는 중');
  }
  if (trendOk && !trend.up) {
    m.ref = price;
    ind.ref = price;
    return out('hold', `추세가 아래라 사지 않음(${maDays}일 평균 아래)`);
  }
  m.ref = Math.max(m.ref > 0 ? m.ref : 0, price);
  ind.ref = m.ref;
  if (gap > 0) ind.buyLine = buyLine(m.ref, gap);
  if (!ready) return out('hold', wait);
  if (ind.buyLine > 0 && price <= ind.buyLine) {
    return out('buy', `고점에서 내려와 첫 매수(최대 ${splits}번)`, { kind: 'first', amount: unitOrderKrw(params, feeRate) });
  }
  return out('hold', '내려오기를 기다리는 중');
}

/**
 * @param {'trend'|'pullback'} strategyId 다른 값이면 throw
 * @param {{days, hours, price, now, position, memo, params, feeRate?}} input
 *   days·hours: 과거→최신, 마감이 확인된 봉만(형성 중인 봉은 넣지 않는다)
 * @returns {{action:'buy'|'sell'|'hold', reason:string, memo:object, indicators:object,
 *   kind?:'first'|'add'|'half'|'rest'|'trend', amount?:number, ratio?:number}}
 *   amount: 매수 주문 금액(원), ratio: 매도 비율(0.5 또는 1)
 */
export function evaluate(strategyId, input) {
  if (!Object.hasOwn(STRATEGIES, strategyId)) throw new Error(`알 수 없는 전략: ${strategyId}`);
  return (strategyId === 'trend' ? evalTrend : evalPullback)({
    days: [], hours: [], position: null, memo: {}, feeRate: FEE_RATE, ...input,
    params: { ...STRATEGIES[strategyId].defaults, ...(input.params || {}) }
  });
}
