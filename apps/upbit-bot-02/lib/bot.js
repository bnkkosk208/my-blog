// BotEngine: 스케줄, 안전장치, 신호→주문, 이벤트 발행. 브로커 종류를 모른다
// 단계·횟수·마지막 매수가는 체결이 확인된 뒤에만 바꾸고, 주문을 보내기 전에 pendingOrder를 저장해 재시작 때 이어서 확인한다
import { evaluate, validateParams, STRATEGIES, strategyUnits, TREND_UNIT, GAP_UNIT, dailyTrend, daysFresh, hoursFresh, hybridParts, hasParts, swingOf, partsMatch, orderCapError, reinvestedParams, reinvestGain } from './strategies.js';
import { kstDateKey, formatKst, confirmedOnly, settledDays, nextCloseTime } from './candles.js';
import { calcOrderKrw, canSell, realizedPnl, floor8, money, FEE_RATE, MIN_ORDER_KRW } from './market-rules.js';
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
    memo: {},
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
 * 매수 체결을 포지션에 합친다(순수 함수, v2.2). 자동 매수·수동 매수·추가 매수가 같이 쓴다
 * 평균가는 수수료를 뺀 체결가 가중 평균(기존 정의와 같음), 원가(cost)는 KRW 차감액(체결액+수수료) 합계
 * DRY-RUN 체결과 실주문 체결이 섞이면 dryRun=false(실주문 쪽)로 둔다 — 호출하는 쪽이 경고를 남긴다
 */
export function mergeBuy(pos, fill, now, market) {
  const cost = fill.krw + fill.fee;
  if (!pos) {
    return { market, qty: fill.qty, avgPrice: fill.price, enteredAt: now, cost, dryRun: !!fill.dryRun, buys: 1, lastBuy: fill.price, stage: 1 };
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
    buys: (pos.buys || 1) + 1,
    lastBuy: fill.price
  };
}

/** 추세 + 단타의 매수 체결: 산 몫(leg)과 전체에 함께 더한다(순수 함수) */
export function mergeBuyPart(pos, fill, now, market, leg) {
  const { stage, lastBuy, ...all } = mergeBuy(pos, fill, now, market);
  const parts = { core: pos?.core || null, swing: pos?.swing || null };
  parts[leg] = mergeBuy(parts[leg], fill, now, market);
  return { ...all, ...parts };
}

const lessQty = (p, sold) => {
  const qty = floor8(p.qty - sold);
  return qty > 0 ? { ...p, qty, cost: p.cost * (qty / p.qty) } : null;
};

/**
 * 추세 + 단타의 매도 체결(순수 함수): 단타 몫부터 줄이고, 모자라는 만큼만 추세 몫에서 뺀다
 * 남은 단타 몫이 최소 주문보다 작으면 따로 팔 수 없으므로 추세 몫에 합친다(수량 합은 그대로)
 * @returns {{position:object|null, soldCost:number}}
 */
export function reduceParts(pos, sold, price) {
  let swing = pos.swing || null;
  let core = pos.core || null;
  const fromSwing = Math.min(sold, swing?.qty || 0);
  if (fromSwing > 0) swing = lessQty(swing, fromSwing);
  const fromCore = Math.max(0, floor8(sold - fromSwing));
  if (fromCore > 0 && core) core = lessQty(core, fromCore);
  const qty = floor8(pos.qty - sold);
  const left = (swing?.cost || 0) + (core?.cost || 0);
  const soldCost = pos.cost - left;
  if (!(qty > 0) || !canSell(qty, price)) return { position: null, soldCost };
  if (swing && core && !canSell(swing.qty, price)) {
    core = { ...core, qty: floor8(core.qty + swing.qty), cost: core.cost + swing.cost, avgPrice: (core.qty * core.avgPrice + swing.qty * swing.avgPrice) / (core.qty + swing.qty) };
    swing = null;
  }
  const legs = [core, swing].filter(Boolean);
  const legQty = legs.reduce((a, p) => a + p.qty, 0);
  return { position: { ...pos, qty, cost: left, avgPrice: legQty > 0 ? legs.reduce((a, p) => a + p.qty * p.avgPrice, 0) / legQty : pos.avgPrice, core, swing }, soldCost };
}

// 봉은 매시 정각 5초 뒤에 다시 받는다. 새 봉이 아직 없으면 간격을 늘려 가며 다시 받는다
export const CANDLE_REFRESH_DELAY_MS = 5000;
const LATE_RETRY_MS = [15000, 30000, 60000, 60000, 60000];

