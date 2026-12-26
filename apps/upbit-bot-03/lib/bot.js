// BotEngine: 스케줄, 안전장치, 신호→주문, 이벤트 발행. 브로커 종류를 모른다
// 단계·평균 매입가는 체결이 확인된 뒤에만 바꾸고, 주문을 보내기 전에 pendingOrder와 쓴 15분봉을 저장해 재시작 때 두 번 사지 않는다
// 매도는 손절·이탈 매도, 옛 규칙 보유분의 고점 대비 매도·익절·시간 손절(evaluate)과 사용자의 [매도]뿐이다. 손실 한도와 하루 횟수는 새 매수만 막는다
import {
  evaluate, validateParams, STRATEGIES, strategyUnits, TREND_UNIT, BAR_UNIT, BAR_MS, BAR_LATE_MS, daysFresh, barsFresh, lastBarStart, orderCapError, reinvestedParams, reinvestGain,
  totalParams, orderKrwOf, freshCycle, cyclePlan, cycleProgress, cutTime, capMsg, budgetOk, minBudgetKrw, dailyTrend, nextSignal, poorMsg, ruleOf, maDaysOf, isOneShot, stopState, trailState, CYCLE_RULE, BREAKOUT_RULE, DOUBLE_RULE, STOP_REASON, EXIT_REASON, CUT_REASON, TRAIL_REASON, CUT_MS, TOTAL_UNKNOWN_MSG, TOO_SMALL_MSG, SIGNAL_BUY_MSG
} from './strategies.js';
import { kstDateKey, dayStartUtc, formatKst, confirmedOnly, settledDays, nextCloseTime } from './candles.js';
import { calcOrderKrw, canSell, realizedPnl, floor8, qtyTolerance, money, FEE_RATE } from './market-rules.js';
import { coinOf } from './brokers.js';

export const DEFAULT_SAFETY = {
  maxOrderKrw: 0, // 0 = 제한 없음
  dailyMaxOrders: 10,
  dailyLossLimit: { on: false, pct: 5 }
};

export function freshBotState() {
  return {
    running: false,
    position: null,
    cycle: freshCycle(), // 사이클 번호와 고정된 쓸 돈·규칙, 마지막으로 쓴 15분봉(strategies.js)
    signal: null, // 이탈 신호의 마지막 확정 상태(strategies.js nextSignal)
    lastCandleT: null,
    dailyCount: { date: '', count: 0 },
    dailyPnl: { date: '', pnl: 0 },
    realizedPnl: 0,
    lastBeat: null,
    error: null,
    buyBlock: '', // 기록이 맞지 않아 새 매수를 멈춘 까닭(매도는 계속). 다시 시작하면 다시 확인한다
    exitOnly: false, // 계좌 하루 한도에 닿은 날: 새 매수만 쉬고 매도는 계속
    pendingOrder: null, // 보낸 뒤 결과를 아직 확인하지 못한 주문
    reinvest: null // 번 돈 다시 투자: { market, base(정한 돈), gain(그 뒤 손익) }
  };
}

/**
 * 매수 체결을 포지션에 합친다(순수 함수). 자동 매수·수동 매수·추가 매수가 같이 쓴다
 * 평균가는 수수료를 뺀 체결가 가중 평균(업비트의 매수평균가와 같은 방식), 원가(cost)는 KRW 차감액(체결액+수수료) 합계
 * DRY-RUN 체결과 실주문 체결이 섞이면 dryRun=false(실주문 쪽)로 둔다 — 호출하는 쪽이 경고를 남긴다
 */
export function mergeBuy(pos, fill, now, market) {
  const cost = fill.krw + fill.fee;
  if (!pos) {
    return { market, qty: fill.qty, avgPrice: fill.price, enteredAt: now, cost, dryRun: !!fill.dryRun, buys: 1 };
  }
  const total = pos.qty + fill.qty;
  return {
    ...pos,
    market: pos.market || market,
    qty: floor8(total),
    avgPrice: total > 0 ? (pos.qty * pos.avgPrice + fill.qty * fill.price) / total : fill.price,
    cost: pos.cost + cost,
    enteredAt: pos.enteredAt,
    dryRun: !!pos.dryRun && !!fill.dryRun,
    buys: (pos.buys || 1) + 1
  };
}

// 봉은 15분봉이 마감되고 5초 뒤에 다시 받는다. 새 봉이 아직 없으면 간격을 늘려 가며 다시 받는다
export const CANDLE_REFRESH_DELAY_MS = 5000;
const LATE_RETRY_MS = [15000, 30000, 60000, 60000, 60000];

// 매수를 거부한 까닭이 바로 풀리지 않는 것들: 잠시 쉬었다 다시 보고, 연속 오류로 세지 않는다
const SOFT_BUY_ERRORS = new Set(['over_max_order', 'over_market_budget', 'daily_limit', 'market_not_allowed', 'insufficient_funds_bid', 'under_min_total_bid', 'under_min_total', 'switching']);
export const BUY_PAUSE_MS = 10 * 60 * 1000;
export { TOO_SMALL_MSG };
const BUY_RETRY_MS = 30 * 1000;
const SELL_RETRY_MS = 5 * 1000;
const SELL_RETRY_MAX_MS = 60 * 1000;
/** 결과를 모르는 주문은 이만큼 지난 뒤 잔고로 판단한다(아직 처리 중일 수 있어서) */
export const PENDING_SETTLE_MS = 30 * 1000;

const won = (n) => `${Math.round(n).toLocaleString('ko-KR')}원`;

// 로그용 매개변수 문장: '한도 250,000원 · 손절 5%'. 옛 규칙 값(지난 로그와 옛 보유분)은 새 값이 없을 때만 적는다
export function paramsText(params = {}) {
  const p = params || {};
  const parts = [];
  if (p.budgetMode === 'total' && p.known != null) parts.push(p.known ? `총자산으로 자동(지금 약 ${won(p.budgetKrw)})` : '총자산으로 자동');
  else if (p.budgetKrw != null) parts.push(`한도 ${won(p.budgetKrw)}`);
  if (p.stopPct != null) return [...parts, `손절 ${p.stopPct}%`].join(' · ');
  if (p.trailPct != null) return [...parts, `고점 대비 ${p.trailPct}%`].join(' · ');
  if (p.splits != null) parts.push(`첫 매수 1/${p.splits}`);
  if (p.dropPct != null) parts.push(`간격 ${p.dropPct}%`);
  if (p.takePct != null) parts.push(`익절 ${p.takePct}%`);
  if (p.maDays != null) parts.push(`평균 ${p.maDays}일`);
  return parts.join(' · ');
}

const PRICE_THROTTLE_MS = 1000;
const GAP_MS = 90 * 1000;
/** 판단만 하고 바뀐 것이 없을 때(확인 시각과 고점만 다름) 저장하는 간격. 고점은 놓쳐도 15분봉으로 되찾는다 */
const QUIET_SAVE_MS = 10 * 1000;

function makeEvent(type, detail) {
  const e = new Event(type);
  e.detail = detail;
  return e;
}

export class BotEngine extends EventTarget {
  /**
   * @param {object} o
   * @param {object} o.broker PaperBroker | LiveBroker
   * @param {'paper'|'live'} o.mode
   * @param {(unit, market)=>Promise<Array>} o.getCandles 정규화된 캔들(과거→최신, 형성 캔들 포함)
   * @param {(market)=>number} o.getPrice 최신 체결가
   * @param {()=>number} [o.now]
   * @param {object} [o.state] 저장된 상태
   * @param {(state)=>void} [o.saveState]
   * v2(여러 종목) 옵션 — 주지 않으면 v1 동작 그대로
   * @param {string} [o.slotId] 로그·주문 identifier에 붙는 슬롯 ID
   * @param {object} [o.limits] 계좌 단위 한도(AccountLimits). 있으면 엔진 자체의 하루 횟수·손실 한도 대신 사용
   * @param {(fn)=>Promise} [o.orderLock] 계좌 전체 주문 직렬화(잔고 조회→주문→포지션 기록)
   * @param {(reason)=>void} [o.onHaltRequest] 계좌 한도로 매수를 막았을 때 매니저에 알림
   * @param {(err)=>void} [o.onDataError] 캔들 조회 오류(418이면 매니저가 전 슬롯 정지)
   * @param {boolean} [o.allowPartial=false] 살 돈보다 잔고가 적을 때 남은 만큼 살지
   * @param {()=>{maxOrderKrw?:number, maxMarketKrw?:number}} [o.getCaps] 서버(.env) 한도. 번 돈을 더해도 이 금액까지만 쓴다
   * @param {(balance:object|null, feeRate:number)=>object|null} [o.planTotal] 총자산으로 자동일 때 새 사이클의 돈(strategies.js totalPlan). 잔고를 주면 그 잔고로, 없으면 마지막에 받은 잔고로 예상한다
   * @param {()=>void} [o.commit] 저장을 디스크까지 바로 끝낸다. 실패(throw)하면 매수하지 않는다
   */
  constructor({ broker, mode = 'paper', getCandles, getPrice, now = () => Date.now(), state, saveState = () => {}, slotId = null, limits = null, orderLock = null, onHaltRequest = null, onDataError = null, allowPartial = false, commit = () => {}, getCaps = () => ({}), planTotal = () => null }) {
    super();
    this.planTotal = planTotal;
    this.slotId = slotId;
    this.limits = limits;
    this.orderLock = orderLock || ((fn) => fn());
    this.onHaltRequest = onHaltRequest || (() => {});
    this.onDataError = onDataError || (() => {});
    this.allowPartial = allowPartial;
    this.commitFn = commit;
    this.getCaps = getCaps;
    this.refreshing = false;
    this.exitOnlyLogged = false;
    this.broker = broker;
    this.mode = mode;
    this.getCandles = getCandles;
    this.getPrice = getPrice;
    this.now = now;
    this.saveState = saveState;
    this.state = { ...freshBotState(), ...(state || {}) };
    this.state.cycle = { ...freshCycle(), ...(this.state.cycle || {}) };
    this.config = null;
    this.feeRate = FEE_RATE;
    this.days = [];
    this.bars = [];
    this.lateRetries = 0;
    this.buyPausedUntil = 0;
    this.buyRetry = false; // 주문이 나가지 않은 실패 뒤, 쉬고 나서 같은 봉으로 다시 살지 볼 차례인지
    this.sellPausedUntil = 0;
    this.pendingCheckAt = 0; // 결과를 놓친 주문을 다시 확인할 시각
    this.nextEvalAt = null;
    this.lastPriceEval = 0;
    this.evalPrice = undefined; // 마지막으로 판단한 시세
    this.busy = false;
    this.orderErrors = 0;
    this.lastResult = null;
    this.quietKey = '';
    this.quietAt = 0;
    this.skipKey = ''; // 같은 까닭으로 매수를 건너뛴다는 로그를 봉마다 되풀이하지 않게
    this.feeChecked = false; // 수수료 정보(getChance)를 한 번이라도 받았는지(정지 슬롯 수동 매수용)
  }

