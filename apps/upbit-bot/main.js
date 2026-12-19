// 엔트리(v2 · 여러 종목): 상태 초기화, 슬롯·매니저 연결, 이벤트 바인딩
import { createStore, tokenStore } from './lib/store.js';
import { createPublicClient, createPriceFeed, normalizeMarkets, ORIGIN_INTERVAL_MS, candleKey } from './lib/upbit-public.js';
import { STRATEGIES, PARAM_SPECS, STRATEGY_UNIT, evaluate, validateParams } from './lib/strategies.js';
import { CANDLE_UNITS, closedOnly, formatKst } from './lib/candles.js';
import { runBacktest } from './lib/backtest.js';
import { liveRsi } from './lib/indicators.js';
import { FEE_RATE } from './lib/market-rules.js';
import { PaperBroker, LiveBroker, coinOf } from './lib/brokers.js';
import { BotManager } from './lib/bot-manager.js';
import { createCandleCache } from './lib/candle-cache.js';
import {
  MAX_SLOTS, SETTINGS_KEY, botKey, loadSlotsSettings, validateSlotDetailed, validateSlot, validateAccount,
  addSlot, removeSlot, canChangeMarket, copySlotSettings, freshAccountState, STRATEGY_NOTICE_KEY
} from './lib/slots.js';
import * as V from './ui/views.js';
import { tradePoints, nearestPoint, cardPointLines, dipPrevClose, dipPriceFromDrop, dipPriceCheck, rsiView, startSellWarning } from './ui/points.js';
import { openBuyDialog, refreshBuyDialog, isBuyDialogOpen, defaultBuyKrw, minPositive } from './ui/manual-buy.js';
import { renderBoard, renderAccountSummary, renderSlotHolding, holdingView } from './ui/slots.js';
import { planCandleLoads, previewBackoff } from './ui/board.js';
import { isServedLocally, isTopWindow, createServerMonitor, chipText, openLiveDialog, verifyToken } from './ui/live-gate.js';
import { createNotifier, normalizeNotifySettings } from './ui/notify.js';

export const APP_VERSION = '2.4.0'; // index.html의 importmap·스크립트 버전과 같게 유지

const RISK_TEXT = [
  '이 앱은 개인 학습·실험용으로 만든 도구이며 투자 권유나 자문이 아닙니다. 가상자산은 가격 변동이 매우 크고 원금 전액을 잃을 수 있습니다.',
  '앱에 포함된 조정 매수 전략과 백테스트 결과는 과거 데이터에 기반한 것으로 미래 수익을 보장하지 않습니다. RSI 지수는 참고용 표시일 뿐 매수·매도 신호가 아닙니다.',
  '실거래 모드에서 발생하는 모든 주문과 그 결과(손실, 수수료, 프로그램 오류·네트워크 장애·거래소 장애로 인한 손해 포함)에 대한 책임은 전적으로 사용자에게 있습니다.',
  '이 프로그램은 각 사용자가 자기 PC에 직접 설치해 본인 계좌·본인 API 키로 쓰는 도구입니다. 모든 거래는 본인 판단이며 책임도 본인에게 있습니다. 배포자는 사용자의 API 키·자산에 접근하지 않으며, 투자 손실이나 키 관리 소홀로 생긴 손해에 책임지지 않습니다.',
  'API 키는 본인 PC의 server/.env에만 보관하고, 출금 권한을 절대 부여하지 마십시오. 유출이 의심되면 즉시 업비트에서 키를 삭제하십시오.',
  '이 앱은 업비트(두나무)와 관련이 없는 비공식 도구입니다.'
];

const DEBUG = new URLSearchParams(location.search).get('debug') === '1';
const MAX_LOGS = 500;
const MARKET_CACHE_MS = 24 * 3600 * 1000;
const PAPER_INITIAL = 1000000;
const GAP_MS = 90 * 1000;
const FEED_TEXT = {
  connecting: ['○ 시세 연결 중', ''],
  live: ['● 실시간', 'ok'],
  polling: ['◐ 실시간 끊김 · 폴링 중(약 10~30초 간격 — 손절·가격 판정이 늦어질 수 있음)', 'warn'],
  offline: ['⚠ 시세 연결 실패, 재시도 중', 'warn']
};
const STATUS_TEXT = { stopped: '정지', waiting: '실행 중 · 대기(미보유)', holding: '실행 중 · 보유 중', error: '오류' };

const $ = (id) => document.getElementById(id);
const store = createStore();

// ---------- 설정(v2: 슬롯 + 계좌) ----------
// v1 저장값(settings·bot:*)이 있으면 처음 한 번 v2로 옮긴다(옛 키는 남겨 둠)
const settings = loadSlotsSettings(store, { debug: DEBUG, maxLogs: MAX_LOGS });
settings.notify = normalizeNotifySettings(settings.notify);
const saveSettings = () => store.set(SETTINGS_KEY, settings);
saveSettings();

// ---------- 상태 ----------
const app = {
  mode: 'paper',
  markets: [],
  tickers: {},
  prices: {},
  logs: { paper: store.get('logs:paper', []) || [], live: store.get('logs:live', []) || [] },
  logFilter: 'all',
  logSlot: 'all',
  backtest: null,
  liveToken: tokenStore.get(),
  liveAuthFailed: false,
  liveBalance: null,
  lastBalance: null,
  lastAccountAt: 0,
  lastAriaAt: 0,
  previewRetryAt: 0,
  loadBusy: false,
  loadFailUntil: {},
  accountTrail: null,
  rowsPending: false,
  lastRowsAt: 0,
  hitAnnounced: {},
  starting: false,
  buying: false,
  errors: { market: [], params: [], invest: [], safety: [], account: [] }
};

// 브라우저에서 부르면 업비트 'Origin 요청 10초당 1회' 한도가 걸리므로 모든 요청을 그 간격으로, 우선순위 줄에 세운다
const client = createPublicClient({ minIntervalMs: ORIGIN_INTERVAL_MS });
// 전략 캔들은 엔진·화면이 함께 쓰는 캐시를 거친다(같은 캔들을 두 번 받지 않음)
const cache = createCandleCache({ fetchCandles: (unit, market, opts) => client.getCandles(unit, market, 200, undefined, opts) });
let manager = null;
let feed = null;
let monitor = null;
let notifier = null;

function showDataNotice(msg) {
  const el = $('feed-reason');
  if (el && !el.textContent) el.textContent = msg;
}

// ---------- 슬롯 도우미 ----------
const selected = () => settings.slots.find((s) => s.id === settings.selectedSlotId) || settings.slots[0];
const engineOf = (id) => manager?.get(id) || null;
const selEngine = () => engineOf(selected().id);
// v2.3: 모든 슬롯이 조정 매수 · 일봉(RSI 표시도 같은 일봉 캐시를 쓴다)
const slotUnit = () => STRATEGY_UNIT;

function marketInfo(market) {
  return app.markets.find((m) => m.market === market) || { market, korean: '', english: '' };
}

function slotName(slot) {
  const info = marketInfo(slot.market);
  return info.korean || slot.market || '새 종목';
}

function otherModeStates() {
  const other = app.mode === 'paper' ? 'live' : 'paper';
  return store.get(botKey(other))?.slots || {};
}

function allStates() {
  return { [app.mode]: manager ? manager.states() : {}, [app.mode === 'paper' ? 'live' : 'paper']: otherModeStates() };
}

function allowedMarkets() {
  return monitor?.state?.reachable ? monitor.state.allowedMarkets || [] : [];
}

function serverAllows(slot) {
  return app.mode !== 'live' || allowedMarkets().includes(slot.market);
}

function slotValid(slot) {
  return validateSlot(slot, settings.slots).length === 0;
}

// ---------- 공통 UI ----------
function confirmDialog(title, lines, { okLabel = '확인', danger = false, cancel = true } = {}) {
  const dlg = $('confirm-dialog');
  $('confirm-title').textContent = title;
  const body = $('confirm-body');
  V.clear(body);
  for (const line of lines) body.append(V.el('p', { text: line }));
  const ok = $('confirm-ok');
  const no = $('confirm-cancel');
  ok.textContent = okLabel;
  ok.className = `btn ${danger ? 'danger' : 'primary'}`;
  no.hidden = !cancel;
  return new Promise((resolve) => {
    const done = (v) => {
      ok.onclick = no.onclick = null;
      dlg.onclose = null;
      if (dlg.open) dlg.close();
      resolve(v);
    };
    ok.onclick = () => done(true);
    no.onclick = () => done(false);
    dlg.onclose = () => done(false);
    dlg.showModal();
    (cancel ? no : ok).focus();
  });
}

function announce(text) {
  const el = $('slot-live');
  el.textContent = '';
  setTimeout(() => { el.textContent = text; }, 50);
}

function addLog(entry) {
  const list = app.logs[entry.mode] || app.logs[app.mode];
  list.unshift(entry);
  if (list.length > MAX_LOGS) list.length = MAX_LOGS;
  store.set(`logs:${entry.mode}`, list);
  if (entry.mode === 'live' && entry.kind === 'error' && entry.msg.includes('로컬 토큰')) {
    app.liveAuthFailed = true;
    renderServerChip();
  }
  if (entry.mode === app.mode) renderLogs();
  // v2.4 카톡 알림: 새로 생긴 로그만(큐에 넣고 바로 돌아옴, 예외 없음 — 매매에 영향 없음)
  notifier?.onLog(entry);
  const slot = settings.slots.find((s) => s.id === entry.slotId);
  if (entry.kind === 'buy' || entry.kind === 'sell') {
    renderRecentTrades();
    if (entry.mode === app.mode && slot) announce(`${slotName(slot)} 슬롯 ${entry.kind === 'buy' ? '매수' : '매도'} 체결`);
  } else if (entry.kind === 'error' && entry.mode === app.mode && slot) {
    announce(`${slotName(slot)} 슬롯 오류: ${entry.msg}`);
  }
}

function selectedLogSlot() {
  return app.logSlot === 'all' ? null : settings.slots.find((s) => s.id === app.logSlot) || null;
}

function renderLogs() {
  V.renderLogs($('log-body'), app.logs[app.mode], app.logFilter, $('log-empty'), { slot: selectedLogSlot(), nameOf: (m) => marketInfo(m).korean });
}

function renderLogSlotOptions() {
  const sel = $('log-slot');
  V.clear(sel);
  sel.append(V.el('option', { value: 'all', text: '전체 종목' }));
  for (const s of settings.slots) sel.append(V.el('option', { value: s.id, text: `${slotName(s)} ${s.market}` }));
  if (!settings.slots.some((s) => s.id === app.logSlot)) app.logSlot = 'all';
  sel.value = app.logSlot;
}

// ---------- 테마 ----------
function currentTheme() {
  const attr = document.documentElement.getAttribute('data-theme');
  if (attr) return attr;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function initTheme() {
  $('theme-btn').addEventListener('click', () => {
    const next = currentTheme() === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    store.setRaw('theme', next);
  });
}

// ---------- 탭 ----------
function initTabs() {
  const tabs = [...document.querySelectorAll('[role="tab"]')];
  const select = (tab) => {
    tabs.forEach((t) => {
      const on = t === tab;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
      $(t.getAttribute('aria-controls')).hidden = !on;
    });
  };
  tabs.forEach((t, i) => {
    t.addEventListener('click', () => select(t));
    t.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
      next.focus();
      select(next);
    });
  });
}

// ---------- 마켓 목록 ----------
async function loadMarkets() {
  const cached = store.get('markets');
  if (cached && Date.now() - cached.at < MARKET_CACHE_MS && cached.list?.length) {
    app.markets = cached.list;
  } else {
    try {
      app.markets = normalizeMarkets(await client.getMarkets());
      if (app.markets.length) store.set('markets', { at: Date.now(), list: app.markets });
    } catch (e) {
      app.markets = cached?.list || [];
      setTimeout(loadMarkets, 30000);
    }
  }
  renderMarketOptions($('market-search').value);
  renderSelectedHeader();
  renderLogSlotOptions();
  renderCopyOptions();
  renderRestoreBanner();
  renderStrategyBanner();
  scheduleRows();
}

