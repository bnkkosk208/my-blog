// 업비트 공개 시세 받기. 키와 주문은 없다. 모든 요청은 대기열 하나로 간격을 지킨다.
import { DAY_MS, SLOTS, SLOT_MS, dayOf, tickOf, validBar } from './candles.js';

export const MARKETS = ['KRW-BTC', 'KRW-ETH'];
export const INTERVAL_MS = 10500; // 브라우저 요청은 10초에 한 번까지라 조금 넉넉히
export const WARMUP_DAYS = 60;
export const WINDOW = 200;
const API = 'https://api.upbit.com/v1/candles';
const WS_URL = 'wss://api.upbit.com/websocket/v1';
const TIMEOUT_MS = 15000;
const BLOCKED_MS = 300000;
const BACKOFF = [2, 4, 40 / 7]; // 10.5초 × → 21, 42, 60초

export class UpbitError extends Error {
  constructor(message, status = 0) { super(message); this.status = status; }
}

export const backoffMs = (fails, interval = INTERVAL_MS) => Math.round(interval * BACKOFF[Math.min(fails, BACKOFF.length) - 1]);

/**
 * 한 줄 대기열. 요청을 시작한 때부터 interval이 지나야 다음 것을 보낸다.
 * 429·끊김·5xx·이상한 값은 간격을 늘려 같은 요청을 다시 하고, 418은 5분 쉰다. 그 밖의 4xx는 세 번이면 던진다.
 */
export function createQueue({ now, sleep, interval = INTERVAL_MS, readNext, writeNext, onState = () => {} }) {
  let memo = 0;
  let tail = Promise.resolve();
  const next = () => Math.max(memo, readNext?.() ?? 0);
  const setNext = (at) => { memo = at; writeNext?.(at); };

  async function turn() {
    for (;;) {
      let wait = next() - now();
      if (wait <= 0) break;
      if (wait > BLOCKED_MS) { wait = BLOCKED_MS; setNext(now() + wait); } // 기기 시계가 뒤로 간 때
      await sleep(wait);
    }
    setNext(now() + interval);
  }

  async function work(task, retry) {
    let fails = 0;
    let refused = 0;
    for (;;) {
      await turn();
      try {
        const value = await task();
        if (retry) onState({ kind: 'ok' });
        return value;
      } catch (error) {
        if (!retry) throw error;
        const { status = 0 } = error;
        fails++;
        const pause = status === 418 ? BLOCKED_MS : backoffMs(fails, interval);
        setNext(now() + pause);
        if (status >= 400 && status < 500 && status !== 418 && status !== 429 && ++refused >= 3) {
          onState({ kind: 'stopped' });
          throw error;
        }
        onState({ kind: status === 418 || status === 429 ? 'limit' : 'offline', until: now() + pause });
      }
    }
  }

  return {
    run(task, { retry = true } = {}) {
      const result = tail.then(() => work(task, retry));
      tail = result.catch(() => {});
      return result;
    },
  };
}

async function getJson(fetchFn, path, params) {
  const url = `${API}/${path}?${new URLSearchParams(params)}`;
  let res;
  let body;
  try {
    res = await fetchFn(url, { signal: AbortSignal.timeout(TIMEOUT_MS), cache: 'no-store', credentials: 'omit' });
    if (res.ok) body = await res.json();
  } catch (error) {
    throw new UpbitError(String(error?.message ?? error));
  }
  if (!res.ok) throw new UpbitError(`HTTP ${res.status}`, res.status);
  if (!Array.isArray(body)) throw new UpbitError('목록이 아닌 답');
  return body.map((x) => {
    const bar = [x.opening_price, x.high_price, x.low_price, x.trade_price];
    const ms = Date.parse(`${x.candle_date_time_utc}Z`);
    if (!Number.isFinite(ms) || !validBar(bar)) throw new UpbitError('이상한 봉');
    return { ms, bar };
  }).sort((a, b) => a.ms - b.ms);
}

/** to(이 시각 앞까지). 지금보다 뒤면 빼고 최신 봉을 받는다 */
const toParam = (ms, now) => (ms > now ? {} : { to: `${new Date(ms).toISOString().slice(0, 19)}Z` });

