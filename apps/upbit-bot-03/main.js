// 엔트리(v2 · 여러 종목): 상태 초기화, 슬롯·매니저 연결, 이벤트 바인딩
import { createStore, tokenStore } from './lib/store.js';
import { createPublicClient, createPriceFeed, normalizeMarkets, ORIGIN_INTERVAL_MS, candleKey } from './lib/upbit-public.js';
import { STRATEGIES, PARAM_SPECS, TREND_UNIT, BAR_UNIT, STRATEGY_UNITS, strategyUnits, strategySummary, evaluate, cycleView, validateParams, reinvestGain, SIGNAL_BUY_MSG, TOTAL_UNKNOWN_MSG, MA_DAYS, CYCLE_RULE, BREAKOUT_RULE, isOneShot, orderKrwOf, poorMsg } from './lib/strategies.js';
import { runBacktest } from './lib/backtest.js';
import { CANDLE_UNITS, confirmedOnly, formatKst } from './lib/candles.js';
import { liveRsi } from './lib/indicators.js';
import { FEE_RATE } from './lib/market-rules.js';
import { PaperBroker, LiveBroker, coinOf, PAPER_INITIAL_KRW } from './lib/brokers.js';
import { BotManager, LOSS_HALT_MSG } from './lib/bot-manager.js';
import { createCandleCache } from './lib/candle-cache.js';
import {
  MAX_SLOTS_BROWSER, SLOW_SLOTS_BROWSER, maxSlotsFor, canReturnToBrowser, startLimitError, SETTINGS_KEY, botKey, loadSlotsSettings, validateSlotDetailed, validateSlot, validateAccount,
  slotCaps, addSlot, removeSlot, removeAllSlots, slotsForMode, canChangeMarket, canChangeStrategy, copySlotSettings, freshAccountState, normalizeSettings2, defaultSettings2,
  activeParams, slotPlan, totalAssets, budgetModeOf, marketAllowed, allowedMarketsLabel
} from './lib/slots.js';
import * as V from './ui/views.js';
import { totalText, tradePoints, nearestPoint, prevDayClose, signalText, cardView, rsiView, startSellWarning, pctCommaError } from './ui/points.js';
import { openBuyDialog, refreshBuyDialog, isBuyDialogOpen, defaultBuyKrw, budgetLeft, minPositive } from './ui/manual-buy.js';
import { renderBoard, renderAccountSummary, holdingView, cardActionsView, acctDiffView, barRunView } from './ui/slots.js';
import { openSlotDialog, closeSlotDialog, isSlotDialogOpen, slotLockNote, initSheetKeyboard, alignMarketSearch } from './ui/slot-dialog.js';
import { createMarketPicker } from './ui/market-picker.js';
import { planCandleLoads, previewBackoff } from './ui/board.js';
import { isServedLocally, isTopWindow, createServerMonitor, chipText, openLiveDialog, verifyToken, CONFIRM_PHRASE } from './ui/live-gate.js';
import { RemoteManager, createEngineApi, REMOTE_HEADERS } from './ui/remote.js';
import { detectRemote, createRemotePanel, openPairDialog, openAuthDialog, remoteChipText, remoteFetch } from './ui/remote-access.js';
import { createKeysPanel, keysVisible } from './ui/keys.js';
import { createNotifier, normalizeNotifySettings } from './ui/notify.js';
import { createKakaoSetup } from './ui/kakao-setup.js';

export const APP_VERSION = '0.7.0'; // index.html의 importmap·스크립트 버전과 같게 유지

const RISK_TEXT = [
  '이 앱은 개인 학습·실험용으로 만든 도구이며 투자 권유나 자문이 아닙니다. 가상자산은 가격 변동이 매우 크고 원금 전액을 잃을 수 있습니다.',
  '앱에 포함된 눌림목 전략과 백테스트 결과는 과거 데이터에 기반한 것으로 미래 수익을 보장하지 않습니다. 과거 시험에서 열 번 중 일곱 번쯤은 손해였고, 몇 번의 큰 상승이 수익을 대부분 냈습니다. 솔라나는 최근 약 2년 동안 손해였습니다. 봇은 쓸 돈을 한 번에 모두 사고, 산 가격에서 5%(설정) 내려오거나 하루 봉이 20일 평균 아래로 마감하면 손해여도 모두 팝니다. 급락 때는 그보다 더 낮은 가격에 팔릴 수 있고, 봇이 꺼져 있거나 정지 중이면 팔지 않습니다.',
  '실거래 모드에서 발생하는 모든 주문과 그 결과(손실, 수수료, 프로그램 오류·네트워크 장애·거래소 장애로 인한 손해 포함)에 대한 책임은 전적으로 사용자에게 있습니다.',
  '이 프로그램은 각 사용자가 자기 PC에 직접 설치해 본인 계좌·본인 API 키로 쓰는 도구입니다. 모든 거래는 본인 판단이며 책임도 본인에게 있습니다. 배포자는 사용자의 API 키·자산에 접근하지 않으며, 투자 손실이나 키 관리 소홀로 생긴 손해에 책임지지 않습니다.',
  'API 키는 본인 PC의 server/.env에만 보관하고, 출금 권한을 절대 부여하지 마십시오. 유출이 의심되면 즉시 업비트에서 키를 삭제하십시오.',
  '이 앱은 업비트(두나무)와 관련이 없는 비공식 도구입니다.'
];

const DEBUG = new URLSearchParams(location.search).get('debug') === '1';
const MAX_LOGS = 2000;
const MARKET_CACHE_MS = 24 * 3600 * 1000;
const PAPER_INITIAL = PAPER_INITIAL_KRW; // v2.7: 10억 원
const GAP_MS = 90 * 1000;
const FEED_TEXT = {
  connecting: ['○ 시세 연결 중', ''],
  live: ['● 실시간', 'ok'],
  polling: ['◐ 실시간 끊김 · 폴링 중(약 10~30초 간격 — 가격 판단이 늦어질 수 있음)', 'warn'],
  offline: ['⚠ 시세 연결 실패, 재시도 중', 'warn']
};
const STATUS_TEXT = { stopped: '정지', waiting: '실행 중 · 대기(미보유)', holding: '실행 중 · 보유 중', error: '오류' };

const $ = (id) => document.getElementById(id);
const store = createStore();
const storeAtOpen = store.available;

// ---------- 설정(v2: 슬롯 + 계좌) ----------
// v1 저장값(settings·bot:*)이 있으면 처음 한 번 v2로 옮긴다(옛 키는 남겨 둠)
const settings = loadSlotsSettings(store, { debug: DEBUG, maxLogs: MAX_LOGS });
settings.notify = normalizeNotifySettings(settings.notify);
const ACCOUNT_EPOCH_KEY = 'accountEpoch';
const saveLocalSettings = () => store.set(SETTINGS_KEY, settings);
saveLocalSettings();

// 설정 저장: 이 탭이 실행 주체면 브라우저 저장소, 서버 실행(원격 보기) 중이면 서버로(300ms 묶음)
function saveSettings() {
  if (app.remote) {
    manager?.queueSettings?.(settings);
    return;
  }
  if (canWrite()) saveLocalSettings();
}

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
  // v2.5 % 칸에 쉼표를 넣은 항목(key) — 천 단위 쉼표로 읽혀 값이 바뀌지 않게 오류로 막는다
  commaFields: new Set(),
  // v2.5 (A) 브라우저가 탭을 정리(discard)했다가 다시 연 경우
  discarded: false,
  frozenAt: 0,
  // v2.5 탭 하나만 실행: 'primary'(이 탭이 엔진) | 'secondary'(다른 탭이 실행 중 — 보기 전용)
  tabRole: 'primary',
  // v2.5 (B) 서버 실행 원격 보기
  remote: false,
  remoteSettingsJson: '',
  engineUncertain: false,
  engineReloading: false,
  liveConfirmed: false,
  restoredWhy: '',
  // v2.8 휴대폰 원격 화면(https://<내pc>.ts.net): { paired } — 이때 인증은 기기 쿠키(LOCAL_TOKEN 없음)
  remoteAccess: null,
  remoteDevice: null,
  // v2.17 이 브라우저 기록이 속한 계정 표시값(빈 값 = 계정을 바꾼 적 없음). 서버 값과 다르면 accountMismatch
  accountEpoch: store.get(ACCOUNT_EPOCH_KEY, '') || '',
  accountMismatch: false,
  wiped: false,
  errors: { market: [], params: [], safety: [], account: [] }
};

// 브라우저에서 부르면 업비트 'Origin 요청 10초당 1회' 한도가 걸리므로 모든 요청을 그 간격으로, 우선순위 줄에 세운다
const client = createPublicClient({ minIntervalMs: ORIGIN_INTERVAL_MS });
// 전략 캔들은 엔진·화면이 함께 쓰는 캐시를 거친다(같은 캔들을 두 번 받지 않음)
const cache = createCandleCache({ fetchCandles: (unit, market, opts) => client.getCandles(unit, market, 200, undefined, opts) });
let manager = null;
let feed = null;
let monitor = null;
let notifier = null;
let picker = null; // 종목 검색 콤보박스(v2.16)

function showDataNotice(msg) {
  const el = $('feed-reason');
  if (el && !el.textContent) el.textContent = msg;
}

// ---------- 슬롯 도우미 ----------
const selected = () => settings.slots.find((s) => s.id === settings.selectedSlotId) || settings.slots[0];
const engineOf = (id) => manager?.get(id) || null;
const selEngine = () => engineOf(selected().id);
// 모든 종목이 일봉(20일 평균)과 15분봉(매수 시점)을 쓴다. RSI 표시도 같은 일봉 캐시를 쓴다
const slotPending = (market) => STRATEGY_UNITS.some((u) => cache.isPending(u, market));

function marketInfo(market) {
  return app.markets.find((m) => m.market === market) || { market, korean: '', english: '' };
}

function slotName(slot) {
  const info = marketInfo(slot.market);
  return info.korean || slot.market || '새 종목';
}

function otherModeStates() {
  // 원격 보기: 다른 모드 상태는 서버가 갖고 있고 삭제·마켓 변경 때 서버가 다시 검사한다
  if (app.remote) return {};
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
  return app.mode !== 'live' || marketAllowed(allowedMarkets(), slot.market);
}

/** 서버(.env)의 1회·종목당 한도. 연결 전이면 비어 있다 */
function serverCaps() {
  const s = monitor?.state || {};
  return s.reachable ? { maxOrderKrw: s.maxOrderKrw, maxMarketKrw: s.maxMarketKrw } : {};
}
/** 지금 쓰는 매개변수(번 돈 다시 투자 포함) */
function slotParams(slot, mode = app.mode) {
  const e = mode === app.mode ? engineOf(slot.id) : null;
  return activeParams(slot, e?.state, { ...moneyInput(slot), mode });
}
/** 총자산 계산에 넣는 값(엔진과 같은 함수를 쓴다). 잔고는 마지막에 받은 것이라 화면의 금액은 예상이다 */
function moneyInput(slot) {
  return { mode: app.mode, slots: settings.slots, states: manager?.states() || {}, balance: manager?.balance || null, prices: app.prices, ...serverCaps(), feeRate: engineOf(slot.id)?.feeRate };
}
const isTotal = (slot) => budgetModeOf(slot, app.mode) === 'total';
function slotValid(slot) {
  return validateSlot(slot, settings.slots, app.mode).length === 0;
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
  // 원격 보기(서버가 저장)·보기 전용 탭은 브라우저 저장소에 쓰지 않는다
  if (canWrite()) store.set(`logs:${entry.mode}`, list);
  if (entry.mode === 'live' && entry.kind === 'error' && entry.msg.includes('로컬 토큰')) {
    app.liveAuthFailed = true;
    renderServerChip();
  }
  if (entry.mode === app.mode) renderLogs();
  // v2.4 카톡 알림: 새로 생긴 로그만(큐에 넣고 바로 돌아옴, 예외 없음 — 매매에 영향 없음)
  // 서버 실행 중에는 서버가 직접 카톡을 보낸다(같은 체결을 두 번 보내지 않게 브라우저 큐는 끈다)
  if (!app.remote && !entry.fromServer) notifier?.onLog(entry);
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
  // v2.6 로그·설정 패널은 처음엔 접혀 있다(롤업). 탭을 누르면 펼치고, 열린 탭을 다시 누르거나 ⌃를 누르면 접는다.
  const tabs = [...document.querySelectorAll('[role="tab"]')];
  const toggle = $('panel-toggle');
  const panel = toggle.closest('.panel');
  let last = tabs[0];
  const render = (tab) => {
    tabs.forEach((t) => {
      const on = t === tab;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on || (!tab && t === last) ? 0 : -1;
      $(t.getAttribute('aria-controls')).hidden = !on;
    });
    const open = !!tab;
    panel.classList.toggle('rolled', !open);
    toggle.setAttribute('aria-expanded', String(open));
    toggle.setAttribute('aria-label', open ? '로그·설정 접기' : '로그·설정 펼치기');
  };
  const current = () => tabs.find((t) => t.getAttribute('aria-selected') === 'true') || null;
  const select = (tab) => { last = tab; render(tab); };
  tabs.forEach((t, i) => {
    t.addEventListener('click', () => (current() === t ? render(null) : select(t)));
    // 좌우 화살표 순환, Home/End(WAI-ARIA 탭 패턴)
    t.addEventListener('keydown', (e) => {
      let next = null;
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') next = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
      else if (e.key === 'Home') next = tabs[0];
      else if (e.key === 'End') next = tabs[tabs.length - 1];
      if (!next) return;
      e.preventDefault();
      next.focus();
      select(next);
    });
  });
  toggle.addEventListener('click', () => (current() ? render(null) : select(last)));
  render(null);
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
  picker?.refresh();
  renderSelectedHeader();
  renderLogSlotOptions();
  renderCopyOptions();
  renderRestoreBanner();
  renderGuardBanner();
  scheduleRows();
}

