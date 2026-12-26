// v2.5 서버 엔진 호스트(B안): 브라우저 탭을 닫아도 봇이 돌도록 로컬 서버가 기존 엔진(lib/*)을 그대로 돌린다
// - 엔진 코드는 새로 쓰지 않는다: BotManager·BotEngine·브로커·전략·캔들 캐시·시세 피드를 import해서 얇게 연결만 한다
// - 저장은 브라우저 localStorage와 같은 키·값(settings2, bot2:<mode>, paper, logs:<mode>)을 server/data/engine.json에
// - 실행 주체(owner)는 하나: 'server'면 브라우저는 원격 보기만, /api/orders는 서버 엔진(X-Engine-Key)만 받는다(server.js)
// - 실거래 주문은 기존 /api/orders 루프백(허용 마켓·최대 금액·하루 횟수·DRY_RUN·장부 검사 그대로)
// - 실거래 "무장(armed)"은 메모리에만: 서버를 다시 켜면 실거래 진입 확인('실거래 시작')을 다시 거쳐야 한다
import crypto from 'node:crypto';
import path from 'node:path';
import { createStore } from '../lib/store.js';
import { createPublicClient, createPriceFeed, normalizeMarkets, POLL_MS } from '../lib/upbit-public.js';
import { createCandleCache } from '../lib/candle-cache.js';
import { BotManager } from '../lib/bot-manager.js';
import { PaperBroker, LiveBroker, PAPER_INITIAL_KRW } from '../lib/brokers.js';
import {
  SETTINGS_KEY, MAX_SLOTS_SERVER, MAX_SLOTS_BROWSER, SLOW_SLOTS_BROWSER, botKey, normalizeSettings2, validateSlot, validateAccount, addSlot, removeSlot, freshAccountState, canReturnToBrowser, slotsForMode, canChangeStrategy,
  startLimitError, budgetModeOf, marketAllowed
} from '../lib/slots.js';
import { kstStamp, clampText, formatDailyText, dailyWindow } from '../lib/notify-format.js';
import { kstDateKey } from '../lib/candles.js';
import { normalizeNotifySettings, notifyPlan, haltPlan } from '../ui/notify.js';
import { createFileStorage } from './file-storage.js';
import { writeFreshEngine } from './account-switch.js';
import { STRATEGIES, OLD_PARAM_RANGE } from '../lib/strategies.js';
import { buildReport, reportDue, writeReport } from './report.js';

export const CONFIRM_PHRASE = '실거래 시작';
// v2.8 원격(휴대폰) 확인 문구
export const LIQUIDATE_PHRASE = '전량 매도';
export const RESET_PHRASE = '모의 계좌 초기화';
export const META_KEY = 'engine';
export const DAILY_KEY = 'notify-daily'; // 마지막으로 아침 요약을 보낸 날(서버를 다시 켜도 하루 한 번)
export const MAX_LOGS = 2000; // 두 종목이 하루 192번 사도 주간 점검에 쓸 8일치가 남게
export const PAPER_INITIAL = PAPER_INITIAL_KRW; // v2.7: 10억 원
const MARKET_RE = /^KRW-[A-Z0-9]{1,15}$/;
const MODES = ['paper', 'live'];
const RETRY_DELAYS_MS = [5000, 30000];
const LIVE_BALANCE_MS = 30000;
const MARKETS_REFRESH_MS = 24 * 3600 * 1000;

function makeLock() {
  let tail = Promise.resolve();
  return (fn) => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => {});
    return run;
  };
}

const res = (status, body) => ({ status, body });
const ok = (body = {}) => res(200, { ok: true, ...body });
const bad = (status, code, message, extra = {}) => res(status, { ok: false, status, code, message, ...extra });

/**
 * v2.8 실거래에서 금액·한도를 늘리는 설정 변경인지(원격이면 PIN을 받는다)
 * - 계좌: 하루 최대 주문 횟수 증가, 하루 손실 한도 끄기·% 증가, 전체 손실 한도 % 증가
 * - 기존 종목: 1회 최대 주문금액(실거래, 0=제한 없음) 증가, 종목 한도 증가
 * - 손절(%) 키우기: 팔 때까지 더 크게 잃을 수 있다. 옛 규칙 보유분의 고점 대비 매도·첫 매수 비율·추가 매수 간격도 전처럼 본다
 * - 쓸 돈 방식 바꾸기: 총자산으로 자동과 직접 정하기는 어느 쪽으로 바꿔도 쓸 돈이 늘 수 있다
 * - 새 종목은 여기서 묻지 않는다(실거래 시작 때 PIN)
 */
export function raisesLimits(prev, next) {
  if (!prev || !next) return false;
  const pa = prev.account || {};
  const na = next.account || {};
  const cap = (v) => (Number(v) > 0 ? Number(v) : Infinity); // 0은 제한 없음
  if (cap(na.dailyMaxOrders) > cap(pa.dailyMaxOrders)) return true;
  const pl = pa.dailyLossLimit || {};
  const nl = na.dailyLossLimit || {};
  if (pl.on && (!nl.on || Number(nl.pct) > Number(pl.pct))) return true;
  if (Number(na.maxLossPct) > Number(pa.maxLossPct)) return true;
  for (const n of next.slots || []) {
    const p = (prev.slots || []).find((s) => s.id === n.id);
    if (!p) continue;
    if (cap(n.safety?.maxOrderLive) > cap(p.safety?.maxOrderLive)) return true;
    if (budgetModeOf(n, 'live') !== budgetModeOf(p, 'live')) return true;
    if (n.reinvest && !p.reinvest) return true; // 쓸 돈이 저절로 늘 수 있다
    const pp = p.params?.[p.strategyId] || {};
    const np = n.params?.[n.strategyId] || {};
    if (Number(np.budgetKrw) > Number(pp.budgetKrw)) return true;
    if (Number(np.stopPct) > Number(pp.stopPct)) return true;
    if (Number(np.trailPct) > Number(pp.trailPct)) return true;
    if (Number(np.splits) < Number(pp.splits)) return true;
    if (Number(np.dropPct) < Number(pp.dropPct)) return true;
  }
  return false;
}

/**
 * v2.8 원격 요청의 재확인(PIN·확인 문구). 로컬이면 null
 * @param {object|undefined} ctx { channel, checkPin(pin):'ok'|'unset'|'missing'|'bad'|'locked'|'locked-now', pinConfigured, onPinLocked }
 */