  configure(cfg) {
    if (this.state.running) throw new Error('실행 중에는 설정을 바꿀 수 없습니다');
    if (!STRATEGIES[cfg.strategyId]) throw new Error(`알 수 없는 전략: ${cfg.strategyId}`);
    this.config = {
      market: cfg.market,
      strategyId: cfg.strategyId,
      params: { ...STRATEGIES[cfg.strategyId].defaults, ...(cfg.params || {}) },
      reinvest: cfg.reinvest === true,
      budgetMode: cfg.budgetMode === 'total' ? 'total' : 'fixed',
      safety: { ...DEFAULT_SAFETY, ...(cfg.safety || {}) }
    };
    // 마켓을 바꿨으면 옛 마켓의 평균·신호·봉으로 판단하지 않는다(같은 하루 봉이면 앞 신호를 그대로 쓰기 때문)
    if (this.state.signal && this.state.signal.market !== cfg.market) {
      this.state.signal = null;
      this.lastResult = null;
      this.days = [];
      this.bars = [];
    }
  }

  get running() {
    return this.state.running;
  }

  /** 총자산으로 자동이고 다음 매수가 새 사이클의 첫 매수인지 */
  get autoNext() {
    return this.config?.budgetMode === 'total' && !this.state.position;
  }

  /** 새 사이클에 쓸 매개변수: 총자산으로 자동이면 예상 금액(실제 금액은 첫 매수 때 새 잔고로 정한다), 직접 정하기에 번 돈 다시 투자를 켰으면 쓸 돈에 그동안의 손익을 더한다. 도는 사이클의 돈은 state.cycle에 고정돼 있다 */
  get params() {
    const { params, reinvest, market } = this.config;
    if (this.config.budgetMode === 'total') return this.state.position ? { ...params, budgetMode: 'total' } : totalParams(params, this.planTotal(null, this.feeRate));
    if (!reinvest) return params;
    const caps = this.getCaps() || {};
    return reinvestedParams(params, reinvestGain(this.state.reinvest, market, params), {
      maxOrderKrw: this.maxOrderKrw, maxMarketKrw: caps.maxMarketKrw || 0
    }, this.feeRate);
  }

  /** 한 번에 살 수 있는 금액: 종목의 1회 최대와 서버(.env) 한도 중 작은 것. 0 = 제한 없음 */
  get maxOrderKrw() {
    const caps = [this.config.safety.maxOrderKrw, (this.getCaps() || {}).maxOrderKrw].filter((x) => x > 0);
    return caps.length ? Math.min(...caps) : 0;
  }

  /** 시간 손절을 할 때가 됐는지 */
  get cutDue() {
    const at = cutTime(this.state.position, this.state.cycle);
    return at != null && this.now() >= at;
  }

  /** 지금 따를 규칙(보유 중이면 산 때의 규칙)과 그 규칙이 보는 평균의 날수 */
  get rule() {
    return ruleOf(this.state.position, this.state.cycle);
  }

  get maDays() {
    return maDaysOf(this.state.position, this.state.cycle, this.config.params);
  }

  /** 닿으면 모두 파는 선: 눌림목은 손절선(strategies.js stopState), 신고가 돌파는 매도선(trailState). 다른 규칙이거나 보유가 없으면 null */
  get sellLine() {
    const { params, market } = this.config;
    const o = { position: this.state.position, cycle: this.state.cycle, price: this.getPrice(market), feeRate: this.feeRate };
    return stopState({ ...o, stopPct: params.stopPct }) || trailState({ ...o, trailPct: params.trailPct, bars: this.bars });
  }

  /** 눌림목 보유분에 확정된 이탈 신호가 떠 있는지(하루 봉이 최신일 때만) */
  get exitDue() {
    const { position, signal } = this.state;
    return !!position && this.rule === CYCLE_RULE && !!signal?.on && daysFresh(this.days, this.now());
  }

  /** 단계·쓴 돈·남은 돈(strategies.js cycleProgress) */
  get progress() {
    return cycleProgress({ position: this.state.position, cycle: this.state.cycle, params: this.params, feeRate: this.feeRate });
  }

  /** 손익 기록을 지금 설정에 맞춘다: 껐거나 총자산으로 자동이면(총자산에 이미 들어 있음) 지우고, 마켓이나 정한 돈이 바뀌었으면 0부터 다시 센다 */
  syncReinvest() {
    const { reinvest, budgetMode, market, params } = this.config || {};
    if (!reinvest || budgetMode === 'total') this.state.reinvest = null;
    else this.state.reinvest = { market, base: params.budgetKrw, gain: reinvestGain(this.state.reinvest, market, params) };
  }

  get status() {
    if (this.state.running) return this.state.position ? 'holding' : 'waiting';
    return this.state.error ? 'error' : 'stopped';
  }

  emit(type, detail) {
    this.dispatchEvent(makeEvent(type, detail));
  }

  log(kind, msg, extra = {}) {
    const entry = { at: this.now(), mode: this.mode, kind, market: this.config?.market || '', msg, ...extra };
    if (this.slotId) entry.slotId = this.slotId;
    this.emit('log', entry);
    return entry;
  }

  persist() {
    this.saveState(structuredClone(this.state));
  }

  /** 판단만 하고 끝났을 때: 확인 시각과 고점만 바뀌었으면 10초에 한 번만 저장한다(값이 바뀔 때마다 디스크를 쓰지 않게) */
  persistQuiet() {
    const { lastBeat, cycle, ...rest } = this.state;
    const key = JSON.stringify([rest, { ...cycle, high: 0 }]);
    if (key === this.quietKey && Math.abs(this.now() - this.quietAt) < QUIET_SAVE_MS) return;
    this.quietKey = key;
    this.quietAt = this.now();
    this.persist();
  }

  /** 저장하고 디스크까지 끝낸다. 실패하면 throw */
  commit() {
    this.persist();
    this.commitFn();
  }

  setStatus() {
    this.persist();
    this.emit('status', { status: this.status, state: this.state, nextEvalAt: this.nextEvalAt });
  }

  rollDaily() {
    const key = kstDateKey(this.now());
    if (this.state.dailyCount.date !== key) this.state.dailyCount = { date: key, count: 0 };
    if (this.state.dailyPnl.date !== key) this.state.dailyPnl = { date: key, pnl: 0 };
  }

  scheduleNext() {
    const now = this.now();
    const last = this.bars[this.bars.length - 1];
    const current = !!last && last.t + 2 * BAR_MS > now && daysFresh(this.days, now);
    const next = nextCloseTime(now, BAR_UNIT) + CANDLE_REFRESH_DELAY_MS;
    if (current || this.lateRetries >= LATE_RETRY_MS.length) {
      this.lateRetries = 0;
      this.nextEvalAt = next;
    } else {
      this.nextEvalAt = Math.min(next, now + LATE_RETRY_MS[this.lateRetries]);
      this.lateRetries += 1;
    }
  }

  /** 전략이 쓰는 봉(일봉, 15분봉)을 받아 마감이 확인된 봉만 둔다. 하나가 실패해도 받은 쪽은 쓰고 오류를 던진다 */
  async refreshCandles() {
    const market = this.config.market;
    const units = strategyUnits(this.config.strategyId);
    const got = await Promise.allSettled(units.map((u) => this.getCandles(u, market)));
    if (this.config.market !== market) return; // 받는 사이 마켓을 바꿨으면 버린다
    const now = this.now();
    got.forEach((r, i) => {
      if (r.status !== 'fulfilled') return;
      const unit = units[i];
      const list = confirmedOnly(r.value, unit, now);
      if (unit === TREND_UNIT) this.days = settledDays(list, r.value, now);
      else this.bars = list;
    });
    if (this.bars.length) this.state.lastCandleT = this.bars[this.bars.length - 1].t;
    const errors = got.filter((r) => r.status === 'rejected').map((r) => r.reason);
    if (errors.length) throw errors.find((e) => e?.status === 418) || errors[0];
  }

