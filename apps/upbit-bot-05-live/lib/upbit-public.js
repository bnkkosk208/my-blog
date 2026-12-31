// 업비트 공개 시세 REST(요청 큐 + 토큰 버킷) + 웹소켓 래퍼
// Node에서 import해도 에러가 나지 않도록 브라우저 전역은 함수 안에서만 사용한다
import { normalizeCandles } from './candles.js';

// 공식 문서 확인 필요(spec 11장 1~3번): 주소, 요청 한도, 웹소켓 프레임 형식
export const UPBIT_REST = 'https://api.upbit.com/v1';
export const UPBIT_WS = 'wss://api.upbit.com/websocket/v1';
export const RATE_PER_SEC = 5; // 알려진 시세 한도(초당 10회)의 절반
export const WS_PING_MS = 30000;
export const POLL_MS = 2000;
export const WS_BACKOFF_MAX_MS = 30000;
// 브라우저 요청에는 Origin 헤더가 붙는데, 업비트는 Origin 있는 시세 REST·웹소켓 연결 요청을 IP당 '10초에 1회'로 제한한다
// (docs.upbit.com/kr/changelog/origin_rate_limit). 브라우저에서는 REST 요청과 웹소켓 연결을 모두 이 간격으로 줄 세운다
export const ORIGIN_INTERVAL_MS = 10500;
export const POLL_BACKOFF_MAX_MS = 30000; // 폴링이 계속 실패하면 이 간격까지 늘려 업비트 제한(429)을 더 키우지 않는다

export class UpbitError extends Error {
  constructor(message, status = 0, code = '') {
    super(message);
    this.name = 'UpbitError';
    this.status = status;
    this.code = code;
  }
}

// 'group=candles; min=599; sec=9' → { group:'candles', min:599, sec:9 }
export function parseRemainingReq(header) {
  if (!header) return null;
  const out = {};
  for (const part of String(header).split(';')) {
    const [k, v] = part.split('=').map((s) => (s || '').trim());
    if (!k) continue;
    out[k] = k === 'group' ? v : Number(v);
  }
  return out;
}

// 같은 요청 판별 키(중복 제거·대기 순번 표시)
export function requestKey(path, params = {}) {
  const qs = Object.entries(params || {}).filter(([, v]) => v != null).map(([k, v]) => `${k}=${v}`).join('&');
  return `${path}?${qs}`;
}
export const candleKey = (unit, market, count = 200) => requestKey(`/candles/${unit}`, { market, count });

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * originGuard(v2.5, 로컬 서버 엔진용): Origin 없이 부르는 Node에서 minIntervalMs=0으로 시작하되,
 * 응답의 Remaining-Req가 group=origin이면(Origin 한도가 걸린 것) 간격을 ORIGIN_INTERVAL_MS로 올린다. onOriginLimit()으로 한 번 알린다
 */
