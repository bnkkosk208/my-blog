import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

export const fixtures = JSON.parse(gunzipSync(readFileSync(new URL('./fixtures.json.gz', import.meta.url))));

export const inputOf = (f, withTrend = true) => ({ daily: f.daily, m15: f.m15, startKrw: f.startKrw, withTrend });
export const flat = (price, n) => Array.from({ length: n }, () => [price, price, price, price]);

/** localStorage 흉내. limit은 전체 글자 수 한도 */
export function fakeStorage(limit = Infinity) {
  const map = new Map();
  const used = () => [...map].reduce((sum, [k, v]) => sum + k.length + v.length, 0);
  return {
    map,
    limit,
    get length() { return map.size; },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => map.get(k) ?? null,
    setItem(k, v) {
      const before = map.get(k);
      map.set(k, String(v));
      if (used() > this.limit) {
        if (before === undefined) map.delete(k); else map.set(k, before);
        throw Object.assign(new Error('full'), { name: 'QuotaExceededError' });
      }
    },
    removeItem: (k) => map.delete(k),
  };
}

/** 저절로 흐르는 가짜 시계: sleep하면 그만큼 시각이 간다 */
export function fakeClock(start = 0) {
  const clock = { t: start, now: () => clock.t, sleep: async (ms) => { clock.t += ms; } };
  return clock;
}
