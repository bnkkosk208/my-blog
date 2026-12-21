// BotEngine: 스케줄, 안전장치, 신호→주문, 이벤트 발행. 브로커 종류를 모른다
import { evaluate, validateParams, STRATEGIES, STRATEGY_UNIT, DROP_BASE_NAMES, normDropBase } from './strategies.js';
import { dayStartUtc, kstDateKey, formatKst, DAY_MS } from './candles.js';
import { calcOrderKrw, canSell, realizedPnl, floor8, FEE_RATE } from './market-rules.js';
import { coinOf } from './brokers.js';

export const DEFAULT_SAFETY = {
  maxOrderKrw: 0, // 0 = 제한 없음
  dailyMaxOrders: 10,
  stopLoss: { on: false, pct: 3 },
  takeProfit: { on: false, pct: 5 },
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
    exitOnly: false // v2: 계좌 한도 도달 후 보유분 청산만(신규 매수 안 함)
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

// 일봉 목록은 다음 일봉 시작(KST 09:00) 5초 뒤 다시 받는다
export const DAY_REFRESH_DELAY_MS = 5000;

// 로그용 매개변수 문장: {dropPct:1,risePct:2,stopPct:2} → '하락 1% · 익절 2% · 손절 2%'
// v2.9: dropBase는 맨 뒤에 '기준 시작가' / '기준 어제 종가'
const PARAM_WORDS = { dropPct: '하락', risePct: '익절', stopPct: '손절' };
export function paramsText(params = {}) {
  const entries = Object.entries(params || {}).filter(([k, v]) => k !== 'dropBase' && v != null && v !== '');
  const parts = entries.map(([k, v]) => (PARAM_WORDS[k] ? `${PARAM_WORDS[k]} ${v}%` : `${k} ${typeof v === 'object' ? JSON.stringify(v) : v}`));
  if (params && params.dropBase != null && params.dropBase !== '') parts.push(`기준 ${DROP_BASE_NAMES[normDropBase(params.dropBase)]}`);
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
   * @param {boolean} [o.allowPartial=true] 고정 금액보다 잔고가 적을 때 남은 만큼 살지(v1) 거부할지(v2)
   */
  constructor({ broker, mode = 'paper', getCandles, getPrice, now = () => Date.now(), state, saveState = () => {}, slotId = null, limits = null, orderLock = null, onHaltRequest = null, onDataError = null, allowPartial = true }) {
    super();
    this.slotId = slotId;
    this.limits = limits;
    this.orderLock = orderLock || ((fn) => fn());
    this.onHaltRequest = onHaltRequest || (() => {});
    this.onDataError = onDataError || (() => {});
    this.allowPartial = allowPartial;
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
    this.candles = [];
    this.nextEvalAt = null;
    this.lastPriceEval = 0;
    this.busy = false;
    this.orderErrors = 0;
    this.lastResult = null;
    this.startedHere = false; // v2.9: 이 객체에서 start()로 실행했는지(정지 감지로 기준가 삭제)
    this.feeChecked = false; // 수수료 정보(getChance)를 한 번이라도 받았는지(정지 슬롯 수동 매수용)
  }

  configure(cfg) {
    if (this.state.running) throw new Error('실행 중에는 설정을 바꿀 수 없습니다');
    if (!STRATEGIES[cfg.strategyId]) throw new Error(`알 수 없는 전략: ${cfg.strategyId}`);
    this.config = {
      market: cfg.market,
      strategyId: cfg.strategyId,
      params: { ...STRATEGIES[cfg.strategyId].defaults, ...(cfg.params || {}) },
      invest: { type: 'fixed', amount: 100000, ratio: 50, ...(cfg.invest || {}) },
      safety: { ...DEFAULT_SAFETY, ...(cfg.safety || {}) }
    };
    this.unit = STRATEGY_UNIT;
  }

  get running() {
    return this.state.running;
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

  /**
   * v2.9 현재가(시작가) 기준의 기준가(memo.anchor)를 지운다. 하루 1회 진입(enteredDay)은 그대로 둔다
   * 새로고침·서버 재시작 복원(정지 + wasRunning)은 stop()을 거치지 않으므로 기준가가 남아 재개 때 그대로 쓴다
   */
  clearAnchor() {
    this.startedHere = false;
    if (this.state.memo && this.state.memo.anchor) {
      const { anchor, ...rest } = this.state.memo;
      this.state.memo = rest;
    }
  }

  setStatus() {
    // 이 프로세스에서 시작한 엔진이 stop()을 거치지 않고 멈춘 경우(매니저의 모두 정지 등)에도 기준가를 지운다
    if (!this.state.running && this.startedHere) this.clearAnchor();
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
    // 조정 매수: 가격 틱마다 판정하고, 일봉 목록은 다음 일봉 시작(KST 09:00) 직후 갱신
    this.nextEvalAt = dayStartUtc(now) + DAY_MS + DAY_REFRESH_DELAY_MS;
  }

  async refreshCandles() {
    const all = await this.getCandles(this.unit, this.config.market);
    // 마지막에 당일 형성 중인 일봉까지 포함해 쓴다
    this.candles = all;
    if (this.candles.length) this.state.lastCandleT = this.candles[this.candles.length - 1].t;
    return this.candles;
  }

  async start() {
    if (!this.config) throw new Error('설정이 없습니다');
    if (this.state.running) return;
    const v = validateParams(this.config.strategyId, this.config.params);
    if (!v.ok) throw new Error(v.errors.join(', '));
    const held = this.state.position;
    if (held && held.market && held.market !== this.config.market) {
      throw new Error(`${held.market} 보유 포지션이 남아 있습니다. 해당 마켓으로 돌아가 매도한 뒤 다른 마켓으로 시작하세요`);
    }
    this.state.error = null;
    this.exitOnlyLogged = false;
    try {
      const chance = await this.broker.getChance(this.config.market);
      if (chance.bidFee > 0) this.feeRate = chance.bidFee;
      this.feeChecked = true;
    } catch (e) {
      this.log('warn', `수수료 정보 조회 실패, 기본값 ${FEE_RATE * 100}% 사용: ${e.message}`);
    }
    await this.refreshCandles();
    if (this.candles.length < STRATEGIES[this.config.strategyId].minCandles) {
      this.log('warn', '데이터 부족 — 캔들이 충분히 쌓이면 판정합니다');
    }
    this.rollDaily();
    this.state.running = true;
    this.startedHere = true;
    this.state.lastBeat = this.now();
    this.orderErrors = 0;
    this.scheduleNext();
    const p = this.config.params;
    const pt = paramsText(p);
    this.log('info', `봇 시작 · ${STRATEGIES[this.config.strategyId].name}${pt ? ` · ${pt}` : ''}`);
    this.setStatus();
    await this.evaluate('start');
  }

  stop(reason = '봇 정지', kind = 'info') {
    if (!this.state.running && kind !== 'error') return;
    this.state.running = false;
    this.clearAnchor();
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
    if (force || (this.nextEvalAt && now >= this.nextEvalAt)) {
      // 요청 줄에서 캔들을 기다리는 중이면(여러 종목이면 최대 약 1분) 다시 요청하지 않는다. 가격 틱 판정·손절은 그대로 동작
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

  checkRisk(price) {
    const pos = this.state.position;
    if (!pos || !(price > 0)) return null;
    if (pos.market && pos.market !== this.config.market) return null;
    const s = this.config.safety;
    const change = price / pos.avgPrice - 1;
    if (s.stopLoss?.on && change <= -s.stopLoss.pct / 100) return `손절(${(change * 100).toFixed(2)}%)`;
    if (s.takeProfit?.on && change >= s.takeProfit.pct / 100) return `익절(${(change * 100).toFixed(2)}%)`;
    return null;
  }

  async evaluate(trigger) {
    if (!this.state.running || this.busy) return null;
    this.busy = true;
    try {
      const price = this.getPrice(this.config.market);
      const risk = this.checkRisk(price);
      if (risk) {
        this.log('signal', risk, { price });
        await this.executeSell(risk, price);
        return null;
      }
      const result = evaluate(this.config.strategyId, {
        candles: this.candles,
        price,
        now: this.now(),
        position: this.state.position,
        memo: this.state.memo,
        params: this.config.params
      });
      this.state.memo = result.memo;
      this.lastResult = result;
      this.emit('evaluate', result);
      if (result.action === 'buy' && this.state.exitOnly) {
        if (!this.exitOnlyLogged) {
          this.exitOnlyLogged = true;
          this.log('info', `청산 전용 — 신규 매수 안 함(${result.reason})`, { price });
        }
        this.persist();
      } else if (result.action === 'buy') {
        this.log('signal', `매수 신호: ${result.reason}`, { price });
        await this.executeBuy(result.reason, price);
      } else if (result.action === 'sell') {
        this.log('signal', `매도 신호: ${result.reason}`, { price });
        await this.executeSell(result.reason, price);
      } else {
        this.persist();
      }
      return result;
    } finally {
      this.busy = false;
    }
  }

  // 매수는 청산(매도) 1회분을 남겨 두고 허용한다(reserve=1). 매도는 한도 때문에 막지 않는다
  checkDailyLimit(reserve = 0) {
    this.rollDaily();
    if (this.limits) {
      // v2: 계좌 전체 합산 한도. 거부해도 스스로 멈추지 않고 매니저가 슬롯들을 정리한다
      const r = this.limits.canBuy();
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

  onOrderError(e) {
    this.orderErrors += 1;
    this.log('error', `주문 실패: ${e.message}`);
    if (e.code === 'unconfirmed') {
      this.stop('체결 확인 실패로 봇을 일시정지했습니다', 'error');
    } else if (this.orderErrors >= 3) {
      this.stop('주문 실패가 3회 이어져 봇을 정지했습니다', 'error');
    } else {
      this.setStatus();
    }
  }

  // 잔고 조회 → 주문액 계산 → 주문 → 포지션 기록 구간은 계좌 전체에서 한 줄로(orderLock) 처리한다
  async executeBuy(reason, price) {
    return this.orderLock(() => this.doBuy(reason, price));
  }

  async doBuy(reason, price) {
    if (this.state.position || this.state.exitOnly) return;
    // 주문 줄(orderLock)에서 기다리는 사이 정지·모두 정지·전 종목 청산이 눌렸으면 매수하지 않는다
    if (!this.state.running) {
      this.log('info', `정지되어 대기 중이던 매수를 취소했습니다(${reason})`);
      return;
    }
    if (!this.checkDailyLimit(1)) return;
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
    const { invest, safety } = this.config;
    const order = calcOrderKrw({
      type: invest.type,
      amount: invest.amount,
      ratio: invest.ratio,
      availableKrw: bal.krw,
      maxOrderKrw: safety.maxOrderKrw,
      feeRate: this.feeRate,
      allowPartial: this.allowPartial
    });
    if (!order.ok && order.insufficient) {
      this.log('warn', `잔고 부족 — 다른 슬롯이 먼저 매수했을 수 있음(필요 ${order.need.toLocaleString('ko-KR')}원, 가능 ${order.krw.toLocaleString('ko-KR')}원) · 주문하지 않음 · 오늘은 다시 시도하지 않음`);
      this.persist();
      return;
    }
    if (!order.ok) {
      this.log('warn', `${order.reason} — 주문하지 않음 (가능 금액 ${order.krw.toLocaleString('ko-KR')}원)`);
      this.persist();
      return;
    }
    if (!this.state.running) {
      this.log('info', `정지되어 매수를 취소했습니다(${reason})`);
      this.persist();
      return;
    }
    let fill;
    try {
      fill = await this.broker.marketBuy(this.config.market, order.krw, price, this.slotId ? { tag: this.slotId } : undefined);
    } catch (e) {
      this.onOrderError(e);
      return;
    }
    this.orderErrors = 0;
    this.state.dailyCount.count += 1;
    if (this.limits) this.limits.recordOrder('buy');
    this.state.position = mergeBuy(null, fill, this.now(), this.config.market);
    this.log('buy', `${fill.dryRun ? '[DRY-RUN] ' : ''}매수 체결 (${reason})`, {
      price: fill.price, qty: fill.qty, krw: fill.krw, fee: fill.fee, dryRun: !!fill.dryRun
    });
    this.emit('fill', fill);
    this.setStatus();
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
    const market = this.config.market;
    const pos = this.state.position;
    // exitOnly는 실행 중일 때만 뜻이 있다(정지 슬롯에 남은 어제 값은 start()가 다시 정함 — Review)
    if ((this.state.running && this.state.exitOnly) || this.limits?.halted) return reject('오늘은 계좌 한도로 신규 매수 중단');
    if (expectAdd && !pos) return reject('그 사이 매도되어 추가 매수를 취소했습니다', 'info');
    if (expectNew && pos) return reject('그 사이 이미 매수되어 지금 매수를 취소했습니다(추가 매수는 다시 눌러 주세요)', 'info');
    if (pos && pos.market && pos.market !== market) return reject(`${pos.market} 보유 포지션이 남아 있어 ${market}을(를) 살 수 없습니다`);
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
    let fill;
    try {
      fill = await this.broker.marketBuy(market, order.krw, price, this.slotId ? { tag: this.slotId } : undefined);
    } catch (e) {
      this.onOrderError(e);
      return { ok: false, error: `주문 실패: ${e.message}` };
    }
    this.orderErrors = 0;
    this.state.dailyCount.count += 1;
    if (this.limits) this.limits.recordOrder('buy');
    const before = this.state.position;
    this.state.position = mergeBuy(before, fill, this.now(), market);
    if (before && !!before.dryRun !== !!fill.dryRun) {
      this.log('warn', 'DRY-RUN/실주문 섞임 — 업비트 잔고 확인');
    }
    const p = this.state.position;
    const msg = before ? `수동 추가 매수 체결 (${p.buys}회째)` : '수동 매수 체결';
    this.log('buy', `${fill.dryRun ? '[DRY-RUN] ' : ''}${msg}`, {
      price: fill.price, qty: fill.qty, krw: fill.krw, fee: fill.fee, manual: true, avgPrice: p.avgPrice, dryRun: !!fill.dryRun
    });
    this.emit('fill', fill);
    this.setStatus();
    if (!this.state.running && !willStart) this.log('warn', '감시 안 함 — 이 종목을 시작해야 익절·손절이 동작합니다');
    return { ok: true, fill, position: structuredClone(p) };
  }

  async executeSell(reason, price, opts = {}) {
    return this.orderLock(() => this.doSell(reason, price, opts));
  }

  async doSell(reason, price, { manual = false } = {}) {
    const pos = this.state.position;
    if (!pos) return;
    const market = pos.market || this.config.market;
    if (!(price > 0)) {
      // 현재가가 없으면 '잔량 소액'으로 오판해 포지션을 지우지 않도록 보류한다
      this.log('warn', `현재가가 없어 매도를 보류합니다(${reason})`);
      this.persist();
      return;
    }
    let qty = pos.qty;
    if (this.broker.kind === 'live' && !pos.dryRun) {
      // 봇이 산 수량과 실제 잔고 중 작은 값만 매도
      try {
        const bal = await this.broker.getBalance();
        qty = floor8(Math.min(qty, bal.coins[coinOf(market)]?.qty || 0));
      } catch (e) {
        this.onOrderError(e);
        return;
      }
    }
    if (!canSell(qty, price)) {
      this.log('warn', '잔량 소액(먼지) — 최소 주문금액 미만이라 매도하지 않고 포지션 종료로 처리', { price, qty });
      this.state.position = null;
      this.setStatus();
      return;
    }
    let fill;
    try {
      fill = await this.broker.marketSell(market, qty, price, this.slotId ? { tag: this.slotId } : undefined);
    } catch (e) {
      this.onOrderError(e);
      return;
    }
    this.orderErrors = 0;
    this.state.dailyCount.count += 1;
    const net = fill.krw - fill.fee;
    const pnl = realizedPnl({ net, cost: pos.cost, soldQty: fill.qty, boughtQty: pos.qty });
    this.state.realizedPnl += pnl;
    this.rollDaily();
    this.state.dailyPnl.pnl += pnl;
    const left = floor8(pos.qty - fill.qty);
    this.state.position = left > 0 && canSell(left, price)
      ? { ...pos, qty: left, cost: pos.cost * (left / pos.qty) }
      : null;
    this.log('sell', `${fill.dryRun ? '[DRY-RUN] ' : ''}매도 체결 (${reason})`, {
      price: fill.price, qty: fill.qty, krw: fill.krw, fee: fill.fee, pnl, pnlPct: pnl / (pos.cost * fill.qty / pos.qty), dryRun: !!fill.dryRun
    });
    this.emit('fill', fill);
    if (!this.state.position && this.state.running) {
      // v2.3: 매도 체결로 포지션이 없어지면 이 종목 봇은 정지한다(다시 사려면 사용자가 직접 시작)
      this.stop('매도 완료 — 봇 정지', 'info');
    }
    if (this.limits) {
      // v2: 횟수·손실 한도는 계좌 단위. 도달 처리(신규 매수 중단·슬롯 정리)는 매니저가 한다
      this.limits.recordOrder('sell');
      this.limits.recordPnl(pnl, pos.cost * fill.qty / pos.qty);
      this.setStatus();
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
    if (this.state.running && !this.state.position) {
      const max = this.config.safety.dailyMaxOrders;
      if (max > 0 && this.state.dailyCount.count + 1 >= max) {
        this.stop(`일일 최대 주문 횟수(${max}회) 도달 — 봇 자동 정지`, 'warn');
        return;
      }
    }
    this.setStatus();
  }

  // 긴급 정지: 봇 정지 + (실거래) 미체결 주문 취소. 보유분은 자동 매도하지 않는다
  async emergencyStop() {
    this.state.running = false;
    this.clearAnchor();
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
      await this.executeSell('수동 매도', this.getPrice(market), { manual: true });
    } finally {
      this.busy = false;
    }
  }

  resetPosition() {
    this.state = { ...freshBotState() };
    this.setStatus();
  }
}