function changeMarket(market) {
  const slot = selected();
  const e = engineOf(slot.id);
  if (e?.running) return;
  const r = canChangeMarket(settings, slot.id, market, allStates());
  if (!r.ok) {
    picker?.refresh();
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
  picker?.refresh();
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
  app.feedStatus = s;
  renderDialogPrice();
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
    // 원격 보기: 실행 중 종목의 캔들은 서버 엔진이 받으므로 화면용(포인트·RSI)은 브라우저가 P2로 받는다
    isRunning: (s) => !app.remote && !!engineOf(s.id)?.running,
    isValid: (s) => validateParams(s.strategyId, s.params[s.strategyId]).ok,
    unitOf: (s) => strategyUnits(s.strategyId),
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
    if (selected().market === next.market) renderIndicators();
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

// 전일 종가·RSI용 일봉(오늘 봉 포함)
function slotDays(slot) {
  return cache.peek(TREND_UNIT, slot.market) || [];
}

/** 판단에 쓰는 봉(마감이 확인된 것만). 둘 다 받았는지는 loaded */
function slotBars(slot) {
  const days = cache.peek(TREND_UNIT, slot.market);
  const bars = cache.peek(BAR_UNIT, slot.market);
  const now = Date.now();
  const out = { days: confirmedOnly(days || [], TREND_UNIT, now), bars: confirmedOnly(bars || [], BAR_UNIT, now), loaded: !!days && !!bars };
  out.has = out.days.length > 0 && out.bars.length > 0;
  return out;
}

// 정지 종목(또는 판정 전) 미리보기 판정
function previewResult(slot) {
  const sid = slot.strategyId;
  const p = slotParams(slot);
  const bars = slotBars(slot);
  if (!validateParams(sid, slot.params[sid], budgetModeOf(slot, app.mode)).ok || !bars.loaded) return null;
  const st = engineOf(slot.id)?.state;
  return evaluate(sid, { days: bars.days, bars: bars.bars, price: app.prices[slot.market], now: Date.now(), position: st?.position || null, cycle: st?.cycle || null, signal: st?.signal || null, params: p, maxOrderKrw: slotCaps(slot, moneyInput(slot)).maxOrderKrw, feeRate: engineOf(slot.id)?.feeRate });
}

function slotResult(slot) {
  const e = engineOf(slot.id);
  if (e?.running && e.lastResult) return e.lastResult;
  return previewResult(slot);
}

/** 화면에 쓸 신호·단계·돈. 신호와 봉 확인 여부는 마지막 판단에서, 단계·돈은 지금 보유분에서 계산한다(체결 직후 옛 단계가 남지 않게) */
function slotView(slot) {
  const e = engineOf(slot.id);
  const st = e?.state;
  const r = slotResult(slot);
  const valid = validateParams(slot.strategyId, slot.params[slot.strategyId], budgetModeOf(slot, app.mode)).ok;
  return cycleView({
    // 실행 중이면 엔진 상태가 가장 새 값이다(판 뒤·매도 실패 표시 포함)
    signal: (e?.running && st?.signal) || r?.signal || st?.signal || null,
    ready: !!r?.indicators?.ready,
    price: app.prices[slot.market],
    now: Date.now(),
    bars: slotBars(slot).bars,
    position: st?.position || null,
    cycle: st?.cycle || null,
    params: valid ? slotParams(slot) : STRATEGIES[slot.strategyId].defaults, // 값이 틀리면 카드에 '설정 오류' 배지가 함께 뜬다
    maxOrderKrw: slotCaps(slot, moneyInput(slot)).maxOrderKrw,
    feeRate: e?.feeRate
  });
}

function slotPoints(slot) {
  const e = engineOf(slot.id);
  return tradePoints({ result: slotResult(slot), position: e?.state.position || null });
}

// ---------- RSI 지수(v2.3, 참고용) ----------
// 이미 받은 일봉 캐시(cache.peek)와 실시간 가격만 쓴다 — 업비트 요청을 새로 만들지 않는다
function slotRsi(slot) {
  if (!slot?.market) return rsiView(null);
  return rsiView(liveRsi(cache.peek(TREND_UNIT, slot.market), app.prices[slot.market], Date.now()));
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

// ---------- 종목 설정 창의 현재가(v2.9.2) ----------
// 이미 받은 실시간 시세만 쓴다(새 요청 없음). 등락률은 카드와 같은 전일 종가 대비
function renderDialogPrice() {
  const market = selected().market;
  const t = app.tickers[market];
  const has = t?.price > 0;
  const cls = has ? V.trendClass(t.changeRate) : '';
  V.setText($('dlg-price'), has ? `${V.fmtPrice(t.price)}원` : market ? '불러오는 중…' : '-', cls);
  V.setText($('dlg-price-chg'), has && Number.isFinite(t.changeRate) ? V.fmtSignedPct(t.changeRate, 2) : '', cls);
  // v2.9.3 전일 종가: 시세의 prev_closing_price, 없으면 이미 받은 일봉에서(새 요청 없음)
  const pc = t?.prevClose > 0 ? t.prevClose : market ? prevDayClose(slotDays(selected()), Date.now()) : 0;
  V.setText($('dlg-prev-close'), pc > 0 ? `전일 종가 ${V.fmtPrice(pc)}원` : '');
  V.setText($('dlg-price-note'), has && app.feedStatus === 'offline' ? '시세 끊김 · 마지막 가격' : '');
}

// ---------- 지표 표시(선택 슬롯) ----------
function renderIndicators() {
  const slot = selected();
  const e = engineOf(slot.id);
  const r = slotResult(slot);
  renderRsi();
  renderDialogPrice();
  const line = $('indicator-line');
  if (!r) {
    line.textContent = slotPending(slot.market) || e?.refreshing ? '봉 불러오는 중…' : '-';
    scheduleRows();
    return;
  }
  const i = slotView(slot);
  const pos = e?.state.position || null;
  const parts = [];
  if (i.ma > 0) parts.push(`${signalText(i, { maDays: i.maDays, held: !!pos, running: !!e?.running })} (평균 ${V.fmtPrice(i.ma)} · 어제 종가 ${V.fmtPrice(i.dayClose)})`);
  if (isOneShot(i.rule)) {
    parts.push(`${i.cycleNo}번째 사이클 ${pos ? `보유 중 · 쓴 돈 ${V.fmtKrw(i.spent)}` : `기다리는 중 · 쓸 돈 ${i.unknown ? '확인 중' : `${i.auto ? '예상 ' : ''}${V.fmtKrw(Math.round(i.budget))}`}`}`);
    if (i.dayMa > 0) parts.push(`1일 평균 ${V.fmtPrice(i.dayMa)}(15분봉이 ${i.dayAbove ? '위' : '아래'})`);
    if (i.stopLine > 0) parts.push(`산 가격 ${V.fmtPrice(i.avgPrice)} · 손절선 ${V.fmtPrice(i.stopLine)}`);
    if (i.trailLine > 0) parts.push(`산 가격 ${V.fmtPrice(i.avgPrice)} · 고점 ${V.fmtPrice(i.high)} · 매도선 ${V.fmtPrice(i.trailLine)}`);
  } else {
    parts.push(`${i.cycleNo}번째 사이클 ${i.legacy ? '옛 규칙 보유분' : `${i.round}/${i.steps}단계`} · 쓴 돈 ${V.fmtKrw(i.spent)} · 남은 돈 ${V.fmtKrw(Math.round(i.left))}`);
    parts.push(`평균 매입가 ${V.fmtPrice(i.avgPrice)} · 익절가 ${V.fmtPrice(i.takeLine)}${i.addLine && !i.done ? ` · 추가 매수선 ${V.fmtPrice(i.addLine)}` : ''}`);
  }
  parts.push(e?.state.buyBlock || (e?.running ? r.reason : '정지 중'));
  line.textContent = parts.join(' · ');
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

function slotCard(slot) {
  const e = engineOf(slot.id);
  const st = e?.state;
  const running = !!e?.running;
  const held = !!st?.position;
  const bars = slotBars(slot);
  const view = slotView(slot);
  const maDays = view.maDays || MA_DAYS;
  return cardView({
    view,
    maDays,
    held,
    running,
    empty: bars.loaded && bars.days.length < maDays,
    halted: !!guardTripped() && (running || held),
    exitOnly: running && !!st.exitOnly,
    buyBlock: st?.buyBlock || '',
    error: st?.error || ''
  });
}

function slotRows() {
  const sel = selected();
  return settings.slots.map((slot) => {
    const e = engineOf(slot.id);
    const info = marketInfo(slot.market);
    const t = app.tickers[slot.market];
    const view = slotCard(slot);
    const near = nearestPoint(slotPoints(slot), t?.price);
    const badges = [];
    if (app.mode === 'live' && slot.market && !serverAllows(slot)) badges.push({ text: '서버 미허용', cls: 'live' });
    if (info.warning) badges.push({ text: '유의', cls: 'warn' });
    const pos = e?.state.position;
    const valid = slotValid(slot);
    // v2.6: 설정 창을 값이 틀린 채로 닫으면 카드에 표시(마켓 없음은 이름 자리에 이미 보임)
    if (slot.market && !valid) badges.push({ text: '설정 오류', cls: 'warn' });
    const diff = slotAcctDiff(slot);
    if (diff.badge) badges.push(diff.badge);
    const lock = lockReason();
    const acts = cardActionsView({ pos, locked: lock, running: !!e?.running, slotCount: settings.slots.length });
    const holding = holdingView(pos, t?.price, slot.market, e?.state.realizedPnl || 0);
    const pnlText = holding?.aria || '';
    // 포인트 도달 알림은 슬롯마다 한 번만(가격이 오가도 반복하지 않음)
    if (near?.hit) {
      // 추가 매수로 평단이 바뀌면 다시 알린다
      const key = `${near.kind}|${near.label}|${pos ? `${pos.enteredAt}|${pos.buys || 1}` : ''}`;
      if (app.hitAnnounced[slot.id] !== key) {
        app.hitAnnounced[slot.id] = key;
        announce(`${slotName(slot)} ${near.label} 도달`);
      }
    }
    const allowed = serverAllows(slot);
    const priceText = t?.price > 0 ? `, ${V.fmtPrice(t.price)}원 ${V.fmtPct(t.changeRate)}` : '';
    const buyAv = buyAvailability(slot);
    return {
      id: slot.id,
      name: info.korean || '',
      code: slot.market ? coinOf(slot.market) : '마켓 없음',
      price: t?.price,
      changeRate: t?.changeRate,
      view,
      holding,
      badges,
      running: !!e?.running,
      selected: slot.id === sel.id,
      toggleDisabled: !!lockReason() || (!e?.running && (app.starting || !valid || !allowed)),
      toggleTitle: lockReason() || (!allowed ? '서버 허용 마켓이 아닙니다' : !valid ? '설정 오류를 먼저 고치세요' : ''),
      buyLabel: pos ? '추가매수' : '바로매수',
      buyDisabled: !buyAv.ok,
      buyTitle: buyAv.ok ? '' : buyAv.reason,
      sellVisible: acts.sellVisible,
      sellDisabled: acts.sellDisabled,
      sellTitle: acts.sellReason,
      ariaLabel: `${slotName(slot)}${priceText}, ${e?.running ? '실행 중' : '정지'}, ${view.aria}${pnlText}${diff.diff ? `, ${diff.badge.aria}` : ''}${slot.id === sel.id ? ', 선택됨' : ''}`
    };
  });
}

/** 지금 실행 주체의 최대 종목 수(v2.7: 둘 다 10개) */
function maxSlots() {
  return maxSlotsFor(app.remote ? 'server' : 'browser');
}

/** 이 종목들의 봉을 모두 받는 요청 수 */
const candleCount = (slots) => slots.reduce((a, s) => a + strategyUnits(s.strategyId).length, 0);

function renderRows() {
  renderBoard($('slot-list'), slotRows(), { onSelect: selectSlot, onToggle: toggleSlot, onBuy: openBuy, onSettings: openSettings, onSell: sellSlot, tail: addItem });
  $('slot-count').textContent = `(${settings.slots.length}/${maxSlots()})`;
  // v2.7: 브라우저 실행에서 종목이 많으면 업비트 요청 한도(10초 1회) 때문에 봉을 차례로 받는다는 안내
  V.setText($('slots-slow-note'), !app.remote && settings.slots.length > SLOW_SLOTS_BROWSER
    ? `ⓘ 종목이 ${settings.slots.length}개라 시작할 때와 15분마다 차트를 차례로 받느라 최대 약 ${Math.ceil(candleCount(settings.slots) * 10.5 / 60)}분 걸릴 수 있어요. 시세는 실시간으로 계속 받아요.`
    : '');
  $('add-slot-btn').disabled = !!lockReason() || settings.slots.length >= maxSlots();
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
  picker?.close();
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
  const r = addSlot(settings, { max: maxSlots() });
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
  // v2.6: 새 종목은 마켓부터 골라야 하므로 바로 설정 창을 연다(닫으면 새 카드 본문으로 포커스)
  openSettings(r.slot.id, document.querySelector(`#slot-list li[data-id="${r.slot.id}"] .card-main`));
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
  // 지운 종목의 설정 창은 닫고, 포커스는 아래에서 다음 카드 본문으로
  closeSlotDialog({ skipFocus: true });
  manager.forget(slot.id);
  // 다른 모드의 저장 상태도 지운다(두 모드 모두 미보유일 때만 삭제됨)
  const other = app.mode === 'paper' ? 'live' : 'paper';
  const ob = canWrite() ? store.get(botKey(other)) : null;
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

// v2.11 모두 삭제: 미보유 종목 전부(실행 중이면 먼저 정지). 보유 종목은 남기고, 다 지우면 새 종목 하나
async function removeAllSlotsAction() {
  const plan = removeAllSlots(structuredClone(settings), allStates());
  if (!plan.ok) {
    await confirmDialog('모두 삭제', [plan.error], { cancel: false });
    return;
  }
  const names = (ids) => ids.map((id) => settings.slots.find((s) => s.id === id)).filter(Boolean).map((s) => slotName(s)).join(', ');
  const runningIds = plan.removed.filter((id) => engineOf(id)?.running);
  const lines = [`${plan.removed.length}개 종목을 삭제합니다: ${names(plan.removed)}`];
  if (runningIds.length) lines.push(`실행 중(대기)인 ${runningIds.length}개는 먼저 정지합니다.`);
  if (plan.kept.length) lines.push(`보유 중인 ${plan.kept.length}개(${names(plan.kept)})는 남깁니다. 매도한 뒤 지울 수 있어요.`);
  else lines.push('종목이 하나도 없으면 안 되니, 기본 종목 하나를 새로 만듭니다.');
  lines.push('삭제한 종목의 로그는 남습니다. 매도는 하지 않아요.');
  const ok = await confirmDialog('모두 삭제', lines, { okLabel: '모두 삭제', danger: true });
  if (!ok) return;
  for (const id of runningIds) if (engineOf(id)?.running) manager.stop(id, '모두 삭제로 정지');
  const r = removeAllSlots(settings, allStates());
  if (!r.ok) {
    await confirmDialog('모두 삭제', [r.error], { cancel: false });
    return;
  }
  closeSlotDialog({ skipFocus: true });
  const other = app.mode === 'paper' ? 'live' : 'paper';
  const ob = canWrite() ? store.get(botKey(other)) : null;
  for (const id of r.removed) {
    manager.forget(id);
    if (ob?.slots?.[id]) delete ob.slots[id];
  }
  if (ob) store.set(botKey(other), ob);
  saveSettings();
  manager.sync(settings.slots);
  updateFeedMarkets();
  renderLogSlotOptions();
  renderCopyOptions();
  renderSelected();
  renderRows();
  refreshAccount();
  pumpCandleLoads();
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
  const can = canChangeStrategy(to, from.strategyId, allStates());
  if (!can.ok) {
    await confirmDialog('설정 복사', [can.error], { cancel: false });
    return;
  }
  const ok = await confirmDialog('설정 복사', [`${slotName(from)}의 전략 값과 1회 최대 금액을 ${slotName(to)} 슬롯에 덮어씁니다(마켓은 그대로).`], { okLabel: '복사' });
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

/** % 칸 값: 쉼표가 있으면 NaN + 쉼표 오류 표시(0,5가 5로 읽히지 않게), 아니면 숫자 */
function pctValue(raw, key) {
  if (pctCommaError(raw)) {
    app.commaFields.add(key);
    return NaN;
  }
  app.commaFields.delete(key);
  return parseNum(raw);
}

// 매수 금액 안내(오류 아님)
function renderParamWarn() {
  const slot = selected();
  const p = slotParams(slot);
  const lines = [];
  const total = isTotal(slot);
  for (const [id, on] of [['budget-total', total], ['budget-fixed', !total]]) $(id).setAttribute('aria-pressed', String(on));
  $('budget-auto').hidden = !total;
  $('reinvest-row').hidden = $('reinvest-note').hidden = total;
  if (total) {
    const t = totalText({ plan: slotPlan(slot, moneyInput(slot)), count: settings.slots.length, held: !!engineOf(slot.id)?.state.position, live: app.mode === 'live', stopPct: slot.params[slot.strategyId].stopPct });
    V.setText($('budget-plan'), t.main);
    V.setText($('budget-notes'), t.notes.join(' '));
    const cap = startLimitError(slot, { mode: 'live' });
    V.setText($('param-warn'), cap ? `⚠ 실거래로 시작할 수 없어요: ${cap}` : '');
    return;
  }
  renderReinvest(slot, p);
  const assets = totalAssets(moneyInput(slot));
  if (assets != null && slot.params[slot.strategyId].budgetKrw > assets) lines.push(`⚠ ${app.mode === 'live' ? '업비트' : '모의 계좌'} 원화보다 커요(지금 총자산 ${V.fmtKrw(Math.floor(assets))}). 돈이 모자라면 사지 않아요.`);
  if (validateParams(slot.strategyId, slot.params[slot.strategyId]).ok) {
    lines.push(`한 번에 약 ${V.fmtKrw(orderKrwOf(p.budgetKrw))}을 모두 사요. 보유 중이면 다 판 다음부터 바뀐 금액을 써요.`);
    const cap = startLimitError(slot, { mode: 'live' });
    if (cap) lines.push(`⚠ 실거래로 시작할 수 없어요: ${cap}`);
  }
  V.setText($('param-warn'), lines.join(' '));
}

/** 번 돈 다시 투자: 켬/끔과 지금 쓸 돈 */
function renderReinvest(slot, p) {
  $('reinvest-on').checked = !!slot.reinvest;
  const base = slot.params[slot.strategyId].budgetKrw;
  const gain = slot.reinvest ? reinvestGain(engineOf(slot.id)?.state.reinvest, slot.market, slot.params[slot.strategyId]) : 0;
  let text = slot.reinvest ? '번 만큼 쓸 돈이 늘고, 잃은 만큼 줄어요. 정한 돈을 바꾸면 0부터 다시 세요.' : '늘 정한 돈까지만 써요.';
  if (gain) {
    text = `지금 쓸 돈 ${V.fmtKrw(p.budgetKrw)}(정한 돈 ${V.fmtKrw(base)} ${gain > 0 ? '+ 번 돈' : '− 잃은 돈'} ${V.fmtKrw(Math.abs(gain))}). ${text}`;
    if (gain > 0 && p.budgetKrw < Math.floor(base + gain)) text += ' ⚠ 1회 최대나 서버의 종목당 한도에 걸려 더 늘지 않아요.';
    const cap = app.mode === 'live' ? serverCaps().maxMarketKrw : 0;
    if (gain > 0 && cap > 0 && p.budgetKrw >= cap * 0.9) text += ` ⚠ 서버의 종목당 한도 ${V.fmtKrw(cap)}에 가까워졌어요. 더 늘리려면 .env의 MAX_MARKET_KRW를 올리세요.`;
  }
  V.setText($('reinvest-note'), text);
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
  picker?.refresh();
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
  app.commaFields.clear();
  const s = slot.safety;
  $('max-order-paper').value = String(s.maxOrderPaper);
  $('max-order-live').value = String(s.maxOrderLive);
  validateForm();
}

const PARAM_SHORT = { budgetKrw: '이 종목에 쓸 돈(원)', stopPct: '손절(%)' };
const PARAM_RANGE = { budgetKrw: '' }; // 칸이 좁아 아래 금액 안내와 오류 문장으로 알린다

function renderStrategy() {
  const slot = selected();
  for (const spec of PARAM_SPECS[slot.strategyId]) app.commaFields.delete(spec.key);
  const sid = slot.strategyId;
  // 한 줄 요약(validateForm)만 보이고, 자세한 설명은 마우스를 올리면 보인다
  $('strategy-desc').title = STRATEGIES[sid].desc;
  const box = $('params');
  V.clear(box);
  const p = slot.params[sid];
  for (const spec of PARAM_SPECS[sid]) {
    if (spec.key === 'budgetKrw' && isTotal(slot)) continue; // 총자산으로 자동이면 금액 칸이 없다(정한 돈은 지우지 않는다)
    const id = `param-${spec.key}`;
    const input = V.el('input', { class: 'input', id, inputmode: 'decimal', enterkeyhint: 'done', autocomplete: 'off', value: String(p[spec.key]) });
    input.addEventListener('input', () => {
      // 돈 칸은 천 단위 쉼표를 받아 주고, 나머지는 쉼표를 막는다(2,5가 25로 읽히지 않게)
      p[spec.key] = spec.key === 'budgetKrw' ? parseNum(input.value) : pctValue(input.value, spec.key);
      onSlotEdited();
      renderIndicators();
    });
    const range = PARAM_RANGE[spec.key] ?? `${spec.min}~${spec.max}`;
    input.title = `${spec.label} ${range}`;
    box.append(V.el('label', { class: 'field', for: id }, [
      V.el('span', { class: 'field-label' }, [
        V.el('span', { text: PARAM_SHORT[spec.key] || spec.label }),
        V.el('span', { class: 'range', text: ` ${range}` })
      ]),
      input
    ]));
  }
  validateForm();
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
  const d = validateSlotDetailed(slot, settings.slots, app.mode);
  if (!d.params.length) V.setText($('strategy-desc'), strategySummary(slot.params[slot.strategyId]));
  // 쉼표를 넣은 % 칸은 '값을 입력하세요' 대신 쉼표 안내
  const comma = pctCommaError(',');
  for (const spec of PARAM_SPECS[slot.strategyId]) {
    if (!app.commaFields.has(spec.key)) continue;
    d.params = d.params.filter((e) => !e.startsWith(spec.label));
    d.params.push(`${spec.label}: ${comma}`);
  }
  app.errors.market = d.market;
  app.errors.params = d.params;
  app.errors.safety = d.safety;
  setErrors($('market-error'), d.market);
  setErrors($('param-error'), d.params);
  for (const spec of PARAM_SPECS[slot.strategyId]) {
    const input = $(`param-${spec.key}`);
    if (input) input.setAttribute('aria-invalid', String(d.params.some((e) => e.startsWith(spec.label))));
  }
  setErrors($('safety-error'), d.safety);
  renderParamWarn();
  app.errors.account = validateAccount(settings);
  setErrors($('account-error'), app.errors.account);
  renderServerNotes();
  updateButtons();
  return formValid();
}

const formValid = () => Object.values(app.errors).every((x) => !x.length);

function initForms() {
  const bindSlotNum = (id, set) => $(id).addEventListener('input', (e) => { set(selected().safety, parseNum(e.target.value)); onSlotEdited(); renderIndicators(); });
  bindSlotNum('max-order-paper', (s, v) => { s.maxOrderPaper = v; });
  bindSlotNum('max-order-live', (s, v) => { s.maxOrderLive = v; });
  for (const [id, mode] of [['budget-total', 'total'], ['budget-fixed', 'fixed']]) {
    $(id).addEventListener('click', () => {
      if (budgetModeOf(selected(), app.mode) === mode) return;
      selected().budgetMode = mode;
      renderStrategy();
      onSlotEdited();
      renderIndicators();
    });
  }
  $('reinvest-on').addEventListener('change', (e) => { selected().reinvest = e.target.checked; onSlotEdited(); });

  // 계좌 설정(설정 탭)
  const acc = settings.account;
  const bindAcc = (id, get, set) => {
    const input = $(id);
    input.value = String(get());
    input.addEventListener('input', () => { set(parseNum(input.value)); saveSettings(); validateForm(); refreshAccount(); });
  };
  bindAcc('daily-max', () => acc.dailyMaxOrders, (v) => { acc.dailyMaxOrders = v; });
  bindAcc('max-loss-pct', () => acc.maxLossPct, (v) => { acc.maxLossPct = v; });
  bindAcc('dl-pct', () => acc.dailyLossLimit.pct, (v) => { acc.dailyLossLimit.pct = v; });
  bindAcc('slippage', () => settings.slippage, (v) => {
    settings.slippage = v;
    if (manager?.broker.kind === 'paper' && v >= 0 && v <= 0.5) manager.broker.slippage = v / 100;
  });
  $('dl-on').checked = !!acc.dailyLossLimit.on;
  $('dl-on').addEventListener('change', (e) => { acc.dailyLossLimit.on = e.target.checked; saveSettings(); validateForm(); });

  // 목록 시세(fetchAll)는 표시 전용이라 picker 안에만 둔다. 실시간 시세는 읽기만 한다
  picker = createMarketPicker({
    els: {
      dlg: $('slot-dialog'), root: $('market-field'), input: $('market-search'), go: $('market-go'), current: $('market-current'), panel: $('market-panel'),
      note: $('market-note'), list: $('market-list'), empty: $('market-empty'), count: $('market-count')
    },
    getMarkets: () => app.markets,
    getState: () => ({ slot: selected(), slots: settings.slots }),
    getLive: (market) => app.tickers[market] || null,
    isFeedLive: () => app.feedStatus === 'live',
    fetchAll: () => client.getAllTickers(),
    onPick: changeMarket,
    align: () => alignMarketSearch($('slot-dialog'))
  });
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
  if (e.running && e.state.exitOnly) text = '실행 중 · 오늘은 새 매수 안 함(하루 한도)';
  if (e.running && e.state.buyBlock) text = `실행 중 · 새 매수 멈춤(${e.state.buyBlock})`;
  if (st === 'stopped' && e.state.position) text = '정지 · 보유 중(봇이 팔지 않아요)';
  const el = $('bot-status');
  el.textContent = text;
  el.className = st === 'error' ? 'down' : st === 'holding' ? 'up' : '';
  renderNextEval();
  renderQueueWait();
  renderGuardBanner();
  updateButtons();
}

function renderNextEval() {
  const e = selEngine();
  const el = $('next-eval');
  if (!e?.running || !e.nextEvalAt) { el.textContent = ''; return; }
  el.textContent = `실시간 판단 · 다음 봉 ${formatKst(e.nextEvalAt, 'hm')}`;
}

// 선택 슬롯의 캔들이 요청 줄에서 기다리는 중이면 순번·예상 대기를 보여 준다
function renderQueueWait() {
  const slot = selected();
  const el = $('queue-wait');
  if (!slot.market) { el.textContent = ''; return; }
  const unit = strategyUnits(slot.strategyId).find((u) => cache.isPending(u, slot.market));
  const e = selEngine();
  // 서버에서 실행 중이면 판단은 서버가 하고, 여기 요청은 화면 표시용이라 알리지 않는다
  if (!unit || (e?.running && e.lastResult)) { el.textContent = ''; return; }
  const q = client.queueInfo(candleKey(unit, slot.market));
  const what = e?.running ? '판정 대기' : '캔들 요청 대기 중';
  el.textContent = q.position > 0 ? `${what}(앞에 ${q.position}건, 약 ${Math.ceil(q.etaMs / 1000)}초)` : `${what}(곧 받음)`;
}

function updateButtons() {
  if (!manager) return;
  const slot = selected();
  const e = selEngine();
  const running = !!e?.running;
  const anyRunning = manager.runningCount > 0;
  const locked = !!lockReason();
  $('bot-config').disabled = running || locked;
  picker?.syncLock();
  // v2.6 종목 설정 창 아래 줄: 시작/정지 중 하나만, 삭제 불가 이유 한 줄, 위쪽에 실행 중·잠금 안내
  $('start-btn').hidden = running;
  $('stop-btn').hidden = !running;
  $('start-btn').disabled = locked || running || app.starting || !formValid() || !serverAllows(slot);
  $('start-btn').title = locked ? lockReason() : '';
  $('stop-btn').disabled = locked || !running;
  V.setText($('slot-lock-note'), slotLockNote({ running, lockReason: lockReason() }));
  const acts = cardActionsView({ pos: e?.state.position, locked: lockReason(), running, slotCount: settings.slots.length });
  $('remove-slot-btn').disabled = acts.deleteDisabled;
  V.setText($('remove-note'), acts.deleteReason);
  $('halt-btn').disabled = locked;
  $('del-all-btn').disabled = locked || !settings.slots.some((s) => !engineOf(s.id)?.state.position);
  $('resume-btn').disabled = locked;
  $('reset-paper-btn').disabled = locked || anyRunning;
  $('start-all-btn').disabled = locked || app.starting || !settings.slots.some((s) => !engineOf(s.id)?.running);
  $('stop-all-btn').disabled = locked || !anyRunning;
  $('liquidate-btn').disabled = locked || !settings.slots.some((s) => engineOf(s.id)?.state.position);
  $('add-slot-btn').disabled = locked || settings.slots.length >= maxSlots();
  renderBottomBar(anyRunning);
}

// v2.7 하단 바(599px 이하): 원래 버튼 상태를 그대로 따라가는 대리 버튼
function renderBottomBar(anyRunning) {
  const v = barRunView({
    anyRunning,
    running: manager.runningCount,
    slotCount: settings.slots.length,
    starting: app.starting,
    startDisabled: $('start-all-btn').disabled,
    stopDisabled: $('stop-all-btn').disabled
  });
  const btn = $('bar-run-btn');
  V.setText(btn.querySelector('.bar-run-label'), v.label);
  const sub = $('bar-run-sub');
  V.setText(sub, v.sub);
  sub.hidden = !v.sub;
  btn.dataset.action = v.action;
  btn.disabled = v.disabled;
  btn.classList.toggle('primary', v.primary);
  $('bar-halt-btn').disabled = $('halt-btn').disabled;
  $('bar-del-btn').disabled = $('del-all-btn').disabled;
}

/** 조작을 잠글 이유(없으면 ''): 다른 탭이 실행 중, 서버 엔진에 연결 안 됨 등 */
function lockReason() {
  if (app.remoteAccess) {
    if (!app.remoteAccess.paired) return '기기 등록 필요';
    if (manager?.owner && manager.owner !== 'server') return 'PC에서 서버 실행 필요';
  }
  if (app.remote) {
    if (!app.liveToken) return '로컬 토큰 필요';
    if (manager?.down) return '서버 응답 없음';
    return '';
  }
  if (app.tabRole !== 'primary') return '다른 탭에서 실행 중';
  if (app.engineUncertain) return '서버 상태 확인 불가';
  if (app.accountMismatch && app.mode === 'live') return '다른 계정의 기록';
  return '';
}

/** 저장소에 써도 되는지: 원격 보기(서버가 실행 주체)나 보기 전용 탭은 쓰지 않는다 */
function canWrite() {
  return !app.remote && app.tabRole === 'primary' && !app.wiped;
}

function renderServerNotes() {
  const slot = selected();
  const note = $('slot-server-note');
  const warn = $('live-max-warning');
  const s = monitor?.state || {};
  note.textContent = app.mode === 'live' && slot.market && !serverAllows(slot)
    ? `서버 미허용 — server/.env의 ALLOWED_MARKETS를 *로 바꾸거나 ${slot.market}을 추가한 뒤 서버 재시작`
    : '';
  warn.textContent = s.reachable && s.maxOrderKrw > 0 && slot.safety.maxOrderLive > s.maxOrderKrw
    ? `실거래 1회 최대 주문금액이 서버 한도(${V.fmtKrw(s.maxOrderKrw)})${isTotal(slot) ? '보다 커서 서버 한도까지만 사요' : '보다 큽니다 — 서버가 주문을 거부합니다'}`
    : !isTotal(slot) && s.reachable && s.maxMarketKrw > 0 && slot.params[slot.strategyId].budgetKrw > s.maxMarketKrw
      ? `이 종목에 쓸 돈이 서버의 종목당 한도(${V.fmtKrw(s.maxMarketKrw)})보다 큽니다 — 실거래로 시작할 수 없어요(.env의 MAX_MARKET_KRW)`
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
    // 서버 실행이면 서버가 준 최신 잔고를 요청 없이 읽는다(한 번 받은 값을 계속 쓰면 산 뒤에 '계좌≠봇'이 남는다)
    if (fetchLive || app.remote || !app.liveBalance) {
      try {
        app.liveBalance = await manager.broker.getBalance();
      } catch (e) {
        note = `잔고 조회 실패: ${e.message}`;
      }
    }
    balance = app.liveBalance;
  }
  app.lastBalance = balance;
  manager.noteBalance?.(balance); // 서버 실행이면 서버가 준 잔고를 쓴다
  renderParamWarn();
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
    note,
    warn: accountWarn(note)
  }, { totalEl: $('acct-total'), subEl: $('acct-sub') });
  renderHaltBand();
  renderAccountDiff();
  updateButtons();
}

/** v2.7 접힌 요약 끝의 짧은 경고(자동으로 펼치지 않음): 실거래 잔고를 못 받았거나 계좌≠봇 차이가 있을 때 */
function accountWarn(note) {
  if (app.mode !== 'live') return '';
  if (!app.liveBalance || note.startsWith('잔고 조회 실패')) return '잔고 확인';
  return settings.slots.some((x) => slotAcctDiff(x).text) ? '잔고 확인' : '';
}

/**
 * 실거래에서 계좌 실제 잔고와 이 슬롯(봇)이 산 수량이 다를 때만 상태 상자에 한 줄 안내(v2.5, 예전 "계좌 보유(전체)" 칸 대신)
 * 봇은 슬롯이 산 수량만 매도하므로 원래 갖고 있던 코인이 있으면 알려 준다
 */
function renderAccountDiff() {
  const box = $('acct-diff');
  if (!box) return;
  V.setText(box, slotAcctDiff(selected()).text);
}

/** 종목별 계좌≠봇 판정(v2.6: 카드 배지와 설정 창 문장이 같이 씀). 이미 받은 잔고만 쓴다(새 요청 없음) */
function slotAcctDiff(slot) {
  const bal = app.lastBalance;
  if (app.mode !== 'live' || !bal || !slot?.market) return acctDiffView({ mode: app.mode });
  const coin = coinOf(slot.market);
  const pos = engineOf(slot.id)?.state.position;
  return acctDiffView({
    mode: app.mode,
    acctQty: bal.coins?.[coin]?.qty || 0,
    botQty: pos && !pos.dryRun ? pos.qty : 0,
    coin
  });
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
      save: (acc) => { if (canWrite()) store.set('paper', acc); },
      getPrice: (m) => app.prices[m],
      slippage: (settings.slippage || 0) / 100,
      initialKrw: PAPER_INITIAL,
      topUp: true
    });
  }
  return new LiveBroker({ baseUrl: serverBase() || '', getToken: () => app.liveToken, getEpoch: () => app.accountEpoch, botId: 'upbitbot03' });
}