  async start() {
    if (!this.config) throw new Error('설정이 없습니다');
    if (this.state.running) return;
    const pressedAt = this.now();
    const v = validateParams(this.config.strategyId, this.config.params, this.config.budgetMode);
    if (!v.ok) throw new Error(v.errors.join(', '));
    // 보유 중이면 막지 않는다: 멈춰 있으면 팔지 못한다
    const cap = this.config.budgetMode === 'total' || this.state.position ? '' : orderCapError(this.config.params, this.config.safety.maxOrderKrw, '1회 최대 주문금액');
    if (cap) throw new Error(cap);
    const held = this.state.position;
    if (held && held.market && held.market !== this.config.market) {
      throw new Error(`${held.market} 보유 포지션이 남아 있습니다. 해당 마켓으로 돌아가 매도한 뒤 다른 마켓으로 시작하세요`);
    }
    await this.orderLock(() => this.resolvePending());
    this.state.error = null;
    this.exitOnlyLogged = false;
    this.buyPausedUntil = 0;
    this.sellPausedUntil = 0;
    this.lateRetries = 0;
    this.skipKey = '';
    try {
      const chance = await this.broker.getChance(this.config.market);
      if (chance.bidFee > 0) this.feeRate = chance.bidFee;
      this.feeChecked = true;
    } catch (e) {
      this.log('warn', `수수료 정보 조회 실패, 기본값 ${FEE_RATE * 100}% 사용: ${e.message}`);
    }
    if (this.autoNext) {
      try {
        this.planTotal(await this.broker.getBalance(), this.feeRate); // 화면·로그의 예상 금액. 못 받아도 첫 매수 때 다시 조회한다
      } catch (e) {
        // 첫 매수 때 다시 조회한다
      }
    }
    await this.refreshCandles();
    if (!daysFresh(this.days, this.now()) || !barsFresh(this.bars, this.now())) {
      this.log('warn', '봉 데이터가 부족하거나 오래됨 — 새로 받을 때까지 사지 않습니다');
    }
    this.state.buyBlock = '';
    this.syncReinvest();
    await this.checkHeld();
    await this.checkLedger();
    this.rollDaily();
    // [시작]을 누른 뒤 처음 마감되는 15분봉부터 산다
    this.state.cycle.lastBar = Math.max(this.state.cycle.lastBar, lastBarStart(pressedAt));
    this.state.running = true;
    this.state.lastBeat = this.now();
    this.orderErrors = 0;
    this.scheduleNext();
    const { rule } = this;
    const { position, cycle } = this.state;
    const p = position && cycle.unit > 0 ? { ...this.params, budgetKrw: cycle.budget } : this.params; // 보유 중이면 살 때 고정한 돈
    const pt = paramsText(rule === CYCLE_RULE ? p : { ...p, stopPct: undefined, ...(rule === BREAKOUT_RULE ? {} : { trailPct: undefined }) });
    this.log('info', `봇 시작 · ${rule !== CYCLE_RULE ? '옛 규칙 보유분' : STRATEGIES[this.config.strategyId].name}${pt ? ` · ${pt}` : ''}`);
    this.setStatus();
    await this.evaluate('start');
  }

  stop(reason = '봇 정지', kind = 'info') {
    if (!this.state.running && kind !== 'error') return;
    this.state.running = false;
    if (kind === 'error') this.state.error = reason;
    this.log(kind, reason);
    this.setStatus();
  }

  // 1초마다 호출. 캔들 마감 판정은 매번 현재 시각으로 다시 계산한다
  async heartbeat({ force = false } = {}) {
    if (!this.state.running) return;
    const now = this.now();
    const lastBeat = this.state.lastBeat;
    if (lastBeat && now - lastBeat > GAP_MS) {
      this.log('warn', `중단 구간 ${formatKst(lastBeat, 'hm')}~${formatKst(now, 'hm')} (놓친 신호는 소급 체결하지 않음)`);
      force = true;
    }
    this.state.lastBeat = now;
    this.rollDaily();
    await this.recheckPending();
    if (!this.state.running) return;
    // 시세가 뜸하거나 봉 조회가 실패해도 60분이 됐거나 손절선·매도선에 닿은 뒤거나 이탈 신호 중이면 판다
    // 1초 안에 잇따라 온 시세(onPrice가 건너뜀)나 주문하는 사이 온 시세도 여기서 본다: 거래가 뜸한 종목은 다음 시세가 한참 뒤에 올 수 있다
    // 봉을 새로 받을 차례면 받은 뒤에 판단한다(못 받거나 늦으면 다음 주기에 여기서 본다)
    const due = force || (this.nextEvalAt && now >= this.nextEvalAt);
    const missed = !(due && !this.refreshing) && this.getPrice(this.config.market) !== this.evalPrice;
    if (missed || (this.buyRetry && now >= this.buyPausedUntil) || ((this.cutDue || this.state.cycle.trailAt > 0 || this.exitDue) && now >= this.sellPausedUntil)) await this.evaluate('beat');
    if (!this.state.running) return;
    if (due) {
      // 요청 줄에서 봉을 기다리는 중이면 다시 요청하지 않는다. 가격 판정은 그대로 동작
      if (this.refreshing) return;
      this.refreshing = true;
      try {
        await this.refreshCandles();
      } catch (e) {
        this.handleDataError(e);
        return;
      } finally {
        this.refreshing = false;
      }
      if (!this.state.running) return;
      this.scheduleNext();
      await this.evaluate('candle');
      await this.checkLedger();
    }
  }

  handleDataError(e) {
    if (e && e.status === 418) {
      this.stop('업비트가 요청을 일시 차단했습니다. 잠시 후 다시 시작하세요', 'error');
      this.onDataError(e);
      return;
    }
    // 429는 이 슬롯만 30초 뒤 다시(요청 줄 전체는 클라이언트가 이미 함께 쉰다)
    const wait = e && e.status === 429 ? 30000 : 10000;
    this.log('warn', `캔들 조회 실패, ${wait / 1000}초 후 재시도: ${e?.message || e}`);
    this.nextEvalAt = this.now() + wait;
    this.onDataError(e);
  }

  // 가격 수신마다 호출(최대 초당 1회 평가)
  onPrice() {
    if (!this.state.running) return;
    const now = this.now();
    if (now - this.lastPriceEval < PRICE_THROTTLE_MS) return;
    this.lastPriceEval = now;
    this.evaluate('price').catch((e) => this.log('error', `평가 오류: ${e.message}`));
  }

  /** 실거래로 시작할 때 업비트 잔고가 기록보다 적으면 알린다(매도는 실제 잔고만큼만 나간다) */
  async checkHeld() {
    const pos = this.state.position;
    if (!pos || pos.dryRun || this.broker.kind !== 'live') return;
    try {
      const bal = await this.broker.getBalance();
      const c = bal.coins[coinOf(pos.market || this.config.market)];
      const have = (c?.qty || 0) + (c?.locked || 0);
      if (have < pos.qty * 0.999) this.log('warn', `업비트 잔고(${have})가 봇 기록(${pos.qty})보다 적습니다 — 실제 잔고만큼만 매도합니다`);
    } catch (e) {
      // 잔고 확인 실패는 매도 때 다시 확인한다
    }
  }

  /** 기록이 맞지 않을 때: 새 매수만 멈추고 화면에 알린다. 매도는 계속한다 */
  blockBuys(reason) {
    if (this.state.buyBlock) return;
    this.state.buyBlock = reason;
    this.log('error', `${reason} — 새 매수를 멈췄습니다(매도는 계속). 확인한 뒤 정지했다 다시 시작하세요`);
    this.setStatus();
  }

  /** 실거래: 봇 기록의 수량이 서버 장부와 같은지. 확인할 수 없으면(체결 처리 중 등) 그냥 둔다 */
  async checkLedger() {
    const pos = this.state.position;
    if (!pos || this.state.buyBlock || !this.broker.ledgerQty) return;
    let qty = null;
    try {
      qty = await this.broker.ledgerQty(pos.market || this.config.market, !!pos.dryRun);
    } catch (e) {
      return; // 다음 확인 때 다시 본다
    }
    if (qty == null || this.state.position !== pos || this.state.pendingOrder) return;
    if (Math.abs(qty - pos.qty) > qtyTolerance(pos.qty)) this.blockBuys(`서버 장부의 보유 수량(${qty})이 봇 기록(${pos.qty})과 다릅니다`);
  }

