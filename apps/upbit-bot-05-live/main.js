// 엔트리(비트코인·이더리움): 상태 초기화, 슬롯·매니저 연결, 이벤트 바인딩
import { createStore, tokenStore } from './lib/store.js';
import { createPublicClient, createPriceFeed, normalizeMarkets, ORIGIN_INTERVAL_MS } from './lib/upbit-public.js';
import { RULES, TREND_UNIT, BAR_UNIT } from './lib/strategies.js';
import { TREND_RULES } from './lib/trend.js';
import { runBacktest } from './lib/backtest.js';
import { formatKst } from './lib/candles.js';
import { FEE_RATE } from './lib/market-rules.js';
import { PaperBroker, LiveBroker, coinOf } from './lib/brokers.js';
import { BotManager } from './lib/bot-manager.js';
import { createCandleCache } from './lib/candle-cache.js';
import { createPriceBook } from './lib/price-book.js';
import {
  START_MARKETS, MARKET_NAMES, PARTS, PART_NAMES, SLOTS, partOf, otherPart, startLimitError, SETTINGS_KEY, botKey, loadSlotsSettings, validateSlot, validateAccount, freshAccountState, normalizeSettings2, defaultSettings2, marketAllowed
} from './lib/slots.js';
import * as V from './ui/views.js';
import { VIEW_ONLY_CARD, buyNowLines, cardView, startSellWarning } from './ui/points.js';
import { SPLIT_LATE_TEXT, partLine, trendBuyButton, trendCardView, trendStartWarning } from './ui/trend-points.js';
import { renderBoard, renderAccountSummary, acctDiffView, barRunView } from './ui/slots.js';
import { openSlotDialog, closeSlotDialog, isSlotDialogOpen, slotLockNote, initSheetKeyboard } from './ui/slot-dialog.js';
import { isServedLocally, isTopWindow, createServerMonitor, chipText, openLiveDialog, verifyToken, CONFIRM_PHRASE } from './ui/live-gate.js';
import { RemoteManager, createEngineApi, REMOTE_HEADERS } from './ui/remote.js';
import { detectRemote, createRemotePanel, openPairDialog, openAuthDialog, remoteChipText, remoteFetch } from './ui/remote-access.js';
import { createKeysPanel, keysVisible } from './ui/keys.js';
import { createNotifier, normalizeNotifySettings } from './ui/notify.js';
import { createKakaoSetup } from './ui/kakao-setup.js';
import { createWakeLock, runNote, wakeNote } from './ui/wake-lock.js';

export const APP_VERSION = '0.1.0'; // index.html의 importmap·스크립트 버전과 같게 유지

const RISK_TEXT = [
  '이 앱은 개인 학습·실험용으로 만든 도구이며 투자 권유나 자문이 아닙니다. 가상자산은 가격 변동이 매우 크고 원금 전액을 잃을 수 있습니다.',
  '돈의 반은 단타(하루 돌파 규칙), 반은 추세 규칙으로 굴립니다. 추세 몫에는 손절이 없습니다. 하루 한 번 오전 9시에만 봐서, 낮에 크게 떨어져도 다음 오전 9시까지 팔지 않습니다. 하루 사이 20% 떨어지면 추세로 든 돈도 그만큼 줄어듭니다. 전체 손실 한도는 새로 사는 것만 멈추고, 들고 있는 것을 팔지는 않습니다. 과거 시험에서 단타만 할 때보다 늘 낫지는 않았고, 2022년 같은 내림장에서는 더 나빴습니다.',
  '두 몫이 같은 코인을 함께 들 수 있습니다. 업비트 앱에서 비트코인이나 이더리움을 직접 팔면 어느 몫을 판 것인지 봇이 알 수 없으니, 팔 때는 이 화면의 [매도]를 쓰십시오.',
  '앱에 포함된 하루 돌파 규칙과 백테스트 결과는 과거 데이터에 기반한 것으로 미래 수익을 보장하지 않습니다. 과거 시험에서 열 번 중 여섯 번 넘게 손해였고, 비교한 여러 규칙 가운데 고른 것이라 실제 성적은 더 나쁠 수 있습니다. 단타 몫은 산 가격에서 5% 내려오면 손절하고, 오전 9시마다 봐서 손해이거나 지난 하루 내렸으면 팔고, 이익이고 지난 하루도 올랐으면 하루 더 들고 갑니다. 며칠 들고 가기도 합니다(길면 열흘 넘게). 급락 때는 5%보다 더 잃을 수 있고, 봇이 꺼져 있거나 정지 중이면 팔지 않습니다.',
  '실거래 모드에서 발생하는 모든 주문과 그 결과(손실, 수수료, 프로그램 오류·네트워크 장애·거래소 장애로 인한 손해 포함)에 대한 책임은 전적으로 사용자에게 있습니다.',
  '이 프로그램은 각 사용자가 자기 PC에 직접 설치해 본인 계좌·본인 API 키로 쓰는 도구입니다. 모든 거래는 본인 판단이며 책임도 본인에게 있습니다. 배포자는 사용자의 API 키·자산에 접근하지 않으며, 투자 손실이나 키 관리 소홀로 생긴 손해에 책임지지 않습니다.',
  'API 키는 본인 PC의 server/.env에만 보관하고, 출금 권한을 절대 부여하지 마십시오. 유출이 의심되면 즉시 업비트에서 키를 삭제하십시오.',
  '이 앱은 업비트(두나무)와 관련이 없는 비공식 도구입니다.'
];

const MAX_LOGS = 2000;
const MARKET_CACHE_MS = 24 * 3600 * 1000;
const FEED_TEXT = {
  connecting: ['○ 시세 연결 중', ''],
  live: ['● 실시간', 'ok'],
  polling: ['◐ 실시간 끊김 · 폴링 중(약 10~30초 간격 — 가격 판단이 늦어질 수 있음)', 'warn'],
  offline: ['⚠ 시세 연결 실패, 재시도 중', 'warn']
};
const STATUS_TEXT = { stopped: '정지', waiting: '실행 중 · 대기(미보유)', holding: '실행 중 · 보유 중', error: '오류' };

const $ = (id) => document.getElementById(id);
const store = createStore();

// ---------- 설정(v2: 슬롯 + 계좌) ----------
const settings = loadSlotsSettings(store);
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
  liveToken: tokenStore.get(),
  liveAuthFailed: false,
  liveBalance: null,
  lastBalance: null,
  lastAccountAt: 0,
  lastAriaAt: 0,
  accountTrail: null,
  rowsPending: false,
  lastRowsAt: 0,
  starting: false,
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
  errors: { safety: [], account: [] }
};

// 브라우저에서 부르면 업비트 'Origin 요청 10초당 1회' 한도가 걸리므로 모든 요청을 그 간격으로, 우선순위 줄에 세운다
const client = createPublicClient({ minIntervalMs: ORIGIN_INTERVAL_MS });
// 엔진(오늘 봉 확인)과 백테스트가 함께 쓰는 캔들. 엔진은 늘 새로 받는다
const cache = createCandleCache({ fetchCandles: (unit, market, opts) => client.getCandles(unit, market, 200, undefined, opts) });
// 받은 시각과 업비트 시각을 함께 두는 시세 장부. 매매는 여기의 새 시세와 시각으로만 한다
const quotes = createPriceBook();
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
function marketInfo(market) {
  return app.markets.find((m) => m.market === market) || { market, korean: MARKET_NAMES[market] || '', english: '' };
}

const coinName = (market) => marketInfo(market).korean || market;

/** 몫을 앞에 붙인 이름: '추세 비트코인' */
function slotName(slot) {
  return `${PART_NAMES[partOf(slot.id)]} ${coinName(slot.market)}`;
}

function otherModeStates() {
  // 원격 보기: 다른 모드 상태는 서버가 갖고 있다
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
  // 연결이 잠깐 끊겨도 시험 모드였는지는 잊지 않는다(시험 모드의 현금과 실제 현금을 섞지 않게)
  if (!s.reachable) return s.dryRun ? { dryRun: true } : {};
  return { maxOrderKrw: s.maxOrderKrw, maxMarketKrw: s.maxMarketKrw, buysLeft: s.buysLeft, dryRun: !!s.dryRun };
}