function makeManager(mode) {
  if (app.remote) {
    // 서버 실행: 매니저는 하나(서버 상태를 보여 주는 원격 매니저). 모드는 서버가 정한다
    app.restored = manager.restored.filter((id) => settings.slots.some((s) => s.id === id));
    app.restoredWhy = manager.restoredWhy || '';
    renderRestoreBanner();
    return manager;
  }
  const m = new BotManager({
    mode,
    broker: makeBroker(mode),
    getCandles: (unit, market, opts) => cache.get(unit, market, opts),
    getPrice: (mk) => app.prices[mk],
    load: () => store.get(botKey(mode)),
    save: (d) => { if (canWrite()) store.set(botKey(mode), d); },
    // 저장이 안 되면 사지 않는다(다시 열었을 때 두 번 살 수 있음). 저장소를 처음부터 못 쓰는 브라우저의 모의투자만 메모리로 돈다
    commit: () => {
      $('storage-chip').hidden = store.available;
      if (!canWrite() || (!store.available && (mode === 'live' || storeAtOpen))) throw new Error('브라우저 저장소에 쓸 수 없음');
    },
    getAccountSettings: () => settings.account,
    allowPartial: false, // 결정 M2: 잔고가 설정 금액보다 적으면 사지 않음
    getCaps: () => (mode === 'live' ? serverCaps() : {})
  });
  wireManager(m);
  m.sync(settings.slots);
  // 이전 실행 상태는 정지 상태로 복원하고, 사용자가 "재개"를 눌러야 다시 시작
  app.restored = m.restored.filter((id) => settings.slots.some((s) => s.id === id));
  renderRestoreBanner();
  return m;
}

