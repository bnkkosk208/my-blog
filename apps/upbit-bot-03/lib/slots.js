// 종목 슬롯: 기본값·검증·추가/삭제/복사. DOM 없는 순수 모듈
import { STRATEGIES, DEFAULT_STRATEGY, validateParams, orderCapError, reinvestedParams, reinvestGain, freshCycle, totalPlan, totalParams, minBudgetKrw, ruleOf, CYCLE_RULE, DOUBLE_RULE, OLD_PARAM_RANGE, BUDGET_MODES } from './strategies.js';
import { MIN_ORDER_KRW } from './market-rules.js';
import { coinOf } from './brokers.js';

// 종목 수 한도: v2.7부터 브라우저·로컬 서버 실행 모두 10개(오라버니 요청).
// 브라우저는 업비트 Origin 한도(10초 1회) 때문에 봉을 종목마다 2번씩 차례로 받아, 시작·15분마다 갱신할 때 종목이 많으면 몇 분 걸린다
export const MAX_SLOTS_BROWSER = 10;
/** 브라우저 실행에서 이 개수를 넘으면 "갱신이 느릴 수 있음" 안내를 보여 준다 */
export const SLOW_SLOTS_BROWSER = 3;
export const MAX_SLOTS_SERVER = 10;
/** 실행 주체별 최대 종목 수. runner: 'server' | 'browser' */
export function maxSlotsFor(runner) {
  return runner === 'server' ? MAX_SLOTS_SERVER : MAX_SLOTS_BROWSER;
}
/** 서버 → 브라우저 되돌리기 가능 여부: 브라우저 한도(MAX_SLOTS_BROWSER)를 넘으면 거부 */
export function canReturnToBrowser(settings) {
  const n = settings?.slots?.length || 0;
  if (n > MAX_SLOTS_BROWSER) {
    return {
      ok: false,
      error: `지금 종목이 ${n}개예요. 브라우저 실행은 최대 ${MAX_SLOTS_BROWSER}개까지라 되돌릴 수 없어요. 종목을 ${MAX_SLOTS_BROWSER}개 이하로 줄인 뒤 되돌리세요(보유 중인 종목은 먼저 매도해야 삭제할 수 있어요).`
    };
  }
  return { ok: true };
}
export const SETTINGS_KEY = 'settings2';
export const botKey = (mode) => `bot2:${mode}`;
// 슬롯 추가 때 아직 안 쓰인 첫 마켓을 고르는 순서
export const DEFAULT_MARKETS = ['KRW-BTC', 'KRW-ETH', 'KRW-XRP', 'KRW-SOL', 'KRW-DOGE', 'KRW-ADA', 'KRW-AVAX', 'KRW-LINK', 'KRW-DOT', 'KRW-TRX', 'KRW-BCH'];
// 하루 주문 횟수(매수·매도 합계). 짧게 사고팔아도 여러 종목까지 넉넉하다
export const NEW_USER_DAILY_MAX = 400;
export const DAILY_MAX_LIMIT = 500;
// 처음 켰을 때(모드마다) 있는 종목
export const START_MARKETS = ['KRW-BTC', 'KRW-ETH'];
// 모의·백테스트의 체결 차이(%)
export const DEFAULT_SLIPPAGE_PCT = 0.05;
// 전체 손실 한도: 실현+평가 손실이 전체 투자 한도의 이 비율에 닿으면 새 매수만 멈춘다(매도는 계속)
export const DEFAULT_MAX_LOSS_PCT = 20;
export const MAX_LOSS_RANGE = { min: 1, max: 50 };
const MARKET_RE = /^KRW-[A-Z0-9]{1,15}$/;

/** 서버 허용 마켓 목록에서 "원화 마켓 전부"를 뜻하는 값 */
export const ALL_MARKETS = '*';
/** 허용 마켓인지. 목록에 '*'가 있으면 원화(KRW-) 마켓은 모두 허용한다 */
export function marketAllowed(list, market) {
  if (!Array.isArray(list) || typeof market !== 'string' || market === ALL_MARKETS) return false;
  return list.includes(market) || (list.includes(ALL_MARKETS) && MARKET_RE.test(market));
}
/** 허용 마켓을 화면·로그에 적는 말 */
export function allowedMarketsLabel(list) {
  return (list || []).includes(ALL_MARKETS) ? '원화 마켓 전체' : (list || []).join(', ');
}

