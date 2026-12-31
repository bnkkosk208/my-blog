// 브로커: PaperBroker(모의)와 LiveBroker(로컬 서버 경유)가 같은 인터페이스를 가진다
import { FEE_RATE, MIN_ORDER_KRW, simulateBuy, simulateSell, money, floor8 } from './market-rules.js';

export class BrokerError extends Error {
  constructor(message, code = 'broker_error', extra = {}) {
    super(message);
    this.name = 'BrokerError';
    this.code = code;
    Object.assign(this, extra);
  }
}

export function coinOf(market) {
  return String(market).split('-')[1];
}

let seq = 0;
function fillId(prefix) {
  seq += 1;
  return `${prefix}-${Date.now().toString(36)}-${seq}`;
}

export function freshPaperAccount(initialKrw = PAPER_INITIAL_KRW, now = Date.now()) {
  return { krw: initialKrw, coins: {}, initialKrw, createdAt: now };
}

/** 앱의 모의 계좌 시작 금액 */
export const PAPER_INITIAL_KRW = 200000;

export class PaperBroker {
  /**
   * @param {{load:()=>object|null, save:(acc)=>void, getPrice:(market)=>number, feeRate?, slippage?, initialKrw?, now?}} opts
   */
  constructor({ load = () => null, save = () => {}, getPrice, feeRate = FEE_RATE, slippage = 0, initialKrw = PAPER_INITIAL_KRW, now = () => Date.now() }) {
    this.kind = 'paper';
    this.load = load;
    this.save = save;
    this.getPrice = getPrice;
    this.feeRate = feeRate;
    this.slippage = slippage;
    this.initialKrw = initialKrw;
    this.now = now;
    this.account = load() || freshPaperAccount(initialKrw, now());
  }

  persist() {
    this.save(this.account);
  }

  reset(initialKrw = this.initialKrw) {
    this.account = freshPaperAccount(initialKrw, this.now());
    this.persist();
  }

  async getBalance() {
    const a = this.account;
    return { krw: a.krw, krwLocked: 0, coins: structuredClone(a.coins), initialKrw: a.initialKrw };
  }

  async getChance() {
    return { bidFee: this.feeRate, askFee: this.feeRate, minTotal: MIN_ORDER_KRW };
  }

  async cancelAll() {}

  identifier(tag = '') {
    return fillId(`paper-${tag}`);
  }

  /** 식별자가 있는 주문의 체결을 남겨 두어, 체결을 적기 전에 꺼져도 다시 켠 뒤 찾는다 */
  note(identifier, fill) {
    if (identifier) this.account.done = [...(this.account.done || []), { identifier, fill }].slice(-8);
    this.persist();
    return fill;
  }

  async findFill({ identifier }) {
    const hit = this.account.done?.find((x) => x.identifier === identifier);
    return hit ? { state: 'filled', fill: structuredClone(hit.fill) } : { state: 'none' };
  }

  currentPrice(market) {
    const price = this.getPrice(market);
    if (!(price > 0)) throw new BrokerError('현재가가 없어 주문할 수 없어요', 'no_price');
    return price;
  }

  async marketBuy(market, krwAmount, estimate = 0, { identifier } = {}) {
    if (!(krwAmount >= MIN_ORDER_KRW)) throw new BrokerError('최소 주문금액 미달', 'under_min_total');
    const price = this.currentPrice(market);
    const f = simulateBuy({ krw: krwAmount, price, feeRate: this.feeRate, slippage: this.slippage });
    const a = this.account;
    if (f.cost > a.krw + 1e-6) throw new BrokerError('KRW 잔고 부족', 'insufficient_funds_bid');
    a.krw = money(a.krw - f.cost);
    const cur = coinOf(market);
    const prev = a.coins[cur] || { qty: 0, avgPrice: 0 };
    const qty = floor8(prev.qty + f.qty);
    a.coins[cur] = { qty, avgPrice: qty > 0 ? (prev.qty * prev.avgPrice + f.qty * f.price) / qty : 0 };
    return this.note(identifier, { id: fillId('paper'), side: 'buy', market, price: f.price, qty: f.qty, krw: f.krw, fee: f.fee, at: this.now() });
  }

  async marketSell(market, qty, estimate = 0, { identifier } = {}) {
    const price = this.currentPrice(market);
    const a = this.account;
    const cur = coinOf(market);
    const have = a.coins[cur]?.qty || 0;
    const v = floor8(Math.min(qty, have));
    if (!(v > 0)) throw new BrokerError('매도할 수량이 없어요', 'insufficient_funds_ask');
    const f = simulateSell({ qty: v, price, feeRate: this.feeRate, slippage: this.slippage });
    a.krw = money(a.krw + f.net);
    const left = floor8(have - v);
    if (left > 0) a.coins[cur] = { ...a.coins[cur], qty: left };
    else delete a.coins[cur];
    return this.note(identifier, { id: fillId('paper'), side: 'sell', market, price: f.price, qty: v, krw: f.krw, fee: f.fee, at: this.now() });
  }
}