export function createPublicClient({ fetchImpl, base = UPBIT_REST, ratePerSec = RATE_PER_SEC, minIntervalMs = 0, sleep = defaultSleep, now = () => Date.now(), originGuard = false, onOriginLimit = () => {} } = {}) {
  const doFetch = fetchImpl || ((...a) => globalThis.fetch(...a));
  let tokens = ratePerSec;
  let lastRefill = now();
  let pauseUntil = 0;
  let lastSentAt = -Infinity;
  // v2: 한 줄(FIFO) 대신 우선순위 큐. 한 번에 1건만 처리하고(맨 앞 항목만 acquire()를 기다림) 간격·429 공동 대기는 그대로
  // P0 웹소켓 연결·티커 폴링 / P1 실행 중 슬롯의 전략 캔들 / P2 백테스트·정지 슬롯 미리보기·마켓 목록
  const queue = [];
  const pending = new Map(); // key → item (대기 중 또는 진행 중) — 같은 요청은 프라미스를 공유
  let current = null;
  let seq = 0;

  async function acquire() {
    for (;;) {
      const t = now();
      if (t < pauseUntil) {
        await sleep(pauseUntil - t);
        continue;
      }
      if (minIntervalMs && t < lastSentAt + minIntervalMs) {
        await sleep(lastSentAt + minIntervalMs - t);
        continue;
      }
      tokens = Math.min(ratePerSec, tokens + ((t - lastRefill) / 1000) * ratePerSec);
      lastRefill = t;
      if (tokens >= 1) {
        tokens -= 1;
        lastSentAt = t;
        return;
      }
      await sleep(Math.ceil(((1 - tokens) / ratePerSec) * 1000));
    }
  }

  async function doRequest(path, params) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) if (v != null) qs.set(k, v);
    const url = `${base}${path}${qs.toString() ? `?${qs}` : ''}`;
    for (let attempt = 0; ; attempt++) {
      await acquire();
      let res;
      try {
        res = await doFetch(url, { headers: { Accept: 'application/json' } });
      } catch (e) {
        throw new UpbitError('시세 서버에 연결할 수 없어요', 0, 'network');
      }
      const rr = parseRemainingReq(res.headers?.get?.('Remaining-Req'));
      if (rr && rr.sec <= 1) pauseUntil = Math.max(pauseUntil, now() + 1000);
      if (originGuard && rr?.group === 'origin' && minIntervalMs < ORIGIN_INTERVAL_MS) {
        minIntervalMs = ORIGIN_INTERVAL_MS;
        try { onOriginLimit(); } catch (e) { /* 무시 */ }
      }
      if (res.status === 429) {
        // 업비트 요청 제한: 이 요청만이 아니라 뒤에 줄 선 모든 요청을 함께 쉬게 한다(계속 두드리면 제한이 길어지거나 418 차단으로 바뀜)
        pauseUntil = Math.max(pauseUntil, now() + Math.max(minIntervalMs, 1000 * 2 ** Math.min(attempt + 1, 3)));
        if (attempt < 1) continue;
        throw new UpbitError('요청이 너무 많아 업비트가 잠시 제한했어요', 429, 'rate_limited');
      }
      if (res.status === 418) throw new UpbitError('업비트가 요청을 일시 차단했어요', 418, 'blocked');
      if (!res.ok) {
        let msg = `요청 실패(${res.status})`;
        try {
          const body = await res.json();
          if (body?.error?.message) msg = body.error.message;
        } catch (e) {
          // 본문 없음
        }
        throw new UpbitError(msg, res.status);
      }
      return res.json();
    }
  }

  const order = (x, y) => x.priority - y.priority || x.rank - y.rank || x.seq - y.seq;

  // 다음 항목 고르기: 우선순위 → 순위(rank) → 들어온 순서
  // 공정성: 먼저 와서 기다리던 P1/P2를 나중에 온 P0가 앞질러 나갔다면, 다음 칸은 그 P1/P2에 준다
  // (P0와 P1/P2가 번갈아 나가 폴링이 칸을 독점하지 않음. 먼저 들어온 P0는 그대로 먼저 나간다)
  let lastOvertook = false;
  function pickNext() {
    queue.sort(order);
    let i = 0;
    const best = queue[0];
    const olderLow = best.priority === 0 ? queue.findIndex((x) => x.priority > 0 && x.seq < best.seq) : -1;
    if (olderLow >= 0 && lastOvertook) i = olderLow;
    const item = queue.splice(i, 1)[0];
    lastOvertook = item.priority === 0 && olderLow >= 0 && i === 0;
    return item;
  }

  function pump() {
    if (current || !queue.length) return;
    const item = pickNext();
    current = item;
    Promise.resolve()
      .then(item.run)
      .then(item.resolve, item.reject)
      .finally(() => {
        current = null;
        if (item.key && pending.get(item.key) === item) pending.delete(item.key);
        pump();
      });
  }

  function enqueue(run, { key = null, priority = 1, rank = 0 } = {}) {
    const pr = Number.isFinite(priority) ? priority : 1;
    const rk = Number.isFinite(rank) ? rank : 0;
    if (key && pending.has(key)) {
      const item = pending.get(key);
      // 더 급한 요청이 같은 데이터를 원하면 순위를 올린다
      if (item !== current) {
        if (pr < item.priority || (pr === item.priority && rk < item.rank)) {
          item.priority = pr;
          item.rank = rk;
        }
      }
      return item.promise;
    }
    const item = { key, priority: pr, rank: rk, seq: seq++, run };
    item.promise = new Promise((resolve, reject) => { item.resolve = resolve; item.reject = reject; });
    if (key) pending.set(key, item);
    queue.push(item);
    pump();
    return item.promise;
  }

  function request(path, params, opts = {}) {
    return enqueue(() => doRequest(path, params), { ...opts, key: requestKey(path, params) });
  }

  // 웹소켓 연결처럼 REST가 아닌 요청도 같은 줄에 세워 한도를 함께 지킨다(P0)
  function reserve(opts = {}) {
    return enqueue(() => acquire(), { priority: 0, ...opts, key: null });
  }

  // 화면 표시용: 대기 건수, 특정 요청의 순번(0=다음, 진행 중이면 0)과 예상 대기
  function queueInfo(key) {
    const sorted = [...queue].sort(order);
    const gap = Math.max(0, minIntervalMs ? lastSentAt + minIntervalMs - now() : 0);
    const step = minIntervalMs || Math.ceil(1000 / ratePerSec);
    let position = -1;
    let etaMs = gap + sorted.length * step; // 지금 새로 넣으면
    if (key) {
      if (current && current.key === key) {
        position = 0;
        etaMs = 0;
      } else {
        const i = sorted.findIndex((x) => x.key === key);
        if (i >= 0) {
          position = i + (current ? 1 : 0);
          etaMs = gap + i * step;
        }
      }
    }
    return { waiting: sorted.length + (current ? 1 : 0), position, etaMs };
  }

  return {
    request,
    reserve,
    queueInfo,
    get minIntervalMs() { return minIntervalMs; },
    getMarkets: (opts = {}) => request('/market/all', { isDetails: 'true' }, { priority: 2, ...opts }),
    getTickers: (markets, opts = {}) => request('/ticker', { markets: markets.join(',') }, { priority: 0, ...opts }),
    async getCandles(unit, market, count = 200, to, opts = {}) {
      const raw = await request(`/candles/${unit}`, { market, count, to }, opts);
      return normalizeCandles(raw);
    }
  };
}