export function defaultParams() {
  return Object.fromEntries(Object.values(STRATEGIES).map((s) => [s.id, { ...s.defaults }]));
}

/** 새 종목의 1회 최대: 기본 쓸 돈 50만 원을 한 번에 살 수 있게 */
export function defaultSafety() {
  return { maxOrderPaper: 0, maxOrderLive: 500000 };
}
/** 저장된 설정에 1회 최대가 없을 때 쓰는 그 버전의 기본값(v0.4.1까지, v0.5). 새 기본값으로 몰래 올리지 않는다 */
const OLD_MAX_ORDER_LIVE = 70000;
const DOUBLE_MAX_ORDER_LIVE = 225000;

/** 고점 대비 매도(%)를 모르는 v0.5까지의 설정인지 */
export const isOldParams = (params) => !!params && params.trailPct === undefined;
/** 옛 규칙 보유분이 쓰는 값: 화면에 없어 고칠 수 없으므로 잘못된 값이면 기본값으로 바꾼다(그대로 두면 팔지 못한다) */
function keepOldParams(params, defaults) {
  const out = {};
  for (const [k, [min, max]] of Object.entries(OLD_PARAM_RANGE)) out[k] = typeof params[k] === 'number' && params[k] >= min && params[k] <= max ? params[k] : defaults[k];
  return out;
}

/** 쓸 돈 방식. 정하지 않았으면 실거래는 총자산으로 자동, 모의는 정한 돈 */
export function budgetModeOf(slot, mode) {
  return BUDGET_MODES.includes(slot?.budgetMode) ? slot.budgetMode : mode === 'live' ? 'total' : 'fixed';
}

/** mode: 이 종목이 들어갈 목록('paper'|'live'). 모르면 쓸 돈 방식을 비워 두고 slotsForMode가 채운다 */
export function defaultSlot(id, market = 'KRW-BTC', mode = null) {
  return { id, market, strategyId: DEFAULT_STRATEGY, params: defaultParams(), safety: defaultSafety(), reinvest: true, ...(mode ? { budgetMode: budgetModeOf(null, mode) } : {}) };
}

export function defaultAccount(dailyMaxOrders = NEW_USER_DAILY_MAX) {
  return { dailyMaxOrders, dailyLossLimit: { on: false, pct: 5 }, maxLossPct: DEFAULT_MAX_LOSS_PCT };
}

export function defaultSettings2({ dailyMaxOrders = NEW_USER_DAILY_MAX } = {}) {
  return {
    version: 2,
    slots: START_MARKETS.map((m, i) => defaultSlot(`s${i + 1}`, m)),
    nextSlotNo: START_MARKETS.length + 1,
    selectedSlotId: 's1',
    account: defaultAccount(dailyMaxOrders),
    slippage: DEFAULT_SLIPPAGE_PCT,
    serverBase: ''
  };
}

// 저장된 슬롯(일부 값 누락 가능)을 기본값으로 채운다. 모르는 전략 ID는 그대로 두어 검증에서 막는다
export function normalizeSlot(raw = {}, mode = null) {
  const d = defaultSlot(raw.id || 's1', raw.market || 'KRW-BTC');
  const pick = (from, keys) => Object.fromEntries(keys.filter((k) => from?.[k] !== undefined).map((k) => [k, from[k]]));
  const saved = raw.params?.[DEFAULT_STRATEGY];
  const oldMax = !isOldParams(saved) ? null : saved.dropPct === undefined ? OLD_MAX_ORDER_LIVE : DOUBLE_MAX_ORDER_LIVE;
  return {
    id: String(raw.id || d.id),
    market: typeof raw.market === 'string' ? raw.market : d.market,
    strategyId: raw.strategyId == null ? DEFAULT_STRATEGY : String(raw.strategyId),
    params: Object.fromEntries(Object.entries(d.params).map(([sid, p]) => {
      const merged = { ...p, ...pick(raw.params?.[sid], Object.keys(p)) };
      return [sid, { ...merged, ...keepOldParams(merged, p) }];
    })),
    safety: { ...d.safety, ...(oldMax ? { maxOrderLive: oldMax } : {}), ...pick(raw.safety, Object.keys(d.safety)) },
    // v0.5 번 돈 다시 투자: 값이 없는 예전 설정은 끈 채로 둔다
    reinvest: raw.reinvest === true,
    ...(mode || BUDGET_MODES.includes(raw.budgetMode) ? { budgetMode: budgetModeOf(raw, mode) } : {})
  };
}