// 매수를 거부한 까닭이 바로 풀리지 않는 것들: 잠시 쉬었다 다시 보고, 연속 오류로 세지 않는다
const SOFT_BUY_ERRORS = new Set(['over_max_order', 'over_market_budget', 'daily_limit', 'market_not_allowed', 'insufficient_funds_bid', 'under_min_total_bid', 'under_min_total', 'switching']);
export const BUY_PAUSE_MS = 10 * 60 * 1000;
const BUY_RETRY_MS = 30 * 1000;
const SELL_RETRY_MS = 5 * 1000;
const SELL_RETRY_MAX_MS = 60 * 1000;
/** 결과를 모르는 주문은 이만큼 지난 뒤 잔고로 판단한다(아직 처리 중일 수 있어서) */
export const PENDING_SETTLE_MS = 30 * 1000;

const won = (n) => `${Math.round(n).toLocaleString('ko-KR')}원`;

// 로그용 매개변수 문장: '한도 60,000원 · 3번 나눠 · 간격 6배 · 추세 50일'
export function paramsText(params = {}) {
  const p = params || {};
  const parts = [];
  if (p.budgetKrw != null) parts.push(`한도 ${won(p.budgetKrw)}`);
  if (p.corePct != null) parts.push(`추세 몫 ${p.corePct}%`);
  if (p.splits != null) parts.push(`${p.corePct != null ? '단타 ' : ''}${p.splits}번 나눠`);
  if (p.gapMult != null) parts.push(`간격 ${p.gapMult}배`);
  if (p.maDays != null) parts.push(`추세 ${p.maDays}일`);
  return parts.join(' · ');
}