// 슬롯 편집 폼의 마켓 선택: 다른 슬롯이 쓰는 마켓은 고를 수 없다
function renderMarketOptions(query = '') {
  const slot = selected();
  const sel = $('market-select');
  const q = query.trim().toLowerCase();
  let list = app.markets.length ? app.markets : [marketInfo(slot.market)];
  if (q) list = list.filter((m) => m.market.toLowerCase().includes(q) || m.korean.toLowerCase().includes(q) || m.english.toLowerCase().includes(q));
  if (slot.market && !list.some((m) => m.market === slot.market)) list = [marketInfo(slot.market), ...list];
  V.clear(sel);
  if (!slot.market) sel.append(V.el('option', { value: '', text: '마켓을 고르세요' }));
  for (const m of list) {
    const usedBy = settings.slots.findIndex((s) => s.id !== slot.id && s.market === m.market);
    const text = `${m.korean ? `${m.korean} ` : ''}${m.market}${m.warning ? ' [유의]' : ''}${usedBy >= 0 ? ` (슬롯 ${usedBy + 1} 사용 중)` : ''}`;
    sel.append(V.el('option', { value: m.market, text, disabled: usedBy >= 0 }));
  }
  sel.value = slot.market;
}

function changeMarket(market) {
  const slot = selected();
  const e = engineOf(slot.id);
  if (e?.running) return;
  const r = canChangeMarket(settings, slot.id, market, allStates());
  if (!r.ok) {
    $('market-select').value = slot.market;
    confirmDialog('마켓 변경', [r.error], { cancel: false });
    return;
  }
  if (r.same) return;
  slot.market = market;
  saveSettings();
  manager.sync(settings.slots);
  updateFeedMarkets();
  app.backtest = null;
  app.previewRetryAt = 0;
  V.renderBacktest($('backtest-result'), null);
  renderMarketOptions($('market-search').value);
  renderSelected();
  renderLogSlotOptions();
  renderCopyOptions();
  pumpCandleLoads();
  refreshAccount(true);
}

function updateFeedMarkets() {
  feed?.setMarkets(settings.slots.map((s) => s.market).filter(Boolean));
}

// ---------- 시세 ----------
function onTicker(t) {
  if (!(t.price > 0) || !settings.slots.some((s) => s.market === t.market)) return;
  app.prices[t.market] = t.price;
  app.tickers[t.market] = t;
  manager.onPrice(t.market);
  if (t.market === selected().market) {
    renderIndicators();
    announcePrice();
    if (isBuyDialogOpen()) refreshBuyDialog();
  }
  // 카드는 묶어서(초당 최대 2회) 바뀐 값만 고친다
  scheduleRows();
  if (Date.now() - app.lastAccountAt > 1000) refreshAccount();
  // (Review) 여러 종목 시세가 한꺼번에 오면 첫 건만 반영되고 나머지는 1초 제한에 걸려 '일부 가격 대기'·옛 총평가가 남던 문제: 끝에 한 번 더
  else if (!app.accountTrail) app.accountTrail = setTimeout(() => { app.accountTrail = null; refreshAccount(); }, 1000);
}

// 스크린리더 가격 읽기는 선택 종목만 5초에 1회
function announcePrice() {
  const t = app.tickers[selected().market];
  if (!t || Date.now() - app.lastAriaAt <= 5000) return;
  app.lastAriaAt = Date.now();
  $('price-live').textContent = `${slotName(selected())} ${V.fmtPrice(t.price)}원, ${V.fmtPct(t.changeRate)}`;
}

function onFeedStatus(s, info = {}) {
  const [text, cls] = FEED_TEXT[s] || FEED_TEXT.connecting;
  const chip = $('feed-chip');
  chip.textContent = text;
  chip.className = `chip ${cls}`;
  // 끊긴 이유를 칩에 붙여 원인을 바로 알 수 있게 한다(눌러서 즉시 재연결)
  const why = (s === 'polling' || s === 'offline') && info.reason ? info.reason : '';
  chip.title = why ? `원인: ${why} · 눌러서 다시 연결` : '';
  $('feed-reason').textContent = s === 'offline' && why ? `원인: ${why} — 칩을 누르면 바로 다시 연결합니다` : '';
  if (why) console.warn('[시세]', s, why);
}

// ---------- 캔들(선택 슬롯 미리보기) ----------
function onDataError(e) {
  let wait = 10000;
  if (e && e.status === 418) {
    if (manager.runningCount) manager.stopAll('업비트가 요청을 일시 차단했습니다', 'error');
    showDataNotice('업비트가 요청을 일시 차단했습니다');
    wait = 60000;
  } else if (e && e.status === 429) {
    // 같은 IP(다른 탭·블로그 미리보기·로컬 서버 등)의 요청이 많으면 업비트가 제한한다. 간격을 넓혀 다시 시도
    showDataNotice('업비트 요청 한도(10초당 1회)에 걸림 · 잠시 후 다시 시도');
    wait = 30000;
  } else {
    showDataNotice('시세 연결 실패, 재시도 중');
  }
  app.previewRetryAt = Date.now() + wait;
}

// 정지 종목 포인트용 전략 캔들(결정 M9 변경, spec-board.md)
// 선택 종목 먼저, 나머지는 슬롯 순서로 10.5초 요청 줄에 P2로 "한 건씩" 넣는다(앞 건이 끝나야 다음 건).
// 캐시가 신선하면(다음 캔들 마감 전) 넣지 않으므로 처음 한 바퀴 뒤에는 캔들 마감 때만 다시 받는다.
// 실행 중 종목은 엔진이 P1로 받으므로 여기서 요청하지 않는다(P1이 항상 먼저 나감)
function candlePlan() {
  return planCandleLoads({
    slots: settings.slots,
    selectedId: selected().id,
    isRunning: (s) => !!engineOf(s.id)?.running,
    isValid: (s) => validateParams(s.strategyId, s.params[s.strategyId]).ok,
    unitOf: slotUnit,
    // 받기에 실패한 캔들은 1분 동안 건너뛴다(한 종목 오류가 다른 카드를 막지 않게)
    isFresh: (market, unit) => cache.isFresh(market, unit) || (app.loadFailUntil[`${market}|${unit}`] || 0) > Date.now(),
    isPending: (market, unit) => cache.isPending(unit, market)
  });
}

function pumpCandleLoads() {
  if (app.loadBusy || Date.now() < app.previewRetryAt) return;
  const next = candlePlan()[0];
  if (!next) return;
  app.loadBusy = true;
  delete app.loadFailUntil[next.key];
  cache.get(next.unit, next.market, { priority: 2 }).then((list) => {
    // (Review) 빈 응답·마감 지난 봉뿐이면 15초마다 다시 받지 않고 1분 쉰다(다른 종목 차례를 막지 않게)
    const wait = previewBackoff(list, CANDLE_UNITS[next.unit].ms, Date.now());
    if (wait) app.loadFailUntil[next.key] = Date.now() + wait;
    if (selected().market === next.market) {
      renderIndicators();
      syncDipPriceField();
    }
  }).catch((e) => {
    onDataError(e);
    app.loadFailUntil[next.key] = Date.now() + 60000;
  }).finally(() => {
    app.loadBusy = false;
    scheduleRows();
    // 다음 건은 바로 줄에 넣는다(실제 전송 간격은 요청 줄이 10.5초로 지킨다)
    setTimeout(pumpCandleLoads, 0);
  });
  renderQueueWait();
  scheduleRows();
}

function slotCandles(slot) {
  return cache.peek(slotUnit(slot), slot.market) || [];
}

// 정지 슬롯(또는 판정 전) 미리보기 판정
function previewResult(slot) {
  const sid = slot.strategyId;
  const p = slot.params[sid];
  const candles = slotCandles(slot);
  if (!validateParams(sid, p).ok || !candles.length) return null;
  const now = Date.now();
  return evaluate(sid, { candles, price: app.prices[slot.market], now, position: engineOf(slot.id)?.state.position || null, memo: {}, params: p });
}

function slotResult(slot) {
  const e = engineOf(slot.id);
  if (e?.running && e.lastResult) return e.lastResult;
  return previewResult(slot);
}

function slotPoints(slot) {
  const e = engineOf(slot.id);
  return tradePoints({ slot, result: slotResult(slot), position: e?.state.position || null, candles: slotCandles(slot), now: Date.now() });
}

// ---------- RSI 지수(v2.3, 참고용) ----------
// 이미 받은 일봉 캐시(cache.peek)와 실시간 가격만 쓴다 — 업비트 요청을 새로 만들지 않는다
function slotRsi(slot) {
  if (!slot?.market) return rsiView(null);
  return rsiView(liveRsi(cache.peek(STRATEGY_UNIT, slot.market), app.prices[slot.market], Date.now()));
}

function renderRsi() {
  const box = $('bot-rsi');
  if (!box) return;
  const v = slotRsi(selected());
  V.setText(box.querySelector('.rsi-num'), v.text);
  box.classList.toggle('oversold', v.oversold);
  const badge = box.querySelector('.rsi-badge');
  if (badge.hidden !== !v.oversold) badge.hidden = !v.oversold;
}

// ---------- 지표 표시(선택 슬롯) ----------
function renderIndicators() {
  const slot = selected();
  const e = engineOf(slot.id);
  const r = slotResult(slot);
  syncDipPriceField();
  renderRsi();
  const line = $('indicator-line');
  if (!r) {
    line.textContent = slotCandles(slot).length ? '-' : cache.isPending(slotUnit(slot), slot.market) || e?.refreshing ? '캔들 불러오는 중…' : '-';
    scheduleRows();
    return;
  }
  const i = r.indicators || {};
  const price = app.prices[slot.market];
  if (i.takeProfit) {
    const chg = price > 0 ? ` · 현재 ${V.fmtSignedPct(price / i.entry - 1)}(매수가 대비)` : '';
    line.textContent = `매수가 ${V.fmtPrice(i.entry)} · 익절선 ${V.fmtPrice(i.takeProfit)} · 손절선 ${V.fmtPrice(i.stopLine)}${chg} · ${r.reason}`;
  } else if (i.prevClose) {
    const chg = price > 0 ? ` · 현재 ${V.fmtSignedPct(price / i.prevClose - 1)}` : '';
    line.textContent = `전일 종가 ${V.fmtPrice(i.prevClose)} · 매수가격선 ${V.fmtPrice(i.buyLine)}${chg} · ${r.reason}`;
  } else {
    line.textContent = r.reason;
  }
  scheduleRows();
}

// ---------- 최근 매매(선택 종목, 로그 탭 위쪽) ----------
function renderRecentTrades() {
  const slot = selected();
  const ul = $('recent-trades');
  V.clear(ul);
  const trades = slot.market ? app.logs[app.mode].filter((l) => (l.kind === 'buy' || l.kind === 'sell') && l.market === slot.market).slice(0, 3) : [];
  $('recent-empty').hidden = trades.length > 0;
  for (const l of trades) {
    const buy = l.kind === 'buy';
    ul.append(V.el('li', {}, [
      V.el('span', { class: buy ? 't-buy' : 't-sell', text: buy ? (l.manual ? '▲ 수동 매수' : '▲ 매수') : '▼ 매도' }),
      V.el('span', { text: `${V.fmtPrice(l.price)}원` }),
      V.el('span', { class: 'muted', text: formatKst(l.at, 'datetime') })
    ]));
  }
}

// ---------- 종목 보드(카드) ----------
// 보드 끝 칸 "+ 종목 추가"(카드를 다시 만들어도 맨 끝에 다시 붙인다)
const addItem = $('add-slot-item');

function slotStatus(slot) {
  const e = engineOf(slot.id);
  if (!e) return { text: '정지', cls: '' };
  if (e.running) {
    if (e.state.exitOnly) return { text: '청산 전용', cls: 'warn' };
    return e.state.position ? { text: '보유', cls: 'up' } : { text: '대기', cls: '' };
  }
  if (e.state.error) return { text: '오류', cls: 'down' };
  // v2.2: 정지 + 보유(수동 매수 뒤 시작 안 함 등)는 익절·손절을 감시하지 않는다
  return e.state.position ? { text: '보유 · 감시 안 함', cls: 'warn' } : { text: '정지', cls: 'muted' };
}

