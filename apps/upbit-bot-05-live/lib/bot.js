// BotEngine: 종목 하나의 판단 → 주문 → 기록. 규칙은 strategies.js의 순수 함수로만 정하고, 브로커 종류를 모른다
// 추세 봇(trend-bot.js)은 여기의 주문 부분만 물려받는다
// 주문을 보내기 전에 산 날과 pendingOrder(주문 식별자 포함)를 저장해 다시 켜도 두 번 사지 않는다. 결과를 모르는 주문이 있으면 새 주문을 내지 않는다
// 자동 매도는 손절과 9시 매도(오전 9시 판단에서 팔기로 정한 것)뿐이다. 손실 한도와 하루 횟수는 새 매수만 막는다
import {
  STRATEGY, TREND_UNIT, GAP_MS, BUY_WINDOW_MS, REVIEW_WAIT_MS, STOP_PCT, BUY_REASON, BUY_NOW_REASON, ORDERING_MSG, NO_BAR_REASON, TOTAL_UNKNOWN_MSG, TOO_SMALL_MSG,
  buyNowBlock, canBuyAt, checkDay, decide, endDay, dayOf, heldDays, nextReviewAt, passDay, poorMsg, priceMoved, reached, recheckDay, reviewDue, reviewHold, rollDay, sellKind, sellName, splitDays, stopHit, stopLine
} from './strategies.js';
import { formatKst } from './candles.js';
import { canSell, realizedPnl, floor8, qtyTolerance, FEE_RATE, MIN_ORDER_KRW } from './market-rules.js';
import { coinOf } from './brokers.js';
import { freshSlotState } from './slots.js';

/** 매수 체결 → 보유분. 산 가격은 수수료를 뺀 평균 체결가, cost는 수수료까지 쓴 돈. at: 주문을 보낸 시각(산 날을 정한다) */
export function openPosition(fill, at, market) {
  return { market, qty: fill.qty, avgPrice: fill.price, enteredAt: at, cost: fill.krw + fill.fee, dryRun: !!fill.dryRun };
}

/** 9시 직후에는 업비트가 어제 봉을 마무리할 시간을 두고 받는다 */
export const CHECK_DELAY_MS = 3000;
// 오늘 봉이 아직 없거나 자료가 모자라면 간격을 늘려 가며 다시 받는다
export const CHECK_RETRY_MS = [5000, 10000, 15000, 30000, 60000];
export const BUY_RETRY_MS = 30 * 1000;
const SELL_RETRY_MS = 5 * 1000;
const SELL_RETRY_MAX_MS = 60 * 1000;
/** 결과를 모르는 주문을 다시 확인하는 간격. 업비트에 그 주문이 없다는 답은 이만큼 지난 뒤부터 센다(늦게 접수될 수 있어서) */
export const PENDING_SETTLE_MS = 30 * 1000;
/** 보낸 지 이만큼 지나 두 번째로도 업비트에 없으면 나가지 않은 주문이다 */
export const PENDING_LOST_MS = 60 * 1000;
/** 잔고가 체결을 아직 따라오지 못한 것 같을 때 다시 받는 간격 */
const BALANCE_RETRY_MS = 2 * 1000;
export const BALANCE_WAIT_MSG = '업비트 잔고가 아직 기록과 달라요 · 다시 확인하고 있어요. 직접 [매도]를 누르셨으면 몇 초 뒤 다시 눌러 주세요';
/** 서버 장부(positions.json)가 사라졌거나 깨진 몫: 서버가 모든 매도를 거부한다 */
export const LEDGER_LOST_MSG = '봇으로는 팔 수 없으니 업비트 앱에서 수량을 확인하고 직접 파세요';
export const CHANGED_MSG = '확인하는 사이 바뀌었어요 · 다시 눌러 주세요';
/** 같은 계좌의 다른 몫과 이어 주는 부분. 매니저가 채운다(혼자 돌 때는 다른 몫이 없다) */
const ALONE = Object.freeze({
  /** 이 몫의 현금을 바꾼다 */
  addCash: () => {},
  /** 수량·현금·주문 기록을 한 번에 저장하게 묶는다 */
  atomic: (fn) => fn(),
  /** 같은 코인을 든 다른 몫의 수량. sure: 결과를 모르는 매도를 이미 팔린 것으로 보고 뺀 수량 */
  other: () => ({ qty: 0, sure: 0 }),
  /** 같은 코인을 새로 사면 안 되는 까닭(다른 몫의 결과를 모르는 주문, 코인 모자람) */
  block: () => '',
  /** 잔고에서 모자란 수량(missing)을 믿어도 되는지. 잔고가 체결보다 늦게 바뀌면 아직 아니다. asked: 잔고를 청한 시각 */
  sureShort: () => true,
  /** 업비트 수량이 두 몫의 기록보다 적은 것을 봤다 */
  noteShort: () => {}
});
/** 업비트가 시세 요청을 일시 차단했을 때(418) 하루 봉을 다시 받을 때까지. 계속 물으면 차단이 길어진다 */
const BLOCKED_RETRY_MS = 5 * 60 * 1000;
/** 팔 때가 된 뒤 이만큼 못 팔고 있으면 까닭이 무엇이든 한 번 알린다 */
export const SELL_LATE_MS = 5 * 60 * 1000;
// 다시 켜진 뒤 지난 주문과 수량을 확인하지 못했을 때 다시 확인하는 간격
const RESUME_RETRY_MS = [5000, 10000, 20000, 30000, 60000];
export const PRICE_THROTTLE_MS = 1000;
/** 판단만 하고 바뀐 것이 없을 때(확인 시각만 다름) 저장하는 간격 */
const QUIET_SAVE_MS = 10 * 1000;

const BUY_REASONS = { target: BUY_REASON, now: BUY_NOW_REASON, trend: '추세' };
const SHORT_STOP_MSG = '업비트 잔고가 봇 기록과 달라 멈췄어요 — 확인 뒤 다시 시작하세요';
const won = (n) => `${Math.round(n).toLocaleString('ko-KR')}원`;
/** 주문이 거래소에 닿지 않은 것이 확실한 실패인지. 서버의 하루 한도(daily_limit)는 거부다 */
const undelivered = (e) => e.code !== 'unconfirmed' && ((e.status === 429 && e.code !== 'daily_limit') || e.code === 'in_flight' || e.code === 'no_price');

function makeEvent(type, detail) {
  const e = new Event(type);
  e.detail = detail;
  return e;
}

