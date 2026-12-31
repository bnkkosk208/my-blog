// 종목과 계좌 설정: 기본값·검증·총자산, 저장 상태의 처음 모양. DOM 없는 순수 모듈
import { MIN_BUDGET_KRW, freshDay } from './strategies.js';
import { MIN_ORDER_KRW } from './market-rules.js';
import { coinOf } from './brokers.js';

export const SETTINGS_KEY = 'settings2';
export const botKey = (mode) => `bot2:${mode}`;
/** 이 봇이 사고파는 종목. 더하거나 바꿀 수 없고, 총자산을 이 수로 똑같이 나눈다 */
export const START_MARKETS = ['KRW-BTC', 'KRW-ETH'];
/** 업비트의 종목 목록을 받기 전에 쓰는 이름 */
export const MARKET_NAMES = { 'KRW-BTC': '비트코인', 'KRW-ETH': '이더리움' };
/**
 * 하루 주문 횟수(매수·매도 합계). 횟수는 밤 12시에, 봇의 하루는 오전 9시에 바뀌어
 * 달력 하루에 종목당 매수 2번·매도 2번, 두 종목이면 8번까지 나올 수 있다. 일부만 팔린 때의 여유로 12번을 둔다
 */
export const DEFAULT_DAILY_MAX = 12;
export const DAILY_MAX_LIMIT = 30;
// 모의·백테스트의 체결 차이(%)
export const DEFAULT_SLIPPAGE_PCT = 0.05;
// 전체 손실 한도: 실현+평가 손실이 종목 몫의 합의 이 비율에 닿으면 새 매수만 멈춘다(매도는 계속)
export const DEFAULT_MAX_LOSS_PCT = 20;
export const MAX_LOSS_RANGE = { min: 1, max: 50 };

/** 서버가 주문을 받는 종목인지 */
export const marketAllowed = (list, market) => Array.isArray(list) && list.includes(market);

export function defaultAccount() {
  return { dailyMaxOrders: DEFAULT_DAILY_MAX, dailyLossLimit: { on: false, pct: 5 }, maxLossPct: DEFAULT_MAX_LOSS_PCT };
}

const defaultSlots = () => START_MARKETS.map((market, i) => ({ id: `s${i + 1}`, market, safety: { maxOrderPaper: 0, maxOrderLive: 500000 } }));

export function defaultSettings2() {
  return { version: 2, slots: defaultSlots(), selectedSlotId: 's1', account: defaultAccount(), slippage: DEFAULT_SLIPPAGE_PCT, serverBase: '' };
}

/** 저장된 설정(일부 값 누락 가능)을 기본값으로 채운다. 종목은 늘 정해진 두 개다. 읽을 수 없으면 null */
export function normalizeSettings2(raw) {
  if (!raw || raw.version !== 2) return null;
  const d = defaultSettings2();
  const saved = Array.isArray(raw.slots) ? raw.slots : [];
  const slots = d.slots.map((s) => {
    const safety = saved.find((x) => x?.market === s.market)?.safety || {};
    return { ...s, safety: { maxOrderPaper: safety.maxOrderPaper ?? s.safety.maxOrderPaper, maxOrderLive: safety.maxOrderLive ?? s.safety.maxOrderLive } };
  });
  return {
    ...d,
    slots,
    selectedSlotId: slots.some((s) => s.id === raw.selectedSlotId) ? raw.selectedSlotId : d.selectedSlotId,
    account: { ...d.account, ...(raw.account || {}), dailyLossLimit: { ...d.account.dailyLossLimit, ...(raw.account?.dailyLossLimit || {}) } },
    slippage: raw.slippage ?? d.slippage,
    serverBase: raw.serverBase || '',
    // 카톡 알림 설정(비밀값 아님). 저장돼 있을 때만 옮긴다(값 정리는 ui/notify.js normalizeNotifySettings)
    ...(raw.notify && typeof raw.notify === 'object' ? { notify: { ...raw.notify } } : {})
  };
}

/** 저장된 설정 읽기: 없으면 기본값 */
export const loadSlotsSettings = (store) => normalizeSettings2(store.get(SETTINGS_KEY)) || defaultSettings2();

/** 종목 설정 검증: 오류 문장 배열(빈 배열이면 통과) */
export function validateSlot(slot) {
  const { maxOrderPaper, maxOrderLive } = slot.safety;
  const out = [];
  if (!(maxOrderPaper >= 0 && maxOrderPaper < Infinity)) out.push('모의 1회 최대 주문금액은 0 이상');
  if (!(maxOrderLive >= MIN_ORDER_KRW && maxOrderLive < Infinity)) out.push(`실거래 1회 최대 주문금액은 ${MIN_ORDER_KRW}원 이상`);
  return out;
}

/** 이 모드에서 쓰는 1회 최대와 종목당 한도(0 = 제한 없음). 서버 한도는 실거래에서만 본다 */
export function slotCaps(slot, { mode, maxOrderKrw = 0, maxMarketKrw = 0 }) {
  const live = mode === 'live';
  const orders = [live ? slot.safety.maxOrderLive : slot.safety.maxOrderPaper, live ? maxOrderKrw : 0].filter((x) => x > 0);
  return { maxOrderKrw: orders.length ? Math.min(...orders) : 0, maxMarketKrw: live ? maxMarketKrw : 0 };
}

/**
 * 시작하기 전에 막아야 하는 한도 문제. 없으면 ''. 한도에 걸리면 그 금액까지만 사므로 최소 금액도 못 사는 한도만 막는다
 * 보유 중이면 막지 않는다: 시작하지 못하면 팔지도 못한다
 */