  async evaluate(trigger) {
    if (!this.state.running || this.busy) return null;
    this.busy = true;
    try {
      if (this.now() >= this.buyPausedUntil) this.buyRetry = false;
      this.noteFull(this.now());
      const price = this.getPrice(this.config.market);
      this.evalPrice = price;
      const result = evaluate(this.config.strategyId, {
        days: this.days,
        bars: this.bars,
        price,
        now: this.now(),
        position: this.state.position,
        cycle: this.state.cycle,
        signal: this.state.signal,
        params: this.params,
        maxOrderKrw: this.maxOrderKrw,
        feeRate: this.feeRate
      });
      this.lastResult = result;
      this.noteTrail(result);
      this.applySignal(result);
      this.emit('evaluate', result);
      const now = this.now();
      if (result.indicators.wait === 'poor' && !result.indicators.auto) this.skipBuy(result.indicators.poorMsg, 'poor');
      if (result.indicators.wait === 'cap') this.skipBuy(capMsg(result.indicators), 'cap');
      if (result.action === 'buy' && (this.state.buyBlock || this.limits?.lossHalted)) {
        this.persistQuiet();
      } else if (result.action === 'buy' && this.state.exitOnly) {
        if (!this.exitOnlyLogged) {
          this.exitOnlyLogged = true;
          this.log('info', `오늘은 하루 한도로 새 매수 안 함(${result.reason})`, { price });
        }
        this.persistQuiet();
      } else if (result.action === 'buy' && now >= this.buyPausedUntil && !this.state.pendingOrder) {
        // 신호는 따로 남기지 않는다(체결 한 줄만)
        await this.executeBuy(result.reason, price, { krw: result.amount, bar: result.bar, expect: this.state.position });
      } else if (result.action === 'sell' && now >= this.sellPausedUntil) {
        // 신호 중이면 익절로 팔다 실패해도 이탈 매도 실패로, 60분이 지났으면 시간 손절 실패로 알린다
        // 손절선이나 매도선에 닿아 파는 것은 그 이름으로 알린다
        const must = result.kind === 'stop' || result.kind === 'trail' ? result.kind : result.indicators.ready && result.signal.on ? 'exit' : result.indicators.cutDue ? 'cut' : '';
        if (!(must === 'exit' ? this.state.signal.exitFail : must && this.state.cycle.cutFail)) this.log('signal', `매도 신호: ${result.reason}`, { price });
        const r = await this.executeSell(result.reason, price, { expect: this.state.position, kind: result.kind });
        if (must && !r.ok) this.noteSellFail(must, price);
      } else {
        this.persistQuiet();
      }
      return result;
    } finally {
      this.busy = false;
    }
  }

  /**
   * 손절선·매도선에 닿았으면 그 시각을 적는다: 매도가 실패하거나 일부만 팔린 뒤 값이 되올라도 다 팔 때까지 판다
   * 신고가 돌파 보유분은 고점도 올린다(내려가지 않는다)
   */
  noteTrail({ kind, indicators: i }) {
    const { position, cycle } = this.state;
    if (!position) return;
    if (cycle.rule === BREAKOUT_RULE && i.high > (cycle.high || 0)) cycle.high = i.high;
    if ((kind === 'stop' || kind === 'trail') && !(cycle.trailAt > 0)) cycle.trailAt = this.now();
  }

  /**
   * 이탈 신호의 확정 상태를 저장하고, 바뀌었으면 하루 봉 하나에 한 번만 알린다
   * 새 하루 봉이 확인되지 않았으면 미룬다(그사이 바뀌었을 수 있다). 발생은 로그에만 남고 카톡은 매도 결과·해제만 간다(notify-format.js)
   * 알리기 전에 디스크에 적어 두어 다시 켜도 겹치지 않는다. 꺼진 사이 바뀌었으면 켠 뒤 지금 상태를 한 번 알린다
   */
  applySignal({ signal, indicators: i }) {
    if (!signal) return;
    if (signal !== this.state.signal) {
      signal = { ...signal, market: this.config.market };
      this.state.signal = signal;
    }
    if (!i.ready || signal.on === signal.notifiedOn || signal.day === signal.notifiedDay) return;
    const pos = this.state.position;
    this.state.signal = { ...signal, notifiedOn: signal.on, notifiedDay: signal.day };
    this.saveNow();
    const price = this.getPrice(this.config.market);
    const msg = !signal.on ? '이탈 신호 해제 — 다시 사기 시작합니다'
      : `이탈 신호 — 하루 봉이 ${signal.maDays}일 평균 아래로 마감했습니다. ${!pos ? '풀릴 때까지 새로 사지 않습니다' : this.rule === BREAKOUT_RULE ? '풀릴 때까지 새로 사지 않습니다(보유분은 고점 대비 매도선까지 그대로 둡니다)' : '보유분을 모두 팝니다'}`;
    this.notice(signal.on ? 'signal-on' : 'signal-off', signal.on ? 'warn' : 'info', msg,
      { ma: signal.ma, maDays: signal.maDays, close: signal.close, since: signal.since, day: signal.day, held: !!pos, rule: i.rule, stopPct: i.stopPct, trailPct: i.trailPct, round: i.round, steps: i.steps, done: i.done, legacy: i.legacy, halted: !!this.limits?.lossHalted, dryRun: !!pos?.dryRun, ...(pos && price > 0 ? { pnlPct: (pos.qty * price - pos.cost) / pos.cost } : {}) });
  }

  /** [2배 물타기] 쓸 돈을 다 썼으면 그 시각을 적는다. 다시 켜도 이어지게 디스크에 남긴다(부르는 쪽이 저장한다) */
  noteFull(at) {
    const { position, cycle } = this.state;
    if (position && cycle.rule === DOUBLE_RULE && !(cycle.fullAt > 0) && this.progress.done) cycle.fullAt = at;
  }

  /** 손절('stop')·고점 대비 매도('trail')·이탈 매도('exit')·시간 손절('cut') 주문이 실패했을 때(결과를 확인하는 중이면 아직 실패가 아니다). 카드에 보이고 신호나 사이클마다 한 번만 알린다 */
  noteSellFail(must, price) {
    const pos = this.state.position;
    const { signal, cycle } = this.state;
    if (!this.state.running || !pos || this.state.pendingOrder || this.now() >= this.sellPausedUntil) return;
    const told = must === 'exit' ? signal.failTold : cycle.cutTold;
    if (must === 'exit') this.state.signal = { ...signal, exitFail: true, failTold: true };
    else this.state.cycle = { ...cycle, cutFail: true, cutTold: true };
    this.saveNow();
    if (told) return;
    const name = { stop: STOP_REASON, trail: TRAIL_REASON, exit: EXIT_REASON, cut: CUT_REASON }[must];
    this.notice(`${must}-fail`, 'warn', `${name}에 실패했습니다 — 다시 시도합니다`, { ...(must === 'exit' ? { day: signal.day } : {}), pnlPct: (pos.qty * price - pos.cost) / pos.cost, dryRun: !!pos.dryRun });
  }

  /** 알림으로도 보낼 일. 로그 한 줄에 notice(종류)와 값을 담는다: 'signal-on' | 'signal-off' | 'stop' | 'stop-fail' | 'trail' | 'trail-fail' | 'exit' | 'exit-fail' | 'cut' | 'cut-fail' | 'take-profit' | 'splits-done' */
  notice(type, kind, msg, extra = {}) {
    return this.log(kind, msg, { notice: type, cycle: this.state.cycle.no, ...extra });
  }

  // 매수는 청산(매도) 1회분을 남겨 두고 허용한다(reserve=1). 매도는 한도 때문에 막지 않는다
  checkDailyLimit(reserve = 0, addTo = false) {
    this.rollDaily();
    if (this.limits) {
      // v2: 계좌 전체 합산 한도. 거부해도 스스로 멈추지 않고 매니저가 슬롯들을 정리한다
      const r = this.limits.canBuy({ addTo });
      if (!r.ok) {
        this.log('warn', `계좌 일일 한도로 매수 건너뜀 — ${r.reason}`);
        this.onHaltRequest(r.reason);
        return false;
      }
      return true;
    }
    const max = this.config.safety.dailyMaxOrders;
    if (max > 0 && this.state.dailyCount.count + reserve >= max) {
      this.stop(`일일 최대 주문 횟수(${max}회) 도달 — 봇 자동 정지`, 'warn');
      return false;
    }
    return true;
  }

  /** 주문 오류 처리. 결과를 모르는 주문(unconfirmed)은 pendingOrder를 남겨 다음 시작 때 확인한다 */
  onOrderError(e, side = 'buy') {
    if (e.code !== 'unconfirmed') this.state.pendingOrder = null;
    if (side === 'buy' && SOFT_BUY_ERRORS.has(e.code)) {
      this.skipBuy(`매수하지 않음: ${e.message}`, e.code);
      this.setStatus();
      return;
    }
    this.orderErrors += 1;
    if (side === 'buy') this.buyPausedUntil = this.now() + BUY_RETRY_MS;
    else this.sellPausedUntil = this.now() + Math.min(SELL_RETRY_MAX_MS, SELL_RETRY_MS * 2 ** (this.orderErrors - 1));
    // 오래 이어지면 알림이 쏟아지지 않게 10번에 한 번만 남긴다
    if (this.orderErrors <= 3 || this.orderErrors % 10 === 0) this.log('error', `주문 실패${this.orderErrors > 3 ? `(${this.orderErrors}번째)` : ''}: ${e.message}`);
    // 들고 있는 코인이 있으면 멈추지 않는다: 멈추면 팔지 못한다
    const holding = !!this.state.position;
    if (e.code === 'unconfirmed') {
      if (this.state.pendingOrder && e.uuid) this.state.pendingOrder.uuid = e.uuid;
      if (this.state.running) {
        this.pendingCheckAt = this.now() + PENDING_SETTLE_MS;
        this.sellPausedUntil = this.pendingCheckAt;
        this.log('warn', '주문 결과를 확인하는 동안 사고팔지 않습니다(30초 뒤 다시 확인)');
        this.setStatus();
        return;
      }
      this.stop('체결 확인 실패로 봇을 일시정지했습니다 — 다시 시작하면 업비트에서 결과를 확인합니다', 'error');
    } else if (this.orderErrors >= 3 && !holding) {
      this.stop('주문 실패가 3회 이어져 봇을 정지했습니다', 'error');
    } else {
      if (this.orderErrors >= 3 && side === 'buy') this.buyPausedUntil = this.now() + BUY_PAUSE_MS;
      this.setStatus();
    }
  }

