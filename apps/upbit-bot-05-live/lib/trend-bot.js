// TrendEngine: 추세 몫의 종목 하나. 주문·기록·확인은 BotEngine에서 물려받고, 판단은 trend.js로만 한다
// 물려받지 않는 것: 손절, 단타의 9시 판단, 목표가 매수와 [바로 매수], 5분 뒤 매도. 하루 한 번 오전 9시에만 정하고, 봉을 못 받으면 사지도 팔지도 않는다
import { BotEngine, BUY_RETRY_MS, CHECK_DELAY_MS, PRICE_THROTTLE_MS, SELL_LATE_MS } from './bot.js';
import { TREND_UNIT, TOTAL_UNKNOWN_MSG, dayOf, poorMsg } from './strategies.js';
import { BAR_AGAIN_MS, BAR_LATE_MS, TREND_WHY, barsDiffer, freshTrend, judgeDays } from './trend.js';
import { DAY_MS } from './candles.js';
import { freshSlotState } from './slots.js';

export const TREND_NAME = '추세';
export const NO_BUY_NOW_MSG = '추세 몫에는 바로 매수가 없어요';
export const BUY_MISSED_MSG = '9시 30분까지 사지 못했어요';

export class TrendEngine extends BotEngine {
  /**
   * desk에 더 쓰는 것: trendBuy() 새로 사기를 켰는지, trendReady() 앞 단계(매도·맞추기)가 끝나 살 금액을 정했는지
   */
  constructor(o) {
    super(o);
    this.state = { ...freshSlotState('trend'), ...(o.state || {}) };
    this.state.trend = { ...freshTrend(), ...(this.state.trend || {}) };
    this.barLateFrom = 0; // 9시 판단을 해야 하는데 못 하고 있기 시작한 시각
    this.barSeen = null; // 9시 5분이 지나도 전날 종가와 다른 어제 봉 { day, at, key }
    this.barLateTold = 0; // 봉을 못 받은 것을 알린 날
    this.startedAt = 0;
  }

  get name() {
    return TREND_NAME;
  }

  /** 오늘 9시 판단을 아직 하지 않았는지 */
  get due() {
    return dayOf(this.now()) > this.state.trend.day;
  }

  /** 9시에 볼 봉을 5분 넘게 못 받고 있는지 */
  get barLate() {
    return this.barLateFrom > 0 && this.now() - Math.max(this.barLateFrom, dayOf(this.now())) >= BAR_LATE_MS;
  }

  /** 살 신호가 있고 아직 살 수 있는 시각인지 */
  get wantsBuy() {
    const { trend, position } = this.state;
    const now = this.now();
    return !position && trend.act === 'buy' && trend.day === dayOf(now) && now < trend.buyUntil;
  }

  async start(o) {
    this.startedAt = this.now();
    this.barLateFrom = 0;
    await super.start(o);
  }

  // ---------- 단타의 하루 상태는 쓰지 않는다 ----------
  recheck() {
    this.checkSeq += 1;
    this.checkTries = 0;
    this.nextCheckAt = 0;
  }

  syncDay() {}

  noteGap() {
    this.state.lastBeat = this.now();
  }

  latchStop() {
    return false;
  }

  sellKindOf(position) {
    return position?.exit?.kind || '';
  }

  // ---------- 오전 9시 판단 ----------
  async refreshDay() {
    const now = this.now();
    const asked = dayOf(now);
    const { sellOnly, pendingOrder } = this.state;
    if (!this.state.running || !this.due || sellOnly === 'check' || !this.quotes.ready) {
      this.barLateFrom = 0;
      return;
    }
    this.barLateFrom ||= now;
    this.noteLateBar(now, asked);
    // 결과를 모르는 주문이 있으면 들고 있는지 모르므로 그것부터 확인한다
    if (this.refreshing || pendingOrder || now < this.nextCheckAt || now < asked + CHECK_DELAY_MS) return;
    this.refreshing = true;
    let list;
    try {
      list = await this.getCandles(TREND_UNIT, this.config.market, { force: true });
    } catch (e) {
      if (this.state.running) this.handleDataError(e);
      return;
    } finally {
      this.refreshing = false;
    }
    // 9시 앞에 청한 답에는 끝나지 않은 봉이 있을 수 있다
    if (!this.state.running || asked !== dayOf(this.now()) || this.state.pendingOrder || !this.due) return;
    const { state } = this;
    const pos = state.position;
    const settled = this.barSettled(list, asked, now);
    const next = judgeDays({ trend: state.trend, list, now: this.now(), held: !!pos, noBuy: !!state.last?.manual && state.last.day === asked, settled });
    if (!next) {
      this.delayCheck();
      return;
    }
    if (settled) this.log('info', '업비트가 적은 전날 종가와 어제 봉의 종가가 달라, 두 번 같게 받은 어제 봉으로 판단해요');
    this.barSeen = null;
    state.trend = next;
    this.checkTries = 0;
    this.barLateFrom = 0;
    this.skipKey = '';
    this.buyPausedUntil = 0;
    if (next.act === 'sell') {
      this.sellDueAt = this.now();
      if (!pos.exit) pos.exit = { kind: 'trend', at: this.now(), why: next.why };
      this.log('info', `9시 추세 판단 — ${TREND_WHY[next.why]}. 모두 팔아요`);
    } else this.log('info', `9시 추세 판단 — ${{ hold: '계속 들고 가요', buy: '사는 날이에요' }[next.act] || this.restText(next.why)}`);
    this.saveNow(); // 정한 것을 주문보다 먼저 저장한다
    if (next.why === 'late' && next.act === 'rest') this.noteMissed();
    await this.evaluate();
  }