// 카드의 매수·매도 포인트 줄(정지 종목도 로드 때 받은 캔들로 계산)
function cardPoint(slot) {
  const e = engineOf(slot.id);
  const running = !!e?.running;
  const points = slotPoints(slot);
  const hasCandles = slotCandles(slot).length > 0;
  // (Review) 받았는데 0개인 캔들(빈 응답)은 '불러오는 중'이 아니라 '캔들 없음'(1분 뒤 다시 받는 동안에도 유지)
  const emptyLoaded = !hasCandles && !!slot.market && Array.isArray(cache.peek(slotUnit(slot), slot.market));
  const hasData = running ? !!e.lastResult || hasCandles : hasCandles || !!e?.state.position;
  const waiting = running && !e.lastResult;
  // 정지 종목인데 아직 캔들이 없으면 로드 예약 중(spec-board: 카드에 "불러오는 중")
  const loading = !running && !hasCandles && !emptyLoaded && !!slot.market && validateParams(slot.strategyId, slot.params[slot.strategyId]).ok;
  const price = app.prices[slot.market];
  return {
    point: cardPointLines({ points, price, waiting, loading, empty: emptyLoaded, hasData }),
    near: hasData ? nearestPoint(points, price) : null
  };
}

function slotRows() {
  const sel = selected();
  return settings.slots.map((slot) => {
    const e = engineOf(slot.id);
    const info = marketInfo(slot.market);
    const t = app.tickers[slot.market];
    const st = slotStatus(slot);
    const pt = cardPoint(slot);
    const badges = [];
    if (app.mode === 'live' && slot.market && !serverAllows(slot)) badges.push({ text: '서버 미허용', cls: 'live' });
    if (info.warning) badges.push({ text: '유의', cls: 'warn' });
    const pos = e?.state.position;
    const holding = holdingView(pos, t?.price, slot.market);
    const pnlText = holding?.aria || '';
    // 포인트 도달 알림은 슬롯마다 한 번만(가격이 오가도 반복하지 않음)
    if (pt.near?.hit) {
      // 추가 매수로 평단이 바뀌면 다시 알린다
      const key = `${pt.near.kind}|${pt.near.label}|${pos ? `${pos.enteredAt}|${pos.buys || 1}` : ''}`;
      if (app.hitAnnounced[slot.id] !== key) {
        app.hitAnnounced[slot.id] = key;
        announce(`${slotName(slot)} ${pt.near.label} 도달`);
      }
    }
    const valid = slotValid(slot);
    const allowed = serverAllows(slot);
    const priceText = t?.price > 0 ? `, ${V.fmtPrice(t.price)}원 ${V.fmtPct(t.changeRate)}` : '';
    const buyAv = buyAvailability(slot);
    const rsi = slotRsi(slot);
    return {
      id: slot.id,
      name: info.korean || '',
      code: slot.market ? coinOf(slot.market) : '마켓 없음',
      price: t?.price,
      changeRate: t?.changeRate,
      volumeText: t ? `거래대금 ${V.fmtBigKrw(t.accTradePrice24h)}` : '',
      rsi,
      status: st.text,
      statusCls: st.cls,
      point: pt.point,
      holding,
      badges,
      running: !!e?.running,
      selected: slot.id === sel.id,
      toggleDisabled: !e?.running && (app.starting || !valid || !allowed),
      toggleTitle: !allowed ? '서버 허용 마켓이 아닙니다' : !valid ? '설정 오류를 먼저 고치세요' : '',
      buyLabel: pos ? '추가매수' : '바로매수',
      buyDisabled: !buyAv.ok,
      buyTitle: buyAv.ok ? '' : buyAv.reason,
      ariaLabel: `${slotName(slot)}${priceText}, ${rsi.label}, ${st.text}${pnlText}, ${pt.point.text}${slot.id === sel.id ? ', 선택됨' : ''}`
    };
  });
}

function renderRows() {
  renderBoard($('slot-list'), slotRows(), { onSelect: selectSlot, onToggle: toggleSlot, onBuy: openBuy, tail: addItem });
  $('slot-count').textContent = `(${settings.slots.length}/${MAX_SLOTS})`;
  $('add-slot-btn').disabled = settings.slots.length >= MAX_SLOTS;
}

// 슬롯 행 갱신은 묶어서 초당 최대 2회
function scheduleRows() {
  if (app.rowsPending) return;
  app.rowsPending = true;
  const wait = Math.max(0, 500 - (Date.now() - app.lastRowsAt));
  setTimeout(() => {
    requestAnimationFrame(() => {
      app.rowsPending = false;
      app.lastRowsAt = Date.now();
      renderRows();
    });
  }, wait);
}

function selectSlot(id) {
  if (id === settings.selectedSlotId) return;
  settings.selectedSlotId = id;
  saveSettings();
  app.backtest = null;
  app.previewRetryAt = 0;
  V.renderBacktest($('backtest-result'), null);
  $('backtest-error').textContent = '';
  renderSelected();
  renderRows();
  renderRecentTrades();
  // 아직 캔들이 없으면 선택 종목이 다음 차례가 된다(P2, 한 건씩)
  pumpCandleLoads();
}

async function toggleSlot(id) {
  const e = engineOf(id);
  if (!e) return;
  if (e.running) {
    manager.stop(id, '사용자 정지');
    return;
  }
  if (id !== settings.selectedSlotId) selectSlot(id);
  await startSlot(id);
}

async function addSlotAction() {
  const r = addSlot(settings);
  if (!r.ok) {
    await confirmDialog('종목 추가', [r.error], { cancel: false });
    return;
  }
  saveSettings();
  manager.sync(settings.slots);
  updateFeedMarkets();
  renderLogSlotOptions();
  settings.selectedSlotId = null;
  selectSlot(r.slot.id);
  renderCopyOptions();
  renderRows();
  // 새 슬롯 행으로 포커스
  requestAnimationFrame(() => document.querySelector(`#slot-list li[data-id="${r.slot.id}"] .card-main`)?.focus());
}

async function removeSlotAction() {
  const slot = selected();
  const states = allStates();
  const r0 = removeSlot({ ...settings, slots: [...settings.slots] }, slot.id, states);
  if (!r0.ok) {
    await confirmDialog('종목 삭제', [r0.error], { cancel: false });
    return;
  }
  const wasRunning = !!engineOf(slot.id)?.running;
  const ok = await confirmDialog('종목 삭제', [`${slotName(slot)} ${slot.market} 슬롯을 삭제합니다.${wasRunning ? ' 실행 중(대기)이라 먼저 정지합니다.' : ''} 이 슬롯의 로그는 남습니다.`], { okLabel: '삭제', danger: true });
  if (!ok) return;
  if (engineOf(slot.id)?.running) manager.stop(slot.id, '종목 삭제로 정지');
  const r = removeSlot(settings, slot.id, allStates());
  if (!r.ok) return;
  manager.forget(slot.id);
  // 다른 모드의 저장 상태도 지운다(두 모드 모두 미보유일 때만 삭제됨)
  const other = app.mode === 'paper' ? 'live' : 'paper';
  const ob = store.get(botKey(other));
  if (ob?.slots?.[slot.id]) {
    delete ob.slots[slot.id];
    store.set(botKey(other), ob);
  }
  saveSettings();
  manager.sync(settings.slots);
  updateFeedMarkets();
  renderLogSlotOptions();
  renderCopyOptions();
  renderSelected();
  renderRows();
  refreshAccount();
  pumpCandleLoads();
  requestAnimationFrame(() => document.querySelector(`#slot-list li[data-id="${r.nextId}"] .card-main`)?.focus());
}

function renderCopyOptions() {
  const sel = $('copy-from');
  const cur = selected();
  V.clear(sel);
  const others = settings.slots.filter((s) => s.id !== cur.id);
  sel.append(V.el('option', { value: '', text: others.length ? '다른 종목 설정 복사…' : '복사할 다른 종목 없음' }));
  for (const s of others) sel.append(V.el('option', { value: s.id, text: `${slotName(s)} ${s.market}` }));
  $('copy-slot-btn').disabled = !others.length;
}

async function copyFromAction() {
  const from = settings.slots.find((s) => s.id === $('copy-from').value);
  const to = selected();
  if (!from || engineOf(to.id)?.running) return;
  const ok = await confirmDialog('설정 복사', [`${slotName(from)}의 조정 매수 값·투자금·안전장치를 ${slotName(to)} 슬롯에 덮어씁니다(마켓은 그대로).`], { okLabel: '복사' });
  if (!ok) return;
  copySlotSettings(from, to);
  saveSettings();
  manager.sync(settings.slots);
  renderSelected();
  onStrategyChanged();
}

// ---------- 선택 슬롯 편집 폼 ----------
function parseNum(v) {
  const s = String(v).replace(/,/g, '').trim();
  if (s === '') return NaN;
  return Number(s);
}

function renderSelectedHeader() {
  const slot = selected();
  const info = marketInfo(slot.market);
  const name = `${info.korean ? `${info.korean} ` : ''}${slot.market || '마켓 없음'}`;
  $('recent-name').textContent = name;
  $('slot-edit-name').textContent = name;
  $('bt-slot-name').textContent = name;
}

// 선택 슬롯이 바뀌면 시세 카드·편집 폼·상세를 그 종목으로
function renderSelected() {
  const slot = selected();
  renderSelectedHeader();
  renderMarketOptions($('market-search').value);
  renderStrategy();
  fillForm();
  renderCopyOptions();
  renderIndicators();
  renderRecentTrades();
  renderStatus();
  refreshAccount();
  if (app.logSlot !== 'all' && app.logSlot !== slot.id) renderLogs();
}

function fillForm() {
  const slot = selected();
  const inv = slot.invest;
  document.querySelectorAll('input[name="invest-type"]').forEach((r) => { r.checked = r.value === inv.type; });
  $('invest-amount').value = String(inv.amount);
  $('invest-ratio').value = String(inv.ratio);
  const s = slot.safety;
  $('max-order-paper').value = String(s.maxOrderPaper);
  $('max-order-live').value = String(s.maxOrderLive);
  $('sl-on').checked = !!s.stopLoss.on;
  $('sl-pct').value = String(s.stopLoss.pct);
  $('tp-on').checked = !!s.takeProfit.on;
  $('tp-pct').value = String(s.takeProfit.pct);
  validateForm();
}

const PARAM_SHORT = { dropPct: '매수 하락(%)', risePct: '익절(%)', stopPct: '손절(%)' };

function renderStrategy() {
  const slot = selected();
  const sid = slot.strategyId;
  // 한 줄 요약만 보이고, 자세한 설명은 마우스를 올리면 보인다
  $('strategy-desc').textContent = STRATEGIES[sid].summary;
  $('strategy-desc').title = STRATEGIES[sid].desc;
  const box = $('params');
  V.clear(box);
  const p = slot.params[sid];
  for (const spec of PARAM_SPECS[sid]) {
    const id = `param-${spec.key}`;
    const input = V.el('input', { class: 'input', id, inputmode: 'decimal', value: String(p[spec.key]) });
    input.addEventListener('input', () => {
      p[spec.key] = parseNum(input.value);
      onSlotEdited();
      renderIndicators();
      if (spec.key === 'dropPct') syncDipPriceField();
    });
    // (v2.3) 컴팩트: 짧은 이름 + 범위는 작게, 2열(넓으면 4열) 격자
    input.title = `${spec.label} ${spec.min}~${spec.max}`;
    box.append(V.el('label', { class: 'field', for: id }, [
      V.el('span', { class: 'field-label' }, [
        V.el('span', { text: PARAM_SHORT[spec.key] || spec.label }),
        V.el('span', { class: 'range', text: ` ${spec.min}~${spec.max}` })
      ]),
      input
    ]));
    if (spec.key === 'dropPct') box.append(buildDipPriceField(p, input));
  }
  // 매수가 안내·오류는 격자 아래 한 줄로
  box.append(V.el('p', { class: 'muted small dip-hint', id: 'dip-price-hint' }), V.el('p', { class: 'error small', id: 'dip-price-error', role: 'alert' }));
  validateForm();
  syncDipPriceField();
}

