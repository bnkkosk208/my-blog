// 전략 캔들 캐시(v2): 키 market|unit. 엔진(오늘 봉 확인)과 백테스트가 함께 쓴다
// - 신선도: 다음 마감 + 3초까지. 업비트가 새 봉을 아직 만들지 않았으면(마감 직후 지연) 15초 뒤 다시 받는다(v1.2.2 규칙)
// - 같은 키의 요청이 진행 중이면 그 프라미스를 공유한다(요청 수를 늘리지 않음)
import { CANDLE_UNITS, nextCloseTime } from './candles.js';

/** 새 봉이 막 열린 때 받았으면 앞 봉의 종가가 아직 확정 전일 수 있다고 보는 시간 */
const CONFIRM_MARGIN_MS = 2000;
export const CANDLE_DELAY_MS = 3000;
export const STALE_RETRY_MS = 15000;
export const candleCacheKey = (market, unit) => `${market}|${unit}`;

/**
 * @param {{ fetchCandles:(unit, market, opts)=>Promise<Array>, now?:()=>number }} o
 *   fetchCandles는 정규화된 캔들(과거→최신)을 돌려준다. opts: { priority, rank }
 */
export function createCandleCache({ fetchCandles, now = () => Date.now() }) {
  const entries = new Map(); // key → { list, next }
  const inflight = new Map(); // key → Promise

  function nextRefresh(unit, list, t) {
    const last = list[list.length - 1];
    // 새 봉이 막 열린 때 받았으면 앞 봉의 종가가 아직 확정 전일 수 있어 곧 다시 받는다
    const fresh = last && t < last.t + CANDLE_UNITS[unit].ms && t >= last.t + CONFIRM_MARGIN_MS;
    return fresh ? nextCloseTime(t, unit) + CANDLE_DELAY_MS : t + STALE_RETRY_MS;
  }

  function isFresh(market, unit) {
    const e = entries.get(candleCacheKey(market, unit));
    return !!e && now() < e.next;
  }

  /**
   * 신선하면 캐시, 아니면 요청(진행 중이면 공유)
   * force: 부른 뒤에 새로 보낸 요청의 답만 준다. 진행 중인 요청은 부르기 전에 만들어진 값일 수 있어 끝나기를 기다렸다 다시 받는다
   */
  function get(unit, market, { priority = 1, rank = 0, force = false } = {}) {
    const key = candleCacheKey(market, unit);
    if (!force && isFresh(market, unit)) return Promise.resolve(entries.get(key).list);
    if (inflight.has(key)) {
      const cur = inflight.get(key);
      // 더 급한 쪽(백테스트 P2 → 실행 중 P1)이 같은 캔들을 원하면 요청 줄의 순위만 올린다(클라이언트가 같은 요청으로 합침)
      if (priority < cur.priority) {
        cur.priority = priority;
        fetchCandles(unit, market, { priority, rank }).catch(() => {});
      }
      return force ? cur.catch(() => {}).then(() => get(unit, market, { priority, rank, force })) : cur;
    }
    const p = fetchCandles(unit, market, { priority, rank })
      .then((list) => {
        const t = now();
        entries.set(key, { list, next: nextRefresh(unit, list, t) });
        return list;
      })
      .finally(() => {
        inflight.delete(key);
      });
    p.priority = priority;
    inflight.set(key, p);
    return p;
  }

  return { get };
}
