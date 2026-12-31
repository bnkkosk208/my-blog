// BotManager(v2): 슬롯마다 BotEngine 1개를 만들고 계좌(브로커 1개)·하루 한도·주문 순서를 함께 관리한다. DOM 없음
import { BALANCE_WAIT_MSG, BotEngine, CHANGED_MSG } from './bot.js';
import { TrendEngine } from './trend-bot.js';
import { NINE_WAIT_MS, splitDue, splitMove, takeHalves } from './trend.js';
import { kstDateKey } from './candles.js';
import { FEE_RATE, floor8, qtyTolerance } from './market-rules.js';
import { DAY_LIMIT_MSG, buyPlan, dayOf, dayShare, reviewDue } from './strategies.js';
import { coinOf, describeError } from './brokers.js';
import { PARTS, PART_NAMES, SLOTS, START_MARKETS, defaultAccount, freshSlotState, freshAccountState, isBalance, otherPart, partOf, partSummary, slotCaps, slotConfig, slotInfo, totalAssets } from './slots.js';

/** 잔고를 못 받아 그날의 몫을 정하지 못했을 때 다시 묻는 간격 */
const SHARE_RETRY_MS = 10 * 1000;
/** 원화와 코인이 장부와 맞는지 업비트 잔고로 보는 간격. 출금은 이 간격으로 두 번 같아야 뺀다 */
export const WATCH_MS = 30 * 1000;
/** 체결이 잔고에 다 보였다고 볼 때까지. 업비트 잔고는 체결보다 늦게 바뀔 수 있다 */
export const SETTLE_MS = 15 * 1000;
/** 장부와 다른 잔고는 이만큼 띄워 두 번 같아야 믿는다 */
export const GAP_AGAIN_MS = 5 * 1000;
/** 원화 차이를 기록에 남기는 금액과 카톡으로도 알리는 금액 */
const CASH_LOG_KRW = 100;
const CASH_NOTICE_KRW = 50000;
export const SPLIT_WAIT_MSG = '오늘은 두 몫을 반반으로 맞춘 뒤에 사요';
export const SPLIT_DUE_MSG = '반반 맞추기를 다음 오전 9시로 미뤘어요 · 네 개가 모두 켜져 있어야 해요';
export const OTHER_UNKNOWN_MSG = '같은 코인의 다른 몫 주문 결과를 확인하는 중이에요';
export const SHORT_MSG = '업비트 수량이 기록보다 적어요';
const won = (n) => `${Math.round(n).toLocaleString('ko-KR')}원`;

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
   * @param {()=>{maxOrderKrw?:number, maxMarketKrw?:number, buysLeft?:number, dryRun?:boolean}} [o.getCaps] 서버(.env) 한도와 시험 모드인지. buysLeft: 오늘 서버가 더 받는 매수 횟수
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
    this.settling = false; // 9시 순서(settleNine)를 하는 중
    this.saveHold = 0; // 체결과 현금을 함께 바꾸는 동안은 저장하지 않는다
    this.watchAt = 0;
    this.gapSeen = {}; // 잔고가 장부와 다른 것 { KRW나 코인: { at, diff, sure } }
    this.clockTold = false;
    this.haltSeq = 0; // 모두 정지를 누른 횟수: 시작하는 중이던 종목도 멈춘다
    const saved = load();
    this.data = saved && saved.version === 2
      ? { version: 2, slots: { ...(saved.slots || {}) }, account: { ...freshAccountState(), ...(saved.account || {}) }, wasRunning: [...(saved.wasRunning || [])] }
      : { version: 2, slots: {}, account: freshAccountState(), wasRunning: [] };
    this.data.account.fillAt = { ...this.data.account.fillAt }; // 마지막 체결을 적은 시각 { KRW나 코인: 시각 }. 체결과 함께 저장해 다시 켜도 이어서 센다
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

  /** fn이 바꾸는 수량·현금·주문 기록이 한 번에 저장되게 한다. 저장은 부른 쪽이 바로 이어서 한다 */
  atomic(fn) {
    this.saveHold += 1;
    try {
      return fn();
    } finally {
      this.saveHold -= 1;
    }
  }

  /** 저장하고 디스크까지 끝낸다 */
  commit() {
    this.flush();
    try {
      this.commitFn();
    } catch (err) {
      this.log('warn', `상태 저장 실패(${err.message})`);
    }
  }

  flush() {
    if (this.saveHold) return;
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
    const Engine = partOf(id) === 'trend' ? TrendEngine : BotEngine;
    const e = new Engine({
      slotId: id,
      broker: this.broker,
      mode: this.mode,
      getCandles: (unit, market, opts) => this.getCandles(unit, market, { priority: 1, rank: this.slotIndex(id), ...opts }),
      quotes: this.quotes,
      limits: this.limits,
      planBuy: (balance, feeRate, asked) => this.planBuy(id, balance, feeRate, asked),
      buyNowAccount: () => ({ settled: !!this.shareOf('swing'), limit: this.coinBlock(id) || this.buyLimit() }),
      desk: this.deskOf(id),
      state: this.data.slots[id] || freshSlotState(partOf(id)),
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

  /** 새 잔고. 값이 빠진 답이면 throw: 원화나 코인이 없어진 것으로 읽지 않는다 */
  async readBalance() {
    const balance = await this.broker.getBalance();
    if (!isBalance(balance)) throw new Error('업비트 잔고를 읽을 수 없어요');
    this.noteBalance(balance);
    return balance;
  }

  /** 총자산. 모르면 null */
  totalOf(balance, price) {
    return totalAssets({ balance, states: this.states(), price });
  }

  // ---------- 두 몫의 돈 ----------
  /** 봇과 다른 몫·계좌를 잇는 부분 */
  deskOf(id) {
    return {
      addCash: (delta, dry) => {
        if (!dry) this.noteFill(coinOf(slotInfo(id).market));
        this.addCash(partOf(id), delta, dry);
      },
      atomic: (fn) => this.atomic(fn),
      other: (market) => this.otherHold(id, market),
      block: () => this.coinBlock(id),
      sureShort: (market, missing, slack, asked) => this.sureGap(coinOf(market), missing, slack, asked),
      noteShort: (market, qty, open) => { if (open) this.flagShort(market, qty); },
      trendBuy: () => this.data.account.trendBuy,
      trendReady: () => !!this.shareOf('trend')
    };
  }

  enginesOf(part) {
    return SLOTS.filter((s) => s.part === part).map((s) => this.engines.get(s.id)).filter(Boolean);
  }

  enginesAt(market) {
    return SLOTS.filter((s) => s.market === market).map((s) => this.engines.get(s.id)).filter(Boolean);
  }

  /** 시험 모드(DRY_RUN)면 현금을 따로 적는다. 실제 원화는 줄지 않기 때문이다 */
  get dry() {
    return this.mode === 'live' && !!this.getCaps()?.dryRun;
  }

  get parts() {
    return this.data.account.parts[this.dry ? 'dry' : 'live'];
  }

  addCash(part, delta, dry) {
    const book = this.data.account.parts[dry ? 'dry' : 'live'];
    // 아직 나누지 않았으면 적지 않는다. 나눌 때 그때의 원화를 모두 센다
    if (!book) return;
    const cash = book[part].cash + delta;
    if (cash <= -1) this.log('warn', `${PART_NAMES[part]} 몫의 현금보다 ${won(-cash)} 더 썼어요 — 업비트 주문 내역을 확인하세요`);
    book[part].cash = Math.max(0, cash);
  }

  // ---------- 늦게 바뀌는 잔고 ----------
  /** 체결을 적었다: 그 앞뒤로 받은 잔고는 옛 값일 수 있어, 아직 확실하지 않은 차이는 처음부터 다시 본다 */
  noteFill(coin) {
    for (const key of [coin, 'KRW']) {
      this.data.account.fillAt[key] = this.now();
      if (!this.gapSeen[key]?.sure) delete this.gapSeen[key];
    }
  }

  /** asked에 청한 잔고에 마지막 체결이 다 보인다고 봐도 되는지 */
  settled(key, asked) {
    const { fillAt } = this.data.account;
    if (fillAt[key] > this.now()) fillAt[key] = this.now(); // 시계가 뒤로 맞춰졌으면 지금부터 센다
    return asked - (fillAt[key] || 0) >= SETTLE_MS;
  }

  /**
   * 잔고와 장부의 차이(diff)를 믿어도 되는지: 마지막 체결에서 충분히 지난 뒤, 간격을 두고 청한 잔고 두 번이 같아야 한다
   * 한 번 확인한 차이는 봇이 사고팔아도 그대로이므로(장부와 잔고가 함께 움직인다) 같은 값이면 바로 믿는다. asked: 잔고를 청한 시각
   */
  sureGap(key, diff, slack, asked) {
    const settled = this.settled(key, asked);
    if (!(Math.abs(diff) > slack)) {
      delete this.gapSeen[key];
      return false;
    }
    const seen = this.gapSeen[key];
    const same = seen && Math.abs(seen.diff - diff) <= slack;
    if (same && seen.sure) return true;
    if (!settled) return false;
    if (!same || asked < seen.at) {
      this.gapSeen[key] = { at: asked, diff, sure: false };
      return false;
    }
    seen.sure = asked - seen.at >= GAP_AGAIN_MS;
    return seen.sure;
  }

  /** 업비트의 원화(주문에 묶인 것 포함) */
  krwOf(balance) {
    return balance.krw + (balance.krwLocked || 0);
  }

  /** 처음 한 번: 원화를 두 몫에 반씩 적는다. 1원이 남으면 단타에 둔다. 이날부터 30일을 센다 */
  ensureParts(balance) {
    if (this.parts) return;
    const krw = this.krwOf(balance);
    if (!Number.isFinite(krw)) return;
    const half = Math.floor(krw / 2);
    const { account } = this.data;
    const today = dayOf(this.now());
    account.parts[this.dry ? 'dry' : 'live'] = { swing: { cash: krw - half }, trend: { cash: half } };
    account.split = { startDay: today, lastDay: today, due: false };
    account.nine = { day: today, cash: true, split: true };
    this.log('info', `원화를 두 몫으로 나눴어요 — 단타 ${won(krw - half)}, 추세 ${won(half)}`);
    this.commit();
  }

  /** 두 몫의 기록에 있는 이 코인의 합계(시험 모드로 산 것은 뺀다) */
  recorded(market) {
    return floor8(this.enginesAt(market).reduce((a, e) => a + (e.dryHeld ? 0 : e.botQty), 0));
  }

  /** 이 몫의 평가금액 = 현금 + 이 몫의 코인. 모르면 null. 업비트에 코인이 모자라면 있는 비율만큼만 센다 */
  partValue(part, price, balance = null, asked = this.now()) {
    if (!this.parts) return null;
    let value = this.parts[part].cash;
    for (const e of this.enginesOf(part)) {
      if (!e.botQty || e.dryHeld !== this.dry) continue;
      const { market } = slotInfo(e.slotId);
      const p = price(market);
      if (!(p > 0)) return null;
      const c = balance?.coins?.[coinOf(market)];
      const all = this.recorded(market);
      const have = (c?.qty || 0) + (c?.locked || 0);
      const slack = this.coinSlack(all, p);
      // 방금 산 것이 잔고에 아직 없으면 몫을 작게 재게 된다. 모자란 것이 확실해질 때까지 정하지 않는다
      if (balance && !this.dry && all - have > slack && !this.enginesAt(market).some((x) => x.state.pendingOrder) && !this.sureGap(coinOf(market), floor8(all - have), slack, asked)) return null;
      const there = balance && !this.dry ? Math.min(1, have / all) : 1;
      value += e.botQty * there * p;
    }
    return value;
  }

  /** 같은 코인을 든 다른 몫. sure: 결과를 모르는 매도는 이미 팔린 것으로 보고 뺀 수량 */
  otherHold(id, market) {
    const e = this.enginesAt(market).find((x) => x.slotId !== id);
    if (!e || e.dryHeld) return { qty: 0, sure: 0 };
    const p = e.state.pendingOrder;
    return { qty: e.botQty, sure: floor8(Math.max(0, e.botQty - (p?.side === 'sell' ? p.qty : 0))) };
  }

  /** 이 코인을 새로 사면 안 되는 까닭. 없으면 '' */
  coinBlock(id) {
    const { market } = slotInfo(id);
    if (this.data.account.short[coinOf(market)]) return SHORT_MSG;
    return this.enginesAt(market).some((e) => e.slotId !== id && e.unknownOrder) ? OTHER_UNKNOWN_MSG : '';
  }

  /** 결과를 모르는 주문이나 모자란 코인이 있어 돈을 견줄 수 없는지. 주문 줄 안에서만 뜻이 있다 */
  get unclear() {
    return [...this.engines.values()].some((e) => e.state.pendingOrder) || Object.keys(this.data.account.short).length > 0;
  }

  /** 원화가 장부보다 얼마나 많은지(+) 적은지(−). 견줄 수 없으면 0 */
  cashDiff(balance) {
    if (!this.parts || this.dry || this.unclear) return 0;
    return this.krwOf(balance) - this.parts.swing.cash - this.parts.trend.cash;
  }

  noteCash(diff) {
    const amount = Math.abs(diff);
    if (amount <= CASH_LOG_KRW) return;
    this.log('info', diff > 0 ? `입금 ${won(amount)}을 두 몫에 반씩 더했어요` : `출금 ${won(amount)}을 두 몫에서 반씩 뺐어요`, amount >= CASH_NOTICE_KRW ? { notice: 'cash' } : {});
  }

  /** 원화가 더 많으면(입금, 남은 수수료) 반씩 더한다. 확실한 차이일 때만 오전 9시 순서에서 부른다 */
  addMore(balance) {
    const diff = this.cashDiff(balance);
    if (!(diff >= 1)) return;
    for (const part of PARTS) this.parts[part].cash += diff / 2;
    delete this.gapSeen.KRW;
    this.commit();
    this.noteCash(diff);
  }

  /** 방금 판 돈이 잔고에 아직 다 보이지 않는지(결과를 모르는 매수는 이미 쓴 것으로 본다) */
  cashLagging(balance, asked) {
    if (!this.parts || this.dry || this.settled('KRW', asked)) return false;
    const spent = this.pendingBuys([...this.engines.values()]);
    return this.krwOf(balance) - this.parts.swing.cash - this.parts.trend.cash + spent <= -1;
  }

  /**
   * 원화를 장부와 견준다. 더 적은 것이 확실하면(출금) 반씩 뺀다
   * @returns {{ok:boolean, more:boolean, less:number}} ok: 장부대로 해도 되는지, more: 더 많은 것이 입금인지 방금 산 것이 덜 보이는 것인지 모름, less: 한 번만 본 출금(확인할 때까지 장부에서 빼지 않는다)
   */
  takeLess(balance, asked) {
    const diff = this.cashDiff(balance);
    const sure = this.sureGap('KRW', diff, 1 - 1e-6, asked);
    if (diff > -1) return { ok: !this.cashLagging(balance, asked), more: diff >= 1 && !sure && !this.settled('KRW', asked), less: 0 };
    if (!sure) return { ok: false, more: false, less: this.settled('KRW', asked) ? -diff : 0 };
    const left = takeHalves(this.parts.swing.cash, this.parts.trend.cash, -diff);
    for (const part of PARTS) this.parts[part].cash = left[part];
    delete this.gapSeen.KRW;
    this.commit();
    this.noteCash(diff);
    return { ok: true, more: false, less: 0 };
  }

  // ---------- 코인이 모자람 ----------
  /** 같은 수량으로 보는 차이: 1원어치 */
  coinSlack(qty, price) {
    return Math.max(qtyTolerance(qty), price > 0 ? 1 / price : 0);
  }

  /** 두 몫의 기록보다 모자란 수량. 1원어치 안 되는 차이는 0 */
  missingOf(market, balance) {
    const all = this.recorded(market);
    const c = balance.coins?.[coinOf(market)];
    const missing = floor8(all - (c?.qty || 0) - (c?.locked || 0));
    return all > 0 && missing > this.coinSlack(all, this.quotes.price(market)) ? missing : 0;
  }

  /** missingOf로 잰 수량을 믿어도 되는지 */
  sureMissing(market, missing, asked) {
    return this.sureGap(coinOf(market), missing, this.coinSlack(this.recorded(market), this.quotes.price(market)), asked);
  }

  /** 30초마다 받는 잔고로 본다: 확실하게 두 몫의 기록보다 적으면 알리고, 그 코인의 새 매수를 멈춘다 */
  checkShort(balance, asked) {
    if (this.mode !== 'live') return;
    for (const market of START_MARKETS) {
      const coin = coinOf(market);
      if (this.enginesAt(market).some((e) => e.state.pendingOrder)) {
        delete this.gapSeen[coin];
        continue;
      }
      const missing = this.missingOf(market, balance);
      const sure = this.sureMissing(market, missing, asked);
      if (missing > 0) {
        if (sure) this.flagShort(market, missing);
        continue;
      }
      // 방금 판 것이 잔고에 남아 있으면 맞는 것처럼 보인다
      if (!this.data.account.short[coin] || !this.settled(coin, asked)) continue;
      delete this.data.account.short[coin];
      this.log('info', '업비트 수량이 봇 기록과 다시 맞아요', { market });
      this.commit();
    }
  }

  flagShort(market, qty) {
    const { short } = this.data.account;
    const coin = coinOf(market);
    if (short[coin]) {
      short[coin].qty = qty;
      return;
    }
    short[coin] = { at: this.now(), qty };
    this.commit();
    this.log('warn', `${SHORT_MSG}(${qty}개) — 어느 몫에서 뺄지 화면에서 골라 주세요. 고를 때까지 손절이 덜 되거나 안 될 수 있어요. 이 코인은 새로 사지 않아요`, { market, notice: 'short' });
  }

  /**
   * 사용자가 고른 몫에서 모자란 수량을 뺀다(봇 기록과 서버 장부를 함께). 그 몫이 든 것보다 많이 모자라면 나머지는 다시 고르게 둔다
   * @returns {Promise<{ok:boolean, error?:string}>}
   */
  fixShort(market, part) {
    const coin = coinOf(market);
    const { short } = this.data.account;
    return this.lock(async () => {
      const no = (error) => ({ ok: false, error });
      const e = this.enginesOf(part).find((x) => slotInfo(x.slotId).market === market);
      if (!e || !short[coin]) return no('모자란 코인이 없어요');
      if (this.enginesAt(market).some((x) => x.state.pendingOrder)) return no('주문 결과를 확인하는 중이에요. 잠시 뒤 다시 누르세요');
      let missing;
      const asked = this.now();
      try {
        missing = this.missingOf(market, await this.readBalance());
      } catch (err) {
        return no(`업비트 잔고를 확인하지 못했어요: ${err.message}`);
      }
      const sure = this.sureMissing(market, missing, asked);
      if (missing > 0 ? !sure : !this.settled(coin, asked)) return no('업비트 잔고를 한 번 더 확인하고 있어요. 10초쯤 뒤 다시 누르세요');
      const cut = missing > 0 ? await e.dropMissing(missing) : 0;
      if (missing > 0 && !(cut > 0)) return no(`${PART_NAMES[part]} 몫에는 뺄 코인이 없어요`);
      const rest = floor8(missing - cut);
      if (rest > 0) short[coin].qty = rest;
      else delete short[coin];
      if (rest > 0) this.gapSeen[coin].diff = rest;
      else delete this.gapSeen[coin];
      this.commit();
      return { ok: true };
    });
  }

  /** 실거래에서 30초마다: 원화와 코인이 장부와 맞는지 새 잔고로 본다. 주문 줄 안에서 받아 보내는 중인 주문과 섞이지 않는다 */
  async watchBalance() {
    if (this.mode !== 'live' || !this.runningCount || this.now() < this.watchAt) return;
    this.watchAt = this.now() + WATCH_MS;
    await this.lock(async () => {
      let balance;
      const asked = this.now();
      try {
        balance = await this.readBalance();
      } catch (err) {
        return; // 다음 차례에 다시 본다
      }
      this.checkShort(balance, asked);
      this.takeLess(balance, asked);
    });
  }

  // ---------- 오전 9시 순서 ----------
  /** 이 몫의 오늘 몫 { day, total, krw }. 아직 정하지 않았으면 null. 날짜가 뒤로 가도 정해 둔 것을 그대로 쓴다 */
  shareOf(part) {
    const share = this.data.account.share[part];
    return share && share.day >= dayOf(this.now()) ? share : null;
  }

  /**
   * 이 몫의 오늘 몫을 정해 저장한다: 평가금액 ÷ 종목 수. 한 번 정하면 다음 9시까지 그대로다(한 종목이 손절하거나 멈춰도 같다)
   * @returns {object|null} 값을 모르면 null
   */
  fixShare(part, balance, asked) {
    const fixed = this.shareOf(part);
    if (fixed) return fixed;
    const total = this.partValue(part, this.quotes.freshPrice, balance, asked);
    if (total == null) return null;
    this.data.account.share[part] = { day: dayOf(this.now()), total, krw: dayShare(total, START_MARKETS.length) };
    this.scheduleSave();
    return this.data.account.share[part];
  }

  /** 단타의 9시 판단이나 매도가 남았는지 */
  get swingBusy() {
    return this.enginesOf('swing').some((e) => e.state.pendingOrder || (e.running && e.state.position && reviewDue(e.state.position, this.now())));
  }

  /** 추세의 9시 매도가 남았는지(들고 있는데 아직 판단하지 못한 것 포함) */
  get trendBusy() {
    return this.enginesOf('trend').some((e) => e.state.pendingOrder || (e.running && e.state.position && (e.due || e.state.position.exit)));
  }

  /** 오늘 두 몫을 반반으로 맞춰야 하는데 아직 하지도 미루지도 않았는지 */
  get splitWaiting() {
    const { nine, split } = this.data.account;
    const today = dayOf(this.now());
    return !!this.parts && !(nine.day === today && nine.split) && splitDue(split, today);
  }

  /** 네 봇이 모두 사고팔고 있고 추세 새로 사기가 켜져 있을 때만 맞춘다 */
  get splitAllowed() {
    return this.data.account.trendBuy && SLOTS.every(({ id }) => this.engines.get(id)?.running && !this.engines.get(id).state.sellOnly);
  }

  /** 지금 할 수 있는 9시 일. 단타 판단·매도와 추세 매도가 끝난 만큼만 */
  nineSteps() {
    const late = this.now() >= dayOf(this.now()) + NINE_WAIT_MS;
    const { swingBusy, trendBusy, splitWaiting } = this;
    const split = splitWaiting && !swingBusy && !trendBusy;
    const free = !splitWaiting || split; // 맞출 날에는 맞춘 뒤에 두 몫을 잰다
    const trend = free && !this.shareOf('trend') && !trendBusy && (!swingBusy || late) && this.enginesOf('trend').some((e) => e.running && e.wantsBuy);
    const swing = free && !this.shareOf('swing') && !swingBusy;
    return { split, trend, swing, cash: !this.data.account.nine.cash && !this.unclear && (split || trend || swing || (!swingBusy && !trendBusy)) };
  }

  /**
   * 9시 판단과 매도가 끝난 만큼 이어서 한다: 원화 맞추기 → 30일째면 반반 → 추세 몫 재기 → 단타 하루 몫. 9시에 꺼져 있었으면 그날 처음 켜졌을 때 한다
   */
  async settleNine() {
    if (this.settling || !this.quotes.ready || !this.runningCount) return;
    const { account } = this.data;
    const today = dayOf(this.now());
    if (account.nine.day < today) account.nine = { day: today, cash: false, split: false };
    if (this.splitWaiting && (!this.splitAllowed || this.now() >= today + NINE_WAIT_MS)) this.putOffSplit();
    const left = () => Object.values(this.nineSteps()).some(Boolean);
    if (this.now() < this.shareAt || !left()) return;
    this.settling = true;
    let lag = false;
    try {
      await this.lock(async () => {
        const asked = this.now();
        const balance = await this.readBalance();
        this.ensureParts(balance);
        const step = this.nineSteps(); // 잔고를 받는 사이 바뀌었을 수 있다
        const cash = this.takeLess(balance, asked);
        // 방금 판 돈이 아직 안 보이거나, 더 많은 돈이 입금인지 옛 잔고인지 모르면 곧 다시 본다
        lag = !cash.ok || (step.cash && cash.more);
        if (lag) return;
        if (step.cash) {
          this.addMore(balance);
          account.nine.cash = true;
        }
        if (step.split && !this.doSplit(balance, asked)) return;
        if (step.trend) this.fixShare('trend', balance, asked);
        if (step.swing) this.fixShare('swing', balance, asked);
      });
    } catch (err) {
      // 잠시 뒤 다시 묻는다. 그 전에 목표가에 닿으면 사기 직전에 정한다
    } finally {
      this.settling = false;
    }
    if (left()) this.shareAt = this.now() + (lag ? GAP_AGAIN_MS : SHARE_RETRY_MS);
    for (const e of this.enginesOf('trend')) if (e.running && e.wantsBuy) e.evaluate().catch((err) => e.log('error', `평가 오류: ${err.message}`));
  }

  /** 평가금액 차이의 반을 큰 쪽 현금에서 옮긴다. 코인은 팔지 않는다. 두 현금과 맞춘 날을 한 번에 저장해 두 번 옮기지 않는다 */
  doSplit(balance, asked) {
    const { account } = this.data;
    if (this.unclear) return false;
    const [a, b] = PARTS.map((part) => ({ value: this.partValue(part, this.quotes.freshPrice, balance, asked), cash: this.parts[part].cash }));
    if (a.value == null || b.value == null) return false;
    const x = splitMove(a, b);
    this.parts.swing.cash -= x;
    this.parts.trend.cash += x;
    account.split = { ...account.split, lastDay: dayOf(this.now()), due: false };
    account.nine.split = true;
    this.commit();
    const [from, to] = x > 0 ? PARTS : [...PARTS].reverse();
    if (Math.abs(x) >= 1) this.log('info', `반반 맞추기 — ${PART_NAMES[from]} 몫 → ${PART_NAMES[to]} 몫 ${won(Math.abs(x))}`, { notice: 'split', moved: x });
    else this.log('info', `반반 맞추기 — ${Math.abs(a.value - b.value) >= 2 ? '큰 쪽에 옮길 현금이 없어요(코인은 팔지 않아요)' : '두 몫이 이미 같아요'}`);
    return true;
  }

  putOffSplit() {
    const { account } = this.data;
    account.nine.split = true;
    if (!account.split.due) this.log('warn', SPLIT_DUE_MSG);
    account.split.due = true;
    this.scheduleSave();
  }

  /** 결과를 모르는 매수에 나갔을 수 있는 돈(수수료 포함) */
  pendingBuys(engines) {
    return engines.reduce((a, { state: { pendingOrder: p }, feeRate }) => a + (p?.side === 'buy' ? p.krw * (1 + feeRate) : 0), 0);
  }

  /** 이 봇이 지금 쓸 수 있는 원화. 다른 몫의 현금은 남긴다. 결과를 모르는 매수는 저마다의 몫에서 이미 쓴 것으로 본다 */
  spendable(id, balance, parts = this.parts) {
    if (!this.parts) return 0;
    const part = partOf(id);
    // 같은 몫의 다른 종목이 산 것인지 아직 모르는 돈도 뺀다. 빼지 않으면 두 종목이 몫보다 많이 사서 다른 몫의 돈을 쓴다
    const own = Math.min(Math.max(0, parts[part].cash - this.pendingBuys(this.enginesOf(part))), balance.krw);
    if (this.dry) return own;
    const spent = this.pendingBuys(this.enginesOf(otherPart(part)));
    return Math.max(0, Math.min(own, this.krwOf(balance) - Math.max(0, parts[otherPart(part)].cash - spent)));
  }

  /** 방금 조회한 잔고로 이번에 쓸 돈을 정한다. 값을 모르면 null, 아직 사면 안 되면 { wait }, 곧 다시 볼 것이면 { wait, soon } */
  planBuy(id, balance, feeRate, asked = this.now()) {
    if (!isBalance(balance)) return null;
    this.noteBalance(balance);
    this.ensureParts(balance);
    const cash = this.takeLess(balance, asked);
    // 출금한 것 같으면 장부는 확인한 뒤에 고치고, 이번에는 출금으로 치고 남는 만큼만 산다
    if (!cash.ok && !(cash.less > 0 && this.shareOf(partOf(id)))) return { wait: BALANCE_WAIT_MSG, soon: true };
    const left = cash.less > 0 ? takeHalves(this.parts.swing.cash, this.parts.trend.cash, cash.less) : null;
    const parts = left ? { swing: { cash: left.swing }, trend: { cash: left.trend } } : this.parts;
    if (this.splitWaiting) return { wait: SPLIT_WAIT_MSG };
    const share = this.fixShare(partOf(id), balance, asked);
    return share && buyPlan({ share: share.krw, krw: this.spendable(id, balance, parts), ...this.capsOf(this.slotOf(id)), feeRate });
  }

  /** 이 봇의 1회 최대와, 종목 한도(두 몫 합계)에서 이미 쓴 것을 뺀 나머지 */
  capsOf(slot) {
    const caps = slotCaps(slot, { mode: this.mode, ...(this.getCaps() || {}) });
    if (!(caps.maxMarketKrw > 0)) return caps;
    const used = this.enginesAt(slot.market).reduce((a, { slotId, state: { position, dust, pendingOrder: p }, feeRate }) => {
      const mine = slotId === slot.id;
      return a + (dust?.cost || 0) + (mine ? 0 : (position?.cost || 0) + (p?.side === 'buy' ? p.krw * (1 + feeRate) : 0));
    }, 0);
    return { ...caps, maxMarketKrw: Math.max(1, caps.maxMarketKrw - used) };
  }

  /** 화면에 보일 예상 금액: 정해 둔 몫이 없으면 지금 이 몫의 평가금액으로 계산한다. total: 이 몫의 평가금액. 모르면 null */
  planView(id, feeRate = this.engines.get(id)?.feeRate || FEE_RATE) {
    const slot = this.slotOf(id);
    const part = partOf(id);
    const share = this.shareOf(part);
    let total = share ? share.total : this.partValue(part, this.quotes.price);
    if (!share && !this.parts) {
      const all = this.totalOf(this.balance, this.quotes.price);
      total = all == null ? null : all / PARTS.length;
    }
    if (!slot || total == null) return null;
    return { total, fixed: !!share, ...buyPlan({ share: share ? share.krw : dayShare(total, START_MARKETS.length), ...this.capsOf(slot), feeRate }) };
  }

  /** 몫 묶음에 보일 돈과 손익 */
  partView(part) {
    return partSummary({ part, account: this.data.account, states: this.states(), price: this.quotes.price, dry: this.dry });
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
    const share = this.shareOf(partOf(id));
    const plan = share && this.balance ? buyPlan({ share: share.krw, krw: this.spendable(id, this.balance), ...this.capsOf(slot), feeRate: e.feeRate }) : null;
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
    await this.splitFirst();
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

  /** 처음 시작할 때 원화를 두 몫으로 나눈다. 잔고를 못 받으면 사기 전에 다시 한다 */
  async splitFirst() {
    if (this.parts) return;
    await this.lock(async () => {
      try {
        const balance = await this.readBalance();
        this.ensureParts(balance);
      } catch (err) {
        this.log('warn', `잔고를 확인하지 못해 아직 두 몫으로 나누지 못했어요: ${err.message}`);
      }
    });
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
    const { account } = this.data;
    if (account.parts.dry) {
      // 시험 모드의 현금과 그날의 몫은 실제 돈이 아니다
      account.parts.dry = null;
      account.share = freshAccountState().share;
      if (!account.parts.live) account.split = freshAccountState().split;
    }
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
      for (const s of START_MARKETS.map((market) => this.slots.find((x) => x.market === market)).filter(Boolean)) {
        try {
          const n = await this.broker.cancelAll(s.market);
          this.log('info', `${s.market} 미체결 주문 ${n}건 취소 요청`, { market: s.market });
        } catch (err) {
          this.log('error', `${s.market} 미체결 주문 취소 실패: ${err.message}`, { market: s.market });
        }
      }
    }
    this.flush();
  }

  /** 확인 창에서 본 것(모드·봇 ID·매매 번호)이 지금과 같은지. 하나라도 다르거나 빠졌으면 팔지 않는다 */
  sameAsSeen(id, seen) {
    const e = this.engines.get(id);
    return !!e?.state.position && !!seen && seen.mode === this.mode && seen.id === id && seen.tradeNo === e.state.tradeNo;
  }

  /** [매도] 버튼. seen: { mode, id, tradeNo } */
  async sell(id, seen) {
    if (!this.sameAsSeen(id, seen)) return { ok: false, code: 'changed', error: CHANGED_MSG };
    return this.engines.get(id).sellPosition();
  }

  /** [전 종목 매도] 버튼. 확인 창에서 본 보유 목록이 지금과 똑같아야 한다. seen: { mode, items:[{ id, tradeNo }] } */
  async sellAll(seen) {
    const held = this.slots.filter((s) => this.engines.get(s.id)?.state.position);
    const items = Array.isArray(seen?.items) ? seen.items : [];
    const same = seen?.mode === this.mode && items.length === held.length && held.every((s) => this.sameAsSeen(s.id, { ...items.find((x) => x?.id === s.id), mode: seen.mode }));
    if (!same) return { ok: false, code: 'changed', error: CHANGED_MSG };
    return { ok: true, results: await this.liquidateAll() };
  }

  /** 추세 새로 사기를 켜고 끈다. 꺼도 9시 매도는 계속하고, 추세 현금은 단타가 쓰지 않는다 */
  setTrendBuy(on) {
    if (this.data.account.trendBuy === !!on) return;
    this.data.account.trendBuy = !!on;
    this.log(on ? 'info' : 'warn', on ? '추세 새로 사기를 켰어요' : '추세 새로 사기를 껐어요 — 파는 것은 계속해요');
    this.commit();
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
    if (!plan) return null;
    if (!plan.ok) return 0; // 너무 작아 살 수 없는 몫은 세지 않는다
    if (this.shareOf(partOf(s.id)) || (partOf(s.id) === 'trend' && this.parts)) {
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
    this.settleNine();
    this.watchBalance();
    for (const e of this.engines.values()) {
      if (e.running || e.state.pendingOrder) e.heartbeat().catch((err) => e.log('error', `주기 작업 오류: ${err.message}`));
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
