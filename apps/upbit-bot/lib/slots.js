// 종목 슬롯(v2): 기본값·검증·추가/삭제/복사, v1 저장값 이전(migrateV1), v2.3 전략 정리(migrateStrategies). DOM 없는 순수 모듈
import { STRATEGIES, validateParams, DEFAULT_DROP_BASE, normDropBase } from './strategies.js';
import { MIN_ORDER_KRW } from './market-rules.js';

// 종목 수 한도: v2.7부터 브라우저·로컬 서버 실행 모두 10개(오라버니 요청).
// 브라우저는 업비트 Origin 한도(10초 1회) 때문에 일봉을 종목마다 차례로 받아, 시작·오전 9시 갱신 때 종목이 많으면 최대 약 2분 걸린다
export const MAX_SLOTS_BROWSER = 10;
/** 브라우저 실행에서 이 개수를 넘으면 "갱신이 느릴 수 있음" 안내를 보여 준다 */
export const SLOW_SLOTS_BROWSER = 5;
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
export const MIGRATED_KEY = 'migrated2';
// v2.3 전략 정리 배너(닫을 때까지 유지)
export const STRATEGY_NOTICE_KEY = 'notice:strategy23';
export const botKey = (mode) => `bot2:${mode}`;
// 슬롯 추가 때 아직 안 쓰인 첫 마켓을 고르는 순서
export const DEFAULT_MARKETS = ['KRW-BTC', 'KRW-ETH', 'KRW-XRP', 'KRW-SOL', 'KRW-DOGE', 'KRW-ADA', 'KRW-AVAX', 'KRW-LINK', 'KRW-DOT', 'KRW-TRX', 'KRW-BCH'];
export const NEW_USER_DAILY_MAX = 20; // 결정 M4: 새 사용자 20회, 기존 사용자는 이전된 값
export const V1_DAILY_MAX = 10;
const MARKET_RE = /^KRW-[A-Z0-9]{1,15}$/;

// v2.9: 저장된 dip 매개변수의 매수 하락 기준을 정리(없거나 모르는 값 → 어제 종가 = 기존 동작)
function withDropBase(dip) {
  return { ...dip, dropBase: normDropBase(dip.dropBase) };
}

export function defaultParams() {
  return {
    dip: { ...STRATEGIES.dip.defaults, dropBase: DEFAULT_DROP_BASE }
  };
}

export function defaultSafety() {
  return { maxOrderPaper: 0, maxOrderLive: 50000, stopLoss: { on: false, pct: 3 }, takeProfit: { on: false, pct: 5 } };
}

export function defaultSlot(id, market = 'KRW-BTC') {
  return {
    id,
    market,
    strategyId: 'dip',
    params: defaultParams(),
    invest: { type: 'fixed', amount: 100000, ratio: 50 },
    safety: defaultSafety()
  };
}

export function defaultAccount(dailyMaxOrders = NEW_USER_DAILY_MAX) {
  return { dailyMaxOrders, dailyLossLimit: { on: false, pct: 5 } };
}

export function defaultSettings2({ dailyMaxOrders = NEW_USER_DAILY_MAX } = {}) {
  return {
    version: 2,
    slots: [defaultSlot('s1', 'KRW-BTC')],
    nextSlotNo: 2,
    selectedSlotId: 's1',
    account: defaultAccount(dailyMaxOrders),
    slippage: 0,
    serverBase: ''
  };
}

