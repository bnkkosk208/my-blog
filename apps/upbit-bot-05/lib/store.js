// 저장(localStorage). 저장소를 인자로 받는다. 실패하면 false를 돌려주고, 부른 쪽은 메모리로 이어 간다.
import { SLOTS, validBar } from './candles.js';
import { RULES_V } from './replay.js';

export const PREFIX = 'upbit-bot-05:v1:';
export const COIN_KEYS = ['BTC', 'ETH'];
export const CHUNK_DAYS = 30;
export const CHUNK_SLOTS = CHUNK_DAYS * SLOTS;
export const KEEP_DAYS = 90;
export const MAX_CHARS = 1500000;
export const MIN_KRW = 50000;
export const MAX_KRW = 100000000;
const WARMUP_MIN = 50;

/** 봉 묶음을 짧은 글로. first는 첫 칸 번호, prevClose는 바로 앞 종가 */
export function encodeBars({ first, prevClose, bars }) {
  if (!Number.isInteger(prevClose) || !bars.every((b) => b.every(Number.isInteger))) {
    return JSON.stringify({ first, prevClose, bars });
  }
  let last = prevClose;
  const rows = bars.map(([o, h, l, c]) => {
    const row = [o - last, h - Math.max(o, c), Math.min(o, c) - l, c - o];
    last = c;
    return row.map((v) => v.toString(36)).join(',');
  });
  return [`${first},${prevClose}`, ...rows].join(';');
}

/** 깨졌으면 예외를 던진다 */
export function decodeBars(text) {
  let out;
  if (text.startsWith('{')) {
    out = JSON.parse(text);
  } else {
    const [head, ...rows] = text.split(';');
    const [first, prevClose] = head.split(',').map(Number);
    let last = prevClose;
    const bars = rows.map((row) => {
      const v = row.split(',').map((x) => parseInt(x, 36));
      if (v.length !== 4) throw new Error('bad row');
      const o = last + v[0];
      const c = o + v[3];
      last = c;
      return [o, Math.max(o, c) + v[1], Math.min(o, c) - v[2], c];
    });
    out = { first, prevClose, bars };
  }
  if (!Number.isInteger(out.first) || !Array.isArray(out.bars) || !out.bars.every(validBar)) throw new Error('bad bars');
  return out;
}

function get(storage, key) {
  try { return storage.getItem(PREFIX + key); } catch { return null; }
}
function set(storage, key, value) {
  try { storage.setItem(PREFIX + key, value); return true; } catch { return false; }
}
function ownKeys(storage) {
  try {
    return Array.from({ length: storage.length }, (_, i) => storage.key(i)).filter((k) => k?.startsWith(PREFIX));
  } catch { return []; }
}
function removeKeys(storage, keep) {
  for (const key of ownKeys(storage)) {
    if (keep.includes(key.slice(PREFIX.length))) continue;
    try { storage.removeItem(key); } catch { /* 지울 수 없으면 둔다 */ }
  }
}

export const saveMeta = (storage, meta) => set(storage, 'meta', JSON.stringify(meta));
export const saveDaily = (storage, k, bars) => set(storage, `daily:${COIN_KEYS[k]}`, JSON.stringify(bars));
export const saveChunk = (storage, k, index, chunk) => set(storage, `m15:${COIN_KEYS[k]}:${index}`, encodeBars(chunk));
/** 다음 요청을 보내도 되는 시각. 새로 고침과 여러 탭에서 함께 쓴다 */
export const saveNet = (storage, at) => set(storage, 'net', String(at));
export const loadNet = (storage) => Number(get(storage, 'net')) || 0;

export function usedChars(storage) {
  return ownKeys(storage).reduce((sum, k) => sum + k.length + (get(storage, k.slice(PREFIX.length))?.length ?? 0), 0);
}

/** 05호 것만 지운다. 요청 간격(net)은 업비트와의 약속이라 남긴다 */
export const clearAll = (storage) => removeKeys(storage, ['net']);

export function loadMeta(storage) {
  try {
    const m = JSON.parse(get(storage, 'meta'));
    const ok = Number.isInteger(m.startDay) && m.startDay > 0 && Number.isInteger(m.startKrw)
      && m.startKrw >= MIN_KRW && m.startKrw <= MAX_KRW;
    return ok ? m : null;
  } catch { return null; }
}

