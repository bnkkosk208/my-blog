// 종목 슬롯(v2): 기본값·검증·추가/삭제/복사, v1 저장값 이전(migrateV1). DOM 없는 순수 모듈
import { STRATEGIES, validateParams } from './strategies.js';
import { CANDLE_UNITS } from './candles.js';
import { MIN_ORDER_KRW } from './market-rules.js';

export const MAX_SLOTS = 5;
export const SETTINGS_KEY = 'settings2';
export const MIGRATED_KEY = 'migrated2';
export const botKey = (mode) => `bot2:${mode}`;
// 슬롯 추가 때 아직 안 쓰인 첫 마켓을 고르는 순서
export const DEFAULT_MARKETS = ['KRW-BTC', 'KRW-ETH', 'KRW-XRP', 'KRW-SOL', 'KRW-DOGE', 'KRW-ADA'];
export const NEW_USER_DAILY_MAX = 20; // 결정 M4: 새 사용자 20회, 기존 사용자는 이전된 값
export const V1_DAILY_MAX = 10;
const MARKET_RE = /^KRW-[A-Z0-9]{1,15}$/;

export function defaultParams() {
  return {
    dip: { ...STRATEGIES.dip.defaults },
    vb: { ...STRATEGIES.vb.defaults },
    ma: { ...STRATEGIES.ma.defaults },
    rsi: { ...STRATEGIES.rsi.defaults }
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

function normUnit(u, debug) {
  return CANDLE_UNITS[u] && (u !== 'minutes/1' || debug) ? u : 'minutes/60';
}

// 저장된 슬롯(일부 값 누락 가능)을 기본값으로 채운다. v1 loadSettings와 같은 규칙
export function normalizeSlot(raw = {}, { debug = false } = {}) {
  const d = defaultSlot(raw.id || 's1', raw.market || 'KRW-BTC');
  const p = raw.params || {};
  const out = {
    id: String(raw.id || d.id),
    market: typeof raw.market === 'string' ? raw.market : d.market,
    strategyId: STRATEGIES[raw.strategyId] ? raw.strategyId : 'dip',
    params: {
      dip: { ...d.params.dip, ...(p.dip || {}) },
      vb: { ...d.params.vb, ...(p.vb || {}) },
      ma: { ...d.params.ma, ...(p.ma || {}) },
      rsi: { ...d.params.rsi, ...(p.rsi || {}) }
    },
    invest: { ...d.invest, ...(raw.invest || {}) },
    safety: {
      ...d.safety,
      ...(raw.safety || {}),
      stopLoss: { ...d.safety.stopLoss, ...(raw.safety?.stopLoss || {}) },
      takeProfit: { ...d.safety.takeProfit, ...(raw.safety?.takeProfit || {}) }
    }
  };
  for (const id of ['ma', 'rsi']) out.params[id].unit = normUnit(out.params[id].unit, debug);
  return out;
}

export function normalizeSettings2(raw, opts = {}) {
  if (!raw || raw.version !== 2) return null;
  const d = defaultSettings2();
  const seen = new Set();
  const slots = [];
  for (const s of Array.isArray(raw.slots) ? raw.slots : []) {
    const n = normalizeSlot(s, opts);
    if (seen.has(n.id) || slots.length >= MAX_SLOTS) continue;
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
  return out;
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
    if (s[k]?.on && !(s[k].pct > 0 && s[k].pct <= 50)) out.safety.push(`${label} 기준은 0~50%`);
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

/** 슬롯 추가(설정 객체를 바꾼다). 5개 이상이면 거부 */
export function addSlot(settings, { market } = {}) {
  if (settings.slots.length >= MAX_SLOTS) return { ok: false, error: `종목은 최대 ${MAX_SLOTS}개까지 추가할 수 있습니다` };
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
  if (runningIn(states, id)) return { ok: false, error: '실행 중인 슬롯은 정지한 뒤 삭제하세요' };
  if (heldIn(states, id)) return { ok: false, error: '보유분을 매도한 뒤 삭제하세요' };
  settings.slots.splice(i, 1);
  if (settings.selectedSlotId === id) settings.selectedSlotId = settings.slots[Math.min(i, settings.slots.length - 1)]?.id || null;
  return { ok: true, nextId: settings.selectedSlotId };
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
export function normalizeV1Settings(s, { debug = false } = {}) {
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
  out.params = {
    dip: { ...d.params.dip, ...(s.params?.dip || {}) },
    vb: { ...d.params.vb, ...(s.params?.vb || {}) },
    ma: { ...d.params.ma, ...(s.params?.ma || {}) },
    rsi: { ...d.params.rsi, ...(s.params?.rsi || {}) }
  };
  out.invest = { ...d.invest, ...(s.invest || {}) };
  out.safety = { ...d.safety, ...(s.safety || {}) };
  if (!STRATEGIES[out.strategyId]) out.strategyId = 'dip';
  for (const id of ['ma', 'rsi']) out.params[id].unit = normUnit(out.params[id].unit, debug);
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
export function planMigration({ oldSettings = null, oldBot = {}, existingUser, debug = false } = {}) {
  const v1 = normalizeV1Settings(oldSettings, { debug });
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
          if (!slot && settings2.slots.length < MAX_SLOTS) {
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
export function migrateV1(store, { now = Date.now(), debug = false, maxLogs = 500 } = {}) {
  if (store.get(SETTINGS_KEY) || store.get(MIGRATED_KEY)) return { migrated: false };
  const oldSettings = store.get('settings');
  const oldBot = { paper: store.get('bot:paper'), live: store.get('bot:live') };
  const existingUser = !!(oldSettings || oldBot.paper || oldBot.live || store.get('paper'));
  const plan = planMigration({ oldSettings, oldBot, existingUser, debug });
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

/** v2 설정 읽기: 필요하면 이전부터 하고, 없으면 기본 슬롯 1개 */
export function loadSlotsSettings(store, opts = {}) {
  migrateV1(store, opts);
  const s = normalizeSettings2(store.get(SETTINGS_KEY), opts);
  if (s && s.slots.length) return s;
  const fresh = defaultSettings2();
  if (s) {
    // 슬롯을 모두 지운 경우: 계좌 설정은 살리고 슬롯 1개를 다시 만든다
    fresh.account = s.account;
    fresh.slippage = s.slippage;
    fresh.serverBase = s.serverBase;
    fresh.slots[0].id = `s${s.nextSlotNo}`;
    fresh.selectedSlotId = fresh.slots[0].id;
    fresh.nextSlotNo = s.nextSlotNo + 1;
  }
  return fresh;
}