export class BotEngine extends EventTarget {
  /**
   * @param {object} o
   * @param {string} o.slotId 로그·주문 identifier에 붙는 종목 ID
   * @param {object} o.broker PaperBroker | LiveBroker
   * @param {'paper'|'live'} o.mode
   * @param {(unit, market, opts)=>Promise<Array>} o.getCandles 정규화된 캔들(과거→최신, 형성 중인 봉 포함)
   * @param {object} o.quotes 시세 장부(price-book.js). 시각도 여기서 읽는다
   * @param {object} o.limits 계좌 단위 한도(AccountLimits)
   * @param {(balance:object, feeRate:number, asked:number)=>object|null} o.planBuy 이번에 쓸 돈(strategies.js buyPlan). 총자산을 모르면 null, 잔고가 체결을 따라올 때까지 곧 다시 볼 때 { wait, soon }. asked: 잔고를 청한 시각
   * @param {()=>{settled:boolean, limit?:string}} [o.buyNowAccount] 바로 매수에 쓰는 계좌 쪽 값(strategies.js buyNowBlock)
   * @param {object} [o.state] 저장된 상태
   * @param {(state)=>void} [o.saveState]
   * @param {(fn)=>Promise} [o.orderLock] 계좌 전체 주문 직렬화(잔고 조회→주문→기록)
   * @param {(reason)=>void} [o.onHaltRequest] 계좌 한도로 매수를 막았을 때 매니저에 알림
   * @param {(err)=>void} [o.onDataError] 캔들 조회 오류
   * @param {()=>void} [o.commit] 저장을 디스크까지 바로 끝낸다. 실패(throw)하면 매수하지 않는다
   */
  constructor({ slotId, broker, mode = 'paper', getCandles, quotes, limits, planBuy, buyNowAccount = () => ({ settled: false }), desk = {}, state, saveState = () => {}, orderLock = (fn) => fn(), onHaltRequest = () => {}, onDataError = () => {}, commit = () => {} }) {
    super();
    this.slotId = slotId;
    this.broker = broker;
    this.mode = mode;
    this.getCandles = getCandles;
    this.quotes = quotes;
    this.now = quotes.now;
    this.limits = limits;
    this.planBuy = planBuy;
    this.buyNowAccount = buyNowAccount;
    this.desk = { ...ALONE, ...desk };
    this.saveState = saveState;
    this.orderLock = orderLock;
    this.onHaltRequest = onHaltRequest;
    this.onDataError = onDataError;
    this.commitFn = commit;
    this.state = { ...freshSlotState(), ...(state || {}) };
    this.config = null;
    this.feeRate = FEE_RATE;
    // 오늘 봉 확인: checkSeq가 바뀌면 받는 중이던 봉은 버린다, seenHigh: 확인하는 사이 본 가장 높은 시세, segment: 끊기지 않은 시세의 시작
    this.refreshing = false;
    this.checkSeq = 0;
    this.checkTries = 0;
    this.nextCheckAt = 0;
    this.seenHigh = 0;
    this.segment = null;
    this.buyPausedUntil = 0;
    this.sellPausedUntil = 0;
    this.reviewSince = 0; // 9시 판단을 해야 하는데 첫 새 시세를 받은 시각. 0 = 기다리는 판단 없음
    this.sellDueAt = 0; // 팔 때가 된 것을 처음 본 시각(noteLateSell)
    this.pendingCheckAt = 0; // 결과를 놓친 주문을 다시 확인할 시각
    this.resuming = false; // 다시 켜진 뒤의 확인(checkResume)
    this.resumeTries = 0;
    this.resumeAt = 0;
    this.lastPriceEval = 0;
    this.busy = false;
    this.sending = false; // 주문을 보내고 답을 기다리는 중(결과를 모르는 것과 다르다)
    this.orderErrors = 0;
    this.lastResult = null;
    this.quietKey = '';
    this.quietAt = 0;
    this.ledgerLost = false; // 서버 장부에 이 몫이 없어 서버가 매도를 모두 거부함
    this.skipKey = ''; // 같은 까닭으로 매수를 미룬다는 로그를 되풀이하지 않게
  }

  configure(cfg) {
    if (this.state.running) throw new Error('실행 중에는 설정을 바꿀 수 없어요');
    this.config = cfg;
  }

  get name() {
    return STRATEGY.name;
  }

  get running() {
    return this.state.running;
  }

  get status() {
    if (this.state.running) return this.state.position ? 'holding' : 'waiting';
    return this.state.error ? 'error' : 'stopped';
  }

  /** 새로 사지 못하게 막는 것이 있는지(돈·시각과 상관없는 것) */
  get blocked() {
    const s = this.state;
    return !!(s.position || s.pendingOrder || s.exitOnly || s.sellOnly || s.buyBlock || this.limits.lossHalted || this.quotes.skewed);
  }

  /** 결과를 모르는 주문. 지금 보내는 중인 것은 아니다 */
  get unknownOrder() {
    return this.sending ? null : this.state.pendingOrder;
  }

  emit(type, detail) {
    this.dispatchEvent(makeEvent(type, detail));
  }

  log(kind, msg, extra = {}) {
    const entry = { at: this.now(), mode: this.mode, kind, market: this.config?.market || '', msg, slotId: this.slotId, ...extra };
    this.emit('log', entry);
    return entry;
  }

  /** 알림으로도 보낼 일(notify-format.js). type: 'day' | 'stop' | 'keep' | 'sell-fail' | 'poor' */
  notice(type, kind, msg, extra = {}) {
    return this.log(kind, msg, { notice: type, trade: this.state.tradeNo, ...extra });
  }

  // ---------- 저장 ----------
  persist() {
    this.saveState(structuredClone(this.state));
  }

