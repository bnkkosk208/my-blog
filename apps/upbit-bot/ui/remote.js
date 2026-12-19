// v2.5 원격 보기(B안): 로컬 서버가 봇을 실행할 때 브라우저는 화면·조작만 한다
// RemoteManager는 main.js가 쓰는 BotManager 모양(get·states·runningCount·limits·summary·start…)을 서버 API로 흉내 낸다
// - 동기화: 짧은 폴링(화면이 보이면 1초, 숨기면 10초). 토큰은 헤더(X-Local-Token)로만 — URL에 넣지 않는다
// - 조작은 한 줄로(설정 저장 → 시작처럼 순서가 바뀌지 않게). 서버가 꺼지면 down=true, 브라우저가 대신 엔진을 켜지 않는다
import { AccountLimits, computeAccountSummary } from '../lib/bot-manager.js';
import { freshSlotState, freshAccountState } from '../lib/slots.js';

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

/** 서버 엔진 API 호출: 실패해도 throw하지 않고 { ok:false, code, message } */
export function createEngineApi({ base = '', getToken, fetchImpl = (...a) => globalThis.fetch(...a) }) {
  return async function call(method, path, body) {
    let res;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        cache: 'no-store',
        headers: { 'X-Local-Token': getToken() || '', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : undefined
      });
    } catch (e) {
      return { ok: false, status: 0, code: 'network', message: '로컬 서버에 연결할 수 없습니다' };
    }
    let d = null;
    try { d = await res.json(); } catch (e) { d = null; }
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
  get nextEvalAt() { return this.view?.nextEvalAt || null; }
  get refreshing() { return !!this.view?.refreshing; }
  get feeRate() { return this.view?.feeRate || 0.0005; }
  get status() {
    if (this.view?.status) return this.view.status;
    return 'stopped';
  }

  heartbeat() { return Promise.resolve(); }
  onPrice() {}
  sellPosition() { return this.mgr.sell(this.id); }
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
    this.timer = null;
    this.polling = false;
    this.stopped = false;
    this.tail = Promise.resolve();
    this.pendingSettings = null;
    this.putTimer = null;
    this.lastSettingsError = '';
    this.allowPartial = false;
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

  blankState() {
    return freshSlotState();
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

  sync() {}
  forget() { return true; }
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
    if (st.owner !== 'server') {
      this.owner = st.owner;
      this.emit('owner', { owner: st.owner });
      return;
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

  send(method, path, body = {}) {
    return this.call(method, path, { ...body, requestId: requestId(), ...(this.confirmPhrase ? { confirmPhrase: this.confirmPhrase } : {}) });
  }

  /** 설정 저장(입력 300ms 디바운스). 서버가 거부하면 lastSettingsError + 'settings-error' 이벤트 */
  queueSettings(settings2) {
    this.pendingSettings = structuredClone(settings2);
    this.clearTimer(this.putTimer);
    this.putTimer = this.setTimer(() => {
      this.putTimer = null;
      this.op(() => null);
    }, SETTINGS_DEBOUNCE_MS);
  }

  get hasPendingSettings() {
    return !!this.pendingSettings;
  }

  async flushSettings() {
    if (!this.pendingSettings) return null;
    const s2 = this.pendingSettings;
    this.pendingSettings = null;
    this.clearTimer(this.putTimer);
    this.putTimer = null;
    const r = await this.call('PUT', '/api/engine/settings', { settings2: s2 });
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

  async liquidateAll() {
    const r = await this.op(() => this.send('POST', '/api/engine/liquidate'));
    if (!r.ok) throw new Error(r.message || r.code);
    return r.results || [];
  }

  async manualBuy(id, { krw, expectAdd = false, startAfter = false } = {}) {
    const r = await this.op(() => this.send('POST', '/api/engine/buy', { id, krw, expectAdd, startAfter }));
    if (!r.ok) return { ok: false, error: r.message || r.code };
    return r.result || { ok: false, error: '응답 없음' };
  }

  async sell(id) {
    const r = await this.op(() => this.send('POST', '/api/engine/sell', { id }));
    if (!r.ok) throw new Error(r.message || r.code);
    return r;
  }

  resetPaper() {
    return this.op(() => this.send('POST', '/api/engine/paper/reset'));
  }

  setMode(mode) {
    return this.op(() => this.send('POST', '/api/engine/mode', { mode }));
  }

  /** 서버 실행 끝내기: 서버가 전체 정지 후 저장 데이터를 돌려준다(브라우저 저장소에 넣고 새로고침) */
  release() {
    return this.op(() => this.send('POST', '/api/engine/release'));
  }
}
