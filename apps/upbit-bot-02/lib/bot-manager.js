// BotManager(v2): 슬롯마다 BotEngine 1개를 만들고 계좌(브로커 1개)·하루 한도·주문 순서를 함께 관리한다. DOM 없음
import { BotEngine } from './bot.js';
import { kstDateKey } from './candles.js';
import { coinOf } from './brokers.js';
import { MAX_SLOTS_SERVER, DEFAULT_MAX_LOSS_PCT, slotConfig, freshSlotState, freshAccountState } from './slots.js';


function makeEvent(type, detail) {
  const e = new Event(type);
  e.detail = detail;
  return e;
}

/** 프라미스 체인 뮤텍스: 모든 슬롯 주문을 한 줄로 처리한다(LiveBroker in_flight 충돌·잔고 경합 방지) */
export function createLock() {
  let tail = Promise.resolve();
  return function lock(fn) {
    const run = tail.then(() => fn());
    tail = run.catch(() => {});
    return run;
  };
}

/**
 * 계좌 단위 하루 한도(전 슬롯 합산). 날짜 기준은 KST 자정(v1 kstDateKey와 같음)
 * state: slots.js freshAccountState() — 저장 객체를 그대로 고친다
 */
export class AccountLimits {
  constructor({ state, getSettings, now = () => Date.now(), holdingCount = () => 0, positionsCost = () => 0, onChange = () => {}, onReached = () => {} }) {
    this.state = state || freshAccountState();
    const fresh = freshAccountState();
    for (const k of ['guard', 'perf']) this.state[k] = { ...fresh[k], ...(this.state[k] || {}) };
    this.getSettings = getSettings;
    this.now = now;
    this.holdingCount = holdingCount;
    this.positionsCost = positionsCost;
    this.onChange = onChange;
    this.onReached = onReached;
  }

  roll() {
    const key = kstDateKey(this.now());
    const s = this.state;
    let changed = false;
    if (s.dailyCount?.date !== key) { s.dailyCount = { date: key, count: 0 }; changed = true; }
    if (s.dailyPnl?.date !== key) { s.dailyPnl = { date: key, pnl: 0, base: 0 }; changed = true; }
    if (s.buyHalt && s.buyHalt.date !== key) { s.buyHalt = null; changed = true; }
    if (changed) this.onChange();
    return key;
  }

  get halted() {
    this.roll();
    return this.state.buyHalt;
  }

  get count() {
    this.roll();
    return this.state.dailyCount.count;
  }

  /**
   * 매수 허용: count + 보유 슬롯 수 + 2 ≤ max (이번 매수·그 청산·이미 보유한 슬롯들의 청산을 남겨 둠). 매도는 막지 않는다
   * addTo=true(v2.2 추가 매수): 이 슬롯의 청산분은 이미 보유 수(held)에 들어 있으므로 이번 매수 1회분만 더 남긴다
   */
  canBuy({ addTo = false } = {}) {
    this.roll();
    if (this.state.buyHalt) return { ok: false, reason: this.state.buyHalt.reason };
    const max = this.getSettings().dailyMaxOrders;
    const count = this.state.dailyCount.count;
    const held = this.holdingCount();
    if (max > 0 && count + held + (addTo ? 1 : 2) > max) {
      return { ok: false, reason: `하루 주문 ${max}회(계좌 합산) — 오늘 ${count}회, 보유 ${held}종목 청산분 남김` };
    }
    return { ok: true };
  }

  /** 그날 첫 매수 직전 기준 금액 = KRW 잔고 + 봇 포지션 원가 합 */
  noteBase(krw) {
    this.roll();
    if (!this.state.dailyPnl.base) {
      this.state.dailyPnl.base = krw + this.positionsCost();
      this.onChange();
    }
  }

  recordOrder() {
    this.roll();
    this.state.dailyCount.count += 1;
    this.onChange();
  }

