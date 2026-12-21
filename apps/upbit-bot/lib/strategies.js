// 전략: 같은 입력 → 같은 출력인 순수 함수 (DOM·시간·네트워크 의존 없음)
import { dayStartUtc } from './candles.js';

export const STRATEGIES = {
  dip: {
    id: 'dip',
    name: '조정 매수',
    candle: 'days',
    // 확정 기본값: 하락 10% 매수 · 익절 5% · 손절 30%
    // 근거: BTC/USD 1분봉 2014~2026 백테스트에서 손절 있는 조합 중 두 기간(2014~20, 2021~26) 모두 1위(승률 약 94%, 본전 승률 86%)
    defaults: { dropPct: 10, risePct: 5, stopPct: 30 },
    minCandles: 2,
    summary: '기준가(어제 종가 또는 시작할 때 가격)보다 크게 떨어지면 사고, 오르면 익절·더 떨어지면 손절해요.',
    desc: '현재가가 전일 종가(업비트 일봉, KST 09:00 기준)보다 설정한 비율 이상 떨어지면 매수하고(기준을 “현재가”로 고르면 ▶ 시작 뒤 처음 받은 가격이 기준가로 고정되고, 정지 후 다시 시작하면 새로 잡습니다), 매수가 대비 설정한 비율 이상 오르면 익절, 설정한 비율 이상 떨어지면 손절합니다. 하루(일봉) 1회만 진입하고 보유 기간 제한은 없습니다. 기본값(익절 5%·손절 30%)은 승률이 높은 대신 한 번 손절하면 익절 약 6번분의 수익을 잃으므로 투자 비중을 함께 조절하세요. BTC 같은 대형 코인은 하루 10% 하락이 드물어 몇 주·몇 달 동안 매수가 없을 수 있습니다.'
  }
};

// v2.9: 매수 하락 기준. 'prevClose' = 어제(전일) 종가(기본, 기존 저장값), 'start' = ▶ 시작 뒤 처음 받은 현재가(시작가)
export const DROP_BASES = ['prevClose', 'start'];
export const DEFAULT_DROP_BASE = 'prevClose';
export const DROP_BASE_NAMES = { prevClose: '어제 종가', start: '시작가' };
/** 저장값 정리: 모르는 값·빈 값은 어제 종가(기존 동작) */
export function normDropBase(v) {
  return DROP_BASES.includes(v) ? v : DEFAULT_DROP_BASE;
}

// 숫자 파라미터 범위 (UI 입력과 검증에 같이 사용)
export const PARAM_SPECS = {
  dip: [
    // v2.5: 세 값 모두 최소 0.1%, 소수 둘째 자리까지(0.5% 조정 매수 등)
    { key: 'dropPct', label: '매수 하락폭(%)', min: 0.1, max: 50, step: 0.01, decimals: 2 },
    { key: 'risePct', label: '익절 상승폭(%)', min: 0.1, max: 100, step: 0.01, decimals: 2 },
    { key: 'stopPct', label: '손절 하락폭(%)', min: 0.1, max: 50, step: 0.01, decimals: 2 }
  ]
};

// v2.3: 전략은 조정 매수(dip) 하나. 일봉(마지막에 당일 형성 캔들 포함)만 쓴다
export const STRATEGY_UNIT = 'days';

export function validateParams(strategyId, params = {}) {
  const errors = [];
  const specs = PARAM_SPECS[strategyId];
  if (!specs) return { ok: false, errors: ['알 수 없는 전략'] };
  for (const s of specs) {
    const v = params[s.key];
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      errors.push(`${s.label} 값을 입력하세요`);
    } else if (v < s.min || v > s.max) {
      errors.push(`${s.label}은(는) ${s.min}~${s.max} 사이여야 합니다`);
    } else if (s.int && !Number.isInteger(v)) {
      errors.push(`${s.label}은(는) 정수여야 합니다`);
    } else if (s.decimals != null) {
      const f = 10 ** s.decimals;
      if (Math.abs(v * f - Math.round(v * f)) > 1e-6) errors.push(`${s.label}은(는) 소수 ${s.decimals === 2 ? '둘째' : `${s.decimals}번째`} 자리까지`);
    }
  }
  // v2.9: 매수 하락 기준(없으면 어제 종가로 본다 — 숫자 3개만 넘기는 기존 호출 호환)
  if (strategyId === 'dip' && params.dropBase != null && !DROP_BASES.includes(params.dropBase)) {
    errors.push('매수 하락 기준은 어제 종가 또는 현재가여야 합니다');
  }
  return { ok: errors.length === 0, errors };
}

