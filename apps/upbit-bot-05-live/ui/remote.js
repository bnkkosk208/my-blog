// v2.5 원격 보기(B안): 로컬 서버가 봇을 실행할 때 브라우저는 화면·조작만 한다
// RemoteManager는 main.js가 쓰는 BotManager 모양(get·states·runningCount·limits·summary·start…)을 서버 API로 흉내 낸다
// - 동기화: 짧은 폴링(화면이 보이면 1초, 숨기면 10초). 토큰은 헤더(X-Local-Token)로만 — URL에 넣지 않는다
// - 조작은 한 줄로(설정 저장 → 시작처럼 순서가 바뀌지 않게). 서버가 꺼지면 down=true, 브라우저가 대신 엔진을 켜지 않는다
import { AccountLimits, computeAccountSummary } from '../lib/bot-manager.js';
import { freshSlotState, freshAccountState, partOf } from '../lib/slots.js';

export const POLL_VISIBLE_MS = 1000;
export const POLL_HIDDEN_MS = 10000;
export const DOWN_AFTER_FAILS = 2;
export const SETTINGS_DEBOUNCE_MS = 300;
const REQUEST_TIMEOUT_MS = 20000;

function makeEvent(type, detail) {
  const e = new Event(type);
  e.detail = detail;
  return e;
}

let reqSeq = 0;
const requestId = () => `r-${Date.now().toString(36)}-${(reqSeq += 1)}-${Math.random().toString(36).slice(2, 6)}`;

/** v2.8 원격(휴대폰) 화면의 인증 헤더: 기기 쿠키(브라우저가 자동으로 붙임) + CSRF 전용 헤더. LOCAL_TOKEN은 보내지 않는다 */
export const REMOTE_HEADERS = Object.freeze({ 'X-Requested-With': 'upbit-bot-05-live' });

/**
 * 서버 엔진 API 호출: 실패해도 throw하지 않고 { ok:false, code, message }
 * @param {object} o
 * @param {'token'|'device'} [o.auth] token: X-Local-Token(PC 화면) · device: 기기 쿠키(휴대폰 원격 화면)
 * @param {Function} [o.onDeviceAuth] 기기 인증이 풀렸을 때(401 device_auth)
 */
export function createEngineApi({ base = '', getToken = () => '', fetchImpl = (...a) => globalThis.fetch(...a), auth = 'token', onDeviceAuth = () => {} }) {
  return async function call(method, path, body, { timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    let res;
    const authHeaders = auth === 'device' ? REMOTE_HEADERS : { 'X-Local-Token': getToken() || '' };
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { ...authHeaders, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined
      });
    } catch (e) {
      return { ok: false, status: 0, code: 'network', message: '로컬 서버에 연결할 수 없어요' };
    }
    let d = null;
    try { d = await res.json(); } catch (e) { d = null; }
    if (auth === 'device' && res.status === 401 && d?.code === 'device_auth') {
      try { onDeviceAuth(d); } catch (e) { /* 화면 오류는 무시 */ }
    }
    if (d && typeof d === 'object') return res.ok ? { ok: true, ...d } : { ...d, ok: false, status: res.status };
    return { ok: false, status: res.status, code: `http_${res.status}`, message: `로컬 서버 응답 오류(${res.status})` };
  };
}

/** 서버가 준 슬롯 상태를 BotEngine처럼 읽게 해 주는 보기 객체 */
class RemoteEngine {
  constructor(mgr, id) {
    this.mgr = mgr;
    this.id = id;
  }

  get view() { return this.mgr.slotViews[this.id] || null; }
  get state() { return this.view?.state || this.mgr.blankState(this.id); }
  get running() { return !!this.view?.running; }
  get lastResult() { return this.view?.lastResult || null; }
  get barLate() { return !!this.view?.barLate; }
  get feeRate() { return this.view?.feeRate || 0.0005; }
  get status() {
    if (this.view?.status) return this.view.status;
    return 'stopped';
  }

  heartbeat() { return Promise.resolve(); }
  onPrice() {}
  buyNow(price, mode) { return this.mgr.buyNow(this.id, price, mode); }
}