const PRICE_THROTTLE_MS = 1000;
const GAP_MS = 90 * 1000;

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
   * @param {boolean} [o.allowPartial=false] 1회분보다 잔고가 적을 때 남은 만큼 살지
   * @param {()=>{maxOrderKrw?:number, maxMarketKrw?:number}} [o.getCaps] 서버(.env) 한도. 번 돈을 더해도 이 금액까지만 쓴다
   * @param {()=>void} [o.commit] 저장을 디스크까지 바로 끝낸다. 실패(throw)하면 매수하지 않는다
   */
  constructor({ broker, mode = 'paper', getCandles, getPrice, now = () => Date.now(), state, saveState = () => {}, slotId = null, limits = null, orderLock = null, onHaltRequest = null, onDataError = null, allowPartial = false, commit = () => {}, getCaps = () => ({}) }) {
    super();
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
    this.config = null;
    this.feeRate = FEE_RATE;
    this.days = [];
    this.hours = [];
    this.lateRetries = 0;
    this.buyPausedUntil = 0;
    this.sellPausedUntil = 0;
    this.pendingCheckAt = 0; // 결과를 놓친 주문을 다시 확인할 시각
    this.nextEvalAt = null;
    this.lastPriceEval = 0;
    this.busy = false;
    this.orderErrors = 0;
    this.lastResult = null;
    this.startedHere = false; // v2.9: 이 객체에서 start()로 실행했는지(정지 감지로 기준 고점 삭제)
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
      safety: { ...DEFAULT_SAFETY, ...(cfg.safety || {}) }
    };
  }

  get running() {
    return this.state.running;
  }

  /** 지금 쓰는 매개변수: 번 돈 다시 투자를 켰으면 쓸 돈에 그동안의 손익을 더한다 */
  get params() {
    const { params, reinvest, market, strategyId, safety } = this.config;
    if (!reinvest) return params;
    const caps = this.getCaps() || {};
    const orders = [safety.maxOrderKrw, caps.maxOrderKrw].filter((x) => x > 0);
    return reinvestedParams(params, reinvestGain(this.state.reinvest, market, params), {
      maxOrderKrw: orders.length ? Math.min(...orders) : 0, maxMarketKrw: caps.maxMarketKrw || 0
    }, strategyId, this.feeRate);
  }

  /** 손익 기록을 지금 설정에 맞춘다: 껐으면 지우고, 마켓이나 정한 돈이 바뀌었으면 0부터 다시 센다 */
  syncReinvest() {
    const { reinvest, market, params } = this.config || {};
    if (!reinvest) this.state.reinvest = null;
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

  /** 저장하고 디스크까지 끝낸다. 실패하면 throw */
  commit() {
    this.persist();
    this.commitFn();
  }

  /**
   * 비어 있는 동안의 기준 고점(memo.ref)을 지운다: 사람이 멈췄다 다시 시작하면 그때 가격부터 다시 본다
   * 새로고침·서버 재시작 복원(정지 + wasRunning)은 stop()을 거치지 않으므로 기준 고점이 남아 이어진다
   */
  clearRef() {
    this.startedHere = false;
    if (swingOf(this.state.position)) return;
    const { ref, peak, ...rest } = this.state.memo || {};
    this.state.memo = rest;
  }

  setStatus() {
    // 이 프로세스에서 시작한 엔진이 stop()을 거치지 않고 멈춘 경우(매니저의 모두 정지 등)에도 기준 고점을 지운다
    if (!this.state.running && this.startedHere) this.clearRef();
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
    const lastHour = this.hours[this.hours.length - 1];
    const hourMs = 60 * 60 * 1000;
    const needHours = strategyUnits(this.config.strategyId).includes(GAP_UNIT);
    const current = (!needHours || (lastHour && lastHour.t + 2 * hourMs > now)) && daysFresh(this.days, now);
    const next = nextCloseTime(now, GAP_UNIT) + CANDLE_REFRESH_DELAY_MS;
    if (current || this.lateRetries >= LATE_RETRY_MS.length) {
      this.lateRetries = 0;
      this.nextEvalAt = next;
    } else {
      this.nextEvalAt = Math.min(next, now + LATE_RETRY_MS[this.lateRetries]);
      this.lateRetries += 1;
    }
  }

  /** 전략이 쓰는 봉(일봉, 1시간 봉)을 받아 마감이 확인된 봉만 둔다. 하나가 실패해도 받은 쪽은 쓰고 오류를 던진다 */
  async refreshCandles() {
    const market = this.config.market;
    const units = strategyUnits(this.config.strategyId);
    const got = await Promise.allSettled(units.map((u) => this.getCandles(u, market)));
    const now = this.now();
    got.forEach((r, i) => {
      if (r.status !== 'fulfilled') return;
      const unit = units[i];
      const list = confirmedOnly(r.value, unit, now);
      if (unit === TREND_UNIT) this.days = settledDays(list, r.value, now);
      else this.hours = list;
    });
    if (this.hours.length) this.state.lastCandleT = this.hours[this.hours.length - 1].t;
    const errors = got.filter((r) => r.status === 'rejected').map((r) => r.reason);
    if (errors.length) throw errors.find((e) => e?.status === 418) || errors[0];
  }

  /** 지금 받아 둔 일봉으로 본 추세: 'up' | 'down' | null(모름) */
  trendNow() {
    const t = dailyTrend(this.days, this.config.params.maDays);
    return t && daysFresh(this.days, this.now()) ? (t.up ? 'up' : 'down') : null;
  }

  async start() {
    if (!this.config) throw new Error('설정이 없습니다');
    if (this.state.running) return;
    const v = validateParams(this.config.strategyId, this.config.params);
    if (!v.ok) throw new Error(v.errors.join(', '));
    const cap = orderCapError(this.config.strategyId, this.config.params, this.config.safety.maxOrderKrw, '1회 최대 주문금액');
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
    try {
      const chance = await this.broker.getChance(this.config.market);
      if (chance.bidFee > 0) this.feeRate = chance.bidFee;
      this.feeChecked = true;
    } catch (e) {
      this.log('warn', `수수료 정보 조회 실패, 기본값 ${FEE_RATE * 100}% 사용: ${e.message}`);
    }
    await this.refreshCandles();
    const needHours = strategyUnits(this.config.strategyId).includes(GAP_UNIT);
    if (!this.trendNow() || (needHours && !hoursFresh(this.hours, this.now()))) {
      this.log('warn', '봉 데이터가 부족하거나 오래됨 — 새로 받을 때까지 사지 않습니다');
    }
    this.state.buyBlock = '';
    this.syncReinvest();
    await this.checkHeld();
    await this.checkLedger();
    this.rollDaily();
    this.state.running = true;
    this.startedHere = true;
    this.state.lastBeat = this.now();
    this.orderErrors = 0;
    this.scheduleNext();
    const pt = paramsText(this.params);
    this.log('info', `봇 시작 · ${STRATEGIES[this.config.strategyId].name}${pt ? ` · ${pt}` : ''}`);
    this.setStatus();
    await this.evaluate('start');
  }

  stop(reason = '봇 정지', kind = 'info') {
    if (!this.state.running && kind !== 'error') return;
    this.state.running = false;
    this.clearRef();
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
    if (force || (this.nextEvalAt && now >= this.nextEvalAt)) {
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

  get hybrid() {
    return this.config?.strategyId === 'hybrid';
  }

  /** 기록이 맞지 않을 때: 새 매수만 멈추고 화면에 알린다. 매도는 계속한다 */
  blockBuys(reason) {
    if (this.state.buyBlock) return;
    this.state.buyBlock = reason;
    this.log('error', `${reason} — 새 매수를 멈췄습니다(매도는 계속). 확인한 뒤 정지했다 다시 시작하세요`);
    this.setStatus();
  }

  /** 추세 + 단타 실거래: 봇 기록의 수량이 서버 장부와 같은지. 확인할 수 없으면(체결 처리 중 등) 그냥 둔다 */
  async checkLedger() {
    const pos = this.state.position;
    if (!this.hybrid || !pos || this.state.buyBlock || !this.broker.ledgerQty) return;
    let qty = null;
    try {
      qty = await this.broker.ledgerQty(pos.market || this.config.market, !!pos.dryRun);
    } catch (e) {
      return; // 다음 확인 때 다시 본다
    }
    if (qty == null || this.state.position !== pos || this.state.pendingOrder) return;
    if (Math.abs(qty - pos.qty) > 5e-8) this.blockBuys(`서버 장부의 보유 수량(${qty})이 봇 기록(${pos.qty})과 다릅니다`);
  }

  async evaluate(trigger) {
    if (!this.state.running || this.busy) return null;
    this.busy = true;
    try {
      const price = this.getPrice(this.config.market);
      const result = evaluate(this.config.strategyId, {
        days: this.days,
        hours: this.hours,
        price,
        now: this.now(),
        position: this.state.position,
        memo: this.state.memo,
        params: this.params,
        feeRate: this.feeRate
      });
      this.state.memo = result.memo;
      this.lastResult = result;
      this.emit('evaluate', result);
      if (this.hybrid && !partsMatch(this.state.position)) this.blockBuys('추세 몫과 단타 몫의 합이 보유 수량과 다릅니다');
      const now = this.now();
      if (result.action === 'buy' && this.state.buyBlock) {
        this.persist();
      } else if (result.action === 'buy' && this.state.exitOnly) {
        if (!this.exitOnlyLogged) {
          this.exitOnlyLogged = true;
          this.log('info', `오늘은 하루 한도로 새 매수 안 함(${result.reason})`, { price });
        }
        this.persist();
      } else if (result.action === 'buy' && now >= this.buyPausedUntil && !this.state.pendingOrder) {
        this.log('signal', `매수 신호: ${result.reason}`, { price });
        await this.executeBuy(result.reason, price, { krw: this.fitSwing(result.amount, result.leg), expect: this.state.position, leg: result.leg });
      } else if (result.action === 'sell' && now >= this.sellPausedUntil) {
        this.log('signal', `매도 신호: ${result.reason}`, { price });
        await this.executeSell(result.reason, price, { ratio: result.ratio, expect: this.state.position, leg: result.leg });
      } else {
        this.persist();
      }
      return result;
    } finally {
      this.busy = false;
    }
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
      this.pauseBuy(`매수하지 않음: ${e.message}`);
      return;
    }
    this.orderErrors += 1;
    if (side === 'buy') this.buyPausedUntil = this.now() + BUY_RETRY_MS;
    else this.sellPausedUntil = this.now() + Math.min(SELL_RETRY_MAX_MS, SELL_RETRY_MS * 2 ** (this.orderErrors - 1));
    // 오래 이어지면 알림이 쏟아지지 않게 10번에 한 번만 남긴다
    if (this.orderErrors <= 3 || this.orderErrors % 10 === 0) this.log('error', `주문 실패${this.orderErrors > 3 ? `(${this.orderErrors}번째)` : ''}: ${e.message}`);
    // 들고 있는 코인이 있으면 멈추지 않는다: 멈추면 추세가 꺾여도 팔지 못한다
    const holding = !!this.state.position;
    if (e.code === 'unconfirmed') {
      if (this.state.pendingOrder && e.uuid) this.state.pendingOrder.uuid = e.uuid;
      if (holding && this.state.running) {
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

  pauseBuy(msg) {
    this.buyPausedUntil = this.now() + BUY_PAUSE_MS;
    this.log('warn', `${msg} · 10분 뒤 다시 봅니다`);
    this.setStatus();
  }

  /** 이 종목에 이미 쓴 돈에 이번 주문을 더해도 한도 안인지(수수료 포함) */
  budgetError(krw, leg = null) {
    const params = this.params;
    const budget = params.budgetKrw;
    const used = this.state.position?.cost || 0;
    const spend = krw * (1 + this.feeRate);
    if (used + spend > budget + 1e-6) return `이 종목 한도 ${won(budget)}을 넘습니다(이미 ${won(used)})`;
    if (!this.hybrid || !leg) return '';
    const part = hybridParts(params)[leg].budgetKrw;
    const partUsed = this.state.position?.[leg]?.cost || 0;
    return partUsed + spend <= part + 1e-6 ? '' : `${leg === 'core' ? '추세' : '단타'} 몫 한도 ${won(part)}을 넘습니다(이미 ${won(partUsed)})`;
  }

  /**
   * 추세 몫을 든 채 잃으면 줄어든 쓸 돈에 단타 1회분이 다 들어가지 않는다. 그때는 남은 돈만큼만 산다(아니면 추세가 끝날 때까지 단타가 막힌다)
   * 최소 주문보다 작아지면 그대로 두어 한도 안내가 남게 한다
   */
  fitSwing(krw, leg) {
    if (leg !== 'swing' || !this.config.reinvest) return krw;
    const room = Math.floor((this.params.budgetKrw - (this.state.position?.cost || 0)) / (1 + this.feeRate) + 1e-9);
    return room >= MIN_ORDER_KRW ? Math.min(krw, room) : krw;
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
          const held = p.leg === 'swing' ? this.state.position?.swing : this.state.position;
          const qty = floor8(Math.min(diff, held?.qty || 0));
          if (qty > 0) fill = { id: 'recovered', side: 'sell', market: p.market, price: p.price, qty, krw: qty * p.price, fee: qty * p.price * this.feeRate, at: p.at };
        }
      }
    }
    if (!fill) {
      this.state.pendingOrder = null;
      this.log('info', `지난 ${label} 주문은 체결되지 않은 것으로 확인했습니다`);
      this.commit();
    } else if (p.side === 'buy') this.applyBuy(fill, `지난 매수 주문 확인${fill.id === 'recovered' ? '(잔고 기준, 가격은 추정)' : ''}`, {}, { leg: p.leg, ref: p.price });
    else if (this.state.position) this.applySell(fill, `지난 매도 주문 확인${fill.id === 'recovered' ? '(잔고 기준, 가격은 추정)' : ''}`, { half: p.half, peak: p.price, leg: p.leg });
    else this.state.pendingOrder = null;
  }

  /**
   * 매수 체결 반영: 포지션·횟수·마지막 매수가를 한 번에 바꾼다
   * leg: 추세 + 단타에서 산 몫. ref: 추세 몫을 산 때의 가격(단타의 기준 고점이 된다)
   */
  applyBuy(fill, msg, extra = {}, { leg = null, ref = 0 } = {}) {
    this.orderErrors = 0;
    this.state.pendingOrder = null;
    this.rollDaily();
    this.state.dailyCount.count += 1;
    if (this.limits) this.limits.recordOrder('buy');
    const before = this.state.position;
    const market = fill.market || this.config.market;
    if (leg) {
      this.state.position = mergeBuyPart(before, fill, this.now(), market, leg);
      if (leg === 'core') { if (!before?.core && !before?.swing) this.state.memo = ref > 0 ? { ref } : {}; }
      else if (!before?.swing) this.state.memo = {};
    } else {
      this.state.position = mergeBuy(before, fill, this.now(), market);
      if (!before) this.state.memo = {};
    }
    if (before && !!before.dryRun !== !!fill.dryRun) this.log('warn', 'DRY-RUN/실주문 섞임 — 업비트 잔고 확인');
    this.log('buy', `${fill.dryRun ? '[DRY-RUN] ' : ''}${msg}`, {
      price: fill.price, qty: fill.qty, krw: fill.krw, fee: fill.fee, avgPrice: this.state.position.avgPrice, buys: leg === 'swing' ? this.state.position.swing.buys : this.state.position.buys, ...(leg ? { leg } : {}), ...extra, dryRun: !!fill.dryRun
    });
    this.emit('fill', fill);
    this.saveNow();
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

  async doBuy(reason, price, { krw, expect = null, leg = null } = {}) {
    // 주문 줄에서 기다리는 사이 정지됐거나 포지션이 바뀌었으면(수동 매수·매도 등) 사지 않는다
    if (!this.state.running) {
      this.log('info', `정지되어 대기 중이던 매수를 취소했습니다(${reason})`);
      return;
    }
    if (this.state.position !== expect || this.state.exitOnly || this.state.buyBlock || this.state.pendingOrder) return;
    if (!this.checkDailyLimit(1, !!expect)) return;
    const over = this.budgetError(krw, leg);
    if (over) {
      this.pauseBuy(over);
      return;
    }
    let bal;
    try {
      bal = await this.broker.getBalance();
    } catch (e) {
      this.onOrderError(e);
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
      this.pauseBuy(order.insufficient ? `잔고 부족(필요 ${won(order.need)}, 가능 ${won(order.krw)}) — 주문하지 않음` : `${order.reason} — 주문하지 않음(가능 금액 ${won(order.krw)})`);
      return;
    }
    if (!this.state.running || this.state.position !== expect) {
      this.log('info', `정지되어 매수를 취소했습니다(${reason})`);
      this.persist();
      return;
    }
    let fill;
    try {
      fill = await this.sendBuy(order.krw, price, bal, leg);
    } catch (e) {
      this.onOrderError(e);
      return;
    }
    this.applyBuy(fill, `매수 체결 (${reason})`, {}, { leg, ref: price });
  }

  async sendBuy(krw, price, bal, leg = null) {
    const c = bal.coins[coinOf(this.config.market)];
    try {
      this.notePending({ side: 'buy', krw, price, coinBefore: (c?.qty || 0) + (c?.locked || 0), ...(leg ? { leg } : {}) });
    } catch (e) {
      throw new Error(`상태를 저장하지 못해 매수하지 않았습니다(${e.message})`);
    }
    return this.broker.marketBuy(this.config.market, krw, price, this.slotId ? { tag: this.slotId } : undefined);
  }

  /**
   * 지금 매수 / 추가 매수(v2.2, 수동): 현재가 시장가. 실행 중·정지 모두 가능, 주문 줄(orderLock)에서 차례를 기다린다
   * 거부해도 계좌 신규 매수 중단(onHaltRequest)을 부르지 않고(결정 T6), memo.enteredDay도 건드리지 않는다(결정 T7)
   * @param {{krw:number, expectAdd?:boolean, willStart?:boolean}} o
   *   expectAdd: 추가 매수로 열었음(그 사이 매도되었으면 취소) / willStart: 매수 뒤 매니저가 바로 시작함('감시 안 함' 경고 생략)
   * @returns {Promise<{ok:boolean, error?:string, fill?:object, position?:object}>}
   */
  async manualBuy({ krw, expectAdd = false, expectNew = false, willStart = false } = {}) {
    return this.orderLock(() => this.doManualBuy({ krw, expectAdd, expectNew, willStart }));
  }

  // expectNew(Review): 미보유로 대화상자를 열었는데 그 사이 자동 매수가 체결되었으면 추가 매수로 바뀌지 않게 취소(이중 매수 방지)
  async doManualBuy({ krw, expectAdd = false, expectNew = false, willStart = false }) {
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
    if (swingOf(pos)?.stage === 2) return reject('절반을 판 뒤에는 추가로 사지 않아요');
    // 추세 + 단타: 추세 몫이 비어 있으면 추세 몫으로, 있으면 단타 몫으로 산다
    const leg = this.hybrid ? (pos?.core ? 'swing' : 'core') : null;
    if (leg && pos && !hasParts(pos)) return reject('추세 몫과 단타 몫의 합이 보유 수량과 다릅니다');
    if ((this.state.running || willStart) && this.trendNow() === 'down') return reject('지금은 추세가 아래라, 사도 봇이 바로 팔아요');
    const price = this.getPrice(market);
    if (!(price > 0)) return reject('현재가 없음');
    if (!Number.isFinite(krw) || krw <= 0) return reject('주문금액 오류');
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
    const over = this.budgetError(krw, leg);
    if (over) return reject(over);
    let bal;
    try {
      bal = await this.broker.getBalance();
    } catch (e) {
      return reject(`잔고 조회 실패: ${e.message}`, 'error');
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
      fill = await this.sendBuy(order.krw, price, bal, leg);
    } catch (e) {
      this.onOrderError(e);
      return { ok: false, error: `주문 실패: ${e.message}` };
    }
    this.applyBuy(fill, pos ? `수동 추가 매수 체결 (${count}회째)` : '수동 매수 체결', { manual: true }, { leg, ref: this.state.running || willStart ? price : 0 });
    if (!this.state.running && !willStart) this.log('warn', '감시 안 함 — 이 종목을 시작해야 봇이 팔아 줍니다');
    return { ok: true, fill, position: structuredClone(this.state.position) };
  }

  async executeSell(reason, price, opts = {}) {
    return this.orderLock(() => this.doSell(reason, price, opts));
  }

  /**
   * 시장가 매도. ratio 0.5면 절반(남는 쪽이 최소 주문보다 작으면 전량)
   * leg가 'swing'이면 단타 몫 안에서만 팔고 추세 몫은 남긴다
   * expect를 주면 그 사이 포지션이 바뀐 신호는 버린다
   */
  async doSell(reason, price, { ratio = 1, expect, leg = null } = {}) {
    const pos = this.state.position;
    if (!pos || (expect !== undefined && pos !== expect)) return;
    try {
      await this.resolvePending();
    } catch (e) {
      this.log('warn', e.message);
      this.sellPausedUntil = this.now() + SELL_RETRY_MS;
      return;
    }
    if (this.state.position !== pos) return;
    const market = pos.market || this.config.market;
    if (!(price > 0)) {
      // 현재가가 없으면 '잔량 소액'으로 오판해 포지션을 지우지 않도록 보류한다
      this.log('warn', `현재가가 없어 매도를 보류합니다(${reason})`);
      this.persist();
      return;
    }
    const part = leg === 'swing' ? pos.swing : pos;
    if (!part) return;
    const half = ratio < 1 && canSell(part.qty * ratio, price) && canSell(part.qty * (1 - ratio), price);
    let qty = half ? floor8(part.qty * ratio) : part.qty;
    let coin = null;
    if (!pos.dryRun) {
      try {
        const bal = await this.broker.getBalance();
        coin = bal.coins[coinOf(market)] || { qty: 0 };
      } catch (e) {
        this.onOrderError(e, 'sell');
        return;
      }
      // 봇이 산 수량과 실제 잔고 중 작은 값만 매도
      qty = floor8(Math.min(qty, coin.qty || 0));
      // 업비트에서 직접 판 만큼은 단타 몫이 줄어든 것으로 본다(추세 몫의 코인을 대신 팔지 않게)
      if (part !== pos) qty = Math.min(qty, floor8((coin.qty || 0) + (coin.locked || 0) - (pos.core?.qty || 0)));
    }
    if (!canSell(qty, price)) {
      if (part !== pos && pos.core && canSell(pos.qty, price)) this.closeUnsellableSwing(pos, price, coin);
      else this.closeUnsellable(pos, price, coin);
      return;
    }
    let fill;
    try {
      if (!pos.dryRun) {
        try {
          this.notePending({ side: 'sell', market, qty, price, half, coinBefore: (coin.qty || 0) + (coin.locked || 0), ...(leg ? { leg } : {}) });
        } catch (e) {
          // 저장이 안 돼도 매도는 한다(손실을 막는 쪽)
          this.log('warn', `상태 저장 실패(${e.message}) — 매도는 계속합니다`);
        }
      }
      fill = await this.broker.marketSell(market, qty, price, this.slotId ? { tag: this.slotId } : undefined);
    } catch (e) {
      this.onOrderError(e, 'sell');
      return;
    }
    this.applySell(fill, `매도 체결 (${reason})`, { half, peak: price, leg });
  }

  /** 팔 수 없는 단타 몫. 소액이면 추세 몫에 합치고, 업비트에 코인이 모자라면 단타 기록을 비우고 새 매수를 멈춘다 */
  closeUnsellableSwing(pos, price, coin) {
    const { swing } = pos;
    if (!canSell(swing.qty, price)) {
      this.state.position = reduceParts(pos, 0, price).position || pos;
      this.state.memo = { ref: price };
      this.log('info', '단타 몫이 최소 주문금액보다 작아져 추세 몫에 합쳤습니다', { price, qty: swing.qty });
      this.setStatus();
      return;
    }
    if (coin?.locked > 0) {
      this.sellPausedUntil = this.now() + BUY_RETRY_MS;
      this.blockBuys('팔 코인이 업비트의 다른 주문에 묶여 있습니다');
      return;
    }
    this.state.position = { ...pos, qty: pos.core.qty, cost: pos.core.cost, avgPrice: pos.core.avgPrice, swing: null };
    this.state.memo = { ref: price };
    this.blockBuys('업비트 잔고가 봇 기록보다 적어 단타 몫 기록을 비웠습니다(직접 파셨을 수 있음)');
    this.setStatus();
  }

  /** 팔 수 없는 잔량. 정말 소액이면 비우고 계속, 업비트 잔고가 기록과 다르면 멈추고 사람에게 알린다 */
  closeUnsellable(pos, price, coin) {
    if (canSell(pos.qty, price)) {
      if (coin?.locked > 0) {
        this.stop('팔 코인이 업비트의 다른 주문에 묶여 있어 멈췄습니다 — 업비트에서 미체결 주문을 확인하세요', 'error');
        return;
      }
      this.state.position = null;
      this.state.memo = {};
      this.log('warn', '업비트에 이 코인이 없어 봇 기록을 비웠습니다(직접 파셨을 수 있음)', { price });
      if (this.state.running) this.stop('업비트 잔고가 봇 기록과 달라 멈췄습니다 — 확인 뒤 다시 시작하세요', 'error');
      else this.setStatus();
      return;
    }
    this.log('warn', '잔량 소액(먼지) — 최소 주문금액 미만이라 매도하지 않고 포지션 종료로 처리', { price, qty: pos.qty });
    this.state.position = null;
    this.state.memo = this.state.running ? { ref: price } : {};
    this.setStatus();
  }

  /** 매도 체결 반영. 절반 매도면 2단계로, 다 팔았으면 지금 가격부터 다시 기다린다 */
  applySell(fill, msg, { half = false, peak = 0, leg = null } = {}) {
    const pos = this.state.position;
    this.orderErrors = 0;
    this.state.pendingOrder = null;
    this.rollDaily();
    this.state.dailyCount.count += 1;
    const net = fill.krw - fill.fee;
    const parts = hasParts(pos) ? reduceParts(pos, fill.qty, fill.price) : null;
    const soldCost = parts ? parts.soldCost : pos.cost * Math.min(1, fill.qty / pos.qty);
    const pnl = parts ? money(net - soldCost) : realizedPnl({ net, cost: pos.cost, soldQty: fill.qty, boughtQty: pos.qty });
    this.state.realizedPnl += pnl;
    this.syncReinvest();
    // 시험 모드(DRY_RUN)의 가짜 손익은 더하지 않는다: 실제 주문으로 바꾸면 그만큼 진짜 돈을 더 쓰게 된다
    if (this.state.reinvest && !fill.dryRun && !pos.dryRun) this.state.reinvest.gain = money(this.state.reinvest.gain + pnl);
    this.state.dailyPnl.pnl += pnl;
    const left = floor8(pos.qty - fill.qty);
    if (parts?.position) {
      const p = parts.position;
      const now = this.getPrice(pos.market || this.config.market) || fill.price;
      if (half && p.swing) {
        p.swing = { ...p.swing, stage: 2 };
        this.state.memo = { peak };
      } else if (pos.swing && !p.swing) this.state.memo = this.state.running ? { ref: now } : {};
      this.state.position = p;
    } else if (!parts && left > 0 && canSell(left, fill.price)) {
      this.state.position = { ...pos, qty: left, cost: pos.cost * (left / pos.qty), ...(half ? { stage: 2 } : {}) };
      if (half) this.state.memo = { peak };
    } else {
      this.state.position = null;
      this.state.memo = this.state.running ? { ref: this.getPrice(pos.market || this.config.market) || fill.price } : {};
    }
    this.log('sell', `${fill.dryRun ? '[DRY-RUN] ' : ''}${msg}`, {
      price: fill.price, qty: fill.qty, krw: fill.krw, fee: fill.fee, pnl, pnlPct: soldCost > 0 ? pnl / soldCost : 0, part: !!this.state.position, ...(leg ? { leg } : {}), dryRun: !!fill.dryRun
    });
    this.emit('fill', fill);
    if (this.limits) {
      // 횟수·손실 한도는 계좌 단위. 도달 처리는 매니저가 한다
      this.limits.recordOrder('sell');
      this.limits.recordPnl(pnl, soldCost);
      this.saveNow();
      return;
    }
    const lim = this.config.safety.dailyLossLimit;
    if (this.state.running && lim?.on && pos.cost > 0) {
      const base = this.state.dailyPnl.base || pos.cost;
      if (this.state.dailyPnl.pnl <= -base * lim.pct / 100) {
        this.stop(`일일 손실 한도(−${lim.pct}%) 도달 — 봇 자동 정지`, 'warn');
        return;
      }
    }
    this.setStatus();
  }

  // 긴급 정지: 봇 정지 + (실거래) 미체결 주문 취소. 보유분은 자동 매도하지 않는다
  async emergencyStop() {
    this.state.running = false;
    this.clearRef();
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

  // "보유분 시장가 매도" 버튼(봇 정지 상태에서도 가능)
  async sellPosition() {
    if (!this.state.position || this.busy) return;
    this.busy = true;
    try {
      const market = this.state.position.market || this.config.market;
      await this.executeSell('수동 매도', this.getPrice(market));
      // 추세가 위면 바로 다시 사는 전략은, 사람이 판 뒤에는 멈춰 둔다
      if (['trend', 'hybrid'].includes(this.config?.strategyId) && this.state.running && !this.state.position) {
        this.stop('직접 팔아서 이 종목을 멈췄어요 — 다시 시작하면 추세가 위일 때 바로 다시 사요');
      }
    } finally {
      this.busy = false;
    }
  }

  resetPosition() {
    this.state = { ...freshBotState() };
    this.setStatus();
  }
}