// 저장된 슬롯(일부 값 누락 가능)을 기본값으로 채운다. v1 loadSettings와 같은 규칙
// v2.3: 조정 매수 매개변수만 남긴다(다른 전략 슬롯은 loadSlotsSettings가 먼저 migrateStrategies로 바꾼다)
export function normalizeSlot(raw = {}) {
  const d = defaultSlot(raw.id || 's1', raw.market || 'KRW-BTC');
  const p = raw.params || {};
  const out = {
    id: String(raw.id || d.id),
    market: typeof raw.market === 'string' ? raw.market : d.market,
    strategyId: STRATEGIES[raw.strategyId] ? raw.strategyId : 'dip',
    params: {
      dip: withDropBase({ ...d.params.dip, ...(p.dip || {}) })
    },
    invest: { ...d.invest, ...(raw.invest || {}) },
    safety: {
      ...d.safety,
      ...(raw.safety || {}),
      stopLoss: { ...d.safety.stopLoss, ...(raw.safety?.stopLoss || {}) },
      takeProfit: { ...d.safety.takeProfit, ...(raw.safety?.takeProfit || {}) }
    }
  };
  return out;
}

export function normalizeSettings2(raw) {
  if (!raw || raw.version !== 2) return null;
  const d = defaultSettings2();
  const seen = new Set();
  const slots = [];
  for (const s of Array.isArray(raw.slots) ? raw.slots : []) {
    const n = normalizeSlot(s);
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
    slippage: raw.slippage ?? 0,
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
      const n = normalizeSlot(x);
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

/**
 * v2.12 모드별 종목 목록: settings.slots를 mode의 목록으로 맞춘다(다른 모드 목록은 settings.parked에 보관).
 * - slotsMode가 없으면(예전 공용 목록) 지금 목록을 mode의 것으로 본다.
 * - 처음 가는 모드는 그 모드에서 보유 중인 종목만 가져가고, 없으면 기본 종목 하나로 시작한다.
 * states: { paper: {slotId: botState}, live: {...} } (보유 확인용)
 * @returns {{ changed: boolean }}
 */
export function slotsForMode(settings, mode, states = {}) {
  if (!settings || (mode !== 'paper' && mode !== 'live')) return { changed: false };
  if (!settings.slotsMode) {
    settings.slotsMode = mode;
    return { changed: true };
  }
  if (settings.slotsMode === mode) return { changed: false };
  const cur = { mode: settings.slotsMode, slots: settings.slots, selectedSlotId: settings.selectedSlotId };
  let next = settings.parked && settings.parked.mode === mode ? settings.parked : null;
  if (!next) {
    // 예전 공용 목록에서 처음 넘어갈 때: 그 모드에서 보유 중인 종목은 옮겨 간다(지금 모드에서도 보유면 양쪽에 둔다)
    const heldIn = (m, id) => !!states?.[m]?.[id]?.position;
    const held = settings.slots.filter((s) => heldIn(mode, s.id));
    next = { mode, slots: held.map((s) => structuredClone(s)), selectedSlotId: held[0]?.id || null };
    cur.slots = settings.slots.filter((s) => !heldIn(mode, s.id) || heldIn(cur.mode, s.id));
    if (!cur.slots.some((s) => s.id === cur.selectedSlotId)) cur.selectedSlotId = cur.slots[0]?.id || null;
  }
  settings.slots = next.slots;
  settings.selectedSlotId = next.selectedSlotId;
  settings.slotsMode = mode;
  settings.parked = cur;
  if (!settings.slots.length) {
    const r = addSlot(settings, { max: Infinity });
    if (r.ok) settings.selectedSlotId = r.slot.id;
  }
  if (!settings.slots.some((s) => s.id === settings.selectedSlotId)) settings.selectedSlotId = settings.slots[0]?.id || null;
  return { changed: true };
}

// v2.5 슬롯 안전장치 손절·익절(%): 0.1~50, 소수 둘째 자리까지(조정 매수 매개변수와 같은 규칙)
export const SAFETY_PCT = { min: 0.1, max: 50, decimals: 2 };
export function safetyPctOk(v) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < SAFETY_PCT.min || v > SAFETY_PCT.max) return false;
  const f = 10 ** SAFETY_PCT.decimals;
  return Math.abs(v * f - Math.round(v * f)) <= 1e-6;
}

