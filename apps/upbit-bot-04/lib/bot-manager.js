// BotManager(v2): 슬롯마다 BotEngine 1개를 만들고 계좌(브로커 1개)·하루 한도·주문 순서를 함께 관리한다. DOM 없음
import { BotEngine } from './bot.js';
import { kstDateKey } from './candles.js';
import { FEE_RATE } from './market-rules.js';
import { DAY_LIMIT_MSG, buyPlan, dayOf, dayShare, reviewDue } from './strategies.js';
import { coinOf, describeError } from './brokers.js';
import { START_MARKETS, defaultAccount, freshSlotState, freshAccountState, slotCaps, slotConfig, totalAssets } from './slots.js';

/** 잔고를 못 받아 그날의 몫을 정하지 못했을 때 다시 묻는 간격 */
const SHARE_RETRY_MS = 10 * 1000;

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

  /** 전체 손실 한도에 닿아 새 매수를 멈춘 상태인지. 사용자가 풀 때까지 이어진다(매도는 막지 않는다) */
  get lossHalted() {
    return !!this.state.guard?.tripped;
  }

  get count() {
    this.roll();
    return this.state.dailyCount.count;
  }

  /** 매수 허용: count + 보유 종목 수 + 2 ≤ max (이번 매수·그 청산·이미 보유한 종목들의 청산을 남겨 둠). 매도는 막지 않는다 */
  canBuy() {
    this.roll();
    if (this.state.buyHalt) return { ok: false, reason: this.state.buyHalt.reason };
    const max = this.getSettings().dailyMaxOrders;
    const count = this.state.dailyCount.count;
    const held = this.holdingCount();
    if (max > 0 && count + held + 2 > max) {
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

  /** 시험 모드(DRY_RUN)의 기록은 따로도 세어 두었다가 실주문으로 바꿔 켤 때 뺀다(dropDry) */
  noteDry() {
    const { date } = this.state.dailyCount;
    const d = this.state.dry ||= { since: this.now(), date, count: 0, pnl: 0, total: 0 };
    if (d.date !== date) Object.assign(d, { date, count: 0, pnl: 0 });
    return d;
  }

  /** 시험 모드의 횟수와 손익을 빼고, 시험하는 동안 걸린 한도를 푼다(실제 손실이 한도를 넘으면 곧 다시 걸린다) */
  dropDry() {
    this.roll();
    const { dry, dailyCount, dailyPnl, guard, perf, buyHalt } = this.state;
    if (!dry) return false;
    if (dry.date === dailyCount.date) {
      dailyCount.count = Math.max(0, dailyCount.count - dry.count);
      dailyPnl.pnl -= dry.pnl;
      if (buyHalt?.at >= dry.since) this.state.buyHalt = null;
    }
    guard.realized -= dry.total;
    perf.realized -= dry.total;
    perf.peak = Math.max(0, perf.realized);
    perf.maxDrawdown = 0;
    if (guard.tripped?.at >= dry.since) guard.tripped = null;
    delete this.state.dry;
    this.onChange();
    return true;
  }

  recordOrder(dry = false) {
    this.roll();
    if (dry) this.noteDry().count += 1;
    this.state.dailyCount.count += 1;
    this.onChange();
  }

  // soldCost: 이번 매도분 원가. 오늘 매수가 없어 기준 금액이 없으면 v1처럼 그 원가를 기준으로 본다(한도가 꺼지지 않게)
  recordPnl(pnl, soldCost = 0, dry = false) {
    this.roll();
    if (dry) {
      const d = this.noteDry();
      d.pnl += pnl;
      d.total += pnl;
    }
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
    this.state.buyHalt = { date: this.state.dailyCount.date, reason, at: this.now() };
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

export class BotManager extends EventTarget {
  /**
   * @param {object} o
   * @param {'paper'|'live'} o.mode
   * @param {object} o.broker 공유 브로커 1개
   * @param {(unit, market, opts)=>Promise<Array>} o.getCandles 캔들(캐시 경유). opts: { priority, rank }
   * @param {object} o.quotes 시세 장부(price-book.js): 새 시세와 업비트 시각에 맞춘 지금 시각
   * @param {()=>object|null} o.load bot2:{mode} 저장값
   * @param {(obj)=>void} o.save
   * @param {()=>object} o.getAccountSettings { dailyMaxOrders, dailyLossLimit, maxLossPct }
   * @param {()=>{maxOrderKrw?:number, maxMarketKrw?:number, buysLeft?:number}} [o.getCaps] 서버(.env) 한도. buysLeft: 오늘 서버가 더 받는 매수 횟수
   * @param {()=>void} [o.commit] save한 값을 디스크까지 바로 쓴다(서버). 실패하면 throw
   */
  constructor({ mode = 'paper', broker, getCandles, quotes, load = () => null, save = () => {}, getAccountSettings = defaultAccount, saveDebounceMs = 250, commit = () => {}, getCaps = () => ({}) }) {
    super();
    this.mode = mode;
    this.broker = broker;
    this.getCandles = getCandles;
    this.quotes = quotes;
    this.now = quotes.now;
    this.saveFn = save;
    this.commitFn = commit;
    this.getCaps = getCaps;
    this.getAccountSettings = getAccountSettings;
    this.saveDebounceMs = saveDebounceMs;
    this.lock = createLock();
    this.engines = new Map();
    this.slots = [];
    this.balance = null; // 마지막에 받은 잔고: 화면의 예상 금액에만 쓴다
    this.shareAt = 0; // 그날의 몫을 정하려고 잔고를 다시 물을 시각
    this.clockTold = false;
    this.haltSeq = 0; // 모두 정지를 누른 횟수: 시작하는 중이던 종목도 멈춘다
    const saved = load();
    this.data = saved && saved.version === 2
      ? { version: 2, slots: { ...(saved.slots || {}) }, account: { ...freshAccountState(), ...(saved.account || {}) }, wasRunning: [...(saved.wasRunning || [])] }
      : { version: 2, slots: {}, account: freshAccountState(), wasRunning: [] };
    // 새로고침 전 실행 중이던 종목은 정지 상태로 복원한다. 부르는 쪽이 restored를 보고 모의는 다시 시작하고, 서버의 실거래는 파는 것만 이어 간다(resumeSelling)
    const was = new Set(this.data.wasRunning);
    for (const [id, st] of Object.entries(this.data.slots)) {
      if (st?.running) {
        was.add(id);
        st.running = false;
      }
      if (st?.sellOnly) st.sellOnly = '';
    }
    this.restored = [...was];
    this.data.wasRunning = [];
    this.saveTimer = null;
    this.limits = new AccountLimits({
      state: this.data.account,
      getSettings: this.getAccountSettings,
      now: this.now,
      holdingCount: () => [...this.engines.values()].filter((e) => e.state.position).length,
      positionsCost: () => [...this.engines.values()].reduce((a, e) => a + (e.state.position?.cost || 0), 0),
      onChange: () => this.scheduleSave(),
      onReached: (reason) => this.haltBuys(reason)
    });
    this.lastGuardCheck = 0;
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

  makeEngine(id) {
    const e = new BotEngine({
      slotId: id,
      broker: this.broker,
      mode: this.mode,
      getCandles: (unit, market, opts) => this.getCandles(unit, market, { priority: 1, rank: this.slotIndex(id), ...opts }),
      quotes: this.quotes,
      limits: this.limits,
      planBuy: (balance, feeRate) => this.planBuy(id, balance, feeRate),
      buyNowAccount: () => ({ settled: !!this.share, limit: this.buyLimit() }),
      state: this.data.slots[id] || freshSlotState(),
      saveState: (s) => {
        this.data.slots[id] = s;
        this.scheduleSave();
      },
      orderLock: this.lock,
      onHaltRequest: (reason) => this.haltBuys(reason),
      onDataError: (err) => this.onDataError(id, err),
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

  // ---------- 그날의 몫 ----------
  /** 새로 받은 잔고를 화면·예상 금액용으로 남긴다 */
  noteBalance(balance) {
    if (balance) this.balance = balance;
  }

  /** 총자산. 모르면 null */
  totalOf(balance, price) {
    return totalAssets({ balance, states: this.states(), price });
  }

  /** 오늘 정해 둔 몫. 아직 없으면 null. 날짜가 뒤로 가도 정해 둔 것을 그대로 쓴다 */
  get share() {
    const { share } = this.data.account;
    return share && share.day >= dayOf(this.now()) ? share : null;
  }

  /**
   * 오늘의 몫을 정해 저장한다: 총자산 ÷ 종목 수. 한 번 정하면 다음 9시까지 그대로다(한 종목이 손절하거나 멈춰도 같다)
   * @returns {object|null} 총자산을 모르면 null
   */
  fixShare(balance) {
    if (this.share) return this.share;
    const total = this.totalOf(balance, this.quotes.freshPrice);
    if (total == null) return null;
    this.data.account.share = { day: dayOf(this.now()), total, krw: dayShare(total, START_MARKETS.length) };
    this.scheduleSave();
    return this.data.account.share;
  }

  /** 9시 판단과 매도가 끝난 뒤 그날의 몫을 정한다(하루 더 들고 가는 종목은 기다리지 않는다). 9시에 꺼져 있었으면 그날 처음 켜졌을 때 정한다 */
  async settleShare() {
    if (this.share || !this.quotes.ready || !this.runningCount || this.now() < this.shareAt) return;
    const busy = (e) => e.state.pendingOrder || (e.running && e.state.position && reviewDue(e.state.position, this.now()));
    if ([...this.engines.values()].some(busy)) return;
    this.shareAt = this.now() + SHARE_RETRY_MS;
    await this.lock(async () => {
      try {
        const balance = await this.broker.getBalance();
        this.noteBalance(balance);
        if (![...this.engines.values()].some(busy)) this.fixShare(balance);
      } catch (err) {
        // 잠시 뒤 다시 묻는다. 그 전에 목표가에 닿으면 사기 직전에 정한다
      }
    });
  }

  /** 방금 조회한 잔고로 이번에 쓸 돈을 정한다. 총자산을 모르면 null */
  planBuy(id, balance, feeRate) {
    this.noteBalance(balance);
    const share = this.fixShare(balance);
    return share && buyPlan({ share: share.krw, krw: balance.krw, ...this.capsOf(this.slotOf(id)), feeRate });
  }

  capsOf(slot) {
    return slotCaps(slot, { mode: this.mode, ...(this.getCaps() || {}) });
  }

  /** 화면에 보일 예상 금액: 정해 둔 몫이 없으면 마지막에 받은 잔고로 계산한다. 모르면 null */
  planView(id, feeRate = this.engines.get(id)?.feeRate || FEE_RATE) {
    const slot = this.slotOf(id);
    const total = this.share ? this.share.total : this.totalOf(this.balance, this.quotes.price);
    if (!slot || total == null) return null;
    return { total, fixed: !!this.share, ...buyPlan({ share: this.share ? this.share.krw : dayShare(total, START_MARKETS.length), ...this.capsOf(slot), feeRate }) };
  }

  /** 하루 횟수 한도에 걸려 더 살 수 없는 까닭. 없으면 '' */
  buyLimit() {
    if (!this.limits.canBuy().ok) return DAY_LIMIT_MSG;
    return this.getCaps()?.buysLeft <= 0 ? describeError('daily_limit') : '';
  }

  /** [바로 매수] 버튼과 확인 창: 살 수 없는 까닭(why, 없으면 '')과 살 금액. 마지막에 받은 잔고로 계산하고, 주문 직전에 엔진이 새 잔고로 다시 본다 */
  buyNowView(id) {
    const e = this.engines.get(id);
    const slot = this.slotOf(id);
    if (!e || !slot) return null;
    const plan = this.share && this.balance ? buyPlan({ share: this.share.krw, krw: this.balance.krw, ...this.capsOf(slot), feeRate: e.feeRate }) : null;
    return { why: e.buyNowWhy(plan), plan };
  }

  /** 슬롯 목록 반영: 엔진이 없으면 만들고, 정지한 종목은 최신 설정으로 맞춘다 */
  sync(slots) {
    this.slots = slots;
    for (const s of slots) {
      let e = this.engines.get(s.id);
      if (!e) {
        e = this.makeEngine(s.id);
        this.engines.set(s.id, e);
        this.data.slots[s.id] = e.state;
      }
      if (!e.running) e.configure(slotConfig(s));
    }
    this.flush();
  }

  /** 종목 시작. 하루 한도에 닿은 날이면 새 매수만 쉬고 돈다. 전체 손실 한도로 멈춘 매수는 시작해도 풀리지 않는다(매도는 계속) */
  async start(id, seq = this.haltSeq) {
    const slot = this.slotOf(id);
    const e = this.engines.get(id);
    if (!slot || !e) throw new Error('종목이 없어요');
    if (e.running && !e.state.sellOnly) return;
    if (!e.running) e.configure(slotConfig(slot));
    const halt = this.limits.halted;
    e.state.exitOnly = !!halt;
    if (halt) e.log('warn', `오늘은 하루 한도로 새 매수를 하지 않아요(${halt.reason}) — 밤 12시에 풀려요`);
    try {
      await e.start({ cancelled: () => seq !== this.haltSeq });
      this.joinGuard(id);
    } catch (err) {
      if (err.code === 'cancelled') throw err;
      if (e.running && e.state.sellOnly) {
        // 다시 사지는 못해도 파는 것은 멈추지 않는다
        e.log('warn', `시작하지 못해 파는 것만 계속해요: ${err.message}`);
        throw err;
      }
      e.stop(`봇 시작 실패: ${err.message}`, 'error');
      throw err;
    }
  }

  /** 여러 슬롯을 슬롯 순서대로 시작(캔들은 요청 줄에서 차례로). onProgress(done, total, id) */
  async startAll(ids, onProgress = () => {}) {
    const list = (ids || this.slots.map((s) => s.id)).filter((id) => this.engines.get(id) && (!this.engines.get(id).running || this.engines.get(id).state.sellOnly));
    const seq = this.haltSeq;
    const results = [];
    for (let i = 0; i < list.length; i++) {
      onProgress(i, list.length, list[i]);
      try {
        await this.start(list[i], seq);
        results.push({ id: list[i], ok: true });
      } catch (err) {
        results.push({ id: list[i], ok: false, error: err.message });
      }
    }
    onProgress(list.length, list.length, null);
    return results;
  }

  /** 서버가 다시 켜졌을 때 실거래로 돌던 종목: 새로 사지 않고 파는 것만 이어 간다. why가 있으면(키 없음 등) 팔지 않고 멈춘다 */
  resumeSelling(ids, why = '') {
    for (const id of ids) {
      const e = this.engines.get(id);
      if (!e || e.running) continue;
      if (why) e.abortResume(why);
      else {
        e.resumeSelling();
        this.joinGuard(id);
      }
    }
    this.flush();
  }

  /** 시험 모드(DRY_RUN)로 산 기록과 그 손익·횟수를 비운다. 실제로는 없는 코인이라 실주문 모드에서 팔 수도, 새로 살 수도 없게 된다 */
  dropDryRun() {
    if (this.limits.dropDry()) this.log('info', '시험 모드(DRY-RUN)의 손익과 주문 횟수를 실거래 한도에서 뺐어요');
    for (const e of this.engines.values()) {
      if (e.state.dryPnl) {
        e.state.realizedPnl -= e.state.dryPnl;
        delete e.state.dryPnl;
      }
      const dry = ['position', 'dust'].filter((k) => e.state[k]?.dryRun);
      if (!dry.length) continue;
      for (const k of dry) e.state[k] = null;
      e.log('warn', '시험 모드(DRY-RUN)로 산 기록을 비웠어요 — 실제로 산 코인이 아니에요');
      e.setStatus();
    }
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
    this.haltSeq += 1;
    for (const e of this.engines.values()) {
      if (e.running) {
        e.state.running = false;
        e.state.sellOnly = '';
        e.setStatus();
      }
    }
    this.log('warn', '모두 정지 — 모든 종목을 멈췄어요(보유분은 그대로)');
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
    this.stopAll('전 종목 청산 — 종목 정지');
    const results = [];
    for (const s of this.slots) {
      const e = this.engines.get(s.id);
      if (!e?.state.position) continue;
      const before = e.state.position;
      // sellPosition()은 판정 중(busy)이면 건너뛰므로 주문 줄(orderLock)을 직접 거친다. 이미 팔렸으면 doSell이 아무것도 안 함
      const r = await this.lock(() => e.doSell('manual'));
      results.push({ id: s.id, market: s.market, ok: r.ok || !e.state.position || e.state.position.qty < before.qty });
    }
    this.flush();
    return results;
  }

  /** 하루 한도 도달: 오늘은 새 매수만 쉰다. 매도는 계속하고 밤 12시(KST)에 저절로 풀린다 */
  haltBuys(reason) {
    if (this.limits.halt(reason)) {
      this.log('warn', `계좌 일일 한도 도달 — 오늘은 새 매수를 하지 않아요(${reason})`);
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
      if (!halted) e.log('info', '날짜가 바뀌어 새 매수를 다시 해요');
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

  /**
   * 손실 한도 계산에 넣는 이 종목의 돈. 처음 정한 몫을 한도를 풀 때까지 그대로 쓴다(몫은 매일 달라진다). 모르면 null
   */
  lossBudget(s) {
    const { basis } = this.guard;
    if (basis[s.id] > 0) return basis[s.id];
    const plan = this.planView(s.id);
    if (!plan?.ok) return null;
    if (this.share) {
      basis[s.id] = plan.budget;
      this.scheduleSave();
    }
    return plan.budget;
  }

  /**
   * 지금 손익: 실현 + 평가 − 기준(base: 손실 한도를 풀 때의 평가손익), 한도 금액
   * 가격을 모르는 보유분은 0으로 보고 priced를 false로 알린다
   */
  lossView() {
    const joined = this.guard.joined || [];
    const counted = this.slots.filter((s) => joined.includes(s.id) || this.engines.get(s.id)?.running || this.engines.get(s.id)?.state.position);
    const budgets = counted.map((s) => this.lossBudget(s));
    const known = budgets.every((x) => x != null); // 몫을 모르면 한도를 정할 수 없다(그동안은 새로 사지도 않는다)
    const budget = budgets.reduce((a, x) => a + (x || 0), 0);
    let unrealized = 0;
    let priced = true;
    for (const e of this.engines.values()) {
      for (const h of [e.state.position, e.state.dust]) {
        if (!h) continue;
        const price = this.quotes.price(h.market);
        if (price > 0) unrealized += h.qty * price - h.cost;
        else priced = false;
      }
    }
    const pct = this.getAccountSettings().maxLossPct;
    return { budget, known, unrealized, priced, pnl: this.guard.realized + unrealized - (this.guard.base || 0), limit: budget * pct / 100, pct };
  }

  /**
   * 사용자가 손실 한도를 푼다: 새 매수를 다시 하고, 보유분은 그대로 둔 채 지금부터 손실을 0에서 다시 센다
   * 보유 종목의 시세를 모르면 기준을 정할 수 없어(풀자마자 다시 닿음) 풀지 않는다
   */
  releaseGuard() {
    if (!this.guard.tripped) return false;
    const { unrealized, priced } = this.lossView();
    if (!priced) {
      this.log('warn', '보유 종목의 시세를 아직 받지 못해 손실 한도를 풀지 않았어요. 잠시 뒤 다시 누르세요');
      return false;
    }
    Object.assign(this.guard, { realized: 0, base: unrealized, tripped: null, joined: [], basis: {} });
    this.log('warn', '손실 한도를 해제했어요 — 새 매수를 다시 하고, 손실은 지금부터 0에서 다시 계산해요');
    this.flush();
    return true;
  }

  /** 실현+평가 손실이 종목 몫의 합의 maxLossPct에 닿으면 새 매수만 멈추고 알린다. 매도는 계속한다 */
  checkGuard() {
    const v = this.lossView();
    const perf = this.data.account.perf;
    const total = perf.realized + v.unrealized;
    if (total > perf.peak) perf.peak = total;
    if (perf.peak - total > perf.maxDrawdown) perf.maxDrawdown = perf.peak - total;
    if (this.guard.tripped || !this.runningCount || !v.known || !(v.limit > 0) || v.pnl > -v.limit) return;
    const reason = `전체 손실 한도 −${v.pct}%(${Math.round(v.pnl).toLocaleString('ko-KR')}원)`;
    this.guard.tripped = { at: this.now(), reason };
    this.log('warn', `${reason} 도달 — 새 매수를 멈췄어요. 매도는 계속해요. 다시 사려면 직접 해제하세요`);
    this.flush();
    try {
      this.commitFn(); // 바로 꺼져도 한도에 닿았다는 기록이 남게
    } catch (err) {
      this.log('warn', `상태 저장 실패(${err.message})`);
    }
    this.emit('halt', { reason, all: true });
  }

  onDataError(id, err) {
    this.emit('dataerror', { slotId: id, error: err });
  }

  /** 1초마다: 각 엔진 heartbeat를 기다리지 않고 호출(한 슬롯의 캔들 대기가 다른 슬롯을 막지 않게) */
  heartbeat() {
    this.limits.roll();
    this.syncExitOnly();
    this.runGuard();
    this.checkClock();
    this.settleShare();
    for (const e of this.engines.values()) {
      if (e.running) e.heartbeat().catch((err) => e.log('error', `주기 작업 오류: ${err.message}`));
    }
  }

  /** 기기 시계가 업비트와 5분 넘게 다르면 한 번 알린다. 새 매수는 엔진이 막고(quotes.skewed) 매도는 업비트 시각으로 계속한다 */
  checkClock() {
    const { skewed } = this.quotes;
    if (skewed === this.clockTold || (skewed && !this.runningCount)) return;
    this.clockTold = skewed;
    if (!skewed) this.log('info', '기기 시계가 다시 맞아요');
    else {
      const min = Math.round(this.quotes.offset() / 60000);
      this.log('warn', `기기 시계가 업비트보다 ${Math.abs(min)}분쯤 ${min > 0 ? '느려요' : '빨라요'} — 새 매수를 멈췄어요(파는 것은 업비트 시각으로 계속). 시계를 맞춰 주세요`, { notice: 'clock' });
    }
  }

  runGuard() {
    this.lastGuardCheck = this.now();
    try {
      this.checkGuard();
    } catch (err) {
      this.log('error', `손실 한도 확인 오류: ${err.message}`);
    }
  }

  /** 시세 장부에 새 시세를 적은 뒤 부른다 */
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
      e.reset();
      this.data.slots[id] = e.state;
    }
    Object.assign(this.data.account, freshAccountState());
    this.flush();
  }
}