function readDaily(storage, k) {
  const text = get(storage, `daily:${COIN_KEYS[k]}`);
  if (text === null) return null;
  const bars = JSON.parse(text);
  if (!Array.isArray(bars) || bars.length < WARMUP_MIN || !bars.every(validBar)) throw new Error('bad daily');
  return bars;
}

function readCheckpoint(storage, meta) {
  const text = get(storage, 'ckpt');
  if (text === null) return null;
  const c = JSON.parse(text);
  const days = c.day - meta.startDay;
  const partOk = (name) => c[name].days === days && Number.isFinite(c[name].swing.cash)
    && c.equity[name].length === days && c.equity[name].every(Number.isFinite) && Array.isArray(c.log[name]);
  const ok = c.rulesV === RULES_V && days > 0 && days % CHUNK_DAYS === 0 && partOk('half') && partOk('only04')
    && c.half.trend && c.daily.length === 2 && c.daily.every((l) => l.length >= WARMUP_MIN && l.every(validBar));
  if (!ok) throw new Error('bad ckpt');
  return c;
}

function readChunks(storage, k, meta, fromChunk) {
  const bars = [];
  for (let i = fromChunk; ; i++) {
    const text = get(storage, `m15:${COIN_KEYS[k]}:${i}`);
    if (text === null) return bars;
    const chunk = decodeBars(text);
    if (chunk.first !== meta.startDay * SLOTS + i * CHUNK_SLOTS || chunk.bars.length > CHUNK_SLOTS) throw new Error('bad chunk');
    for (const b of chunk.bars) bars.push(b);
    if (chunk.bars.length < CHUNK_SLOTS) return bars; // 덜 찬 묶음 뒤는 다시 받는다
  }
}

/**
 * { meta, daily: [비트, 이더], m15: [비트, 이더], ckpt }를 돌려준다.
 * meta가 깨졌으면 meta: null, 나머지가 깨졌거나 규칙 버전이 다르면 meta만 남기고 비운다.
 */
export function load(storage) {
  const empty = { daily: [null, null], m15: [[], []], ckpt: null };
  const meta = loadMeta(storage);
  if (!meta) return { meta: null, ...empty };
  try {
    if (meta.rulesV !== RULES_V) throw new Error('rules changed');
    const ckpt = readCheckpoint(storage, meta);
    const fromChunk = ckpt ? (ckpt.day - meta.startDay) / CHUNK_DAYS : 0;
    return {
      meta, ckpt,
      daily: [0, 1].map((k) => readDaily(storage, k)),
      m15: [0, 1].map((k) => readChunks(storage, k, meta, fromChunk)),
    };
  } catch {
    removeKeys(storage, ['meta', 'net']);
    const fresh = { ...meta, rulesV: RULES_V };
    saveMeta(storage, fresh);
    return { meta: fresh, ...empty };
  }
}

/** 버려도 되는 날 수(시작일부터, 30일 묶음 단위). 버릴 것이 없으면 0 */
export function compactableDays(totalDays, alreadyDays = 0) {
  const days = Math.floor((totalDays - KEEP_DAYS) / CHUNK_DAYS) * CHUNK_DAYS;
  return days > alreadyDays ? days : 0;
}

/**
 * 옛 묶음을 체크포인트로 바꾼다. 체크포인트를 쓰고 다시 읽어 확인한 뒤에만 옛 묶음을 지운다.
 * result는 replay.js makeCheckpoint의 결과. 성공하면 저장한 체크포인트, 실패하면 null
 */
export function compact(storage, meta, day, result) {
  const { half, only04, daily } = result;
  const ckpt = {
    rulesV: RULES_V, day, half: half.state, only04: only04.state,
    equity: { half: half.equity, only04: only04.equity },
    log: { half: half.log, only04: only04.log }, daily,
  };
  const text = JSON.stringify(ckpt);
  if (!set(storage, 'ckpt', text) || get(storage, 'ckpt') !== text) return null;
  const firstKept = (day - meta.startDay) / CHUNK_DAYS;
  for (const key of ownKeys(storage)) {
    const [kind, , index] = key.slice(PREFIX.length).split(':');
    if (kind === 'm15' && Number(index) < firstKept) {
      try { storage.removeItem(key); } catch { /* 남아도 읽을 때 건너뛴다 */ }
    }
  }
  return ckpt;
}

/** 저장한 체크포인트를 replay의 from으로 */
export const fromCheckpoint = (ckpt, name) => (ckpt
  ? { state: ckpt[name], equity: ckpt.equity[name], log: ckpt.log[name] } : null);
