// 시세 장부: 종목마다 마지막 시세와 받은 시각을 두고, 시세에 담긴 업비트 시각으로 이 기기의 시계를 맞춘다(DOM 없음)
// 브라우저와 서버가 같이 쓴다. 옛 값으로 매매하지 않게 막는 곳이 여기 하나다
import { GAP_MS } from './strategies.js';

/** 이보다 오래된 시세로는 사고팔지 않는다. 종목 자료를 함께 받는 브라우저의 시세 조회 간격(20초쯤)보다 길게 둔다 */
export const FRESH_MS = 30 * 1000;
/** 기기 시계가 업비트와 이보다 더 다르면 업비트 시각으로 판단한다 */
export const CLOCK_TOLERANCE_MS = 2000;
/** 이보다 더 다르면 알리고 새로 사지 않는다(매도는 업비트 시각으로 계속) */
export const CLOCK_ALERT_MS = 5 * 60 * 1000;
// 0.5초 안에 몰려온 시세(깨어난 직후 밀린 것 등)는 시각 하나로 세고, 최근 9개의 가운데 값을 쓴다
const SAMPLE_GAP_MS = 500;
const SAMPLE_MAX = 9;
const SAMPLE_MIN = 3;

export function createPriceBook({ now: device = () => Date.now() } = {}) {
  const quotes = new Map(); // market → { price, at(받은 시각), since(끊기지 않고 이어진 시작 시각) }
  let samples = []; // { at, off } off = 업비트 시각 − 기기 시각

  function sample(sentAt, at) {
    if (!Number.isFinite(sentAt)) return;
    const off = sentAt - at;
    const last = samples[samples.length - 1];
    // 늦게 온 시세는 시각이 더 옛것으로 보일 뿐이므로 몰려온 것 중에서는 가장 새 시각을 쓴다
    if (last && Math.abs(at - last.at) < SAMPLE_GAP_MS) last.off = Math.max(last.off, off);
    else samples = [...samples, { at, off }].slice(-SAMPLE_MAX);
  }

  /** 기기 시계에 더할 값. 아직 믿을 수 없으면 null */
  function offset() {
    if (!samples.length) return null;
    const offs = samples.map((s) => s.off).sort((a, b) => a - b);
    if (offs.length < SAMPLE_MIN) return offs.every((x) => Math.abs(x) <= CLOCK_TOLERANCE_MS) ? 0 : null;
    const mid = offs[Math.floor((offs.length - 1) / 2)];
    return Math.abs(mid) <= CLOCK_TOLERANCE_MS ? 0 : mid;
  }

  const now = () => device() + (offset() || 0);
  const book = {
    now,
    offset,
    /** 지금 시각을 믿을 수 있는지(시세를 한 번이라도 받았는지) */
    get ready() { return offset() != null; },
    /** 시계 차이가 커서 새로 사지 않는 상태인지 */
    get skewed() { return Math.abs(offset() || 0) > CLOCK_ALERT_MS; },
    /**
     * 받은 시세를 적는다. t: normalizeTicker 결과(price, sentAt)
     * @returns {boolean} 매매에 쓸 수 있는 새 시세인지. 밀려 있다가 늦게 온 옛 시세나 시각이 튀는 시세는 버린다
     */
    note(t) {
      if (!(t?.price > 0) || !Number.isFinite(t.price)) return false;
      const at = device();
      sample(t.sentAt, at);
      if (!book.ready || (Number.isFinite(t.sentAt) && Math.abs(now() - t.sentAt) > FRESH_MS)) return false;
      const prev = quotes.get(t.market);
      quotes.set(t.market, { price: t.price, at, since: prev && Math.abs(at - prev.at) <= GAP_MS ? prev.since : at });
      return true;
    },
    /** 매매에 쓸 수 있는 시세 { price, since }. 없거나 오래됐으면 null */
    fresh(market) {
      const q = quotes.get(market);
      return q && book.ready && Math.abs(device() - q.at) <= FRESH_MS ? q : null;
    },
    /** 매매에 쓸 수 있는 가격. 없으면 0 */
    freshPrice: (market) => book.fresh(market)?.price || 0,
    /** 마지막으로 받은 가격(화면·평가용, 오래된 값일 수 있다). 없으면 0 */
    price: (market) => quotes.get(market)?.price || 0
  };
  return book;
}