  /** 9시 5분이 지나도 '전날 종가'가 어제 봉과 다를 때: 1분 넘게 띄워 새로 받은 어제 봉이 두 번 같으면 끝난 봉으로 본다. asked: 이 봉을 청한 시각 */
  barSettled(list, today, asked) {
    if (asked < today + BAR_LATE_MS || !barsDiffer(list, today)) {
      this.barSeen = null;
      return false;
    }
    const { o, h, l, c } = list.find((d) => d.t === today - DAY_MS);
    const key = [o, h, l, c].join();
    const seen = this.barSeen;
    if (seen?.day === today && seen.key === key && asked >= seen.at) return asked - seen.at >= BAR_AGAIN_MS;
    this.barSeen = { day: today, at: asked, key };
    return false;
  }

  restText(why) {
    return {
      ma50: '어제 종가가 50일 평균 이하라 사지 않아요', ma10: '어제 종가가 10일 평균 아래라 사지 않아요', high10: '최근 10일 최고 종가보다 낮아 아직 다시 사지 않아요',
      manual: '오늘 직접 팔아 사지 않아요', late: '9시 30분이 지나 오늘은 사지 않아요'
    }[why] || '오늘은 사지 않아요';
  }

  /** 봉을 5분 넘게 못 받았으면 하루 한 번 알린다. 그동안 사지도 팔지도 않는다 */
  noteLateBar(now, today) {
    if (this.barLateTold === today || !this.barLate) return;
    this.barLateTold = today;
    this.notice('bar-late', 'warn', '오전 9시 판단을 못 했어요 — 계속 다시 받아요. 그동안 사고팔지 않아요', { dryRun: !!this.state.position?.dryRun });
  }

  /** 살 신호가 있었는데 9시 30분까지 못 샀다. 사기를 꺼 두었거나, 파는 것만 하거나, 9시 30분이 지나 켠 때는 알리지 않는다 */
  noteMissed() {
    const { trend, sellOnly } = this.state;
    if (sellOnly || !this.desk.trendBuy() || this.startedAt >= trend.buyUntil) return;
    this.notice('buy-missed', 'warn', `${BUY_MISSED_MSG} — 다음 오전 9시에 다시 봐요`);
  }

  // ---------- 판단 ----------
  noteLateSell() {
    const pos = this.state.position;
    if (!this.state.running || this.state.sellOnly === 'check' || !pos?.exit) this.sellDueAt = 0;
    else if (!this.sellDueAt) this.sellDueAt = this.now();
    else if (!pos.failTold && this.now() - this.sellDueAt >= SELL_LATE_MS) {
      pos.failTold = true;
      this.saveNow();
      const why = this.state.pendingOrder ? '주문 결과를 확인하지 못했어요' : this.quotes.freshPrice(pos.market) ? '주문이 되지 않아요' : '새 시세를 받지 못해요';
      this.notice('sell-fail', 'warn', `팔 때가 5분 넘게 지났는데 팔지 못했어요(${why}) — 계속 다시 시도해요`, { dryRun: pos.dryRun });
    }
  }

  onPrice() {
    if (!this.state.running) return;
    const now = this.now();
    if (!(this.state.position?.exit || this.wantsBuy) || Math.abs(now - this.lastPriceEval) < PRICE_THROTTLE_MS) return;
    this.lastPriceEval = now;
    this.evaluate().catch((e) => this.log('error', `평가 오류: ${e.message}`));
  }