export function remoteGate(ctx, body, { pin = false, phrase = null } = {}) {
  if (!ctx || ctx.channel !== 'remote') return null;
  if (pin && !ctx.pinConfigured) return bad(403, 'remote_pin_required', '원격 PIN이 설정되지 않아 휴대폰에서는 이 동작을 할 수 없어요(PC에서 하거나 .env에 REMOTE_PIN을 넣고 서버를 다시 켜세요)');
  const needPhrase = !!phrase && body?.confirmPhrase !== phrase;
  const pinGiven = typeof body?.pin === 'string' && body.pin !== '';
  const need = { pin: !!pin, phrase: phrase || null };
  if (needPhrase || (pin && !pinGiven)) {
    return bad(403, 'pin_required', pin ? (phrase ? `PIN과 확인 문구 "${phrase}"를 입력해 주세요` : 'PIN을 입력해 주세요') : `확인 문구 "${phrase}"를 입력해 주세요`, { need });
  }
  if (!pin) return null;
  const r = ctx.checkPin(body.pin);
  if (r === 'ok') return null;
  if (r === 'locked' || r === 'locked-now') {
    if (r === 'locked-now') ctx.onPinLocked?.();
    return bad(429, 'pin_locked', 'PIN을 5번 틀려 원격 위험 동작을 30분간 잠갔어요');
  }
  if (r === 'unset') return bad(403, 'remote_pin_required', '원격 PIN이 설정되지 않았어요');
  return bad(401, 'pin_wrong', 'PIN이 맞지 않아요', { need });
}

/** 실행 중 슬롯 비교용(이 값이 바뀌면 실행 중 설정 변경) */
const slotSig = (s, mode) => JSON.stringify({ budgetMode: budgetModeOf(s, mode), market: s.market, strategyId: s.strategyId, params: s.params, safety: s.safety, reinvest: !!s.reinvest });

/**
 * @param {object} o
 * @param {string} o.file server/data/engine.json
 * @param {Function} [o.fetchImpl] 업비트 공개 시세 REST(Node fetch — Origin 헤더 없음)
 * @param {Function|null} [o.WebSocketImpl] Node 22+ 내장 WebSocket. 없으면 시세를 2초 REST 폴링으로 대체
 * @param {object|null} [o.kakao] server/kakao.js 인스턴스(서버가 직접 카톡 전송)
 * @param {()=>string} o.getLiveBase 실거래 주문 루프백 주소(http://127.0.0.1:포트)
 * @param {string} o.localToken 루프백 요청의 X-Local-Token
 * @param {string} o.engineKey 루프백 요청의 X-Engine-Key(서버 시작 때 무작위, 메모리에만)
 * @param {Function} [o.ordersFetch] 루프백 fetch
 * @param {{keyConfigured:boolean, allowedMarkets:string[], dryRun:boolean}} o.serverInfo 서버가 넘긴 객체를 그대로 쓴다(복사하지 않음) — v2.10 화면에서 키를 바꾸면 server.js가 keyConfigured를 고친다
 */