export function normalizeTicker(x) {
  return {
    market: x.code || x.market,
    price: Number(x.trade_price),
    changeRate: Number(x.signed_change_rate),
    changePrice: Number(x.signed_change_price),
    prevClose: Number(x.prev_closing_price),
    change: x.change,
    accTradePrice24h: Number(x.acc_trade_price_24h),
    ts: x.trade_timestamp || x.timestamp || Date.now(),
    sentAt: Number(x.timestamp || x.trade_timestamp) || NaN // 업비트가 이 시세를 만든 시각(시계 맞추기용)
  };
}

// 업비트 market/all 응답 → KRW 마켓 목록
export function normalizeMarkets(list) {
  return (list || [])
    .filter((m) => typeof m.market === 'string' && m.market.startsWith('KRW-'))
    .map((m) => ({
      market: m.market,
      korean: m.korean_name || '',
      english: m.english_name || '',
      warning: m.market_warning === 'CAUTION' || m.market_event?.warning === true
    }));
}

/**
 * 실시간 가격: 웹소켓 1개. 끊기면 지수 백오프로 재연결하고 그동안 REST 폴링으로 대체
 * status: 'connecting' | 'live' | 'polling' | 'offline'
 * onStatus(status, info) — info.reason: 마지막 실패 이유(사람이 읽는 문장)
 */