function wireManager(m) {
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
    if (!app.remote) notifier?.onHalt({ mode: app.mode, reason: ev.detail.reason, all: ev.detail.all });
    announce(ev.detail.all ? `새 매수를 멈춤: ${ev.detail.reason}` : `계좌 일일 한도 도달 — 신규 매수 중단: ${ev.detail.reason}`);
    renderGuardBanner();
  });
  m.addEventListener('dataerror', (ev) => {
    const e = ev.detail.error;
    if (e?.status === 418) showDataNotice('업비트가 요청을 일시 차단했습니다');
    else if (e?.status === 429) showDataNotice('업비트 요청 한도(10초당 1회)에 걸림 · 잠시 후 다시 시도');
  });
}

// 전체 손실 한도에 닿아 새 매수를 멈춘 기록. 사용자가 해제할 때까지 남는다(매도는 계속)
function guardTripped() {
  return (manager?.data?.account || manager?.account)?.guard?.tripped || null;
}

async function releaseGuardAction() {
  const ok = await confirmDialog('손실 한도 해제', [
    '새 매수를 다시 해요. 보유분은 그대로 두고, 손실은 지금부터 0에서 다시 세요.'
  ], { okLabel: '해제', danger: true });
  if (!ok) return;
  try {
    if (!(await manager.releaseGuard())) throw new Error('보유 종목의 시세를 받은 뒤 다시 누르세요');
  } catch (err) {
    $('start-progress').textContent = `해제 실패: ${err.message}`;
  }
  renderStatus();
  scheduleRows();
}

function renderGuardBanner() {
  const t = guardTripped();
  $('guard-banner').hidden = !t;
  $('guard-actions').hidden = !t;
  if (!t) return;
  $('guard-sell-btn').disabled = $('guard-release-btn').disabled = !!lockReason();
  V.setText($('guard-text'), `${t.reason}에 닿아 새 매수를 멈췄어요(${formatKst(t.at, 'datetime')}). 매도는 계속해요. 해제할 때까지 새로 사지 않아요.`);
}

const DISCARD_WHY = '브라우저가 메모리를 아끼려고 이 탭을 정리해서 봇이 멈췄어요(그 사이 매매 없음). ';
const DISCARD_TIP = " · 막으려면: 크롬/엣지 설정 > 성능 > '항상 활성 상태로 유지할 사이트'에 이 주소를 추가하거나 탭을 고정하세요.";

function renderRestoreBanner() {
  const list = app.restored || [];
  $('restore-banner').hidden = !list.length;
  // v2.5 (A) 탭 정리(discard) 뒤 다시 열린 경우 이유와 막는 방법을 함께 보여 준다
  V.setText($('restore-why'), app.discarded ? DISCARD_WHY : app.restoredWhy || '');
  V.setText($('restore-tip'), app.discarded ? DISCARD_TIP : '');
  $('restore-list').textContent = list.map((id) => {
    const s = settings.slots.find((x) => x.id === id);
    if (!s) return id;
    const ko = marketInfo(s.market).korean;
    return ko ? `${ko}(${s.market})` : s.market;
  }).join(', ');
}

function slotSummaryLine(slot) {
  const p = slotParams(slot);
  const st = engineOf(slot.id)?.state;
  const who = `${slotName(slot)} ${slot.market}`;
  const rule = `1일 평균까지 눌렸다가 다시 넘으면 한 번에 모두 사고, 산 가격에서 ${p.stopPct}% 내려오거나 하루 봉이 ${MA_DAYS}일 평균 아래로 마감하면 모두 팔아요`;
  const i = slotView(slot);
  if (!st?.position) {
    if (p.budgetMode !== 'total') return `${who} · 한 번에 약 ${V.fmtKrw(i.order)} · ${rule}`;
    const { main, notes } = totalText({ plan: p.plan, count: settings.slots.length, live: app.mode === 'live', stopPct: p.stopPct });
    const extra = p.plan ? notes.slice(0, -1) : ['살 때 총자산을 다시 확인해요.'];
    return `${who} · ${main} · ${rule}. ${extra.join(' ')}`;
  }
  if (i.rule === CYCLE_RULE) return `${who} · 보유 중 · 산 가격 ${V.fmtPrice(i.avgPrice)}원 · 손절선 ${V.fmtPrice(i.stopLine)}원에 닿거나 하루 봉이 ${MA_DAYS}일 평균 아래로 마감하면 모두 팔아요`;
  if (i.rule === BREAKOUT_RULE) return `${who} · 신고가 돌파로 산 보유분 · 산 가격 ${V.fmtPrice(i.avgPrice)}원, 고점 ${V.fmtPrice(i.high)}원 · ${V.fmtPrice(i.trailLine)}원 아래로 내려오면 모두 팔아요`;
  if (i.legacy) return `${who} · 옛 규칙으로 산 보유분이라 더 사지 않아요 · 익절 ${p.takePct}% · 이탈 신호가 오전 9시에 확정되면 손해여도 모두 팔아요`;
  return `${who} · 2배 물타기로 산 보유분이라 다 팔릴 때까지 그 규칙대로 해요 · 간격 ${p.dropPct}% · 익절 ${p.takePct}% · 쓸 돈을 다 쓰고 60분이 지나거나 이탈 신호가 오전 9시에 확정되면 손해여도 모두 팔아요`;
}

function modeLine() {
  return `모드: ${app.mode === 'live' ? `실거래${monitor.state.dryRun ? ' (서버 DRY-RUN)' : ' — 실제 주문'}` : '모의투자'} · 하루 주문 ${settings.account.dailyMaxOrders}회(전 종목 합산) · 전체 손실 한도 ${settings.account.maxLossPct}%(닿으면 새 매수만 멈춤)`;
}

/** 시작 전에 알리는 손해 보고 파는 규칙 */
const EXIT_LINE = '산 가격에서 정한 만큼 내려오거나 하루 봉이 20일 평균 아래로 마감하면 손해여도 자동으로 팔아요. 과거 시험에서 열 번 중 일곱 번쯤 졌고, 급락 때는 손절선보다 더 낮은 가격에 팔릴 수 있어요. 수익을 보장하지 않아요.';
/** 옛 규칙 보유분만 시작할 때는 파는 규칙이 다르므로 규칙은 종목 줄에만 적는다 */
const exitLine = (slots) => (slots.every((s) => slotView(s).rule !== CYCLE_RULE) ? '손해여도 자동으로 팔 수 있어요. 수익을 보장하지 않아요.' : EXIT_LINE);

/** 시작하자마자 주문이 나가는지: 보유 중이고 이미 손절선 아래거나 이탈 신호면(옛 규칙 보유분은 그 규칙의 팔 때면) 바로 매도 */
function startWarning(slot) {
  const { position = null, cycle = null, signal = null } = engineOf(slot.id)?.state || {};
  return startSellWarning({ position, cycle, signal, result: previewResult(slot), price: app.prices[slot.market], stopPct: slot.params[slot.strategyId].stopPct, trailPct: slot.params[slot.strategyId].trailPct });
}

/** 한도가 맞지 않아 시작하면 안 되는 까닭(없으면 '') */
function limitError(slot) {
  const s = monitor?.state || {};
  return startLimitError(slot, { mode: app.mode, held: !!engineOf(slot.id)?.state.position, ...(s.reachable ? { maxOrderKrw: s.maxOrderKrw, maxMarketKrw: s.maxMarketKrw } : {}) });
}

async function startSlot(id, { onConfirmed = null } = {}) {
  const slot = settings.slots.find((s) => s.id === id);
  if (!slot || app.starting) return;
  if (!validateForm() && id === selected().id) return;
  if (!slotValid(slot)) {
    await confirmDialog('종목 시작', ['설정 오류를 먼저 고치세요: ' + validateSlot(slot, settings.slots, app.mode).join(', ')], { cancel: false });
    return;
  }
  if (app.errors.account.length) {
    await confirmDialog('종목 시작', ['설정 탭의 계좌 한도 값을 먼저 고치세요.'], { cancel: false });
    return;
  }
  if (!serverAllows(slot)) {
    await confirmDialog('종목 시작', [`서버 미허용 — server/.env의 ALLOWED_MARKETS를 *로 바꾸거나 ${slot.market}을 추가한 뒤 서버 재시작`], { cancel: false });
    return;
  }
  const over = limitError(slot);
  if (over) {
    await confirmDialog('종목 시작', [`시작할 수 없어요: ${over}`], { cancel: false });
    return;
  }
  const lines = [slotSummaryLine(slot), exitLine([slot]), modeLine()];
  if (marketInfo(slot.market).warning) lines.unshift('⚠ 이 마켓은 투자 유의 종목입니다.');
  if (!app.prices[slot.market]) lines.push('아직 현재가를 받지 못했습니다. 가격이 들어오면 판정합니다.');
  const sellWarn = startWarning(slot);
  if (sellWarn) lines.push(sellWarn);
  if (app.mode === 'live') lines.push('실제 자산으로 주문이 나갈 수 있습니다. 시작할까요?');
  const ok = await confirmDialog(app.mode === 'live' ? '실거래 종목 시작' : '종목 시작', lines, { okLabel: '시작', danger: app.mode === 'live' });
  if (!ok) return;
  onConfirmed?.();
  await runStarts([id]);
}

// 여러 슬롯 시작(진행 표시). 캔들은 요청 줄에서 차례로 받는다
async function runStarts(ids) {
  if (!(await ensureArmed())) return;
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
    const u = s && strategyUnits(s.strategyId).find((x) => cache.isPending(x, s.market));
    const q = u ? client.queueInfo(candleKey(u, s.market)) : { etaMs: 0 };
    const eta = Math.ceil((q.position >= 0 ? q.etaMs : 0) / 1000 + candleCount(settings.slots.filter((x) => ids.indexOf(x.id) > done)) * ORIGIN_INTERVAL_MS / 1000);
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
  const over = stopped.filter((s) => slotValid(s) && serverAllows(s) && limitError(s));
  const ok = stopped.filter((s) => slotValid(s) && serverAllows(s) && !over.includes(s));
  if (app.errors.account.length) {
    await confirmDialog('전체 시작', ['설정 탭의 계좌 한도 값을 먼저 고치세요.'], { cancel: false });
    return;
  }
  if (!ok.length) {
    const why = [];
    if (invalid.length) why.push(`설정 오류: ${invalid.map(slotName).join(', ')}`);
    if (disallowed.length) why.push(`서버 미허용: ${disallowed.map((s) => s.market).join(', ')}`);
    for (const s of over) why.push(`${slotName(s)}: ${limitError(s)}`);
    await confirmDialog('전체 시작', ['시작할 수 있는 종목이 없습니다.', ...why], { cancel: false });
    return;
  }
  const lines = ok.map(slotSummaryLine);
  for (const s of ok) {
    const w = startWarning(s);
    if (w) lines.push(`${slotName(s)}: ${w}`);
  }
  lines.push(exitLine(ok), modeLine());
  if (disallowed.length) lines.push(`⚠ 서버 미허용(시작 안 함): ${disallowed.map((s) => s.market).join(', ')} — server/.env의 ALLOWED_MARKETS를 *로 바꾸거나 마켓을 추가한 뒤 서버 재시작`);
  if (invalid.length) lines.push(`⚠ 설정 오류(시작 안 함): ${invalid.map(slotName).join(', ')}`);
  for (const s of over) lines.push(`⚠ ${slotName(s)}(시작 안 함): ${limitError(s)}`);
  if (halt) lines.push(`⚠ 오늘은 하루 한도로 새 매수를 하지 않아요(${halt.reason}). 밤 12시에 풀려요.`);
  lines.push(`봉을 10.5초에 1번씩 받아 모두 시작까지 약 ${Math.ceil(candleCount(ok) * ORIGIN_INTERVAL_MS / 1000)}초 걸릴 수 있습니다.`);
  if (app.mode === 'live') lines.push('실제 자산으로 주문이 나갈 수 있습니다. 시작할까요?');
  const label = disallowed.length || invalid.length || over.length ? '가능한 종목만 시작' : `${ok.length}개 시작`;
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
  lines.push(exitLine(settings.slots.filter((s) => ids.includes(s.id))), modeLine());
  if (app.mode === 'live') lines.push('실제 자산으로 주문이 나갈 수 있습니다. 재개할까요?');
  const yes = await confirmDialog('실행 재개', lines, { okLabel: '재개', danger: app.mode === 'live' });
  if (!yes) return;
  await runStarts(ids);
}

// v2.6: 카드의 "매도" 버튼(그 카드 종목을 매도하고 선택). 꺼져 있으면 이유만 보여 준다
async function sellSlot(id) {
  const slot = settings.slots.find((s) => s.id === id);
  if (!slot) return;
  if (id !== settings.selectedSlotId) selectSlot(id);
  const e = engineOf(id);
  const pos = e?.state.position;
  if (!pos) return;
  if (lockReason()) {
    await confirmDialog('보유분 시장가 매도', [`지금은 매도할 수 없어요: ${lockReason()}`], { cancel: false });
    return;
  }
  const posMarket = pos.market || slot.market;
  const price = app.prices[posMarket];
  const net = price > 0 ? pos.qty * price * (1 - (e.feeRate || FEE_RATE)) : 0;
  const after = !e.running
    ? '이 종목 봇은 정지 상태라, 판 뒤에 다시 사지 않아요.'
    : e.state.signal?.on
      ? '판 뒤에는 이탈 신호가 풀릴 때까지 기다렸다가 새 사이클을 시작해요.'
      : '판 뒤에는 이 종목 봇을 멈춰요. 계속 켜 두면 평균 위일 때 바로 다시 사기 때문이에요.';
  const ok = await confirmDialog('보유분 시장가 매도', [
    `${posMarket} ${V.fmtQty(pos.qty)} ${coinOf(posMarket)}를 시장가로 모두 팔아요.`,
    net ? `예상 금액 약 ${V.fmtKrw(Math.round(net))} · 손익 약 ${V.fmtSignedKrw(Math.round(net - pos.cost)).replace('-', '−')} (${V.fmtSignedPct((net - pos.cost) / pos.cost)}) · 수수료를 뺀 값이고, 팔리는 순간 달라질 수 있어요.` : '현재가를 아직 받지 못해 예상 금액을 계산할 수 없어요.',
    app.mode === 'live' ? '실거래 모드입니다. 실제 주문이 나갈 수 있습니다.' : '모의 계좌에서 매도합니다.',
    after
  ], { okLabel: '매도', danger: true });
  if (!ok) return;
  if (!e.running) manager.sync(settings.slots);
  try {
    const r = await e.sellPosition();
    if (r && r.ok === false) throw new Error(r.error);
  } catch (err) {
    $('start-progress').textContent = `매도 실패: ${err.message}`;
  }
  renderStatus();
  renderRows();
  // (Review) 매도 뒤 매도 버튼이 숨겨지면 포커스가 body로 떨어진다 → 같은 카드의 ⚙ 설정으로
  sellFocusFallback(id);
  refreshAccount(app.mode === 'live');
}

/** 포커스가 사라졌거나 숨은 버튼에 남아 있으면 그 카드의 ⚙ 설정(없으면 본문)으로 옮긴다 */
function sellFocusFallback(id) {
  const a = document.activeElement;
  if (a && a !== document.body && a.isConnected && !a.hidden && !a.closest('[hidden]')) return;
  if (document.querySelector('dialog[open]')) return;
  const li = document.querySelector(`#slot-list li[data-id="${id}"]`);
  (li?.querySelector('.card-settings') || li?.querySelector('.card-main'))?.focus();
}