export function startLimitError(slot, { held = false, ...caps }) {
  const { maxOrderKrw: max } = slotCaps(slot, caps);
  if (held || !(max > 0 && max < MIN_BUDGET_KRW)) return '';
  const w = (n) => `${Math.round(n).toLocaleString('ko-KR')}원`;
  return `1회 최대 주문금액 ${w(max)}이 너무 작아요. ${w(MIN_BUDGET_KRW)} 이상이어야 해요`;
}

/** 계좌 설정 검증(하루 횟수·손실 한도·슬리피지) */
export function validateAccount(settings) {
  const e = [];
  const a = settings.account || {};
  if (!(Number.isInteger(a.dailyMaxOrders) && a.dailyMaxOrders >= 1 && a.dailyMaxOrders <= DAILY_MAX_LIMIT)) e.push(`하루 최대 주문 횟수는 1~${DAILY_MAX_LIMIT} 정수`);
  if (a.dailyLossLimit?.on && !(a.dailyLossLimit.pct > 0 && a.dailyLossLimit.pct <= 50)) e.push('하루 손실 한도는 0~50%');
  if (!(a.maxLossPct >= MAX_LOSS_RANGE.min && a.maxLossPct <= MAX_LOSS_RANGE.max)) e.push(`전체 손실 한도는 ${MAX_LOSS_RANGE.min}~${MAX_LOSS_RANGE.max}%`);
  if (!(settings.slippage >= 0 && settings.slippage <= 0.5)) e.push('슬리피지는 0~0.5%');
  return e;
}

/**
 * 총자산 = 원화(주문에 묶인 것 포함) + 이 봇이 산 코인(자투리 포함)의 지금 값. 직접 샀거나 다른 봇이 산 코인은 세지 않는다
 * 시험 모드(DRY-RUN)로 산 것은 원화가 줄지 않았으므로 더하지 않고, 직접 팔아 줄어든 코인은 실제로 있는 만큼만 센다
 * @param {{balance:object|null, states:object, price:(market:string)=>number}} o states: { 종목ID: 상태 }
 * @returns {number|null} 잔고나 보유 코인의 값을 모르면 null
 */
export function totalAssets({ balance, states = {}, price }) {
  const valid = (x) => typeof x === 'number' && Number.isFinite(x) && x >= 0;
  const locked = balance?.krwLocked ?? 0;
  if (!valid(balance?.krw) || !valid(locked)) return null;
  let total = balance.krw + locked;
  for (const st of Object.values(states)) {
    const held = [st?.position, st?.dust].filter((h) => h && !h.dryRun && h.qty > 0);
    if (!held.length) continue;
    const { market } = held[0];
    const c = balance.coins?.[coinOf(market)];
    const have = (c?.qty ?? 0) + (c?.locked ?? 0);
    const p = price(market);
    if (!(p > 0) || !Number.isFinite(p) || !valid(have)) return null;
    total += Math.min(held.reduce((a, h) => a + h.qty, 0), have) * p;
  }
  return total;
}

/** 엔진 설정 */
export const slotConfig = (slot) => ({ market: slot.market });

// ---------- 저장 상태 ----------
/**
 * position: { market, qty, avgPrice, cost, enteredAt(주문을 보낸 시각), dryRun,
 *   kept(오전 9시 판단에서 하루 더 들고 가기로 정한 마지막 날. 없으면 산 날까지만 정해진 것이다. v0.2.0은 이 값을 읽지 않는다),
 *   exit(9시 판단에서 팔기로 정했거나 손절선에 닿았거나 일부만 팔려 파는 중 { kind, at, why }), sold, failTold }
 * dust: 5,000원보다 작아 못 판 나머지 { market, qty, cost, dryRun }, day: 그날의 상태(strategies.js freshDay), tradeNo: 매매 번호
 * last: 마지막 매매 { day, kind, pnl, pnlPct }, buyBlock: 기록이 맞지 않아 새 매수를 멈춘 까닭(다시 시작하면 다시 확인), exitOnly: 하루 한도에 닿아 새 매수만 쉼
 * sellOnly: 서버가 다시 켜진 뒤 파는 것만 하는 상태. '' 아님 | 'check' 지난 주문과 수량을 확인하는 중(아직 팔지도 않음) | 'on' 파는 것만 함. 사용자가 시작하거나 정지할 때까지 이어진다
 * pendingOrder: 보낸 뒤 결과를 아직 확인하지 못한 주문
 */
export function freshSlotState() {
  return { running: false, position: null, dust: null, day: freshDay(), tradeNo: 1, last: null, realizedPnl: 0, lastBeat: null, error: null, buyBlock: '', exitOnly: false, sellOnly: '', pendingOrder: null };
}

/**
 * share: 그날의 몫 { day, total(그때의 총자산), krw(종목마다) }
 * guard: 전체 손실 한도(realized = 마지막으로 푼 뒤의 실현 손익 합, base = 풀 때의 평가손익, joined = 그 뒤 시작한 적이 있는 종목,
 *   basis = 기준 금액 { 종목ID: 원 }: 처음 정한 값을 한도를 풀 때까지 유지한다,
 *   tripped = { at, reason } 한도에 닿은 기록: 사용자가 풀 때까지 새 매수를 막는다. 매도는 만들지 않는다)
 * perf: 요약 파일용 누적(실현 합, 손익 최고점, 최고점에서 가장 많이 내려온 금액)
 */
export function freshAccountState() {
  return {
    share: null,
    dailyCount: { date: '', count: 0 },
    dailyPnl: { date: '', pnl: 0, base: 0 },
    buyHalt: null,
    guard: { realized: 0, base: 0, tripped: null, joined: [], basis: {} },
    perf: { realized: 0, peak: 0, maxDrawdown: 0 }
  };
}
