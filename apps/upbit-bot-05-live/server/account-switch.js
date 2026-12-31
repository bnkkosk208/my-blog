// v2.17 업비트 계정 바꾸기(spec-account-switch.md): 표시 파일·계정 표시값·기록 파일 지우기·부팅 마무리
// 원칙: 새 키는 맨 마지막에 쓴다 — "새 키 + 옛 기록"은 어느 순간·어느 중단 지점에서도 없다
// - data/account.json: { version, epoch, keyHash } — epoch는 초기화할 때마다 새 무작위 값, keyHash는 이 기록을 만든 키의 Access Key SHA-256(원문 없음)
// - data/account-switch.json: 초기화 중 표시. 남아 있으면 다음에 켤 때 취소하거나 마무리한다
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseEnv, writeFileAtomic, clearUpbitKeys, scrubEnvBackups } from './env.js';
import { createFileStorage } from './file-storage.js';
import { createStore } from '../lib/store.js';
import { defaultSettings2, SETTINGS_KEY } from '../lib/slots.js';

export const SWITCH_PHRASE = '전부 초기화';
/** 체결을 확인하지 못한 주문이 이 시간 안이면 계정 바꾸기를 막는다 */
export const PENDING_RECENT_MS = 10 * 60 * 1000;
const EPOCH_RE = /^[A-Za-z0-9_-]{8,64}$/;
// data 폴더 안에서 지울 사본 이름(.bak-*·.bad-*·.tmp)
const COPY_RE = /\.(bak|bad)(-[^/\\]*)?$|\.tmp$/;

export const hashAccessKey = (k) => crypto.createHash('sha256').update(String(k)).digest('hex');
export const newEpoch = () => crypto.randomBytes(12).toString('base64url');

/** 장부 폴더 기준의 파일 이름(요청에서 경로를 받지 않는다) */
export function dataFiles(dir) {
  return {
    dir,
    ledgerFile: path.join(dir, 'positions.json'),
    engineFile: path.join(dir, 'engine.json'),
    devicesFile: path.join(dir, 'devices.json'),
    auditFile: path.join(dir, 'remote-audit.log'),
    kakaoTokenFile: path.join(dir, 'kakao-token.json')
  };
}

const markerPath = (dir) => path.join(dir, 'account-switch.json');
const accountPath = (dir) => path.join(dir, 'account.json');

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, JSON.stringify(obj));
}

// ---------- 계정 표시값 ----------
export function createAccount(dir, { log = () => {} } = {}) {
  const file = accountPath(dir);
  let data = { version: 1, epoch: '', keyHash: '' };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw?.version !== 1 || typeof raw.epoch !== 'string') throw new Error('format');
    data = { version: 1, epoch: raw.epoch, keyHash: typeof raw.keyHash === 'string' ? raw.keyHash : '' };
  } catch (e) {
    if (e.code !== 'ENOENT') {
      // 어느 계정인지 모르면 옛 화면의 기록을 받지 않는 쪽으로(새 표시값)
      data.epoch = newEpoch();
      log('경고: 계정 표시 파일(account.json)을 읽지 못해 새 표시값을 만들었습니다');
      try { writeJson(file, data); } catch (e2) { /* 다음 저장 때 */ }
    }
  }
  return {
    file,
    get epoch() { return data.epoch; },
    get keyHash() { return data.keyHash; },
    /** 파일이 없던 사용자: 지금 키를 이 기록의 키로 본다(저장은 save 때) */
    assume(hash) {
      if (!data.keyHash && hash) data.keyHash = hash;
    },
    save(patch = {}) {
      const next = { ...data, ...patch };
      writeJson(file, next);
      data = next;
    }
  };
}

// ---------- 표시 파일 ----------
export function readMarker(dir) {
  try {
    const m = JSON.parse(fs.readFileSync(markerPath(dir), 'utf8'));
    if (m?.version !== 1 || !EPOCH_RE.test(m.epoch || '') || typeof m.oldKeyHash !== 'string') throw new Error('format');
    return { ...m, keepDeviceId: typeof m.keepDeviceId === 'string' ? m.keepDeviceId : '', owner: m.owner === 'server' ? 'server' : 'none' };
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    return { broken: true };
  }
}

export function writeMarker(dir, m) {
  writeJson(markerPath(dir), { version: 1, ...m });
}

export function removeMarker(dir) {
  fs.rmSync(markerPath(dir), { force: true });
}

// ---------- 지우기 ----------
function removeCopies(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  // 이름이 맞으면 폴더·심볼릭 링크도 지운다(남으면 verifyWiped가 계속 실패해 서버가 켜지지 않음). 링크는 링크만 지우고 가리키는 곳은 건드리지 않는다(Review)
  for (const d of names) if (COPY_RE.test(d.name)) fs.rmSync(path.join(dir, d.name), { recursive: true, force: true });
}