// ---------- 종목 설정 창(v2.6) ----------
function openSettings(id, returnFocus = null) {
  const slot = settings.slots.find((s) => s.id === id);
  if (!slot || isSlotDialogOpen()) return;
  if (id !== settings.selectedSlotId) selectSlot(id);
  // 창 안 내용은 선택 종목 기준으로 이미 그려져 있다(renderSelected). 새 요청 없음
  updateButtons();
  openSlotDialog($('slot-dialog'), {
    slotId: id,
    returnFocus,
    fallbackFocus: (sid) => document.querySelector(`#slot-list li[data-id="${sid}"] .card-main`) || document.querySelector('#slot-list .card-main')
  });
}

function initSlotDialog() {
  $('slot-dialog-x').addEventListener('click', () => closeSlotDialog());
  $('slot-dialog-close').addEventListener('click', () => closeSlotDialog());
  initSheetKeyboard($('slot-dialog'));
}

// ---------- 지금 매수 / 추가 매수(v2.2) ----------
/** 매수 버튼을 켤 수 있는지. quiet: 안내 문구 없이 끄기만(마켓 없음) */
function buyAvailability(slot) {
  if (!manager || !slot?.market) return { ok: false, reason: '마켓 없음', quiet: true };
  if (lockReason()) return { ok: false, reason: lockReason() };
  if (slotView(slot).signal === 'on') return { ok: false, reason: SIGNAL_BUY_MSG };
  if (!(app.prices[slot.market] > 0)) return { ok: false, reason: '현재가 대기' };
  const e = engineOf(slot.id);
  if (manager.limits.halted || (e?.running && e.state.exitOnly)) return { ok: false, reason: '오늘 계좌 한도로 신규 매수 중단' };
  if (app.mode === 'live') {
    if (!monitor?.state?.reachable) return { ok: false, reason: '로컬 서버 연결 안 됨' };
    if (!app.liveToken) return { ok: false, reason: '로컬 토큰 없음' };
    if (!serverAllows(slot)) return { ok: false, reason: '서버 허용 마켓이 아닙니다' };
  }
  if (guardTripped()) return { ok: false, reason: LOSS_HALT_MSG };
  if (e?.state.buyBlock) return { ok: false, reason: `${e.state.buyBlock} — 새 매수를 멈췄어요` };
  if (app.buying) return { ok: false, reason: '매수 처리 중' };
  return { ok: true };
}

function buyModel(slot, openedWithPos) {
  const e = engineOf(slot.id);
  const pos = e?.state.position || null;
  const live = app.mode === 'live';
  const s = monitor?.state || {};
  // 도는 사이클의 돈은 첫 매수 때 정한 값이다(봇의 한도 검사와 같게)
  const view = slotView(slot);
  const params = { ...slotParams(slot), budgetKrw: view.budget, splits: view.splits };
  const feeRate = e?.feeRate || FEE_RATE;
  const slotMax = live ? slot.safety.maxOrderLive : slot.safety.maxOrderPaper;
  const maxOrderKrw = minPositive(slotMax, live && s.reachable ? s.maxOrderKrw : 0);
  const availableKrw = app.lastBalance ? app.lastBalance.krw : NaN;
  const price = app.prices[slot.market] || 0;
  const add = !!pos;
  const modeText = live ? (s.dryRun ? '(실거래 · 서버 DRY-RUN)' : '(실거래)') : '(모의)';
  const limitCheck = view.unknown ? { ok: false, reason: TOTAL_UNKNOWN_MSG } : view.wait === 'poor' && view.auto ? { ok: false, reason: view.poorMsg } : e?.running && e.state.exitOnly ? { ok: false, reason: '오늘은 계좌 한도로 새 매수 안 함' } : manager.limits.canBuy({ addTo: add });
  const daily = `오늘 주문 ${manager.limits.count}/${settings.account.dailyMaxOrders}회(전 종목 합산)`;
  const limitsText = `이 종목 남은 한도 ${view.auto ? '예상 ' : ''}${V.fmtKrw(budgetLeft({ params, position: pos, feeRate }))} · 가능 KRW ${Number.isFinite(availableKrw) ? V.fmtKrw(Math.floor(availableKrw)) : '-'} · 1회 최대 ${maxOrderKrw > 0 ? V.fmtKrw(maxOrderKrw) : '제한 없음'} · ${daily}${live && s.reachable && s.dailyMaxOrders ? ` · 서버 하루 매수 최대 ${s.dailyMaxOrders}회` : ''}`;
  let startAfterBlocked = '';
  if (!slotValid(slot)) startAfterBlocked = `설정 오류로 봇을 시작할 수 없습니다: ${validateSlot(slot, settings.slots, app.mode).join(', ')}`;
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
    feeRate,
    position: pos,
    coin: coinOf(slot.market),
    cycle: e?.state.cycle || null,
    rule: view.rule,
    params,
    running,
    defaultKrw: defaultBuyKrw({ params, position: pos, rule: view.rule, maxOrderKrw, feeRate }),
    limitCheck,
    limitsText,
    strategyNote: `${view.signal === 'on' ? `⚠ ${SIGNAL_BUY_MSG}. ` : ''}${running ? '봇 실행 중' : '봇을 시작하면'}: ${view.rule === CYCLE_RULE ? `산 가격에서 ${params.stopPct}% 내려오거나 하루 봉이 ${MA_DAYS}일 평균 아래로 마감하면 손해여도 모두 팔아요.` : view.rule === BREAKOUT_RULE ? `고점에서 ${params.trailPct}% 내려오면 손해여도 모두 팔아요.` : `평균 매입가보다 ${params.takePct}% 오르면 모두 팔아요. ${view.legacy ? '' : '쓸 돈을 다 쓰고 60분 안에 못 팔거나, '}이탈 신호가 오전 9시에 확정되면 손해여도 모두 팔아요.`}`,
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

async function submitBuy(slot, expectAdd, { krw, startAfter, progress = () => {} }) {
  app.buying = true;
  updateButtons();
  scheduleRows();
  try {
    if (!(await ensureArmed())) return { ok: false, error: '실거래 진입 확인을 취소했습니다' };
    const name = slotName(slot);
    // (Review) 체결 뒤 봇 시작은 캔들 요청을 기다린다 — 브라우저 실행은 Origin 한도(10초 1회) 줄에서 10~20초 걸릴 수 있어 "주문 중…"에 멈춘 것처럼 보였다
    const onFilled = () => {
      progress('체결 · 봇 시작 중…');
      $('start-progress').textContent = `${name} ${expectAdd ? '추가 매수' : '매수'} 체결 · 봇 시작 중(시세 요청 순서를 기다리는 중 — 브라우저 실행은 10~20초 걸릴 수 있어요)`;
    };
    const send = () => manager.manualBuy(slot.id, { krw, expectAdd, expectNew: !expectAdd, startAfter, onFilled });
    const r = await send();
    if (!r.ok) return r;
    const parts = [`${name} ${expectAdd ? '추가 매수' : '매수'} 체결`];
    if (r.started) parts.push('봇 시작');
    if (r.startError) parts.push(`봇 시작 실패(${r.startError}) — 보유 · 감시 안 함`);
    else if (!engineOf(slot.id)?.running) parts.push('봇 정지 상태 — 봇이 팔지 않아요');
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
  let results;
  try {
    results = await manager.liquidateAll();
  } catch (err) {
    $('start-progress').textContent = `청산 실패: ${err.message}`;
    return;
  }
  const failed = results.filter((r) => !r.ok);
  $('start-progress').textContent = failed.length
    ? `청산 ${results.length - failed.length}/${results.length} 완료 · 실패: ${failed.map((r) => r.market).join(', ')}(로그 확인)`
    : `청산 ${results.length}건 완료`;
  renderStatus();
  refreshAccount(true);
}

function initBotButtons() {
  // 창 안 시작: 확인 창(설정 창 위에 뜸)에서 시작을 누르면 설정 창을 닫고 진행은 계좌 칸에 보인다
  $('start-btn').addEventListener('click', () => startSlot(selected().id, { onConfirmed: () => closeSlotDialog() }));
  $('stop-btn').addEventListener('click', async () => {
    await manager.stop(selected().id, '사용자 정지');
    // 정지 버튼이 숨겨지므로 포커스를 다시 켜진 폼(마켓)으로 옮긴다
    renderStatus();
    if (isSlotDialogOpen() && (document.activeElement === $('stop-btn') || document.activeElement === document.body)) {
      // 터치 기기는 검색칸에 포커스하면 키보드가 올라오므로 시작 버튼으로
      const coarse = window.matchMedia('(pointer: coarse)').matches;
      const t = [...(coarse ? [] : [$('market-search')]), $('start-btn'), $('slot-dialog-close')].find((n) => !n.disabled && !n.hidden && !n.closest('fieldset:disabled'));
      t?.focus();
    }
  });
  $('start-all-btn').addEventListener('click', startAllAction);
  $('stop-all-btn').addEventListener('click', () => manager.stopAll('전체 정지(보유 유지)'));
  $('halt-btn').addEventListener('click', async () => {
    // v2.8 휴대폰: PIN 없이, 실수로 누르지 않게 한 번만 확인
    if (app.remoteAccess && !(await confirmDialog('모두 정지', ['모든 종목을 정지해요(매도하지 않음). PIN은 필요 없어요.'], { okLabel: '모두 정지', danger: true }))) return;
    await manager.emergencyStop();
    renderStatus();
  });
  $('liquidate-btn').addEventListener('click', liquidateAction);
  $('guard-sell-btn').addEventListener('click', liquidateAction);
  $('guard-release-btn').addEventListener('click', releaseGuardAction);
  // v2.7 하단 바: 처리기는 하나로 — 원래 버튼을 대신 누른다(꺼져 있으면 click()이 아무 일도 하지 않음)
  $('bar-run-btn').addEventListener('click', (e) => {
    $(e.currentTarget.dataset.action === 'stop' ? 'stop-all-btn' : 'start-all-btn').click();
  });
  $('bar-halt-btn').addEventListener('click', () => $('halt-btn').click());
  $('del-all-btn').addEventListener('click', removeAllSlotsAction);
  $('bar-del-btn').addEventListener('click', () => $('del-all-btn').click());
  // v2.9.1 계좌 카드 상단 고정: 실거래 띠가 보이면 그 높이만큼 아래에 붙인다(숨기면 0)
  if (typeof ResizeObserver === 'function') {
    const bannerEl = $('live-banner');
    new ResizeObserver(() => document.documentElement.style.setProperty('--live-banner-h', `${bannerEl.offsetHeight}px`)).observe(bannerEl);
  }
  // v2.7 계좌 펼치기(기억하지 않음: 새로고침하면 다시 접힘)
  $('acct-toggle').addEventListener('click', () => {
    const open = $('acct-toggle').getAttribute('aria-expanded') !== 'true';
    $('acct-toggle').setAttribute('aria-expanded', String(open));
    $('acct-detail').hidden = !open;
    $('account-card').classList.toggle('open', open);
  });
  $('resume-btn').addEventListener('click', resumeAction);
  $('restore-dismiss').addEventListener('click', () => {
    app.restored = [];
    renderRestoreBanner();
  });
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
    const a = V.el('a', { href: url, download: `upbit-bot-03-log-${app.mode}${slot ? `-${slot.market}` : ''}.csv` });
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
    const ok = await confirmDialog('모의 계좌 초기화', ['모의 잔고를 1,000,000,000원(10억)으로, 모든 종목의 모의 봇 포지션·실현손익과 계좌 하루 한도를 초기화합니다. 로그는 남습니다.'], { okLabel: '초기화', danger: true });
    if (!ok) return;
    if (app.remote) {
      const r = await manager.resetPaper();
      if (!r.ok) await confirmDialog('모의 계좌 초기화', [r.message || r.code], { cancel: false });
      return;
    }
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
    if (app.remote) {
      await confirmDialog('설정 초기화', ['서버에서 실행 중이에요. 설정 탭의 "브라우저로 되돌리기" 뒤에 초기화할 수 있어요.'], { cancel: false });
      return;
    }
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
    const ok = await confirmDialog('설정 초기화', ['모든 종목 슬롯·전략 값·1회 최대 금액·계좌 한도를 기본값(종목 1개)으로 되돌리고 새로고침합니다. 모의 계좌와 로그는 유지됩니다.'], { okLabel: '초기화' });
    if (!ok) return;
    store.remove(SETTINGS_KEY);
    for (const mode of ['paper', 'live']) {
      const b = store.get(botKey(mode));
      if (b?.version === 2) store.set(botKey(mode), { ...b, slots: {}, wasRunning: [] });
    }
    location.reload();
  });

  $('clear-data-btn').addEventListener('click', async () => {
    if (app.remote) {
      await confirmDialog('저장 데이터 전체 삭제', ['서버에서 실행 중이에요. 설정 탭의 "브라우저로 되돌리기" 뒤에 지울 수 있어요.'], { cancel: false });
      return;
    }
    const ok = await confirmDialog('저장 데이터 전체 삭제', ['설정·모의 계좌·로그·봇 상태를 모두 지우고 새로고침합니다. (API 키는 원래 저장하지 않습니다)'], { okLabel: '삭제', danger: true });
    if (!ok) return;
    if (manager.runningCount) manager.stopAll('데이터 삭제');
    store.clearAll();
    tokenStore.clear();
    location.reload();
  });
}

// ---------- 백테스트(선택 슬롯) ----------
const BT_DAYS = 30;
async function runBt() {
  const slot = selected();
  const p = slot.params[slot.strategyId];
  const err = $('backtest-error');
  const auto = isTotal(slot);
  const plan = auto ? slotPlan(slot, moneyInput(slot)) : null;
  const v = validateParams(slot.strategyId, p, budgetModeOf(slot, app.mode));
  if (auto && !plan?.ok) { err.textContent = plan ? poorMsg({ budgetMode: 'total', plan, stopPct: p.stopPct }) : TOTAL_UNKNOWN_MSG; return; }
  if (!slot.market) { err.textContent = '마켓을 먼저 고르세요'; return; }
  if (!v.ok) { err.textContent = v.errors.join(' · '); return; }
  if (!(settings.slippage >= 0 && settings.slippage <= 0.5)) { err.textContent = '체결 차이 설정을 확인하세요'; return; }
  err.textContent = '';
  const btn = $('backtest-btn');
  btn.disabled = true;
  const total = Math.ceil((BT_DAYS * 96) / 200);
  const started = Date.now();
  let got = 0;
  const showWait = () => {
    btn.textContent = `15분봉 받는 중 ${Math.min(got + 1, total)}/${total}(${Math.round((Date.now() - started) / 1000)}초째)`;
  };
  showWait();
  const timer = setInterval(showWait, 500);
  try {
    // 가장 낮은 순위로 받는다. 최근 200개와 하루 봉은 화면·봇과 같은 캐시를 쓴다
    const days = confirmedOnly(await cache.get(TREND_UNIT, slot.market, { priority: 2 }), TREND_UNIT, Date.now());
    let bars = confirmedOnly(await cache.get(BAR_UNIT, slot.market, { priority: 2 }), BAR_UNIT, Date.now());
    got = 1;
    while (got < total && bars.length) {
      const older = await client.getCandles(BAR_UNIT, slot.market, 200, new Date(bars[0].t).toISOString().slice(0, 19), { priority: 2 });
      const add = older.filter((b) => b.t < bars[0].t);
      if (!add.length) break;
      bars = [...add, ...bars];
      got += 1;
    }
    // 총자산으로 자동: 지금 총자산(한도에 걸리면 그 금액)으로 시작해 사이클마다 다시 계산한다
    const start = auto ? { ...p, budgetKrw: plan.capped ? plan.budget : plan.share } : p;
    const caps = auto && plan.capped ? { maxMarketKrw: plan.budget } : {};
    const r = runBacktest(bars, start, { days, total: auto, caps, reinvest: !!slot.reinvest, feeRate: FEE_RATE, slippage: settings.slippage / 100 });
    if (!r.equity.length) throw new Error('봉이 모자란 종목이에요');
    if (selected().id === slot.id) {
      app.backtest = { ...r, market: slot.market };
      V.renderBacktest($('backtest-result'), r);
    }
  } catch (e) {
    err.textContent = e.status === 418 ? '업비트가 요청을 일시 차단했습니다' : `백테스트를 하지 못했습니다(${e.message}). 잠시 후 다시 시도하세요.`;
  } finally {
    clearInterval(timer);
    btn.disabled = false;
    btn.textContent = '백테스트 실행';
  }
}

// ---------- 모드·로컬 서버 ----------
function serverBase() {
  // v2.8 휴대폰 원격 화면은 같은 출처(PC 서버가 tailscale serve로 보여 줌)
  if (app.remoteAccess) return '';
  const typed = (settings.serverBase || '').trim().replace(/\/$/, '');
  if (typed) return typed;
  return isServedLocally() ? '' : null;
}