export class RemoteManager extends EventTarget {
  /**
   * @param {object} o
   * @param {Function} o.call createEngineApi 결과
   * @param {()=>object} o.getSettings 브라우저의 settings(계좌 한도 계산용)
   * @param {(st:object, info:{full:boolean})=>void} [o.onState] 폴링 결과를 화면에 반영
   * @param {()=>boolean} [o.isHidden]
   */
  constructor({ call, getSettings, onState = () => {}, isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden', setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (t) => clearTimeout(t) }) {
    super();
    this.call = call;
    this.getSettings = getSettings;
    this.onState = onState;
    this.isHidden = isHidden;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.mode = 'paper';
    this.slotViews = {};
    this.engines = new Map();
    this.account = freshAccountState();
    this.parts = {};
    this.splitWaiting = false;
    this.balance = null;
    this.restored = [];
    this.restoredWhy = '';
    this.armed = false;
    this.starting = false;
    this.halted = null;
    this.down = false;
    this.authFailed = false;
    this.loaded = false;
    this.fails = 0;
    this.seq = null;
    this.bootId = '';
    this.owner = 'server';
    this.confirmPhrase = '';
    // v2.8 원격(휴대폰): 다음 요청 한 번에만 붙일 PIN(저장하지 않음), PIN·확인 문구를 묻는 함수(서버가 pin_required로 답할 때)
    this.oncePin = '';
    this.askAuth = null;
    // v0.4.1 설정 칸에 글자를 넣는 중이면 끝날 때까지 기다리는 함수(PIN 창이 입력을 끊지 않게)
    this.whenSettled = null;
    this.savingSettings = false;
    this.timer = null;
    this.polling = false;
    this.stopped = false;
    this.tail = Promise.resolve();
    this.pendingSettings = null;
    // v2.17 서버의 계정 표시값과, 저장 대기 중인 설정을 고친 때의 값(계정이 바뀌면 옛 설정을 보내지 않게)
    this.accountEpoch = '';
    this.pendingEpoch = '';
    this.putTimer = null;
    this.lastSettingsError = '';
    const self = this;
    // main.js가 broker.kind·getBalance·slippage만 쓴다
    this.broker = {
      get kind() { return self.mode; },
      async getBalance() { return self.balance; },
      slippage: 0,
      reset() {}
    };
    this.limits = this.makeLimits();
  }

  makeLimits() {
    return new AccountLimits({
      state: structuredClone(this.account || freshAccountState()),
      getSettings: () => this.getSettings().account,
      holdingCount: () => Object.values(this.slotViews).filter((v) => v.state?.position).length,
      positionsCost: () => Object.values(this.slotViews).reduce((a, v) => a + (v.state?.position?.cost || 0), 0)
    });
  }

  blankState(id) {
    return freshSlotState(partOf(id));
  }

  emit(type, detail) {
    this.dispatchEvent(makeEvent(type, detail));
  }

  // ---------- BotManager 모양 ----------
  get(id) {
    if (!id) return null;
    let e = this.engines.get(id);
    if (!e) {
      e = new RemoteEngine(this, id);
      this.engines.set(id, e);
    }
    return e;
  }

  stateOf(id) {
    return this.slotViews[id]?.state || null;
  }

  states() {
    const out = {};
    for (const [id, v] of Object.entries(this.slotViews)) out[id] = v.state;
    return out;
  }

  get runningCount() {
    return Object.values(this.slotViews).filter((v) => v.running).length;
  }

  summary(prices, balance) {
    const s = this.getSettings();
    return computeAccountSummary({ mode: this.mode, balance, prices, slots: s.slots, states: this.states(), initialKrw: balance?.initialKrw });
  }

  /** 서버가 계산해 준 예상 금액(BotManager.planView와 같은 값) */
  planView(id) {
    return this.slotViews[id]?.plan || null;
  }

  /** 서버가 판단한 바로 매수 가능 여부와 금액(BotManager.buyNowView와 같은 값) */
  buyNowView(id) {
    return this.slotViews[id]?.buyNow || null;
  }

  /** 한 몫의 돈과 손익(BotManager.partView와 같은 값) */
  partView(part) {
    return this.parts[part] || null;
  }

  sync() {}
  flush() {}
  heartbeat() {}
  onPrice() {}
  resetAll() {}

  // ---------- 폴링 ----------
  /** 처음 불러오기(저장된 로그 전체 포함) */
  async load() {
    this.seq = null;
    return this.poll();
  }

  async poll() {
    if (this.polling) return null;
    this.polling = true;
    let r;
    try {
      r = await this.call('GET', `/api/engine/state${this.seq == null ? '' : `?since=${this.seq}`}`);
    } finally {
      this.polling = false;
    }
    if (!r.ok) {
      if (r.status === 401 || r.code === 'local_token' || r.code === 'locked') {
        // 틀린 토큰으로 계속 부르면 서버가 잠긴다 → 토큰을 다시 넣을 때까지 멈춘다
        this.authFailed = true;
        this.emit('conn', { down: this.down, authFailed: true });
        return r;
      }
      this.fails += 1;
      if (this.fails >= DOWN_AFTER_FAILS && !this.down) {
        this.down = true;
        this.emit('conn', { down: true });
      }
      this.schedule();
      return r;
    }
    this.fails = 0;
    this.authFailed = false;
    if (this.down) {
      this.down = false;
      this.emit('conn', { down: false });
    }
    this.apply(r);
    this.schedule();
    return r;
  }

  apply(st) {
    const epoch = st.accountEpoch || '';
    if (epoch !== this.accountEpoch) {
      if (this.loaded) this.pendingSettings = null;
      this.accountEpoch = epoch;
    }
    if (st.owner !== 'server') {
      const prev = this.owner;
      this.owner = st.owner;
      if (prev !== st.owner) this.emit('owner', { owner: st.owner });
      return;
    }
    if (this.owner !== 'server') {
      this.owner = 'server';
      this.emit('owner', { owner: 'server' });
    }
    const full = this.seq == null || st.bootId !== this.bootId;
    // 서버가 다시 켜졌으면 이 탭이 기억한 실거래 진입 확인도 버린다(서버 armed와 같이 다시 확인 — 재시작 후 자동 무장 방지)
    if (this.bootId && st.bootId !== this.bootId) this.confirmPhrase = '';
    if (st.bootId !== this.bootId && this.seq != null) {
      // 서버가 다시 켜졌다: seq가 처음부터라 다음 요청은 전체로
      this.bootId = st.bootId;
      this.seq = null;
      this.schedule(0);
      return;
    }
    this.bootId = st.bootId;
    const prevViews = this.slotViews;
    this.mode = st.mode;
    this.slotViews = st.slots || {};
    this.account = st.account || freshAccountState();
    this.parts = st.parts || {};
    this.splitWaiting = !!st.splitWaiting;
    this.limits = this.makeLimits();
    this.balance = st.balance || null;
    this.restored = st.restored || [];
    this.restoredWhy = st.restoredWhy || '';
    this.armed = !!st.armed;
    this.starting = !!st.starting;
    const wasHalted = this.halted;
    this.halted = st.halt || null;
    this.loaded = true;
    this.onState(st, { full });
    if (full) {
      this.emit('logs', { logs: st.logsAll || { paper: [], live: [] } });
    } else {
      for (const l of st.logs || []) {
        const { seq, ...entry } = l;
        this.emit('log', { ...entry, fromServer: true });
      }
    }
    this.seq = st.seq;
    for (const id of new Set([...Object.keys(prevViews), ...Object.keys(this.slotViews)])) {
      if (JSON.stringify(prevViews[id]) !== JSON.stringify(this.slotViews[id])) this.emit('status', { slotId: id });
    }
    if (!wasHalted && this.halted) this.emit('halt', { reason: this.halted.reason });
  }

  schedule(ms) {
    if (this.stopped || this.authFailed) return;
    this.clearTimer(this.timer);
    const wait = ms ?? (this.isHidden() ? POLL_HIDDEN_MS : POLL_VISIBLE_MS);
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.poll();
    }, wait);
  }

  /** 화면 복귀·조작 직후·토큰 입력 뒤 바로 다시 읽기 */
  pollNow() {
    this.authFailed = false;
    this.schedule(0);
  }

  /** 폴링 멈춤(되돌리기 직후 새로고침 전) */
  stopPolling() {
    this.stopped = true;
    this.clearTimer(this.timer);
    this.timer = null;
  }

  // ---------- 조작(한 줄로) ----------
  op(fn) {
    const run = this.tail.then(async () => {
      await this.flushSettings();
      return fn();
    });
    this.tail = run.catch(() => {});
    return run.finally(() => this.pollNow());
  }

  /**
   * 조작 요청. v2.8 원격(휴대폰)에서 서버가 PIN·확인 문구를 요구하면(pin_required·pin_wrong) askAuth로 물어 다시 보낸다(최대 3번)
   * PIN은 이 요청에만 쓰고 기억하지 않는다
   */
  async send(method, path, body = {}) {
    let extra = {};
    if (this.oncePin) {
      extra.pin = this.oncePin;
      this.oncePin = '';
    }
    let r;
    for (let i = 0; i < 4; i++) {
      r = await this.call(method, path, { ...body, ...(this.confirmPhrase ? { confirmPhrase: this.confirmPhrase } : {}), ...extra, requestId: requestId() });
      if (r.ok || !this.askAuth || (r.code !== 'pin_required' && r.code !== 'pin_wrong') || i === 3) return r;
      const ans = await this.askAuth({ need: r.need || { pin: true, phrase: null }, message: r.message || '', code: r.code, path });
      if (!ans) return { ...r, code: 'cancelled', message: '확인을 취소했어요' };
      extra = { ...(ans.pin ? { pin: ans.pin } : {}), ...(ans.phrase ? { confirmPhrase: ans.phrase } : {}) };
    }
    return r;
  }

  /** 설정 저장(입력 300ms 디바운스). 서버가 거부하면 lastSettingsError + 'settings-error' 이벤트 */
  queueSettings(settings2) {
    this.pendingSettings = structuredClone(settings2);
    this.pendingEpoch = this.accountEpoch;
    this.clearTimer(this.putTimer);
    this.putTimer = this.setTimer(() => {
      this.putTimer = null;
      this.op(() => null);
    }, SETTINGS_DEBOUNCE_MS);
  }

  get hasPendingSettings() {
    return !!this.pendingSettings || this.savingSettings;
  }

  /**
   * 미뤄 둔 설정을 보낸다. v0.4.1: 원격에서 서버가 PIN을 요구하면(금액·한도 늘리기) 물어서 다시 보낸다(최대 3번)
   * 기다리는 사이 설정을 또 고쳤으면 옛 값 대신 새 값을 먼저 보내 본다
   */
  async flushSettings() {
    if (!this.pendingSettings) return null;
    const path = '/api/engine/settings';
    const take = () => {
      const s2 = this.pendingSettings;
      this.pendingSettings = null;
      this.clearTimer(this.putTimer);
      this.putTimer = null;
      return s2;
    };
    let r;
    this.savingSettings = true;
    try {
      let s2 = take();
      let pin = '';
      for (let asked = 0; ;) {
        r = await this.call('PUT', path, { settings2: s2, ...(this.pendingEpoch ? { accountEpoch: this.pendingEpoch } : {}), ...(pin ? { pin } : {}) });
        if (r.ok || !this.askAuth || (r.code !== 'pin_required' && r.code !== 'pin_wrong') || asked === 3) break;
        await this.whenSettled?.();
        if (this.pendingSettings) {
          s2 = take();
          pin = '';
          continue;
        }
        asked += 1;
        const ans = await this.askAuth({ need: r.need || { pin: true, phrase: null }, message: r.message || '', code: r.code, path });
        if (!ans) {
          r = { ...r, code: 'cancelled', message: 'PIN 확인을 취소했어요' };
          break;
        }
        pin = ans.pin;
      }
    } finally {
      this.savingSettings = false;
    }
    this.lastSettingsError = r.ok ? '' : r.message || r.code || '설정 저장 실패';
    if (!r.ok) this.emit('settings-error', { message: this.lastSettingsError, code: r.code });
    return r;
  }

  async startAll(ids, onProgress = () => {}) {
    return this.op(async () => {
      onProgress(0, ids.length, ids[0] || null);
      const r = await this.send('POST', '/api/engine/start', { ids });
      onProgress(ids.length, ids.length, null);
      if (!r.ok) return ids.map((id) => ({ id, ok: false, error: r.message || r.code }));
      return r.results || [];
    });
  }

  async start(id) {
    const [r] = await this.startAll([id]);
    if (r && !r.ok) throw new Error(r.error);
  }

  stop(id) {
    return this.op(() => this.send('POST', '/api/engine/stop', { ids: [id] }));
  }

  stopAll(reason) {
    return this.op(() => this.send('POST', '/api/engine/stop', { all: true, reason }));
  }

  emergencyStop() {
    // 줄을 서지 않는다(시작 중이어도 바로)
    return this.send('POST', '/api/engine/halt').finally(() => this.pollNow());
  }

  async releaseGuard() {
    const r = await this.op(() => this.send('POST', '/api/engine/guard/release'));
    if (!r.ok) throw new Error(r.message || r.code);
    return true;
  }

  /** 서버가 거절하면 던지지 않고 까닭을 돌려준다(BotManager와 같은 모양). 답을 못 받았으면 저절로 다시 보내지 않는다 */
  async ask(path, body) {
    const r = await this.op(() => this.send('POST', path, body));
    if (r.ok) return r;
    return { ...r, error: r.code === 'network' ? '서버의 답을 받지 못했어요 · 카드에서 확인하세요' : r.message || r.code };
  }

  /** @param {{mode:string, items:{id:string, tradeNo:number}[]}} seen 확인 창에서 본 모드와 보유 목록. 지금과 다르면 서버가 팔지 않는다 */
  sellAll(seen) {
    return this.ask('/api/engine/liquidate', seen);
  }

  /** @param {{mode:string, id:string, tradeNo:number}} seen 확인 창에서 본 것. 지금과 다르면 서버가 팔지 않는다 */
  sell(id, seen) {
    return this.ask('/api/engine/sell', { ...seen, id });
  }

  /** 추세 새로 사기 켜고 끄기 */
  setTrendBuy(on) {
    return this.ask('/api/engine/trend-buy', { on });
  }

  /** 모자란 코인을 고른 몫에서 뺀다 */
  fixShort(market, part) {
    return this.ask('/api/engine/short', { market, part });
  }

  /**
   * @param {string} mode 확인 창에 보인 모드. 서버의 모드와 다르면 서버가 사지 않는다
   * @returns {Promise<{ok:boolean, error?:string, code?:string, price?:number}>} BotEngine.buyNow와 같은 모양
   */
  async buyNow(id, price, mode) {
    const r = await this.op(() => this.send('POST', '/api/engine/buy', { id, price, mode }));
    if (r.ok) return { ok: true };
    // 기다리는 사이 읽은 상태는 '주문 중'일 수 있다. 새 값으로 바로 다시 묻게 서버가 방금 본 것으로 바꾼다
    if (r.buyNow && this.slotViews[id]) this.slotViews[id].buyNow = r.buyNow;
    // 답을 받지 못했으면 샀는지 모른다. 저절로 다시 보내지 않는다
    const error = r.code === 'network' ? '서버의 답을 받지 못해 샀는지 몰라요 · 카드에서 확인하세요' : r.message || r.code;
    return { ok: false, code: r.code, error, price: r.price };
  }

  resetPaper() {
    return this.op(() => this.send('POST', '/api/engine/paper/reset'));
  }

  setMode(mode, extra = {}) {
    return this.op(() => this.send('POST', '/api/engine/mode', { mode, ...extra }));
  }

  /** 서버 실행 끝내기: 서버가 전체 정지 후 저장 데이터를 돌려준다(브라우저 저장소에 넣고 새로고침) */
  release() {
    return this.op(() => this.send('POST', '/api/engine/release'));
  }
}