/** 슬롯 검증: 영역별 오류 { market, params, invest, safety } */
export function validateSlotDetailed(slot, allSlots = []) {
  const out = { market: [], params: [], invest: [], safety: [] };
  if (!slot || typeof slot.market !== 'string' || !MARKET_RE.test(slot.market)) out.market.push('마켓을 고르세요(KRW 마켓)');
  else if (allSlots.some((s) => s !== slot && s.id !== slot.id && s.market === slot.market)) out.market.push(`${slot.market}은(는) 다른 슬롯에서 쓰고 있습니다`);
  const sid = slot?.strategyId;
  if (!STRATEGIES[sid]) out.params.push('알 수 없는 전략');
  else out.params.push(...validateParams(sid, slot.params?.[sid] || {}).errors);
  const inv = slot?.invest || {};
  if (inv.type === 'fixed' && !(inv.amount >= MIN_ORDER_KRW)) out.invest.push(`고정 금액은 ${MIN_ORDER_KRW.toLocaleString('ko-KR')}원 이상`);
  if (inv.type === 'ratio' && !(inv.ratio > 0 && inv.ratio <= 100)) out.invest.push('비중은 1~100%');
  if (inv.type !== 'fixed' && inv.type !== 'ratio') out.invest.push('투자 방식을 고르세요');
  const s = slot?.safety || {};
  if (!(s.maxOrderPaper >= 0)) out.safety.push('모의 1회 최대 주문금액은 0 이상');
  if (!(s.maxOrderLive >= MIN_ORDER_KRW)) out.safety.push(`실거래 1회 최대 주문금액은 ${MIN_ORDER_KRW}원 이상`);
  for (const [k, label] of [['stopLoss', '손절'], ['takeProfit', '익절']]) {
    if (s[k]?.on && !safetyPctOk(s[k].pct)) out.safety.push(`${label} 기준은 ${SAFETY_PCT.min}~${SAFETY_PCT.max}%(소수 둘째 자리까지)`);
  }
  return out;
}

/** 슬롯 검증: 오류 문장 배열(빈 배열이면 통과) */
export function validateSlot(slot, allSlots = []) {
  const d = validateSlotDetailed(slot, allSlots);
  return [...d.market, ...d.params, ...d.invest, ...d.safety];
}

/** 계좌 설정 검증(하루 횟수·손실 한도·슬리피지) */
export function validateAccount(settings) {
  const e = [];
  const a = settings.account || {};
  if (!(Number.isInteger(a.dailyMaxOrders) && a.dailyMaxOrders >= 1 && a.dailyMaxOrders <= 100)) e.push('하루 최대 주문 횟수는 1~100 정수');
  if (a.dailyLossLimit?.on && !(a.dailyLossLimit.pct > 0 && a.dailyLossLimit.pct <= 50)) e.push('하루 손실 한도는 0~50%');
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
  const slot = defaultSlot(id, m);
  settings.slots.push(slot);
  return { ok: true, slot };
}