export function normalizeSettings2(raw) {
  if (!raw || raw.version !== 2) return null;
  const d = defaultSettings2();
  const known = (m) => (m === 'paper' || m === 'live' ? m : null);
  const seen = new Set();
  const slots = [];
  for (const s of Array.isArray(raw.slots) ? raw.slots : []) {
    const n = normalizeSlot(s, known(raw.slotsMode));
    // 저장값은 실행 주체와 상관없이 서버 한도(10개)까지 그대로 둔다(브라우저 한도는 추가·되돌리기에서 막는다)
    if (seen.has(n.id) || slots.length >= MAX_SLOTS_SERVER) continue;
    seen.add(n.id);
    slots.push(n);
  }
  const maxNo = slots.reduce((m, s) => Math.max(m, Number(String(s.id).slice(1)) || 0), 0);
  const out = {
    version: 2,
    slots,
    nextSlotNo: Math.max(Number(raw.nextSlotNo) || 0, maxNo + 1, 1),
    selectedSlotId: slots.some((s) => s.id === raw.selectedSlotId) ? raw.selectedSlotId : slots[0]?.id || null,
    account: {
      ...d.account,
      ...(raw.account || {}),
      dailyLossLimit: { ...d.account.dailyLossLimit, ...(raw.account?.dailyLossLimit || {}) }
    },
    slippage: raw.slippage ?? DEFAULT_SLIPPAGE_PCT,
    serverBase: raw.serverBase || ''
  };
  // v2.4 카톡 알림 설정(비밀값 아님). 저장돼 있을 때만 옮긴다(값 정리는 ui/notify.js normalizeNotifySettings)
  if (raw.notify && typeof raw.notify === 'object') out.notify = { ...raw.notify };
  // v2.12 모드별 종목 목록: slots는 slotsMode 모드의 목록, 다른 모드 목록은 parked에 보관
  if (raw.slotsMode === 'paper' || raw.slotsMode === 'live') out.slotsMode = raw.slotsMode;
  const pk = raw.parked;
  if (out.slotsMode && pk && typeof pk === 'object' && (pk.mode === 'paper' || pk.mode === 'live') && pk.mode !== out.slotsMode) {
    const ps = [];
    const pseen = new Set();
    for (const x of Array.isArray(pk.slots) ? pk.slots : []) {
      const n = normalizeSlot(x, known(pk.mode));
      if (pseen.has(n.id) || ps.length >= MAX_SLOTS_SERVER) continue;
      pseen.add(n.id);
      ps.push(n);
    }
    if (ps.length) {
      out.parked = { mode: pk.mode, slots: ps, selectedSlotId: ps.some((x) => x.id === pk.selectedSlotId) ? pk.selectedSlotId : ps[0].id };
      const pMax = ps.reduce((m, x) => Math.max(m, Number(String(x.id).slice(1)) || 0), 0);
      out.nextSlotNo = Math.max(out.nextSlotNo, pMax + 1);
    }
  }
  return out;
}

const fillBudgetMode = (slots, mode) => { for (const s of slots) s.budgetMode = budgetModeOf(s, mode); };

/**
 * v2.12 모드별 종목 목록: settings.slots를 mode의 목록으로 맞춘다(다른 모드 목록은 settings.parked에 보관).
 * - slotsMode가 없으면(예전 공용 목록) 지금 목록을 mode의 것으로 본다.
 * - 처음 가는 모드는 그 모드에서 보유 중인 종목만 가져가고, 없으면 기본 종목(START_MARKETS)으로 시작한다.
 * states: { paper: {slotId: botState}, live: {...} } (보유 확인용)
 * @returns {{ changed: boolean }}
 */