  // soldCost: 이번 매도분 원가. 오늘 매수가 없어 기준 금액이 없으면 v1처럼 그 원가를 기준으로 본다(한도가 꺼지지 않게)
  recordPnl(pnl, soldCost = 0) {
    this.roll();
    this.state.dailyPnl.pnl += pnl;
    this.state.guard.realized += pnl;
    this.state.perf.realized += pnl;
    this.onChange();
    const lim = this.getSettings().dailyLossLimit;
    const base = this.state.dailyPnl.base || soldCost;
    if (lim?.on && base > 0 && this.state.dailyPnl.pnl <= -base * lim.pct / 100) {
      this.onReached(`하루 손실 한도 −${lim.pct}%(계좌 합산 ${Math.round(this.state.dailyPnl.pnl).toLocaleString('ko-KR')}원)`);
    }
  }

  /** 신규 매수 중단 기록. 처음이면 true */
  halt(reason) {
    this.roll();
    if (this.state.buyHalt) return false;
    this.state.buyHalt = { date: this.state.dailyCount.date, reason };
    this.onChange();
    return true;
  }
}

/**
 * 계좌 요약(순수 함수, 4.5)
 * @param {{ mode, balance, prices, slots, states, initialKrw? }} o
 */
export function computeAccountSummary({ mode, balance, prices = {}, slots = [], states = {}, initialKrw = 0 }) {
  const slotCoins = new Map(slots.map((s) => [coinOf(s.market), s.market]));
  const rows = slots.map((s) => {
    const st = states[s.id] || {};
    const pos = st.position || null;
    const price = prices[s.market] || 0;
    const row = { id: s.id, market: s.market, qty: pos?.qty || 0, cost: pos?.cost || 0, price, realized: st.realizedPnl || 0, dryRun: !!pos?.dryRun };
    if (pos && price > 0 && pos.cost > 0) {
      row.value = pos.qty * price;
      row.unrealized = row.value - pos.cost;
      row.unrealizedPct = row.unrealized / pos.cost;
    }
    return row;
  });
  // v2.4 총매입·총평가: 봇 슬롯 포지션만(수수료 포함 cost 기준). 가격이 없는 포지션은 평균 매수가로 임시 계산
  const held = rows.filter((r) => r.qty > 0 && r.cost > 0);
  let totalValue = 0;
  let valueEstimated = false;
  for (const r of held) {
    if (r.price > 0) totalValue += r.qty * r.price;
    else {
      const pos = states[r.id]?.position;
      totalValue += r.qty * (pos?.avgPrice || 0);
      valueEstimated = true;
    }
  }
  const totalCost = held.reduce((a, r) => a + r.cost, 0);
  const totalPnl = totalValue - totalCost;
  const out = {
    mode,
    rows,
    realized: rows.reduce((a, r) => a + r.realized, 0),
    // 예전 이름 유지: 총평가와 어긋나지 않게 totalPnl과 같은 값
    unrealized: totalPnl,
    totalCost,
    totalValue,
    totalPnl,
    totalPnlPct: totalCost > 0 ? totalPnl / totalCost : null,
    holdingCount: held.length,
    valueEstimated,
    priceWaiting: false,
    krw: null,
    total: null,
    totalReturn: null,
    othersAtAvg: false
  };
  if (!balance) return out;
  out.krw = balance.krw;
  let total = (balance.krw || 0) + (mode === 'live' ? balance.krwLocked || 0 : 0);
  for (const [coin, h] of Object.entries(balance.coins || {})) {
    const qty = (h.qty || 0) + (mode === 'live' ? h.locked || 0 : 0);
    const market = slotCoins.get(coin);
    if (market) {
      const p = prices[market];
      if (p > 0) total += qty * p;
      else {
        if (qty > 0) out.priceWaiting = true;
        total += qty * (h.avgPrice || 0);
      }
    } else if (mode === 'paper') {
      // 슬롯에 없는 보유 코인은 평균 매수가로(실거래는 v1처럼 슬롯 종목만 합산)
      if (qty > 0) out.othersAtAvg = true;
      total += qty * (h.avgPrice || 0);
    }
  }
  out.total = total;
  const init = balance.initialKrw || initialKrw;
  if (mode === 'paper' && init > 0) out.totalReturn = total / init - 1;
  return out;
}