function slotValid(slot) {
  return validateSlot(slot).length === 0;
}

// ---------- 공통 UI ----------
const DOUBLE_TAP_MS = 500;
function confirmDialog(title, lines, { okLabel = '확인', danger = false, cancel = true } = {}) {
  const dlg = $('confirm-dialog');
  $('confirm-title').textContent = title;
  const body = $('confirm-body');
  V.clear(body);
  for (const line of lines) body.append(line instanceof Node ? line : V.el('p', { text: line }));
  const ok = $('confirm-ok');
  const no = $('confirm-cancel');
  ok.textContent = okLabel;
  ok.className = `btn ${danger ? 'danger' : 'primary'}`;
  no.hidden = !cancel;
  const openedAt = performance.now();
  return new Promise((resolve) => {
    const done = (v) => {
      ok.onclick = no.onclick = null;
      dlg.onclose = null;
      if (dlg.open) dlg.close();
      resolve(v);
    };
    // 카드 버튼을 두 번 누른 둘째 누름이 막 열린 창의 확인 버튼에 닿아도 확인한 것으로 보지 않는다
    ok.onclick = () => { if (!cancel || performance.now() - openedAt >= DOUBLE_TAP_MS) done(true); };
    no.onclick = () => done(false);
    // 바로 앞 창을 닫은 알림이 늦게 와도 새로 연 창을 닫지 않는다
    dlg.onclose = () => { if (!dlg.open) done(false); };
    dlg.showModal();
    body.scrollTop = 0;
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
    if (entry.mode === app.mode && slot) announce(`${slotName(slot)} ${entry.kind === 'buy' ? '매수' : '매도'} 체결`);
  } else if (entry.kind === 'error' && entry.mode === app.mode && slot) {
    announce(`${slotName(slot)} 오류: ${entry.msg}`);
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
  for (const s of settings.slots) sel.append(V.el('option', { value: s.id, text: `${slotName(s)}` }));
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
  renderSelectedHeader();
  renderLogSlotOptions();
  renderRestoreBanner();
  renderGuardBanner();
  scheduleRows();
}

// ---------- 시세 ----------
function onTicker(t) {
  if (!(t.price > 0) || !START_MARKETS.includes(t.market)) return;
  app.prices[t.market] = t.price;
  app.tickers[t.market] = t;
  // 서버 실행이면 매매는 서버가 한다. 늦게 온 옛 시세는 보여만 주고 매매에는 쓰지 않는다
  if (!app.remote && quotes.note(t)) manager.onPrice(t.market);
  if (t.market === selected().market) {
    renderDialogPrice();
    announcePrice();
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
  $('price-live').textContent = `${coinName(selected().market)} ${V.fmtPrice(t.price)}원, ${V.fmtPct(t.changeRate)}`;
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
  $('feed-reason').textContent = s === 'offline' && why ? `원인: ${why} — 칩을 누르면 바로 다시 연결해요` : '';
  if (why) console.warn('[시세]', s, why);
}

// ---------- 종목 설정 창의 현재가(v2.9.2) ----------
// 이미 받은 실시간 시세만 쓴다(새 요청 없음). 등락률은 카드와 같은 전일 종가 대비
function renderDialogPrice() {
  const market = selected().market;
  const t = app.tickers[market];
  const has = t?.price > 0;
  const cls = has ? V.trendClass(t.changeRate) : '';
  V.setText($('dlg-price'), has ? `${V.fmtPrice(t.price)}원` : '불러오는 중…', cls);
  V.setText($('dlg-price-chg'), has && Number.isFinite(t.changeRate) ? V.fmtSignedPct(t.changeRate, 2) : '', cls);
  const pc = t?.prevClose || 0;
  V.setText($('dlg-prev-close'), pc > 0 ? `전일 종가 ${V.fmtPrice(pc)}원` : '');
  V.setText($('dlg-price-note'), has && app.feedStatus === 'offline' ? '시세 끊김 · 마지막 가격' : '');
}

// ---------- 최근 매매(선택 종목, 로그 탭 위쪽) ----------
function renderRecentTrades() {
  const slot = selected();
  const ul = $('recent-trades');
  V.clear(ul);
  const trades = app.logs[app.mode].filter((l) => (l.kind === 'buy' || l.kind === 'sell') && V.logMatchesSlot(l, slot)).slice(0, 3);
  $('recent-empty').hidden = trades.length > 0;
  for (const l of trades) {
    const buy = l.kind === 'buy';
    ul.append(V.el('li', {}, [
      V.el('span', { class: buy ? 't-buy' : 't-sell', text: buy ? `▲ ${l.buy === 'now' ? '바로 매수' : '매수'}` : '▼ 매도' }),
      V.el('span', { text: `${V.fmtPrice(l.price)}원` }),
      V.el('span', { class: 'muted', text: formatKst(l.at, 'datetime') })
    ]));
  }
}

// ---------- 종목 보드(카드) ----------
function slotCard(slot) {
  if (!app.remote && app.tabRole !== 'primary') return VIEW_ONLY_CARD;
  const e = engineOf(slot.id);
  const stale = app.remote ? manager.down || app.feedStatus === 'offline' : !quotes.fresh(slot.market);
  const trend = partOf(slot.id) === 'trend';
  return (trend ? trendCardView : cardView)({
    ...(trend ? { trendBuy: accountData().trendBuy !== false, barLate: !!e.barLate, short: !!shortOf(slot.market), waitSplit: !!manager.splitWaiting } : {}),
    state: e.state,
    now: app.remote ? Date.now() : quotes.now(),
    price: app.prices[slot.market],
    plan: manager.planView(slot.id),
    running: e.running,
    feeRate: e.feeRate,
    halted: !!guardTripped(),
    stale,
    skewed: !app.remote && quotes.skewed
  });
}

/** 계좌 상태(브라우저 실행과 서버 실행이 같은 모양) */
const accountData = () => manager?.data?.account || manager?.account || {};
/** 업비트에 봇 기록보다 적은 코인이면 { at, qty } */
const shortOf = (market) => accountData().short?.[coinOf(market)] || null;

/** 사고파는 중인지. 서버가 다시 켜진 뒤 파는 것만 하는 종목은 [시작]을 눌러야 다시 산다 */
const trading = (e) => !!e?.running && !e.state.sellOnly;

const BOARDS = { swing: 'slot-list', trend: 'slot-list-trend' };

function slotRows() {
  const sel = selected();
  const lock = lockReason();
  return settings.slots.map((slot) => {
    const e = engineOf(slot.id);
    const info = marketInfo(slot.market);
    const t = app.tickers[slot.market];
    const view = slotCard(slot);
    const badges = [];
    const allowed = serverAllows(slot);
    const valid = slotValid(slot);
    if (!allowed) badges.push({ text: '서버 미허용', cls: 'live' });
    if (info.warning) badges.push({ text: '유의', cls: 'warn' });
    // v2.6: 설정 창을 값이 틀린 채로 닫으면 카드에 표시
    if (!valid) badges.push({ text: '설정 오류', cls: 'warn' });
    const diff = slotAcctDiff(slot);
    if (shortOf(slot.market)) badges.push({ text: '수량 모자람', cls: 'live' });
    else if (diff.badge) badges.push(diff.badge);
    const priceText = t?.price > 0 ? `, ${V.fmtPrice(t.price)}원 ${V.fmtPct(t.changeRate)}` : '';
    return {
      id: slot.id,
      name: slotName(slot),
      code: coinOf(slot.market),
      price: t?.price,
      changeRate: t?.changeRate,
      view,
      badges,
      running: trading(e),
      sellOnly: e.running && !!e.state.sellOnly,
      selected: slot.id === sel.id,
      toggleDisabled: !!lock || (!trading(e) && (app.starting || !valid || !allowed)),
      toggleTitle: lock || (!allowed ? '서버 허용 마켓이 아니에요' : !valid ? '설정 오류를 먼저 고치세요' : ''),
      sellVisible: !!e.state.position,
      sellDisabled: !!lock,
      sellTitle: lock,
      buyVisible: partOf(slot.id) === 'swing' && !e.state.position,
      buyWhy: partOf(slot.id) === 'swing' ? buyNowOf(slot).why : '',
      ariaLabel: `${slotName(slot)}${priceText}, ${trading(e) ? '실행 중' : e.running ? '파는 것만 하는 중' : '정지'}, ${view.aria}${diff.diff ? `, ${diff.badge.aria}` : ''}${slot.id === sel.id ? ', 선택됨' : ''}`
    };
  });
}

function renderRows() {
  const rows = slotRows();
  for (const part of PARTS) renderBoard($(BOARDS[part]), rows.filter((x) => partOf(x.id) === part), { onSelect: selectSlot, onToggle: toggleSlot, onSettings: openSettings, onSell: sellSlot, onBuyNow: buyNowSlot, onStop: (id) => manager.stop(id, '사용자 정지') });
  renderParts();
}

/** 몫 묶음의 평가금액·손익, 추세 새로 사기 버튼, 반반 맞추기가 밀린 안내, 모자란 코인 */
function renderParts() {
  const view = app.remote || app.tabRole === 'primary';
  for (const part of PARTS) {
    const v = partLine(view ? manager.partView(part) : null);
    V.setText($(`part-${part}-value`), v.value);
    V.setText($(`part-${part}-pnl`), v.pnl, v.cls);
    V.setText($(`part-${part}-cash`), v.cash || '');
  }
  const on = accountData().trendBuy !== false;
  const btn = $('trend-buy-btn');
  V.setText(btn, trendBuyButton(on));
  btn.dataset.on = String(on);
  btn.disabled = !!lockReason();
  V.setText($('trend-buy-note'), on ? '' : '추세는 새로 사지 않아요 · 파는 것은 계속해요');
  V.setText($('split-note'), view && accountData().split?.due ? SPLIT_LATE_TEXT : '');
  renderShort(view);
}

function renderShort(view) {
  const box = $('short-list');
  const list = view ? START_MARKETS.filter(shortOf) : [];
  const key = JSON.stringify([list.map((m) => [m, shortOf(m).qty]), !!lockReason()]);
  if (box.dataset.key === key) return; // 누르려는 버튼이 바뀌지 않게 달라진 때만 다시 그린다
  box.dataset.key = key;
  V.clear(box);
  box.hidden = !list.length;
  for (const market of list) {
    box.append(V.el('div', { class: 'short-item' }, [
      V.el('p', { text: `⚠ 업비트의 ${coinName(market)} 수량이 봇 기록보다 ${V.fmtQty(shortOf(market).qty)}개 적어요. 어느 몫에서 뺄지 골라 주세요. 고를 때까지 덜 팔릴 수 있고, 이 코인은 새로 사지 않아요.` }),
      V.el('div', { class: 'bot-buttons' }, PARTS.map((part) => V.el('button', { type: 'button', class: 'btn', disabled: !!lockReason(), 'aria-label': `${coinName(market)}을 ${PART_NAMES[part]}에서 빼기`, text: `${PART_NAMES[part]}에서 빼기`, onclick: () => fixShortAction(market, part) })))
    ]));
  }
}

/** 모자란 코인을 고른 몫의 기록에서 뺀다. 업비트에서 실제로 파는 것은 아니다 */
async function fixShortAction(market, part) {
  const name = coinName(market);
  const ok = await confirmDialog(`${PART_NAMES[part]}에서 빼기`, [
    `모자란 ${name}을 ${PART_NAMES[part]} 몫의 기록에서 빼요. 업비트에 주문은 나가지 않아요.`,
    `업비트에서 직접 판 것이 ${PART_NAMES[part]} 몫이었다고 보는 것이에요. ${PART_NAMES[otherPart(part)]} 몫의 기록은 그대로예요.`,
    '되돌릴 수 없어요.'
  ], { okLabel: '빼기', danger: true });
  if (!ok) return;
  await showResult(() => manager.fixShort(market, part), '빼지 못했어요');
}

async function trendBuyAction() {
  const on = $('trend-buy-btn').dataset.on !== 'true';
  if (on && !(await confirmDialog('추세 새로 사기 켜기', ['추세 몫이 오전 9시에 다시 새로 사요.', '사는 날인데 아직 9시 30분 전이면 바로 살 수 있어요.', ...(app.mode === 'live' ? ['⚠ 실거래 모드예요. 실제 돈으로 사요.'] : [])], { okLabel: '켜기', danger: app.mode === 'live' }))) return;
  await showResult(() => manager.setTrendBuy(on), '바꾸지 못했어요');
}

/** 조작의 결과가 실패면 까닭을 보인다 */
async function showResult(fn, title) {
  let error = '';
  try {
    const out = await fn();
    if (out?.ok === false && out.code !== 'cancelled') error = out.error || out.message || out.code;
  } catch (err) {
    error = err.message;
  }
  if (error) $('start-progress').textContent = `${title}: ${error}`;
  renderStatus();
  renderRows();
  refreshAccount();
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
  V.renderBacktest($('backtest-result'), null);
  $('backtest-error').textContent = '';
  renderSelected();
  renderRows();
  renderRecentTrades();
}

async function toggleSlot(id) {
  const e = engineOf(id);
  if (!e) return;
  if (trading(e)) {
    manager.stop(id, '사용자 정지');
    return;
  }
  if (id !== settings.selectedSlotId) selectSlot(id);
  await startSlot(id);
}

// ---------- 선택 슬롯 편집 폼 ----------
function parseNum(v) {
  const s = String(v).replace(/,/g, '').trim();
  if (s === '') return NaN;
  return Number(s);
}

function renderSelectedHeader() {
  const slot = selected();
  const name = `${slotName(slot)} ${coinOf(slot.market)}`;
  $('recent-name').textContent = name;
  $('slot-edit-name').textContent = name;
  $('bt-slot-name').textContent = `${coinName(slot.market)} · 단타 규칙만`;
  const trend = partOf(slot.id) === 'trend';
  $('swing-rules').hidden = trend;
  $('trend-rules').hidden = !trend;
}

// 선택 슬롯이 바뀌면 시세 카드·편집 폼·상세를 그 종목으로
function renderSelected() {
  const slot = selected();
  renderSelectedHeader();
  fillForm();
  renderDialogPrice();
  renderRecentTrades();
  renderStatus();
  refreshAccount();
  if (app.logSlot !== 'all' && app.logSlot !== slot.id) renderLogs();
}

function fillForm() {
  const slot = selected();
  const s = slot.safety;
  $('max-order-paper').value = String(s.maxOrderPaper);
  $('max-order-live').value = String(s.maxOrderLive);
  validateForm();
}

// 편집 값 저장 + 정지 엔진 설정 갱신(실행 중 슬롯은 폼이 잠겨 있다)
function onSlotEdited() {
  saveSettings();
  if (!selEngine()?.running) manager.sync(settings.slots);
  validateForm();
  scheduleRows();
}

function setErrors(el, errors) {
  el.textContent = errors.join(' · ');
}

function validateForm() {
  app.errors.safety = validateSlot(selected());
  setErrors($('safety-error'), app.errors.safety);
  const cap = startLimitError(selected(), { mode: app.mode });
  V.setText($('param-warn'), cap ? `⚠ 시작할 수 없어요: ${cap}` : '');
  app.errors.account = validateAccount(settings);
  // 전체 손실 한도는 종목 설정 창에, 나머지 계좌 한도는 설정 탭에 있다
  const isLoss = (e) => e.startsWith('전체 손실 한도');
  setErrors($('loss-error'), app.errors.account.filter(isLoss));
  setErrors($('account-error'), app.errors.account.filter((e) => !isLoss(e)));
  renderServerNotes();
  updateButtons();
  return formValid();
}

const formValid = () => Object.values(app.errors).every((x) => !x.length);

function initForms() {
  const bindSlotNum = (id, set) => $(id).addEventListener('input', (e) => { set(selected().safety, parseNum(e.target.value)); onSlotEdited(); });
  bindSlotNum('max-order-paper', (s, v) => { s.maxOrderPaper = v; });
  bindSlotNum('max-order-live', (s, v) => { s.maxOrderLive = v; });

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
}

// ---------- 봇 상태·버튼(선택 슬롯 + 전체) ----------
function renderStatus() {
  const e = selEngine();
  if (!e) return;
  const st = e.status;
  let text = st === 'error' ? `오류 · ${e.state.error}` : STATUS_TEXT[st];
  if (e.running && e.state.exitOnly) text = '실행 중 · 새 매수 멈춤(하루 한도)';
  if (e.running && e.state.buyBlock) text = `실행 중 · 새 매수 멈춤(${e.state.buyBlock})`;
  if (e.running && e.state.sellOnly) text = '파는 것만 하고 있어요 · 다시 사려면 [시작]을 누르세요';
  if (st === 'stopped' && e.state.position) text = '정지 · 보유 중(봇이 팔지 않아요)';
  const el = $('bot-status');
  el.textContent = text;
  el.className = st === 'error' ? 'down' : st === 'holding' ? 'up' : '';
  renderGuardBanner();
  updateButtons();
}

function updateButtons() {
  if (!manager) return;
  const slot = selected();
  const e = selEngine();
  const running = !!e?.running;
  const anyRunning = manager.runningCount > 0;
  const locked = !!lockReason();
  $('bot-config').disabled = running || locked;
  $('loss-config').disabled = locked;
  // v2.6 종목 설정 창 아래 줄: 시작/정지 중 하나만, 위쪽에 실행 중·잠금 안내
  $('start-btn').hidden = trading(e);
  $('stop-btn').hidden = !running;
  $('start-btn').disabled = locked || trading(e) || app.starting || !formValid() || !serverAllows(slot);
  $('start-btn').title = locked ? lockReason() : '';
  $('stop-btn').disabled = locked || !running;
  V.setText($('slot-lock-note'), slotLockNote({ running, lockReason: lockReason() }));
  $('halt-btn').disabled = locked;
  $('resume-btn').disabled = locked;
  $('reset-paper-btn').disabled = locked || anyRunning;
  $('start-all-btn').disabled = locked || app.starting || settings.slots.every((s) => trading(engineOf(s.id)));
  $('stop-all-btn').disabled = locked || !anyRunning;
  $('liquidate-btn').disabled = locked || !settings.slots.some((s) => engineOf(s.id)?.state.position);
  // 파는 것만 하는 종목뿐이면 [전체 시작]을 보인다. 멈추는 것은 [모두 정지]로 한다
  renderBottomBar(settings.slots.some((s) => trading(engineOf(s.id))));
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

const NOT_ALLOWED = (market) => `서버 미허용 — server/.env의 ALLOWED_MARKETS에 ${market}을 추가한 뒤 서버 재시작`;

function renderServerNotes() {
  const slot = selected();
  const note = $('slot-server-note');
  const warn = $('live-max-warning');
  const s = monitor?.state || {};
  note.textContent = serverAllows(slot) ? '' : NOT_ALLOWED(slot.market);
  warn.textContent = s.reachable && s.maxOrderKrw > 0 && slot.safety.maxOrderLive > s.maxOrderKrw
    ? `실거래 1회 최대 주문금액이 서버 한도(${V.fmtKrw(s.maxOrderKrw)})보다 커서 서버 한도까지만 사요`
    : '';
  $('server-daily-note').textContent = s.reachable && s.dailyMaxOrders
    ? `로컬 서버에도 하루 매수 ${s.dailyMaxOrders}회(전 마켓 합산) 제한이 따로 있어요.`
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
  const sum = manager.summary(app.prices, balance);
  if (!note) {
    if (app.mode === 'live') note = '서버 잔고 기준(총자산은 KRW + 두 종목만 합산). 총매입·총평가는 봇이 산 수량만(매입은 수수료 포함). 봇은 자기가 산 수량만 매도해요.';
    else note = `총매입·총평가는 봇이 산 수량만(매입은 수수료 포함).${sum.othersAtAvg ? ' 두 종목이 아닌 보유 코인은 평균 매수가로 총자산에 넣었어요.' : ''}`;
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
  if (app.mode !== 'live' || !bal) return acctDiffView({ mode: app.mode });
  const coin = coinOf(slot.market);
  // 두 몫이 같은 코인을 들 수 있어 코인마다 합쳐서 견준다(자투리 포함)
  const held = settings.slots.filter((s) => s.market === slot.market).flatMap((s) => { const st = engineOf(s.id)?.state; return [st?.position, st?.dust]; });
  return acctDiffView({
    mode: app.mode,
    acctQty: (bal.coins?.[coin]?.qty || 0) + (bal.coins?.[coin]?.locked || 0),
    botQty: held.reduce((a, h) => a + (h && !h.dryRun ? h.qty : 0), 0),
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
      getPrice: quotes.freshPrice,
      slippage: (settings.slippage || 0) / 100,
      now: quotes.now
    });
  }
  return new LiveBroker({ baseUrl: serverBase() || '', getToken: () => app.liveToken, getEpoch: () => app.accountEpoch, botId: 'upbitbot05' });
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
    quotes,
    load: () => store.get(botKey(mode)),
    save: (d) => { if (canWrite()) store.set(botKey(mode), d); },
    // 저장이 안 되면 사지 않는다(다시 열었을 때 두 번 살 수 있음)
    commit: () => {
      $('storage-chip').hidden = store.available;
      if (!canWrite() || !store.available) throw new Error('브라우저 저장소에 쓸 수 없음');
    },
    getAccountSettings: () => settings.account,
    getCaps: () => (mode === 'live' ? serverCaps() : {})
  });
  wireManager(m);
  m.sync(settings.slots);
  // 이전 실행 상태는 정지로 돌아온다. 모의는 resumePaper가 저절로 이어 가고, 실거래는 사용자가 "재개"를 눌러야 다시 시작한다
  app.restored = m.restored.filter((id) => settings.slots.some((s) => s.id === id));
  renderRestoreBanner();
  return m;
}

function wireManager(m) {
  m.addEventListener('log', (ev) => addLog(ev.detail));
  m.addEventListener('status', (ev) => {
    if (ev.detail.slotId === selected().id) renderStatus();
    updateButtons();
    scheduleRows();
    refreshAccount();
  });
  m.addEventListener('fill', () => refreshAccount(true));
  m.addEventListener('evaluate', scheduleRows);
  m.addEventListener('halt', (ev) => {
    renderHaltBand();
    if (!app.remote) notifier?.onHalt({ mode: app.mode, reason: ev.detail.reason, all: ev.detail.all });
    announce(ev.detail.all ? `새 매수를 멈춤: ${ev.detail.reason}` : `계좌 일일 한도 도달 — 신규 매수 중단: ${ev.detail.reason}`);
    renderGuardBanner();
  });
  m.addEventListener('dataerror', (ev) => {
    const e = ev.detail.error;
    if (e?.status === 418) showDataNotice('업비트가 요청을 일시 차단했어요');
    else if (e?.status === 429) showDataNotice('업비트 요청 한도(10초당 1회)에 걸림 · 잠시 후 다시 시도');
  });
}

// 전체 손실 한도에 닿아 새 매수를 멈춘 기록. 사용자가 해제할 때까지 남는다(매도는 계속)
function guardTripped() {
  return (manager?.data?.account || manager?.account)?.guard?.tripped || null;
}

async function releaseGuardAction() {
  const ok = await confirmDialog('손실 한도 해제', [
    '새 매수를 다시 해요. 보유분은 그대로 두고, 손실은 지금부터 0에서 다시 계산해요.'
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
  // 보기 전용 탭에서는 다른 탭의 봇이 돌고 있으므로 '정지 상태로 복원했어요'가 맞지 않는다
  $('restore-banner').hidden = !list.length || app.tabRole !== 'primary';
  // v2.5 (A) 탭 정리(discard) 뒤 다시 열린 경우 이유와 막는 방법을 함께 보여 준다
  V.setText($('restore-why'), app.discarded ? DISCARD_WHY : app.restoredWhy || '');
  V.setText($('restore-tip'), app.discarded ? DISCARD_TIP : '');
  $('restore-list').textContent = list.map((id) => {
    const s = settings.slots.find((x) => x.id === id);
    if (!s) return id;
    return slotName(s);
  }).join(', ');
}

function slotSummaryLine(slot) {
  const pos = engineOf(slot.id)?.state.position;
  if (pos) return `${slotName(slot)} · 보유 중 · 산 가격 ${V.fmtPrice(pos.avgPrice)}원`;
  const plan = manager.planView(slot.id);
  const trend = partOf(slot.id) === 'trend';
  return `${slotName(slot)} · ${plan ? `${trend ? '사는 날이면 오전 9시에' : '목표가에 닿으면'} 약 ${V.fmtKrw(plan.order)}어치 사요` : `살 돈은 ${PART_NAMES[partOf(slot.id)]} 몫의 반이에요`}`;
}

function modeLine() {
  return `모드: ${app.mode === 'live' ? `실거래${monitor.state.dryRun ? ' (서버 DRY-RUN)' : ' — 실제 주문'}` : '모의투자'} · 하루 주문 ${settings.account.dailyMaxOrders}회(네 개 합산) · 전체 손실 한도 ${settings.account.maxLossPct}%(닿으면 새 매수만 멈춤)`;
}

const accountErrorLine = () => `한도 값을 먼저 고치세요: ${app.errors.account.join(' · ')}`;

/** 규칙 표의 줄 */
const ruleRows = (rules) => rules.map(([name, text]) => V.el('div', {}, [V.el('dt', { text: name }), V.el('dd', { text })]));

/** 시작 전에 알리는 규칙과 위험 */
function ruleLines(slots) {
  const has = (part) => slots.some((s) => partOf(s.id) === part);
  const risks = [...(has('trend') ? ['추세 몫에는 손절이 없어요. 낮에 급락해도 다음 오전 9시까지 팔지 않아요'] : []), '손해여도 자동으로 팔아요', '며칠 들고 가기도 해요(길면 열흘 넘게)', '과거 시험에서 열 번 중 여섯 번 넘게 졌어요', '급락 때는 손절가보다 낮은 가격에 팔릴 수 있어요', '수익을 보장하지 않아요'];
  const where = app.remote
    ? '서버가 사고팔아요. 서버가 꺼지면 사지도 팔지도 못해요.'
    : `이 화면이 켜져 있을 때만 사고팔아요. 화면이 꺼지거나 앱을 닫으면 9시 판단과 손절도 하지 못해요.${navigator.wakeLock ? '' : ` ${wakeNote('unsupported')}`}`;
  return [
    ...(has('swing') ? [V.el('p', { class: 'rule-part', text: '단타 몫' }), V.el('dl', { class: 'rule-list' }, ruleRows(RULES.slice(0, 4)))] : []),
    ...(has('trend') ? [V.el('p', { class: 'rule-part', text: '추세 몫' }), V.el('dl', { class: 'rule-list' }, ruleRows(TREND_RULES.slice(0, 4)))] : []),
    V.el('ul', { class: 'no-stop' }, risks.map((text) => V.el('li', { text }))),
    where
  ];
}

/** 시작하자마자 팔리는지 */
function startWarning(slot) {
  const { state } = engineOf(slot.id);
  return (partOf(slot.id) === 'trend' ? trendStartWarning : startSellWarning)({ state, now: app.remote ? Date.now() : quotes.now(), price: app.prices[slot.market] });
}

/** 한도가 맞지 않아 시작하면 안 되는 까닭(없으면 '') */
function limitError(slot) {
  return startLimitError(slot, { mode: app.mode, held: !!engineOf(slot.id)?.state.position, ...serverCaps() });
}

async function startSlot(id, { onConfirmed = null } = {}) {
  const slot = settings.slots.find((s) => s.id === id);
  if (!slot || app.starting) return;
  if (!validateForm() && id === selected().id) return;
  if (!slotValid(slot)) {
    await confirmDialog('종목 시작', ['설정 오류를 먼저 고치세요: ' + validateSlot(slot).join(', ')], { cancel: false });
    return;
  }
  if (app.errors.account.length) {
    await confirmDialog('종목 시작', [accountErrorLine()], { cancel: false });
    return;
  }
  if (!serverAllows(slot)) {
    await confirmDialog('종목 시작', [NOT_ALLOWED(slot.market)], { cancel: false });
    return;
  }
  const over = limitError(slot);
  if (over) {
    await confirmDialog('종목 시작', [`시작할 수 없어요: ${over}`], { cancel: false });
    return;
  }
  const lines = [slotSummaryLine(slot), ...ruleLines([slot]), modeLine()];
  if (marketInfo(slot.market).warning) lines.unshift('⚠ 이 마켓은 투자 유의 종목이에요.');
  if (!app.prices[slot.market]) lines.push('아직 현재가를 받지 못했어요. 가격이 들어오면 판정해요.');
  const sellWarn = startWarning(slot);
  if (sellWarn) lines.unshift(sellWarn);
  if (app.mode === 'live') lines.push('실제 자산으로 주문이 나갈 수 있어요. 시작할까요?');
  const ok = await confirmDialog(app.mode === 'live' ? '실거래 종목 시작' : '종목 시작', lines, { okLabel: '시작', danger: app.mode === 'live' });
  if (!ok) return;
  onConfirmed?.();
  await runStarts([id]);
}

// 여러 슬롯 시작(진행 표시)
async function runStarts(ids) {
  if (!(await ensureArmed())) return;
  app.restored = (app.restored || []).filter((x) => !ids.includes(x));
  renderRestoreBanner();
  app.starting = true;
  updateButtons();
  scheduleRows();
  const prog = $('start-progress');
  const results = await manager.startAll(ids, (i, n) => {
    if (i < n) prog.textContent = `${i + 1}/${n} 시작 중`;
  });
  app.starting = false;
  const fails = results.filter((r) => !r.ok);
  prog.textContent = fails.length
    ? `${results.length - fails.length}/${results.length} 시작 · 실패: ${fails.map((f) => `${slotName(settings.slots.find((s) => s.id === f.id) || { market: f.id })} — ${f.error}`).join(' / ')}`
    : ''; // 잘 시작했으면 카드가 보여 준다. 남겨 두면 정지한 뒤에도 보인다
  renderStatus();
  scheduleRows();
  refreshAccount();
}

async function startAllAction() {
  const stopped = settings.slots.filter((s) => !trading(engineOf(s.id)));
  const invalid = stopped.filter((s) => !slotValid(s));
  const disallowed = stopped.filter((s) => slotValid(s) && !serverAllows(s));
  const halt = manager.limits.halted;
  const over = stopped.filter((s) => slotValid(s) && serverAllows(s) && limitError(s));
  const ok = stopped.filter((s) => slotValid(s) && serverAllows(s) && !over.includes(s));
  if (app.errors.account.length) {
    await confirmDialog('전체 시작', [accountErrorLine()], { cancel: false });
    return;
  }
  if (!ok.length) {
    const why = [];
    if (invalid.length) why.push(`설정 오류: ${invalid.map(slotName).join(', ')}`);
    if (disallowed.length) why.push(`서버 미허용: ${disallowed.map((s) => s.market).join(', ')}`);
    for (const s of over) why.push(`${slotName(s)}: ${limitError(s)}`);
    await confirmDialog('전체 시작', ['시작할 수 있는 종목이 없어요.', ...why], { cancel: false });
    return;
  }
  const lines = ok.map(slotSummaryLine);
  for (const s of ok) {
    const w = startWarning(s);
    if (w) lines.unshift(`${slotName(s)}: ${w}`);
  }
  lines.push(...ruleLines(ok), modeLine());
  if (disallowed.length) lines.push(`⚠ 서버 미허용(시작 안 함): ${disallowed.map((s) => s.market).join(', ')}`);
  if (invalid.length) lines.push(`⚠ 설정 오류(시작 안 함): ${invalid.map(slotName).join(', ')}`);
  for (const s of over) lines.push(`⚠ ${slotName(s)}(시작 안 함): ${limitError(s)}`);
  if (halt) lines.push(`⚠ 오늘은 하루 한도로 새 매수를 하지 않아요(${halt.reason}). 밤 12시에 풀려요.`);
  if (app.mode === 'live') lines.push('실제 자산으로 주문이 나갈 수 있어요. 시작할까요?');
  const label = disallowed.length || invalid.length || over.length ? '가능한 종목만 시작' : `${ok.length}개 시작`;
  const yes = await confirmDialog(app.mode === 'live' ? '실거래 전체 시작' : '전체 시작', lines, { okLabel: label, danger: app.mode === 'live' });
  if (!yes) return;
  await runStarts(ok.map((s) => s.id));
}

/** 이전에 실행 중이던 종목 가운데 지금 시작할 수 있는 것 */
function resumable() {
  return (app.restored || []).filter((id) => {
    const s = settings.slots.find((x) => x.id === id);
    return s && slotValid(s) && serverAllows(s) && !limitError(s) && !engineOf(id)?.running;
  });
}

/** 모의투자는 다시 열면 저절로 이어 간다. 실행을 맡은 탭에서만(잠금을 얻지 못했거나 서버가 돌리는지 모르면 하지 않는다) */
async function resumePaper() {
  if (app.mode !== 'paper' || app.remote || lockReason() || app.errors.account.length) return;
  const ids = resumable();
  if (!ids.length) return;
  addLog({ at: Date.now(), mode: 'paper', kind: 'info', market: '', msg: `${app.discarded ? '브라우저가 정리했던 탭을' : '앱을'} 다시 열어 모의투자를 이어 가요` });
  await runStarts(ids);
}

async function resumeAction() {
  const ids = resumable();
  if (!ids.length) {
    app.restored = [];
    renderRestoreBanner();
    return;
  }
  const slots = settings.slots.filter((s) => ids.includes(s.id));
  const lines = slots.map(slotSummaryLine);
  for (const s of slots) {
    const w = startWarning(s);
    if (w) lines.unshift(`${slotName(s)}: ${w}`);
  }
  lines.push(...ruleLines(slots), modeLine());
  if (app.mode === 'live') lines.push('실제 자산으로 주문이 나갈 수 있어요. 재개할까요?');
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
  const posMarket = pos.market;
  // 창을 연 사이 모드나 보유가 바뀌면 팔지 않는다: 지금 본 모드와 매매 번호를 함께 보낸다
  const seen = { mode: app.mode, id, tradeNo: e.state.tradeNo };
  const part = partOf(id);
  const trend = part === 'trend';
  const other = engineOf(SLOTS.find((s) => s.market === posMarket && s.part === otherPart(part)).id)?.state.position;
  const price = app.prices[posMarket];
  const net = price > 0 ? pos.qty * price * (1 - (e.feeRate || FEE_RATE)) : 0;
  const after = e.running && e.state.sellOnly ? '판 뒤에는 새로 사지 않아요. 다시 사려면 [시작]을 누르세요.' : e.running ? (trend ? '오늘은 다시 사지 않아요. 그 뒤에는 최근 10일 최고 종가 이상으로 오를 때 다시 사요.' : '오늘은 다시 사지 않고, 다음 오전 9시부터 다시 봐요.') : '이 종목 봇은 정지 상태라, 판 뒤에 다시 사지 않아요.';
  const ok = await confirmDialog(`${slotName(slot)} 매도`, [
    `${PART_NAMES[part]} 몫의 ${coinName(posMarket)} ${V.fmtQty(pos.qty)}개만 팔아요. ${PART_NAMES[otherPart(part)]} 몫은 그대로예요${other ? `(${V.fmtQty(other.qty)}개 보유)` : ''}.`,
    net ? `예상 금액 약 ${V.fmtKrw(Math.round(net))} · 손익 약 ${V.fmtSignedKrw(Math.round(net - pos.cost)).replace('-', '−')} (${V.fmtSignedPct((net - pos.cost) / pos.cost)}) · 수수료를 뺀 값이고, 팔리는 순간 달라질 수 있어요.` : '현재가를 아직 받지 못해 예상 금액을 계산할 수 없어요.',
    app.mode === 'live' ? '실거래 모드예요. 실제 주문이 나갈 수 있어요.' : '모의 계좌에서 매도해요.',
    after
  ], { okLabel: '매도', danger: true });
  if (!ok) return;
  if (!e.running) manager.sync(settings.slots);
  try {
    const r = await manager.sell(id, seen);
    if (!r.ok && r.code !== 'cancelled') throw new Error(r.error);
  } catch (err) {
    $('start-progress').textContent = `매도 실패: ${err.message}`;
  }
  renderStatus();
  renderRows();
  // (Review) 매도 뒤 매도 버튼이 숨겨지면 포커스가 body로 떨어진다 → 같은 카드의 ⚙ 설정으로
  sellFocusFallback(id);
  refreshAccount(app.mode === 'live');
}

/** 바로 매수를 할 수 없는 까닭(why)과 살 금액(plan) */
function buyNowOf(slot) {
  const lock = lockReason();
  return (!lock && manager.buyNowView(slot.id)) || { why: lock || '상태를 확인하는 중이에요', plan: null };
}

/** 카드의 [바로 매수]: 확인을 받고 한 번 산다. 창을 연 뒤 값이 1% 넘게 달라졌으면 새 값으로 다시 묻는다 */
async function buyNowSlot(id) {
  const slot = settings.slots.find((s) => s.id === id);
  if (!slot || app.buying || $('confirm-dialog').open) return;
  app.buying = true;
  try {
    if (id !== settings.selectedSlotId) selectSlot(id);
    for (let price = app.prices[slot.market], moved = false; ; moved = true) {
      const { why, plan } = buyNowOf(slot);
      if (why || !(price > 0)) {
        await confirmDialog('바로 매수', [`지금은 살 수 없어요: ${why || '시세를 확인하는 중이에요'}`], { cancel: false });
        break;
      }
      const { mode } = app; // 창을 연 사이 다른 기기가 모드를 바꾸면 사지 않는다(모의인 줄 알고 실제 돈을 쓰지 않게)
      const live = mode === 'live';
      const lines = buyNowLines({ name: slotName(slot), state: engineOf(id).state, now: app.remote ? Date.now() : quotes.now(), price, plan, live, dryRun: !!monitor.state.dryRun, moved });
      if (!(await confirmDialog(live ? '실거래 바로 매수' : '바로 매수', lines, { okLabel: '바로 매수', danger: live }))) break;
      const r = await engineOf(id).buyNow(price, mode);
      // 답을 기다리는 사이 사용자가 연 다른 확인 창(매도 등)을 덮지 않는다
      if ($('confirm-dialog').open) {
        if (!r.ok && r.code !== 'cancelled') $('start-progress').textContent = `바로 매수 실패: ${r.error}`;
        break;
      }
      if (r.code === 'price_moved') {
        price = r.price;
        continue;
      }
      if (!r.ok && r.code !== 'cancelled') await confirmDialog('바로 매수', [r.error], { cancel: false });
      break;
    }
  } finally {
    app.buying = false;
  }
  renderStatus();
  renderRows();
  sellFocusFallback(id);
  refreshAccount(app.mode === 'live');
}

/** 포커스가 사라졌거나 숨은 버튼에 남아 있으면 그 카드의 ⚙ 설정(없으면 본문)으로 옮긴다 */
function sellFocusFallback(id) {
  const a = document.activeElement;
  if (a && a !== document.body && a.isConnected && !a.hidden && !a.closest('[hidden]')) return;
  if (document.querySelector('dialog[open]')) return;
  const li = document.querySelector(`.board li[data-id="${id}"]`);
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
    fallbackFocus: (sid) => document.querySelector(`.board li[data-id="${sid}"] .card-main`) || document.querySelector('#slot-list .card-main')
  });
}

function initSlotDialog() {
  $('slot-dialog-x').addEventListener('click', () => closeSlotDialog());
  $('slot-dialog-close').addEventListener('click', () => closeSlotDialog());
  initSheetKeyboard($('slot-dialog'));
}

async function liquidateAction() {
  const held = settings.slots.filter((s) => engineOf(s.id)?.state.position);
  if (!held.length) return;
  const seen = { mode: app.mode, items: held.map((s) => ({ id: s.id, tradeNo: engineOf(s.id).state.tradeNo })) };
  const lines = held.map((s) => {
    const p = engineOf(s.id).state.position;
    return `${slotName(s)} ${V.fmtQty(p.qty)} ${coinOf(p.market)}`;
  });
  lines.unshift('모든 종목을 정지하고 아래 보유분을 차례로 시장가 매도해요.');
  if (app.mode === 'live') lines.push('⚠ 실거래 모드예요. 실제 매도 주문이 나가요.');
  const ok = await confirmDialog('전 종목 청산', lines, { okLabel: '전 종목 매도', danger: true });
  if (!ok) return;
  let results;
  try {
    const r = await manager.sellAll(seen);
    if (!r.ok && r.code === 'cancelled') return;
    if (!r.ok) throw new Error(r.error);
    results = r.results || [];
  } catch (err) {
    $('start-progress').textContent = `청산 실패: ${err.message}`;
    return;
  }
  const failed = results.filter((r) => !r.ok);
  $('start-progress').textContent = failed.length
    ? `청산 ${results.length - failed.length}/${results.length} 완료 · 실패: ${failed.map((r) => slotName(r)).join(', ')}(로그 확인)`
    : `청산 ${results.length}건 완료`;
  renderStatus();
  refreshAccount(true);
}

function initBotButtons() {
  // 창 안 시작: 확인 창(설정 창 위에 뜸)에서 시작을 누르면 설정 창을 닫고 진행은 계좌 칸에 보인다
  $('start-btn').addEventListener('click', () => startSlot(selected().id, { onConfirmed: () => closeSlotDialog() }));
  $('stop-btn').addEventListener('click', async () => {
    await manager.stop(selected().id, '사용자 정지');
    // 정지 버튼이 숨겨지므로 포커스를 시작 버튼으로 옮긴다
    renderStatus();
    if (isSlotDialogOpen() && (document.activeElement === $('stop-btn') || document.activeElement === document.body)) {
      [$('start-btn'), $('slot-dialog-close')].find((n) => !n.disabled)?.focus();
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
  $('trend-buy-btn').addEventListener('click', trendBuyAction);
  $('guard-release-btn').addEventListener('click', releaseGuardAction);
  // v2.7 하단 바: 처리기는 하나로 — 원래 버튼을 대신 누른다(꺼져 있으면 click()이 아무 일도 하지 않음)
  $('bar-run-btn').addEventListener('click', (e) => {
    $(e.currentTarget.dataset.action === 'stop' ? 'stop-all-btn' : 'start-all-btn').click();
  });
  $('bar-halt-btn').addEventListener('click', () => $('halt-btn').click());
  // v2.9.1 계좌 카드 상단 고정: 맨 위 띠(모의·실거래 중 하나)의 높이만큼 아래에 붙인다
  if (typeof ResizeObserver === 'function') {
    const bands = [$('live-banner'), $('paper-banner')];
    const ro = new ResizeObserver(() => document.documentElement.style.setProperty('--live-banner-h', `${bands.reduce((a, b) => a + b.offsetHeight, 0)}px`));
    bands.forEach((b) => ro.observe(b));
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
    const a = V.el('a', { href: url, download: `upbit-bot-05-live-log-${app.mode}${slot ? `-${partOf(slot.id)}-${slot.market}` : ''}.csv` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  $('reset-paper-btn').addEventListener('click', async () => {
    if (manager.runningCount) {
      await confirmDialog('모의 계좌 초기화', ['실행 중인 종목을 모두 정지한 뒤에 초기화할 수 있어요.'], { cancel: false });
      return;
    }
    const ok = await confirmDialog('모의 계좌 초기화', ['모의 잔고를 20만 원으로, 모든 종목의 모의 봇 포지션·실현손익과 계좌 하루 한도를 초기화해요. 로그는 남아요.'], { okLabel: '초기화', danger: true });
    if (!ok) return;
    if (app.remote) {
      const r = await manager.resetPaper();
      if (!r.ok) await confirmDialog('모의 계좌 초기화', [r.message || r.code], { cancel: false });
      return;
    }
    const broker = manager.broker.kind === 'paper' ? manager.broker : makeBroker('paper');
    broker.reset();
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
      await confirmDialog('설정 초기화', ['실행 중인 종목을 모두 정지한 뒤에 초기화할 수 있어요.'], { cancel: false });
      return;
    }
    const states = allStates();
    const held = settings.slots.filter((s) => states.paper?.[s.id]?.position || states.live?.[s.id]?.position);
    if (held.length) {
      await confirmDialog('설정 초기화', [`보유 중인 종목이 있어 초기화할 수 없어요: ${held.map(slotName).join(', ')} — 보유분을 매도한 뒤 다시 시도하세요.`], { cancel: false });
      return;
    }
    const ok = await confirmDialog('설정 초기화', ['1회 최대 금액·계좌 한도를 기본값으로 되돌리고 새로고침해요. 모의 계좌와 로그는 유지돼요.'], { okLabel: '초기화' });
    if (!ok) return;
    store.remove(SETTINGS_KEY);
    for (const mode of ['paper', 'live']) {
      const b = store.get(botKey(mode));
      if (b) store.set(botKey(mode), { ...b, wasRunning: [] });
    }
    location.reload();
  });

  $('clear-data-btn').addEventListener('click', async () => {
    if (app.remote) {
      await confirmDialog('저장 데이터 전체 삭제', ['서버에서 실행 중이에요. 설정 탭의 "브라우저로 되돌리기" 뒤에 지울 수 있어요.'], { cancel: false });
      return;
    }
    const ok = await confirmDialog('저장 데이터 전체 삭제', ['설정·모의 계좌·로그·봇 상태를 모두 지우고 새로고침해요. (API 키는 원래 저장하지 않아요)'], { okLabel: '삭제', danger: true });
    if (!ok) return;
    if (manager.runningCount) manager.stopAll('데이터 삭제');
    app.wiped = true; // 새로고침 전까지 아무것도 다시 저장하지 않는다
    store.clearAll();
    tokenStore.clear();
    location.reload();
  });
}

// ---------- 백테스트(선택 슬롯) ----------
const BT_DAYS = 30;
async function runBt() {
  const slot = selected();
  const err = $('backtest-error');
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
    // 가장 낮은 순위로 받는다(봇의 오늘 봉 확인이 먼저)
    const opts = { priority: 2 };
    const days = await cache.get(TREND_UNIT, slot.market, opts);
    let bars = await cache.get(BAR_UNIT, slot.market, opts);
    got = 1;
    while (got < total && bars.length) {
      const older = await client.getCandles(BAR_UNIT, slot.market, 200, new Date(bars[0].t).toISOString().slice(0, 19), opts);
      const add = older.filter((b) => b.t < bars[0].t);
      if (!add.length) break;
      bars = [...add, ...bars];
      got += 1;
    }
    const r = runBacktest(bars, { days, initialKrw: manager.planView(SLOTS.find((x) => x.part === 'swing' && x.market === slot.market).id)?.share, feeRate: FEE_RATE, slippage: settings.slippage / 100 });
    if (!r.equity.length) throw new Error('봉이 모자란 종목이에요');
    if (selected().id === slot.id) V.renderBacktest($('backtest-result'), r);
  } catch (e) {
    err.textContent = e.status === 418 ? '업비트가 요청을 일시 차단했어요' : `백테스트를 하지 못했어요(${e.message}). 잠시 후 다시 시도하세요.`;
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
  if (!isTopWindow()) return { ok: false, reason: '블로그에 삽입된 화면에서는 실거래를 쓸 수 없어요. PC에서 로컬 서버를 실행하고 http://127.0.0.1:8787/ 을 새 창으로 여세요.' };
  const s = monitor.state;
  const local = (isServedLocally() && !settings.serverBase) || !!app.remoteAccess;
  if (!local && !(s.reachable && s.allowPagesOrigin)) {
    return { ok: false, reason: '실거래는 PC에서 로컬 서버(apps/upbit-bot-05-live/server)를 실행한 뒤, 서버가 알려 주는 http://127.0.0.1:8787/ 주소에서 이 앱을 열어야 사용할 수 있어요. API 키는 PC의 server/.env에만 둬요.' };
  }
  if (!s.reachable) return { ok: false, reason: '로컬 서버에 연결할 수 없어요. 서버가 실행 중인지 확인하세요.' };
  if (!s.keyConfigured) {
    return { ok: false, reason: serverHasKeys() ? '서버에 업비트 키가 없어요. 설정 › 업비트 키에서 넣으세요(서버를 다시 켜지 않아도 돼요).' : '서버에 API 키가 설정되지 않았어요. server/.env에 키를 넣은 뒤 서버를 다시 켜세요.' };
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
  const notAllowed = START_MARKETS.filter((m) => !marketAllowed(s.allowedMarkets, m));
  $('server-detail').textContent = s.reachable
    ? `서버 v${s.version} · ${s.dryRun ? 'DRY-RUN(주문 미전송)' : '실주문'} · 키 ${s.keyConfigured ? '설정됨' : '없음'}${s.keyExpireAt ? `(만료 ${String(s.keyExpireAt).slice(0, 10)})` : ''} · 서버 1회 최대 ${V.fmtKrw(s.maxOrderKrw)} · 종목당 최대 ${V.fmtKrw(s.maxMarketKrw)} · 하루 ${s.dailyMaxOrders}회 · 허용 마켓 ${(s.allowedMarkets || []).join(', ')}${notAllowed.length ? ` · 미허용 종목: ${notAllowed.join(', ')}` : ''}`
    : s.disabled ? '현재 주소에서는 로컬 서버를 확인하지 않아요.' : '로컬 서버 응답 없음';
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
  manager = makeManager(mode);
  app.liveBalance = null;
  const live = mode === 'live';
  document.body.classList.toggle('is-live', live);
  $('live-banner').hidden = !live;
  $('paper-banner').hidden = live;
  $('paper-banner').textContent = runNote({ remote: app.remote });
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
  scheduleRows();
}

async function requestMode(mode) {
  if (mode === app.mode) return;
  if (manager.runningCount) {
    await confirmDialog('모드 전환', ['실행 중인 종목을 모두 정지한 뒤에 모드를 바꿀 수 있어요.'], { cancel: false });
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
      if (!app.remote && app.mode === 'live' && manager?.runningCount) manager.stopAll('로컬 서버 응답이 3회 연속 실패해 실거래 종목을 모두 정지했어요', 'error');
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
      notifyView.msg = r.message || '연결 주소를 받지 못했어요';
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
    const ok = await confirmDialog('카카오 연결 해제', ['서버에 저장된 카카오 토큰을 지워요. 카카오 쪽 앱 연결까지 끊으려면 카카오톡 설정 > 카카오계정 > 연결된 서비스 관리에서 해제하세요.'], { okLabel: '해제' });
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
    scheduleRows();
    syncWakeLock();
  } catch (e) {
    // 다음 주기에 다시 시도
  }
}

const wake = createWakeLock({
  wakeLock: navigator.wakeLock,
  isVisible: () => document.visibilityState === 'visible',
  onChange: (state) => { $('wake-note').textContent = wakeNote(state); }
});
/** 이 화면이 봇을 돌리는 동안에만 화면을 켜 둔다 */
const syncWakeLock = () => wake.set(!app.remote && manager.runningCount > 0);

// 화면 복귀·탭 정지(freeze) 해제 때: 시세를 바로 다시 연결한다. 오래 멈췄던 종목은 엔진이 오늘 봉을 다시 확인한다
function wakeUp() {
  if (app.remote) manager.pollNow?.();
  else feed?.reconnectNow();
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
      e.returnValue = '봇이 실행 중이에요. 닫으면 멈춰요.';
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
    syncWakeLock();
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
      addLog({ at: Date.now(), mode: app.mode, kind: 'warn', market: '', msg: `브라우저가 탭을 멈췄다가 다시 깨움(${formatKst(from, 'hm')}~${formatKst(Date.now(), 'hm')}) — 그 사이에 닿은 목표가는 뒤늦게 사지 않아요` });
    }
    wakeUp();
  });
}

// ---------- v2.5 탭 하나만 실행 ----------
// 같은 주소를 두 탭으로 열면 엔진이 둘 생겨 같은 잔고로 중복 매수할 수 있다. Web Locks(탭이 닫히면 자동 해제)를 쓰고,
// 없으면 BroadcastChannel로 먼저 연 탭에 묻는다. 나중에 연 탭은 보기 전용(시작·매도 잠금)
const TAB_LOCK = 'upbit-bot-05-live-engine';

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
    resumePaper();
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
  if (mismatch && app.mode === 'live' && manager.runningCount) manager.stopAll('업비트 계정이 바뀌어 실거래 종목을 모두 정지했어요(매도 없음)', 'error');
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
  if (manager?.runningCount || app.starting) return '이 브라우저에서 봇이 돌고 있어요. 먼저 [모두 정지] 하세요.';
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
    $('start-progress').textContent = `설정 저장 실패: ${ev.detail.message} — 서버 값으로 되돌려요`;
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
    '/api/engine/sell': '실거래 매도',
    '/api/engine/buy': '실거래 바로 매수',
    '/api/engine/trend-buy': '추세 새로 사기 켜기',
    '/api/engine/short': '모자란 코인 빼기',
    '/api/engine/liquidate': '전 종목 매도',
    '/api/engine/guard/release': '손실 한도 해제',
    '/api/engine/paper/reset': '모의 계좌 초기화',
    '/api/engine/settings': '실거래 금액·한도 바꾸기'
  }[path] || '위험 동작';
  const lines = [`휴대폰(원격)에서 하는 일이라 한 번 더 확인해요 · ${what}`];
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
  if (!next) return;
  for (const k of Object.keys(settings)) delete settings[k];
  Object.assign(settings, next);
  settings.notify = normalizeNotifySettings(settings.notify);
  fillAccountForm();
  renderSelected();
  renderLogSlotOptions();
  renderNotify();
  scheduleRows();
}

function fillAccountForm() {
  const acc = settings.account;
  $('daily-max').value = String(acc.dailyMaxOrders);
  $('max-loss-pct').value = String(acc.maxLossPct);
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
    V.setText($('run-hint'), app.remote ? '서버에서 실행 중 · 탭을 닫아도 계속(PC 절전 X)' : '탭을 닫거나 휴대폰 화면이 꺼지면 멈춰요');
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
    V.setText($('run-where-note'), '탭·브라우저를 닫아도 계속돼요(PC가 켜져 있고 절전하지 않는 동안). 카톡 알림도 서버가 직접 보내요.');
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
    btn.disabled = !!lockReason() || app.starting;
    V.setText($('run-hint'), '탭을 닫거나 휴대폰 화면이 꺼지면 멈춰요');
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
    '봇을 이 PC의 서버로 옮겨요. 탭·브라우저를 닫아도 계속 돌아요(PC가 켜져 있고 절전하지 않는 동안).',
    ids.length ? `실행 중인 ${ids.length}종목은 잠깐 멈췄다가 서버에서 다시 시작해요(매도하지 않음).` : '실행 중인 종목이 없어 정지 상태로 옮겨요.',
    '설정·모의 계좌·봇 상태·최근 로그가 이 PC의 server/data로 옮겨지고, 카톡 알림은 서버가 직접 보내요.'
  ];
  if (live) lines.push('⚠ 실거래 모드예요. 서버에서도 실제 주문이 나갈 수 있어요.');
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

/** 서버 → 브라우저: 서버 엔진 전체 정지(매도 없음) → 서버 데이터를 이 브라우저에 저장 → 새로고침(모의는 이어 가고 실거래는 재개 배너) */
async function moveToBrowser() {
  // 서버가 계정을 바꾼 뒤라면 이 브라우저에 남은 옛 계정 기록과 섞이지 않게 먼저 지운다
  const epoch = manager.accountEpoch || '';
  const other = epoch !== app.accountEpoch;
  const ok = await confirmDialog('브라우저로 되돌리기', [
    ...(other ? ['⚠ 이 브라우저에 남아 있는 옛 계정의 기록은 지우고 서버의 기록으로 바꿔요.'] : []),
    '서버 실행을 멈추고 이 브라우저 탭에서 실행하도록 되돌려요(매도하지 않음).',
    app.mode === 'live' ? '실행 중이던 종목은 정지 상태로 돌아오고, [재개]를 눌러야 다시 시작해요. 이후에는 탭을 닫으면 멈춰요.' : '실행 중이던 종목은 이 브라우저에서 이어 가요. 이후에는 탭을 닫으면 멈춰요.'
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
    resumePaper();
    return;
  }
  if (app.accountMismatch) await clearMismatchedRecords();
}

// ---------- 시작 ----------
async function init() {
  document.querySelectorAll('[data-rules]').forEach((dl) => dl.append(...ruleRows(RULES)));
  document.querySelectorAll('[data-trend-rules]').forEach((dl) => dl.append(...ruleRows(TREND_RULES)));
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
  feed?.setMarkets(START_MARKETS);
  loadMarkets();
  resumePaper();
  initLifecycle();
  setInterval(tick, 1000);
}

init();
