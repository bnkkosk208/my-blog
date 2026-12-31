// 업비트 흉내: 정답 자료의 봉을 가짜 시계의 지금까지만 내준다.
import { DAY_MS, SLOTS, SLOT_MS, dayOf, tickOf } from '../lib/candles.js';

export const START_DAY = 20000;

const iso = (ms) => new Date(ms).toISOString().slice(0, 19);
const candle = (market, ms, [o, h, l, c]) => ({
  market, candle_date_time_utc: iso(ms), opening_price: o, high_price: h, low_price: l, trade_price: c,
});

/** skip(k, i): 거래가 없어 빠진 봉이면 true. gate(call): 답 대신 { status } 또는 'drop'을 줄 수 있다 */
export function fakeUpbit({ daily, m15, now, skip = () => false, gate = () => null }) {
  const calls = [];
  const fetchFn = async (url) => {
    const u = new URL(url);
    const q = u.searchParams;
    const call = { kind: u.pathname.endsWith('/days') ? 'daily' : 'm15', market: q.get('market'), to: q.get('to'), at: now(), origin: u.origin };
    calls.push(call);
    const answer = gate(call, calls.length);
    if (answer === 'drop') throw new TypeError('Failed to fetch');
    if (answer) return { ok: false, status: answer.status, json: async () => ({}) };
    const k = call.market === 'KRW-BTC' ? 0 : 1;
    const end = Math.min(call.to ? Date.parse(call.to) : Infinity, now() + 1);
    let rows;
    if (call.kind === 'daily') {
      rows = daily[k].map((b, i) => [(START_DAY - daily[k].length + i) * DAY_MS, b]);
      for (let d = START_DAY; d <= dayOf(now()); d++) {
        const b = m15[k][(d - START_DAY) * SLOTS];
        if (b && !skip(k, (d - START_DAY) * SLOTS)) rows.push([d * DAY_MS, b]);
      }
    } else {
      rows = [];
      const last = Math.min(m15[k].length - 1, tickOf(end - 1) - START_DAY * SLOTS);
      for (let i = last; i >= 0 && rows.length < Number(q.get('count')); i--) {
        if (skip(k, i)) continue;
        const b = m15[k][i];
        const running = (START_DAY * SLOTS + i + 1) * SLOT_MS > now();
        rows.push([(START_DAY * SLOTS + i) * SLOT_MS, running ? [b[0], b[0], b[0], b[0]] : b]); // 진행 중인 봉은 시가만
      }
    }
    const list = rows.filter(([ms]) => ms < end).sort((a, b) => b[0] - a[0]).slice(0, Number(q.get('count')));
    return { ok: true, status: 200, json: async () => list.map(([ms, b]) => candle(call.market, ms, b)) };
  };
  return { fetchFn, calls };
}