function liveEligibility() {
  if (!isTopWindow()) return { ok: false, reason: '블로그에 삽입된 화면에서는 실거래를 쓸 수 없습니다. PC에서 로컬 서버를 실행하고 http://127.0.0.1:8787/ 을 새 창으로 여세요.' };
  const s = monitor.state;
  const local = (isServedLocally() && !settings.serverBase) || !!app.remoteAccess;
  if (!local && !(s.reachable && s.allowPagesOrigin)) {
    return { ok: false, reason: '실거래는 PC에서 로컬 서버(apps/upbit-bot-03/server)를 실행한 뒤, 서버가 알려 주는 http://127.0.0.1:8787/ 주소에서 이 앱을 열어야 사용할 수 있습니다. API 키는 PC의 server/.env에만 둡니다.' };
  }
  if (!s.reachable) return { ok: false, reason: '로컬 서버에 연결할 수 없습니다. 서버가 실행 중인지 확인하세요.' };
  if (!s.keyConfigured) {
    return { ok: false, reason: serverHasKeys() ? '서버에 업비트 키가 없어요. 설정 › 업비트 키에서 넣으세요(서버를 다시 켜지 않아도 돼요).' : '서버에 API 키가 설정되지 않았습니다. server/.env에 키를 넣은 뒤 서버를 다시 켜세요.' };
  }
  return { ok: true };
}

function renderServerChip() {
  const s = monitor.state;
  const { text, cls } = app.remoteAccess ? remoteChipText(app.remoteDevice, s, app.mode, manager?.owner) : chipText(s, app.liveAuthFailed);
  const chip = $('server-chip');
  chip.textContent = text;
  chip.className = `chip ${cls}`;
  const elig = liveEligibility();
  $('mode-live').setAttribute('aria-disabled', String(!elig.ok && app.mode !== 'live'));
  renderLiveBanner();
  syncChipsRow();
  const notAllowed = settings.slots.filter((x) => x.market && !marketAllowed(s.allowedMarkets, x.market)).map((x) => x.market);
  $('server-detail').textContent = s.reachable
    ? `서버 v${s.version} · ${s.dryRun ? 'DRY-RUN(주문 미전송)' : '실주문'} · 키 ${s.keyConfigured ? '설정됨' : '없음'}${s.keyExpireAt ? `(만료 ${String(s.keyExpireAt).slice(0, 10)})` : ''} · 서버 1회 최대 ${V.fmtKrw(s.maxOrderKrw)} · 종목당 최대 ${V.fmtKrw(s.maxMarketKrw)} · 하루 ${s.dailyMaxOrders}회 · 허용 마켓 ${allowedMarketsLabel(s.allowedMarkets)}${notAllowed.length ? ` · 미허용 슬롯 마켓: ${notAllowed.join(', ')}` : ''}`
    : s.disabled ? '현재 주소에서는 로컬 서버를 확인하지 않습니다.' : '로컬 서버 응답 없음';
  renderServerNotes();
  updateButtons();
  scheduleRows();
}

// v2.7 하단 바 고지 문구(모드별). 휴대폰은 두 줄, 넓은 화면은 " · "로 한 줄
function renderRiskLine(live) {
  const box = $('risk-line');
  V.setText(box.querySelector('.rl-a'), live ? '실거래 · 실제 주문' : '모의투자 학습용');
  V.setText(box.querySelector('.rl-b'), live ? '손실 책임 본인' : '수익 보장 없음');
}

// 보이는 칩이 하나도 없으면 칩 줄을 통째로 숨긴다(:has 미지원 브라우저 보조)
function syncChipsRow() {
  const row = document.querySelector('.top .chips');
  if (!row) return;
  row.hidden = false;
  const any = [...row.children].some((c) => !c.hidden && getComputedStyle(c).display !== 'none');
  row.hidden = !any;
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
  // v2.12 모드별 종목 목록(브라우저 실행): 이 모드의 목록으로 바꿔 끼운다. 서버 실행이면 서버가 바꿔서 보내 준다
  let swapped = false;
  if (!app.remote) {
    const states = { paper: store.get(botKey('paper'))?.slots || {}, live: store.get(botKey('live'))?.slots || {} };
    const prevSlots = settings.slots;
    if (slotsForMode(settings, mode, states).changed) {
      saveSettings();
      swapped = prevSlots !== settings.slots;
    }
  }
  manager = makeManager(mode);
  if (swapped) afterSlotsSwapped();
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
  renderRiskLine(live);
  renderServerChip();
  renderLogs();
  renderStatus();
  refreshAccount(true);
  renderIndicators();
  scheduleRows();
}

// 모드를 바꿔 종목 목록이 바뀐 뒤: 열린 설정 창을 닫고 종목에 딸린 화면을 다시 그린다
function afterSlotsSwapped() {
  closeSlotDialog({ skipFocus: true });
  renderSelected();
  renderLogSlotOptions();
  renderCopyOptions();
  updateFeedMarkets();
  pumpCandleLoads();
}

async function requestMode(mode) {
  if (mode === app.mode) return;
  if (manager.runningCount) {
    await confirmDialog('모드 전환', ['실행 중인 종목을 모두 정지한 뒤에 모드를 바꿀 수 있습니다.'], { cancel: false });
    return;
  }
  if (lockReason()) {
    await confirmDialog('모드 전환', [`지금은 바꿀 수 없어요: ${lockReason()}`], { cancel: false });
    return;
  }
  if (mode === 'paper') {
    if (app.remote) {
      const r = await manager.setMode('paper');
      if (!r.ok) {
        await confirmDialog('모드 전환', [r.message || r.code], { cancel: false });
        return;
      }
    }
    setMode('paper');
    return;
  }
  await monitor.check();
  if (app.accountMismatch) {
    await confirmDialog('실거래 모드 안내', [`${MISMATCH_TEXT} 위 안내의 [이 브라우저 기록 지우기]를 먼저 눌러 주세요.`], { cancel: false });
    return;
  }
  const elig = liveEligibility();
  if (!elig.ok) {
    await confirmDialog('실거래 모드 안내', [elig.reason], { cancel: false });
    return;
  }
  // v2.14 오라버니 요청: 원격(휴대폰·Tailscale) 화면은 PIN·"실거래 시작" 입력 없이 바로 실거래로 바꾼다
  const token = app.remoteAccess ? 'remote' : await openLiveDialog($('live-dialog'), { base: serverBase() || '', savedToken: app.liveToken });
  if (!token) return;
  const pin = '';
  if (!app.remoteAccess) {
    app.liveToken = token;
    tokenStore.set(token);
  }
  app.liveAuthFailed = false;
  app.liveConfirmed = true;
  notifier?.resume();
  if (app.remote) {
    // 서버 실행: 서버 엔진을 실거래로(진입 확인 문구를 함께 보내 '무장')
    manager.confirmPhrase = CONFIRM_PHRASE;
    const r = await manager.setMode('live', pin ? { pin } : {});
    if (!r.ok) {
      await confirmDialog('모드 전환', [r.message || r.code], { cancel: false });
      return;
    }
  }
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
    onChange: (st) => {
      if (manager) {
        guardEngineOwner(st);
        checkAccountEpoch(st);
        renderServerChip();
        renderRunWhere();
      }
      if (remotePanel) renderRemoteSection();
      if (keysPanel) renderKeysSection();
      onNotifyServerChange();
    },
    onLost: () => {
      if (!app.remote && app.mode === 'live' && manager?.runningCount) manager.stopAll('로컬 서버 응답이 3회 연속 실패해 실거래 슬롯을 모두 정지했습니다', 'error');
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
    if (!app.remote && app.mode === 'live' && !manager.runningCount) setMode('paper');
    renderEngineBanner();
    updateButtons();
  });
  monitor.start();
}

// ---------- v2.4 카카오톡 매매 알림 ----------
let kakaoSetup = null;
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
  if (!st.configured) return [st.setup ? '○ 카카오 키 없음 — 아래에 넣어 주세요' : '○ .env에 카카오 키가 없어요(server/README ⑪)', 'off'];
  if (st.needsReconnect) return ['⚠ 카카오 재연결 필요 — [카카오 계정 연결]을 다시 눌러 주세요', 'warn'];
  if (!st.connected) return ['○ 카카오 계정 연결 안 됨', 'off'];
  const last = st.lastSentAt ? ` · 마지막 ${formatKst(Date.parse(st.lastSentAt), 'hm')} 성공` : '';
  const warn = st.refreshWarnDays != null ? ` · ⚠ ${st.refreshWarnDays}일 뒤 재연결 필요` : '';
  return [`● 연결됨 · 오늘 ${st.sentToday}/${st.dailyMax}건${last}${warn}`, st.refreshWarnDays != null ? 'warn' : 'ok'];
}

function renderNotify() {
  if (!notifier || !kakaoSetup) return;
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
  $('notify-daily').checked = n.daily;
  $('notify-token-row').hidden = !(avail && serverHasNotify() && !app.liveToken) && !notifier.paused;
  kakaoSetup.render({ status: notifyView.status, ready, busy: notifyView.busy });
  // 원격에서 다른 계정으로 바꾸려면 먼저 연결 해제(PIN)
  $('notify-connect-btn').disabled = !configured || notifyView.busy || (!!app.remoteAccess && connected);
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
    getHeaders: app.remoteAccess ? () => REMOTE_HEADERS : null,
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
  bindCheck('notify-daily', 'daily');
  kakaoSetup = createKakaoSetup({
    $,
    notifier,
    confirm: confirmDialog,
    askPin: ({ title, lines, message }) => openAuthDialog($('auth-dialog'), { title, lines, message, need: { pin: true, phrase: null }, okLabel: '확인', danger: true }),
    setMsg: (text) => { notifyView.msg = text; renderNotify(); },
    run: notifyAction,
    onChanged: refreshNotifyStatus
  });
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
    const ok = await confirmDialog('카카오 연결 해제', ['서버에 저장된 카카오 토큰을 지웁니다. 카카오 쪽 앱 연결까지 끊으려면 카카오톡 설정 > 카카오계정 > 연결된 서비스 관리에서 해제하세요.'], { okLabel: '해제' });
    if (!ok) return;
    const r = app.remoteAccess ? await kakaoSetup.withPin('카카오 연결 해제', (auth) => notifier.disconnect(auth)) : await notifier.disconnect();
    if (!r) return;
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

// 화면 복귀·탭 정지(freeze) 해제 때: 시세 재연결 + 오래 멈췄던 실행 슬롯 강제 재조회
function wakeUp() {
  if (app.remote) {
    manager.pollNow?.();
    pumpCandleLoads();
    return;
  }
  feed?.reconnectNow();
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
}

// 탭이 숨겨지거나 정지되기 직전: 정리(discard) 때는 beforeunload가 오지 않으므로 지금 저장한다
function flushNow() {
  try {
    if (!app.remote) manager?.flush();
  } catch (e) {
    // 저장 실패는 무시(다음 저장 때 다시)
  }
}

function initLifecycle() {
  window.addEventListener('beforeunload', (e) => {
    if (!app.remote && manager.runningCount) {
      e.preventDefault();
      e.returnValue = '봇이 실행 중입니다. 닫으면 멈춥니다.';
    }
  });
  // 인터넷이 다시 연결되면 기다리지 않고 바로 재연결
  window.addEventListener('online', () => feed?.reconnectNow());
  $('feed-chip').addEventListener('click', () => feed?.reconnectNow());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') {
      flushNow();
      return;
    }
    wakeUp();
  });
  // v2.5 (A) Page Lifecycle(크롬·엣지): 브라우저가 탭을 멈췄다(freeze) 깨우면(resume) 기록하고 바로 다시 판정
  document.addEventListener('freeze', () => {
    app.frozenAt = Date.now();
    flushNow();
  });
  document.addEventListener('resume', () => {
    const from = app.frozenAt;
    app.frozenAt = 0;
    if (from && !app.remote && manager?.runningCount) {
      addLog({ at: Date.now(), mode: app.mode, kind: 'warn', market: '', msg: `브라우저가 탭을 멈췄다가 다시 깨움(${formatKst(from, 'hm')}~${formatKst(Date.now(), 'hm')}) — 그 사이 신호는 소급하지 않음` });
    }
    wakeUp();
  });
}

// ---------- v2.5 탭 하나만 실행 ----------
// 같은 주소를 두 탭으로 열면 엔진이 둘 생겨 같은 잔고로 중복 매수할 수 있다. Web Locks(탭이 닫히면 자동 해제)를 쓰고,
// 없으면 BroadcastChannel로 먼저 연 탭에 묻는다. 나중에 연 탭은 보기 전용(시작·매수 잠금)
const TAB_LOCK = 'upbit-bot-03-engine';

function acquireTabLock() {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
  if (locks?.request) {
    return new Promise((resolve) => {
      let decided = false;
      locks.request(TAB_LOCK, { ifAvailable: true }, (lock) => {
        decided = true;
        if (!lock) {
          resolve('secondary');
          // 먼저 연 탭이 닫히면 차례가 온다
          locks.request(TAB_LOCK, () => {
            onTabLockFreed();
            return new Promise(() => {});
          }).catch(() => {});
          return undefined;
        }
        resolve('primary');
        return new Promise(() => {}); // 이 탭이 닫힐 때까지 잡고 있는다
      }).catch(() => { if (!decided) resolve('primary'); });
    });
  }
  if (typeof BroadcastChannel === 'undefined') return Promise.resolve('primary');
  return new Promise((resolve) => {
    const ch = new BroadcastChannel(TAB_LOCK);
    let role = null;
    ch.onmessage = (ev) => {
      if (ev.data === 'who' && role === 'primary') ch.postMessage('me');
      else if (ev.data === 'me' && !role) {
        role = 'secondary';
        resolve(role);
      } else if (ev.data === 'bye' && role === 'secondary') onTabLockFreed();
    };
    ch.postMessage('who');
    setTimeout(() => {
      if (role) return;
      role = 'primary';
      window.addEventListener('pagehide', () => ch.postMessage('bye'));
      resolve(role);
    }, 300);
  });
}

function onTabLockFreed() {
  if (app.tabRole !== 'secondary') return;
  app.tabRole = 'freed';
  renderEngineBanner();
}



// ---------- v2.5 (B) 서버 실행: 실행 주체 정하기 · 원격 보기 · 옮기기/되돌리기 ----------
const ENGINE_OWNER_KEY = 'engineOwner';

/** 이 화면을 로컬 서버가 직접 보여 주는지(서버 실행 기능은 http://localhost 화면에서만) */
function servedByServer() {
  if (app.remoteAccess) return isTopWindow();
  return isServedLocally() && !settings.serverBase && isTopWindow();
}

function serverHasEngine() {
  const s = monitor?.state;
  return !!(s?.reachable && Array.isArray(s.features) && s.features.includes('engine'));
}

/**
 * 시작할 때 한 번: 서버가 엔진을 돌리는 중이면 원격 보기(브라우저 엔진을 만들지 않음), 아니면 이 탭이 실행(탭 하나만)
 * @returns {Promise<'paper'|'live'|null>} 원격 보기면 서버 모드
 */
async function decideEngine() {
  // v2.8 휴대폰 원격 화면: 휴대폰 브라우저는 절대 엔진을 돌리지 않는다 — 늘 서버 상태 보기·조작(서버 실행이 아니면 잠금)
  if (app.remoteAccess) {
    const h = await monitor.check();
    startRemote(h.engine?.mode || 'paper');
    if (app.remoteAccess.paired) await manager.load();
    return manager.mode || h.engine?.mode || 'paper';
  }
  if (servedByServer()) {
    const h = await monitor.check();
    if (h.reachable && h.engine?.owner === 'server') {
      startRemote(h.engine.mode);
      if (app.liveToken) await manager.load();
      return manager.mode || h.engine.mode || 'paper';
    }
    if (!h.reachable) {
      // 서버가 엔진을 돌리는지 알 수 없다 — 이 탭이 함부로 시작하지 않게 잠근다(모의는 확인 후 허용)
      app.engineUncertain = true;
    } else if (store.get(ENGINE_OWNER_KEY)) {
      store.remove(ENGINE_OWNER_KEY);
    }
  }
  app.tabRole = await acquireTabLock();
  return null;
}

/**
 * 이 탭이 브라우저 엔진(또는 보기 전용)인데 서버가 실행 주체가 됐으면(다른 브라우저·프로필에서 옮김, 서버 재시작 후 이어서 실행 등)
 * 이 탭의 엔진을 멈추고(매도 없음) 새로고침해 원격 보기로 바꾼다 — 같은 잔고로 두 엔진이 돌지 않게.
 * 서버가 다시 응답하고 실행 주체가 없으면 '서버 상태 확인 불가' 잠금을 푼다
 */