export function slotsForMode(settings, mode, states = {}) {
  if (!settings || (mode !== 'paper' && mode !== 'live')) return { changed: false };
  if (!settings.slotsMode) {
    settings.slotsMode = mode;
    fillBudgetMode(settings.slots, mode);
    return { changed: true };
  }
  if (settings.slotsMode === mode) return { changed: false };
  const cur = { mode: settings.slotsMode, slots: settings.slots, selectedSlotId: settings.selectedSlotId };
  let next = settings.parked && settings.parked.mode === mode ? settings.parked : null;
  if (!next) {
    // 예전 공용 목록에서 처음 넘어갈 때: 그 모드에서 보유 중인 종목은 옮겨 간다(지금 모드에서도 보유면 양쪽에 둔다)
    const heldIn = (m, id) => !!states?.[m]?.[id]?.position;
    const held = settings.slots.filter((s) => heldIn(mode, s.id));
    next = { mode, slots: held.map((s) => ({ ...structuredClone(s), budgetMode: budgetModeOf(null, mode) })), selectedSlotId: held[0]?.id || null };
    cur.slots = settings.slots.filter((s) => !heldIn(mode, s.id) || heldIn(cur.mode, s.id));
    if (!cur.slots.some((s) => s.id === cur.selectedSlotId)) cur.selectedSlotId = cur.slots[0]?.id || null;
  }
  settings.slots = next.slots;
  settings.selectedSlotId = next.selectedSlotId;
  settings.slotsMode = mode;
  settings.parked = cur;
  if (!settings.slots.length) {
    for (const market of START_MARKETS) addSlot(settings, { market, max: Infinity });
    settings.selectedSlotId = settings.slots[0].id;
  }
  if (!settings.slots.some((s) => s.id === settings.selectedSlotId)) settings.selectedSlotId = settings.slots[0]?.id || null;
  return { changed: true };
}

/** 슬롯 검증: 영역별 오류 { market, params, safety } */
export function validateSlotDetailed(slot, allSlots = [], mode = 'paper') {
  const out = { market: [], params: [], safety: [] };
  if (!slot || typeof slot.market !== 'string' || !MARKET_RE.test(slot.market)) out.market.push('마켓을 고르세요(KRW 마켓)');
  else if (allSlots.some((s) => s !== slot && s.id !== slot.id && s.market === slot.market)) out.market.push(`${slot.market}은(는) 다른 슬롯에서 쓰고 있습니다`);
  const sid = slot?.strategyId;
  if (!STRATEGIES[sid]) out.params.push('알 수 없는 전략');
  else out.params.push(...validateParams(sid, slot.params?.[sid] || {}, budgetModeOf(slot, mode)).errors);
  const s = slot?.safety || {};
  if (!(s.maxOrderPaper >= 0)) out.safety.push('모의 1회 최대 주문금액은 0 이상');
  if (!(s.maxOrderLive >= MIN_ORDER_KRW)) out.safety.push(`실거래 1회 최대 주문금액은 ${MIN_ORDER_KRW}원 이상`);
  return out;
}

/** 슬롯 검증: 오류 문장 배열(빈 배열이면 통과) */
export function validateSlot(slot, allSlots = [], mode = 'paper') {
  const d = validateSlotDetailed(slot, allSlots, mode);
  return [...d.market, ...d.params, ...d.safety];
}

/**
 * 시작하기 전에 막아야 하는 한도 문제. 없으면 ''
 * 실거래는 서버(.env) 한도보다 크면 그대로 두었을 때 매수마다 거부되므로 먼저 알린다
 * 보유 중이면 막지 않는다: 시작하지 못하면 팔지도 못한다
 * @param {{mode:'paper'|'live', maxOrderKrw?:number, maxMarketKrw?:number, held?:boolean}} o maxOrderKrw·maxMarketKrw: 서버 한도
 */
