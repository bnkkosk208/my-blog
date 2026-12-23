// v2.8 원격 접속(휴대폰): 기기 등록(페어링)·기기 세션·원격 PIN·감사 로그. 외부 라이브러리 없이 Node 내장 crypto만 쓴다
// - 등록 시작은 PC(로컬 채널)에서만. 코드 8자리·5분·1회용, 코드당 5회 틀리면 폐기
// - 기기 토큰(32바이트)은 HttpOnly 쿠키로만 휴대폰에 간다. 서버에는 SHA-256 해시만 저장(server/data/devices.json)
// - PIN은 scrypt 해시로만 보관(.env REMOTE_PIN_HASH). 5회 틀리면 원격 위험 동작 30분 잠금
// - 원격 인증 실패(틀린 코드·모르는 쿠키) 10회/10분 → 15분 잠금. 로컬 채널 잠금과 따로 센다
// - 감사 로그(server/data/remote-audit.log)에는 토큰·PIN·본문 값을 넣지 않는다
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const COOKIE_NAME = '__Host-ubdev02';
export const PAIR_CODE_TTL_MS = 5 * 60 * 1000;
export const PAIR_MAX_TRIES = 5;
export const REMOTE_MAX_FAIL = 10;
export const REMOTE_FAIL_WINDOW_MS = 10 * 60 * 1000;
export const REMOTE_LOCK_MS = 15 * 60 * 1000;
export const PIN_MAX_FAIL = 5;
export const PIN_LOCK_MS = 30 * 60 * 1000;
export const PIN_RE = /^\d{6,12}$/;
export const AUDIT_MAX_BYTES = 1024 * 1024;
const DAY = 86400000;
// 마지막 접속 시각은 10분에 한 번만 파일에 쓴다(폴링마다 쓰지 않게)
const SEEN_SAVE_MS = 10 * 60 * 1000;
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

/** 같은 숫자 반복(111111)·연속 숫자(123456, 987654)는 쓰지 않는다 */
export function weakPin(pin) {
  const s = String(pin);
  if (/^(\d)\1+$/.test(s)) return true;
  let up = true;
  let down = true;
  for (let i = 1; i < s.length; i++) {
    const d = Number(s[i]) - Number(s[i - 1]);
    if (d !== 1 && d !== -9) up = false;
    if (d !== -1 && d !== 9) down = false;
  }
  return up || down;
}

export function hashPin(pin) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(String(pin), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64url')}$${h.toString('base64url')}`;
}

export function verifyPinHash(pin, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, salt, hash] = parts;
  try {
    const want = Buffer.from(hash, 'base64url');
    const got = crypto.scryptSync(String(pin), Buffer.from(salt, 'base64url'), want.length, { N: Number(N), r: Number(r), p: Number(p) });
    return want.length > 0 && crypto.timingSafeEqual(got, want);
  } catch (e) {
    return false;
  }
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    const k = part.slice(0, i).trim();
    if (!(k in out)) out[k] = part.slice(i + 1).trim();
  }
  return out;
}