export const WS_WATCHDOG_MS = 75000; // 이 시간 동안 아무 메시지(PING 응답 포함)도 없으면 끊긴 것으로 본다
/** 연결은 살아 있는데(PING에는 답함) 이만큼 시세가 없는 종목이 있으면 REST로 받아 온다. 30초가 넘으면 팔 수 없다(price-book.js FRESH_MS) */
export const WS_QUIET_MS = 12000;
export const OFFLINE_AFTER_FAILS = 3; // 폴링이 연속 이만큼 실패해야 '연결 실패'로 표시
export const RESUBSCRIBE_DEBOUNCE_MS = 1000;
export function createPriceFeed({ client, onTicker, onStatus = () => {}, WebSocketImpl: WS = globalThis.WebSocket, url = UPBIT_WS, pingMs = WS_PING_MS, pollMs = POLL_MS, watchdogMs = WS_WATCHDOG_MS, resubscribeMs = RESUBSCRIBE_DEBOUNCE_MS, quietMs = WS_QUIET_MS, now = () => Date.now() }) {
  // v2: 코드 여러 개를 연결 1개로 구독한다
  let markets = [];
  let marketSet = new Set();
  let subscribedKey = '';
  let resubTimer = null;
  let ws = null;
  let backoff = 1000;
  let reconnectTimer = null;
  let pollTimer = null;
  let pingTimer = null;
  let closed = false;
  let status = '';
  let pollFails = 0;
  let lastMsgAt = 0;
  let quietTimer = null;
  let quietBusy = false;
  let openedAt = 0;
  const tickAt = new Map(); // 종목 → 웹소켓으로 마지막 시세를 받은 시각
  let reason = '';

  const setStatus = (s) => {
    if (s !== status) {
      status = s;
      onStatus(s, { reason });
    }
  };
  const wsOpen = () => ws && ws.readyState === 1;

  function subscribe() {
    if (!wsOpen() || !markets.length) return;
    const ticket = `upbit-bot-05-live-${Math.random().toString(36).slice(2)}`;
    ws.send(JSON.stringify([{ ticket }, { type: 'ticker', codes: [...markets] }, { format: 'DEFAULT' }]));
    subscribedKey = markets.join(',');
  }

  // 같은 연결에 구독 메시지만 다시 보낸다(연결 요청이 아니므로 요청 줄 밖). 1초 디바운스, 집합이 같으면 보내지 않음
  function scheduleResubscribe() {
    clearTimeout(resubTimer);
    resubTimer = setTimeout(() => {
      resubTimer = null;
      if (wsOpen() && markets.join(',') !== subscribedKey) subscribe();
    }, resubscribeMs);
  }

  function describe(e) {
    if (!e) return '알 수 없는 오류';
    if (e.status === 429) return '요청이 너무 많아 업비트가 잠시 제한함(429) · 같은 PC·인터넷에서 이 앱을 연 탭이나 다른 시세 프로그램이 여럿이면 줄여 주세요';
    if (e.status === 418) return '업비트가 요청을 일시 차단함(418)';
    if (e.code === 'network') return '네트워크 오류 또는 브라우저 차단(인터넷 연결·광고 차단 확장 확인)';
    return e.message || String(e);
  }

  async function pollOnce() {
    if (!markets.length) return;
    try {
      // 종목이 여러 개여도 요청 1건으로 전부 받는다
      const list = await client.getTickers([...markets]);
      pollFails = 0;
      for (const row of list || []) {
        const t = normalizeTicker(row);
        if (marketSet.has(t.market)) onTicker(t);
      }
      if (!wsOpen()) setStatus('polling');
    } catch (e) {
      pollFails += 1;
      reason = describe(e);
      // 한두 번 실패는 흔하므로 연속으로 실패할 때만 '연결 실패'로 보여 준다
      if (!wsOpen() && pollFails >= OFFLINE_AFTER_FAILS) setStatus('offline');
    }
  }

  // 실패가 이어지면 간격을 2배씩 늘린다(최대 POLL_BACKOFF_MAX_MS), 성공하면 원래 간격으로
  function pollDelay() {
    return Math.min(pollMs * 2 ** Math.min(pollFails, 5), Math.max(pollMs, POLL_BACKOFF_MAX_MS));
  }

  function pollLoop() {
    pollTimer = setTimeout(async () => {
      await pollOnce();
      if (pollTimer) pollLoop();
    }, pollDelay());
  }

  function startPolling() {
    if (pollTimer || closed) return;
    pollOnce();
    pollLoop();
  }

  function stopPolling() {
    clearTimeout(pollTimer);
    pollTimer = null;
  }

  function decode(data) {
    if (typeof data === 'string') return data;
    try {
      return new TextDecoder().decode(data);
    } catch (e) {
      return '';
    }
  }

  function scheduleReconnect() {
    if (closed || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, backoff);
    backoff = Math.min(backoff * 2, WS_BACKOFF_MAX_MS);
  }

  function cleanupSocket() {
    clearInterval(pingTimer);
    pingTimer = null;
    clearInterval(quietTimer);
    quietTimer = null;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try { ws.close(); } catch (e) { /* 무시 */ }
    }
    ws = null;
    subscribedKey = '';
  }

  /** 연결은 됐는데 시세가 오지 않는 종목이 있는지 본다. 잠깐이면 REST로 메우고, 오래면 다시 연결한다 */
  async function checkQuiet() {
    const silent = Math.max(0, ...markets.map((m) => now() - Math.max(openedAt, tickAt.get(m) || 0)));
    if (silent > watchdogMs) {
      onDrop('시세가 오지 않음(자동 재연결)', { immediate: true });
      return;
    }
    if (silent <= quietMs || quietBusy) return;
    quietBusy = true;
    await pollOnce();
    quietBusy = false;
  }

  function onDrop(why, { immediate = false } = {}) {
    if (why) reason = why;
    cleanupSocket();
    startPolling();
    if (immediate) connect();
    else scheduleReconnect();
  }

  let waitingSlot = false;
  function connect() {
    if (closed || waitingSlot) return;
    if (!WS) {
      startPolling();
      return;
    }
    if (status !== 'polling' && status !== 'offline') setStatus('connecting');
    if (typeof client.reserve === 'function') {
      // 연결 요청도 업비트 요청 한도에 포함되므로 REST 요청과 같은 줄에서 차례를 기다린다
      waitingSlot = true;
      client.reserve().then(() => {
        waitingSlot = false;
        if (!closed && !wsOpen()) openSocket();
      });
      return;
    }
    openSocket();
  }

  function openSocket() {
    cleanupSocket();
    try {
      ws = new WS(url);
    } catch (e) {
      onDrop('실시간 연결을 만들 수 없음');
      return;
    }
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      backoff = 1000;
      lastMsgAt = now();
      openedAt = lastMsgAt;
      stopPolling();
      quietTimer = setInterval(checkQuiet, quietMs / 2);
      subscribe();
      setStatus('live');
      // 무응답 끊김 방지: PING을 보내고, 응답·시세가 오래 없으면 다시 연결한다(공식 문서 확인 필요: idle timeout)
      pingTimer = setInterval(() => {
        if (now() - lastMsgAt > watchdogMs) {
          // 잘 되던 연결이 조용히 끊긴 경우라 기다리지 않고 바로 다시 붙는다
          onDrop('실시간 응답 없음(자동 재연결)', { immediate: true });
          return;
        }
        try { ws.send('PING'); } catch (e) { /* 무시 */ }
      }, pingMs);
    };
    ws.onmessage = (ev) => {
      lastMsgAt = now();
      const text = decode(ev.data);
      if (!text || text[0] !== '{') return;
      let msg;
      try { msg = JSON.parse(text); } catch (e) { return; }
      if (msg.type === 'ticker' && marketSet.has(msg.code || msg.cd)) {
        setStatus('live');
        tickAt.set(msg.code || msg.cd, lastMsgAt);
        onTicker(normalizeTicker(msg));
      }
    };
    ws.onerror = () => onDrop('실시간 연결 오류');
    ws.onclose = (ev) => onDrop(`실시간 연결 끊김${ev && ev.code ? `(코드 ${ev.code})` : ''}`);
  }

  return {
    get status() { return status; },
    get reason() { return reason; },
    get markets() { return [...markets]; },
    setMarkets(list) {
      const next = [...new Set((list || []).filter(Boolean))].sort();
      const key = next.join(',');
      if (key === markets.join(',')) return;
      markets = next;
      marketSet = new Set(next);
      if (!next.length) return;
      if (wsOpen()) {
        if (subscribedKey) scheduleResubscribe();
        else subscribe();
      }
      if (pollTimer) pollOnce();
      if (!ws && !reconnectTimer && !pollTimer) connect();
    },
    // v1 호환 별칭
    setMarket(m) {
      this.setMarkets([m]);
    },
    // 화면 복귀·인터넷 재연결·사용자 클릭 때 즉시 다시 붙는다
    reconnectNow() {
      if (closed) return;
      if (wsOpen() && now() - lastMsgAt < watchdogMs) return;
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      backoff = 1000;
      pollFails = 0;
      cleanupSocket();
      if (pollTimer) pollOnce();
      connect();
    },
    close() {
      closed = true;
      clearTimeout(reconnectTimer);
      clearTimeout(resubTimer);
      stopPolling();
      cleanupSocket();
    }
  };
}