export function startLimitError(slot, { mode, maxOrderKrw = 0, maxMarketKrw = 0, held = false }) {
  if (held) return '';
  const live = mode === 'live';
  const p = slot.params[slot.strategyId];
  const w = (n) => `${Math.round(n).toLocaleString('ko-KR')}원`;
  const own = live ? slot.safety.maxOrderLive : slot.safety.maxOrderPaper;
  if (budgetModeOf(slot, mode) === 'total') {
    // 한도에 걸리면 쓸 돈을 줄이므로 막지 않는다. 최소 금액도 못 사는 한도만 막는다
    const min = minBudgetKrw(p);
    const small = [own, live ? maxOrderKrw : 0].find((x) => x > 0 && x < min);
    return small ? `1회 최대 주문금액 ${w(small)}이 너무 작습니다. 업비트 최소 주문 때문에 ${w(min)} 이상이어야 합니다` : '';
  }
  const err = orderCapError(p, own, `1회 최대 주문금액(${live ? '실거래' : '모의'})`);
  if (err || !live) return err;
  if (maxMarketKrw > 0 && p.budgetKrw > maxMarketKrw) return `종목 한도 ${w(p.budgetKrw)}이 서버의 종목당 한도 ${w(maxMarketKrw)}(.env MAX_MARKET_KRW)보다 큽니다`;
  return orderCapError(p, maxOrderKrw, '서버의 1회 최대(.env MAX_ORDER_KRW)');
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

export function firstFreeMarket(slots, candidates = DEFAULT_MARKETS) {
  const used = new Set(slots.map((s) => s.market));
  return candidates.find((m) => !used.has(m)) || '';
}

/** 슬롯 추가(설정 객체를 바꾼다). max개(기본: 브라우저 한도) 이상이면 거부 */
export function addSlot(settings, { market, max = MAX_SLOTS_BROWSER } = {}) {
  if (settings.slots.length >= max) {
    const why = max < MAX_SLOTS_SERVER ? ` (브라우저 실행 기준 · 로컬 서버에서 실행하면 ${MAX_SLOTS_SERVER}개까지)` : '';
    return { ok: false, error: `종목은 최대 ${max}개까지 추가할 수 있습니다${why}` };
  }
  const m = market || firstFreeMarket(settings.slots);
  if (m && settings.slots.some((s) => s.market === m)) return { ok: false, error: `${m}은(는) 다른 슬롯에서 쓰고 있습니다` };
  const id = `s${settings.nextSlotNo}`;
  settings.nextSlotNo += 1;
  const slot = defaultSlot(id, m, settings.slotsMode);
  settings.slots.push(slot);
  return { ok: true, slot };
}

const PENDING_MSG = '결과를 확인하지 못한 주문이 있어요. 종목을 다시 시작해 확인한 뒤 하세요';
// states: { paper: {slotId: botState}, live: {...} } — 두 모드 모두 확인
function heldIn(states, id) {
  return ['paper', 'live'].some((m) => states?.[m]?.[id]?.position);
}
// 결과를 확인하지 못한 주문이 있으면 종목을 지우거나 마켓을 바꾸지 않는다(체결됐을 수 있음)
function pendingIn(states, id) {
  return ['paper', 'live'].some((m) => states?.[m]?.[id]?.pendingOrder);
}
function runningIn(states, id) {
  return ['paper', 'live'].some((m) => states?.[m]?.[id]?.running);
}

/** 슬롯 삭제: 정지 + 두 모드 모두 미보유일 때만 */
export function removeSlot(settings, id, states = {}) {
  const i = settings.slots.findIndex((s) => s.id === id);
  if (i < 0) return { ok: false, error: '슬롯이 없습니다' };
  if (settings.slots.length <= 1) return { ok: false, error: '종목이 하나뿐이면 삭제할 수 없습니다(마켓을 바꿔 쓰세요)' };
  // v2.3: 실행 중이어도 대기(미보유)면 삭제 가능(호출부가 먼저 정지). 보유 중이면 막는다
  if (heldIn(states, id)) return { ok: false, error: '보유분을 매도한 뒤 삭제하세요' };
  if (pendingIn(states, id)) return { ok: false, error: PENDING_MSG };
  settings.slots.splice(i, 1);
  if (settings.selectedSlotId === id) settings.selectedSlotId = settings.slots[Math.min(i, settings.slots.length - 1)]?.id || null;
  return { ok: true, nextId: settings.selectedSlotId };
}

/**
 * v2.11 모두 삭제: 두 모드 모두 미보유인 종목을 한꺼번에 지운다(실행 중이면 호출부가 먼저 정지).
 * 보유 중인 종목은 남긴다. 다 지우면 종목이 0개가 되므로 기본 종목 하나를 새로 만든다.
 * @returns {{ ok: boolean, error?: string, removed: string[], kept: string[], fresh: object|null, nextId?: string|null }}
 */
export function removeAllSlots(settings, states = {}) {
  const keep = (s) => heldIn(states, s.id) || pendingIn(states, s.id);
  const removed = settings.slots.filter((s) => !keep(s)).map((s) => s.id);
  const kept = settings.slots.filter(keep).map((s) => s.id);
  if (!removed.length) return { ok: false, error: '지울 수 있는 종목이 없어요. 보유 중인 종목은 매도한 뒤 삭제하세요.', removed, kept, fresh: null };
  settings.slots = settings.slots.filter((s) => kept.includes(s.id));
  let fresh = null;
  if (!settings.slots.length) {
    const r = addSlot(settings, { market: START_MARKETS[0], max: Infinity });
    fresh = r.ok ? r.slot : null;
  }
  if (!settings.slots.some((s) => s.id === settings.selectedSlotId)) settings.selectedSlotId = settings.slots[0]?.id || null;
  return { ok: true, removed, kept, fresh, nextId: settings.selectedSlotId };
}

/** 마켓 변경 가능 여부: 정지 + 두 모드 모두 미보유 + 다른 슬롯과 중복 아님 */
export function canChangeMarket(settings, id, market, states = {}) {
  const slot = settings.slots.find((s) => s.id === id);
  if (!slot) return { ok: false, error: '슬롯이 없습니다' };
  if (slot.market === market) return { ok: true, same: true };
  if (runningIn(states, id)) return { ok: false, error: '실행 중에는 마켓을 바꿀 수 없습니다' };
  if (heldIn(states, id)) {
    const pos = states.paper?.[id]?.position || states.live?.[id]?.position;
    return { ok: false, error: `${pos.market || slot.market} 보유 포지션이 있습니다. "보유분 시장가 매도"로 정리한 뒤 마켓을 바꾸세요.` };
  }
  if (pendingIn(states, id)) return { ok: false, error: PENDING_MSG };
  const other = settings.slots.find((s) => s.id !== id && s.market === market);
  if (other) return { ok: false, error: `${market}은(는) 슬롯 ${settings.slots.indexOf(other) + 1}에서 쓰고 있습니다` };
  return { ok: true };
}

/** 전략을 바꿀 수 있는지: 정지 + 두 모드 모두 미보유. 산 전략의 규칙으로 끝까지 팔아야 한다 */
export function canChangeStrategy(slot, strategyId, states = {}) {
  if (!slot) return { ok: false, error: '슬롯이 없습니다' };
  if (slot.strategyId === strategyId) return { ok: true, same: true };
  if (!STRATEGIES[strategyId]) return { ok: false, error: '알 수 없는 전략' };
  if (runningIn(states, slot.id)) return { ok: false, error: '실행 중에는 전략을 바꿀 수 없어요(먼저 정지)' };
  if (heldIn(states, slot.id)) return { ok: false, error: '보유 중에는 전략을 바꿀 수 없어요. 모두 판 뒤 바꾸세요' };
  if (pendingIn(states, slot.id)) return { ok: false, error: PENDING_MSG };
  return { ok: true };
}

/** 다른 슬롯 설정 복사: 전략·파라미터·안전장치(마켓 제외). 옛 규칙 보유분이 쓰는 값은 산 때 그대로 둔다 */
export function copySlotSettings(from, to) {
  const keep = Object.fromEntries(Object.keys(OLD_PARAM_RANGE).map((k) => [k, to.params?.[from.strategyId]?.[k]]).filter(([, v]) => v !== undefined));
  to.strategyId = from.strategyId;
  to.params = structuredClone(from.params);
  Object.assign(to.params[from.strategyId], keep);
  to.safety = structuredClone(from.safety);
  to.reinvest = from.reinvest === true;
  if (from.budgetMode) to.budgetMode = from.budgetMode;
  return to;
}

/** 이 모드에서 쓰는 1회 최대와 종목당 한도. 서버 한도는 실거래에서만 본다 */
export function slotCaps(slot, { mode, maxOrderKrw = 0, maxMarketKrw = 0 }) {
  const live = mode === 'live';
  const orders = [live ? slot.safety.maxOrderLive : slot.safety.maxOrderPaper, live ? maxOrderKrw : 0].filter((x) => x > 0);
  return { maxOrderKrw: orders.length ? Math.min(...orders) : 0, maxMarketKrw: live ? maxMarketKrw : 0 };
}

/**
 * 총자산 = 원화(주문에 묶인 것 포함) + 이 봇이 산 코인의 지금 값. 직접 샀거나 다른 봇이 산 코인은 세지 않는다
 * 시험 모드(DRY-RUN)로 산 것은 원화가 줄지 않았으므로 더하지 않고, 직접 팔아 줄어든 코인은 실제로 있는 만큼만 센다
 * @param {{balance:object|null, states:object, slots?:Array, prices:object|Function}} o states: { 종목ID: 상태 }
 * @returns {number|null} 잔고나 보유 코인의 값을 모르면 null
 */
export function totalAssets({ balance, states = {}, slots = [], prices = {} }) {
  const krw = balance?.krw;
  const locked = balance?.krwLocked ?? 0;
  const valid = (x) => typeof x === 'number' && Number.isFinite(x) && x >= 0;
  if (!valid(krw) || !valid(locked)) return null;
  let total = krw + locked;
  for (const [id, st] of Object.entries(states || {})) {
    const pos = st?.position;
    if (!pos || pos.dryRun || !(pos.qty > 0)) continue;
    const market = pos.market || slots.find((s) => s.id === id)?.market;
    const price = typeof prices === 'function' ? prices(market) : prices[market];
    const c = balance.coins?.[coinOf(market)];
    const have = (c?.qty ?? 0) + (c?.locked ?? 0);
    if (!(price > 0) || !Number.isFinite(price) || !valid(have)) return null;
    total += Math.min(pos.qty, have) * price;
  }
  return total;
}

/**
 * 총자산으로 자동인 종목이 새 사이클을 시작할 때의 돈(strategies.js totalPlan). 총자산을 모르면 null
 * @param {{mode, slots:Array, states:object, balance, prices, maxOrderKrw?, maxMarketKrw?, feeRate?}} o slots·states: 이 모드의 모든 종목
 */
export function slotPlan(slot, { mode, slots = [slot], states = {}, balance = null, prices = {}, maxOrderKrw = 0, maxMarketKrw = 0, feeRate } = {}) {
  const total = totalAssets({ balance, states, slots, prices });
  if (total == null) return null;
  const others = slots.filter((s) => s.id !== slot.id);
  const fixed = others.filter((s) => budgetModeOf(s, mode) !== 'total');
  const fixedKrw = fixed.reduce((a, s) => a + Math.max(0, Number(activeParams(s, states[s.id], { mode, maxOrderKrw, maxMarketKrw }).budgetKrw) || 0), 0);
  return totalPlan({ total, count: others.length - fixed.length + 1, fixedKrw, freeKrw: freeKrw(slot, { mode, others, states, balance, maxOrderKrw, maxMarketKrw }), trailPct: slot.params[slot.strategyId].trailPct, ...slotCaps(slot, { mode, maxOrderKrw, maxMarketKrw }), feeRate });
}

/**
 * 이 종목이 쓸 수 있는 원화: 계좌 원화에서 다른 종목이 도는 사이클에 더 살 돈을 빼고, 함께 비어 있는 총자산 종목끼리 나눈다
 * 다른 종목이 오르거나 이 종목이 잃은 뒤에도 남의 몫을 쓰지 않게 한다
 */
function freeKrw(slot, { mode, others, states, balance, ...caps }) {
  let free = balance.krw + (balance.krwLocked ?? 0);
  let idle = 1;
  for (const s of others) {
    const st = states[s.id];
    const pos = st?.position;
    const c = st?.cycle;
    const total = budgetModeOf(s, mode) === 'total';
    if (pos) {
      const more = c?.rule === DOUBLE_RULE && !(c.fullAt > 0) ? Math.max(0, c.budget - pos.cost) : 0; // 2배 물타기로 산 보유분만 더 산다
      free -= more + (pos.dryRun ? pos.cost : 0);
    } else if (total) idle += 1;
    else free -= Math.max(0, Number(activeParams(s, st, { mode, ...caps }).budgetKrw) || 0);
  }
  return Math.max(0, free) / idle;
}

/**
 * 지금 실제로 쓰는 매개변수(화면·요약용, 엔진과 같은 계산): 보유 중이면 사이클에 고정된 돈,
 * 비어 있으면 다음 사이클에 쓸 돈(총자산으로 자동이면 예상, 직접 정하기에 번 돈 다시 투자를 켰으면 그동안의 손익을 더함)
 * @param {{mode:'paper'|'live', maxOrderKrw?:number, maxMarketKrw?:number, feeRate?:number}} o 총자산으로 자동이면 slotPlan의 slots·states·balance·prices도 준다
 */
export function activeParams(slot, state, o = {}) {
  const p = slot.params[slot.strategyId];
  const total = budgetModeOf(slot, o.mode) === 'total';
  if (state?.position && state.cycle?.unit > 0) return { ...p, budgetKrw: state.cycle.budget, ...(ruleOf(state.position, state.cycle) === CYCLE_RULE ? {} : { splits: state.cycle.splits }), ...(total ? { budgetMode: 'total' } : {}) };
  if (total) return state?.position ? { ...p, budgetMode: 'total' } : totalParams(p, slotPlan(slot, o));
  if (!slot.reinvest) return p;
  return reinvestedParams(p, reinvestGain(state?.reinvest, slot.market, p), slotCaps(slot, o), o.feeRate);
}

/** 엔진 설정(모드별 1회 최대 주문금액). 하루 횟수·손실 한도는 계좌 단위(AccountLimits)라 엔진에는 넣지 않는다 */
export function slotConfig(slot, mode) {
  return {
    market: slot.market,
    strategyId: slot.strategyId,
    params: slot.params[slot.strategyId],
    reinvest: slot.reinvest === true,
    budgetMode: budgetModeOf(slot, mode),
    safety: {
      maxOrderKrw: mode === 'live' ? slot.safety.maxOrderLive : slot.safety.maxOrderPaper,
      dailyMaxOrders: 0,
      dailyLossLimit: { on: false, pct: 5 }
    }
  };
}

// ---------- 저장 상태 ----------

export function freshSlotState() {
  return { running: false, position: null, cycle: freshCycle(), signal: null, lastCandleT: null, realizedPnl: 0, lastBeat: null, error: null, buyBlock: '', exitOnly: false, pendingOrder: null, reinvest: null };
}

/**
 * guard: 전체 손실 한도(realized = 마지막으로 푼 뒤의 실현 손익 합, base = 풀 때의 평가손익, joined = 그 뒤 시작한 적이 있는 종목,
 *   basis = 총자산으로 자동인 종목의 기준 금액 { 종목ID: { market, krw } }: 처음 정한 값을 한도를 풀 때까지 유지한다,
 *   tripped = { at, reason } 한도에 닿은 기록: 사용자가 풀 때까지 새 매수를 막는다. 매도는 만들지 않는다)
 * perf: 요약 파일용 누적(실현 합, 손익 최고점, 최고점에서 가장 많이 내려온 금액)
 */
export function freshAccountState() {
  return {
    dailyCount: { date: '', count: 0 },
    dailyPnl: { date: '', pnl: 0, base: 0 },
    buyHalt: null,
    guard: { realized: 0, base: 0, tripped: null, joined: [], basis: {} },
    perf: { realized: 0, peak: 0, maxDrawdown: 0 }
  };
}

/** 저장된 설정 읽기: 없으면 기본 종목 */
export function loadSlotsSettings(store) {
  const s = normalizeSettings2(store.get(SETTINGS_KEY));
  if (s && s.slots.length) return s;
  const fresh = defaultSettings2();
  if (s) {
    // 슬롯을 모두 지운 경우: 계좌 설정은 살리고 기본 종목을 새 번호로 다시 만든다
    fresh.account = s.account;
    fresh.slippage = s.slippage;
    fresh.serverBase = s.serverBase;
    if (s.notify) fresh.notify = s.notify;
    fresh.slots.forEach((x, i) => { x.id = `s${s.nextSlotNo + i}`; });
    fresh.selectedSlotId = fresh.slots[0].id;
    fresh.nextSlotNo = s.nextSlotNo + fresh.slots.length;
  }
  return fresh;
}
