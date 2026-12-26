// v2.4 카카오톡 매매 알림 큐(브라우저). 카카오 API는 로컬 서버만 부르고, 여기서는 로컬 서버 /api/notify/*만 부른다
// 매매와 완전히 분리: onLog는 큐에 넣고 바로 돌아오며 어떤 예외도 밖으로 던지지 않는다
import { isOneShot } from '../lib/strategies.js';
import { formatTradeText, formatAlertText, formatNoticeText, noticeId, notifyId } from '../lib/notify-format.js';

export const RETRY_DELAYS_MS = [5000, 30000];
export const REQUEST_TIMEOUT_MS = 12000;
export const QUEUE_MAX = 50;
const ALERT_THROTTLE_MS = 30 * 60 * 1000;
const WARN_THROTTLE_MS = 10 * 60 * 1000;
const RECENT_MAX = 10;

export const DEFAULT_NOTIFY_SETTINGS = { on: false, paper: true, alerts: false, daily: true };

export function normalizeNotifySettings(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    on: r.on === true,
    paper: r.paper !== false,
    alerts: r.alerts === true,
    daily: r.daily !== false // v0.6 아침 요약(서버 실행일 때만 보낸다)
  };
}

/**
 * 알림 보낼지·무엇을 보낼지(순수 함수, v2.5: 브라우저 큐와 서버 엔진이 함께 쓴다)
 * @param {object} entry 로그 항목
 * @param {{on,paper,alerts}} s 알림 설정
 * @param {{ korean?:string, now?:number, alertSeen?:Map }} o alertSeen: 같은 오류 30분 1회 제한용(호출하는 쪽이 보관)
 * @returns {{id:string, text:string}|null}
 */
export function notifyPlan(entry, s, { korean = '', now = Date.now(), alertSeen = new Map() } = {}) {
  if (!s?.on || !entry) return null;
  if (entry.mode === 'paper' && !s.paper) return null;
  // 이탈 신호 해제, 손절·이탈 매도와 그 실패, 옛 규칙 보유분의 고점 대비 매도·시간 손절·익절·쓸 돈 소진
  if (entry.notice) {
    const text = formatNoticeText(entry, { korean });
    return text ? { id: noticeId(entry), text } : null;
  }
  // 봇이 다 판 것은 바로 뒤의 알림 하나로 보낸다(일부만 팔렸으면 체결 내역을 보낸다)
  if (entry.kind === 'sell' && (entry.stop || entry.trail || entry.take || entry.exit || entry.cut) && !entry.part) return null;
  // 눌림목은 한 번에 모두 사므로 매수도 알린다. 2배 물타기의 단계별 자동 매수는 보내지 않는다(쓸 돈을 다 썼을 때만 알린다)
  if (entry.kind === 'buy' && !entry.manual && !isOneShot(entry.rule)) return null;
  if (entry.kind === 'buy' || entry.kind === 'sell') return { id: notifyId(entry), text: formatTradeText(entry, { korean }) };
  if (entry.kind === 'error' && s.alerts) {
    const key = `${entry.mode}|${entry.slotId || entry.market}|${entry.msg}`;
    if (now - (alertSeen.get(key) || -Infinity) < ALERT_THROTTLE_MS) return null;
    alertSeen.set(key, now);
    return { id: `${notifyId(entry)}:err`.slice(0, 100), text: formatAlertText(entry, { korean }) };
  }
  return null;
}

/** 계좌 한도로 신규 매수 중단 알림(설정에서 경고 알림을 켰을 때만) */
// all: 전체 손실 한도로 새 매수를 멈춤 — 사람이 확인해야 하므로 경고 알림을 꺼도 보낸다
export function haltPlan({ mode, reason, all = false, at = Date.now() }, s) {
  if (!s?.on || (!s.alerts && !all)) return null;
  if (mode === 'paper' && !s.paper) return null;
  return { id: `${mode}:halt:${Math.round(at)}`, text: formatAlertText({ mode, reason, at }, { kind: all ? 'haltAll' : 'halt' }) };
}

/**
 * @param {object} o
 * @param {()=>string|null} o.getBase 로컬 서버 주소(''=현재 주소, null=로컬 서버 없음)
 * @param {()=>string} o.getToken 로컬 토큰(sessionStorage)
 * @param {()=>{on:boolean,paper:boolean,alerts:boolean}} o.getSettings
 * @param {(market:string)=>string} [o.koreanOf] 종목 한글명
 * @param {(r:{at:number, ok:boolean, text:string, retries:number})=>void} [o.onResult] 최근 결과 갱신 알림
 * @param {(msg:string)=>void} [o.onWarn] 최종 실패 경고(로그 warn — 알림 대상이 아님)
 * @param {(code:string)=>void} [o.onAuthFail] 로컬 토큰 인증 실패
 */