/**
 * 시작일 앞 60일의 하루 봉. 시작일 봉까지 함께 청해서, 그 봉이 있어야 전날이 끝난 것으로 본다.
 * 시작일이 아직 안 왔으면 null
 */
export async function fetchDaily(fetchFn, k, startDay, now) {
  const rows = await getJson(fetchFn, 'days', {
    market: MARKETS[k], count: WARMUP_DAYS + 1, ...toParam((startDay + 1) * DAY_MS, now),
  });
  if (!rows.some((r) => dayOf(r.ms) >= startDay)) return null;
  const before = rows.filter((r) => dayOf(r.ms) < startDay);
  if (before.length < 50 || dayOf(before.at(-1).ms) !== startDay - 1) throw new UpbitError('하루 봉이 모자람');
  return before.slice(-WARMUP_DAYS).map((r) => r.bar);
}

/** first 칸부터의 15분봉 [[칸 번호, 봉], …]. to는 끝 칸(그 앞까지), null이면 최신까지. missed: 앞쪽을 못 받음 */
export async function fetchM15(fetchFn, k, first, to) {
  const rows = await getJson(fetchFn, 'minutes/15', {
    market: MARKETS[k], count: WINDOW, ...(to === null ? {} : toParam(to * SLOT_MS, Infinity)),
  });
  const all = rows.map((r) => [tickOf(r.ms), r.bar]);
  return {
    rows: all.filter(([slot]) => slot >= first && (to === null || slot < to)),
    missed: all.length >= WINDOW && all[0][0] > first,
    newest: all.at(-1)?.[0] ?? null,
  };
}

/**
 * 앞으로 보낼 REST 요청 목록. 맨 앞 것을 지금 보낸다.
 * meta: { startDay, daily: [받음?, 받음?], next: [칸, 칸], fresh: [최신?, 최신?] }
 */
export function planRequests({ startDay, daily = [true, true], next, fresh = [false, false] }, now) {
  const plan = [0, 1].filter((k) => !daily[k]).map((k) => ({ kind: 'daily', k, startDay }));
  const at = [...next];
  const left = [!fresh[0], !fresh[1]];
  while (left[0] || left[1]) {
    // 뒤처진 종목부터, 같으면 비트코인부터
    const k = left[0] && (!left[1] || at[0] <= at[1]) ? 0 : 1;
    const end = at[k] + WINDOW;
    const last = end * SLOT_MS > now;
    plan.push({ kind: 'm15', k, first: at[k], to: last ? null : end });
    if (last) left[k] = false;
    at[k] = end;
  }
  return plan;
}

export const estimateSeconds = (plan, interval = INTERVAL_MS) => Math.max(0, plan.length - 1) * interval / 1000;

/** 두 종목 현재가를 연결 하나로 받는다. 열리면 { close }를 돌려준다 */
export function connectTicker({ Socket, onPrice, onClose, timeout = TIMEOUT_MS, idle = 60000 }) {
  return new Promise((resolve, reject) => {
    const ws = new Socket(WS_URL);
    ws.binaryType = 'arraybuffer';
    let opened = false;
    let ended = false;
    let timer = setTimeout(() => finish(), timeout);
    function finish(quiet = false) {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* 이미 닫힘 */ }
      if (!opened) reject(new UpbitError('실시간 연결 실패'));
      else if (!quiet) onClose();
    }
    ws.onopen = () => {
      if (ended) return;
      opened = true;
      ws.send(JSON.stringify([{ ticket: `bot05-${Math.random().toString(36).slice(2)}` }, { type: 'ticker', codes: MARKETS }]));
      resolve({ close: () => finish(true) });
    };
    ws.onmessage = (event) => {
      clearTimeout(timer);
      timer = setTimeout(() => finish(), idle); // 조용히 끊긴 연결
      try {
        const m = JSON.parse(typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data));
        const k = MARKETS.indexOf(m.code);
        if (k >= 0 && m.trade_price > 0 && Number.isFinite(m.trade_timestamp)) onPrice(k, m.trade_price, m.trade_timestamp);
      } catch { /* 모르는 글은 버린다 */ }
    };
    ws.onerror = () => finish();
    ws.onclose = () => finish();
  });
}