  /** 이번 봉은 건너뛴다(세지 않음). 같은 까닭(key)이 이어지면 로그는 한 번만 */
  skipBuy(msg, key) {
    if (this.skipKey === key) return;
    this.skipKey = key;
    this.log('warn', `${msg} · 풀릴 때까지 새 매수를 건너뜁니다`);
  }

  /** 주문이 거래소에 닿지 않은 것이 확실한 실패: 봉을 쓰지 않고 30초 뒤 다시 본다. 봉이 늦거나(5분) 조건이 바뀌면 사지 않는다 */
  retryBuy(msg, key) {
    this.buyPausedUntil = this.now() + BUY_RETRY_MS;
    this.buyRetry = true;
    if (this.skipKey !== key) this.log('warn', `${msg} · 이 봉이 마감된 지 5분 안이면 30초마다 다시 시도합니다`);
    this.skipKey = key;
    this.setStatus();
  }

  /** 이 사이클에 이미 쓴 돈에 이번 주문을 더해도 한도 안인지(수수료 포함) */
  budgetError(krw, params = this.params) {
    const { budget, spent } = cycleProgress({ position: this.state.position, cycle: this.state.cycle, params, feeRate: this.feeRate });
    return spent + krw * (1 + this.feeRate) > budget + 1e-6 ? `이 종목 한도 ${won(budget)}을 넘습니다(이미 ${won(spent)})` : '';
  }

  /** 실행 중 결과를 놓친 주문을 30초마다 다시 확인한다. 줄을 서므로 보내는 중인 주문은 건드리지 않는다 */
  async recheckPending() {
    if (!this.pendingCheckAt || this.now() < this.pendingCheckAt) return;
    this.pendingCheckAt = this.now() + PENDING_SETTLE_MS;
    await this.orderLock(async () => {
      try {
        if (this.state.running) await this.resolvePending();
      } catch (e) {
        this.sellPausedUntil = Math.max(this.sellPausedUntil, this.now() + SELL_RETRY_MS);
        return;
      }
      if (!this.state.pendingOrder) this.pendingCheckAt = 0;
    });
  }

  /** 주문을 보내기 전에 남긴다. 저장까지 끝나야 돌아온다 */
  notePending(p) {
    this.state.pendingOrder = { market: this.config.market, at: this.now(), ...p };
    this.commit();
  }

  /**
   * 결과를 모르는 지난 주문을 확인한다. uuid가 있으면 업비트 주문 내역으로, 없으면 주문 전후 잔고 차이로 본다
   * 확인하지 못하면 throw(시작·주문을 막는다)
   */
  async resolvePending() {
    const p = this.state.pendingOrder;
    if (!p) return;
    const label = p.side === 'buy' ? '매수' : '매도';
    let fill = null;
    const r = p.uuid && this.broker.findFill ? await this.broker.findFill(p.uuid, p.market) : { state: 'unknown' };
    if (r.state !== 'unknown') {
      if (r.state === 'open') throw new Error(`지난 ${label} 주문이 아직 처리 중입니다. 잠시 뒤 다시 시작하세요`);
      fill = r.fill || null;
    } else {
      if (this.broker.kind === 'live' && this.now() - p.at < PENDING_SETTLE_MS) throw new Error(`지난 ${label} 주문 결과를 확인하는 중입니다. 30초 뒤 다시 시작하세요`);
      const bal = await this.broker.getBalance();
      const c = bal.coins[coinOf(p.market)];
      const have = (c?.qty || 0) + (c?.locked || 0);
      const diff = floor8(p.side === 'buy' ? have - p.coinBefore : p.coinBefore - have);
      if (diff * p.price >= 1) {
        if (p.side === 'buy') {
          // 잔고가 예상보다 많이 늘었으면(직접 산 코인이 섞임) 주문한 만큼만 봇 것으로 본다
          const qty = floor8(Math.min(diff, (p.krw / p.price) * 1.05));
          if (qty < diff) this.log('warn', `${p.market} 잔고가 주문한 것보다 많이 늘었습니다 — 업비트 주문 내역을 확인하세요`);
          fill = { id: 'recovered', side: 'buy', market: p.market, price: p.price, qty, krw: p.krw, fee: p.krw * this.feeRate, at: p.at };
        } else {
          const qty = floor8(Math.min(diff, this.state.position?.qty || 0));
          if (qty > 0) fill = { id: 'recovered', side: 'sell', market: p.market, price: p.price, qty, krw: qty * p.price, fee: qty * p.price * this.feeRate, at: p.at };
        }
      }
    }
    if (!fill) {
      this.state.pendingOrder = null;
      this.log('info', `지난 ${label} 주문은 체결되지 않은 것으로 확인했습니다`);
      this.commit();
    } else if (p.side === 'buy') this.applyBuy(fill, `지난 매수 주문 확인${fill.id === 'recovered' ? '(잔고 기준, 가격은 추정)' : ''}`, {}, p.at);
    else if (this.state.position) this.applySell(fill, `지난 매도 주문 확인${fill.id === 'recovered' ? '(잔고 기준, 가격은 추정)' : ''}`, { held: p.held, kind: p.kind });
    else this.state.pendingOrder = null;
  }

  /** 매수 체결 반영. at: 산 시각(나중에 확인한 주문이면 주문을 보낸 시각). 고점은 이 뒤에 시작된 봉부터, 시간 손절은 여기서부터 센다 */
  applyBuy(fill, msg, extra = {}, at = this.now()) {
    this.orderErrors = 0;
    this.skipKey = '';
    this.state.pendingOrder = null;
    this.rollDaily();
    this.state.dailyCount.count += 1;
    if (this.limits) this.limits.recordOrder('buy');
    const before = this.state.position;
    // 총자산을 모르면 정한 돈으로 본다(첫 매수를 보내기 전에 늘 정해 두므로 옛 기록에서만 온다)
    if (!before && !(this.state.cycle.unit > 0)) Object.assign(this.state.cycle, cyclePlan(this.params.known === false ? this.config.params : this.params));
    this.state.position = mergeBuy(before, fill, this.now(), fill.market || this.config.market);
    if (before && !!before.dryRun !== !!fill.dryRun) this.log('warn', 'DRY-RUN/실주문 섞임 — 업비트 잔고 확인');
    this.noteFull(at);
    const { round, steps, done, rule } = this.progress;
    if (isOneShot(rule)) {
      const { cycle, position } = this.state;
      if (!before) cycle.boughtAt = at;
      if (rule === BREAKOUT_RULE) cycle.high = Math.max(cycle.high || 0, position.avgPrice);
    }
    this.log('buy', `${fill.dryRun ? '[DRY-RUN] ' : ''}${msg}`, {
      price: fill.price, qty: fill.qty, krw: fill.krw, fee: fill.fee, avgPrice: this.state.position.avgPrice, buys: this.state.position.buys, cycle: this.state.cycle.no, ...(rule === DOUBLE_RULE ? { round, steps } : {}), rule, ...extra, dryRun: !!fill.dryRun
    });
    this.emit('fill', fill);
    const tell = done && !this.state.cycle.doneNotified;
    if (tell) this.state.cycle.doneNotified = true;
    this.saveNow();
    const cutAt = cutTime(this.state.position, this.state.cycle);
    if (tell) this.notice('splits-done', 'info', `쓸 돈을 다 썼습니다(${steps}/${steps}단계) — ${formatKst(cutAt, 'hm')}까지 익절하지 못하면 손해여도 모두 팝니다`, { round: steps, steps, cutAt, dryRun: !!fill.dryRun });
  }

  /** 체결을 반영한 상태를 바로 저장한다. 디스크 저장이 실패해도 매매는 이어 가고, 다음 저장 때 다시 쓴다 */
  saveNow() {
    this.setStatus();
    try {
      this.commit();
    } catch (e) {
      this.log('warn', `상태 저장 실패(${e.message})`);
    }
  }

  // 잔고 조회 → 주문액 계산 → 주문 → 포지션 기록 구간은 계좌 전체에서 한 줄로(orderLock) 처리한다
  async executeBuy(reason, price, opts) {
    return this.orderLock(() => this.doBuy(reason, price, opts));
  }