/** 기기 이름: 화면에 보여 줄 짧은 글자만(제어 문자·꺾쇠 제거, 1~30자) */
export function cleanDeviceName(v) {
  const s = String(v || '').replace(/[\u0000-\u001f\u007f<>"'`\\]/g, '').trim().slice(0, 30);
  return s || '내 휴대폰';
}

export function deviceCookie(token, maxAgeSec) {
  return `${COOKIE_NAME}=${token}; Path=/; Max-Age=${Math.max(0, Math.floor(maxAgeSec))}; Secure; HttpOnly; SameSite=Strict`;
}

export const clearDeviceCookie = () => `${COOKIE_NAME}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Strict`;

/**
 * @param {object} o
 * @param {string} o.devicesFile server/data/devices.json
 * @param {string} o.auditFile server/data/remote-audit.log
 * @param {string} [o.pinHash] REMOTE_PIN_HASH
 * @param {number} [o.deviceDays] 최대 일수(1~90)
 * @param {number} [o.idleDays] 미사용 만료 일수
 */
export function createRemoteAuth({ devicesFile, auditFile, pinHash = '', deviceDays = 30, idleDays = 7, now = () => Date.now(), log = () => {} } = {}) {
  let devices = load();
  let pair = null; // { codeHash, expiresAt, tries }
  const remoteFails = []; // 실패 시각(최근 10분)
  let remoteLockedUntil = 0;
  let pinFails = 0;
  let pinLockedUntil = 0;

  function load() {
    try {
      const d = JSON.parse(fs.readFileSync(devicesFile, 'utf8'));
      return Array.isArray(d?.devices) ? d.devices.filter((x) => x && typeof x.hash === 'string' && typeof x.id === 'string') : [];
    } catch (e) {
      return [];
    }
  }

  function write(list) {
    fs.mkdirSync(path.dirname(devicesFile), { recursive: true });
    const tmp = `${devicesFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, devices: list }, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, devicesFile);
    try { fs.chmodSync(devicesFile, 0o600); } catch (e) { /* Windows */ }
  }

  function save() {
    try {
      write(devices);
    } catch (e) {
      log(`경고: 기기 목록을 저장하지 못했습니다(${e && e.code})`);
    }
  }

  function audit({ channel = 'remote', device = '', login = '', action = '', result = '' } = {}) {
    try {
      fs.mkdirSync(path.dirname(auditFile), { recursive: true });
      try {
        if (fs.statSync(auditFile).size > AUDIT_MAX_BYTES) fs.renameSync(auditFile, `${auditFile}.1`);
      } catch (e) { /* 아직 없음 */ }
      const line = JSON.stringify({ at: new Date(now()).toISOString(), ch: channel, dev: String(device).slice(0, 30), login: String(login).slice(0, 100), act: String(action).slice(0, 80), res: String(result).slice(0, 40) });
      fs.appendFileSync(auditFile, `${line}\n`, { mode: 0o600 });
    } catch (e) {
      // 감사 로그 실패는 동작을 막지 않는다
    }
  }

  // ---------- 원격 인증 실패 잠금 ----------
  function remoteLocked() {
    return now() < remoteLockedUntil;
  }

  /** @returns {boolean} 이번 실패로 막 잠겼는지 */
  function noteRemoteFail() {
    const t = now();
    while (remoteFails.length && t - remoteFails[0] > REMOTE_FAIL_WINDOW_MS) remoteFails.shift();
    remoteFails.push(t);
    if (remoteFails.length >= REMOTE_MAX_FAIL) {
      remoteFails.length = 0;
      remoteLockedUntil = t + REMOTE_LOCK_MS;
      return true;
    }
    return false;
  }

  // ---------- 페어링 ----------
  function startPair() {
    const code = String(crypto.randomInt(0, 100000000)).padStart(8, '0');
    pair = { codeHash: sha256(code), expiresAt: now() + PAIR_CODE_TTL_MS, tries: 0 };
    return { code, expiresAt: pair.expiresAt };
  }

  function pairStatus() {
    if (pair && now() > pair.expiresAt) pair = null;
    return pair ? { active: true, expiresAt: pair.expiresAt } : { active: false, expiresAt: null };
  }

  function cancelPair() {
    pair = null;
  }

  const err = (status, code, message, extra = {}) => ({ ok: false, status, code, message, ...extra });

  function finishPair({ code, name, login = '' } = {}) {
    if (remoteLocked()) return err(429, 'remote_locked', '원격 인증 실패가 반복되어 15분간 잠겼어요');
    pairStatus();
    if (!pair) {
      const locked = noteRemoteFail();
      return err(400, 'pair_expired', '유효한 등록 코드가 없어요. PC에서 [휴대폰 등록]을 다시 눌러 주세요', { justLocked: locked });
    }
    const given = sha256(String(code || '').replace(/\D/g, ''));
    if (!crypto.timingSafeEqual(Buffer.from(given), Buffer.from(pair.codeHash))) {
      pair.tries += 1;
      const left = PAIR_MAX_TRIES - pair.tries;
      if (left <= 0) pair = null;
      const locked = noteRemoteFail();
      return err(401, 'pair_wrong', left > 0 ? `코드가 맞지 않아요(남은 기회 ${left}번)` : '코드를 5번 틀려 폐기했어요. PC에서 다시 발급해 주세요', { justLocked: locked });
    }
    pair = null;
    const token = crypto.randomBytes(32).toString('base64url');
    const t = now();
    const device = {
      id: crypto.randomBytes(6).toString('hex'),
      name: cleanDeviceName(name),
      login: String(login || '').toLowerCase().slice(0, 100),
      hash: sha256(token),
      createdAt: t,
      lastSeen: t,
      expiresAt: t + deviceDays * DAY
    };
    devices.push(device);
    save();
    return { ok: true, token, device: publicDevice(device), maxAgeSec: deviceDays * 86400 };
  }

  // ---------- 기기 세션 ----------
  function expired(d, t = now()) {
    return t > d.expiresAt || t - d.lastSeen > idleDays * DAY;
  }

  function prune() {
    const before = devices.length;
    devices = devices.filter((d) => !expired(d));
    if (devices.length !== before) save();
  }

  /**
   * 쿠키 확인
   * @param {{count?:boolean}} [opts] count=false면 실패를 잠금 카운터에 세지 않는다(/health처럼 인증 전 상태만 묻는 곳 — 해제된 기기의 폴링이 등록을 잠그지 않게)
   * @returns {{ok:true, device:object}|{ok:false, reason:'none'|'invalid'|'expired'|'login', justLocked?:boolean}}
   */
  function authenticate(cookieHeader, login = '', { count = true } = {}) {
    const token = parseCookies(cookieHeader)[COOKIE_NAME];
    if (!token) return { ok: false, reason: 'none' };
    const h = Buffer.from(sha256(token));
    const d = devices.find((x) => x.hash.length === h.length && crypto.timingSafeEqual(Buffer.from(x.hash), h));
    if (!d) return { ok: false, reason: 'invalid', justLocked: count ? noteRemoteFail() : false };
    const t = now();
    if (expired(d, t)) {
      devices = devices.filter((x) => x !== d);
      save();
      return { ok: false, reason: 'expired' };
    }
    if (d.login && d.login !== String(login || '').toLowerCase()) return { ok: false, reason: 'login', justLocked: count ? noteRemoteFail() : false };
    if (t - d.lastSeen > SEEN_SAVE_MS) {
      d.lastSeen = t;
      save();
    }
    return { ok: true, device: d };
  }

  function publicDevice(d) {
    return { id: d.id, name: d.name, login: d.login, createdAt: d.createdAt, lastSeen: d.lastSeen, expiresAt: Math.min(d.expiresAt, d.lastSeen + idleDays * DAY) };
  }

  function list() {
    prune();
    return devices.map(publicDevice);
  }

  function remove(id) {
    const before = devices.length;
    devices = devices.filter((d) => d.id !== id);
    if (devices.length === before) return false;
    save();
    return true;
  }

  function removeAll() {
    const n = devices.length;
    devices = [];
    save();
    return n;
  }

  /** v2.17 계정 바꾸기: 이 기기만 남기고(''이면 모두) 해제, 발급한 등록 코드도 폐기. 저장 실패는 throw */
  function removeAllExcept(id = '') {
    const next = devices.filter((d) => id && d.id === id);
    const removed = devices.length - next.length;
    write(next);
    devices = next;
    pair = null;
    return removed;
  }

  // ---------- PIN ----------
  /** @returns {'ok'|'unset'|'missing'|'bad'|'locked'} 'bad'이면 justLocked로 막 잠겼는지 알린다 */
  function checkPin(pin) {
    if (!pinHash) return 'unset';
    if (now() < pinLockedUntil) return 'locked';
    if (typeof pin !== 'string' || !pin) return 'missing';
    if (PIN_RE.test(pin) && verifyPinHash(pin, pinHash)) {
      pinFails = 0;
      return 'ok';
    }
    pinFails += 1;
    if (pinFails >= PIN_MAX_FAIL) {
      pinFails = 0;
      pinLockedUntil = now() + PIN_LOCK_MS;
      return 'locked-now';
    }
    return 'bad';
  }

  return {
    startPair,
    pairStatus,
    cancelPair,
    finishPair,
    authenticate,
    list,
    remove,
    removeAll,
    removeAllExcept,
    checkPin,
    audit,
    remoteLocked,
    noteRemoteFail,
    get pinConfigured() { return !!pinHash; },
    get count() { prune(); return devices.length; },
    get deviceDays() { return deviceDays; },
    get idleDays() { return idleDays; }
  };
}
