// v2.5 서버 엔진 저장소: 브라우저 localStorage와 같은 getItem/setItem/removeItem/key/length 모양의 파일 저장소
// lib/store.js createStore({ storage })에 그대로 넘겨 브라우저와 같은 키·값(settings2, bot2:paper …)으로 저장한다
// - 쓰기는 묶어서 최소 minIntervalMs 간격(디스크 부담 방지), flush()는 즉시
// - 임시 파일에 쓰고 rename(원자적), 권한 0600(ledger.js와 같은 방식)
// - 깨진 파일은 <파일>.bad-<시각>으로 보관하고 빈 상태로 시작(broken=true)
import fs from 'node:fs';
import path from 'node:path';

export function createFileStorage(file, {
  log = () => {},
  minIntervalMs = 1000,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (t) => clearTimeout(t)
} = {}) {
  let items = {};
  let broken = false;
  let dirty = false;
  let frozen = false;
  let timer = null;
  let lastWrite = 0;
  let lastSave = null;

  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || raw.version !== 1 || typeof raw.items !== 'object' || raw.items === null) throw new Error('format');
    for (const [k, v] of Object.entries(raw.items)) if (typeof v === 'string') items[k] = v;
  } catch (e) {
    if (e.code !== 'ENOENT') {
      broken = true;
      try { fs.renameSync(file, `${file}.bad-${now()}`); } catch (e2) { /* 무시 */ }
      log('경고: 서버 엔진 저장 파일을 읽지 못해 빈 상태로 시작합니다(깨진 파일은 .bad-로 보관)');
      items = {};
    }
  }

  function write() {
    clearTimer(timer);
    timer = null;
    if (!dirty || frozen) return;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, items }), { mode: 0o600 });
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch (e) { /* Windows 등 */ }
    dirty = false;
    lastWrite = now();
    lastSave = lastWrite;
  }

  function schedule() {
    dirty = true;
    if (timer) return;
    const wait = Math.max(0, lastWrite + minIntervalMs - now());
    timer = setTimer(() => {
      timer = null;
      try { write(); } catch (e) { log(`경고: 서버 엔진 상태 저장 실패(${e.code || e.name})`); }
    }, wait);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  return {
    file,
    get broken() { return broken; },
    get lastSave() { return lastSave; },
    get length() { return Object.keys(items).length; },
    key(i) { return Object.keys(items)[i] ?? null; },
    getItem(k) { return Object.prototype.hasOwnProperty.call(items, k) ? items[k] : null; },
    setItem(k, v) {
      const s = String(v);
      if (items[k] === s) return;
      items[k] = s;
      schedule();
    },
    removeItem(k) {
      if (!Object.prototype.hasOwnProperty.call(items, k)) return;
      delete items[k];
      schedule();
    },
    /** v2.17 계정 바꾸기: 모든 값을 비운다(파일에는 flush 때) */
    clear() {
      items = {};
      broken = false;
      frozen = false;
      schedule();
    },
    /** 지우기로 정한 값을 더는 파일에 쓰지 않는다(clear까지). 지우다 멈춘 채 다른 프로세스가 마무리해도 옛 값을 되살리지 않게(Review) */
    freeze() {
      frozen = true;
    },
    /** 묶어 둔 쓰기를 지금 파일에 쓴다(종료 신호·이전 직후) */
    flush() {
      write();
    }
  };
}