// ---------- 조정 매수 매수가(원) 칸(v2.2) ----------
// 하락폭(%)과 양방향 연동. 저장은 하락폭만(결정 T1), 기준은 이미 받은 일봉의 전일 종가(새 요청 없음)
function dipBase(slot) {
  const e = engineOf(slot.id);
  const pc = e?.running ? e.lastResult?.indicators?.prevClose : 0;
  return pc || dipPrevClose(slotCandles(slot), Date.now());
}

function buildDipPriceField(p, dropInput) {
  const input = V.el('input', { class: 'input', id: 'param-buyPrice', inputmode: 'decimal', autocomplete: 'off', 'aria-describedby': 'dip-price-hint dip-price-error' });
  input.addEventListener('input', () => {
    const err = $('dip-price-error');
    const slot = selected();
    const r = dipPriceCheck(dipBase(slot), parseNum(input.value));
    if (!r.ok) {
      // 잘못된 값이면 하락폭은 마지막 유효값 그대로 둔다
      err.textContent = r.error;
      input.setAttribute('aria-invalid', 'true');
      syncDipPriceField();
      return;
    }
    err.textContent = '';
    input.setAttribute('aria-invalid', 'false');
    p.dropPct = r.dropPct;
    // input 이벤트를 다시 보내지 않으므로 연동이 되돌아오지 않는다
    dropInput.value = String(r.dropPct);
    onSlotEdited();
    renderIndicators();
  });
  // 포커스가 빠지면 실제 매수선(호가 내림)으로 바꿔 보여 준다
  input.addEventListener('blur', () => syncDipPriceField(true));
  return V.el('div', { class: 'field', id: 'dip-price-field' }, [
    V.el('label', { class: 'field-label', for: 'param-buyPrice', id: 'dip-price-label', title: '하락폭과 연동', text: '매수가(원)' }),
    input
  ]);
}

function dropValid(v) {
  return validateParams('dip', { ...STRATEGIES.dip.defaults, dropPct: v }).ok;
}

/** 매수가 칸을 하락폭·전일 종가에 맞춘다. force=false면 입력 중(포커스)인 값은 덮어쓰지 않는다 */
function syncDipPriceField(force = false) {
  const input = $('param-buyPrice');
  if (!input) return;
  const slot = selected();
  const p = slot.params.dip;
  const e = engineOf(slot.id);
  const hint = $('dip-price-hint');
  const err = $('dip-price-error');
  const focused = document.activeElement === input;
  const pc = dipBase(slot);
  if (!(pc > 0)) {
    const loaded = !!slot.market && Array.isArray(cache.peek(slotUnit(slot), slot.market));
    input.disabled = true;
    input.value = '';
    input.placeholder = !slot.market ? '마켓 없음' : loaded ? '캔들 없음' : '불러오는 중…';
    V.setText(hint, loaded ? '일봉이 없어 매수가를 계산할 수 없습니다. 하락폭(%)으로 정하세요.' : '전일 종가를 불러오는 중… 하락폭(%)은 바로 입력할 수 있습니다.');
    err.textContent = '';
    return;
  }
  input.disabled = false;
  input.placeholder = '';
  const ok = dropValid(p.dropPct);
  const line = ok ? dipPriceFromDrop(pc, p.dropPct) : 0;
  if (!focused || force) {
    input.value = line > 0 ? V.fmtPrice(line) : '';
    err.textContent = '';
    input.setAttribute('aria-invalid', 'false');
  }
  let text;
  if (e?.state.position) {
    text = '보유 중 — 익절·손절 대기(매수선 미사용)';
  } else {
    const lineText = line > 0 ? ` · 실제 매수선 ${V.fmtPrice(line)}원` : ' · 하락폭을 먼저 고치세요';
    text = `기준: 전일 종가 ${V.fmtPrice(pc)}원(업비트 일봉, KST 09:00)${lineText}. 내일은 전일 종가가 바뀌어 매수가도 바뀝니다. 저장되는 값은 하락폭(%)입니다.`;
    if (e?.running) text = `오늘 매수선(읽기 전용)${lineText}`;
  }
  if (hint.textContent !== text) hint.textContent = text;
}

// 편집 값 저장 + 정지 엔진 설정 갱신(실행 중 슬롯은 폼이 잠겨 있다)
function onSlotEdited() {
  saveSettings();
  if (!selEngine()?.running) manager.sync(settings.slots);
  validateForm();
  scheduleRows();
}

function onStrategyChanged() {
  app.backtest = null;
  app.previewRetryAt = 0;
  V.renderBacktest($('backtest-result'), null);
  renderIndicators();
  pumpCandleLoads();
  scheduleRows();
}

function setErrors(el, errors) {
  el.textContent = errors.join(' · ');
}

function validateForm() {
  const slot = selected();
  const d = validateSlotDetailed(slot, settings.slots);
  app.errors.market = d.market;
  app.errors.params = d.params;
  app.errors.invest = d.invest;
  app.errors.safety = d.safety;
  setErrors($('market-error'), d.market);
  setErrors($('param-error'), d.params);
  for (const spec of PARAM_SPECS[slot.strategyId]) {
    const input = $(`param-${spec.key}`);
    if (input) input.setAttribute('aria-invalid', String(d.params.some((e) => e.startsWith(spec.label))));
  }
  setErrors($('invest-error'), d.invest);
  $('invest-amount').setAttribute('aria-invalid', String(slot.invest.type === 'fixed' && d.invest.length > 0));
  $('invest-ratio').setAttribute('aria-invalid', String(slot.invest.type === 'ratio' && d.invest.length > 0));
  setErrors($('safety-error'), d.safety);
  app.errors.account = validateAccount(settings);
  setErrors($('account-error'), app.errors.account);
  renderServerNotes();
  updateButtons();
  return formValid();
}

const formValid = () => Object.values(app.errors).every((x) => !x.length);

function initForms() {
  document.querySelectorAll('input[name="invest-type"]').forEach((r) => {
    r.addEventListener('change', () => {
      if (r.checked) selected().invest.type = r.value;
      onSlotEdited();
    });
  });
  $('invest-amount').addEventListener('input', (e) => { selected().invest.amount = parseNum(e.target.value); onSlotEdited(); });
  $('invest-ratio').addEventListener('input', (e) => { selected().invest.ratio = parseNum(e.target.value); onSlotEdited(); });

  const bindSlotNum = (id, set) => $(id).addEventListener('input', (e) => { set(selected().safety, parseNum(e.target.value)); onSlotEdited(); renderIndicators(); });
  bindSlotNum('max-order-paper', (s, v) => { s.maxOrderPaper = v; });
  bindSlotNum('max-order-live', (s, v) => { s.maxOrderLive = v; });
  bindSlotNum('sl-pct', (s, v) => { s.stopLoss.pct = v; });
  bindSlotNum('tp-pct', (s, v) => { s.takeProfit.pct = v; });
  $('sl-on').addEventListener('change', (e) => { selected().safety.stopLoss.on = e.target.checked; onSlotEdited(); renderIndicators(); });
  $('tp-on').addEventListener('change', (e) => { selected().safety.takeProfit.on = e.target.checked; onSlotEdited(); renderIndicators(); });

  // 계좌 설정(설정 탭)
  const acc = settings.account;
  const bindAcc = (id, get, set) => {
    const input = $(id);
    input.value = String(get());
    input.addEventListener('input', () => { set(parseNum(input.value)); saveSettings(); validateForm(); refreshAccount(); });
  };
  bindAcc('daily-max', () => acc.dailyMaxOrders, (v) => { acc.dailyMaxOrders = v; });
  bindAcc('dl-pct', () => acc.dailyLossLimit.pct, (v) => { acc.dailyLossLimit.pct = v; });
  bindAcc('slippage', () => settings.slippage, (v) => {
    settings.slippage = v;
    if (manager?.broker.kind === 'paper' && v >= 0 && v <= 0.5) manager.broker.slippage = v / 100;
  });
  $('dl-on').checked = !!acc.dailyLossLimit.on;
  $('dl-on').addEventListener('change', (e) => { acc.dailyLossLimit.on = e.target.checked; saveSettings(); validateForm(); });

  $('market-search').addEventListener('input', (e) => renderMarketOptions(e.target.value));
  $('market-select').addEventListener('change', (e) => changeMarket(e.target.value));
  $('copy-slot-btn').addEventListener('click', copyFromAction);
  $('add-slot-btn').addEventListener('click', addSlotAction);
  $('remove-slot-btn').addEventListener('click', removeSlotAction);
}

// ---------- 봇 상태·버튼(선택 슬롯 + 전체) ----------
function renderStatus() {
  const e = selEngine();
  if (!e) return;
  const st = e.status;
  let text = st === 'error' ? `오류 · ${e.state.error}` : STATUS_TEXT[st];
  if (e.running && e.state.exitOnly) text = '실행 중 · 청산 전용(신규 매수 안 함)';
  if (st === 'stopped' && e.state.position) text = '정지 · 보유 중(익절·손절 감시 안 함)';
  const el = $('bot-status');
  el.textContent = text;
  el.className = st === 'error' ? 'down' : st === 'holding' ? 'up' : '';
  renderNextEval();
  renderQueueWait();
  updateButtons();
}

function renderNextEval() {
  const e = selEngine();
  const el = $('next-eval');
  if (!e?.running || !e.nextEvalAt) { el.textContent = ''; return; }
  el.textContent = `실시간 판정 · 일봉 갱신 ${formatKst(e.nextEvalAt, 'datetime')}`;
}

// 선택 슬롯의 캔들이 요청 줄에서 기다리는 중이면 순번·예상 대기를 보여 준다
function renderQueueWait() {
  const slot = selected();
  const el = $('queue-wait');
  if (!slot.market) { el.textContent = ''; return; }
  const unit = slotUnit(slot);
  if (!cache.isPending(unit, slot.market)) { el.textContent = ''; return; }
  const q = client.queueInfo(candleKey(unit, slot.market));
  const e = selEngine();
  const what = e?.running ? '판정 대기' : '캔들 요청 대기 중';
  el.textContent = q.position > 0 ? `${what}(앞에 ${q.position}건, 약 ${Math.ceil(q.etaMs / 1000)}초)` : `${what}(곧 받음)`;
}

function updateButtons() {
  if (!manager) return;
  const slot = selected();
  const e = selEngine();
  const running = !!e?.running;
  const anyRunning = manager.runningCount > 0;
  $('bot-config').disabled = running;
  $('start-btn').disabled = running || app.starting || !formValid() || !serverAllows(slot);
  $('stop-btn').disabled = !running;
  $('sell-all-btn').disabled = !e?.state.position;
  const buyBtn = $('buy-now-btn');
  const av = buyAvailability(slot);
  buyBtn.textContent = e?.state.position ? '추가매수' : '바로매수';
  buyBtn.disabled = !av.ok;
  buyBtn.title = av.ok ? '' : av.reason;
  $('buy-now-note').textContent = av.ok || av.quiet ? '' : `매수 불가: ${av.reason}`;
  $('remove-slot-btn').disabled = !!e?.state.position || settings.slots.length <= 1;
  $('reset-paper-btn').disabled = anyRunning;
  $('start-all-btn').disabled = app.starting || !settings.slots.some((s) => !engineOf(s.id)?.running);
  $('stop-all-btn').disabled = !anyRunning;
  $('liquidate-btn').disabled = !settings.slots.some((s) => engineOf(s.id)?.state.position);
}