  async doBuy(reason, price, { krw, bar, expect = null } = {}) {
    // 주문 줄에서 기다리는 사이 정지됐거나 포지션이 바뀌었으면(수동 매수·매도 등) 사지 않는다
    if (!this.state.running) {
      this.log('info', `정지되어 대기 중이던 매수를 취소했습니다(${reason})`);
      return;
    }
    if (this.state.position !== expect || this.state.exitOnly || this.state.buyBlock || this.limits?.lossHalted || this.state.pendingOrder) return;
    // 줄에서 오래 기다렸거나 이미 쓴 봉이면 사지 않는다
    if (!(bar > this.state.cycle.lastBar) || this.now() - (bar + BAR_MS) > BAR_LATE_MS) return;
    if (!this.checkDailyLimit(1, !!expect)) return;
    // 이번 봉은 건너뛰고 다음 15분봉에 다시 본다
    const skip = (msg, key) => {
      this.state.cycle.lastBar = bar;
      this.skipBuy(msg, key);
      this.setStatus();
    };
    const auto = this.autoNext;
    const over = auto ? '' : this.budgetError(krw);
    if (over) {
      skip(over, 'budget');
      return;
    }
    let bal;
    try {
      bal = await this.broker.getBalance();
    } catch (e) {
      if (auto) this.retryBuy(`${TOTAL_UNKNOWN_MSG}(${e.message}) — 새 사이클을 시작하지 않음`, 'total');
      else this.onOrderError(e);
      return;
    }
    let params = this.params;
    if (auto) {
      const r = this.planCycle(bal);
      if (r.error) {
        skip(`${r.error} — 새 사이클을 시작하지 않음`, r.key);
        return;
      }
      params = r.params;
      krw = orderKrwOf(params.budgetKrw, this.feeRate);
    }
    // 잘라서 사지 않는다(판단 뒤 한도가 바뀌었을 때)
    const cap = this.maxOrderKrw;
    if (cap > 0 && krw > cap) {
      skip(capMsg({ order: krw, maxOrderKrw: cap }), 'cap');
      return;
    }
    // 일일 손실 한도 기준: 그날 첫 매수 시점의 KRW 잔고(v2는 계좌 단위: KRW + 봇 포지션 원가 합)
    if (this.limits) this.limits.noteBase(bal.krw);
    else if (!this.state.dailyPnl.base) this.state.dailyPnl.base = bal.krw;
    const order = calcOrderKrw({
      type: 'fixed',
      amount: krw,
      availableKrw: bal.krw,
      maxOrderKrw: this.config.safety.maxOrderKrw,
      feeRate: this.feeRate,
      allowPartial: this.allowPartial
    });
    if (!order.ok) {
      skip(order.insufficient ? `잔고 부족(필요 ${won(order.need)}, 가능 ${won(order.krw)}) — 주문하지 않음` : `${order.reason} — 주문하지 않음(가능 금액 ${won(order.krw)})`, order.insufficient ? 'cash' : 'min');
      return;
    }
    if (!this.state.running || this.state.position !== expect) {
      this.log('info', `정지되어 매수를 취소했습니다(${reason})`);
      this.persist();
      return;
    }
    let fill;
    const { lastBar } = this.state.cycle;
    try {
      fill = await this.sendBuy(order.krw, price, bal, { bar, params });
    } catch (e) {
      // 429(요청 한도)는 거래소가 주문을 받지 않은 것이다. 결과를 모르는 실패(unconfirmed)에는 status가 없어 여기로 오지 않는다
      if (e.status === 429 && e.code !== 'unconfirmed') {
        this.state.pendingOrder = null;
        this.state.cycle = { ...this.state.cycle, lastBar };
        this.retryBuy(`매수 주문이 요청 한도에 걸려 나가지 않음: ${e.message}`, 'rate');
        return;
      }
      this.onOrderError(e);
      return;
    }
    this.applyBuy(fill, `매수 체결 (${reason})`);
  }

  /**
   * 총자산으로 자동: 방금 조회한 잔고로 새 사이클에 쓸 돈을 정한다. 옛 잔고로는 정하지 않는다
   * @returns {{params?:object, error?:string, key?:string}}
   */
  planCycle(bal) {
    const params = totalParams(this.config.params, bal ? this.planTotal(bal, this.feeRate) : null);
    if (!params.known) return { error: TOTAL_UNKNOWN_MSG, key: 'total' };
    return params.plan.ok ? { params } : { error: poorMsg(params), key: 'poor' };
  }

  /** 첫 매수면 사이클의 돈을 고정하고, 쓴 15분봉과 함께 디스크에 적은 뒤에만 주문을 보낸다. bar 0 = 수동 매수, params: 새 사이클에 고정할 돈 */
  async sendBuy(krw, price, bal, { bar = 0, params = this.params } = {}) {
    const c = bal.coins[coinOf(this.config.market)];
    const cycle = this.state.cycle;
    this.state.cycle = {
      ...cycle,
      ...(this.state.position ? {} : cyclePlan(params)),
      lastBar: Math.max(cycle.lastBar, bar || lastBarStart(this.now())) // 직접 산 뒤에도 사기 전에 마감된 봉으로는 더 사지 않는다
    };
    try {
      this.notePending({ side: 'buy', krw, price, coinBefore: (c?.qty || 0) + (c?.locked || 0) });
    } catch (e) {
      this.state.cycle = cycle;
      throw new Error(`상태를 저장하지 못해 매수하지 않았습니다(${e.message})`);
    }
    return this.broker.marketBuy(this.config.market, krw, price, this.slotId ? { tag: this.slotId } : undefined);
  }

  /**
   * 지금 매수 / 추가 매수(v2.2, 수동): 현재가 시장가. 실행 중·정지 모두 가능, 주문 줄(orderLock)에서 차례를 기다린다
   * 거부해도 계좌 신규 매수 중단(onHaltRequest)을 부르지 않고(결정 T6)
   * @param {{krw:number, expectAdd?:boolean, willStart?:boolean}} o
   * 이탈 신호 중에는 사지 않는다(사자마자 팔리므로)
   *   expectAdd: 추가 매수로 열었음(그 사이 매도되었으면 취소) / willStart: 매수 뒤 매니저가 바로 시작함('감시 안 함' 경고 생략)
   * @returns {Promise<{ok:boolean, error?:string, fill?:object, position?:object}>}
   */
  async manualBuy({ krw, expectAdd = false, expectNew = false, willStart = false } = {}) {
    // 봉을 받는 동안 다른 종목의 매도를 막지 않게 주문 줄에 서기 전에 본다
    // 실행 중이고 하루 봉이 최신이면 확정된 신호를 줄 안에서 본다
    const { days } = this;
    const now = this.now();
    const known = !this.config || (this.state.running && daysFresh(days, now) && (days.length < this.maDays || !!dailyTrend(days, this.maDays)));
    const blocked = known ? '' : await this.signalBuyError();
    if (blocked) {
      this.log('warn', `수동 매수 취소 — ${blocked}`);
      return { ok: false, error: blocked };
    }
    return this.orderLock(() => this.doManualBuy({ krw, expectAdd, expectNew, willStart, day: dayStartUtc(now) }));
  }

  /** 정지 종목이거나 오전 9시 직후일 때: 하루 봉을 새로 받아 이탈 신호인지 본다. 사면 안 되는 까닭(없으면 '') */
  async signalBuyError() {
    const { market } = this.config;
    const { maDays } = this;
    let days = [];
    try {
      const raw = await this.getCandles(TREND_UNIT, market);
      days = settledDays(confirmedOnly(raw, TREND_UNIT, this.now()), raw, this.now());
    } catch (e) {
      // 아래에서 확인하지 못한 것으로 처리한다
    }
    const trend = dailyTrend(days, maDays);
    if (!daysFresh(days, this.now()) || (!trend && days.length >= maDays)) return '이탈 신호인지 확인할 하루 봉을 아직 받지 못했어요. 잠시 뒤 다시 하세요';
    return trend && !trend.up ? SIGNAL_BUY_MSG : '';
  }