  async evaluate() {
    if (!this.state.running || this.busy || !this.quotes.ready) return;
    this.busy = true;
    try {
      this.noteGap();
      const now = this.now();
      const price = this.quotes.freshPrice(this.config.market);
      const { position, trend } = this.state;
      if (trend.act === 'buy' && now >= trend.buyUntil && !this.state.pendingOrder) {
        this.rest('late', BUY_MISSED_MSG);
        this.noteMissed();
      }
      const action = price && position?.exit ? 'sell' : price && this.wantsBuy ? 'buy' : 'hold';
      this.lastResult = { action, kind: position?.exit?.kind || '', price, at: now };
      this.emit('evaluate', this.lastResult);
      if (action === 'sell' && this.state.sellOnly !== 'check' && now >= this.sellPausedUntil) {
        const { kind } = position.exit;
        const r = await this.orderLock(() => this.doSell('auto', position));
        if (!r.ok && !r.wait) this.noteSellFail(position, kind);
      } else if (action === 'buy' && now >= this.buyPausedUntil && this.canStillBuy()) await this.orderLock(() => this.doBuy());
      else this.persistQuiet();
    } finally {
      this.busy = false;
    }
  }

  // ---------- 매수 ----------
  canStillBuy() {
    return this.state.running && this.wantsBuy && !this.blocked && !this.desk.block() && this.desk.trendBuy() && this.desk.trendReady() && !!this.quotes.fresh(this.config.market);
  }

  /** 오늘은 사지 않는다. '다시 사기 조건'은 그대로 둔다 */
  rest(why, msg, kind = 'warn') {
    this.state.trend = { ...this.state.trend, act: 'rest', why };
    this.log(kind, `${msg} · 오늘은 사지 않아요`);
    this.saveNow();
  }

  retryBuy(msg, key) {
    this.buyPausedUntil = this.now() + BUY_RETRY_MS;
    if (this.skipKey !== key) this.log('warn', `${msg} · 9시 30분까지 30초마다 다시 시도해요`);
    this.skipKey = key;
    this.setStatus();
  }

  async doBuy() {
    if (!this.canStillBuy()) return;
    const limit = this.limits.canBuy();
    if (!limit.ok) {
      this.rest('limit', `계좌 하루 한도에 닿았어요(${limit.reason})`);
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
      this.state.trend = { ...this.state.trend, act: 'rest', why: 'poor' };
      this.saveNow();
      this.notice('poor', 'warn', `${poorMsg(plan)} — 오늘은 사지 않아요`);
      return;
    }
    const r = await this.sendBuy(bal, plan, 'trend');
    if (r.fail === 'save') this.retryBuy(`정한 것을 저장하지 못해 매수하지 않음: ${r.error}`, 'save');
    else if (r.fail === 'undelivered') this.retryBuy(`매수 주문이 나가지 않음: ${r.error}`, 'rate');
    else if (r.fail && r.fail !== 'unconfirmed') this.rest('refused', `매수 주문이 거부됐어요: ${r.error}`, 'error');
  }

  markBought() {
    const before = this.state.trend;
    this.state.trend = { ...before, act: 'rest', why: 'bought' };
    return () => { this.state.trend = before; };
  }

  /** 산 것이 체결되면 '다시 사기 조건'을 푼다 */
  noteBought() {
    this.state.trend = { ...this.state.trend, lock: false };
  }

  buyExtra() {
    return {};
  }

  buyNowWhy() {
    return NO_BUY_NOW_MSG;
  }

  // ---------- 매도 ----------
  /** 직접 판 날은 사지 않고, 어제 종가가 50일 평균보다 높았으면 '다시 사기 조건'을 건다. 그러지 않으면 다음 9시에 바로 다시 산다 */
  endTrade(kind, pnl, pnlPct) {
    const why = kind === 'small' ? this.state.position.exit?.kind : kind;
    super.endTrade(kind, pnl, pnlPct);
    if (why !== 'manual') return;
    this.state.last.manual = true;
    const { trend } = this.state;
    this.state.trend = { ...trend, act: 'rest', why: 'manual', lock: trend.lock || trend.close > trend.m50 };
  }

  soldText(kind, noBar, pos) {
    return `추세 정리 — ${TREND_WHY[pos.exit?.why] || '모두 팔았어요'}`;
  }

  reset() {
    this.state = freshSlotState('trend');
    this.setStatus();
  }
}
