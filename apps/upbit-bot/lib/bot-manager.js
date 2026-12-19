// BotManager(v2): 슬롯마다 BotEngine 1개를 만들고 계좌(브로커 1개)·하루 한도·주문 순서를 함께 관리한다. DOM 없음
import { BotEngine } from './bot.js';
import { kstDateKey } from './candles.js';
import { coinOf } from './brokers.js';
import { MAX_SLOTS_SERVER, slotConfig, freshSlotState, freshAccountState } from './slots.js';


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
 * state: { dailyCount:{date,count}, dailyPnl:{date,pnl,base}, buyHalt:{date,reason}|null } — 저장 객체를 그대로 고친다
 */
export class AccountLimits {
  constructor({ state, getSettings, now = () => Date.now(), holdingCount = () => 0, positionsCost = () => 0, onChange = () => {}, onReached = () => {} }) {
    this.state = state || freshAccountState();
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

// P1 안의 순서: 슬롯 순서(v2.3: 모든 슬롯이 조정 매수·일봉이라 전략별 그룹이 없다)
export function candleRank(slot, index, holding) {
  return index;
}

export class BotManager extends EventTarget {
  /**
   * @param {object} o
   * @param {'paper'|'live'} o.mode
   * @param {object} o.broker 공유 브로커 1개
   * @param {(unit, market, opts)=>Promise<Array>} o.getCandles 캔들(캐시 경유). opts: { priority, rank }
   * @param {(market)=>number} o.getPrice
   * @param {()=>object|null} o.load bot2:{mode} 저장값
   * @param {(obj)=>void} o.save
   * @param {()=>object} o.getAccountSettings { dailyMaxOrders, dailyLossLimit }
   */
  constructor({ mode = 'paper', broker, getCandles, getPrice, now = () => Date.now(), load = () => null, save = () => {}, getAccountSettings, maxSlots = MAX_SLOTS_SERVER, saveDebounceMs = 250, allowPartial = false }) {
    super();
    this.mode = mode;
    this.broker = broker;
    this.getCandles = getCandles;
    this.getPrice = getPrice;
    this.now = now;
    this.saveFn = save;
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
      getSettings: getAccountSettings || (() => ({ dailyMaxOrders: 20, dailyLossLimit: { on: false, pct: 5 } })),
      now,
      holdingCount: () => [...this.engines.values()].filter((e) => e.state.position).length,
      positionsCost: () => [...this.engines.values()].reduce((a, e) => a + (e.state.position?.cost || 0), 0),
      onChange: () => this.scheduleSave(),
      onReached: (reason) => this.haltBuys(reason)
    });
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
      allowPartial: this.allowPartial
    });
    e.addEventListener('log', (ev) => this.emit('log', ev.detail));
    e.addEventListener('status', (ev) => {
      // 계좌 한도 뒤 청산 전용 슬롯은 보유분이 정리되면 정지
      if (e.running && e.state.exitOnly && !e.state.position) {
        e.stop('청산 완료 — 오늘은 계좌 한도로 신규 매수를 하지 않아 슬롯을 정지합니다', 'info');
        return;
      }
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
      if (e.running || e.state.position) continue; // 정지·미보유만 폐기(삭제 규칙이 먼저 막는다)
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
    if (e && (e.running || e.state.position)) return false;
    this.engines.delete(id);
    delete this.data.slots[id];
    this.flush();
    return true;
  }

  /** 슬롯 시작. 계좌 한도로 신규 매수가 막힌 날에는 보유 슬롯만 청산 전용으로 시작할 수 있다 */
  async start(id) {
    const slot = this.slotOf(id);
    const e = this.engines.get(id);
    if (!slot || !e) throw new Error('슬롯이 없습니다');
    if (e.running) return;
    e.configure(slotConfig(slot, this.mode));
    const halt = this.limits.halted;
    if (halt && !e.state.position) throw new Error(`오늘은 계좌 한도로 신규 매수가 중단되었습니다(${halt.reason}) — KST 자정에 풀립니다`);
    e.state.exitOnly = !!halt;
    try {
      await e.start();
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
   * startAfter: 정지 슬롯이면 매수 뒤 이 슬롯을 시작(익절·손절 감시). 시작에 실패해도 포지션은 그대로 둔다
   * onFilled(Review v2.5): 체결 뒤 봇 시작(캔들 요청 — 브라우저는 Origin 한도로 10초 넘게 걸릴 수 있음) 전에 한 번 부른다(화면 진행 표시용)
   * @returns {Promise<{ok, error?, fill?, position?, started?, startError?}>}
   */
  async manualBuy(id, { krw, expectAdd = false, expectNew = false, startAfter = false, onFilled = null } = {}) {
    const slot = this.slotOf(id);
    const e = this.engines.get(id);
    if (!slot || !e) return { ok: false, error: '슬롯이 없습니다' };
    if (!e.running) e.configure(slotConfig(slot, this.mode));
    const willStart = !!startAfter && !e.running;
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
        e.log('warn', '감시 안 함 — 이 종목을 시작해야 익절·손절이 동작합니다');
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
    this.flush();
    return results;
  }

  /** 계좌 한도 도달: 신규 매수 중단 + 미보유 실행 슬롯 정지 + 보유 실행 슬롯은 청산 전용(결정 M3) */
  haltBuys(reason) {
    if (this.limits.halt(reason)) {
      this.log('warn', `계좌 일일 한도 도달 — 신규 매수 전면 중단(${reason})`);
      this.emit('halt', { reason });
    }
    for (const e of this.engines.values()) {
      if (!e.running) continue;
      if (e.state.position) {
        if (!e.state.exitOnly) {
          e.state.exitOnly = true;
          e.log('warn', '청산 전용으로 전환 — 보유분 매도·손절·익절만 계속');
          e.setStatus();
        }
      } else {
        e.stop('계좌 일일 한도 — 슬롯 정지', 'warn');
      }
    }
    this.flush();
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
    for (const e of this.engines.values()) {
      if (e.running) e.heartbeat(opts).catch((err) => e.log('error', `주기 작업 오류: ${err.message}`));
    }
  }

  onPrice(market) {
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