  // expectNew(Review): 미보유로 대화상자를 열었는데 그 사이 자동 매수가 체결되었으면 추가 매수로 바뀌지 않게 취소(이중 매수 방지)
  async doManualBuy({ krw, expectAdd = false, expectNew = false, willStart = false, day }) {
    const reject = (error, kind = 'warn') => {
      if (this.config) this.log(kind, `수동 매수 취소 — ${error}`);
      return { ok: false, error };
    };
    if (!this.config) return { ok: false, error: '설정이 없습니다' };
    try {
      await this.resolvePending();
    } catch (e) {
      return reject(e.message);
    }
    const market = this.config.market;
    const pos = this.state.position;
    // exitOnly는 실행 중일 때만 뜻이 있다(정지 슬롯에 남은 어제 값은 start()가 다시 정함 — Review)
    if ((this.state.running && this.state.exitOnly) || this.limits?.halted) return reject('오늘은 계좌 한도로 신규 매수 중단');
    if (expectAdd && !pos) return reject('그 사이 매도되어 추가 매수를 취소했습니다', 'info');
    if (expectNew && pos) return reject('그 사이 이미 매수되어 지금 매수를 취소했습니다(추가 매수는 다시 눌러 주세요)', 'info');
    if (pos && pos.market && pos.market !== market) return reject(`${pos.market} 보유 포지션이 남아 있어 ${market}을(를) 살 수 없습니다`);
    if (this.state.buyBlock) return reject(`${this.state.buyBlock} — 새 매수를 멈춘 상태입니다`);
    if (this.limits?.lossHalted) return reject('손실 한도에 닿아 새 매수를 멈춘 상태입니다. 화면 위에서 해제한 뒤 사세요');
    // 줄에서 기다리는 사이 신호가 확정됐거나(아직 판단 전인 새 하루 봉 포함) 오전 9시가 지났으면 사지 않는다
    if (this.state.running && nextSignal(this.state.signal, this.days, this.maDays)?.on) return reject(SIGNAL_BUY_MSG);
    if (dayStartUtc(this.now()) !== day) return reject('기다리는 사이 오전 9시가 지났어요. 이탈 신호를 다시 확인해야 하니 잠시 뒤 다시 하세요');
    const auto = this.autoNext;
    if (!pos && !auto && !budgetOk(this.params)) return reject(poorMsg(this.params));
    // 5,000원보다 작아 못 팔고 있을 때는 더 사야 팔 수 있다
    if (pos && (this.state.running || willStart) && this.sellLine?.due && canSell(pos.qty, this.getPrice(market))) return reject(this.rule === CYCLE_RULE ? '손절선에 닿아 파는 중이라 더 사지 않아요' : '매도선에 닿아 파는 중이라 더 사지 않아요');
    const price = this.getPrice(market);
    if (!(price > 0)) return reject('현재가 없음');
    if (!Number.isFinite(krw) || krw <= 0) return reject('주문금액 오류');
    const min = minBudgetKrw(this.config.params);
    if (!pos && krw < orderKrwOf(min, this.feeRate)) return reject(`처음 살 때는 ${won(min)} 이상이어야 합니다(내려가서 팔 때 업비트 최소 주문보다 작아지지 않게)`);
    // 하루 주문 횟수(계좌 합산). 거부 문구만 남기고 신규 매수 중단 처리는 하지 않는다
    this.rollDaily();
    if (this.limits) {
      const r = this.limits.canBuy({ addTo: !!pos });
      if (!r.ok) return reject(`계좌 일일 한도 — ${r.reason}`);
    } else {
      const max = this.config.safety.dailyMaxOrders;
      if (max > 0 && this.state.dailyCount.count + (pos ? 1 : 0) + (pos ? 1 : 2) > max) return reject(`일일 최대 주문 횟수(${max}회)`);
    }
    if (!this.feeChecked) {
      try {
        const chance = await this.broker.getChance(market);
        if (chance.bidFee > 0) this.feeRate = chance.bidFee;
        this.feeChecked = true;
      } catch (e) {
        // 실패하면 기본 수수료로 계산(다음 수동 매수 때 다시 시도)
      }
    }
    const over = auto ? '' : this.budgetError(krw);
    if (over) return reject(over);
    let bal;
    try {
      bal = await this.broker.getBalance();
    } catch (e) {
      return reject(`잔고 조회 실패: ${e.message}`, 'error');
    }
    let params = this.params;
    if (auto) {
      const r = this.planCycle(bal);
      if (r.error) return reject(r.error);
      params = r.params;
      const more = this.budgetError(krw, params);
      if (more) return reject(more);
    }
    if (this.limits) this.limits.noteBase(bal.krw);
    else if (!this.state.dailyPnl.base) this.state.dailyPnl.base = bal.krw;
    const maxOrderKrw = this.config.safety.maxOrderKrw;
    if (maxOrderKrw > 0 && krw > maxOrderKrw) return reject(`1회 최대 주문금액 ${maxOrderKrw.toLocaleString('ko-KR')}원 초과`);
    const order = calcOrderKrw({ type: 'fixed', amount: krw, availableKrw: bal.krw, maxOrderKrw, feeRate: this.feeRate, allowPartial: false });
    if (!order.ok && order.insufficient) {
      return reject(`잔고 부족(필요 ${Math.ceil(order.need * (1 + this.feeRate)).toLocaleString('ko-KR')}원, 가능 ${Math.floor(bal.krw).toLocaleString('ko-KR')}원)`);
    }
    if (!order.ok) return reject(`${order.reason}(최소 5,000원)`);
    const count = (pos?.buys || 0) + 1;
    let fill;
    try {
      fill = await this.sendBuy(order.krw, price, bal, { params });
    } catch (e) {
      this.onOrderError(e);
      return { ok: false, error: `주문 실패: ${e.message}` };
    }
    this.applyBuy(fill, pos ? `수동 추가 매수 체결 (${count}회째)` : '수동 매수 체결', { manual: true });
    if (!this.state.running && !willStart) this.log('warn', '감시 안 함 — 이 종목을 시작해야 봇이 팔아 줍니다');
    return { ok: true, fill, position: structuredClone(this.state.position) };
  }

  async executeSell(reason, price, opts = {}) {
    return this.orderLock(() => this.doSell(reason, price, opts));
  }

  /**
   * 시장가 전량 매도. 부르는 곳은 자동 매도(evaluate)와 사용자의 매도 버튼뿐이다
   * expect를 주면 그 사이 포지션이 바뀐 신호는 버린다. kind: 'stop'(손절) | 'trail'(고점 대비 매도) | 'take'(익절) | 'exit'(이탈 매도) | 'cut'(시간 손절) | 'manual'
   * @returns {Promise<{ok:boolean, error?:string}>}
   */
  async doSell(reason, price, { expect, kind = 'manual' } = {}) {
    const pos = this.state.position;
    if (!pos || (expect !== undefined && pos !== expect)) return { ok: false, error: '그 사이 보유분이 바뀌어 팔지 않았습니다' };
    // 줄이나 응답을 기다리는 사이 정지했거나, 하루 봉이 새로 마감돼 신호가 확정된 것이 아니게 됐으면 봇은 팔지 않는다
    const dropped = () => kind !== 'manual' && (!this.state.running || (kind === 'exit' && !(this.state.signal?.on && daysFresh(this.days, this.now()))));
    if (dropped()) return { ok: false, error: '그 사이 정지했거나 신호가 바뀌어 팔지 않았습니다' };
    try {
      await this.resolvePending();
    } catch (e) {
      this.log('warn', e.message);
      this.sellPausedUntil = this.now() + SELL_RETRY_MS;
      return { ok: false, error: e.message };
    }
    if (this.state.position !== pos) return { ok: false, error: '그 사이 보유분이 바뀌어 팔지 않았습니다' };
    const market = pos.market || this.config.market;
    if (!(price > 0)) {
      // 현재가가 없으면 '잔량 소액'으로 오판하지 않도록 보류한다
      this.log('warn', `현재가가 없어 매도를 보류합니다(${reason})`);
      this.persist();
      return { ok: false, error: '현재가가 없어 팔 수 없습니다' };
    }
    if (!canSell(pos.qty, price)) {
      this.log('warn', `${TOO_SMALL_MSG}(기록은 그대로 둡니다)`, { price, qty: pos.qty });
      return { ok: false, error: TOO_SMALL_MSG };
    }
    let qty = pos.qty;
    let held = pos.qty; // 실제로 있는 수량(봇 기록을 넘지 않음)
    let coin = null;
    if (!pos.dryRun) {
      try {
        const bal = await this.broker.getBalance();
        coin = bal.coins[coinOf(market)] || { qty: 0 };
      } catch (e) {
        this.onOrderError(e, 'sell');
        return { ok: false, error: e.message };
      }
      // 봇이 산 수량과 실제 잔고 중 작은 값만 매도
      qty = floor8(Math.min(qty, coin.qty || 0));
      held = floor8(Math.min(pos.qty, (coin.qty || 0) + (coin.locked || 0)));
    }
    if (this.state.running && (isOneShot(this.rule) || this.state.signal?.on || this.cutDue) && !canSell(qty, price) && canSell(held, price)) {
      // 눌림목·신고가 돌파 보유분과, 이탈 신호 중이거나 시간 손절 때의 옛 보유분은(익절·직접 매도로 팔 때도) 다른 주문에 묶여 있어도 멈추지 않는다. 멈추면 풀린 뒤에도 팔지 못한다
      const msg = '팔 코인이 업비트의 다른 주문에 묶여 있습니다 — 업비트에서 미체결 주문을 확인하세요';
      this.onOrderError(new Error(msg), 'sell');
      return { ok: false, error: msg };
    }
    if (!canSell(qty, price)) return { ok: false, error: this.closeUnsellable(pos, price, coin) };
    if (dropped() || this.state.position !== pos) return { ok: false, error: '그 사이 정지했거나 신호가 바뀌어 팔지 않았습니다' };
    let fill;
    try {
      if (!pos.dryRun) {
        try {
          this.notePending({ side: 'sell', market, qty, price, held, kind, coinBefore: (coin.qty || 0) + (coin.locked || 0) });
        } catch (e) {
          // 저장이 안 돼도 매도는 한다(사용자가 시켰거나 봇이 팔 때가 됐다)
          this.log('warn', `상태 저장 실패(${e.message}) — 매도는 계속합니다`);
        }
      }
      fill = await this.broker.marketSell(market, qty, price, this.slotId ? { tag: this.slotId } : undefined);
    } catch (e) {
      this.onOrderError(e, 'sell');
      if (e.code === 'over_position') await this.fitLedger(pos, market);
      return { ok: false, error: e.message };
    }
    this.applySell(fill, `매도 체결 (${reason})`, { held, kind });
    return { ok: true };
  }

