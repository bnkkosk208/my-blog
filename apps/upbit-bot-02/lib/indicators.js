// 지표 계산 (DOM 없는 순수 모듈)
import { dayStartUtc } from './candles.js';

// v2.3: 화면에 참고용으로만 보여 주는 RSI(매매 판정에는 쓰지 않음). Wilder 14 고정
export const RSI_PERIOD = 14;

function toRsi(avgGain, avgLoss) {
  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

// Wilder RSI. 인덱스 period부터 값이 있고 그 앞은 null
export function rsiWilder(values, period) {
  const out = new Array(values.length).fill(null);
  if (!(period >= 1) || values.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = values[i] - values[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  out[period] = toRsi(avgGain, avgLoss);
  for (let i = period + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    avgGain = (avgGain * (period - 1) + Math.max(d, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-d, 0)) / period;
    out[i] = toRsi(avgGain, avgLoss);
  }
  return out;
}

/**
 * 실시간 RSI(참고용). 일봉 종가(과거→최신)로 Wilder RSI를 계산하되, 마지막 봉이 오늘(UTC 0시 = KST 9시 시작) 봉이고
 * 실시간 가격이 있으면 마지막 종가를 그 가격으로 바꿔 계산한다. 종가가 period+1개(기본 15개) 미만이면 null
 * 업비트 웹 차트의 RSI와는 받은 봉 수(초깃값) 차이로 ±1 안팎 다를 수 있다
 * @param {Array<{t:number,c:number}>|null} candles 일봉(이미 받은 캐시만 — 이 함수는 요청을 만들지 않는다)
 * @param {number} [price] 실시간 가격
 * @param {number} now
 * @returns {number|null}
 */
export function liveRsi(candles, price, now, period = RSI_PERIOD) {
  const cs = Array.isArray(candles) ? candles : [];
  if (!(period >= 1) || cs.length < period + 1) return null;
  const closes = cs.map((c) => c.c);
  if (cs[cs.length - 1].t === dayStartUtc(now) && typeof price === 'number' && price > 0) closes[closes.length - 1] = price;
  if (closes.some((x) => !Number.isFinite(x))) return null;
  const v = rsiWilder(closes, period)[closes.length - 1];
  return Number.isFinite(v) ? v : null;
}

export function round(x, digits = 2) {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}

export function last(arr, offset = 0) {
  return arr[arr.length - 1 - offset];
}