export function createEngineHost({
  file,
  fetchImpl = (...a) => globalThis.fetch(...a),
  WebSocketImpl = globalThis.WebSocket || null,
  kakao = null,
  getLiveBase = () => '',
  localToken = '',
  engineKey = crypto.randomBytes(24).toString('base64url'),
  ordersFetch = (...a) => globalThis.fetch(...a),
  serverInfo = { keyConfigured: false, allowedMarkets: [], dryRun: true },
  // v2.17 계정 표시값(초기화할 때마다 바뀜). 옛 계정의 기록·설정을 가진 화면을 가려낸다
  getEpoch = () => '',
  now = () => Date.now(),
  log = console.log,
  tickMs = 1000,
  saveIntervalMs = 1000,
  pollMs = POLL_MS,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  // 하루 요약 파일 폴더(spec 11장)
  reportDir = path.join(path.dirname(file), 'report'),
  version = ''
} = {}) {
  const storage = createFileStorage(file, { log, minIntervalMs: saveIntervalMs, now });
  const store = createStore({ storage });
  let bootId = crypto.randomBytes(6).toString('hex');
  const lock = makeLock();
  const alertSeen = new Map();
  const warnSeen = new Map();
  let meta = { owner: 'none', mode: 'paper', ...(store.get(META_KEY) || {}) };
  if (!MODES.includes(meta.mode)) meta.mode = 'paper';
  let settings = null;
  let manager = null;
  let feed = null;
  let client = null;
  let cache = null;
  let ticker = null;
  let armed = false;
  let restored = [];
  let restoredWhy = '';
  let seq = 0;
  let recent = [];
  let logs = { paper: [], live: [] };
  let prices = {};
  let tickers = {};
  let feedState = { status: '', reason: '' };
  let korean = {};
  let marketsAt = 0;
  let liveBalance = null;
  let liveBalanceAt = 0;
  let liveBalanceBusy = false;
  let startedAt = null;
  let starting = false;
  // 업비트가 Origin 한도(10초 1회)를 걸었는지, 종목이 많아 느려질 수 있다는 경고를 이미 남겼는지(서버 켜진 동안 한 번)
  let originLimited = false;
  let slowWarned = false;
  // v2.17 계정 바꾸기: locked면 조작을 받지 않고, gen이 바뀌면 그 전에 시작한 작업은 저장·로그·알림을 하지 못한다
  let locked = false;
  let gen = 0;
  let dailyBusy = false;
  let dailyNextAt = 0;
  let reportTriedAt = 0;

  function loadSettings() {
    const s = normalizeSettings2(store.get(SETTINGS_KEY));
    settings = s && s.slots.length ? s : null;
    if (settings) settings.notify = normalizeNotifySettings(settings.notify);
  }

  function storedStates() {
    return Object.fromEntries(MODES.map((m) => [m, store.get(botKey(m))?.slots || {}]));
  }

  function loadLogs() {
    logs = { paper: store.get('logs:paper', []) || [], live: store.get('logs:live', []) || [] };
  }

  function saveMeta() {
    store.set(META_KEY, { owner: meta.owner, mode: meta.mode, at: now() });
  }

  loadSettings();
  loadLogs();
  if (meta.owner === 'server' && !settings) meta.owner = 'none';

  // ---------- 로그·알림 ----------
  function addLog(entry) {
    const e = { ...entry };
    const list = logs[e.mode] || logs[meta.mode];
    list.unshift(e);
    if (list.length > MAX_LOGS) list.length = MAX_LOGS;
    store.set(`logs:${e.mode}`, list);
    seq += 1;
    recent.push({ ...e, seq });
    if (recent.length > MAX_LOGS) recent = recent.slice(-MAX_LOGS);
    notifyLog(e);
    return e;
  }

  const notifySettings = () => normalizeNotifySettings(settings?.notify);

  function warnOnce(out) {
    const key = out.code || 'fail';
    const t = now();
    if (t - (warnSeen.get(key) || -Infinity) < 10 * 60 * 1000) return;
    warnSeen.set(key, t);
    addLog({ at: t, mode: meta.mode, kind: 'warn', market: '', msg: `카톡 알림 실패: ${out.message || out.code}` });
  }

  function sendKakao(plan, tries = 0, g = gen) {
    if (!kakao || !kakao.configured || g !== gen) return;
    Promise.resolve()
      .then(() => (g === gen ? kakao.send(plan) : { ok: true }))
      .then((out) => {
        if (out?.ok || g !== gen) return;
        if (out?.retryable && tries < RETRY_DELAYS_MS.length) {
          setTimer(() => sendKakao(plan, tries + 1, g), RETRY_DELAYS_MS[tries]);
          return;
        }
        warnOnce(out || { code: 'fail' });
      })
      .catch(() => {});
  }

  function notifyLog(entry) {
    try {
      if (entry.kind === 'warn' && String(entry.msg).startsWith('카톡 알림 실패')) return;
      const plan = notifyPlan(entry, notifySettings(), { korean: korean[entry.market] || '', now: now(), alertSeen });
      if (plan) sendKakao(plan);
    } catch (e) {
      // 알림은 매매에 영향을 주지 않는다
    }
  }

  // ---------- 엔진 ----------
  function makeBroker(mode) {
    const g = gen;
    if (mode === 'paper') {
      return new PaperBroker({
        load: () => store.get('paper'),
        save: (acc) => { if (g === gen) store.set('paper', acc); },
        getPrice: (m) => prices[m],
        slippage: (settings?.slippage || 0) / 100,
        initialKrw: PAPER_INITIAL,
        now,
        topUp: true
      });
    }
    // 실거래: 같은 서버의 /api/orders로(기존 검증 그대로). 서버 엔진 요청임을 X-Engine-Key로 알린다
    return new LiveBroker({
      baseUrl: getLiveBase(),
      getToken: () => localToken,
      botId: 'upbitbot03',
      now,
      fetchImpl: (url, opts = {}) => ordersFetch(url, { ...opts, headers: { ...(opts.headers || {}), 'X-Engine-Key': engineKey } })
    });
  }

  function updateFeed() {
    feed?.setMarkets(settings.slots.map((s) => s.market).filter(Boolean));
  }

  function onTicker(t) {
    if (!(t.price > 0)) return;
    prices[t.market] = t.price;
    tickers[t.market] = { market: t.market, price: t.price, changeRate: t.changeRate, accTradePrice24h: t.accTradePrice24h, ts: t.ts };
    manager?.onPrice(t.market);
  }

  function loadMarkets() {
    if (!client || now() - marketsAt < MARKETS_REFRESH_MS) return;
    marketsAt = now();
    client.getMarkets().then((list) => {
      for (const m of normalizeMarkets(list)) korean[m.market] = m.korean;
    }).catch(() => { marketsAt = 0; });
  }

  function refreshLiveBalance(force = false) {
    if (!manager || manager.mode !== 'live' || liveBalanceBusy) return;
    if (!force && now() - liveBalanceAt < LIVE_BALANCE_MS) return;
    liveBalanceBusy = true;
    liveBalanceAt = now();
    const g = gen;
    manager.broker.getBalance().then((b) => {
      if (g !== gen) return;
      liveBalance = b;
      manager?.noteBalance(b);
    }).catch(() => {}).finally(() => { if (g === gen) liveBalanceBusy = false; });
  }

  function notePaperBalance() {
    const m = manager;
    if (m?.mode === 'paper') m.broker.getBalance().then((b) => m.noteBalance(b)).catch(() => {});
  }

  /** 하루 한 번(KST 06시 이후) 요약 파일을 만든다. 실패하면 한 시간 뒤 다시 */
  function reportIfDue() {
    if (locked || now() - reportTriedAt < 60 * 1000) return;
    reportTriedAt = now();
    try {
      if (reportDue(reportDir, now())) writeReport(reportDir, currentReport(), now());
    } catch (e) {
      reportTriedAt = now() + 60 * 60 * 1000;
      log(`경고: 하루 요약 파일을 만들지 못했습니다(${e.code || e.name})`);
    }
  }

  /** v0.6 아침 요약 카톡: 하루 봉 판단 뒤 하루 한 번. 못 보내면 10분 뒤 다시(정오까지) */
  function dailyNotifyIfDue() {
    const t = now();
    const s = notifySettings();
    if (locked || dailyBusy || t < dailyNextAt || !s.on || !s.daily || !dailyWindow(t)) return;
    if (meta.mode === 'paper' && !s.paper) return;
    if (!kakao?.configured || (kakao.status && !kakao.status().connected)) return;
    const day = kstDateKey(t);
    if (store.get(DAILY_KEY) === day) return;
    const g = gen;
    dailyBusy = true;
    dailyNextAt = t + 10 * 60 * 1000;
    Promise.resolve()
      .then(() => kakao.send({ id: `daily:${meta.mode}:${day}`, text: formatDailyText(currentReport(), { korean, now: t }) }))
      .then((out) => {
        if (g !== gen) return;
        if (out?.ok) store.set(DAILY_KEY, day);
        else warnOnce(out || { code: 'fail' });
      })
      .catch(() => {})
      .finally(() => { dailyBusy = false; });
  }

  function currentReport() {
    return buildReport({
      mode: manager.mode, version, dryRun: serverInfo.dryRun, now: now(), slots: settings.slots, states: manager.states(), prices,
      account: manager.data.account, maxLossPct: settings.account.maxLossPct, logs: logs[manager.mode],
      balance: manager.balance, caps: { maxOrderKrw: serverInfo.maxOrderKrw, maxMarketKrw: serverInfo.maxMarketKrw }
    });
  }

  function tick() {
    if (!manager) return;
    try {
      manager.heartbeat();
      reportIfDue();
      loadMarkets();
      refreshLiveBalance();
      notePaperBalance();
      dailyNotifyIfDue(); // 맨 끝: 여기서 예외가 나도 위의 일은 이미 끝났다(Review)
    } catch (e) {
      // 다음 주기에
    }
  }

  function startEngine(mode) {
    stopEngine();
    const g = gen;
    meta.mode = mode;
    client = createPublicClient({
      fetchImpl,
      minIntervalMs: 0,
      originGuard: true,
      onOriginLimit: () => {
        log('경고: 업비트가 이 서버의 시세 요청에 Origin 한도(10초 1회)를 적용했습니다 — 요청 간격을 10.5초로 늘립니다');
        originLimited = true;
        warnSlowIfMany();
      }
    });
    cache = createCandleCache({ fetchCandles: (unit, market, opts) => client.getCandles(unit, market, 200, undefined, opts), now });
    liveBalance = null;
    liveBalanceAt = 0;
    manager = new BotManager({
      mode,
      broker: makeBroker(mode),
      getCandles: (unit, market, opts) => cache.get(unit, market, opts),
      getPrice: (m) => prices[m],
      now,
      load: () => store.get(botKey(mode)),
      save: (d) => { if (g === gen) store.set(botKey(mode), d); },
      getAccountSettings: () => settings.account,
      allowPartial: false,
      getCaps: () => (mode === 'live' ? { maxOrderKrw: serverInfo.maxOrderKrw, maxMarketKrw: serverInfo.maxMarketKrw } : {}),
      commit: () => { if (g === gen) storage.flush(); }
    });
    manager.addEventListener('log', (ev) => {
      if (g !== gen) return;
      // 시험 모드(DRY_RUN)의 신호 알림은 보유가 없어도 실제 돈과 헷갈리지 않게 표시한다
      const dry = mode === 'live' && serverInfo.dryRun && ev.detail.notice;
      addLog(dry ? { ...ev.detail, dryRun: true } : ev.detail);
    });
    manager.addEventListener('fill', () => { if (g === gen) refreshLiveBalance(true); });
    manager.addEventListener('halt', (ev) => {
      if (g !== gen) return;
      try {
        const plan = haltPlan({ mode, reason: ev.detail.reason, all: ev.detail.all, at: now() }, notifySettings());
        if (plan) sendKakao(plan);
      } catch (e) { /* 무시 */ }
    });
    // v2.12 모드별 종목 목록: 이 모드의 목록으로 바꿔 끼운다(처음이면 기본 종목, 그 모드 보유 종목은 유지)
    if (settings && slotsForMode(settings, mode, storedStates()).changed) store.set(SETTINGS_KEY, settings);
    manager.sync(settings.slots);
    feed = createPriceFeed({
      client,
      onTicker,
      onStatus: (status, info) => { feedState = { status, reason: info?.reason || '' }; },
      WebSocketImpl: WebSocketImpl || undefined,
      pollMs
    });
    if (!WebSocketImpl) {
      // createPriceFeed는 WebSocket이 없으면 REST 폴링으로 대체한다(Node 22 미만)
      feedState = { status: 'polling', reason: 'Node 내장 WebSocket 없음 — 2초 폴링' };
    }
    updateFeed();
    if (tickMs > 0) {
      ticker = setInterval(tick, tickMs);
      if (typeof ticker.unref === 'function') ticker.unref();
    }
    startedAt = now();
    loadMarkets();
    refreshLiveBalance(true);
    notePaperBalance();
    return manager;
  }

  function stopEngine() {
    if (ticker) clearInterval(ticker);
    ticker = null;
    try { feed?.close(); } catch (e) { /* 무시 */ }
    feed = null;
    if (manager) {
      manager.flush();
      manager = null;
    }
    prices = {};
    tickers = {};
    feedState = { status: '', reason: '' };
  }

  // ---------- 상태 ----------
  async function balanceNow() {
    if (!manager) return null;
    if (manager.mode === 'paper') return manager.broker.getBalance();
    return liveBalance;
  }

  function slotsView() {
    const out = {};
    if (!manager) return out;
    for (const s of settings.slots) {
      const e = manager.get(s.id);
      if (!e) continue;
      out[s.id] = {
        state: e.state,
        running: e.running,
        status: e.status,
        lastResult: e.lastResult,
        nextEvalAt: e.nextEvalAt,
        refreshing: e.refreshing,
        feeRate: e.feeRate
      };
    }
    return out;
  }

  async function state(sinceRaw) {
    const base = {
      owner: meta.owner,
      mode: meta.mode,
      bootId,
      accountEpoch: getEpoch(),
      seq,
      version,
      broken: storage.broken,
      lastSave: storage.lastSave
    };
    if (meta.owner !== 'server' || !manager) return ok(base);
    const since = sinceRaw == null || sinceRaw === '' ? null : Number(sinceRaw);
    const balance = await balanceNow();
    return ok({
      ...base,
      armed,
      starting,
      restored,
      restoredWhy,
      startedAt,
      settings2: settings,
      slots: slotsView(),
      account: manager.data.account,
      halt: manager.limits.halted || null,
      dailyCount: manager.limits.count,
      prices,
      tickers,
      feed: feedState,
      balance,
      serverDryRun: !!serverInfo.dryRun,
      logs: since == null || !Number.isFinite(since) ? [] : recent.filter((x) => x.seq > since),
      // since가 없으면 저장된 로그 전체(처음 열 때)
      logsAll: since == null || !Number.isFinite(since) ? logs : undefined
    });
  }

  function exportData() {
    return {
      mode: meta.mode,
      settings2: store.get(SETTINGS_KEY),
      bot2: { paper: store.get(botKey('paper')), live: store.get(botKey('live')) },
      paper: store.get('paper'),
      logs: { paper: store.get('logs:paper', []) || [], live: store.get('logs:live', []) || [] }
    };
  }

  // ---------- 검사 ----------
  function needArm(phrase) {
    if (manager?.mode !== 'live' && meta.mode !== 'live') return null;
    if (!serverInfo.keyConfigured) return bad(409, 'key_not_configured', '.env에 API 키가 설정되지 않았습니다');
    if (armed) return null;
    if (phrase === CONFIRM_PHRASE) {
      armed = true;
      return null;
    }
    return bad(403, 'not_armed', '실거래 진입 확인이 필요합니다(서버를 다시 켜면 다시 확인해요)');
  }

  function cleanLogs(list) {
    return (Array.isArray(list) ? list : []).filter((x) => x && typeof x === 'object' && typeof x.msg === 'string').slice(0, MAX_LOGS);
  }

  /** 모르는 전략(예: 01호 설정)은 받지 않는다 */
  function strategyError(list) {
    const x = list.find((s) => isObj(s) && s.strategyId != null && !Object.hasOwn(STRATEGIES, s.strategyId));
    return x ? bad(400, 'validation_error', `알 수 없는 전략입니다(${String(x.strategyId).slice(0, 20)}) — 03호 설정이 아닙니다`) : null;
  }

  const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);

  /** v2.17 계정을 바꾼 뒤에는 그 계정의 표시값을 함께 보낸 요청만 기록·설정을 넣을 수 있다 */
  const staleEpoch = (b) => String(b?.accountEpoch ?? '') !== getEpoch();

  // ---------- API ----------
  async function doImport(b) {
    if (!isObj(b)) return bad(400, 'validation_error', '바디가 올바르지 않습니다');
    if (staleEpoch(b)) return bad(409, 'account_changed', '이 브라우저의 기록은 다른 업비트 계정의 것이라 서버로 옮길 수 없어요. 화면을 새로고침하고 이 브라우저 기록을 지워 주세요');
    if (meta.owner === 'server' && !b.force) return bad(409, 'engine_running', '이미 서버에서 실행 중입니다');
    const mode = b.mode;
    if (!MODES.includes(mode)) return bad(400, 'validation_error', 'mode는 paper 또는 live');
    const raw = b.settings2;
    if (!isObj(raw) || !Array.isArray(raw.slots) || raw.slots.length < 1 || raw.slots.length > MAX_SLOTS_SERVER) return bad(400, 'validation_error', `종목은 1~${MAX_SLOTS_SERVER}개여야 합니다`);
    const se = strategyError([...raw.slots, ...(Array.isArray(raw.parked?.slots) ? raw.parked.slots : [])]);
    if (se) return se;
    const s2 = normalizeSettings2(raw);
    if (!s2 || !s2.slots.length) return bad(400, 'validation_error', '설정 형식 오류');
    if (s2.slots.some((s) => !MARKET_RE.test(s.market))) return bad(400, 'validation_error', '마켓 형식 오류');
    const resume = (Array.isArray(b.resume) ? b.resume : []).filter((id) => s2.slots.some((s) => s.id === id));
    if (mode === 'live') {
      if (!serverInfo.keyConfigured) return bad(409, 'key_not_configured', '.env에 API 키가 설정되지 않았습니다');
      if (resume.length && b.confirmPhrase !== CONFIRM_PHRASE) return bad(403, 'not_armed', '실거래 진입 확인이 필요합니다');
    }
    // 바꾸기 전에 지금 엔진을 멈춘다(force)
    if (manager) {
      manager.stopAll('서버 실행 다시 옮기기 — 정지');
      stopEngine();
    }
    store.set(SETTINGS_KEY, s2);
    // 브라우저 값이 기준: 보내지 않은 키는 지운다(예전 서버 실행 때 남은 값과 섞이지 않게)
    for (const m of MODES) {
      const v = b.bot2?.[m];
      if (isObj(v) && v.version === 2) store.set(botKey(m), { ...v, wasRunning: [] });
      else store.remove(botKey(m));
    }
    if (isObj(b.paper) && Number.isFinite(b.paper.krw)) store.set('paper', b.paper);
    else store.remove('paper');
    for (const m of MODES) {
      if (Array.isArray(b.logs?.[m])) store.set(`logs:${m}`, cleanLogs(b.logs[m]));
    }
    loadSettings();
    loadLogs();
    if (mode === 'live' && b.confirmPhrase === CONFIRM_PHRASE) armed = true;
    meta.owner = 'server';
    meta.mode = mode;
    restored = [];
    restoredWhy = '';
    saveMeta();
    startEngine(mode);
    addLog({ at: now(), mode, kind: 'info', market: '', msg: '서버에서 실행 시작 — 탭·브라우저를 닫아도 계속돼요(PC가 켜져 있고 절전하지 않는 동안)' });
    storage.flush();
    const results = resume.length ? await startIds(resume) : [];
    storage.flush();
    return ok({ owner: 'server', mode, results });
  }

  /** 화면 설정이 1회 최대나 서버(.env) 한도와 맞지 않으면 시작 전에 알린다 */
  function serverLimitError(slot) {
    return startLimitError(slot, { mode: manager.mode, maxOrderKrw: serverInfo.maxOrderKrw, maxMarketKrw: serverInfo.maxMarketKrw, held: !!manager.get(slot.id)?.state.position });
  }

  async function startIds(ids) {
    const okIds = [];
    const results = [];
    const accErr = validateAccount(settings);
    for (const id of ids) {
      const slot = settings.slots.find((s) => s.id === id);
      if (!slot) { results.push({ id, ok: false, error: '슬롯이 없습니다' }); continue; }
      if (accErr.length) { results.push({ id, ok: false, error: accErr.join(', ') }); continue; }
      const errs = validateSlot(slot, settings.slots, manager.mode);
      if (errs.length) { results.push({ id, ok: false, error: errs.join(', ') }); continue; }
      if (manager.mode === 'live' && !marketAllowed(serverInfo.allowedMarkets, slot.market)) { results.push({ id, ok: false, error: '서버 허용 마켓이 아닙니다' }); continue; }
      const le = serverLimitError(slot);
      if (le) { results.push({ id, ok: false, error: le }); continue; }
      okIds.push(id);
    }
    starting = true;
    try {
      results.push(...await manager.startAll(okIds));
    } finally {
      starting = false;
    }
    restored = restored.filter((x) => !ids.includes(x));
    return results;
  }

  async function doRelease() {
    if (meta.owner !== 'server' || !manager) return ok({ owner: 'none', data: exportData() });
    // (Review) 브라우저 실행 한도를 넘으면 — 화면에서 막지만 옛 탭·직접 호출로 6개 이상이 브라우저로 넘어가 한꺼번에 돌지 않게 서버도 거부
    const can = canReturnToBrowser(settings);
    if (!can.ok) return bad(409, 'too_many_slots', can.error);
    const running = settings.slots.filter((s) => manager.get(s.id)?.running).map((s) => s.id);
    manager.stopAll('서버 실행 종료 — 브라우저로 되돌림(보유분은 그대로)');
    manager.flush();
    const mode = manager.mode;
    stopEngine();
    meta.owner = 'none';
    armed = false;
    restored = [];
    saveMeta();
    storage.flush();
    const data = exportData();
    // 브라우저가 "재개" 배너로 보여 주도록 직전 실행 슬롯을 넘긴다
    if (data.bot2[mode]) data.bot2[mode] = { ...data.bot2[mode], wasRunning: running };
    return ok({ owner: 'none', data });
  }

  function otherStates() {
    const other = manager.mode === 'paper' ? 'live' : 'paper';
    return store.get(botKey(other))?.slots || {};
  }

  function allStates() {
    return { [manager.mode]: manager.states(), [manager.mode === 'paper' ? 'live' : 'paper']: otherStates() };
  }

  /** Origin 한도(10.5초 간격)에서 종목이 많으면 시세·캔들 갱신이 느려질 수 있다고 한 번 알린다 */
  function warnSlowIfMany() {
    if (!originLimited || slowWarned || !settings || settings.slots.length <= SLOW_SLOTS_BROWSER) return;
    slowWarned = true;
    const msg = `업비트 Origin 한도(10초 1회)가 걸려 있어 종목 ${settings.slots.length}개면 시세·캔들 갱신이 느려질 수 있어요(${SLOW_SLOTS_BROWSER}개 이하 권장)`;
    log(`경고: ${msg}`);
    addLog({ at: now(), mode: meta.mode, kind: 'warn', market: '', msg });
  }

  function applySettings(next) {
    settings = next;
    settings.notify = normalizeNotifySettings(settings.notify);
    store.set(SETTINGS_KEY, settings);
    manager.sync(settings.slots);
    if (manager.broker.kind === 'paper' && settings.slippage >= 0 && settings.slippage <= 0.5) manager.broker.slippage = settings.slippage / 100;
    updateFeed();
    warnSlowIfMany();
  }

  function forgetOther(id) {
    const other = manager.mode === 'paper' ? 'live' : 'paper';
    const ob = store.get(botKey(other));
    if (ob?.slots?.[id]) {
      delete ob.slots[id];
      store.set(botKey(other), ob);
    }
  }

  /** 쓸 돈 방식이나 손절(%)을 모르는 예전 화면이 저장해도 서버의 값이 바뀌지 않게 채운다. 옛 규칙 보유분이 쓰는 값(고점 대비 매도·익절·간격 등)은 늘 서버의 것을 쓴다 */
  function keepUnknown(raw) {
    if (!isObj(raw) || !Array.isArray(raw.slots)) return raw;
    return { ...raw, slots: raw.slots.map((n) => {
      const s = isObj(n) ? settings.slots.find((x) => x.id === n.id) : null;
      if (!s) return n;
      const out = n.budgetMode === undefined ? { ...n, budgetMode: budgetModeOf(s, manager.mode) } : { ...n };
      const p = n.params?.[s.strategyId];
      const mine = s.params[s.strategyId];
      if (isObj(p)) out.params = { ...n.params, [s.strategyId]: { ...p, ...(p.stopPct === undefined ? { stopPct: mine.stopPct } : {}), ...Object.fromEntries(Object.keys(OLD_PARAM_RANGE).map((k) => [k, mine[k]])) } };
      return out;
    }) };
  }

  async function putSettings(b) {
    if (staleEpoch(b)) return bad(409, 'account_changed', '업비트 계정이 바뀌었어요. 화면을 새로고침한 뒤 다시 해 주세요');
    const raw = keepUnknown(b?.settings2);
    if (!isObj(raw) || !Array.isArray(raw.slots) || raw.slots.length < 1 || raw.slots.length > MAX_SLOTS_SERVER) return bad(400, 'validation_error', `종목은 1~${MAX_SLOTS_SERVER}개여야 합니다`);
    const se = strategyError(raw.slots);
    if (se) return se;
    const next = normalizeSettings2(raw);
    if (!next || !next.slots.length) return bad(400, 'validation_error', '설정 형식 오류');
    // v0.5: 예전 화면(번 돈 다시 투자를 모르는 탭)이 저장해도 켜 둔 값이 꺼지지 않게 한다
    for (const n of next.slots) {
      if (raw.slots.find((s) => s?.id === n.id)?.reinvest === undefined) n.reinvest = settings.slots.find((s) => s.id === n.id)?.reinvest === true;
    }
    // v0.6: 아침 요약을 모르는 예전 화면이 저장해도 꺼 둔 값이 다시 켜지지 않게 한다(Review)
    if (isObj(next.notify) && next.notify.daily === undefined) next.notify.daily = notifySettings().daily;
    // v2.12 모드별 목록: 화면이 옛 모드 목록을 보내면 거부하고, 다른 모드 목록(parked)은 서버 값을 그대로 둔다
    if (raw.slotsMode && settings.slotsMode && raw.slotsMode !== settings.slotsMode) return bad(409, 'mode_changed', '모드가 바뀌어 종목 목록이 달라졌어요. 화면을 새로고침한 뒤 다시 해 주세요');
    if (settings.slotsMode) next.slotsMode = settings.slotsMode;
    if (settings.parked) next.parked = settings.parked;
    else delete next.parked;
    next.nextSlotNo = Math.max(next.nextSlotNo, settings.nextSlotNo || 1);
    // 돌고 있는 중에도 바로 쓰이는 값이라, 한도를 끄게 되는 값(0·음수·글자)은 저장하지 않는다
    const accErr = validateAccount(next);
    if (accErr.length) return bad(400, 'validation_error', accErr.join(', '));
    if (new Set(next.slots.map((s) => s.market).filter(Boolean)).size !== next.slots.filter((s) => s.market).length) return bad(400, 'validation_error', '같은 마켓을 두 슬롯에 쓸 수 없습니다');
    const states = allStates();
    for (const s of settings.slots) {
      const e = manager.get(s.id);
      const n = next.slots.find((x) => x.id === s.id);
      if (e?.running && (!n || slotSig(n, manager.mode) !== slotSig(s, manager.mode))) return bad(400, 'running_slot', '실행 중인 종목의 설정은 바꿀 수 없습니다(먼저 정지)');
      if (!n && (states.paper?.[s.id]?.position || states.live?.[s.id]?.position)) return bad(400, 'held_slot', '보유 중인 종목은 삭제할 수 없습니다');
      if (!n || n.market !== s.market) {
        if (['paper', 'live'].some((m) => states[m]?.[s.id]?.pendingOrder)) return bad(400, 'held_slot', '결과를 확인하지 못한 주문이 있는 종목은 지우거나 마켓을 바꿀 수 없습니다');
        if (n && ['paper', 'live'].some((m) => states[m]?.[s.id]?.position)) return bad(400, 'held_slot', '보유 중인 종목은 마켓을 바꿀 수 없습니다');
      }
      const cs = n ? canChangeStrategy(s, n.strategyId, states) : { ok: true };
      if (!cs.ok) return bad(400, 'held_slot', cs.error);
    }
    const removed = settings.slots.filter((s) => !next.slots.some((x) => x.id === s.id)).map((s) => s.id);
    applySettings(next);
    for (const id of removed) {
      manager.forget(id);
      forgetOther(id);
    }
    return ok({ settings2: settings });
  }

  async function addSlotApi(b) {
    const next = structuredClone(settings);
    const r = addSlot(next, { market: typeof b?.market === 'string' && MARKET_RE.test(b.market) ? b.market : undefined, max: MAX_SLOTS_SERVER });
    if (!r.ok) return bad(400, 'validation_error', r.error);
    next.selectedSlotId = r.slot.id;
    applySettings(next);
    return ok({ slot: r.slot, settings2: settings });
  }

  async function deleteSlotApi(id) {
    const next = structuredClone(settings);
    const r = removeSlot(next, id, allStates());
    if (!r.ok) return bad(400, 'validation_error', r.error);
    if (manager.get(id)?.running) manager.stop(id, '종목 삭제로 정지');
    applySettings(next);
    manager.forget(id);
    forgetOther(id);
    return ok({ nextId: r.nextId, settings2: settings });
  }

  async function doStart(b) {
    const ids = Array.isArray(b?.ids) ? b.ids.filter((x) => typeof x === 'string') : settings.slots.map((s) => s.id);
    const arm = needArm(b?.confirmPhrase);
    if (arm) return arm;
    return ok({ results: await startIds(ids) });
  }

  async function doStop(b) {
    if (b?.all) manager.stopAll(typeof b.reason === 'string' ? b.reason.slice(0, 80) : '전체 정지(보유 유지)');
    else for (const id of Array.isArray(b?.ids) ? b.ids : []) manager.stop(id, '사용자 정지');
    return ok();
  }

  async function doBuy(b) {
    const slot = settings.slots.find((s) => s.id === b?.id);
    if (!slot) return bad(400, 'validation_error', '슬롯이 없습니다');
    if (!(Number(b.krw) > 0)) return bad(400, 'validation_error', '주문금액 오류');
    const arm = needArm(b.confirmPhrase);
    if (arm) return arm;
    let startAfter = !!b.startAfter;
    if (startAfter && (validateSlot(slot, settings.slots, manager.mode).length || validateAccount(settings).length || (manager.mode === 'live' && (!marketAllowed(serverInfo.allowedMarkets, slot.market) || serverLimitError(slot))))) startAfter = false;
    const r = await manager.manualBuy(slot.id, { krw: Number(b.krw), expectAdd: !!b.expectAdd, expectNew: !b.expectAdd, startAfter });
    restored = restored.filter((x) => !(r.started && x === slot.id));
    return ok({ result: r });
  }

  async function doSell(b) {
    const e = manager.get(b?.id);
    if (!e?.state.position) return bad(400, 'validation_error', '보유분이 없습니다');
    if (!e.running) manager.sync(settings.slots);
    const r = await e.sellPosition();
    if (!r.ok) return bad(409, 'not_sold', r.error);
    return ok({ position: e.state.position });
  }

  async function doPaperReset() {
    if (manager.mode === 'paper' && manager.runningCount) return bad(409, 'running', '실행 중인 종목을 모두 정지한 뒤에 초기화할 수 있습니다');
    const broker = manager.broker.kind === 'paper' ? manager.broker : makeBroker('paper');
    broker.reset(PAPER_INITIAL);
    if (manager.mode === 'paper') manager.resetAll();
    else store.set(botKey('paper'), { version: 2, slots: {}, account: freshAccountState(), wasRunning: [] });
    addLog({ at: now(), mode: 'paper', kind: 'info', market: '', msg: '모의 계좌 초기화' });
    return ok();
  }

  async function doMode(b) {
    const mode = b?.mode;
    if (!MODES.includes(mode)) return bad(400, 'validation_error', 'mode는 paper 또는 live');
    if (mode === manager.mode) return ok({ mode });
    if (manager.runningCount) return bad(409, 'running', '실행 중인 종목을 모두 정지한 뒤에 모드를 바꿀 수 있습니다');
    if (mode === 'live') {
      if (!serverInfo.keyConfigured) return bad(409, 'key_not_configured', '.env에 API 키가 설정되지 않았습니다');
      if (!armed && b.confirmPhrase !== CONFIRM_PHRASE) return bad(403, 'not_armed', '실거래 진입 확인이 필요합니다');
      armed = true;
    }
    restored = [];
    startEngine(mode);
    saveMeta();
    return ok({ mode });
  }

  /**
   * /api/engine/* 처리(토큰·출처 검사는 server.js가 먼저 한다)
   * @returns {Promise<{status:number, body:object}>}
   */
  async function handle(method, pathname, body, query, ctx = { channel: 'local' }) {
    const route = `${method} ${pathname}`;
    const remote = ctx?.channel === 'remote';
    // v2.8 원격(휴대폰)은 실행 위치를 옮기지 못한다(휴대폰 브라우저가 실행 주체가 되면 안 됨)
    if (remote && (route === 'POST /api/engine/import' || route === 'POST /api/engine/release')) {
      return bad(403, 'remote_forbidden', '실행 위치 옮기기는 PC 화면(http://localhost)에서만 할 수 있어요');
    }
    if (route === 'GET /api/engine/status') {
      return ok({
        owner: meta.owner,
        mode: meta.mode,
        running: manager ? settings.slots.filter((s) => manager.get(s.id)?.running).map((s) => s.id) : [],
        startedAt,
        lastSave: storage.lastSave,
        armed,
        version
      });
    }
    if (route === 'GET /api/engine/state') return state(query?.get?.('since'));
    if (locked) return bad(409, 'switching', '업비트 계정을 바꾸는 중이라 조작할 수 없어요');
    if (route === 'GET /api/engine/export') return lock(async () => { manager?.flush(); storage.flush(); return ok({ data: exportData() }); });
    if (route === 'POST /api/engine/import') return lock(() => doImport(body));
    if (route === 'POST /api/engine/release') return lock(doRelease);
    if (meta.owner !== 'server' || !manager) return bad(409, 'engine_not_running', '서버에서 실행 중이 아닙니다');
    if (route === 'PUT /api/engine/settings') {
      return lock(() => {
        if (remote && manager.mode === 'live' && raisesLimits(settings, normalizeSettings2(keepUnknown(body?.settings2)))) {
          const g = remoteGate(ctx, body, { pin: true });
          if (g) return g;
        }
        return putSettings(body);
      });
    }
    if (route === 'POST /api/engine/slots') return lock(() => addSlotApi(body));
    if (method === 'DELETE' && pathname.startsWith('/api/engine/slots/')) return lock(() => deleteSlotApi(decodeURIComponent(pathname.slice('/api/engine/slots/'.length))));
    if (route === 'POST /api/engine/start') {
      // v2.15 오라버니 요청: 원격 실거래 시작은 PIN만 묻는다("실거래 시작" 문구는 화면이 자동으로 붙여 무장)
      return lock(() => remoteGate(ctx, body, manager.mode === 'live' ? { pin: true } : {}) || doStart(body));
    }
    if (route === 'POST /api/engine/stop') return lock(() => doStop(body));
    // "모두 정지"는 줄을 서지 않는다(시작 중이어도 바로 멈춘다). 주문 자체는 매니저 orderLock이 직렬화한다
    if (route === 'POST /api/engine/halt') { await manager.emergencyStop(); return ok(); }
    if (route === 'POST /api/engine/liquidate') {
      return lock(async () => remoteGate(ctx, body, { pin: manager.mode === 'live', phrase: LIQUIDATE_PHRASE }) || ok({ results: await manager.liquidateAll() }));
    }
    // v2.15 오라버니 요청: 원격 실거래 매매(바로 매수·추가 매수·매도·전량 매도)·실거래 시작·전환은 PIN을 묻는다(문구는 전량 매도만)
    if (route === 'POST /api/engine/buy') return lock(() => remoteGate(ctx, body, { pin: manager.mode === 'live' }) || doBuy(body));
    if (route === 'POST /api/engine/sell') return lock(() => remoteGate(ctx, body, { pin: manager.mode === 'live' }) || doSell(body));
    // 손실 한도 해제: 막아 둔 새 매수를 다시 여는 일이라 원격 실거래는 PIN을 묻는다
    if (route === 'POST /api/engine/guard/release') {
      return lock(() => remoteGate(ctx, body, { pin: manager.mode === 'live' })
        || (manager.releaseGuard() ? ok() : bad(409, 'not_released', manager.guard.tripped ? '보유 종목의 시세를 아직 받지 못했어요. 잠시 뒤 다시 누르세요' : '손실 한도로 멈춘 상태가 아닙니다')));
    }
    if (route === 'POST /api/engine/paper/reset') return lock(() => remoteGate(ctx, body, { phrase: RESET_PHRASE }) || doPaperReset());
    if (route === 'POST /api/engine/mode') {
      return lock(() => remoteGate(ctx, body, body?.mode === 'live' && manager.mode !== 'live' ? { pin: true } : {}) || doMode(body));
    }
    return bad(404, 'not_found', '없는 API입니다');
  }

  /** 서버가 listen한 뒤 부른다: 직전에 서버 실행 중이었으면 이어서 돈다(B5: 모의는 자동 재개, 실거래는 정지) */
  async function boot() {
    if (meta.owner !== 'server' || !settings) return { resumed: [] };
    startEngine(meta.mode);
    const was = manager.restored.filter((id) => settings.slots.some((s) => s.id === id));
    if (!was.length) return { resumed: [] };
    if (meta.mode === 'paper') {
      addLog({ at: now(), mode: 'paper', kind: 'info', market: '', msg: `서버 재시작 — 실행 중이던 모의 종목 ${was.length}개를 다시 시작합니다` });
      const results = await lock(() => startIds(was));
      return { resumed: results.filter((r) => r.ok).map((r) => r.id) };
    }
    restored = was;
    restoredWhy = '서버가 다시 켜져서 실거래 종목은 자동으로 시작하지 않았어요(실거래 진입 확인 후 재개). ';
    const msg = `서버 재시작 — 실거래 종목 ${was.length}개를 정지 상태로 두었습니다. 그동안 손절과 이탈 매도도 하지 않습니다. 앱에서 실거래 진입 확인 후 재개하세요`;
    addLog({ at: now(), mode: 'live', kind: 'warn', market: '', msg });
    const s = notifySettings();
    if (s.on) sendKakao({ id: `live:restart:${bootId}`, text: clampText(`[실거래] ⏸ ${msg} · ${kstStamp(now())}`) });
    return { resumed: [] };
  }

  /** 종료(Ctrl+C·창 닫기·server.close): 상태를 바로 저장하고 시세·주기 작업을 멈춘다. owner는 그대로(다음 실행 때 이어서) */
  function shutdown() {
    try {
      stopEngine();
      storage.flush();
    } catch (e) {
      // 무시
    }
  }

  /** v2.8 원격 접속 알림(새 기기 등록·원격 실거래 시작 등). 알림을 켰을 때만 */
  function notifyText(id, text) {
    if (!notifySettings().on) return false;
    sendKakao({ id, text: clampText(`${text} · ${kstStamp(now())}`) });
    return true;
  }

  /** v2.10 업비트 키를 바꾸거나 지우면 실거래 진입 확인을 다시 받는다 */
  function disarm() {
    armed = false;
  }

  // ---------- v2.17 계정 바꾸기 ----------
  /** 이미 받은 조작과 주문 줄이 끝날 때까지 기다린다. 시간 안에 안 끝나면 false */
  async function whenIdle(ms) {
    let timer = null;
    const done = lock(() => (manager ? manager.lock(() => null) : null)).then(() => true, () => true);
    const late = new Promise((r) => { timer = setTimeout(() => r(false), ms); });
    const out = await Promise.race([done, late]);
    clearTimeout(timer);
    return out;
  }

  /** 봇 기록 요약: held = 보유(모드·종목·수량), trades = 매매·손익 흔적이 있는 모드 */
  function records() {
    const held = [];
    const trades = { paper: false, live: false };
    const s2 = store.get(SETTINGS_KEY);
    for (const m of MODES) {
      const slots = manager?.mode === m ? { ...(store.get(botKey(m))?.slots || {}), ...manager.states() } : store.get(botKey(m))?.slots || {};
      for (const [id, st] of Object.entries(slots)) {
        if (Number(st?.realizedPnl)) trades[m] = true;
        const p = st?.position;
        if (!p || !(p.qty > 0)) continue;
        trades[m] = true;
        const known = [...(s2?.slots || []), ...(s2?.parked?.slots || [])].find((s) => s.id === id);
        held.push({ mode: m, market: p.market || known?.market || '', qty: p.qty, dryRun: !!p.dryRun });
      }
      if (logs[m].some((e) => e.kind === 'buy' || e.kind === 'sell')) trades[m] = true;
    }
    return { held, trades };
  }

  /** 기록을 모두 비우고 처음 상태(모의·기본 종목·정지)를 파일에 쓴다. 엔진은 startFresh에서 켠다. 저장 실패는 throw */
  function resetForNewAccount(owner) {
    // 먼저 세대를 올린다: 멈추면서 하는 마지막 저장(flush)과 늦게 끝난 작업이 옛 기록을 다시 쓰지 못한다
    gen += 1;
    stopEngine();
    storage.clear();
    store.clearAll();
    alertSeen.clear();
    warnSeen.clear();
    armed = false;
    restored = [];
    restoredWhy = '';
    starting = false;
    seq = 0;
    recent = [];
    liveBalance = null;
    liveBalanceAt = 0;
    liveBalanceBusy = false;
    startedAt = null;
    meta = { owner: owner === 'server' ? 'server' : 'none', mode: 'paper' };
    writeFreshEngine(store, meta.owner, now());
    loadSettings();
    loadLogs();
    // 열려 있는 화면이 새 상태를 처음부터 다시 받게 한다
    bootId = crypto.randomBytes(6).toString('hex');
    storage.flush();
  }

  function startFresh() {
    if (meta.owner !== 'server' || !settings || manager) return;
    startEngine('paper');
    addLog({ at: now(), mode: 'paper', kind: 'info', market: '', msg: '새 업비트 계정으로 시작 — 기록을 모두 초기화했어요(모의 모드·전부 정지)' });
    storage.flush();
  }

  /** 알림을 켰을 때만 보내고 끝나길 기다린다(최대 ms). 실패해도 넘어간다 */
  async function notifyAndWait(id, text, ms) {
    if (!notifySettings().on || !kakao?.configured) return;
    let timer = null;
    const late = new Promise((r) => { timer = setTimeout(r, ms); });
    await Promise.race([Promise.resolve().then(() => kakao.send({ id, text: clampText(`${text} · ${kstStamp(now())}`) })).catch(() => {}), late]);
    clearTimeout(timer);
  }

  return {
    handle,
    boot,
    whenIdle,
    records,
    resetForNewAccount,
    startFresh,
    notifyAndWait,
    setLocked(v) { locked = !!v; },
    /** 옛 키를 비운 뒤: 옛 기록을 더는 파일에 쓰지 않는다(resetForNewAccount가 푼다) */
    freezeStorage() { storage.freeze(); },
    /** 지금 도는 종목(모의·실거래) */
    get runningMarkets() {
      return manager && settings ? settings.slots.filter((s) => manager.get(s.id)?.running).map((s) => s.market) : [];
    },
    notifyText,
    disarm,
    shutdown,
    tick,
    get owner() { return meta.owner; },
    get mode() { return meta.mode; },
    get engineKey() { return engineKey; },
    get armed() { return armed; },
    /** v2.10 서버에서 실거래 종목이 돌고 있는지(키 변경·삭제 거부용) */
    get runningLive() {
      return meta.owner === 'server' && !!manager && manager.mode === 'live' && !!settings && settings.slots.some((s) => manager.get(s.id)?.running);
    },
    get manager() { return manager; },
    get client() { return client; },
    get storage() { return storage; },
    /** 하루 요약을 지금 만들어 본다(시험·점검용) */
    report() { return manager ? currentReport() : null; },
    get restored() { return restored; }
  };
}