function renderServerNotes() {
  const slot = selected();
  const note = $('slot-server-note');
  const warn = $('live-max-warning');
  const s = monitor?.state || {};
  note.textContent = app.mode === 'live' && slot.market && !serverAllows(slot)
    ? `서버 미허용 — server/.env의 ALLOWED_MARKETS에 ${slot.market} 추가 후 서버 재시작`
    : '';
  warn.textContent = s.reachable && s.maxOrderKrw > 0 && slot.safety.maxOrderLive > s.maxOrderKrw
    ? `실거래 1회 최대 주문금액이 서버 한도(${V.fmtKrw(s.maxOrderKrw)})보다 큽니다 — 서버가 주문을 거부합니다`
    : '';
  $('server-daily-note').textContent = s.reachable && s.dailyMaxOrders
    ? `로컬 서버에도 하루 매수 ${s.dailyMaxOrders}회(전 마켓 합산) 제한이 따로 있습니다.`
    : '';
}

// ---------- 계좌 ----------
async function refreshAccount(fetchLive = false) {
  if (!manager) return;
  app.lastAccountAt = Date.now();
  let balance = null;
  let note = '';
  if (app.mode === 'paper') {
    balance = await manager.broker.getBalance();
  } else {
    if (fetchLive || !app.liveBalance) {
      try {
        app.liveBalance = await manager.broker.getBalance();
      } catch (e) {
        note = `잔고 조회 실패: ${e.message}`;
      }
    }
    balance = app.liveBalance;
  }
  app.lastBalance = balance;
  const sum = manager.summary(app.prices, balance);
  if (!note) {
    if (app.mode === 'live') note = '서버 잔고 기준(총자산은 KRW + 슬롯 종목만 합산). 총매입·총평가는 봇이 산 수량만(매입은 수수료 포함). 봇은 각 슬롯이 산 수량만 매도합니다.';
    else note = `총매입·총평가는 봇이 산 수량만(매입은 수수료 포함).${sum.othersAtAvg ? ' 슬롯에 없는 보유 코인은 평균 매수가로 총자산에 넣었습니다.' : ''}`;
  }
  renderAccountSummary($('account-summary'), {
    ...sum,
    dailyCount: manager.limits.count,
    dailyMax: settings.account.dailyMaxOrders,
    running: manager.runningCount,
    slotCount: settings.slots.length,
    note
  });
  renderHaltBand();
  const slot = selected();
  const e = selEngine();
  const coin = slot.market ? coinOf(slot.market) : '';
  renderSlotHolding($('account'), {
    coin,
    market: slot.market,
    position: e?.state.position || null,
    price: app.prices[slot.market],
    realized: e?.state.realizedPnl || 0,
    accountQty: balance ? balance.coins?.[coin]?.qty || 0 : null,
    mode: app.mode
  });
  updateButtons();
}

function renderHaltBand() {
  const band = $('halt-band');
  const h = manager?.limits.halted;
  band.hidden = !h;
  band.textContent = h ? `오늘 신규 매수 중단 — ${h.reason} · 보유 종목은 청산만 계속(KST 자정에 해제)` : '';
}

// ---------- 매니저 ----------
function makeBroker(mode) {
  if (mode === 'paper') {
    return new PaperBroker({
      load: () => store.get('paper'),
      save: (acc) => store.set('paper', acc),
      getPrice: (m) => app.prices[m],
      slippage: (settings.slippage || 0) / 100,
      initialKrw: PAPER_INITIAL
    });
  }
  return new LiveBroker({ baseUrl: serverBase() || '', getToken: () => app.liveToken, botId: 'upbitbot' });
}

function makeManager(mode) {
  const m = new BotManager({
    mode,
    broker: makeBroker(mode),
    getCandles: (unit, market, opts) => cache.get(unit, market, opts),
    getPrice: (mk) => app.prices[mk],
    load: () => store.get(botKey(mode)),
    save: (d) => store.set(botKey(mode), d),
    getAccountSettings: () => settings.account,
    allowPartial: false // 결정 M2: 잔고가 설정 금액보다 적으면 사지 않음
  });
  m.addEventListener('log', (ev) => addLog(ev.detail));
  m.addEventListener('status', (ev) => {
    if (ev.detail.slotId === selected().id) {
      renderStatus();
      renderIndicators();
    }
    updateButtons();
    scheduleRows();
    refreshAccount();
  });
  m.addEventListener('fill', () => refreshAccount(true));
  m.addEventListener('evaluate', (ev) => {
    if (ev.detail.slotId === selected().id) renderIndicators();
    scheduleRows();
  });
  m.addEventListener('halt', (ev) => {
    renderHaltBand();
    notifier?.onHalt({ mode, reason: ev.detail.reason });
    announce(`계좌 일일 한도 도달 — 신규 매수 중단: ${ev.detail.reason}`);
  });
  m.addEventListener('dataerror', (ev) => {
    const e = ev.detail.error;
    if (e?.status === 418) showDataNotice('업비트가 요청을 일시 차단했습니다');
    else if (e?.status === 429) showDataNotice('업비트 요청 한도(10초당 1회)에 걸림 · 잠시 후 다시 시도');
  });
  m.sync(settings.slots);
  // 이전 실행 상태는 정지 상태로 복원하고, 사용자가 "재개"를 눌러야 다시 시작
  app.restored = m.restored.filter((id) => settings.slots.some((s) => s.id === id));
  renderRestoreBanner();
  return m;
}

// v2.3 전략 정리 배너: 더 이상 제공하지 않는 전략을 쓰던 슬롯을 조정 매수로 바꿨다는 알림(닫을 때까지 유지)
function renderStrategyBanner() {
  const items = store.get(STRATEGY_NOTICE_KEY)?.items || [];
  $('strategy-banner').hidden = !items.length;
  $('strategy-list').textContent = items.map((it) => {
    const ko = it.market ? marketInfo(it.market).korean : '';
    const name = it.market ? (ko ? `${ko}(${it.market})` : it.market) : '마켓 없음';
    return `${name} ${it.fromName || it.from}`;
  }).join(', ');
}

function renderRestoreBanner() {
  const list = app.restored || [];
  $('restore-banner').hidden = !list.length;
  $('restore-list').textContent = list.map((id) => {
    const s = settings.slots.find((x) => x.id === id);
    if (!s) return id;
    const ko = marketInfo(s.market).korean;
    return ko ? `${ko}(${s.market})` : s.market;
  }).join(', ');
}

function slotSummaryLine(slot) {
  const sid = slot.strategyId;
  const p = slot.params[sid];
  const paramText = PARAM_SPECS[sid].map((s) => `${s.label} ${p[s.key]}`).join(', ');
  const max = app.mode === 'live' ? slot.safety.maxOrderLive : slot.safety.maxOrderPaper;
  const inv = slot.invest;
  return `${slotName(slot)} ${slot.market} · ${STRATEGIES[sid].name}(${paramText}) · ${inv.type === 'fixed' ? V.fmtKrw(inv.amount) : `KRW 잔고의 ${inv.ratio}%`} · 1회 최대 ${max > 0 ? V.fmtKrw(max) : '제한 없음'}`;
}

function modeLine() {
  return `모드: ${app.mode === 'live' ? `실거래${monitor.state.dryRun ? ' (서버 DRY-RUN)' : ' — 실제 주문'}` : '모의투자'} · 하루 주문 ${settings.account.dailyMaxOrders}회(전 종목 합산)`;
}

/** 보유 중인 슬롯을 시작하면 바로 매도되는지 경고(v2.3, 이전된 슬롯 등) */
function startWarning(slot) {
  return startSellWarning({ position: engineOf(slot.id)?.state.position || null, price: app.prices[slot.market], params: slot.params.dip, safety: slot.safety });
}

async function startSlot(id) {
  const slot = settings.slots.find((s) => s.id === id);
  if (!slot || app.starting) return;
  if (!validateForm() && id === selected().id) return;
  if (!slotValid(slot)) {
    await confirmDialog('종목 시작', ['설정 오류를 먼저 고치세요: ' + validateSlot(slot, settings.slots).join(', ')], { cancel: false });
    return;
  }
  if (app.errors.account.length) {
    await confirmDialog('종목 시작', ['설정 탭의 계좌 한도 값을 먼저 고치세요.'], { cancel: false });
    return;
  }
  if (!serverAllows(slot)) {
    await confirmDialog('종목 시작', [`서버 미허용 — server/.env의 ALLOWED_MARKETS에 ${slot.market} 추가 후 서버 재시작`], { cancel: false });
    return;
  }
  const lines = [slotSummaryLine(slot), modeLine()];
  if (marketInfo(slot.market).warning) lines.unshift('⚠ 이 마켓은 투자 유의 종목입니다.');
  if (!app.prices[slot.market]) lines.push('아직 현재가를 받지 못했습니다. 가격이 들어오면 판정합니다.');
  const sellWarn = startWarning(slot);
  if (sellWarn) lines.push(sellWarn);
  if (app.mode === 'live') lines.push('실제 자산으로 주문이 나갈 수 있습니다. 시작할까요?');
  const ok = await confirmDialog(app.mode === 'live' ? '실거래 종목 시작' : '종목 시작', lines, { okLabel: '시작', danger: app.mode === 'live' });
  if (!ok) return;
  await runStarts([id]);
}

// 여러 슬롯 시작(진행 표시). 캔들은 요청 줄에서 차례로 받는다
async function runStarts(ids) {
  app.restored = (app.restored || []).filter((x) => !ids.includes(x));
  renderRestoreBanner();
  app.starting = true;
  updateButtons();
  scheduleRows();
  const prog = $('start-progress');
  let cur = null;
  const timer = setInterval(() => showProgress(), 500);
  let done = 0;
  const showProgress = () => {
    if (!cur) return;
    const s = settings.slots.find((x) => x.id === cur);
    const q = s ? client.queueInfo(candleKey(slotUnit(s), s.market)) : { etaMs: 0 };
    const eta = Math.ceil((q.position >= 0 ? q.etaMs : 0) / 1000 + (ids.length - done - 1) * ORIGIN_INTERVAL_MS / 1000);
    prog.textContent = `${done + 1}/${ids.length} 시작 중(캔들 대기 약 ${eta}초)`;
  };
  const results = await manager.startAll(ids, (i, n, id) => {
    done = i;
    cur = id;
    showProgress();
  });
  clearInterval(timer);
  app.starting = false;
  const fails = results.filter((r) => !r.ok);
  prog.textContent = fails.length
    ? `${results.length - fails.length}/${results.length} 시작 · 실패: ${fails.map((f) => `${slotName(settings.slots.find((s) => s.id === f.id) || { market: f.id })} — ${f.error}`).join(' / ')}`
    : results.length > 1 ? `${results.length}개 종목 시작` : '';
  renderStatus();
  scheduleRows();
  refreshAccount();
}

async function startAllAction() {
  const stopped = settings.slots.filter((s) => !engineOf(s.id)?.running);
  const invalid = stopped.filter((s) => !slotValid(s));
  const disallowed = stopped.filter((s) => slotValid(s) && !serverAllows(s));
  const halt = manager.limits.halted;
  const blocked = halt ? stopped.filter((s) => !engineOf(s.id)?.state.position) : [];
  const ok = stopped.filter((s) => slotValid(s) && serverAllows(s) && !blocked.includes(s));
  if (app.errors.account.length) {
    await confirmDialog('전체 시작', ['설정 탭의 계좌 한도 값을 먼저 고치세요.'], { cancel: false });
    return;
  }
  if (!ok.length) {
    const why = [];
    if (invalid.length) why.push(`설정 오류: ${invalid.map(slotName).join(', ')}`);
    if (disallowed.length) why.push(`서버 미허용: ${disallowed.map((s) => s.market).join(', ')}`);
    if (blocked.length) why.push(`오늘 신규 매수 중단(${halt.reason})`);
    await confirmDialog('전체 시작', ['시작할 수 있는 종목이 없습니다.', ...why], { cancel: false });
    return;
  }
  const lines = ok.map(slotSummaryLine);
  for (const s of ok) {
    const w = startWarning(s);
    if (w) lines.push(`${slotName(s)}: ${w}`);
  }
  lines.push(modeLine());
  if (disallowed.length) lines.push(`⚠ 서버 미허용(시작 안 함): ${disallowed.map((s) => s.market).join(', ')} — server/.env의 ALLOWED_MARKETS에 추가 후 서버 재시작`);
  if (invalid.length) lines.push(`⚠ 설정 오류(시작 안 함): ${invalid.map(slotName).join(', ')}`);
  if (blocked.length) lines.push(`⚠ 오늘 신규 매수 중단으로 미보유 종목은 시작 안 함: ${blocked.map(slotName).join(', ')}`);
  lines.push(`캔들을 10.5초에 1건씩 받아 모두 시작까지 약 ${Math.ceil(ok.length * ORIGIN_INTERVAL_MS / 1000)}초 걸릴 수 있습니다.`);
  if (app.mode === 'live') lines.push('실제 자산으로 주문이 나갈 수 있습니다. 시작할까요?');
  const label = disallowed.length || invalid.length || blocked.length ? '가능한 종목만 시작' : `${ok.length}개 시작`;
  const yes = await confirmDialog(app.mode === 'live' ? '실거래 전체 시작' : '전체 시작', lines, { okLabel: label, danger: app.mode === 'live' });
  if (!yes) return;
  await runStarts(ok.map((s) => s.id));
}