// P1 안의 순서: 슬롯 순서
export function candleRank(slot, index, holding) {
  return index;
}

const GUARD_RETRY_MS = 10 * 1000;
const GUARD_MAX_TRIES = 30;
export const GUARD_STUCK_MSG = '손실 한도 정리 중 멈춤 — 남은 보유분을 모두 팔거나 화면 위에서 해제한 뒤 하세요';

export class BotManager extends EventTarget {
  /**
   * @param {object} o
   * @param {'paper'|'live'} o.mode
   * @param {object} o.broker 공유 브로커 1개
   * @param {(unit, market, opts)=>Promise<Array>} o.getCandles 캔들(캐시 경유). opts: { priority, rank }
   * @param {(market)=>number} o.getPrice
   * @param {()=>object|null} o.load bot2:{mode} 저장값
   * @param {(obj)=>void} o.save
   * @param {()=>object} o.getAccountSettings { dailyMaxOrders, dailyLossLimit, maxLossPct }
   * @param {()=>{maxOrderKrw?:number, maxMarketKrw?:number}} [o.getCaps] 서버(.env) 한도(번 돈 다시 투자가 넘지 않을 금액)
   * @param {()=>void} [o.commit] save한 값을 디스크까지 바로 쓴다(서버). 실패하면 throw
   */
  constructor({ mode = 'paper', broker, getCandles, getPrice, now = () => Date.now(), load = () => null, save = () => {}, getAccountSettings, maxSlots = MAX_SLOTS_SERVER, saveDebounceMs = 250, allowPartial = false, commit = () => {}, getCaps = () => ({}) }) {
    super();
    this.mode = mode;
    this.broker = broker;
    this.getCandles = getCandles;
    this.getPrice = getPrice;
    this.now = now;
    this.saveFn = save;
    this.commitFn = commit;
    this.getCaps = getCaps;
    this.getAccountSettings = getAccountSettings || (() => ({ dailyMaxOrders: 20, dailyLossLimit: { on: false, pct: 5 }, maxLossPct: DEFAULT_MAX_LOSS_PCT }));
    this.maxSlots = maxSlots;
    this.saveDebounceMs = saveDebounceMs;
    this.allowPartial = allowPartial;
    this.lock = createLock();
    this.engines = new Map();
    this.slots = [];
    const saved = load();
    this.data = saved && saved.version === 2
      ? { version: 2, slots: { ...(saved.slots || {}) }, account: { ...freshAccountState(), ...(saved.account || {}) }, wasRunning: [...(saved.wasRunning || [])] }
      : { version: 2, slots: {}, account: freshAccountState(), wasRunning: [] };
    // 새로고침 전 실행 중이던 슬롯: 정지 상태로 복원하고 사용자가 "재개"를 눌러야 다시 시작(v1과 같음)
    const was = new Set(this.data.wasRunning);
    for (const [id, st] of Object.entries(this.data.slots)) {
      if (st?.running) {
        was.add(id);
        st.running = false;
      }
    }
    this.restored = [...was];
    this.data.wasRunning = [];
    this.saveTimer = null;
    this.limits = new AccountLimits({
      state: this.data.account,
      getSettings: this.getAccountSettings,
      now,
      holdingCount: () => [...this.engines.values()].filter((e) => e.state.position).length,
      positionsCost: () => [...this.engines.values()].reduce((a, e) => a + (e.state.position?.cost || 0), 0),
      onChange: () => this.scheduleSave(),
      onReached: (reason) => this.haltBuys(reason)
    });
    // 손실 한도 매도 도중 다시 켜졌을 때: 모의는 이어서 팔고, 실거래는 스스로 주문하지 않는다
    // 실거래는 사람이 다 팔거나 해제할 때까지 '정리 중 멈춤'으로 남아 시작·매수를 막는다(다시 켜도 그대로)
    this.guardBusy = false;
    this.guardNextAt = 0;
    this.guardInterrupted = false;
    this.lastGuardCheck = 0;
    if (this.data.account.guard.tripped?.selling && mode === 'live') {
      Object.assign(this.data.account.guard.tripped, { selling: false, interrupted: true });
      this.guardInterrupted = true;
    }
    this.flush();
  }