/** 감사 로그·하루 요약·data 폴더의 사본 지우기. files는 서버가 정한 경로만 */
export function wipeCopies(files) {
  fs.rmSync(files.auditFile, { force: true });
  fs.rmSync(`${files.auditFile}.1`, { force: true });
  removeCopies(files.dir);
  fs.rmSync(path.join(files.dir, 'report'), { recursive: true, force: true });
}

/** 초기화 직후의 엔진 저장값: 모의 모드·기본 종목·정지. 서버 실행이 아니면 비워 둔다 */
export function writeFreshEngine(store, owner, at) {
  store.set('engine', { owner, mode: 'paper', at });
  if (owner === 'server') store.set(SETTINGS_KEY, defaultSettings2());
}

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
};

/** 파일을 다시 읽어 옛 기록이 없는지 확인한다. 남아 있으면 throw */
export function verifyWiped(files, { keepDeviceId = '' } = {}) {
  const must = (ok, what) => { if (!ok) throw Object.assign(new Error(`not_wiped:${what}`), { code: 'ENOTWIPED' }); };
  const l = readJson(files.ledgerFile);
  must(!l || [l.live, l.dry, l.pending, l.cost?.live, l.cost?.dry].every((b) => !b || !Object.keys(b).length), 'ledger');
  const items = readJson(files.engineFile)?.items || {};
  must(Object.keys(items).every((k) => /:(engine|settings2)$/.test(k)), 'engine');
  must((readJson(files.devicesFile)?.devices || []).every((d) => d.id === keepDeviceId), 'devices');
  must(!fs.existsSync(files.kakaoTokenFile), 'kakao');
  must(!fs.existsSync(files.auditFile), 'audit');
  must(!fs.existsSync(path.join(files.dir, 'report')), 'report');
  let names = [];
  try { names = fs.readdirSync(files.dir); } catch (e) { /* 폴더 없음 */ }
  must(!names.some((n) => COPY_RE.test(n)), 'copies');
}

/**
 * 서버를 켤 때 .env·장부·엔진 파일을 읽기 전에 부른다. 표시 파일이 없으면 아무것도 하지 않는다
 * - 옛 키를 지우기 전에 멈췄으면(표시가 prepared이고 .env가 옛 키) 취소: 표시만 지운다
 * - 그 밖(깨진 표시 포함)은 남은 기록을 마저 지운다. 실패하면 throw — 서버를 시작하지 않는다
 * @returns {null|'cancelled'|'finished'}
 */
export function finishAccountSwitch({ envFile, files, now = () => Date.now(), log = () => {} }) {
  const m = readMarker(files.dir);
  if (!m) return null;
  let env = {};
  try {
    env = parseEnv(fs.readFileSync(envFile, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const access = String(env.UPBIT_ACCESS_KEY || '');
  const hasKey = !!access && !access.startsWith('여기에');
  if (!m.broken && m.phase === 'prepared' && hasKey && m.oldKeyHash === hashAccessKey(access)) {
    removeMarker(files.dir);
    log('계정 바꾸기가 시작 전에 멈춰 취소했습니다(키·기록 그대로)');
    return 'cancelled';
  }
  // 표시가 깨져 옛 키인지 알 수 없으면 키도 비운다
  if (m.broken && hasKey) clearUpbitKeys(envFile);
  const keep = m.broken ? '' : m.keepDeviceId;
  const devices = keep ? (readDevices(files.devicesFile).filter((d) => d?.id === keep)) : [];
  fs.rmSync(files.engineFile, { force: true });
  fs.rmSync(files.ledgerFile, { force: true });
  fs.rmSync(files.kakaoTokenFile, { force: true });
  if (devices.length) writeJson(files.devicesFile, { version: 1, devices });
  else fs.rmSync(files.devicesFile, { force: true });
  wipeCopies(files);
  const storage = createFileStorage(files.engineFile, { now, log });
  writeFreshEngine(createStore({ storage }), m.broken ? 'none' : m.owner, now());
  storage.flush();
  const failed = scrubEnvBackups(envFile);
  if (failed) log(`경고: .env 백업 ${failed}개에서 옛 업비트 키를 지우지 못했습니다 — 직접 지워 주세요`);
  verifyWiped(files, { keepDeviceId: keep });
  writeJson(accountPath(files.dir), { version: 1, epoch: m.broken ? newEpoch() : m.epoch, keyHash: '' });
  removeMarker(files.dir);
  log('멈췄던 계정 바꾸기를 마무리했습니다(기록 초기화 완료). 업비트 키를 다시 넣어 주세요');
  return 'finished';
}

function readDevices(file) {
  try {
    const d = readJson(file);
    return Array.isArray(d?.devices) ? d.devices : [];
  } catch (e) {
    return [];
  }
}