// 업비트/로컬 서버 오류 코드 → 사람이 읽을 문장
const ERROR_TEXT = {
  insufficient_funds_bid: 'KRW 잔고 부족',
  insufficient_funds_ask: '매도 가능 수량 부족',
  under_min_total_bid: '최소 주문금액 미달(매수)',
  under_min_total_ask: '최소 주문금액 미달(매도)',
  invalid_query_payload: '요청 서명(query_hash) 오류',
  jwt_verification: 'API 키 인증 실패(JWT 검증 오류)',
  expired_access_key: 'API 키가 만료됐어요',
  nonce_used: '중복 요청(nonce 재사용)',
  no_authorization_i_p: '허용되지 않은 IP예요. 업비트에 PC 공인 IP를 등록하세요',
  out_of_scope: 'API 키 권한이 부족해요',
  validation_error: '요청 값 오류',
  local_token: '로컬 토큰 인증 실패',
  account_changed: '업비트 계정이 바뀌어 이 화면의 주문은 받지 않아요 — 화면을 새로고침하세요',
  switching: '업비트 계정을 바꾸는 중이라 주문을 받지 않아요',
  locked: '토큰 인증 실패가 반복되어 잠시 잠겼어요',
  key_not_configured: '서버에 API 키가 설정되지 않았어요',
  market_not_allowed: '서버 허용 마켓이 아니에요',
  over_max_order: '서버 1회 최대 주문금액 초과',
  slot_mismatch: '어느 몫의 주문인지 맞지 않아요',
  over_market_budget: '서버의 종목당 총 투자 한도 초과',
  daily_limit: '서버 일일 최대 주문 횟수 초과',
  duplicate_identifier: '중복 주문 요청',
  upstream_unreachable: '업비트 서버에 연결할 수 없어요',
  network: '로컬 서버에 연결할 수 없어요'
};

export function describeError(code, fallback) {
  return ERROR_TEXT[code] || fallback || code || '알 수 없는 오류';
}

export class LiveBroker {
  /**
   * getEpoch: 이 화면의 기록이 속한 계정 표시값(v2.17). 비어 있으면 헤더를 보내지 않는다(옛 서버와 호환)
   * @param {{baseUrl?:string, getToken:()=>string, getEpoch?:()=>string, fetchImpl?, sleep?, now?, pollMs?, pollMax?, confirmMs?}} opts
   */
  constructor({ baseUrl = '', getToken, fetchImpl, sleep, now = () => Date.now(), pollMs = 1000, pollMax = 10, confirmMs = 10000, botId = 'bot', getEpoch = () => '' }) {
    this.kind = 'live';
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.getToken = getToken;
    this.getEpoch = getEpoch;
    this.fetchImpl = fetchImpl || ((...a) => globalThis.fetch(...a));
    this.sleep = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = now;
    this.pollMs = pollMs;
    this.pollMax = pollMax;
    this.confirmMs = confirmMs; // 체결 확인을 이만큼만 기다리고 줄을 놓는다. 업비트의 답이 늦어도 다른 몫의 손절이 오래 서지 않게
    this.botId = botId;
    this.inFlight = false;
  }