  emit(type, detail) {
    this.dispatchEvent(makeEvent(type, detail));
  }

  log(kind, msg, extra = {}) {
    const entry = { at: this.now(), mode: this.mode, kind, market: '', msg, ...extra };
    this.emit('log', entry);
    return entry;
  }

  // ---------- 저장 ----------
  snapshot() {
    return {
      version: 2,
      slots: structuredClone(this.data.slots),
      account: structuredClone(this.data.account),
      wasRunning: [...this.engines.entries()].filter(([, e]) => e.running).map(([id]) => id)
    };
  }

  flush() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.saveFn(this.snapshot());
  }

  scheduleSave() {
    if (this.saveTimer) return;
    if (!this.saveDebounceMs) {
      this.flush();
      return;
    }
    this.saveTimer = setTimeout(() => this.flush(), this.saveDebounceMs);
  }

  // ---------- 슬롯 ----------
  slotIndex(id) {
    return this.slots.findIndex((s) => s.id === id);
  }

  slotOf(id) {
    return this.slots.find((s) => s.id === id) || null;
  }

  get(id) {
    return this.engines.get(id) || null;
  }

  stateOf(id) {
    return this.engines.get(id)?.state || this.data.slots[id] || null;
  }

  states() {
    const out = {};
    for (const s of this.slots) out[s.id] = this.stateOf(s.id);
    return out;
  }

  get runningCount() {
    return [...this.engines.values()].filter((e) => e.running).length;
  }

  candleOpts(id) {
    const slot = this.slotOf(id);
    const e = this.engines.get(id);
    return { priority: 1, rank: slot ? candleRank(slot, this.slotIndex(id), !!e?.state.position) : 99 };
  }

  makeEngine(id) {
    const st = this.data.slots[id] || freshSlotState();
    const e = new BotEngine({
      broker: this.broker,
      mode: this.mode,
      getCandles: (unit, market) => this.getCandles(unit, market, this.candleOpts(id)),
      getPrice: this.getPrice,
      now: this.now,
      state: st,
      saveState: (s) => {
        this.data.slots[id] = s;
        this.scheduleSave();
      },
      slotId: id,
      limits: this.limits,
      orderLock: this.lock,
      onHaltRequest: (reason) => this.haltBuys(reason),
      onDataError: (err) => this.onDataError(id, err),
      allowPartial: this.allowPartial,
      getCaps: this.getCaps,
      commit: () => {
        this.flush();
        this.commitFn();
      }
    });
    e.addEventListener('log', (ev) => this.emit('log', ev.detail));
    e.addEventListener('status', (ev) => {
      this.data.slots[id] = e.state;
      this.flush();
      this.emit('status', { slotId: id, ...ev.detail });
    });
    e.addEventListener('fill', (ev) => {
      this.flush();
      this.emit('fill', { slotId: id, fill: ev.detail });
    });
    e.addEventListener('evaluate', (ev) => this.emit('evaluate', { slotId: id, result: ev.detail }));
    return e;
  }

  /** 슬롯 목록 반영: 새 슬롯 엔진 생성, 없어진 슬롯 엔진 폐기, 정지 슬롯은 최신 설정으로 */
  sync(slots) {
    this.slots = slots;
    const ids = new Set(slots.map((s) => s.id));
    for (const [id, e] of [...this.engines.entries()]) {
      if (ids.has(id)) continue;
      if (e.running || e.state.position || e.state.pendingOrder) continue; // 정지·미보유만 폐기(삭제 규칙이 먼저 막는다)
      this.engines.delete(id);
      delete this.data.slots[id];
    }
    for (const s of slots) {
      let e = this.engines.get(s.id);
      if (!e) {
        e = this.makeEngine(s.id);
        this.engines.set(s.id, e);
        this.data.slots[s.id] = e.state;
      }
      if (!e.running) e.configure(slotConfig(s, this.mode));
    }
    this.flush();
  }

  /** 저장된 슬롯 상태 지우기(삭제한 슬롯) */
  forget(id) {
    const e = this.engines.get(id);
    if (e && (e.running || e.state.position || e.state.pendingOrder)) return false;
    this.engines.delete(id);
    delete this.data.slots[id];
    this.flush();
    return true;
  }

  /** 종목 시작. 하루 한도에 닿은 날이면 새 매수만 쉬고 돈다. 전체 손실 한도로 멈춘 뒤라면 손실을 0부터 다시 센다 */
  async start(id) {
    const slot = this.slotOf(id);
    const e = this.engines.get(id);
    if (!slot || !e) throw new Error('슬롯이 없습니다');
    if (e.running) return;
    e.configure(slotConfig(slot, this.mode));
    if (this.guard.tripped?.selling) throw new Error('전체 손실 한도에 닿아 파는 중입니다. 다 판 뒤에 시작하세요');
    if (this.guardStuck()) throw new Error(GUARD_STUCK_MSG);
    const halt = this.limits.halted;
    e.state.exitOnly = !!halt;
    if (halt) e.log('warn', `오늘은 하루 한도로 새 매수를 하지 않습니다(${halt.reason}) — 밤 12시에 풀립니다`);
    try {
      await e.start();
      this.resetGuard();
      this.joinGuard(id);
    } catch (err) {
      e.stop(`봇 시작 실패: ${err.message}`, 'error');
      throw err;
    }
  }

  /** 여러 슬롯을 슬롯 순서대로 시작(캔들은 요청 줄에서 차례로). onProgress(done, total, id) */
  async startAll(ids, onProgress = () => {}) {
    const list = (ids || this.slots.map((s) => s.id)).filter((id) => this.engines.get(id) && !this.engines.get(id).running);
    const results = [];
    for (let i = 0; i < list.length; i++) {
      onProgress(i, list.length, list[i]);
      try {
        await this.start(list[i]);
        results.push({ id: list[i], ok: true });
      } catch (err) {
        results.push({ id: list[i], ok: false, error: err.message });
      }
    }
    onProgress(list.length, list.length, null);
    return results;
  }

  /**
   * 지금 매수 / 추가 매수(v2.2, 수동). 정지 슬롯이면 최신 설정으로 엔진을 맞춘 뒤 현재가 시장가로 산다
   * startAfter: 정지 슬롯이면 매수 뒤 이 종목을 시작. 시작에 실패해도 포지션은 그대로 둔다
   * onFilled(Review v2.5): 체결 뒤 봇 시작(캔들 요청 — 브라우저는 Origin 한도로 10초 넘게 걸릴 수 있음) 전에 한 번 부른다(화면 진행 표시용)
   * @returns {Promise<{ok, error?, fill?, position?, started?, startError?}>}
   */
  async manualBuy(id, { krw, expectAdd = false, expectNew = false, startAfter = false, onFilled = null } = {}) {
    const slot = this.slotOf(id);
    const e = this.engines.get(id);
    if (!slot || !e) return { ok: false, error: '슬롯이 없습니다' };
    if (!e.running) e.configure(slotConfig(slot, this.mode));
    const willStart = !!startAfter && !e.running;
    if (this.guardStuck()) return { ok: false, error: GUARD_STUCK_MSG };
    if (this.guard.tripped && (this.guard.tripped.selling || !willStart)) {
      return { ok: false, error: this.guard.tripped.selling ? '전체 손실 한도에 닿아 파는 중입니다' : '전체 손실 한도로 멈춘 상태입니다. 봇을 다시 시작한 뒤 사세요' };
    }
    if (willStart && !e.trendNow()) {
      // 추세가 아래인데 사면 시작하자마자 팔게 되므로 먼저 봉을 받아 확인한다(못 받으면 아래 시작에서 알린다)
      try { await e.refreshCandles(); } catch (err) { /* start()가 다시 받는다 */ }
    }
    const r = await e.manualBuy({ krw, expectAdd, expectNew, willStart });
    if (r.ok && willStart && !e.running) {
      try {
        onFilled?.(r);
      } catch (err) {
        // 화면 표시용 콜백 오류는 시작을 막지 않는다
      }
      try {
        await this.start(id);
        r.started = true;
      } catch (err) {
        r.startError = err.message;
        e.log('warn', '감시 안 함 — 이 종목을 시작해야 봇이 팔아 줍니다');
      }
    }
    this.flush();
    return r;
  }

  stop(id, reason = '사용자 정지') {
    this.engines.get(id)?.stop(reason);
  }

  stopAll(reason = '전체 정지', kind = 'info') {
    for (const e of this.engines.values()) {
      if (e.running) e.stop(reason, kind);
    }
  }

  /** 모두 정지(긴급): 전 슬롯 정지 + (실거래) 슬롯 마켓마다 미체결 취소, 순차. 자동 매도 없음 */
  async emergencyStop() {
    for (const e of this.engines.values()) {
      if (e.running) {
        e.state.running = false;
        e.setStatus();
      }
    }
    if (this.guard.tripped?.selling) {
      this.guard.tripped.selling = false;
      this.log('warn', '전체 손실 한도 매도도 멈췄습니다 — 남은 보유분은 직접 파세요');
    }
    this.log('warn', '모두 정지 — 전 슬롯을 멈췄습니다(보유분은 그대로)');
    if (this.broker.kind === 'live') {
      for (const s of this.slots) {
        try {
          const n = await this.broker.cancelAll(s.market);
          this.log('info', `${s.market} 미체결 주문 ${n}건 취소 요청`, { market: s.market, slotId: s.id });
        } catch (err) {
          this.log('error', `${s.market} 미체결 주문 취소 실패: ${err.message}`, { market: s.market, slotId: s.id });
        }
      }
    }
    this.flush();
  }

  /** 전 종목 청산: 전 슬롯 정지 후 보유 슬롯마다 시장가 매도, 순차. 결과 요약 */
  async liquidateAll() {
    this.stopAll('전 종목 청산 — 슬롯 정지');
    const results = [];
    for (const s of this.slots) {
      const e = this.engines.get(s.id);
      if (!e?.state.position) continue;
      if (!e.config) e.configure(slotConfig(s, this.mode));
      const before = e.state.position;
      // sellPosition()은 판정 중(busy)이면 건너뛰므로 주문 줄(orderLock)을 직접 거친다. 이미 팔렸으면 doSell이 아무것도 안 함
      const market = before.market || s.market;
      await e.executeSell('전 종목 청산', this.getPrice(market), { manual: true });
      results.push({ id: s.id, market: before.market || s.market, ok: !e.state.position || e.state.position.qty < before.qty });
    }
    this.guardStuck();
    this.flush();
    return results;
  }

  /** 하루 한도 도달: 오늘은 새 매수만 쉰다. 매도는 계속하고 밤 12시(KST)에 저절로 풀린다 */
  haltBuys(reason) {
    if (this.limits.halt(reason)) {
      this.log('warn', `계좌 일일 한도 도달 — 오늘은 새 매수를 하지 않습니다(${reason})`);
      this.emit('halt', { reason });
    }
    this.syncExitOnly();
    this.flush();
  }

  syncExitOnly() {
    const halted = !!this.limits.halted;
    for (const e of this.engines.values()) {
      if (!e.running || !!e.state.exitOnly === halted) continue;
      e.state.exitOnly = halted;
      e.exitOnlyLogged = false;
      if (!halted) e.log('info', '날짜가 바뀌어 새 매수를 다시 합니다');
      e.setStatus();
    }
  }

  // ---------- 전체 손실 한도 ----------
  get guard() {
    return this.data.account.guard;
  }

  /** 손실을 세기 시작한 뒤 시작한 적이 있는 종목. 이 종목들의 한도만 손실 한도 계산에 넣는다 */
  joinGuard(id) {
    const joined = this.guard.joined || [];
    if (joined.includes(id)) return;
    this.guard.joined = [...joined, id];
    this.scheduleSave();
  }

  /** 지금 손익: 실현(다시 시작한 뒤) + 평가, 한도 금액. 가격을 모르는 보유분은 0으로 본다 */
  lossView() {
    const joined = this.guard.joined || [];
    const counted = this.slots.filter((s) => joined.includes(s.id) || this.engines.get(s.id)?.running || this.engines.get(s.id)?.state.position);
    const budget = counted.reduce((a, s) => a + Math.max(0, Number(s.params?.[s.strategyId]?.budgetKrw) || 0), 0);
    let unrealized = 0;
    for (const e of this.engines.values()) {
      const pos = e.state.position;
      if (!pos) continue;
      const price = this.getPrice(pos.market || e.config?.market);
      if (price > 0) unrealized += pos.qty * price - pos.cost;
    }
    const pct = Number(this.getAccountSettings().maxLossPct) || DEFAULT_MAX_LOSS_PCT;
    return { budget, unrealized, pnl: this.guard.realized + unrealized, limit: budget * pct / 100, pct };
  }

  /** 손실 한도로 파는 도중 꺼져 멈춘 상태인지. 보유분이 모두 없어졌으면(사람이 다 팔았으면) 여기서 풀린다 */
  guardStuck() {
    const t = this.guard.tripped;
    if (!t?.interrupted) return false;
    if ([...this.engines.values()].some((e) => e.state.position || e.state.pendingOrder)) return true;
    t.interrupted = false;
    this.guardInterrupted = false;
    this.log('info', '전체 손실 한도 — 남은 보유분을 모두 정리했습니다');
    this.flush();
    return false;
  }

  /** 사람이 '정리 중 멈춤'을 푼다. 남은 보유분은 그대로 두고 손실을 0부터 다시 센다 */
  releaseGuard() {
    if (!this.guardStuck()) return false;
    this.guardInterrupted = false;
    this.log('warn', '손실 한도 정리 중 멈춤을 직접 해제했습니다 — 남은 보유분은 그대로입니다');
    this.resetGuard();
    return true;
  }

  resetGuard() {
    if (!this.guard.tripped) return;
    this.data.account.guard = { realized: 0, tripped: null, joined: [] };
    this.log('info', '전체 손실 한도를 처음부터 다시 셉니다');
    this.flush();
  }

  /** 실현+평가 손실이 전체 투자 한도의 maxLossPct에 닿으면 모두 멈추고 다 판다. 사람이 다시 시작해야 풀린다 */
  checkGuard() {
    const v = this.lossView();
    const perf = this.data.account.perf;
    const total = perf.realized + v.unrealized;
    if (total > perf.peak) perf.peak = total;
    if (perf.peak - total > perf.maxDrawdown) perf.maxDrawdown = perf.peak - total;
    this.guardStuck();
    if (this.guard.tripped) return this.guardSell();
    if (!this.runningCount || !(v.limit > 0) || v.pnl > -v.limit) return null;
    const reason = `전체 손실 한도 −${v.pct}%(${Math.round(v.pnl).toLocaleString('ko-KR')}원)`;
    this.guard.tripped = { at: this.now(), reason, selling: true, tries: 0 };
    this.guardNextAt = 0;
    this.stopAll(`${reason} 도달 — 모두 팔고 멈춥니다`, 'warn');
    this.log('warn', `${reason} 도달 — 모두 팔고 전 종목을 멈춥니다. 확인한 뒤 직접 다시 시작하세요`);
    this.emit('halt', { reason, all: true });
    this.flush();
    try {
      this.commitFn(); // 파는 도중 꺼져도 한도에 닿았다는 기록이 남게
    } catch (err) {
      this.log('warn', `상태 저장 실패(${err.message}) — 매도는 계속합니다`);
    }
    return this.guardSell();
  }

  /** 손실 한도에 닿은 뒤: 다 팔릴 때까지 10초마다 다시 시도한다 */
  async guardSell() {
    const t = this.guard.tripped;
    if (!t?.selling || this.guardBusy || this.now() < this.guardNextAt) return;
    this.guardBusy = true;
    try {
      // 이미 나간 주문이 끝나 포지션에 반영될 때까지 기다린다
      await this.lock(() => null);
      for (const e of this.engines.values()) {
        const pos = e.state.position;
        if (!pos || this.guard.tripped !== t || !t.selling) continue;
        await e.executeSell('전체 손실 한도', this.getPrice(pos.market || e.config?.market));
      }
      if (this.guard.tripped !== t || !t.selling) return;
      t.tries += 1;
      this.guardNextAt = this.now() + GUARD_RETRY_MS;
      const left = [...this.engines.values()].filter((e) => e.state.position).length;
      if (!left) {
        t.selling = false;
        this.log('info', '전체 손실 한도 — 보유분을 모두 팔았습니다');
      } else if (t.tries >= GUARD_MAX_TRIES) {
        t.selling = false;
        const msg = `전체 손실 한도 매도 실패 — ${left}종목이 남았습니다. 업비트에서 직접 확인하세요`;
        this.log('warn', msg);
        this.emit('halt', { reason: msg, all: true });
      }
      this.flush();
    } finally {
      this.guardBusy = false;
    }
  }

  onDataError(id, err) {
    if (err && err.status === 418) {
      this.stopAll('업비트가 요청을 일시 차단해(418) 전 슬롯을 정지했습니다', 'error');
    }
    this.emit('dataerror', { slotId: id, error: err });
  }

  /** 1초마다: 각 엔진 heartbeat를 기다리지 않고 호출(한 슬롯의 캔들 대기가 다른 슬롯을 막지 않게) */
  heartbeat(opts = {}) {
    this.limits.roll();
    this.syncExitOnly();
    if (this.guardInterrupted) {
      this.guardInterrupted = false;
      this.log('error', '전체 손실 한도로 파는 도중 봇이 꺼졌습니다. 실거래는 스스로 이어 팔지 않습니다. 보유분을 모두 팔거나 해제할 때까지 새로 사지 않습니다');
    }
    this.runGuard();
    for (const e of this.engines.values()) {
      if (e.running) e.heartbeat(opts).catch((err) => e.log('error', `주기 작업 오류: ${err.message}`));
    }
  }

  runGuard() {
    this.lastGuardCheck = this.now();
    Promise.resolve(this.checkGuard()).catch((err) => this.log('error', `손실 한도 확인 오류: ${err.message}`));
  }

  onPrice(market) {
    // 손실 한도는 종목의 매매 판단보다 먼저 본다
    if (this.now() - this.lastGuardCheck >= 1000) this.runGuard();
    for (const e of this.engines.values()) if (e.config?.market === market) e.onPrice();
  }

  summary(prices, balance) {
    return computeAccountSummary({ mode: this.mode, balance, prices, slots: this.slots, states: this.states(), initialKrw: balance?.initialKrw });
  }

  /** 모의 계좌 초기화 후: 모든 슬롯 상태·계좌 상태 초기화 */
  resetAll() {
    for (const [id, e] of this.engines) {
      e.resetPosition();
      this.data.slots[id] = e.state;
    }
    Object.assign(this.data.account, freshAccountState());
    this.flush();
  }
}