  /** 서버가 '봇이 산 수량보다 많다'며 매도를 거부했을 때: 기록을 장부 수량으로 줄여 다음 시도에 팔리게 한다(그대로 두면 끝없이 거부된다) */
  async fitLedger(pos, market) {
    let qty = null;
    try {
      qty = await this.broker.ledgerQty?.(market, !!pos.dryRun);
    } catch (e) {
      return; // 다음 매도 때 다시 본다
    }
    if (!(qty > 0 && qty < pos.qty) || this.state.position !== pos) return;
    this.state.position = { ...pos, qty, cost: pos.cost * (qty / pos.qty) };
    this.log('warn', `서버 장부의 보유 수량(${qty})이 봇 기록(${pos.qty})보다 적어 장부에 맞췄습니다`);
    this.saveNow();
  }

  /**
   * 업비트 잔고가 봇 기록보다 적어 팔 수 없을 때: 멈추고 사람에게 알린다
   * 코인이 조금이라도 남아 있으면 기록을 지우지 않고 실제 수량으로 줄인다
   * @returns {string} 화면에 보여 줄 까닭
   */
  closeUnsellable(pos, price, coin) {
    let msg;
    if (coin?.locked > 0) {
      msg = '팔 코인이 업비트의 다른 주문에 묶여 있어 멈췄습니다 — 업비트에서 미체결 주문을 확인하세요';
    } else {
      const have = floor8(coin?.qty || 0);
      msg = '업비트 잔고가 봇 기록과 달라 멈췄습니다 — 확인 뒤 다시 시작하세요';
      if (have > 0) {
        this.state.position = { ...pos, qty: have, cost: pos.cost * (have / pos.qty) };
        this.log('warn', `업비트에 이 코인이 ${have}개만 있어 봇 기록을 맞췄습니다(직접 파셨을 수 있음). ${TOO_SMALL_MSG}`, { price });
      } else {
        this.state.position = null;
        this.finishCycle();
        this.log('warn', '업비트에 이 코인이 없어 봇 기록을 비웠습니다(직접 파셨을 수 있음)', { price });
      }
    }
    if (this.state.running) this.stop(msg, 'error');
    else this.setStatus();
    return msg;
  }

  /** 다 팔았으면 다음 사이클로. 새 사이클은 다음에 마감되는 15분봉부터 산다 */
  finishCycle() {
    const { no, lastBar } = this.state.cycle;
    this.state.cycle = { ...freshCycle(), no: no + 1, lastBar: Math.max(lastBar, lastBarStart(this.now())) };
  }

  /** 매도 체결 반영. 일부만 팔렸으면 남은 수량으로 같은 사이클을 이어 간다. held: 팔기 전 실제로 있던 수량 */
  applySell(fill, msg, { held, kind = 'manual' } = {}) {
    const pos = this.state.position;
    const { no, high = 0 } = this.state.cycle;
    this.orderErrors = 0;
    this.state.pendingOrder = null;
    this.rollDaily();
    this.state.dailyCount.count += 1;
    const net = fill.krw - fill.fee;
    const soldCost = pos.cost * Math.min(1, fill.qty / pos.qty);
    const pnl = realizedPnl({ net, cost: pos.cost, soldQty: fill.qty, boughtQty: pos.qty });
    this.state.realizedPnl += pnl;
    this.syncReinvest();
    // 시험 모드(DRY_RUN)의 가짜 손익은 더하지 않는다: 실제 주문으로 바꾸면 그만큼 진짜 돈을 더 쓰게 된다
    if (this.state.reinvest && !fill.dryRun && !pos.dryRun) this.state.reinvest.gain = money(this.state.reinvest.gain + pnl);
    this.state.dailyPnl.pnl += pnl;
    const left = floor8((held ?? pos.qty) - fill.qty);
    // 1원어치도 안 되는 나머지는 소수 자리 반올림으로 본다
    if (left * fill.price >= 1) this.state.position = { ...pos, qty: left, cost: pos.cost * (left / pos.qty) };
    else {
      this.state.position = null;
      this.finishCycle();
    }
    if (this.state.signal?.exitFail || (kind === 'exit' && !this.state.position)) {
      this.state.signal = { ...this.state.signal, exitFail: false, sold: kind === 'exit' && !this.state.position };
    }
    if (this.state.position && this.state.cycle.cutFail) this.state.cycle = { ...this.state.cycle, cutFail: false };
    const pnlPct = soldCost > 0 ? pnl / soldCost : 0;
    this.log('sell', `${fill.dryRun ? '[DRY-RUN] ' : ''}${msg}`, {
      price: fill.price, qty: fill.qty, krw: fill.krw, fee: fill.fee, pnl, pnlPct, part: !!this.state.position, cycle: no, stop: kind === 'stop', trail: kind === 'trail', take: kind === 'take', exit: kind === 'exit', cut: kind === 'cut', manual: !['stop', 'trail', 'take', 'exit', 'cut'].includes(kind), dryRun: !!fill.dryRun
    });
    this.emit('fill', fill);
    if (this.limits) {
      // 횟수·손실 한도는 계좌 단위. 도달 처리는 매니저가 한다
      this.limits.recordOrder('sell');
      this.limits.recordPnl(pnl, soldCost);
      this.saveNow();
    } else {
      const lim = this.config.safety.dailyLossLimit;
      const base = this.state.dailyPnl.base || pos.cost;
      if (this.state.running && lim?.on && pos.cost > 0 && this.state.dailyPnl.pnl <= -base * lim.pct / 100) this.stop(`일일 손실 한도(−${lim.pct}%) 도달 — 봇 자동 정지`, 'warn');
      else this.setStatus();
    }
    if (kind === 'stop' && !this.state.position) this.notice('stop', 'info', `${STOP_REASON} · ${no}번째 사이클 끝 — 다시 눌렸다 1일 평균을 넘으면 삽니다`, { cycle: no, pnl, pnlPct, stopPct: this.config.params.stopPct, halted: !!this.limits?.lossHalted, dryRun: !!fill.dryRun });
    if (kind === 'trail' && !this.state.position) this.notice('trail', 'info', `${TRAIL_REASON} · ${no}번째 사이클 끝 — 눌렸다 1일 평균을 넘으면 다시 삽니다`, { cycle: no, pnl, pnlPct, high, trailPct: this.config.params.trailPct, halted: !!this.limits?.lossHalted, dryRun: !!fill.dryRun });
    if (kind === 'take' && !this.state.position) this.notice('take-profit', 'info', `익절 · ${no}번째 사이클 끝`, { cycle: no, pnl, pnlPct, dryRun: !!fill.dryRun });
    if (kind === 'cut' && !this.state.position) this.notice('cut', 'info', `시간 손절 · ${no}번째 사이클 끝 — 돈을 다 쓰고 ${CUT_MS / 60000}분 안에 익절하지 못했습니다`, { cycle: no, pnl, pnlPct, halted: !!this.limits?.lossHalted, dryRun: !!fill.dryRun });
    if (kind === 'exit' && !this.state.position) this.notice('exit', 'info', `이탈 매도 · ${no}번째 사이클 끝 — 신호가 풀리면 다시 삽니다`, { cycle: no, pnl, pnlPct, halted: !!this.limits?.lossHalted, dryRun: !!fill.dryRun });
  }

  // 긴급 정지: 봇 정지 + (실거래) 미체결 주문 취소. 보유분은 자동 매도하지 않는다
  async emergencyStop() {
    this.state.running = false;
    this.log('warn', '모두 정지 — 봇을 멈췄습니다');
    if (this.broker.kind === 'live' && this.config) {
      try {
        const n = await this.broker.cancelAll(this.config.market);
        this.log('info', `미체결 주문 ${n}건 취소 요청`);
      } catch (e) {
        this.log('error', `미체결 주문 취소 실패: ${e.message}`);
      }
    }
    this.setStatus();
  }

  /**
   * "보유분 시장가 매도" 버튼(봇 정지 상태에서도 가능)
   * @returns {Promise<{ok:boolean, error?:string}>}
   */
  async sellPosition() {
    if (!this.state.position) return { ok: false, error: '보유분이 없습니다' };
    if (this.busy) return { ok: false, error: '주문을 처리하는 중입니다. 잠시 뒤 다시 누르세요' };
    this.busy = true;
    try {
      const market = this.state.position.market || this.config.market;
      const r = await this.executeSell('수동 매도', this.getPrice(market), { kind: 'manual' });
      // 이탈 신호 중이면 켜 둔 채 기다렸다가 풀리면 새 사이클을 시작한다. 신호가 없으면 바로 다시 사지 않게 멈춘다
      if (r.ok && this.state.running && !this.state.position) {
        if (this.state.signal?.on) this.log('info', '이탈 신호가 풀릴 때까지 기다렸다가 새 사이클을 시작합니다');
        else this.stop('직접 팔아서 이 종목을 멈췄어요 — 다시 시작하면 눌렸다 1일 평균을 넘을 때 새로 사요');
      }
      return r;
    } finally {
      this.busy = false;
    }
  }

  resetPosition() {
    this.state = { ...freshBotState() };
    this.setStatus();
  }
}