  /** 판단만 하고 끝났을 때: 확인 시각만 바뀌었으면 10초에 한 번만 저장한다 */
  persistQuiet() {
    const { lastBeat, ...rest } = this.state;
    const key = JSON.stringify(rest);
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
    this.emit('status', { status: this.status, state: this.state });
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

  // ---------- 시작·정지 ----------
  /** 사용자가 시작한다. 파는 것만 하던 중이면 다시 사기 시작한다. cancelled: 시작하는 사이 모두 정지를 눌렀는지 */
  async start({ cancelled = () => false } = {}) {
    if (!this.config) throw new Error('설정이 없어요');
    if (this.state.running && !this.state.sellOnly) return;
    await this.orderLock(() => this.resolvePending());
    this.state.error = null;
    this.state.buyBlock = '';
    this.buyPausedUntil = 0;
    this.sellPausedUntil = 0;
    this.orderErrors = 0;
    this.skipKey = '';
    try {
      await this.loadFee();
    } catch (e) {
      // 주문조회 권한이 없으면 사고 나서 체결을 확인할 수 없어 팔지도 못한다
      if (e.code === 'out_of_scope') throw new Error('업비트 키에 "주문조회" 권한이 없어요. 자산조회·주문조회·주문하기를 체크한 키로 바꾸세요');
      this.log('warn', `수수료 정보 조회 실패, 기본값 ${FEE_RATE * 100}% 사용: ${e.message}`);
    }
    await this.checkHeld();
    await this.checkLedger();
    if (cancelled()) throw Object.assign(new Error('시작하는 사이 정지했어요'), { code: 'cancelled' });
    this.state.running = true;
    this.state.sellOnly = '';
    this.state.lastBeat = null;
    this.segment = null;
    this.reviewSince = 0;
    this.recheck();
    this.log('info', `봇 시작 · ${this.name}`);
    this.setStatus();
    await this.evaluate();
  }

  /** 실제 수수료율을 받는다 */
  async loadFee() {
    const chance = await this.broker.getChance(this.config.market);
    if (chance.bidFee > 0) this.feeRate = chance.bidFee;
  }

  stop(reason = '봇 정지', kind = 'info') {
    if (!this.state.running && kind !== 'error') return;
    this.state.running = false;
    this.state.sellOnly = '';
    if (kind === 'error') this.state.error = reason;
    this.log(kind, reason);
    this.setStatus();
  }

  // ---------- 다시 켜졌을 때(실거래) ----------
  /** 파는 것만 저절로 이어 간다. 지난 주문과 수량을 확인할 때까지는 팔지도 않는다(checkResume) */
  resumeSelling() {
    Object.assign(this.state, { running: true, sellOnly: 'check', error: null, lastBeat: null });
    this.segment = null;
    this.reviewSince = 0;
    this.resumeTries = 0;
    this.resumeAt = 0;
    this.recheck();
    this.setStatus();
  }

  /** 이어 갈 수 없다: 팔지 않고 정지한 채 까닭을 남긴다(알림은 서버가 한 번에 보낸다) */
  abortResume(why, lost = false) {
    Object.assign(this.state, { running: false, sellOnly: '', error: `${why} — 팔지 않고 멈췄어요. ${lost ? LEDGER_LOST_MSG : '확인한 뒤 다시 시작하세요'}` });
    this.log('warn', this.state.error);
    this.setStatus();
  }

  /** 지난 주문의 결과와 수량이 맞으면 파는 것을 시작하고, 맞지 않으면 멈춘다. 확인할 수 없으면 간격을 늘려 다시 본다 */
  async checkResume() {
    const checking = () => this.state.running && this.state.sellOnly === 'check';
    if (!checking() || this.resuming || this.now() < this.resumeAt || !this.quotes.fresh(this.config.market)) return;
    this.resuming = true;
    try {
      const why = await this.orderLock(async () => {
        if (!checking()) return '';
        await this.resolvePending();
        return this.heldMismatch();
      });
      if (!checking()) return;
      // 9시 판단에 쓸 수수료율. 못 받으면 기본값으로 한다(파는 것을 미루지 않는다)
      if (!why) await this.loadFee().catch((e) => this.log('warn', `수수료 정보 조회 실패, 기본값 ${FEE_RATE * 100}% 사용: ${e.message}`));
      if (!checking()) return;
      if (why) this.abortResume(why, this.ledgerLost);
      else {
        this.state.sellOnly = 'on';
        this.log('info', '파는 것만 이어서 해요 — 다시 사려면 [시작]을 누르세요');
        this.setStatus();
      }
    } catch (e) {
      if (!this.resumeTries) this.log('warn', `아직 확인하지 못해 팔지 않아요: ${e.message} — 확인될 때까지 다시 봐요`);
      this.resumeAt = this.now() + (e.soon ? RESUME_RETRY_MS[0] : RESUME_RETRY_MS[Math.min(this.resumeTries, RESUME_RETRY_MS.length - 1)]);
      this.resumeTries += 1;
    } finally {
      this.resuming = false;
    }
  }

  /** 봇 기록이 서버 장부, 업비트 잔고와 다르면 그 까닭. 맞으면 ''(1원어치 안 되는 차이는 같다고 본다). 확인할 수 없으면 throw */
  async heldMismatch() {
    const { market } = this.config;
    this.ledgerLost = false;
    const book = await this.broker.ledger(this.slotId);
    if (book.dryRun) return this.state.position && !this.state.position.dryRun ? '시험 모드(DRY_RUN)라 실제로 산 코인을 팔 수 없어요' : '';
    if (book.pending) throw new Error('서버가 지난 주문 결과를 확인하는 중이에요');
    const mine = this.botQty;
    const price = this.quotes.freshPrice(market);
    if (!price) throw new Error('시세가 끊겼어요');
    const slack = this.slack(mine, price);
    this.ledgerLost = mine > slack && !(book.qty > 0);
    if (Math.abs(book.qty - mine) > slack) return `서버 장부의 보유 수량(${book.qty})이 봇 기록(${mine})과 달라요`;
    if (!mine) return '';
    const asked = this.now();
    const c = (await this.broker.getBalance()).coins[coinOf(market)];
    const have = floor8((c?.qty || 0) + (c?.locked || 0));
    const all = floor8(mine + this.desk.other(market).sure);
    const sure = this.desk.sureShort(market, floor8(all - have), slack, asked);
    if (!(have < all - slack)) return '';
    // 꺼지기 직전에 산 것이 잔고에 아직 없을 수 있다
    if (!sure) throw Object.assign(new Error(BALANCE_WAIT_MSG), { soon: true });
    return `업비트 잔고(${have})가 봇 기록(${all})보다 적어요`;
  }

  /** 같은 수량으로 보는 차이: 1원어치 */
  slack(qty, price) {
    return Math.max(qtyTolerance(qty), 1 / price);
  }

  // ---------- 하루 ----------
  /** 오늘 봉을 다시 확인하게 한다: 봇을 켰을 때, 봇이나 시세가 90초 넘게 끊겼을 때 */
  recheck() {
    this.state.day = recheckDay(this.state.day);
    this.checkSeq += 1;
    this.checkTries = 0;
    this.nextCheckAt = 0;
    this.seenHigh = 0;
  }

  /** 새 날과 오전 8시 30분을 반영한다 */
  syncDay() {
    const next = rollDay(this.state.day, this.now());
    if (next === this.state.day) return;
    const newDay = next.day !== this.state.day.day;
    this.state.day = next;
    if (newDay) {
      this.skipKey = '';
      this.buyPausedUntil = 0;
      this.recheck();
    }
    this.setStatus();
  }

  /** 봇이나 시세가 끊겼다 돌아왔는지 본다 */
  noteGap(quote) {
    const now = this.now();
    const { lastBeat } = this.state;
    this.state.lastBeat = now;
    if (lastBeat && Math.abs(now - lastBeat) > GAP_MS) {
      this.log('warn', `봇이 멈춰 있던 구간 ${formatKst(lastBeat, 'hm')}~${formatKst(now, 'hm')} — 오늘 봉을 다시 확인해요`);
      this.recheck();
    }
    if (!quote || quote.since === this.segment) return;
    if (this.segment != null) {
      this.log('warn', '시세가 끊겼다 돌아왔어요 — 오늘 봉을 다시 확인해요');
      this.recheck();
    }
    this.segment = quote.since;
  }

  /** 하루 봉을 새로 받아 9시 판단을 하고, 확인 중이면 목표가와 상태를 정한다. 저장해 둔 옛 봉은 쓰지 않는다 */
  async refreshDay() {
    const { market } = this.config;
    const now = this.now();
    const d = this.state.day;
    const asked = dayOf(now);
    const review = this.reviewSince > 0 && this.canReview;
    // 시세를 보고 있어야 받는 사이 목표가를 넘은 것을 알 수 있다
    const check = !this.state.sellOnly && d.status === 'checking' && asked === d.day && !!this.quotes.fresh(market);
    if (this.refreshing || !(review || check) || now < this.nextCheckAt || now < asked + CHECK_DELAY_MS) return;
    const seq = this.checkSeq;
    this.refreshing = true;
    let list;
    try {
      list = await this.getCandles(TREND_UNIT, market, { force: true });
    } catch (e) {
      if (this.state.running) this.handleDataError(e);
      return;
    } finally {
      this.refreshing = false;
    }
    if (!this.state.running) return;
    this.syncDay();
    // 받는 사이 9시가 지났으면 끝나지 않은 봉일 수 있어 다시 받는다
    if (review && asked === dayOf(this.now())) {
      this.applyReview(list);
      await this.evaluate();
      if (!this.state.running) return;
    }
    if (!check) return;
    const quote = this.quotes.fresh(market);
    if (seq !== this.checkSeq || !quote || quote.since !== this.segment) return; // 그사이 끊겼거나 날이 바뀌었으면 다시 받는다
    const prev = this.state.day;
    const next = checkDay(prev, { ...splitDays(list, prev.day), price: quote.price, high: this.seenHigh });
    this.state.day = next;
    if (next.status === 'checking') {
      this.delayCheck();
      if (next.why && !prev.why) this.log('warn', '하루 봉이 모자라 오늘 살 수 있는 날인지 몰라요 — 다시 받을 때까지 사지 않아요');
    } else if (next !== prev) {
      this.log('info', { ready: `오늘 목표가 ${won(next.target)}`, passed: '확인했을 때 이미 목표가를 넘어 오늘은 사지 않아요', rest: '오늘은 쉬는 날이에요(어제 종가가 20일 평균보다 높지 않거나 어제 값이 움직이지 않음)' }[next.status]);
    }
    this.setStatus();
    await this.evaluate();
  }

  /** 쓸 수 있는 하루 봉이 아직 없다: 간격을 늘려 가며 다시 받는다 */
  delayCheck() {
    if (this.now() < this.nextCheckAt) return; // 같은 답으로 9시 판단과 오늘 봉 확인이 함께 부를 수 있다
    this.nextCheckAt = this.now() + CHECK_RETRY_MS[Math.min(this.checkTries, CHECK_RETRY_MS.length - 1)];
    this.checkTries += 1;
  }

  // ---------- 오전 9시 판단 ----------
  /** 9시 판단을 할 때이고 해도 되는지. 지난 주문과 수량 확인이 먼저고, 이미 팔기로 했으면 다시 정하지 않는다 */
  get canReview() {
    const { position, running, sellOnly, pendingOrder } = this.state;
    return running && sellOnly !== 'check' && !pendingOrder && !!position && !position.exit && reviewDue(position, this.now());
  }

  /** 첫 새 시세부터 5분 안에 지난 하루 봉을 받지 못하면 판다 */
  watchReview(price) {
    if (!this.canReview) this.reviewSince = 0;
    else if (!this.reviewSince) this.reviewSince = price ? this.now() : 0;
    else if (this.now() - this.reviewSince >= REVIEW_WAIT_MS) this.sellByReview('late');
  }

  /** 방금 받은 하루 봉으로 하루 더 들고 갈지 정해 저장한다 */
  applyReview(days) {
    if (!this.canReview) return; // 받는 사이 손절선에 닿았거나 팔렸다
    const { position: pos } = this.state;
    const r = reviewHold({ position: pos, days, now: this.now(), feeRate: this.feeRate });
    if (r.action === 'wait') this.delayCheck();
    else if (r.action === 'sell') this.sellByReview(r.why);
    else {
      this.reviewSince = 0;
      pos.kept = r.day;
      delete pos.failTold;
      this.state.day = endDay(this.state.day, 'kept'); // 하루 더 들고 가는 날은 손절하거나 직접 팔아도 다시 사지 않는다
      this.saveNow();
      const price = this.quotes.freshPrice(pos.market) || days.find((d) => d.t === r.day).c;
      const pnl = pos.qty * price * (1 - this.feeRate) - pos.cost;
      this.notice('keep', 'info', `하루 더 들고 가요(${heldDays(pos, this.now())}일째) — 이익이고 지난 하루도 올랐어요`, { price, pnl, pnlPct: pnl / pos.cost, stopLine: stopLine(pos.avgPrice), reviewAt: nextReviewAt(pos), dryRun: pos.dryRun });
    }
  }

  /** 9시 판단에서 팔기로 정했다: 값이 어떻게 바뀌어도 다 팔 때까지 판다 */
  sellByReview(why) {
    this.reviewSince = 0;
    this.sellDueAt = this.now(); // 늦은 매도 알림은 팔기로 정한 때부터 센다
    this.state.position.exit = { kind: 'day', at: this.now(), why };
    this.log('info', `9시 판단 — ${{ loss: '이익이 아니라', down: '지난 하루 오르지 않아' }[why] || '지난 하루 값을 받지 못해'} 모두 팔아요`);
    this.saveNow();
  }

  handleDataError(e) {
    // 429는 이 종목만 30초 뒤 다시(요청 줄 전체는 클라이언트가 이미 함께 쉰다)
    // 418(일시 차단)에도 멈추지 않는다: 멈추면 손절도 9시 매도도 하지 못한다. 9시 판단은 5분 안에 못 받으면 판다
    const wait = e?.status === 418 ? BLOCKED_RETRY_MS : e?.status === 429 ? 30000 : 10000;
    this.log('warn', `캔들 조회 실패, ${wait / 1000}초 후 재시도(그동안 새로 사지 않고 파는 것은 계속): ${e?.message || e}`);
    this.nextCheckAt = this.now() + wait;
    this.onDataError(e);
  }

  // ---------- 판단 ----------
  /** 1초마다 호출. 시세가 뜸해도 9시와 8시 30분을 놓치지 않는다 */
  async heartbeat() {
    if (!this.state.running) {
      // 정지한 봇도 결과를 모르는 주문은 끝까지 확인한다: 모르는 채로 두면 다른 몫이 그 코인을 사지 못하고 원화도 맞출 수 없다. 새 주문은 내지 않는다
      if (this.state.pendingOrder) this.pendingCheckAt ||= this.state.pendingOrder.at + PENDING_SETTLE_MS;
      await this.recheckPending();
      return;
    }
    await this.checkResume();
    await this.recheckPending();
    await this.evaluate();
    this.noteLateSell();
    if (this.state.running) await this.refreshDay();
  }

  /** 시세 끊김이나 결과를 모르는 주문처럼 매도 실패로 잡히지 않는 까닭으로 오래 못 팔 때도 알린다. 매도 한 건에 한 번만 */
  noteLateSell() {
    const pos = this.state.position;
    const due = this.state.running && this.state.sellOnly !== 'check' && pos && (pos.exit || reviewDue(pos, this.now()));
    if (!due) this.sellDueAt = 0;
    else if (!this.sellDueAt) this.sellDueAt = this.now();
    else if (!pos.failTold && this.now() - this.sellDueAt >= SELL_LATE_MS) {
      pos.failTold = true;
      this.saveNow();
      const why = this.state.pendingOrder ? '주문 결과를 확인하지 못했어요' : this.quotes.freshPrice(pos.market) ? '주문이 되지 않아요' : '새 시세를 받지 못해요';
      this.notice('sell-fail', 'warn', `${pos.exit ? '팔 때가 5분 넘게 지났는데 팔지 못했어요' : '오전 9시 판단을 5분 넘게 하지 못했어요'}(${why}) — 계속 다시 시도해요`, { dryRun: pos.dryRun, kept: pos.kept });
    }
  }

  /** 새 시세마다 호출. 판단은 1초에 한 번이지만 목표가나 손절선에 닿은 시세는 바로 본다 */
  onPrice() {
    if (!this.state.running) return;
    const quote = this.quotes.fresh(this.config.market);
    if (!quote) return;
    const { price } = quote;
    this.seenHigh = Math.max(this.seenHigh, price);
    const { position, day } = this.state;
    const hit = position ? this.latchStop(price) : day.status === 'ready' && reached(price, day.target);
    const now = this.now();
    if (!hit && Math.abs(now - this.lastPriceEval) < PRICE_THROTTLE_MS) return;
    this.lastPriceEval = now;
    this.evaluate().catch((e) => this.log('error', `평가 오류: ${e.message}`));
  }

  /** 손절선에 닿았으면 적어 둔다: 주문 중이거나 매도가 실패한 뒤 값이 되올라도 다 팔 때까지 판다 */
  latchStop(price) {
    const { position } = this.state;
    if (position.exit || !stopHit(position.avgPrice, price)) return false;
    position.exit = { kind: 'stop', at: this.now() };
    return true;
  }

  async evaluate() {
    // 시세를 한 번도 못 받았으면 지금이 몇 시인지도 믿을 수 없다
    if (!this.state.running || this.busy || !this.quotes.ready) return;
    this.busy = true;
    try {
      const quote = this.quotes.fresh(this.config.market);
      this.syncDay();
      this.noteGap(quote);
      const now = this.now();
      const price = quote?.price || 0;
      const { position } = this.state;
      this.seenHigh = Math.max(this.seenHigh, price);
      if (position && price) this.latchStop(price);
      this.watchReview(price);
      const { day } = this.state;
      if (day.status === 'ready' && day.touchedAt && now - day.touchedAt > BUY_WINDOW_MS) this.closeDay(endDay(day, 'failed'), '5분 안에 매수 주문을 내지 못해 오늘은 사지 않아요', 'warn');
      else if (day.status === 'ready' && (this.blocked || this.desk.block()) && reached(price, day.target)) this.closeDay(passDay(day, 'blocked'), '목표가에 닿았지만 새로 살 수 없는 상태라 오늘은 사지 않아요');
      const result = { ...decide({ day: this.state.day, now, price, position }), price, at: now };
      this.lastResult = result;
      this.emit('evaluate', result);
      if (result.action === 'buy' && now >= this.buyPausedUntil) {
        if (!day.touchedAt) this.state.day = { ...day, touchedAt: now };
        await this.orderLock(() => this.doBuy());
      } else if (result.action === 'sell' && this.state.sellOnly !== 'check' && now >= this.sellPausedUntil) {
        const r = await this.orderLock(() => this.doSell('auto', position));
        if (!r.ok && !r.wait) this.noteSellFail(position, result.kind);
      } else {
        this.persistQuiet();
      }
    } finally {
      this.busy = false;
    }
  }

  /** 오늘 새 매수를 끝낸다 */
  closeDay(day, msg, kind = 'info') {
    this.state.day = day;
    this.log(kind, msg);
    this.setStatus();
  }

  /** 자동 매도가 실패했을 때(결과를 확인하는 중이면 아직 실패가 아니다). 매도 한 건에 한 번만 알린다 */
  noteSellFail(pos, kind) {
    if (!this.state.running || this.state.position !== pos || this.state.pendingOrder || pos.failTold) return;
    pos.failTold = true;
    this.saveNow();
    this.notice('sell-fail', 'warn', `${sellName(kind)}에 실패했어요 — ${this.ledgerLost ? LEDGER_LOST_MSG : '다시 시도해요'}`, { dryRun: pos.dryRun, kept: pos.kept, lost: this.ledgerLost });
  }

  // ---------- 기록 확인 ----------
  /** 실거래로 시작할 때 업비트 잔고가 기록보다 적으면 알린다(매도는 실제 잔고만큼만 나간다) */
  async checkHeld() {
    const pos = this.state.position;
    if (!pos || pos.dryRun || this.broker.kind !== 'live') return;
    try {
      const c = (await this.broker.getBalance()).coins[coinOf(pos.market)];
      const have = (c?.qty || 0) + (c?.locked || 0);
      const need = floor8(pos.qty + this.desk.other(pos.market).sure);
      if (have < need * 0.999) this.log('warn', `업비트 잔고(${have})가 봇 기록(${need})보다 적어요 — 실제 잔고만큼만 매도해요`);
    } catch (e) {
      // 잔고 확인 실패는 매도 때 다시 확인한다
    }
  }

  /** 봇이 산 수량: 보유분 + 자투리 */
  get botQty() {
    return floor8((this.state.position?.qty || 0) + (this.state.dust?.qty || 0));
  }

  /** 든 것이 시험 모드(DRY_RUN)로 산 것인지 */
  get dryHeld() {
    return !!(this.state.position || this.state.dust)?.dryRun;
  }

  /** 실거래: 봇 기록의 수량이 서버 장부와 같은지. 다르면 새 매수만 멈춘다. 확인할 수 없으면(체결 처리 중 등) 그냥 둔다 */
  async checkLedger() {
    const pos = this.state.position;
    if (!pos || this.state.buyBlock || !this.broker.ledgerQty) return;
    let qty = null;
    try {
      qty = await this.broker.ledgerQty(this.slotId, pos.dryRun);
    } catch (e) {
      return; // 다음에 시작할 때 다시 본다
    }
    if (qty == null || this.state.position !== pos || this.state.pendingOrder || Math.abs(qty - this.botQty) <= qtyTolerance(this.botQty)) return;
    this.state.buyBlock = `서버 장부의 보유 수량(${qty})이 봇 기록(${this.botQty})과 달라요`;
    this.ledgerLost = !(qty > 0);
    this.log('error', `${this.state.buyBlock} — 새 매수를 멈췄어요${this.ledgerLost ? `. ${LEDGER_LOST_MSG}` : '(매도는 계속). 확인한 뒤 정지했다 다시 시작하세요'}`);
    this.setStatus();
  }

  // ---------- 결과를 모르는 주문 ----------
  /** 주문을 보내기 전에 남긴다. 저장까지 끝나야 돌아온다 */
  notePending(p) {
    this.state.pendingOrder = { market: this.config.market, at: this.now(), identifier: this.broker.identifier?.(this.slotId) || '', ...p };
    this.commit();
    return { tag: this.slotId, identifier: this.state.pendingOrder.identifier || undefined };
  }

  /** 주문을 보내고 답을 기다린다 */
  async send(fn) {
    this.sending = true;
    try {
      return await fn();
    } finally {
      this.sending = false;
    }
  }

  /** 결과를 놓친 주문을 30초마다 다시 확인한다. 줄을 서므로 보내는 중인 주문은 건드리지 않는다 */
  async recheckPending() {
    if (!this.pendingCheckAt || this.now() < this.pendingCheckAt) return;
    this.pendingCheckAt = this.now() + PENDING_SETTLE_MS;
    await this.orderLock(async () => {
      try {
        await this.resolvePending();
      } catch (e) {
        return; // 아직 모른다. 그동안 새 주문을 내지 않는다
      }
      if (!this.state.pendingOrder) this.pendingCheckAt = 0;
    });
  }

  /**
   * 결과를 모르는 지난 주문을 업비트에 묻는다(주문 번호나 보내기 전에 정한 식별자로). 잔고 차이로 짐작하지 않는다: 다른 몫의 주문과 섞인다
   * 확인하지 못하면 throw(시작·주문을 막는다). 체결되지 않은 매수여도 그날은 다시 사지 않는다
   */
  async resolvePending() {
    const p = this.state.pendingOrder;
    if (!p) return;
    const label = p.side === 'buy' ? '매수' : '매도';
    const r = await this.broker.findFill(p);
    if (this.state.pendingOrder !== p) return;
    const age = this.now() - p.at;
    const wait = () => { throw new Error(`지난 ${label} 주문 결과를 확인하는 중이에요. 30초 뒤 다시 시작하세요`); };
    if (r.state === 'open') throw new Error(`지난 ${label} 주문이 아직 처리 중이에요. 잠시 뒤 다시 시작하세요`);
    if (r.state === 'missing') {
      if (age < PENDING_SETTLE_MS) wait();
      if (!p.missedAt) {
        p.missedAt = this.now();
        this.persist();
        wait();
      }
      if (age < PENDING_LOST_MS || this.now() - p.missedAt < PENDING_SETTLE_MS) wait();
    }
    if (r.estimated && age < PENDING_SETTLE_MS) wait(); // 체결 목록이 늦게 올 수 있다
    const note = `지난 ${label} 주문 확인${r.estimated ? '(가격은 추정)' : ''}`;
    if (r.state !== 'filled') {
      this.state.pendingOrder = null;
      // 팔기로 한 것은 다시 판다
      if (p.side === 'sell' && this.state.position && !this.state.position.exit) this.state.position.exit = { kind: p.kind, at: p.at };
      this.log('info', `지난 ${label} 주문은 체결되지 않은 것으로 확인했어요`);
      this.saveNow();
    } else if (p.side === 'buy') this.applyBuy(r.fill, note, p.at);
    else if (this.state.position) this.applySell(r.fill, note, { held: p.held, kind: p.kind });
    else {
      this.desk.atomic(() => {
        this.state.pendingOrder = null;
        this.desk.addCash(r.fill.krw - r.fill.fee, !!r.fill.dryRun);
      });
      this.saveNow();
    }
  }

  /** 응답을 놓쳐 결과를 모르는 주문: 30초 뒤 확인할 때까지 사고팔지 않는다 */
  noteUnconfirmed(e) {
    if (this.state.pendingOrder && e.uuid) this.state.pendingOrder.uuid = e.uuid;
    this.log('error', `주문 실패: ${e.message}`);
    if (this.state.running) {
      this.pendingCheckAt = this.now() + PENDING_SETTLE_MS;
      this.sellPausedUntil = this.pendingCheckAt;
      this.log('warn', '주문 결과를 확인하는 동안 사고팔지 않아요(30초 뒤 다시 확인)');
      this.setStatus();
    } else this.stop('주문 결과를 확인하지 못했어요 — 업비트에 계속 물어볼게요', 'error');
  }

  // ---------- 매수 ----------
  /** 주문을 보내기 직전에도 사도 되는지: 날짜와 시각, 그날의 상태, 새 시세를 다시 본다 */
  canStillBuy() {
    if (!this.state.running) return false;
    this.syncDay();
    const { day } = this.state;
    const now = this.now();
    return !this.blocked && !this.desk.block() && day.status === 'ready' && canBuyAt(now, day.day) && now - day.touchedAt <= BUY_WINDOW_MS && !!this.quotes.fresh(this.config.market);
  }

  /** 주문이 거래소에 닿지 않은 것이 확실한 실패: 목표가에 처음 닿은 때부터 5분 안이면 30초 뒤 다시 본다 */
  retryBuy(msg, key) {
    this.buyPausedUntil = this.now() + BUY_RETRY_MS;
    if (this.skipKey !== key) this.log('warn', `${msg} · 5분 안에서 30초마다 다시 시도해요`);
    this.skipKey = key;
    this.setStatus();
  }

  /** 방금 판 돈이 잔고에 아직 보이지 않는다: 곧 다시 본다 */
  waitBalance() {
    this.buyPausedUntil = this.now() + BALANCE_RETRY_MS;
    this.setStatus();
  }

  async doBuy() {
    const { market } = this.config;
    // 주문 줄에서 기다리는 사이 바뀌었을 수 있다
    if (!this.canStillBuy()) return;
    const limit = this.limits.canBuy();
    if (!limit.ok) {
      this.closeDay(passDay(this.state.day, 'blocked'), `계좌 하루 한도로 오늘은 사지 않아요 — ${limit.reason}`, 'warn');
      this.onHaltRequest(limit.reason);
      return;
    }
    let bal;
    const asked = this.now();
    try {
      bal = await this.broker.getBalance();
    } catch (e) {
      this.retryBuy(`잔고를 확인하지 못해 매수하지 않음: ${e.message}`, 'balance');
      return;
    }
    if (!this.canStillBuy()) return;
    const plan = this.planBuy(bal, this.feeRate, asked);
    if (plan?.soon) {
      this.waitBalance();
      return;
    }
    if (!plan || plan.wait) {
      this.retryBuy(plan?.wait || TOTAL_UNKNOWN_MSG, 'total');
      return;
    }
    if (!plan.ok) {
      this.state.day = endDay(this.state.day, 'poor');
      this.saveNow();
      this.notice('poor', 'warn', `${poorMsg(plan)} — 오늘은 사지 않아요`);
      return;
    }
    const r = await this.sendBuy(bal, plan, 'target');
    if (r.fail === 'save') this.retryBuy(`산 날짜를 저장하지 못해 매수하지 않음: ${r.error}`, 'save');
    else if (r.fail === 'undelivered') this.retryBuy(`매수 주문이 나가지 않음: ${r.error}`, 'rate');
    else if (r.fail && r.fail !== 'unconfirmed') this.refuseBuy(r.error); // 결과를 모르는 것은 거부가 아니다
  }

  /** 거부된 매수: 오늘은 더 사지 않는다 */
  refuseBuy(error) {
    this.closeDay({ ...this.state.day, status: 'done', why: 'refused' }, `매수 주문이 거부되어 오늘은 사지 않아요: ${error}`, 'error');
  }

  /**
   * 매수 주문 한 번(자동과 바로 매수가 같이 쓴다): 산 날과 주문을 먼저 저장하고 보낸 뒤 체결을 반영한다
   * 결과를 모르면 확인할 때까지 산 날로 둔다. 그 밖의 실패면 그날의 상태를 보내기 전으로 되돌린다
   * @param {'target'|'now'|'trend'} by
   * @returns {Promise<{fail:''|'unconfirmed'|'save'|'undelivered'|'refused'|'cancelled', error?:string}>} cancelled: 업비트가 받았지만 체결 없이 취소됨
   */
  async sendBuy(bal, plan, by) {
    const { market } = this.config;
    this.limits.noteBase(bal.krw);
    const { price } = this.quotes.fresh(market);
    const unmark = this.markBought();
    const undo = (fail, e) => {
      unmark();
      this.state.pendingOrder = null;
      return { fail, error: e.message };
    };
    let opts;
    try {
      opts = this.notePending({ side: 'buy', by, krw: plan.order, price });
    } catch (e) {
      return undo('save', e);
    }
    let fill;
    try {
      fill = await this.send(() => this.broker.marketBuy(market, plan.order, price, opts));
    } catch (e) {
      if (e.code === 'unconfirmed') {
        this.noteUnconfirmed(e);
        return { fail: 'unconfirmed', error: e.message };
      }
      return undo(undelivered(e) ? 'undelivered' : e.code === 'cancelled' ? 'cancelled' : 'refused', e);
    }
    this.applyBuy(fill, '매수 체결');
    return { fail: '' };
  }

  /** 오늘 산 것으로 적는다. 돌려준 함수를 부르면 되돌린다 */
  markBought() {
    const before = this.state.day;
    this.state.day = endDay(before, 'bought');
    return () => { this.state.day = before; };
  }

  // ---------- 바로 매수 ----------
  /** [바로 매수]로 살 수 없는 까닭. 살 수 있으면 ''. plan: 쓸 돈(모르면 null, 아직 보지 않으면 생략) */
  buyNowWhy(plan, ordering = this.busy) {
    const { quotes, limits, state } = this;
    return buyNowBlock({
      state, now: this.now(), priced: !quotes.skewed && !!quotes.fresh(this.config?.market), ordering, plan,
      lossHalted: limits.lossHalted, ...this.buyNowAccount()
    });
  }

  /**
   * [바로 매수] 버튼: 목표가와 20일 평균을 보지 않고 지금 값에 그날의 몫만큼 한 번 산다. 실패해도 다시 내지 않는다
   * @param {number} seen 사용자가 확인 창에서 본 값
   * @returns {Promise<{ok:boolean, error?:string, code?:string, price?:number}>} code 'price_moved'면 price로 다시 묻는다
   */
  async buyNow(seen) {
    if (!(typeof seen === 'number' && Number.isFinite(seen) && seen > 0)) return { ok: false, error: '확인한 가격이 없어 사지 않았어요' };
    const why = this.buyNowWhy();
    if (why) return { ok: false, error: why };
    this.busy = true;
    try {
      return await this.orderLock(() => this.doBuyNow(seen));
    } finally {
      this.busy = false;
    }
  }

  async doBuyNow(seen) {
    const no = (error, extra) => ({ ok: false, error, ...extra });
    // 주문 줄이나 잔고를 기다리는 사이 바뀌었을 수 있다
    let why = this.buyNowWhy(undefined, false);
    if (why) return no(why);
    let bal;
    const asked = this.now();
    try {
      bal = await this.broker.getBalance();
    } catch (e) {
      return no(`잔고를 확인하지 못해 사지 않았어요: ${e.message}`);
    }
    why = this.buyNowWhy(undefined, false);
    if (why) return no(why);
    const plan = this.planBuy(bal, this.feeRate, asked);
    if (plan?.wait) return no(plan.wait);
    why = this.buyNowWhy(plan, false);
    if (why) return no(why);
    const price = this.quotes.freshPrice(this.config.market);
    if (priceMoved(seen, price)) return no('값이 1% 넘게 달라져 사지 않았어요', { code: 'price_moved', price });
    this.syncDay();
    const r = await this.sendBuy(bal, plan, 'now');
    if (!r.fail) return { ok: true };
    if (r.fail === 'unconfirmed') return no(ORDERING_MSG, { code: 'unconfirmed' });
    if (r.fail === 'cancelled') this.refuseBuy(r.error);
    else {
      this.log('warn', `바로 매수를 하지 못했어요: ${r.error}`);
      this.saveNow();
    }
    return no(`사지 못했어요: ${r.error}`);
  }

  /**
   * 매수 체결 반영. 까닭(목표가 도달·바로 매수·추세)은 보낸 주문에 적어 둔 것을 쓴다. at: 주문을 보낸 시각. 나중에 확인한 주문도 산 날은 보낸 때로 정한다
   * 수량, 쓴 돈, 이 몫의 현금, 보낸 주문을 한 번에 저장한다. 중간에 꺼져 코인만 늘고 현금은 그대로인 일이 없게 한다
   */
  applyBuy(fill, msg, at = this.state.pendingOrder.at) {
    this.desk.atomic(() => {
      const { by } = this.state.pendingOrder;
      this.skipKey = '';
      this.state.pendingOrder = null;
      this.state.position = openPosition(fill, at, fill.market);
      this.desk.addCash(-(fill.krw + fill.fee), !!fill.dryRun);
      this.noteBought();
      this.limits.recordOrder(fill.dryRun);
      this.log('buy', `${fill.dryRun ? '[DRY-RUN] ' : ''}${msg} (${BUY_REASONS[by] || BUY_REASON})`, {
        buy: BUY_REASONS[by] ? by : 'target', price: fill.price, qty: fill.qty, krw: fill.krw, fee: fill.fee, trade: this.state.tradeNo, ...this.buyExtra(fill), dryRun: !!fill.dryRun
      });
      this.emit('fill', fill);
    });
    this.saveNow();
  }

  /** 산 것이 체결됐을 때 바꿀 것(추세 봇이 쓴다) */
  noteBought() {}

  /** 매수 기록과 알림에 붙이는 값 */
  buyExtra(fill) {
    return { stopLine: stopLine(fill.price), sellAt: nextReviewAt(this.state.position) };
  }

  // ---------- 매도 ----------
  /** 매도 오류: 간격을 늘려 가며(5초~1분) 다 팔 때까지 다시 낸다. 멈추지 않는다 */
  onSellError(e) {
    if (e.code === 'unconfirmed') {
      this.noteUnconfirmed(e);
      return;
    }
    this.state.pendingOrder = null;
    this.orderErrors += 1;
    this.sellPausedUntil = this.now() + Math.min(SELL_RETRY_MAX_MS, SELL_RETRY_MS * 2 ** (this.orderErrors - 1));
    // 오래 이어지면 로그가 쏟아지지 않게 10번에 한 번만 남긴다
    if (this.orderErrors <= 3 || this.orderErrors % 10 === 0) this.log('error', `주문 실패${this.orderErrors > 3 ? `(${this.orderErrors}번째)` : ''}: ${e.message}`);
    this.setStatus();
  }

  /**
   * 시장가 전량 매도(자투리 포함). 주문 줄(orderLock) 안에서 부른다
   * @param {'auto'|'manual'} by auto면 까닭을 지금 다시 정한다
   * @param {object} [expect] 이 보유분일 때만 판다
   * @returns {Promise<{ok:boolean, error?:string, wait?:boolean}>} wait: 실패가 아니라 잔고가 체결을 따라올 때까지 기다리는 것
   */
  async doSell(by, expect) {
    const pos = this.state.position;
    const fail = (error) => ({ ok: false, error });
    if (!pos || (expect && pos !== expect)) return fail('그 사이 보유분이 바뀌어 팔지 않았어요');
    const auto = by === 'auto';
    try {
      await this.resolvePending();
    } catch (e) {
      this.log('warn', e.message);
      this.sellPausedUntil = Math.max(this.now() + SELL_RETRY_MS, this.pendingCheckAt);
      return fail(e.message);
    }
    if (this.state.position !== pos) return fail('그 사이 보유분이 바뀌어 팔지 않았어요');
    let coin = null;
    const asked = this.now();
    if (!pos.dryRun) {
      try {
        coin = (await this.broker.getBalance()).coins[coinOf(pos.market)] || { qty: 0 };
      } catch (e) {
        this.onSellError(e);
        return fail(e.message);
      }
    }
    if (auto && !this.state.running) return fail('그 사이 정지해 팔지 않았어요');
    // 직접 매도는 시세가 끊겨도 실거래면 낸다(가격은 기록용이다)
    const price = this.quotes.freshPrice(pos.market) || (auto || this.broker.kind === 'paper' ? 0 : this.quotes.price(pos.market));
    if (!price) return fail('새 시세를 받지 못해 팔 수 없어요. 시세가 다시 연결되면 하세요');
    const kind = auto ? this.sellKindOf(pos, price) : 'manual';
    if (!kind) return fail('팔 때가 아니에요');
    const total = this.botQty;
    // 업비트에는 두 몫이 합쳐져 있다. 다른 몫의 것을 뺀 나머지가 이 몫이 팔 수 있는 전부다
    const have = coin ? floor8((coin.qty || 0) + (coin.locked || 0)) : 0;
    const other = coin ? this.desk.other(pos.market) : { qty: 0, sure: 0 };
    const mine = coin ? floor8(Math.min(total, have - other.sure)) : total;
    const qty = coin ? floor8(Math.min(mine, coin.qty || 0)) : total;
    const short = total - mine > this.slack(total, price);
    // 잔고는 체결보다 늦게 바뀔 수 있다. 모자란 것이 확실해지기 전에는 있는 만큼만 팔고 기록은 그대로 둔 채 다시 본다
    const missing = floor8(total + other.sure - have);
    const sure = !!coin && this.desk.sureShort(pos.market, missing, this.slack(total, price), asked) && short;
    // 두 몫이 함께 들고 있으면 누구 것이 없어졌는지 모르므로 기록을 줄이지 않는다(사용자가 고른다)
    const open = sure && other.qty > 0;
    if (sure) this.desk.noteShort(pos.market, missing, open);
    const held = open || (short && !sure) ? total : mine; // 이 몫으로 볼 수량(봇 기록을 넘지 않음)
    if (!canSell(qty, price)) {
      if (short && !sure && canSell(total, price)) {
        this.sellPausedUntil = this.now() + BALANCE_RETRY_MS;
        return { ...fail(BALANCE_WAIT_MSG), wait: true };
      }
      const error = !canSell(held, price) ? ''
        : canSell(mine, price) ? '팔 코인이 업비트의 다른 주문에 묶여 있어요 — 업비트에서 미체결 주문을 확인하세요'
          : '업비트 수량이 기록보다 적어 팔 수 있는 만큼이 없어요 — 화면에서 어느 몫에서 뺄지 골라 주세요';
      if (error) {
        this.onSellError(new Error(error));
        return fail(error);
      }
      return fail(await this.closeUnsellable(pos, held, price));
    }
    let fill;
    let opts = { tag: this.slotId };
    try {
      if (!pos.dryRun) {
        try {
          opts = this.notePending({ side: 'sell', market: pos.market, qty, price, held, kind });
        } catch (e) {
          // 저장이 안 돼도 매도는 한다(사용자가 시켰거나 봇이 팔 때가 됐다)
          this.log('warn', `상태 저장 실패(${e.message}) — 매도는 계속해요`);
          opts.identifier = this.state.pendingOrder.identifier || undefined;
        }
      }
      fill = await this.send(() => this.broker.marketSell(pos.market, qty, price, opts));
    } catch (e) {
      this.onSellError(e);
      if (e.code === 'over_position') await this.fitLedger(pos);
      else this.ledgerLost = false;
      return fail(this.ledgerLost ? `서버 장부에 이 몫의 기록이 없어요 — ${LEDGER_LOST_MSG}` : e.message);
    }
    this.applySell(fill, `매도 체결 (${sellName(kind)})`, { held, kind });
    this.ledgerLost = false;
    if (sure && !open) await this.stopShort('업비트에 있는 만큼만 팔고 봇 기록을 맞췄어요(직접 파셨을 수 있음)');
    return { ok: true };
  }

  /** 지금 팔아야 하는 까닭 */
  sellKindOf(position, price) {
    return sellKind({ position, price });
  }

  /** 코인이 모자랐던 몫: 서버 장부도 봇 기록에 맞추고, 멈춰서 사람에게 알린다 */
  async stopShort(what) {
    this.saveNow();
    this.log('warn', what);
    await this.trimLedger();
    if (this.state.running) this.stop(SHORT_STOP_MSG, 'error');
    this.saveNow();
  }

  /** 서버 장부의 이 몫을 봇 기록까지 줄인다. 실패하면 다음에 시작할 때 다시 견준다 */
  async trimLedger() {
    try {
      await this.broker.trimLedger?.(this.slotId, this.config.market, this.botQty);
    } catch (e) {
      this.log('warn', `서버 장부를 맞추지 못했어요: ${e.message}`);
    }
  }

  /**
   * 직접 팔아 없어진 수량을 이 몫의 기록에서 뺀다(화면의 [단타에서 빼기]·[추세에서 빼기]). 주문 줄 안에서 부른다
   * @returns {number} 뺀 수량
   */
  async dropMissing(qty) {
    const total = this.botQty;
    const cut = Math.min(total, qty);
    if (!(cut > 0) || this.state.pendingOrder) return 0;
    const left = floor8(total - cut);
    const price = this.quotes.price(this.config.market);
    if (left > 0 && this.state.position && !(price > 0 && left * price < 1)) this.keepQty(left);
    else if (left > 0 && !this.state.position) this.state.dust = { ...this.state.dust, qty: left, cost: this.state.dust.cost * (left / total) };
    else {
      this.state.dust = null;
      if (this.state.position) this.endTrade('manual', null, 0);
    }
    this.log('warn', `업비트에서 없어진 ${floor8(cut)}개를 이 몫의 기록에서 뺐어요 — 남은 수량 ${this.botQty}개`);
    this.saveNow();
    await this.trimLedger();
    return cut;
  }

  /** 봇이 산 수량을 실제 수량(left)으로 줄인다. 원가는 수량 비율로 나눈다. 보유분을 먼저 채우고 남는 것이 자투리다 */
  keepQty(left) {
    const { position: pos, dust } = this.state;
    const total = this.botQty;
    const unit = (pos.cost + (dust?.cost || 0)) / total;
    const mine = Math.min(pos.qty, left);
    const rest = floor8(left - mine);
    this.state.position = { ...pos, qty: mine, cost: unit * mine };
    this.state.dust = rest > 0 ? { market: pos.market, qty: rest, cost: unit * rest, dryRun: pos.dryRun } : null;
  }

  /** 서버가 '봇이 산 수량보다 많다'며 매도를 거부했을 때: 기록을 장부 수량으로 줄여 다음 시도에 팔리게 한다(그대로 두면 끝없이 거부된다) */
  async fitLedger(pos) {
    let qty = null;
    try {
      qty = await this.broker.ledgerQty?.(this.slotId, pos.dryRun);
    } catch (e) {
      return; // 다음 매도 때 다시 본다
    }
    const had = this.botQty;
    this.ledgerLost = qty === 0 && had > 0;
    if (!(qty > 0 && qty < had) || this.state.position !== pos) return;
    this.keepQty(qty);
    this.log('warn', `서버 장부의 보유 수량(${qty})이 봇 기록(${had})보다 적어 장부에 맞췄어요`);
    this.saveNow();
  }

  /**
   * 있는 것을 다 모아도 5,000원보다 작아 업비트가 팔아 주지 않을 때
   * 기록대로 있으면 자투리로 옮기고 이번 매매를 끝낸다. 기록보다 적으면(직접 팔았을 수 있음) 있는 만큼만 남기고 멈춰 사람에게 알린다
   * @returns {string} 화면에 보여 줄 까닭
   */
  async closeUnsellable(pos, held, price) {
    const missing = this.botQty - held > this.slack(this.botQty, price);
    if (missing) this.keepQty(held);
    this.toDust(held);
    this.endTrade('small', null, 0);
    if (!missing) {
      this.log('warn', `${TOO_SMALL_MSG} — 자투리로 두었다가 다음에 팔 때 함께 팔아요`, { price, qty: held });
      this.saveNow();
      return TOO_SMALL_MSG;
    }
    const what = held > 0 ? `업비트에 이 코인이 ${held}개만 있어 봇 기록을 맞췄어요(직접 파셨을 수 있음)` : '업비트에 이 코인이 없어 봇 기록을 비웠어요(직접 파셨을 수 있음)';
    await this.stopShort(what);
    return SHORT_STOP_MSG;
  }

  /** 팔고 남은 것을 모두 자투리로 옮긴다 */
  toDust(left) {
    const { position: pos, dust } = this.state;
    const cost = left > 0 ? (pos.cost + (dust?.cost || 0)) * (left / this.botQty) : 0;
    this.state.dust = left > 0 ? { market: pos.market, qty: left, cost, dryRun: pos.dryRun } : null;
  }

  /** 이번 매매를 끝낸다. 손절했거나 직접 판 날은 다시 사지 않는다 */
  endTrade(kind, pnl, pnlPct) {
    this.syncDay();
    const why = kind === 'small' ? this.state.position.exit?.kind : kind;
    this.state.position = null;
    this.state.tradeNo += 1;
    this.state.last = { day: dayOf(this.now()), kind, pnl, pnlPct };
    if (why === 'manual' || why === 'stop') this.state.day = endDay(this.state.day, why);
  }

  /** 매도 체결 반영. 5,000원 넘게 남았으면 다 팔 때까지 계속 팔고, 그보다 작으면 자투리로 옮긴다. held: 팔기 전 실제로 있던 수량 */
  applySell(fill, msg, { held, kind }) {
    const pos = this.state.position;
    const total = this.botQty;
    const cost = pos.cost + (this.state.dust?.cost || 0);
    this.orderErrors = 0;
    const soldCost = cost * Math.min(1, fill.qty / total);
    const pnl = realizedPnl({ net: fill.krw - fill.fee, cost, soldQty: fill.qty, boughtQty: total });
    // 여러 번에 나눠 팔렸으면 모두 더해 알린다
    const sum = { pnl: (pos.sold?.pnl || 0) + pnl, cost: (pos.sold?.cost || 0) + soldCost };
    const left = floor8(held - fill.qty);
    const part = left * fill.price >= MIN_ORDER_KRW;
    const trade = this.state.tradeNo;
    const noBar = kind === 'day' && ['late', 'missing'].includes(pos.exit?.why);
    this.desk.atomic(() => {
      this.state.pendingOrder = null;
      this.state.realizedPnl += pnl;
      this.desk.addCash(fill.krw - fill.fee, !!fill.dryRun);
      if (part) {
        this.keepQty(left);
        Object.assign(this.state.position, { sold: sum, exit: pos.exit || { kind, at: this.now() } });
        this.sellPausedUntil = this.now() + SELL_RETRY_MS;
      } else {
        this.toDust(left * fill.price >= 1 ? left : 0); // 1원어치도 안 되는 나머지는 소수 자리 반올림으로 본다
        this.endTrade(kind, sum.pnl, sum.pnl / sum.cost);
      }
      this.log('sell', `${fill.dryRun ? '[DRY-RUN] ' : ''}${msg}${noBar ? ` · ${NO_BAR_REASON}` : ''}`, {
        price: fill.price, qty: fill.qty, krw: fill.krw, fee: fill.fee, pnl, pnlPct: soldCost > 0 ? pnl / soldCost : 0, sell: kind, part, trade, dryRun: !!fill.dryRun
      });
      this.emit('fill', fill);
      this.limits.recordOrder(fill.dryRun);
      this.limits.recordPnl(pnl, soldCost, fill.dryRun);
      if (fill.dryRun) this.state.dryPnl = (this.state.dryPnl || 0) + pnl;
    });
    this.saveNow();
    if (part || kind === 'manual') return;
    this.notice(kind, 'info', this.soldText(kind, noBar, pos), { ...(noBar ? { why: NO_BAR_REASON } : {}), ...(pos.exit?.why ? { exitWhy: pos.exit.why } : {}), trade, pnl: sum.pnl, pnlPct: sum.pnl / sum.cost, dryRun: !!fill.dryRun });
  }

  soldText(kind, noBar) {
    return kind === 'stop' ? `손절 — 산 가격에서 ${STOP_PCT}% 내려와 모두 팔았어요. 오늘은 다시 사지 않아요` : `9시 매도 — ${noBar ? NO_BAR_REASON : '모두 팔았어요'}`;
  }

  /**
   * [매도] 버튼(정지 상태에서도 된다). 봇은 멈추지 않고 다음 날을 기다린다
   * @returns {Promise<{ok:boolean, error?:string}>}
   */
  async sellPosition() {
    const pos = this.state.position;
    if (!pos) return { ok: false, error: '보유분이 없어요' };
    if (this.busy) return { ok: false, error: '주문을 처리하는 중이에요. 잠시 뒤 다시 누르세요' };
    this.busy = true;
    try {
      return await this.orderLock(() => this.doSell('manual', pos));
    } finally {
      this.busy = false;
    }
  }

  reset() {
    this.state = freshSlotState();
    this.setStatus();
  }
}