function guardEngineOwner(st) {
  if (app.remote || app.engineReloading || !servedByServer() || !st?.reachable) return;
  if (st.engine?.owner === 'server') {
    app.engineReloading = true;
    try {
      if (manager.runningCount) manager.stopAll('서버에서 실행 중이라 이 탭의 실행을 멈춤(보유 유지)');
      if (canWrite()) manager.flush();
    } catch (e) {
      // 새로고침으로 넘어간다
    }
    location.reload();
    return;
  }
  if (app.engineUncertain) {
    app.engineUncertain = false;
    renderEngineBanner();
    updateButtons();
    scheduleRows();
  }
}

// ---------- v2.17 업비트 계정 바꾸기: 이 브라우저에 남은 기록 ----------
const MISMATCH_TEXT = '이 브라우저에 다른 계정의 기록이 있어요.';

/** 이 브라우저에 매매 기록(보유·실현손익·체결 로그)이 있는지 */
function hasLocalRecords() {
  const states = allStates();
  const held = ['paper', 'live'].some((m) => Object.values(states[m] || {}).some((s) => s?.position || s?.realizedPnl));
  return held || ['paper', 'live'].some((m) => (app.logs[m] || []).some((l) => l.kind === 'buy' || l.kind === 'sell'));
}

/**
 * 서버의 계정 표시값과 이 브라우저 기록의 표시값을 비교한다. 다른데 기록이 있으면 실거래와 서버로 옮기기를 막고 안내한다.
 * 자동으로 지우지 않는다: PC 봇과 SSH 터널로 연 AWS 봇은 주소가 같아 관계없는 기록을 지울 수 있다
 */
function checkAccountEpoch(st) {
  if (app.remote || app.wiped || app.tabRole !== 'primary' || !st?.reachable || typeof st.accountEpoch !== 'string') return;
  let mismatch = st.accountEpoch !== app.accountEpoch;
  if (mismatch && !hasLocalRecords()) {
    app.accountEpoch = st.accountEpoch;
    store.set(ACCOUNT_EPOCH_KEY, st.accountEpoch);
    mismatch = false;
  }
  if (mismatch === app.accountMismatch) return;
  app.accountMismatch = mismatch;
  if (mismatch && app.mode === 'live' && manager.runningCount) manager.stopAll('업비트 계정이 바뀌어 실거래 종목을 모두 정지했습니다(매도 없음)', 'error');
  renderEngineBanner();
  updateButtons();
  scheduleRows();
}

/** 이 브라우저의 봇 기록(설정·보유·모의 계좌·로그)을 지우고 새 표시값을 적는다. 뒤에 꼭 새로고침한다 */
function clearLocalRecords(epoch) {
  app.wiped = true; // 새로고침 전까지 아무것도 다시 저장하지 않는다
  const base = settings.serverBase;
  for (const k of [SETTINGS_KEY, botKey('paper'), botKey('live'), 'paper', 'logs:paper', 'logs:live', ENGINE_OWNER_KEY, 'engineMoveNote']) store.remove(k);
  if (base) store.set(SETTINGS_KEY, { ...defaultSettings2(), serverBase: base });
  store.set(ACCOUNT_EPOCH_KEY, epoch || '');
}

async function clearMismatchedRecords() {
  if (manager.runningCount) {
    await confirmDialog('이 브라우저 기록 지우기', ['실행 중인 종목을 모두 정지한 뒤에 지울 수 있어요.'], { cancel: false });
    return;
  }
  const ok = await confirmDialog('이 브라우저 기록 지우기', ['이 브라우저에 저장된 종목 설정·보유 기록·모의 계좌·로그를 지우고 새로고침해요. 되돌릴 수 없어요.', '서버의 기록과 업비트 계정의 코인은 그대로예요. 다른 서버(예: 다른 PC·AWS)를 같은 주소로 열어 쓰는 중이라면 그 기록일 수 있으니 확인하세요.'], { okLabel: '지우기', danger: true });
  if (!ok) return;
  const st = await monitor.check();
  if (!st.reachable || typeof st.accountEpoch !== 'string') {
    await confirmDialog('이 브라우저 기록 지우기', ['서버에 연결할 수 없어 지우지 않았어요. 잠시 뒤 다시 하세요.'], { cancel: false });
    return;
  }
  clearLocalRecords(st.accountEpoch);
  location.reload();
}

/** 계정 바꾸기가 끝난 뒤: 바꾼 계정의 기록이면 이 브라우저 기록도 지우고 새로고침 */
async function onAccountSwitched({ before, epoch, lines }) {
  if (before !== null && app.accountEpoch === before) clearLocalRecords(epoch);
  if (app.remote) manager.stopPolling();
  await confirmDialog('업비트 계정 바꾸기', lines, { cancel: false });
  location.reload();
}

function switchBlockedHere() {
  if (app.remote) return '';
  if (app.tabRole !== 'primary') return '이 앱이 다른 탭에서 실행 중이에요. 다른 탭을 닫고 이 화면을 새로고침한 뒤 다시 하세요.';
  if (manager?.runningCount || app.starting || app.buying) return '이 브라우저에서 봇이 돌고 있어요. 먼저 [모두 정지] 하세요.';
  return '';
}

function startRemote(mode) {
  app.remote = true;
  const call = app.remoteAccess
    ? createEngineApi({ base: '', auth: 'device', onDeviceAuth: onDeviceAuthLost })
    : createEngineApi({ base: serverBase() || '', getToken: () => app.liveToken });
  const m = new RemoteManager({ call, getSettings: () => settings, onState: onRemoteState });
  m.mode = mode || 'paper';
  if (app.remoteAccess) {
    m.askAuth = askRemoteAuth;
    m.whenSettled = typingDone;
  }
  manager = m;
  wireManager(m);
  m.addEventListener('logs', (ev) => {
    for (const mode2 of ['paper', 'live']) {
      app.logs[mode2].length = 0;
      app.logs[mode2].push(...(ev.detail.logs?.[mode2] || []).slice(0, MAX_LOGS));
    }
    renderLogs();
    renderRecentTrades();
  });
  m.addEventListener('conn', () => {
    if (m.down) onFeedStatus('offline', { reason: '서버 응답 없음' });
    renderEngineBanner();
    renderRunWhere();
    updateButtons();
    scheduleRows();
  });
  m.addEventListener('owner', (ev) => {
    if (app.remoteAccess) {
      // 휴대폰: 서버 실행이 끝나면 잠그고 기다리고, 다시 서버 실행이 되면 처음부터 다시 읽는다
      if (ev.detail.owner === 'server') location.reload();
      renderEngineBanner();
      renderServerChip();
      updateButtons();
      scheduleRows();
      return;
    }
    // 다른 탭에서 되돌렸다 — 새로고침해서 이 탭이 실행 주체가 될지 다시 정한다.
    // 되돌린 탭이 서버 데이터를 저장소에 다 쓴 뒤에 읽도록 잠깐 기다린다(먼저 새로고침하면 옮기기 전의 옛 값을 읽을 수 있음)
    m.stopPolling();
    setTimeout(() => location.reload(), 2000);
  });
  m.addEventListener('settings-error', (ev) => {
    $('start-progress').textContent = `설정 저장 실패: ${ev.detail.message} — 서버 값으로 되돌립니다`;
    app.remoteSettingsJson = '';
    m.pollNow();
  });
  if (app.liveToken) m.schedule(0);
}

// ---------- v2.8 휴대폰 원격 화면 ----------
const REMOTE_AUTH = '(device)'; // 원격 화면에서 "인증됨" 표시용 값(서버로 보내지 않음)

function onDeviceAuthLost() {
  if (!app.remoteAccess) return;
  app.remoteAccess.paired = false;
  app.remoteDevice = null;
  app.liveToken = '';
  renderEngineBanner();
  renderServerChip();
  updateButtons();
}

/** 글자를 넣는 칸에 커서가 있으면 입력이 끝날 때(칸을 벗어나거나 완료를 누를 때)까지 기다린다 */
function typingDone() {
  const el = document.activeElement;
  if (!el?.matches?.('input:not([type=checkbox]):not([type=radio])')) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      el.removeEventListener('blur', done);
      el.removeEventListener('change', done);
      resolve();
    };
    el.addEventListener('blur', done);
    el.addEventListener('change', done);
  });
}

/** 서버가 PIN·확인 문구를 요구할 때(pin_required·pin_wrong) */
function askRemoteAuth({ need, message, code, path }) {
  const what = {
    '/api/engine/start': '실거래 시작',
    '/api/engine/mode': '실거래 모드로 전환',
    '/api/engine/buy': '실거래 수동 매수',
    '/api/engine/sell': '실거래 매도',
    '/api/engine/liquidate': '전 종목 매도',
    '/api/engine/guard/release': '손실 한도 해제',
    '/api/engine/paper/reset': '모의 계좌 초기화',
    '/api/engine/settings': '실거래 금액·한도 바꾸기'
  }[path] || '위험 동작';
  const lines = [`휴대폰(원격)에서 ${what}을(를) 하려면 한 번 더 확인해요.`];
  if (need.pin) lines.push('PIN은 서버 .env의 REMOTE_PIN으로 정한 숫자예요. 저장하지 않아요.');
  return openAuthDialog($('auth-dialog'), { title: what, lines, need, message: code === 'pin_wrong' ? message : '', okLabel: '확인', danger: path !== '/api/engine/paper/reset' });
}

async function openPair() {
  const dev = await openPairDialog($('pair-dialog'));
  if (dev) location.reload();
}

async function loadRemoteDevice() {
  if (!app.remoteAccess?.paired) return;
  const r = await remoteFetch('GET', '/api/remote/me');
  if (r.ok) app.remoteDevice = r.device || null;
  else if (r.code === 'device_auth') onDeviceAuthLost();
  renderServerChip();
}

let remotePanel = null;
function initRemotePanel() {
  const phone = !!app.remoteAccess;
  const call = phone ? (m, p, b) => remoteFetch(m, p, b) : createEngineApi({ base: '', getToken: () => app.liveToken });
  remotePanel = createRemotePanel({ $, call, phone, confirm: confirmDialog, onLoggedOut: () => location.reload() });
  $('sec-remote').addEventListener('toggle', () => { if ($('sec-remote').open) refreshRemotePanel(); });
  $('tab-settings').addEventListener('click', () => refreshRemotePanel());
}

function serverHasRemote() {
  const s = monitor?.state;
  return !!(s?.reachable && Array.isArray(s.features) && s.features.includes('remote'));
}

/** 원격 접속 구역: 휴대폰 원격 화면이거나, PC의 localhost 화면(서버 1.3.0 이상)일 때만 */
function renderRemoteSection() {
  const show = !!app.remoteAccess || (isServedLocally() && !settings.serverBase && isTopWindow() && serverHasRemote());
  $('sec-remote').hidden = !show;
}

function refreshRemotePanel() {
  renderRemoteSection();
  if (!remotePanel || $('sec-remote').hidden) return;
  if (!app.remoteAccess && !app.liveToken) {
    $('remote-status').textContent = '로컬 토큰(.env의 LOCAL_TOKEN)을 넣으면 휴대폰 등록·기기 관리를 할 수 있어요(실행 위치·알림 칸에서 입력).';
    $('remote-status').className = 'run-where-status';
    return;
  }
  if (app.remoteAccess && !app.remoteAccess.paired) return;
  remotePanel.refresh();
}

// ---------- v2.10 설정 › 업비트 키(쓰기 전용) ----------
let keysPanel = null;
let keysShown = false;

function serverHasKeys() {
  const s = monitor?.state;
  return !!(s?.reachable && Array.isArray(s.features) && s.features.includes('keys'));
}

/** 서버 화면(PC localhost 또는 휴대폰 원격)이고 서버가 keys 기능을 알 때만. 브라우저만 쓰는 화면·옛 서버는 숨김 */
function keysSectionVisible() {
  const s = monitor?.state;
  return keysVisible({ served: servedByServer() && !!s?.reachable, features: s?.features });
}

function initKeysPanel() {
  const phone = !!app.remoteAccess;
  const call = phone ? (m, p, b) => remoteFetch(m, p, b) : createEngineApi({ base: '', getToken: () => app.liveToken });
  const askAuth = ({ title, lines, message, need }) => openAuthDialog($('auth-dialog'), { title, lines, need, message, okLabel: '확인', danger: true });
  keysPanel = createKeysPanel({
    $,
    call,
    phone,
    confirm: confirmDialog,
    askPin: (o) => askAuth({ ...o, need: { pin: true, phrase: null } }),
    askSwitch: askAuth,
    switchBlocked: switchBlockedHere,
    serverEpoch: async () => {
      const st = await monitor.check();
      return st.reachable && typeof st.accountEpoch === 'string' ? st.accountEpoch : null;
    },
    onSwitched: onAccountSwitched,
    hasToken: () => !!app.liveToken,
    browserLiveRunning: () => !app.remote && app.mode === 'live' && !!manager?.runningCount,
    onChanged: () => {
      monitor.check();
      if (app.mode === 'live') refreshAccount(true);
    }
  });
  $('sec-keys').addEventListener('toggle', () => { if ($('sec-keys').open) keysPanel.refresh(); });
  $('tab-settings').addEventListener('click', () => { if (!$('sec-keys').hidden) keysPanel.refresh(); });
  $('keys-cta-btn').addEventListener('click', openKeysSection);
}