// 조정 매수 가격선. 부동소수 오차로 정확히 −N% 경계가 어긋나지 않게 ×(100±N)/100 순서로 계산
export function dipBuyLine(prevClose, dropPct) {
  return (prevClose * (100 - dropPct)) / 100;
}
export function dipTakeProfit(entryPrice, risePct) {
  return (entryPrice * (100 + risePct)) / 100;
}
export function dipStopLine(entryPrice, stopPct) {
  return (entryPrice * (100 - stopPct)) / 100;
}

// 가격선 비교: 0.27 × 1.1 = 0.29700000000000004 같은 부동소수 오차로 정확한 경계값을 놓치지 않게 상대 오차 1e-12 허용
export function atOrAbove(price, line) {
  return price >= line - Math.abs(line) * 1e-12;
}
export function atOrBelow(price, line) {
  return price <= line + Math.abs(line) * 1e-12;
}

function hold(reason, memo, indicators = {}) {
  return { action: 'hold', reason, memo, indicators };
}

// 조정 매수(dip): 일봉(마지막에 당일 형성 캔들 포함) + 실시간 가격으로 판정
// 매수가 = position.avgPrice(체결 평균가, 수수료 미포함 — 수수료는 position.cost에 따로 반영).
// 따라서 익절·손절선은 수수료를 빼기 전 가격 기준이다.
function evalDip({ candles, price, now, position, memo, params }) {
  const m = { ...memo };
  const day = dayStartUtc(now);
  const { dropPct, risePct, stopPct } = params;
  const startBase = params.dropBase === 'start';
  const today = candles[candles.length - 1];
  const prev = candles[candles.length - 2];
  const ind = {};
  if (startBase) {
    // v2.9 현재가(시작가) 기준: 시작 뒤 처음 받은 가격을 기준가로 고정(memo.anchor). 엔진 stop()이 지운다. 보유 중에는 매수선을 안 쓰므로 잡지 않는다
    if (!m.anchor && !position && typeof price === 'number' && price > 0) m.anchor = { price, at: now };
    ind.base = 'start';
    if (m.anchor) {
      ind.basePrice = m.anchor.price;
      ind.baseAt = m.anchor.at;
      ind.buyLine = dipBuyLine(m.anchor.price, dropPct);
    }
  } else if (today && prev && today.t === day) {
    ind.base = 'prevClose';
    ind.basePrice = prev.c;
    ind.prevClose = prev.c; // 기존 호환
    ind.buyLine = dipBuyLine(prev.c, dropPct);
  }
  if (position) {
    const entry = position.avgPrice;
    ind.entry = entry;
    ind.takeProfit = dipTakeProfit(entry, risePct);
    ind.stopLine = dipStopLine(entry, stopPct);
    if (typeof price === 'number' && price > 0) {
      if (atOrAbove(price, ind.takeProfit)) return { action: 'sell', reason: `목표 수익 도달 +${risePct}%`, memo: m, indicators: ind };
      if (atOrBelow(price, ind.stopLine)) return { action: 'sell', reason: `손절 −${stopPct}%`, memo: m, indicators: ind };
    }
    return hold('보유 중 · 익절/손절 대기', m, ind);
  }
  if (ind.buyLine == null) return hold(startBase ? '기준가 대기(현재가 수신 전)' : '당일 일봉 대기', m, ind);
  if (m.enteredDay === day) return hold('오늘 이미 진입함', m, ind);
  if (typeof price === 'number' && price > 0 && atOrBelow(price, ind.buyLine)) {
    m.enteredDay = day;
    return { action: 'buy', reason: `${startBase ? '시작가' : '전일 종가'} 대비 −${dropPct}% 조정`, memo: m, indicators: ind };
  }
  return hold('매수가격선 대기', m, ind);
}

/**
 * @param {'dip'} strategyId v2.3부터 조정 매수만 있다(다른 값이면 throw)
 * @param {{candles, price, now, position, memo, params}} input
 *   candles: 과거→최신 일봉, 마지막에 당일 형성 캔들 포함
 * @returns {{action:'buy'|'sell'|'hold', reason:string, memo:object, indicators:object}}
 */
export function evaluate(strategyId, input) {
  if (strategyId !== 'dip') throw new Error(`알 수 없는 전략: ${strategyId}`);
  const base = { candles: [], memo: {}, position: null, ...input };
  base.params = { ...STRATEGIES.dip.defaults, ...(input.params || {}) };
  return evalDip(base);
}
