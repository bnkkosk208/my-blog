// 전략 캔들 캐시(v2): 키 market|unit. 엔진(판정)과 화면(매수·매도 포인트·지표)이 같은 캔들을 함께 쓴다
// - 신선도: 다음 마감 + 3초까지. 업비트가 새 봉을 아직 만들지 않았으면(마감 직후 지연) 15초 뒤 다시 받는다(v1.2.2 규칙)
// - 같은 키의 요청이 진행 중이면 그 프라미스를 공유한다(요청 수를 늘리지 않음)
import { CANDLE_UNITS, CONFIRM_MARGIN_MS, nextCloseTime, stampFetched } from './candles.js';

export const CANDLE_DELAY_MS = 3000;
export const STALE_RETRY_MS = 15000;
export const candleCacheKey = (market, unit) => `${market}|${unit}`;

/**
 * @param {{ fetchCandles:(unit, market, opts)=>Promise<Array>, now?:()=>number }} o
 *   fetchCandles는 정규화된 캔들(과거→최신)을 돌려준다. opts: { priority, rank }
 */
export function createCandleCache({ fetchCandles, now = () => Date.now() }) {
  const entries = new Map(); // key → { list, next, at }
  const inflight = new Map(); // key → Promise
  const listeners = new Set();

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

  /** 신선하면 캐시, 아니면 요청(진행 중이면 공유). force면 신선해도 다시 받는다 */
  function get(unit, market, { priority = 1, rank = 0, force = false } = {}) {
    const key = candleCacheKey(market, unit);
    if (!force && isFresh(market, unit)) return Promise.resolve(entries.get(key).list);
    if (inflight.has(key)) {
      const cur = inflight.get(key);
      // 더 급한 쪽(예: 미리보기 P2 → 슬롯 시작 P1)이 같은 캔들을 원하면 요청 줄의 순위만 올린다(클라이언트가 같은 요청으로 합침)
      if (priority < cur.priority) {
        cur.priority = priority;
        fetchCandles(unit, market, { priority, rank }).catch(() => {});
      }
      return cur;
    }
    const p = fetchCandles(unit, market, { priority, rank })
      .then((list) => {
        const t = now();
        stampFetched(list, t);
        entries.set(key, { list, at: t, next: nextRefresh(unit, list, t) });
        for (const fn of listeners) fn({ market, unit, list });
        return list;
      })
      .finally(() => {
        inflight.delete(key);
      });
    p.priority = priority;
    inflight.set(key, p);
    return p;
  }

  return {
    get,
    isFresh,
    /** 요청 없이 가지고 있는 캔들만(없으면 null) */
    peek(unit, market) {
      return entries.get(candleCacheKey(market, unit))?.list || null;
    },
    isPending(unit, market) {
      return inflight.has(candleCacheKey(market, unit));
    },
    nextAt(unit, market) {
      return entries.get(candleCacheKey(market, unit))?.next ?? 0;
    },
    /** 받은 뒤 화면 갱신용 */
    onUpdate(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    invalidate(market) {
      for (const k of [...entries.keys()]) if (!market || k.startsWith(`${market}|`)) entries.delete(k);
    }
  };
}