async function resumeAction() {
  const ids = (app.restored || []).filter((id) => {
    const s = settings.slots.find((x) => x.id === id);
    return s && slotValid(s) && serverAllows(s) && !engineOf(id)?.running;
  });
  if (!ids.length) {
    app.restored = [];
    renderRestoreBanner();
    return;
  }
  const lines = ids.map((id) => slotSummaryLine(settings.slots.find((s) => s.id === id)));
  for (const id of ids) {
    const s = settings.slots.find((x) => x.id === id);
    const w = startWarning(s);
    if (w) lines.push(`${slotName(s)}: ${w}`);
  }
  lines.push(modeLine());
  if (app.mode === 'live') lines.push('실제 자산으로 주문이 나갈 수 있습니다. 재개할까요?');
  const yes = await confirmDialog('실행 재개', lines, { okLabel: '재개', danger: app.mode === 'live' });
  if (!yes) return;
  await runStarts(ids);
}

async function sellSelected() {
  const slot = selected();
  const e = selEngine();
  const pos = e?.state.position;
  if (!pos) return;
  const posMarket = pos.market || slot.market;
  const ok = await confirmDialog('보유분 시장가 매도', [
    `${posMarket} ${V.fmtQty(pos.qty)} ${coinOf(posMarket)}를 시장가로 매도합니다.`,
    app.mode === 'live' ? '실거래 모드입니다. 실제 주문이 나갈 수 있습니다.' : '모의 계좌에서 매도합니다.'
  ], { okLabel: '매도', danger: true });
  if (!ok) return;
  if (!e.running) manager.sync(settings.slots);
  await e.sellPosition();
  renderStatus();
}

// ---------- 지금 매수 / 추가 매수(v2.2) ----------
/** 매수 버튼을 켤 수 있는지. quiet: 안내 문구 없이 끄기만(마켓 없음) */
function buyAvailability(slot) {
  if (!manager || !slot?.market) return { ok: false, reason: '마켓 없음', quiet: true };
  if (!(app.prices[slot.market] > 0)) return { ok: false, reason: '현재가 대기' };
  const e = engineOf(slot.id);
  if (manager.limits.halted || (e?.running && e.state.exitOnly)) return { ok: false, reason: '오늘 계좌 한도로 신규 매수 중단' };
  if (app.mode === 'live') {
    if (!monitor?.state?.reachable) return { ok: false, reason: '로컬 서버 연결 안 됨' };
    if (!app.liveToken) return { ok: false, reason: '로컬 토큰 없음' };
    if (!serverAllows(slot)) return { ok: false, reason: '서버 허용 마켓이 아닙니다' };
  }
  if (app.buying) return { ok: false, reason: '매수 처리 중' };
  return { ok: true };
}

const STRATEGY_EXIT_NOTE = '조정 매수: 새 평균가 기준 익절·손절선에서 매도합니다.';

function buyModel(slot, openedWithPos) {
  const e = engineOf(slot.id);
  const pos = e?.state.position || null;
  const live = app.mode === 'live';
  const s = monitor?.state || {};
  const slotMax = live ? slot.safety.maxOrderLive : slot.safety.maxOrderPaper;
  const maxOrderKrw = minPositive(slotMax, live && s.reachable ? s.maxOrderKrw : 0);
  const availableKrw = app.lastBalance ? app.lastBalance.krw : NaN;
  const price = app.prices[slot.market] || 0;
  const add = !!pos;
  const modeText = live ? (s.dryRun ? '(실거래 · 서버 DRY-RUN)' : '(실거래)') : '(모의)';
  const limitCheck = e?.running && e.state.exitOnly ? { ok: false, reason: '청산 전용 — 오늘은 계좌 한도로 신규 매수 중단' } : manager.limits.canBuy({ addTo: add });
  const daily = `오늘 주문 ${manager.limits.count}/${settings.account.dailyMaxOrders}회(전 종목 합산)`;
  const limitsText = `가능 KRW ${Number.isFinite(availableKrw) ? V.fmtKrw(Math.floor(availableKrw)) : '-'} · 1회 최대 ${maxOrderKrw > 0 ? V.fmtKrw(maxOrderKrw) : '제한 없음'} · ${daily}${live && s.reachable && s.dailyMaxOrders ? ` · 서버 하루 매수 최대 ${s.dailyMaxOrders}회` : ''}`;
  let startAfterBlocked = '';
  if (!slotValid(slot)) startAfterBlocked = `설정 오류로 봇을 시작할 수 없습니다: ${validateSlot(slot, settings.slots).join(', ')}`;
  else if (app.errors.account.length) startAfterBlocked = '설정 탭의 계좌 한도 값 오류로 봇을 시작할 수 없습니다';
  else if (!serverAllows(slot)) startAfterBlocked = '서버 허용 마켓이 아니라 봇을 시작할 수 없습니다';
  const running = !!e?.running;
  return {
    // (Review) 마켓 목록 전에는 이름이 마켓 코드라 'KRW-BTC KRW-BTC'로 겹치지 않게 한 번만
    title: `${slotName(slot) === slot.market ? slot.market : `${slotName(slot)} ${slot.market}`} ${add ? '추가매수' : '바로매수'} ${modeText}`,
    price,
    priceText: `${V.fmtPrice(price)}원${app.tickers[slot.market] ? '(실시간)' : ''}`,
    fmtPrice: (x) => `${V.fmtPrice(x)}원`,
    availableKrw,
    maxOrderKrw,
    feeRate: e?.feeRate || FEE_RATE,
    position: pos,
    coin: coinOf(slot.market),
    strategyId: slot.strategyId,
    params: slot.params[slot.strategyId],
    safety: slot.safety,
    defaultKrw: defaultBuyKrw({ invest: slot.invest, availableKrw: Number.isFinite(availableKrw) ? availableKrw : 0, maxOrderKrw }),
    limitCheck,
    limitsText,
    strategyNote: running
      ? `실행 중 · ${STRATEGY_EXIT_NOTE}`
      : `봇을 시작하면 ${STRATEGY_EXIT_NOTE}`,
    showStartAfter: !running,
    startAfterBlocked,
    live,
    mode: app.mode,
    serverDryRun: live && s.reachable ? !!s.dryRun : null,
    openedWithPos
  };
}

async function openBuy(id) {
  const slot = settings.slots.find((s) => s.id === id);
  if (!slot || isBuyDialogOpen()) return;
  const returnFocus = document.activeElement;
  if (id !== settings.selectedSlotId) selectSlot(id);
  const av = buyAvailability(slot);
  if (!av.ok) {
    await confirmDialog('바로매수', [av.reason], { cancel: false });
    return;
  }
  // 잔고: 모의는 즉시, 실거래는 로컬 서버 /api/accounts 1회(업비트 공개 API 요청 없음)
  await refreshAccount(app.mode === 'live');
  const openedWithPos = !!engineOf(id)?.state.position;
  await openBuyDialog($('buy-dialog'), {
    getModel: () => buyModel(slot, openedWithPos),
    onSubmit: (o) => submitBuy(slot, openedWithPos, o),
    returnFocus
  });
}

async function submitBuy(slot, expectAdd, { krw, startAfter }) {
  app.buying = true;
  updateButtons();
  scheduleRows();
  try {
    const r = await manager.manualBuy(slot.id, { krw, expectAdd, expectNew: !expectAdd, startAfter });
    if (!r.ok) return r;
    const name = slotName(slot);
    const parts = [`${name} ${expectAdd ? '추가 매수' : '매수'} 체결`];
    if (r.started) parts.push('봇 시작');
    if (r.startError) parts.push(`봇 시작 실패(${r.startError}) — 보유 · 감시 안 함`);
    else if (!engineOf(slot.id)?.running) parts.push('봇 정지 상태 — 익절·손절 감시 안 함');
    $('start-progress').textContent = parts.join(' · ');
    return r;
  } finally {
    app.buying = false;
    renderStatus();
    renderIndicators();
    scheduleRows();
    refreshAccount(true);
  }
}

async function liquidateAction() {
  const held = settings.slots.filter((s) => engineOf(s.id)?.state.position);
  if (!held.length) return;
  const lines = held.map((s) => {
    const p = engineOf(s.id).state.position;
    return `${slotName(s)} ${p.market || s.market}: ${V.fmtQty(p.qty)} ${coinOf(p.market || s.market)}`;
  });
  lines.unshift('모든 슬롯을 정지하고 아래 보유분을 차례로 시장가 매도합니다.');
  if (app.mode === 'live') lines.push('⚠ 실거래 모드입니다. 실제 매도 주문이 나갑니다.');
  const ok = await confirmDialog('전 종목 청산', lines, { okLabel: '전 종목 매도', danger: true });
  if (!ok) return;
  const results = await manager.liquidateAll();
  const failed = results.filter((r) => !r.ok);
  $('start-progress').textContent = failed.length
    ? `청산 ${results.length - failed.length}/${results.length} 완료 · 실패: ${failed.map((r) => r.market).join(', ')}(로그 확인)`
    : `청산 ${results.length}건 완료`;
  renderStatus();
  refreshAccount(true);
}