// states: { paper: {slotId: botState}, live: {...} } — 두 모드 모두 확인
function heldIn(states, id) {
  return ['paper', 'live'].some((m) => states?.[m]?.[id]?.position);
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
  const removed = settings.slots.filter((s) => !heldIn(states, s.id)).map((s) => s.id);
  const kept = settings.slots.filter((s) => heldIn(states, s.id)).map((s) => s.id);
  if (!removed.length) return { ok: false, error: '지울 수 있는 종목이 없어요. 보유 중인 종목은 매도한 뒤 삭제하세요.', removed, kept, fresh: null };
  settings.slots = settings.slots.filter((s) => kept.includes(s.id));
  let fresh = null;
  if (!settings.slots.length) {
    const r = addSlot(settings, { max: Infinity });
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
  const other = settings.slots.find((s) => s.id !== id && s.market === market);
  if (other) return { ok: false, error: `${market}은(는) 슬롯 ${settings.slots.indexOf(other) + 1}에서 쓰고 있습니다` };
  return { ok: true };
}

/** 다른 슬롯 설정 복사: 전략·파라미터·투자금·안전장치(마켓 제외) */
export function copySlotSettings(from, to) {
  to.strategyId = from.strategyId;
  to.params = structuredClone(from.params);
  to.invest = structuredClone(from.invest);
  to.safety = structuredClone(from.safety);
  return to;
}

/** 엔진 설정(모드별 1회 최대 주문금액). 하루 횟수·손실 한도는 계좌 단위(AccountLimits)라 엔진에는 넣지 않는다 */
export function slotConfig(slot, mode) {
  return {
    market: slot.market,
    strategyId: slot.strategyId,
    params: slot.params[slot.strategyId],
    invest: slot.invest,
    safety: {
      maxOrderKrw: mode === 'live' ? slot.safety.maxOrderLive : slot.safety.maxOrderPaper,
      dailyMaxOrders: 0,
      stopLoss: slot.safety.stopLoss,
      takeProfit: slot.safety.takeProfit,
      dailyLossLimit: { on: false, pct: 5 }
    }
  };
}

// ---------- v1 → v2 이전 ----------

// v1 main.js loadSettings와 같은 정규화
// v2.3: 전략 ID는 그대로 옮긴다(변동성 돌파 등은 이어서 migrateStrategies가 조정 매수로 바꾸고 알린다)
export function normalizeV1Settings(s) {
  s = s || {};
  const d = {
    market: 'KRW-BTC',
    strategyId: 'dip',
    params: defaultParams(),
    invest: { type: 'fixed', amount: 100000, ratio: 50 },
    safety: { maxOrderPaper: 0, maxOrderLive: 50000, dailyMaxOrders: V1_DAILY_MAX, stopLoss: { on: false, pct: 3 }, takeProfit: { on: false, pct: 5 }, dailyLossLimit: { on: false, pct: 5 } },
    slippage: 0,
    serverBase: ''
  };
  const out = { ...d, ...s };
  // 저장된 dip 값은 검증 없이 옮긴다(잘못된 값은 이전 때와 마찬가지로 폼 검증이 알린다)
  out.params = { dip: withDropBase({ ...d.params.dip, ...(s.params?.dip || {}) }) };
  // 다른 전략의 저장값은 migrateStrategies가 버린다(조정 매수 값만 쓴다)
  out.invest = { ...d.invest, ...(s.invest || {}) };
  out.safety = { ...d.safety, ...(s.safety || {}) };
  if (typeof out.strategyId !== 'string' || !out.strategyId) out.strategyId = 'dip';
  return out;
}

const SLOT_STATE_KEYS = ['running', 'position', 'memo', 'lastCandleT', 'realizedPnl', 'lastBeat', 'error'];

export function freshSlotState() {
  return { running: false, position: null, memo: {}, lastCandleT: null, realizedPnl: 0, lastBeat: null, error: null, exitOnly: false };
}

export function freshAccountState() {
  return { dailyCount: { date: '', count: 0 }, dailyPnl: { date: '', pnl: 0, base: 0 }, buyHalt: null };
}

export function freshBot2() {
  return { version: 2, slots: {}, account: freshAccountState(), wasRunning: [] };
}

/**
 * v1 저장값 → v2 (순수 함수). 포지션 수량·평단·원가·enteredAt·dryRun은 값 그대로 옮긴다
 * @param {{ oldSettings: object|null, oldBot: {paper?:object|null, live?:object|null}, existingUser?: boolean }} input
 * @returns {{ settings2, bot2: {paper, live}, summary: { slots:number, positions:number } }}
 */
export function planMigration({ oldSettings = null, oldBot = {}, existingUser } = {}) {
  const v1 = normalizeV1Settings(oldSettings);
  const had = existingUser ?? !!(oldSettings || oldBot.paper || oldBot.live);
  // 저장된 설정이 있으면 그 값(없던 항목은 v1 기본 10회), 저장 흔적이 전혀 없으면 새 사용자 기본값
  const dailyMax = oldSettings?.safety?.dailyMaxOrders ?? (had ? V1_DAILY_MAX : NEW_USER_DAILY_MAX);
  const s1 = {
    id: 's1',
    market: v1.market,
    strategyId: v1.strategyId,
    params: v1.params,
    invest: v1.invest,
    safety: {
      maxOrderPaper: v1.safety.maxOrderPaper,
      maxOrderLive: v1.safety.maxOrderLive,
      stopLoss: { ...v1.safety.stopLoss },
      takeProfit: { ...v1.safety.takeProfit }
    }
  };
  const settings2 = {
    version: 2,
    slots: [s1],
    nextSlotNo: 2,
    selectedSlotId: 's1',
    account: { dailyMaxOrders: dailyMax, dailyLossLimit: { ...v1.safety.dailyLossLimit } },
    slippage: v1.slippage,
    serverBase: v1.serverBase
  };
  const bot2 = {};
  let positions = 0;
  for (const mode of ['paper', 'live']) {
    const old = oldBot[mode];
    const b = freshBot2();
    if (old && typeof old === 'object') {
      const st = freshSlotState();
      for (const k of SLOT_STATE_KEYS) if (old[k] !== undefined) st[k] = structuredClone(old[k]);
      st.running = false; // 이전 실행 상태는 재개 배너로만 알린다
      if (old.dailyCount) b.account.dailyCount = { date: old.dailyCount.date || '', count: Number(old.dailyCount.count) || 0 };
      if (old.dailyPnl) b.account.dailyPnl = { date: old.dailyPnl.date || '', pnl: Number(old.dailyPnl.pnl) || 0, base: Number(old.dailyPnl.base) || 0 };
      if (old.running === true) b.wasRunning = ['s1'];
      const pos = st.position;
      if (pos) {
        positions += 1;
        const pm = pos.market || s1.market;
        if (pm !== s1.market) {
          // M1 수정 전 데이터: 다른 마켓 포지션은 그 마켓 슬롯으로 옮긴다(정지 상태)
          let slot = settings2.slots.find((s) => s.market === pm);
          if (!slot && settings2.slots.length < MAX_SLOTS_BROWSER) {
            slot = { ...structuredClone(s1), id: `s${settings2.nextSlotNo}`, market: pm };
            settings2.nextSlotNo += 1;
            settings2.slots.push(slot);
          }
          if (slot) {
            const moved = freshSlotState();
            moved.position = pos;
            b.slots[slot.id] = moved;
            st.position = null;
          }
        }
      }
      b.slots.s1 = st;
    }
    bot2[mode] = b;
  }
  return { settings2, bot2, summary: { slots: settings2.slots.length, positions } };
}

/**
 * 저장소에 v1 → v2 이전 실행. 조건: settings2 없음 그리고 migrated2 없음. 옛 키는 지우지 않는다(되돌리기용)
 * @returns {{ migrated:boolean, settings2?, summary? }}
 */
export function migrateV1(store, { now = Date.now(), maxLogs = 500 } = {}) {
  if (store.get(SETTINGS_KEY) || store.get(MIGRATED_KEY)) return { migrated: false };
  const oldSettings = store.get('settings');
  const oldBot = { paper: store.get('bot:paper'), live: store.get('bot:live') };
  const existingUser = !!(oldSettings || oldBot.paper || oldBot.live || store.get('paper'));
  const plan = planMigration({ oldSettings, oldBot, existingUser });
  store.set(SETTINGS_KEY, plan.settings2);
  store.set(botKey('paper'), plan.bot2.paper);
  store.set(botKey('live'), plan.bot2.live);
  store.set(MIGRATED_KEY, { at: now, from: '1.x' });
  if (existingUser) {
    const msg = `v2로 이전: 슬롯 ${plan.summary.slots}개, 보유 포지션 ${plan.summary.positions}개 유지`;
    for (const mode of ['paper', 'live']) {
      if (mode === 'live' && !oldBot.live) continue;
      const logs = store.get(`logs:${mode}`, []) || [];
      logs.unshift({ at: now, mode, kind: 'info', market: plan.settings2.slots[0].market, msg });
      if (logs.length > maxLogs) logs.length = maxLogs;
      store.set(`logs:${mode}`, logs);
    }
  }
  return { migrated: true, settings2: plan.settings2, summary: plan.summary };
}

// ---------- v2.3 전략 정리(변동성 돌파·이동평균 교차·RSI → 조정 매수) ----------

// 지운 전략의 이름(알림 문구용). 모르는 값은 그 값을 그대로 쓴다
export const REMOVED_STRATEGY_NAMES = { vb: '변동성 돌파', ma: '이동평균 교차', rsi: 'RSI' };

/** 저장된 dip 값이 유효하면 그 값, 아니면 기본값(결정 S2) */
function migratedDip(raw) {
  const p = { ...STRATEGIES.dip.defaults, ...(raw && typeof raw === 'object' ? raw : {}) };
  const dip = { dropPct: p.dropPct, risePct: p.risePct, stopPct: p.stopPct };
  // v2.9: 매수 하락 기준은 남기거나(모르는 값이면) 어제 종가로 채운다
  const dropBase = normDropBase(p.dropBase);
  return validateParams('dip', dip).ok ? { ...dip, dropBase } : { ...STRATEGIES.dip.defaults, dropBase };
}

/**
 * v2.3 전략 정리 계획(순수 함수). strategyId가 'dip'이 아닌 슬롯(모르는 값 포함)을 조정 매수로 바꾼다
 * - 설정: strategyId='dip', params={dip}(저장된 dip이 유효하면 그 값), market·invest·safety 유지
 * - 엔진 상태(모드별): running=false, wasRunning에서 제외(재개 배너에 안 나옴, 결정 S8), memo는 enteredDay만. 포지션·손익은 그대로
 * 바뀔 슬롯이 없으면 changes가 비고 입력을 그대로 돌려준다(멱등)
 * @param {{ settings2: object|null, bot2?: {paper?:object|null, live?:object|null} }} input 저장된 값(바꾸지 않는다)
 * @returns {{ settings2, bot2: {paper, live}, changes: Array<{slotId, market, from, fromName, dip, held:{paper:boolean, live:boolean}}> }}
 */
export function planStrategyMigration({ settings2 = null, bot2 = {} } = {}) {
  const out = { settings2, bot2: { paper: bot2.paper ?? null, live: bot2.live ?? null }, changes: [] };
  const slots = Array.isArray(settings2?.slots) ? settings2.slots : [];
  const targets = slots.filter((s) => s && typeof s === 'object' && s.strategyId !== 'dip');
  if (!targets.length) return out;
  const s2 = structuredClone(settings2);
  const b2 = { paper: bot2.paper ? structuredClone(bot2.paper) : null, live: bot2.live ? structuredClone(bot2.live) : null };
  for (const slot of s2.slots) {
    if (!slot || typeof slot !== 'object' || slot.strategyId === 'dip') continue;
    const from = slot.strategyId == null ? '' : String(slot.strategyId);
    const dip = migratedDip(slot.params?.dip);
    slot.strategyId = 'dip';
    slot.params = { dip: { ...dip } };
    const held = { paper: false, live: false };
    for (const mode of ['paper', 'live']) {
      const b = b2[mode];
      if (!b || typeof b !== 'object') continue;
      if (Array.isArray(b.wasRunning)) b.wasRunning = b.wasRunning.filter((id) => id !== slot.id);
      const st = b.slots?.[slot.id];
      if (!st || typeof st !== 'object') continue;
      st.running = false;
      const ed = st.memo?.enteredDay;
      st.memo = ed != null ? { enteredDay: ed } : {};
      held[mode] = !!st.position;
    }
    out.changes.push({ slotId: slot.id, market: slot.market || '', from, fromName: REMOVED_STRATEGY_NAMES[from] || from || '알 수 없는', dip, held });
  }
  out.settings2 = s2;
  out.bot2 = b2;
  return out;
}

/** 전략 정리 로그 문구(spec-simplify 2.5) */
export function strategyMigrationMessage(change, held = false) {
  const { dropPct, risePct, stopPct } = change.dip;
  let msg = `전략 정리(v2.3): ${change.market || '마켓 없음'} 슬롯의 ${change.fromName} 전략을 조정 매수(하락 ${dropPct}%·익절 ${risePct}%·손절 ${stopPct}%)로 바꿨습니다. 정지 상태입니다.`;
  if (held) msg += ` 보유분은 그대로이며, 시작하면 매수가 대비 +${risePct}% 익절·−${stopPct}% 손절선으로 감시합니다.`;
  return msg;
}

/**
 * 저장소에 v2.3 전략 정리 실행(loadSlotsSettings가 migrateV1 다음, 엔진 생성 전에 부른다)
 * 바뀐 슬롯이 있으면 설정·봇 상태를 저장하고, 모드별 warn 로그와 배너(STRATEGY_NOTICE_KEY)를 남긴다. 다시 불러도 변화 없음(멱등)
 * @returns {{ migrated:boolean, changes:Array }}
 */
export function migrateStrategies(store, { now = Date.now(), maxLogs = 500 } = {}) {
  const settings2 = store.get(SETTINGS_KEY);
  if (!settings2 || settings2.version !== 2) return { migrated: false, changes: [] };
  const bot2 = { paper: store.get(botKey('paper')), live: store.get(botKey('live')) };
  const plan = planStrategyMigration({ settings2, bot2 });
  if (!plan.changes.length) return { migrated: false, changes: [] };
  store.set(SETTINGS_KEY, plan.settings2);
  for (const mode of ['paper', 'live']) if (plan.bot2[mode]) store.set(botKey(mode), plan.bot2[mode]);
  for (const mode of ['paper', 'live']) {
    // 실거래 로그는 실거래를 쓴 흔적(봇 상태나 로그)이 있을 때만
    const logs = store.get(`logs:${mode}`, []) || [];
    if (mode === 'live' && !bot2.live && !logs.length) continue;
    for (const c of plan.changes) {
      logs.unshift({ at: now, mode, kind: 'warn', market: c.market, slotId: c.slotId, msg: strategyMigrationMessage(c, c.held[mode]) });
    }
    if (logs.length > maxLogs) logs.length = maxLogs;
    store.set(`logs:${mode}`, logs);
  }
  // 배너: 닫기 전까지 유지. 아직 닫지 않은 이전 알림이 있으면 합친다
  const prev = store.get(STRATEGY_NOTICE_KEY);
  const items = Array.isArray(prev?.items) ? prev.items.slice() : [];
  for (const c of plan.changes) items.push({ slotId: c.slotId, market: c.market, from: c.from, fromName: c.fromName });
  store.set(STRATEGY_NOTICE_KEY, { at: now, items });
  return { migrated: true, changes: plan.changes };
}

/** v2 설정 읽기: 필요하면 이전부터 하고, 없으면 기본 슬롯 1개 */
export function loadSlotsSettings(store, opts = {}) {
  migrateV1(store, opts);
  // v2.3: 변동성 돌파·이동평균·RSI 슬롯을 조정 매수로(엔진이 상태를 읽기 전에)
  migrateStrategies(store, opts);
  const s = normalizeSettings2(store.get(SETTINGS_KEY));
  if (s && s.slots.length) return s;
  const fresh = defaultSettings2();
  if (s) {
    // 슬롯을 모두 지운 경우: 계좌 설정은 살리고 슬롯 1개를 다시 만든다
    fresh.account = s.account;
    fresh.slippage = s.slippage;
    fresh.serverBase = s.serverBase;
    if (s.notify) fresh.notify = s.notify;
    fresh.slots[0].id = `s${s.nextSlotNo}`;
    fresh.selectedSlotId = fresh.slots[0].id;
    fresh.nextSlotNo = s.nextSlotNo + 1;
  }
  return fresh;
}