function openKeysSection() {
  const tab = $('tab-settings');
  if (tab.getAttribute('aria-selected') !== 'true') tab.click();
  const sec = $('sec-keys');
  sec.open = true;
  keysPanel?.refresh();
  sec.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

function renderKeysSection() {
  const show = keysSectionVisible();
  const sec = $('sec-keys');
  sec.hidden = !show;
  if (!show) keysPanel?.clear();
  const noKey = show && !monitor.state.keyConfigured;
  // 키가 없으면 처음 볼 때 펼쳐 둔다(K10: 계좌 카드에도 바로 가기)
  if (show && !keysShown) {
    keysShown = true;
    if (noKey) sec.open = true;
  }
  $('keys-cta').hidden = !noKey || (!!app.remoteAccess && !app.remoteAccess.paired);
}

/** 폴링 결과 반영: 설정(바뀐 경우만), 시세, 모드, 계좌 */
function onRemoteState(st) {
  const json = JSON.stringify(st.settings2 || null);
  if (st.settings2 && json !== app.remoteSettingsJson) {
    app.remoteSettingsJson = json;
    const mine = JSON.stringify(normalizeSettings2({ ...settings }));
    if (!manager.hasPendingSettings && json !== mine) applyServerSettings(st.settings2);
  }
  if (st.mode && st.mode !== app.mode) {
    app.mode = st.mode;
    setMode(st.mode);
  }
  for (const t of Object.values(st.tickers || {})) {
    const cur = app.tickers[t.market];
    if (!cur || cur.price !== t.price || cur.ts !== t.ts) onTicker({ ...t, changePrice: 0 });
  }
  if (st.feed?.status) onFeedStatus(st.feed.status, { reason: st.feed.reason });
  if (st.restored?.length && !(app.restored || []).length) {
    app.restored = st.restored.filter((id) => settings.slots.some((s) => s.id === id));
    app.restoredWhy = st.restoredWhy || '';
    renderRestoreBanner();
  }
  renderHaltBand();
  renderGuardBanner();
  renderRunWhere();
  renderEngineBanner();
  refreshAccount();
}

function applyServerSettings(s2) {
  const next = normalizeSettings2(structuredClone(s2));
  if (!next || !next.slots.length) return;
  for (const k of Object.keys(settings)) delete settings[k];
  Object.assign(settings, next);
  settings.notify = normalizeNotifySettings(settings.notify);
  fillAccountForm();
  renderSelected();
  renderLogSlotOptions();
  renderCopyOptions();
  updateFeedMarkets();
  renderNotify();
  scheduleRows();
}

function fillAccountForm() {
  const acc = settings.account;
  $('daily-max').value = String(acc.dailyMaxOrders);
  $('dl-pct').value = String(acc.dailyLossLimit.pct);
  $('dl-on').checked = !!acc.dailyLossLimit.on;
  $('slippage').value = String(settings.slippage);
}

/** 서버 실행 실거래: 서버를 다시 켰거나 처음이면 실거래 진입 확인(3단계)을 다시 거친다 */
async function ensureArmed() {
  if (!app.remote || app.mode !== 'live' || manager.armed || manager.confirmPhrase) return true;
  // v2.14 원격 화면은 다시 묻지 않는다(서버를 다시 켠 뒤에도)
  const token = app.remoteAccess ? 'remote' : await openLiveDialog($('live-dialog'), { base: serverBase() || '', savedToken: app.liveToken });
  if (!token) return false;
  if (!app.remoteAccess) {
    app.liveToken = token;
    tokenStore.set(token);
  }
  manager.confirmPhrase = CONFIRM_PHRASE;
  app.liveConfirmed = true;
  return true;
}

function renderRunWhere() {
  const box = $('run-where');
  const show = servedByServer() && (app.remote || serverHasEngine());
  box.hidden = !show;
  if (!show) {
    V.setText($('run-hint'), app.remote ? '서버에서 실행 중 · 탭을 닫아도 계속(PC 절전 X)' : '탭을 닫으면 멈춰요(다른 탭으로 가도 계속)');
    return;
  }
  const status = $('run-where-status');
  const btn = $('run-where-btn');
  const needToken = !app.liveToken;
  $('run-where-token-row').hidden = !needToken || app.remote;
  if (app.remote) {
    const n = manager.runningCount;
    status.textContent = manager.down ? '⚠ 서버 응답 없음' : `● 이 PC 서버에서 실행 중 · ${n}종목 실행`;
    status.className = `run-where-status ${manager.down ? 'warn' : 'ok'}`;
    const over = settings.slots.length > MAX_SLOTS_BROWSER;
    V.setText($('run-where-note'), `탭·브라우저를 닫아도 계속돼요(PC가 켜져 있고 절전하지 않는 동안). 카톡 알림도 서버가 직접 보내요. 종목은 최대 ${MAX_SLOTS_BROWSER}개${over ? ` — 브라우저로 되돌리려면 종목을 ${MAX_SLOTS_BROWSER}개 이하로 줄이세요` : ''}.`);
    btn.textContent = '브라우저로 되돌리기';
    btn.className = 'btn';
    btn.disabled = !!lockReason();
    if (app.remoteAccess) {
      if (manager.owner !== 'server') {
        status.textContent = '○ 서버에서 실행 중이 아니에요';
        status.className = 'run-where-status warn';
      }
      V.setText($('run-where-note'), '휴대폰은 PC 서버에서 도는 봇을 보고 조작해요. 실행 위치 옮기기·되돌리기는 PC 화면(http://localhost:8787)에서만 할 수 있어요.');
    }
    V.setText($('run-hint'), '서버에서 실행 중 · 탭을 닫아도 계속(PC 절전 X)');
  } else {
    status.textContent = '지금: 이 브라우저 탭에서 실행';
    status.className = 'run-where-status';
    V.setText($('run-where-note'), '탭을 닫으면 봇도 멈춰요. 서버로 옮기면 탭·브라우저를 닫아도 계속 돌아요(PC가 켜져 있고 절전하지 않는 동안).');
    btn.textContent = '서버에서 실행으로 옮기기';
    btn.className = 'btn primary';
    btn.disabled = !!lockReason() || app.starting || app.buying;
    V.setText($('run-hint'), '탭을 닫으면 멈춰요(다른 탭으로 가도 계속)');
  }
}

async function tokenForMove() {
  if (app.liveToken) return app.liveToken;
  const t = $('run-where-token').value.trim();
  if (!t) {
    V.setText($('run-where-msg'), '로컬 토큰(.env의 LOCAL_TOKEN)을 넣어 주세요');
    $('run-where-token').focus();
    return '';
  }
  const r = await verifyToken(serverBase() || '', t);
  if (!r.ok) {
    V.setText($('run-where-msg'), r.message);
    return '';
  }
  $('run-where-token').value = '';
  app.liveToken = t;
  tokenStore.set(t);
  app.liveAuthFailed = false;
  notifier?.resume();
  return t;
}

/** 브라우저 → 서버: 모두 정지(매도 없음) → 저장 → 서버로 보냄 → 서버가 기억한 종목을 시작 → 새로고침해 원격 보기 */
async function moveToServer() {
  V.setText($('run-where-msg'), '');
  if (app.accountMismatch) {
    V.setText($('run-where-msg'), `${MISMATCH_TEXT} 지운 뒤에 서버로 옮길 수 있어요.`);
    return;
  }
  const token = await tokenForMove();
  if (!token) return;
  const live = app.mode === 'live';
  const ids = settings.slots.filter((s) => engineOf(s.id)?.running).map((s) => s.id);
  const lines = [
    '봇을 이 PC의 서버로 옮깁니다. 탭·브라우저를 닫아도 계속 돌아요(PC가 켜져 있고 절전하지 않는 동안).',
    ids.length ? `실행 중인 ${ids.length}종목은 잠깐 멈췄다가 서버에서 다시 시작합니다(매도하지 않음).` : '실행 중인 종목이 없어 정지 상태로 옮깁니다.',
    '설정·모의 계좌·봇 상태·최근 로그가 이 PC의 server/data로 옮겨지고, 카톡 알림은 서버가 직접 보냅니다.'
  ];
  if (live) lines.push('⚠ 실거래 모드입니다. 서버에서도 실제 주문이 나갈 수 있습니다.');
  const ok = await confirmDialog('서버에서 실행으로 옮기기', lines, { okLabel: '옮기기', danger: live });
  if (!ok) return;
  if (live && ids.length && !app.liveConfirmed) {
    const t = await openLiveDialog($('live-dialog'), { base: serverBase() || '', savedToken: app.liveToken });
    if (!t) return;
    app.liveConfirmed = true;
  }
  const btn = $('run-where-btn');
  btn.disabled = true;
  V.setText($('run-where-msg'), '옮기는 중…');
  if (manager.runningCount) manager.stopAll('서버로 옮기기 — 이 탭에서는 정지(보유 유지)');
  // 진행 중인 주문이 끝날 때까지 기다린 뒤 저장
  await manager.lock(() => null);
  manager.flush();
  const call = createEngineApi({ base: serverBase() || '', getToken: () => app.liveToken });
  const r = await call('POST', '/api/engine/import', {
    mode: app.mode,
    settings2: settings,
    bot2: { paper: store.get(botKey('paper')), live: store.get(botKey('live')) },
    paper: store.get('paper'),
    logs: { paper: app.logs.paper.slice(0, MAX_LOGS), live: app.logs.live.slice(0, MAX_LOGS) },
    resume: ids,
    accountEpoch: app.accountEpoch,
    ...(live && app.liveConfirmed ? { confirmPhrase: CONFIRM_PHRASE } : {})
  });
  if (!r.ok) {
    // 실패하면 이 탭도 정지 상태로 남는다(돈이 움직이는 쪽보다 멈추는 쪽으로) — 재개 배너로 다시 시작할 수 있다
    V.setText($('run-where-msg'), `옮기지 못했어요: ${r.message || r.code}. 이 탭의 종목은 정지 상태예요.`);
    app.restored = ids;
    renderRestoreBanner();
    btn.disabled = false;
    return;
  }
  // 브라우저 원본은 지우지 않고(되돌리기·서버 고장 대비) 표시만 남긴다
  store.set(ENGINE_OWNER_KEY, { owner: 'server', at: Date.now() });
  const fails = (r.results || []).filter((x) => !x.ok);
  if (fails.length) store.set('engineMoveNote', fails.map((f) => `${f.id}: ${f.error}`).join(' / '));
  location.reload();
}

/** 서버 → 브라우저: 서버 엔진 전체 정지(매도 없음) → 서버 데이터를 이 브라우저에 저장 → 새로고침(정지 상태 + 재개 배너) */
async function moveToBrowser() {
  const can = canReturnToBrowser(settings);
  if (!can.ok) {
    await confirmDialog('브라우저로 되돌리기', [can.error], { cancel: false });
    return;
  }
  // 서버가 계정을 바꾼 뒤라면 이 브라우저에 남은 옛 계정 기록과 섞이지 않게 먼저 지운다
  const epoch = manager.accountEpoch || '';
  const other = epoch !== app.accountEpoch;
  const ok = await confirmDialog('브라우저로 되돌리기', [
    ...(other ? ['⚠ 이 브라우저에 남아 있는 옛 계정의 기록은 지우고 서버의 기록으로 바꿔요.'] : []),
    '서버 실행을 멈추고 이 브라우저 탭에서 실행하도록 되돌립니다(매도하지 않음).',
    '실행 중이던 종목은 정지 상태로 돌아오고, [재개]를 눌러야 다시 시작해요. 이후에는 탭을 닫으면 멈춰요.'
  ], { okLabel: '되돌리기' });
  if (!ok) return;
  const r = await manager.release();
  if (!r.ok || !r.data) {
    V.setText($('run-where-msg'), `되돌리지 못했어요: ${r.message || r.code}`);
    return;
  }
  const d = r.data;
  if (other) clearLocalRecords(epoch);
  if (d.settings2) store.set(SETTINGS_KEY, d.settings2);
  for (const mode of ['paper', 'live']) {
    if (d.bot2?.[mode]) store.set(botKey(mode), d.bot2[mode]);
    if (Array.isArray(d.logs?.[mode])) store.set(`logs:${mode}`, d.logs[mode]);
  }
  if (d.paper) store.set('paper', d.paper);
  store.remove(ENGINE_OWNER_KEY);
  manager.stopPolling();
  location.reload();
}

function initRunWhere() {
  $('run-where-btn').addEventListener('click', () => (app.remote ? moveToBrowser() : moveToServer()));
  $('run-where-token').addEventListener('keydown', (e) => { if (e.key === 'Enter') moveToServer(); });
  const note = store.get('engineMoveNote');
  if (note) {
    store.remove('engineMoveNote');
    setTimeout(() => { $('start-progress').textContent = `서버에서 시작하지 못한 종목: ${note}`; }, 0);
  }
}

// ---------- v2.5 상단 실행 안내 띠(다른 탭 실행 중 · 서버 실행 토큰 · 서버 응답 없음 · 서버 확인 불가) ----------
function renderEngineBanner() {
  const band = $('engine-banner');
  const text = $('engine-banner-text');
  const input = $('engine-token');
  const btn = $('engine-banner-btn');
  let msg = '';
  let showInput = false;
  let btnText = '';
  if (app.remoteAccess) {
    if (!app.remoteAccess.paired) {
      msg = '이 휴대폰은 아직 등록되지 않았어요. PC 화면 설정 › 원격 접속 › [휴대폰 등록]을 누르고 코드를 입력하세요.';
      btnText = '이 기기 등록';
    } else if (manager?.owner && manager.owner !== 'server') {
      msg = 'PC에서 봇이 서버 실행 중이 아니에요. PC 화면(http://localhost:8787)의 설정 › 실행 위치에서 [서버에서 실행으로 옮기기]를 먼저 하세요. 휴대폰은 서버 실행만 조작할 수 있어요.';
    } else if (manager?.down) {
      msg = 'PC 서버 응답 없음 — PC가 꺼졌거나 절전 중이거나, 휴대폰 Tailscale이 꺼져 있을 수 있어요.';
    }
  } else if (app.remote) {
    if (!app.liveToken) {
      msg = '이 PC 서버에서 봇이 실행 중이에요. 화면을 보고 조작하려면 로컬 토큰(.env의 LOCAL_TOKEN)을 넣어 주세요.';
      showInput = true;
      btnText = '확인';
    } else if (manager?.authFailed) {
      msg = '로컬 토큰 인증 실패 — 토큰을 다시 넣어 주세요.';
      showInput = true;
      btnText = '확인';
    } else if (manager?.down) {
      msg = '서버 응답 없음 — 서버가 꺼졌다면 봇도 멈춘 상태예요. 서버를 다시 켜면 이어서 보여요(이 탭이 대신 실행하지 않아요).';
    }
  } else if (app.tabRole === 'secondary') {
    msg = '이 앱이 다른 탭에서 이미 실행 중이에요. 같은 잔고로 두 번 매매하지 않도록 이 탭은 보기 전용이에요.';
  } else if (app.tabRole === 'freed') {
    msg = '다른 탭이 닫혔어요. 새로고침하면 이 탭에서 실행할 수 있어요.';
    btnText = '새로고침';
  } else if (app.engineUncertain) {
    msg = '서버 상태를 확인할 수 없어요(서버가 엔진을 돌리고 있을 수 있음). 그래서 시작·재개를 잠갔어요.';
    btnText = '그래도 브라우저에서 실행(모의)';
  } else if (app.accountMismatch) {
    msg = `${MISMATCH_TEXT} 지우기 전에는 실거래와 서버로 옮기기를 할 수 없어요(모의는 계속 돼요).`;
    btnText = '이 브라우저 기록 지우기';
  }
  band.hidden = !msg;
  V.setText(text, msg);
  input.hidden = !showInput;
  btn.hidden = !btnText;
  if (btnText) btn.textContent = btnText;
}

async function onEngineBannerBtn() {
  if (app.remoteAccess) {
    if (!app.remoteAccess.paired) openPair();
    return;
  }
  if (app.tabRole === 'freed') {
    location.reload();
    return;
  }
  if (app.remote) {
    const t = $('engine-token').value.trim();
    if (!t) return;
    const r = await verifyToken(serverBase() || '', t);
    if (!r.ok) {
      V.setText($('engine-banner-text'), r.message);
      return;
    }
    $('engine-token').value = '';
    app.liveToken = t;
    tokenStore.set(t);
    app.liveAuthFailed = false;
    manager.authFailed = false;
    renderEngineBanner();
    manager.pollNow?.();
    refreshNotifyStatus();
    return;
  }
  if (app.engineUncertain) {
    const ok = await confirmDialog('브라우저에서 실행', ['서버가 이미 봇을 실행 중이면 같은 모의 잔고로 두 번 매매할 수 있어요. 서버를 쓰지 않는 게 확실할 때만 계속하세요.'], { okLabel: '브라우저에서 실행' });
    if (!ok) return;
    app.engineUncertain = false;
    renderEngineBanner();
    renderRunWhere();
    updateButtons();
    scheduleRows();
    return;
  }
  if (app.accountMismatch) await clearMismatchedRecords();
}

// ---------- 시작 ----------
async function init() {
  document.querySelectorAll('[data-risk-text], #risk-full').forEach((box) => {
    V.clear(box);
    RISK_TEXT.forEach((t) => box.append(V.el('p', { text: t })));
  });
  $('risk-more').addEventListener('click', () => $('risk-dialog').showModal());
  $('risk-close').addEventListener('click', () => $('risk-dialog').close());
  $('storage-chip').hidden = store.available;
  syncChipsRow();
  $('app-version').textContent = `v${APP_VERSION}`;
  $('app-version-2').textContent = `v${APP_VERSION}`;

  // v2.5 (A) 브라우저가 이 탭을 정리(discard)했다가 다시 연 경우(크롬·엣지)
  app.discarded = document.wasDiscarded === true;

  // v2.8 휴대폰 원격 화면인지(https + 서버 /health가 원격 채널이라고 알려 줌). 원격이면 LOCAL_TOKEN을 쓰지 않는다
  if (isTopWindow()) app.remoteAccess = await detectRemote();
  if (app.remoteAccess) {
    document.body.classList.add('is-remote');
    app.liveToken = app.remoteAccess.paired ? REMOTE_AUTH : '';
  }

  initTheme();
  initTabs();
  initForms();
  initNotify();
  initModeSwitch();
  initBotButtons();
  initSlotDialog();
  initRunWhere();
  initRemotePanel();
  initKeysPanel();
  $('engine-banner-btn').addEventListener('click', onEngineBannerBtn);
  $('engine-token').addEventListener('keydown', (e) => { if (e.key === 'Enter') onEngineBannerBtn(); });

  // 실행 주체 정하기: 로컬 서버가 엔진을 돌리는 중이면 원격 보기, 아니면 이 탭(다른 탭이 실행 중이면 보기 전용)
  const remoteMode = await decideEngine();
  setMode(remoteMode || 'paper');
  checkAccountEpoch(monitor.state);
  renderGuardBanner();
  renderLogSlotOptions();
  renderSelected();
  renderRows();
  renderEngineBanner();
  renderRunWhere();
  renderRemoteSection();
  renderKeysSection();
  if (app.remoteAccess) {
    loadRemoteDevice();
    if (!app.remoteAccess.paired) setTimeout(openPair, 0);
  }

  if (!app.remote) {
    feed = createPriceFeed({ client, onTicker, onStatus: onFeedStatus, pollMs: ORIGIN_INTERVAL_MS });
  } else {
    onFeedStatus('connecting');
  }
  // 요청이 10.5초에 1번씩만 나가므로 선택 종목 캔들(P2, 먼저 넣어 바로 나감) → 실시간 연결(P0) → 마켓 목록(하루 캐시, P2)
  // → 나머지 정지 종목 캔들(P2, 한 건씩) 순으로 줄 세운다. 실행 중 종목의 판정(P1)은 언제나 P2보다 먼저 나간다
  pumpCandleLoads();
  updateFeedMarkets();
  loadMarkets();
  initLifecycle();
  setInterval(tick, 1000);
}

init();