  async api(method, path, body) {
    let res;
    const epoch = this.getEpoch();
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', 'X-Local-Token': this.getToken() || '', ...(epoch ? { 'X-Account-Epoch': epoch } : {}) },
        body: body ? JSON.stringify(body) : undefined
      });
    } catch (e) {
      throw new BrokerError(describeError('network'), 'network');
    }
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!res.ok || (data && data.ok === false)) {
      const code = data?.code || `http_${res.status}`;
      throw new BrokerError(describeError(code, data?.message), code, { status: res.status });
    }
    return data;
  }

  async getBalance() {
    const data = await this.api('GET', '/api/accounts');
    const list = Array.isArray(data) ? data : data?.data;
    // 빈 답을 '코인이 없음'으로 읽으면 보유 기록을 지우고 멈추게 된다
    if (!Array.isArray(list)) throw new BrokerError('업비트 잔고를 읽지 못했어요', 'balance');
    const out = { krw: 0, krwLocked: 0, coins: {} };
    for (const a of list) {
      if (a.currency === 'KRW') {
        out.krw = Number(a.balance);
        out.krwLocked = Number(a.locked);
      } else {
        out.coins[a.currency] = { qty: Number(a.balance), locked: Number(a.locked), avgPrice: Number(a.avg_buy_price) };
      }
    }
    return out;
  }

  /** 서버 장부에 적힌 이 몫(봇 ID)의 수량. 체결을 기다리는 주문이 있거나 DRY-RUN이면 null(견줄 수 없음) */
  async ledgerQty(slot, dryRun = false) {
    if (dryRun) return null; // DRY-RUN 체결은 서버와 화면이 따로 추정해 원래 조금 다르다
    const d = await this.api('GET', '/api/positions');
    if (d.dryRun || d.pendingSlots?.includes(slot)) return null;
    const q = Number(d.live?.[slot] || 0);
    return Number.isFinite(q) ? q : null;
  }

  /**
   * 다시 켜진 뒤의 확인용 서버 장부. 결과를 기다리는 주문이 있으면 서버가 업비트에 다시 물어보게 한다
   * @returns {Promise<{dryRun:boolean, qty:number, pending:boolean}>} pending: 이 몫에 결과를 기다리는 주문이 있음
   */
  async ledger(slot) {
    const d = await this.api('GET', '/api/positions?settle=1');
    const qty = Number(d.live?.[slot] || 0);
    if (!Number.isFinite(qty)) throw new BrokerError('서버 장부를 읽지 못했어요', 'ledger');
    return { dryRun: !!d.dryRun, qty, pending: !!d.pendingSlots?.includes(slot) };
  }

  /** 업비트에서 직접 팔아 없어진 만큼 서버 장부에서도 이 몫의 수량을 qty로 줄인다 */
  async trimLedger(slot, market, qty) {
    await this.api('POST', '/api/positions/trim', { slot, market, qty: floor8(qty).toFixed(8) });
  }

  async getChance(market) {
    const d = await this.api('GET', `/api/chance?market=${encodeURIComponent(market)}`);
    const c = d.data || d;
    return {
      bidFee: Number(c.bid_fee),
      askFee: Number(c.ask_fee),
      minTotal: Number(c.market?.bid?.min_total) || MIN_ORDER_KRW
    };
  }

  async cancelAll(market) {
    const d = await this.api('GET', `/api/orders/open?market=${encodeURIComponent(market)}`);
    const list = Array.isArray(d) ? d : d.data || [];
    for (const o of list) {
      await this.api('DELETE', `/api/order?uuid=${encodeURIComponent(o.uuid)}`);
    }
    return list.length;
  }

  // tag(슬롯 ID)가 있으면 upbitbot05-s3-<ts>-<rand> 형식(서버 IDENT_RE: 영문·숫자·_.:- 1~100자). 봇은 보내기 전에 이것을 정해 저장하고, 답을 못 받으면 이것으로 묻는다
  identifier(tag) {
    const t = tag ? `-${String(tag).replace(/[^A-Za-z0-9_.:]/g, '').slice(0, 20)}` : '';
    return `${this.botId}${t}-${this.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }

  async place(body, estimate, { tag, identifier = this.identifier(tag) } = {}) {
    if (this.inFlight) throw new BrokerError('이전 주문이 처리 중이에요', 'in_flight');
    this.inFlight = true;
    try {
      let d;
      try {
        d = await this.api('POST', '/api/orders', { ...body, slot: tag, identifier });
      } catch (e) {
        // 연결 끊김·업비트 응답 없음은 주문이 실제로 나갔는지 알 수 없다 → 확인 실패로 보고 봇을 멈추게 한다
        if (e.code === 'network' || e.code === 'upstream_unreachable' || e.status >= 500) {
          throw new BrokerError(`주문 전송 결과를 확인할 수 없어요(${e.message}) — 업비트에서 주문 내역을 직접 확인하세요`, 'unconfirmed');
        }
        throw e;
      }
      if (d.dryRun) {
        // DRY-RUN: 업비트로 보내지 않았다. 현재가 기준 추정 체결로 흐름만 이어간다
        return { id: 'dry-run', ...estimate, dryRun: true, request: d.request, at: this.now() };
      }
      const order = d.data || d;
      return await this.waitFilled(order.uuid, body.market);
    } finally {
      this.inFlight = false;
    }
  }

  /** 업비트 주문 조회 응답 → 체결. 아직이거나 체결 없이 끝났거나 체결 목록이 덜 왔으면 null(산 가격 0원으로 적으면 손절이 안 된다) */
  fillOf(o, uuid, market) {
    const executed = Number(o.executed_volume || 0);
    // 시장가 매수는 체결 후 state가 cancel로 끝날 수 있음 — 공식 문서 확인 필요
    if (!(o.state === 'done' || o.state === 'cancel') || !(executed > 0)) return null;
    const trades = o.trades || [];
    const funds = trades.reduce((s, t) => s + Number(t.funds || 0), 0);
    const vol = trades.reduce((s, t) => s + Number(t.volume || 0), 0);
    if (!(funds > 0) || vol < executed * (1 - 1e-6)) return null;
    return {
      id: uuid,
      side: o.side === 'bid' ? 'buy' : 'sell',
      market,
      price: funds / vol,
      qty: vol,
      krw: funds,
      fee: Number(o.paid_fee || 0),
      at: this.now()
    };
  }

  /**
   * 결과를 놓친 주문을 다시 조회한다: 주문 번호가 있으면 그것으로, 없으면 보내기 전에 정한 식별자로
   * @param {{uuid?:string, identifier?:string, market:string, side:string, price:number}} p 저장해 둔 주문
   * @returns {Promise<{state:'filled', fill, estimated?:boolean}|{state:'none'}|{state:'open'}|{state:'missing'}>}
   *   missing: 업비트에 그 주문이 없음, estimated: 체결은 됐는데 체결 목록이 없어 수량만 업비트 값이고 가격은 보낼 때 값
   */
  async findFill(p) {
    if (!p.uuid && !p.identifier) return { state: 'missing' };
    let d;
    try {
      d = await this.api('GET', `/api/order?${p.uuid ? `uuid=${encodeURIComponent(p.uuid)}` : `identifier=${encodeURIComponent(p.identifier)}`}`);
    } catch (e) {
      if (e.code === 'order_not_found') return { state: 'missing' };
      throw e;
    }
    const o = d.data || d;
    const fill = this.fillOf(o, o.uuid || p.uuid, p.market);
    if (fill) return { state: 'filled', fill };
    if (!(o.state === 'done' || o.state === 'cancel')) return { state: 'open' };
    const qty = floor8(Number(o.executed_volume) || 0);
    if (!(qty > 0)) return { state: 'none' };
    const krw = p.side === 'buy' ? Math.min(p.krw, qty * p.price) : qty * p.price;
    const fee = Number(o.paid_fee) > 0 ? Number(o.paid_fee) : krw * FEE_RATE;
    return { state: 'filled', estimated: true, fill: { id: o.uuid || p.uuid, side: p.side, market: p.market, price: krw / qty, qty, krw, fee, at: this.now() } };
  }

  /** 체결될 때까지 묻는다. 늦으면 'unconfirmed': 주문 번호를 남기고, 봇은 그 결과를 알 때까지 그 몫을 다시 사거나 팔지 않는다 */
  async waitFilled(uuid, market) {
    const wait = { over: false };
    let timer;
    const late = new Promise((r) => { timer = setTimeout(() => { wait.over = true; r(null); }, this.confirmMs); });
    try {
      const fill = await Promise.race([this.pollFill(uuid, market, wait), late]);
      if (fill) return fill;
    } finally {
      clearTimeout(timer);
    }
    throw new BrokerError('체결 확인 시간 초과 — 업비트에서 주문 상태를 직접 확인하세요', 'unconfirmed', { uuid });
  }

  /** @returns {Promise<object|null>} 끝내 모르면 null */
  async pollFill(uuid, market, wait) {
    for (let i = 0; i < this.pollMax && !wait.over; i++) {
      await this.sleep(this.pollMs);
      let d;
      try {
        d = await this.api('GET', `/api/order?uuid=${encodeURIComponent(uuid)}`);
      } catch (e) {
        // 조회 실패는 체결 여부를 모르는 상태 — 재시도 후 끝내 실패하면 'unconfirmed'
        continue;
      }
      const o = d.data || d;
      const fill = this.fillOf(o, uuid, market);
      if (fill) return fill;
      if (o.state === 'cancel' && !(Number(o.executed_volume) > 0)) throw new BrokerError('주문이 체결 없이 취소됐어요', 'cancelled');
    }
    return null;
  }

  async marketBuy(market, krwAmount, price = 0, opts = {}) {
    const krw = Math.floor(krwAmount);
    const estimate = { side: 'buy', market, price, qty: price > 0 ? floor8(krw / price) : 0, krw, fee: krw * FEE_RATE };
    return this.place({ market, side: 'bid', ord_type: 'price', price: String(krw) }, estimate, opts);
  }

  async marketSell(market, qty, price = 0, opts = {}) {
    const v = floor8(qty);
    const estimate = { side: 'sell', market, price, qty: v, krw: v * price, fee: v * price * FEE_RATE };
    return this.place({ market, side: 'ask', ord_type: 'market', volume: String(v) }, estimate, opts);
  }
}