function initBotButtons() {
  $('start-btn').addEventListener('click', () => startSlot(selected().id));
  $('stop-btn').addEventListener('click', () => manager.stop(selected().id, '사용자 정지'));
  $('start-all-btn').addEventListener('click', startAllAction);
  $('stop-all-btn').addEventListener('click', () => manager.stopAll('전체 정지(보유 유지)'));
  $('halt-btn').addEventListener('click', async () => {
    await manager.emergencyStop();
    renderStatus();
  });
  $('liquidate-btn').addEventListener('click', liquidateAction);
  $('resume-btn').addEventListener('click', resumeAction);
  $('strategy-dismiss').addEventListener('click', () => {
    store.remove(STRATEGY_NOTICE_KEY);
    renderStrategyBanner();
  });
  $('restore-dismiss').addEventListener('click', () => {
    app.restored = [];
    renderRestoreBanner();
  });
  $('sell-all-btn').addEventListener('click', sellSelected);
  $('buy-now-btn').addEventListener('click', () => openBuy(selected().id));
  $('refresh-balance-btn').addEventListener('click', () => refreshAccount(true));
  $('backtest-btn').addEventListener('click', runBt);

  document.querySelectorAll('#log-filters button').forEach((b) => {
    b.addEventListener('click', () => {
      app.logFilter = b.dataset.filter;
      document.querySelectorAll('#log-filters button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      renderLogs();
    });
  });
  $('log-slot').addEventListener('change', (e) => {
    app.logSlot = e.target.value;
    renderLogs();
  });
  $('csv-btn').addEventListener('click', () => {
    const slot = selectedLogSlot();
    const logs = slot ? app.logs[app.mode].filter((l) => V.logMatchesSlot(l, slot)) : app.logs[app.mode];
    const blob = new Blob([V.logsToCsv(logs)], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = V.el('a', { href: url, download: `upbit-bot-log-${app.mode}${slot ? `-${slot.market}` : ''}.csv` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  $('reset-paper-btn').addEventListener('click', async () => {
    if (manager.runningCount) {
      await confirmDialog('모의 계좌 초기화', ['실행 중인 종목을 모두 정지한 뒤에 초기화할 수 있습니다.'], { cancel: false });
      return;
    }
    const ok = await confirmDialog('모의 계좌 초기화', ['모의 잔고를 1,000,000원으로, 모든 종목의 모의 봇 포지션·실현손익과 계좌 하루 한도를 초기화합니다. 로그는 남습니다.'], { okLabel: '초기화', danger: true });
    if (!ok) return;
    const broker = manager.broker.kind === 'paper' ? manager.broker : makeBroker('paper');
    broker.reset(PAPER_INITIAL);
    if (app.mode === 'paper') manager.resetAll();
    else store.set(botKey('paper'), { version: 2, slots: {}, account: freshAccountState(), wasRunning: [] });
    addLog({ at: Date.now(), mode: 'paper', kind: 'info', market: '', msg: '모의 계좌 초기화' });
    refreshAccount();
    renderStatus();
    scheduleRows();
  });

  $('reset-settings-btn').addEventListener('click', async () => {
    if (manager.runningCount) {
      await confirmDialog('설정 초기화', ['실행 중인 종목을 모두 정지한 뒤에 초기화할 수 있습니다.'], { cancel: false });
      return;
    }
    const states = allStates();
    const held = settings.slots.filter((s) => states.paper?.[s.id]?.position || states.live?.[s.id]?.position);
    if (held.length) {
      await confirmDialog('설정 초기화', [`보유 중인 종목이 있어 초기화할 수 없습니다: ${held.map(slotName).join(', ')} — 보유분을 매도한 뒤 다시 시도하세요.`], { cancel: false });
      return;
    }
    const ok = await confirmDialog('설정 초기화', ['모든 종목 슬롯·전략·파라미터·투자 금액·안전장치·계좌 한도를 기본값(종목 1개)으로 되돌리고 새로고침합니다. 모의 계좌와 로그는 유지됩니다.'], { okLabel: '초기화' });
    if (!ok) return;
    // 옛 v1 설정으로 다시 이전되지 않도록 migrated2는 남기고 옛 settings도 지운다
    store.remove(SETTINGS_KEY);
    store.remove('settings');
    for (const mode of ['paper', 'live']) {
      const b = store.get(botKey(mode));
      if (b?.version === 2) store.set(botKey(mode), { ...b, slots: {}, wasRunning: [] });
    }
    location.reload();
  });

  $('clear-data-btn').addEventListener('click', async () => {
    const ok = await confirmDialog('저장 데이터 전체 삭제', ['설정·모의 계좌·로그·봇 상태를 모두 지우고 새로고침합니다. (API 키는 원래 저장하지 않습니다)'], { okLabel: '삭제', danger: true });
    if (!ok) return;
    if (manager.runningCount) manager.stopAll('데이터 삭제');
    store.clearAll();
    tokenStore.clear();
    location.reload();
  });
}

// ---------- 백테스트(선택 슬롯) ----------
async function runBt() {
  const slot = selected();
  const sid = slot.strategyId;
  const p = slot.params[sid];
  const err = $('backtest-error');
  const v = validateParams(sid, p);
  if (!slot.market) { err.textContent = '마켓을 먼저 고르세요'; return; }
  if (!v.ok) { err.textContent = v.errors.join(' · '); return; }
  if (!(settings.slippage >= 0 && settings.slippage <= 0.5)) { err.textContent = '슬리피지 설정을 확인하세요'; return; }
  err.textContent = '';
  const btn = $('backtest-btn');
  btn.disabled = true;
  const unit = STRATEGY_UNIT;
  const key = candleKey(unit, slot.market);
  const showWait = () => {
    const q = client.queueInfo(key);
    btn.textContent = q.position > 0 ? `요청 대기 중(앞에 ${q.position}건, 약 ${Math.ceil(q.etaMs / 1000)}초)` : '불러오는 중…';
  };
  showWait();
  const timer = setInterval(showWait, 500);
  try {
    // 백테스트는 P2. 전략 캔들 캐시가 신선하면 요청 없이 그대로 쓴다
    const all = await cache.get(unit, slot.market, { priority: 2 });
    const closed = closedOnly(all, unit, Date.now());
    const r = runBacktest(closed, sid, p, { initialKrw: PAPER_INITIAL, feeRate: FEE_RATE, slippage: settings.slippage / 100 });
    if (selected().id === slot.id) {
      app.backtest = { ...r, market: slot.market, unit };
      V.renderBacktest($('backtest-result'), r, '일봉');
      renderIndicators();
    }
  } catch (e) {
    err.textContent = e.status === 418 ? '업비트가 요청을 일시 차단했습니다' : `캔들을 불러오지 못했습니다(${e.message}). 시세 연결 실패, 잠시 후 다시 시도하세요.`;
  } finally {
    clearInterval(timer);
    btn.disabled = false;
    btn.textContent = '백테스트 실행';
  }
}

// ---------- 모드·로컬 서버 ----------
function serverBase() {
  const typed = (settings.serverBase || '').trim().replace(/\/$/, '');
  if (typed) return typed;
  return isServedLocally() ? '' : null;
}

function liveEligibility() {
  if (!isTopWindow()) return { ok: false, reason: '블로그에 삽입된 화면에서는 실거래를 쓸 수 없습니다. PC에서 로컬 서버를 실행하고 http://127.0.0.1:8787/ 을 새 창으로 여세요.' };
  const s = monitor.state;
  const local = isServedLocally() && !settings.serverBase;
  if (!local && !(s.reachable && s.allowPagesOrigin)) {
    return { ok: false, reason: '실거래는 PC에서 로컬 서버(apps/upbit-bot/server)를 실행한 뒤, 서버가 알려 주는 http://127.0.0.1:8787/ 주소에서 이 앱을 열어야 사용할 수 있습니다. API 키는 PC의 server/.env에만 둡니다.' };
  }
  if (!s.reachable) return { ok: false, reason: '로컬 서버에 연결할 수 없습니다. 서버가 실행 중인지 확인하세요.' };
  if (!s.keyConfigured) return { ok: false, reason: '서버에 API 키가 설정되지 않았습니다. server/.env에 키를 넣고 서버를 다시 시작하세요.' };
  return { ok: true };
}

function renderServerChip() {
  const s = monitor.state;
  const { text, cls } = chipText(s, app.liveAuthFailed);
  const chip = $('server-chip');
  chip.textContent = text;
  chip.className = `chip ${cls}`;
  const elig = liveEligibility();
  $('mode-live').setAttribute('aria-disabled', String(!elig.ok && app.mode !== 'live'));
  renderLiveBanner();
  const notAllowed = settings.slots.filter((x) => x.market && !(s.allowedMarkets || []).includes(x.market)).map((x) => x.market);
  $('server-detail').textContent = s.reachable
    ? `서버 v${s.version} · ${s.dryRun ? 'DRY-RUN(주문 미전송)' : '실주문'} · 키 ${s.keyConfigured ? '설정됨' : '없음'}${s.keyExpireAt ? `(만료 ${String(s.keyExpireAt).slice(0, 10)})` : ''} · 서버 1회 최대 ${V.fmtKrw(s.maxOrderKrw)} · 하루 ${s.dailyMaxOrders}회 · 허용 마켓 ${(s.allowedMarkets || []).join(', ')}${notAllowed.length ? ` · 미허용 슬롯 마켓: ${notAllowed.join(', ')}` : ''}`
    : s.disabled ? '현재 주소에서는 로컬 서버를 확인하지 않습니다.' : '로컬 서버 응답 없음';
  renderServerNotes();
  updateButtons();
  scheduleRows();
}

// 실거래 띠: 서버가 DRY-RUN이면 주문이 업비트로 나가지 않으므로 문구와 색을 구분한다
function renderLiveBanner() {
  const banner = $('live-banner');
  const dry = app.mode === 'live' && monitor.state.reachable && monitor.state.dryRun;
  banner.textContent = dry ? '실거래 모드 · 시험 모드(DRY-RUN) — 업비트로 주문이 나가지 않음' : '실거래 모드 · 실제 주문';
  banner.classList.toggle('dry', Boolean(dry));
}

function setMode(mode) {
  app.mode = mode;
  manager = makeManager(mode);
  app.liveBalance = null;
  const live = mode === 'live';
  document.body.classList.toggle('is-live', live);
  $('live-banner').hidden = !live;
  $('mode-paper').setAttribute('aria-checked', String(!live));
  $('mode-live').setAttribute('aria-checked', String(live));
  $('mode-chip').textContent = live ? '실거래 모드' : '모의투자 중';
  $('mode-chip').className = `chip ${live ? 'live' : ''}`;
  $('account-mode').textContent = live ? '(실거래 · 서버 잔고)' : '(모의)';
  $('refresh-balance-btn').hidden = !live;
  renderServerChip();
  renderLogs();
  renderStatus();
  refreshAccount(true);
  renderIndicators();
  scheduleRows();
}

async function requestMode(mode) {
  if (mode === app.mode) return;
  if (manager.runningCount) {
    await confirmDialog('모드 전환', ['실행 중인 종목을 모두 정지한 뒤에 모드를 바꿀 수 있습니다.'], { cancel: false });
    return;
  }
  if (mode === 'paper') {
    setMode('paper');
    return;
  }
  await monitor.check();
  const elig = liveEligibility();
  if (!elig.ok) {
    await confirmDialog('실거래 모드 안내', [elig.reason], { cancel: false });
    return;
  }
  const token = await openLiveDialog($('live-dialog'), { base: serverBase() || '', savedToken: app.liveToken });
  if (!token) return;
  app.liveToken = token;
  tokenStore.set(token);
  app.liveAuthFailed = false;
  notifier?.resume();
  setMode('live');
  refreshNotifyStatus();
}

function initModeSwitch() {
  const buttons = [$('mode-paper'), $('mode-live')];
  buttons.forEach((b, i) => {
    b.addEventListener('click', () => requestMode(b.dataset.mode));
    b.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      e.preventDefault();
      buttons[1 - i].focus();
    });
  });

  monitor = createServerMonitor({
    getBase: serverBase,
    onChange: () => {
      if (manager) renderServerChip();
      onNotifyServerChange();
    },
    onLost: () => {
      if (app.mode === 'live' && manager.runningCount) manager.stopAll('로컬 서버 응답이 3회 연속 실패해 실거래 슬롯을 모두 정지했습니다', 'error');
    }
  });
  const baseInput = $('server-base');
  baseInput.value = settings.serverBase || '';
  baseInput.addEventListener('change', () => {
    settings.serverBase = baseInput.value.trim();
    saveSettings();
    monitor.stop();
    monitor.start();
  });
  $('server-check-btn').addEventListener('click', () => monitor.check());
  $('token-clear-btn').addEventListener('click', () => {
    tokenStore.clear();
    app.liveToken = '';
    notifyView.status = null;
    renderNotify();
    if (app.mode === 'live' && !manager.runningCount) setMode('paper');
  });
  monitor.start();
}

// ---------- v2.4 카카오톡 매매 알림 ----------
const notifyView = { status: null, error: '', msg: '', lastReachable: null, pollTimer: null, pollUntil: 0, busy: false };

function serverHasNotify() {
  const s = monitor?.state;
  return !!(s?.reachable && Array.isArray(s.features) && s.features.includes('notify'));
}

function notifyStatusLine() {
  if (!notifier.available()) return ['○ 로컬 서버 필요 — 블로그 화면에서는 쓸 수 없어요', 'off'];
  const s = monitor?.state;
  if (!s?.checked) return ['○ 로컬 서버 확인 중', 'off'];
  if (!s.reachable) return ['○ 로컬 서버 응답 없음 — 서버가 켜져 있는지 확인하세요', 'off'];
  if (!serverHasNotify()) return [`⚠ 서버 업데이트 필요 — 지금 서버 v${s.version || '?'}, 카톡 알림은 v1.1.0 이상`, 'warn'];
  if (!app.liveToken) return ['○ 로컬 토큰을 넣어 주세요(.env의 LOCAL_TOKEN)', 'off'];
  if (notifyView.error) return [`⚠ ${notifyView.error}`, 'warn'];
  const st = notifyView.status;
  if (!st) return ['○ 상태 확인 중', 'off'];
  if (!st.configured) return ['○ .env에 카카오 키가 없어요(server/README ⑪)', 'off'];
  if (st.needsReconnect) return ['⚠ 카카오 재연결 필요 — [카카오 계정 연결]을 다시 눌러 주세요', 'warn'];
  if (!st.connected) return ['○ 카카오 계정 연결 안 됨', 'off'];
  const last = st.lastSentAt ? ` · 마지막 ${formatKst(Date.parse(st.lastSentAt), 'hm')} 성공` : '';
  const warn = st.refreshWarnDays != null ? ` · ⚠ ${st.refreshWarnDays}일 뒤 재연결 필요` : '';
  return [`● 연결됨 · 오늘 ${st.sentToday}/${st.dailyMax}건${last}${warn}`, st.refreshWarnDays != null ? 'warn' : 'ok'];
}

function renderNotify() {
  if (!notifier) return;
  const n = settings.notify;
  const avail = notifier.available();
  $('notify-box').dataset.unavailable = String(!avail);
  const [text, cls] = notifyStatusLine();
  const st = $('notify-status');
  st.textContent = text;
  st.className = `notify-status ${cls}`;
  $('notify-hint').textContent = avail ? '' : '카톡 알림은 내 PC에서 로컬 서버를 실행하고 http://localhost:8787/ 로 이 앱을 열어야 쓸 수 있어요(설치: server 폴더 README).';
  const ready = avail && serverHasNotify() && !!app.liveToken;
  const connected = ready && !!notifyView.status?.connected;
  const configured = ready && !!notifyView.status?.configured;
  $('notify-on').checked = n.on;
  // 켜기는 연결됐을 때만, 끄기는 언제나
  $('notify-on').disabled = !n.on && !connected;
  $('notify-paper').checked = n.paper;
  $('notify-alerts').checked = n.alerts;
  $('notify-token-row').hidden = !(avail && serverHasNotify() && !app.liveToken) && !notifier.paused;
  $('notify-connect-btn').disabled = !configured || notifyView.busy;
  $('notify-connect-btn').textContent = notifyView.status?.needsReconnect ? '카카오 다시 연결' : '카카오 계정 연결';
  $('notify-test-btn').disabled = !connected || notifyView.busy;
  $('notify-disconnect-btn').disabled = !ready || !(notifyView.status?.connected || notifyView.status?.needsReconnect) || notifyView.busy;
  $('notify-msg').textContent = notifyView.msg;
  $('notify-recent').textContent = notifier.recent.length
    ? `최근: ${notifier.recent.slice(0, 3).map((r) => `${formatKst(r.at, 'hm')} ${r.ok ? r.text : `실패(${r.text}${r.retries ? `, 재시도 ${r.retries}회` : ''})`}`).join(' · ')}`
    : '';
}

// 로컬 토큰이 있을 때만 서버에 묻는다(토큰 없이 부르면 서버 잠금 횟수가 쌓임)
async function refreshNotifyStatus() {
  if (!notifier || !notifier.available() || !serverHasNotify() || !app.liveToken || notifier.paused) {
    renderNotify();
    return;
  }
  const r = await notifier.status();
  if (r.ok) {
    notifyView.status = r;
    notifyView.error = '';
    // 연결이 끊기면 알림 켜기를 유지하되 보내지는 못한다(서버가 not_connected로 거절) — 화면에만 안내
  } else if (r.code === 'local_token') {
    notifyView.error = '로컬 토큰 인증 실패 — 토큰을 다시 넣어 주세요';
  } else if (r.code !== 'network') {
    notifyView.error = r.message || '상태 확인 실패';
  }
  renderNotify();
}

function onNotifyServerChange() {
  const reachable = !!monitor?.state?.reachable && serverHasNotify();
  if (reachable !== notifyView.lastReachable) {
    notifyView.lastReachable = reachable;
    refreshNotifyStatus();
  } else {
    renderNotify();
  }
}

// [카카오 계정 연결] 뒤: 창으로 돌아오면(focus) + 3초 간격 최대 2분 상태 다시 읽기
function pollNotifyAfterConnect() {
  clearInterval(notifyView.pollTimer);
  notifyView.pollUntil = Date.now() + 2 * 60 * 1000;
  notifyView.pollTimer = setInterval(async () => {
    if (Date.now() > notifyView.pollUntil || notifyView.status?.connected) {
      clearInterval(notifyView.pollTimer);
      notifyView.pollTimer = null;
      return;
    }
    await refreshNotifyStatus();
  }, 3000);
}

async function notifyAction(fn) {
  if (notifyView.busy) return;
  notifyView.busy = true;
  notifyView.msg = '';
  renderNotify();
  try {
    await fn();
  } finally {
    notifyView.busy = false;
    renderNotify();
  }
}

function initNotify() {
  notifier = createNotifier({
    getBase: serverBase,
    getToken: () => app.liveToken,
    getSettings: () => settings.notify,
    koreanOf: (m) => marketInfo(m).korean,
    onResult: () => {
      renderNotify();
      if (notifyView.status) refreshNotifyStatus();
    },
    onWarn: (msg) => addLog({ at: Date.now(), mode: app.mode, kind: 'warn', market: '', msg }),
    onAuthFail: () => {
      notifyView.error = '로컬 토큰 인증 실패 — 알림을 멈췄어요. 토큰을 다시 넣어 주세요';
      renderNotify();
    }
  });
  const bindCheck = (id, key) => $(id).addEventListener('change', (e) => {
    settings.notify[key] = e.target.checked;
    saveSettings();
    renderNotify();
  });
  bindCheck('notify-on', 'on');
  bindCheck('notify-paper', 'paper');
  bindCheck('notify-alerts', 'alerts');
  $('notify-token-btn').addEventListener('click', () => notifyAction(async () => {
    const t = $('notify-token').value.trim();
    if (!t) { notifyView.msg = '토큰을 입력하세요'; return; }
    const r = await verifyToken(serverBase() || '', t);
    if (!r.ok) { notifyView.msg = r.message; return; }
    $('notify-token').value = '';
    app.liveToken = t;
    tokenStore.set(t);
    app.liveAuthFailed = false;
    notifyView.error = '';
    notifier.resume();
    notifyView.msg = '토큰 확인됨';
    await refreshNotifyStatus();
  }));
  $('notify-connect-btn').addEventListener('click', () => notifyAction(async () => {
    // 팝업 차단을 피하려고 클릭 즉시 빈 창을 열고, 인가 주소를 받은 뒤 그 창을 이동한다
    let w = null;
    try { w = window.open('', '_blank'); } catch (e) { w = null; }
    const r = await notifier.login();
    if (!r.ok || typeof r.url !== 'string' || !r.url.startsWith('https://kauth.kakao.com/')) {
      if (w) w.close();
      notifyView.msg = r.message || '연결 주소를 받지 못했습니다';
      return;
    }
    if (w) {
      try { w.opener = null; } catch (e) { /* 무시 */ }
      w.location.href = r.url;
    } else {
      window.open(r.url, '_blank', 'noopener');
    }
    notifyView.msg = '새 창에서 카카오 로그인·동의를 마치면 상태가 자동으로 바뀌어요';
    pollNotifyAfterConnect();
  }));
  $('notify-test-btn').addEventListener('click', () => notifyAction(async () => {
    const r = await notifier.test();
    notifyView.msg = r.ok ? '보냈어요 — 카카오톡 "나와의 채팅"을 확인하세요' : `실패: ${r.message || r.code}`;
    await refreshNotifyStatus();
  }));
  $('notify-disconnect-btn').addEventListener('click', () => notifyAction(async () => {
    const ok = await confirmDialog('카카오 연결 해제', ['이 PC에 저장된 카카오 토큰을 지웁니다. 카카오 쪽 앱 연결까지 끊으려면 카카오톡 설정 > 카카오계정 > 연결된 서비스 관리에서 해제하세요.'], { okLabel: '해제' });
    if (!ok) return;
    const r = await notifier.disconnect();
    if (r.ok) {
      settings.notify.on = false;
      saveSettings();
    }
    notifyView.msg = r.ok ? '연결을 해제했어요' : `실패: ${r.message || r.code}`;
    await refreshNotifyStatus();
  }));
  $('tab-settings').addEventListener('click', () => refreshNotifyStatus());
  window.addEventListener('focus', () => { if (notifyView.pollTimer) refreshNotifyStatus(); });
  renderNotify();
}

// ---------- 주기 작업 ----------
function tick() {
  try {
    // 각 슬롯 엔진을 기다리지 않고 깨운다(한 슬롯의 캔들 대기가 다른 슬롯·화면을 막지 않게)
    manager.heartbeat();
    // 정지 종목 포인트용 캔들: 캐시가 신선하지 않은(캔들 마감 지난) 것만, P2로 한 건씩
    pumpCandleLoads();
    renderNextEval();
    renderQueueWait();
    scheduleRows();
  } catch (e) {
    // 다음 주기에 다시 시도
  }
}

function initLifecycle() {
  window.addEventListener('beforeunload', (e) => {
    if (manager.runningCount) {
      e.preventDefault();
      e.returnValue = '봇이 실행 중입니다. 닫으면 멈춥니다.';
    }
  });
  // 인터넷이 다시 연결되면 기다리지 않고 바로 재연결
  window.addEventListener('online', () => feed.reconnectNow());
  $('feed-chip').addEventListener('click', () => feed.reconnectNow());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    feed.reconnectNow();
    // 강제 재조회는 중단 구간(90초)을 넘긴 실행 슬롯 + 선택 슬롯만(전 슬롯을 한꺼번에 다시 받지 않음)
    const now = Date.now();
    const sel = selected().id;
    for (const s of settings.slots) {
      const e = engineOf(s.id);
      if (!e?.running) continue;
      if (s.id === sel || (e.state.lastBeat && now - e.state.lastBeat > GAP_MS)) e.heartbeat({ force: true }).catch(() => {});
    }
    // 정지 종목 캔들은 몰아서 받지 않고 기존 줄(P2, 한 건씩)에 맡긴다(선택 종목이 먼저)
    pumpCandleLoads();
  });
}

// ---------- 시작 ----------
function init() {
  document.querySelectorAll('[data-risk-text], #risk-full').forEach((box) => {
    V.clear(box);
    RISK_TEXT.forEach((t) => box.append(V.el('p', { text: t })));
  });
  $('risk-more').addEventListener('click', () => $('risk-dialog').showModal());
  $('risk-close').addEventListener('click', () => $('risk-dialog').close());
  $('storage-chip').hidden = store.available;
  $('app-version').textContent = `v${APP_VERSION}`;
  $('app-version-2').textContent = `v${APP_VERSION}`;

  initTheme();
  initTabs();
  initForms();
  initNotify();
  initModeSwitch();
  initBotButtons();
  setMode('paper');
  renderStrategyBanner();
  renderLogSlotOptions();
  renderSelected();
  renderRows();

  feed = createPriceFeed({ client, onTicker, onStatus: onFeedStatus, pollMs: ORIGIN_INTERVAL_MS });
  // 요청이 10.5초에 1번씩만 나가므로 선택 종목 캔들(P2, 먼저 넣어 바로 나감) → 실시간 연결(P0) → 마켓 목록(하루 캐시, P2)
  // → 나머지 정지 종목 캔들(P2, 한 건씩) 순으로 줄 세운다. 실행 중 종목의 판정(P1)은 언제나 P2보다 먼저 나간다
  pumpCandleLoads();
  updateFeedMarkets();
  loadMarkets();
  initLifecycle();
  setInterval(tick, 1000);
}

init();