export function createNotifier({
  getBase,
  getToken,
  getSettings,
  koreanOf = () => '',
  fetchImpl = (...a) => globalThis.fetch(...a),
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  onResult = () => {},
  onWarn = () => {},
  onAuthFail = () => {},
  // v2.8 휴대폰 원격 화면: 토큰 대신 기기 쿠키 + 전용 헤더
  getHeaders = null
}) {
  const queue = [];
  const recent = [];
  const alertSeen = new Map();
  const warnSeen = new Map();
  let busy = false;
  let paused = false;

  const available = () => {
    try {
      return getBase() != null;
    } catch (e) {
      return false;
    }
  };

  async function call(method, path, body) {
    const base = getBase();
    if (base == null) return { ok: false, code: 'no_server', message: '로컬 서버에서만 쓸 수 있습니다', retryable: false };
    let res;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { ...(getHeaders ? getHeaders() : { 'X-Local-Token': getToken() || '' }), ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : undefined
      });
    } catch (e) {
      return { ok: false, code: 'network', message: '로컬 서버에 연결할 수 없습니다', retryable: true };
    }
    let d = null;
    try { d = await res.json(); } catch (e) { d = null; }
    if ((res.status === 401 && d?.code !== 'pin_wrong') || (res.status === 429 && d?.code === 'locked')) {
      return { ok: false, code: 'local_token', message: d?.message || '로컬 토큰 인증 실패', retryable: false, auth: true };
    }
    if (res.status === 404 && path.startsWith('/api/notify/')) {
      return { ok: false, code: 'old_server', message: '서버를 새 버전으로 업데이트하세요', retryable: false };
    }
    if (d && typeof d === 'object') {
      if (d.ok) return d;
      return { ...d, ok: false, retryable: d.retryable ?? res.status >= 500 };
    }
    return { ok: false, code: `http_${res.status}`, message: `로컬 서버 응답 오류(${res.status})`, retryable: res.status >= 500 };
  }

  function remember(item, out) {
    const r = { at: now(), ok: !!out.ok, text: out.ok ? (out.duplicate ? '중복(이미 보냄)' : '성공') : (out.message || out.code || '실패'), retries: item.tries - 1 };
    recent.unshift(r);
    if (recent.length > RECENT_MAX) recent.length = RECENT_MAX;
    try { onResult(r); } catch (e) { /* 화면 오류는 무시 */ }
  }

  function warnOnce(out) {
    const key = out.code || 'fail';
    const t = now();
    if (t - (warnSeen.get(key) || -Infinity) < WARN_THROTTLE_MS) return;
    warnSeen.set(key, t);
    try { onWarn(`카톡 알림 실패: ${out.message || out.code}`); } catch (e) { /* 무시 */ }
  }

  async function pump() {
    if (busy || paused) return;
    const item = queue.shift();
    if (!item) return;
    busy = true;
    let out;
    try {
      item.tries += 1;
      out = await call('POST', '/api/notify/send', { id: item.id, text: item.text });
    } catch (e) {
      out = { ok: false, code: 'internal', message: '알림 처리 오류', retryable: false };
    }
    busy = false;
    if (out.ok) {
      remember(item, out);
    } else if (out.auth) {
      // 로컬 토큰이 틀리면 큐를 멈추고(잠금 방지) 이 건은 버린다
      paused = true;
      queue.length = 0;
      remember(item, out);
      try { onAuthFail(out.code); } catch (e) { /* 무시 */ }
    } else if (out.retryable && item.tries <= RETRY_DELAYS_MS.length) {
      const delay = RETRY_DELAYS_MS[item.tries - 1];
      setTimer(() => {
        if (queue.length >= QUEUE_MAX) queue.shift();
        queue.unshift(item);
        pump();
      }, delay);
    } else {
      remember(item, out);
      warnOnce(out);
    }
    pump();
  }

  function enqueue(id, text) {
    if (queue.some((q) => q.id === id)) return;
    if (queue.length >= QUEUE_MAX) queue.shift(); // 가장 오래된 것 버림
    queue.push({ id, text, tries: 0 });
    pump();
  }

  /** 새로 생긴 로그만 넘긴다(저장된 로그 복원 때는 부르지 않는다) */
  function onLog(entry) {
    try {
      const s = getSettings() || DEFAULT_NOTIFY_SETTINGS;
      if (!s.on || !entry || !available()) return false;
      // (Review) 새 탭 등 로컬 토큰이 없으면 보내지 않는다 — 빈 토큰 요청은 서버 잠금 횟수만 쌓고 큐를 멈춘다
      if (!getToken()) return false;
      const korean = entry.market ? koreanOf(entry.market) || '' : '';
      const plan = notifyPlan(entry, s, { korean, now: now(), alertSeen });
      if (!plan) return false;
      enqueue(plan.id, plan.text);
      return true;
    } catch (e) {
      // 알림은 매매에 영향을 주지 않는다
    }
    return false;
  }

  /** 계좌 한도로 신규 매수 중단(상태가 새로 바뀌었을 때만 부른다) */
  function onHalt({ mode, reason, all = false, at = now() }) {
    try {
      const s = getSettings() || DEFAULT_NOTIFY_SETTINGS;
      if (!available() || !getToken()) return false;
      const plan = haltPlan({ mode, reason, all, at }, s);
      if (!plan) return false;
      enqueue(plan.id, plan.text);
      return true;
    } catch (e) {
      return false;
    }
  }

  return {
    available,
    onLog,
    onHalt,
    status: () => call('GET', '/api/notify/status'),
    test: () => call('POST', '/api/notify/test'),
    login: () => call('POST', '/api/notify/kakao/login'),
    disconnect: (body) => call('POST', '/api/notify/kakao/disconnect', body),
    saveKeys: (body) => call('POST', '/api/notify/kakao/keys', body),
    deleteKeys: (body) => call('DELETE', '/api/notify/kakao/keys', body),
    resume() { paused = false; pump(); },
    get paused() { return paused; },
    get queueSize() { return queue.length; },
    get recent() { return recent.slice(); }
  };
}
