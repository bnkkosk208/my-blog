// v2.4 카카오톡 매매 알림: 카카오 로그인(인가 코드 → 토큰) + "나에게 보내기"(나와의 채팅, 푸시 알림 없음)
// 토큰은 이 PC의 server/data/kakao-token.json(권한 0600)에만 둔다. 응답·로그에 토큰·인가 코드를 내보내지 않는다
// 참고(2026-12-18 확인): developers.kakao.com 카카오 로그인 REST API, 카카오톡 메시지 REST API, 메시지 템플릿(기본)
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const KAUTH = 'https://kauth.kakao.com';
export const KAPI = 'https://kapi.kakao.com';
const MEMO_PATH = '/v2/api/talk/memo/default/send';
const STATE_TTL_MS = 10 * 60 * 1000;
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const DEDUPE_MS = 10 * 60 * 1000;
const REFRESH_WARN_DAYS = 7;
export const TEXT_MAX = 200;
/** 다른 봇과 구분하는 머리말. 카톡으로 나가는 모든 문구의 맨 앞에 한 번만 붙인다 */
export const BOT_TAG = '[05호]';
export function tagText(text) {
  const s = String(text ?? '');
  if (s.startsWith(BOT_TAG)) return s;
  const chars = [...`${BOT_TAG} ${s}`];
  return chars.length <= TEXT_MAX ? chars.join('') : `${chars.slice(0, TEXT_MAX - 1).join('')}…`;
}
export const ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;

function kstDateKey(now) {
  return new Date(now + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

function kstTime(now) {
  const d = new Date(now + 9 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} KST`;
}

/** 제어문자 제거(줄바꿈은 유지). 1~200자가 아니면 null */
export function sanitizeText(t) {
  if (typeof t !== 'string') return null;
  const s = t.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, '').trim();
  const n = [...s].length;
  return n >= 1 && n <= TEXT_MAX ? s : null;
}

const err = (code, message, retryable = false, extra = {}) => ({ ok: false, code, message, retryable, ...extra });

/**
 * @param {object} o
 * @param {string} o.restKey REST API 키
 * @param {string} o.clientSecret 클라이언트 시크릿
 * @param {string} o.redirectUri 콘솔에 등록한 값과 글자 하나까지 같아야 함
 * @param {string} o.linkUrl 메시지 "앱 열기" 링크(앱에 등록한 웹 도메인)
 * @param {string} o.tokenFile
 * @param {number} [o.dailyMax=100]
 */
export function createKakao({
  restKey = '',
  clientSecret = '',
  redirectUri,
  linkUrl,
  tokenFile,
  dailyMax = 100,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  timeoutMs = 10000,
  log = () => {}
}) {
  const configured = () => !!(restKey && clientSecret);
  let token = readToken();
  let pendingState = null; // { value, exp, redirectUri, linkUrl, channel, deviceId }
  const sent = new Map(); // id → 보낸 시각(중복 방지)
  const daily = { date: kstDateKey(now()), count: 0 };
  let lastSentAt = null;
  let lastError = null;
  let chain = Promise.resolve();
  let gen = 0; // 연결을 끊을 때마다 올린다 — 그 전에 시작한 토큰 받기·갱신이 파일을 되살리지 않게

  function readToken() {
    try {
      const t = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
      return t && typeof t.accessToken === 'string' ? t : null;
    } catch (e) {
      if (e.code !== 'ENOENT') log('경고: 카카오 토큰 파일을 읽지 못했습니다 — 다시 연결하세요');
      return null;
    }
  }

  function writeToken(t) {
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
    const tmp = `${tokenFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(t, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, tokenFile);
    try { fs.chmodSync(tokenFile, 0o600); } catch (e) { /* Windows 등 */ }
    token = t;
  }

  function markReconnect(reason) {
    if (!token) return;
    writeToken({ ...token, needsReconnect: true, reconnectReason: reason });
  }

  async function post(url, form, headers = {}) {
    let r;
    try {
      r = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8', ...headers },
        body: new URLSearchParams(form).toString(),
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (e) {
      return { net: true };
    }
    let data = null;
    try { data = await r.json(); } catch (e) { data = null; }
    return { status: r.status, ok: r.ok, data };
  }

  // 토큰 응답 → 저장 형식. 갱신 응답에 refresh_token이 없으면 기존 값을 유지한다
  function fromTokenResponse(d, prev = null) {
    const t = now();
    const out = {
      accessToken: d.access_token,
      accessExpiresAt: t + (Number(d.expires_in) || 0) * 1000,
      refreshToken: prev?.refreshToken || null,
      refreshExpiresAt: prev?.refreshExpiresAt || null,
      scope: d.scope || prev?.scope || '',
      linkUrl: prev?.linkUrl || null,
      savedAt: t
    };
    if (d.refresh_token) {
      out.refreshToken = d.refresh_token;
      out.refreshExpiresAt = t + (Number(d.refresh_token_expires_in) || 0) * 1000;
    }
    return out;
  }

  /** v0.6 휴대폰·원격 화면에서 연결하면 그 화면의 주소로 돌아온다(target). 비우면 .env의 PC 주소 */
  function createAuthUrl(target = {}) {
    const value = crypto.randomBytes(16).toString('base64url');
    const channel = target.channel || 'local';
    // PC에서 연결하면 "앱 열기" 주소를 토큰에 적지 않는다: 나중에 .env의 KAKAO_LINK_URL을 바꿔도 따라가게(Review)
    pendingState = { value, exp: now() + STATE_TTL_MS, redirectUri: target.redirectUri || redirectUri, linkUrl: channel === 'remote' ? target.linkUrl || null : null, channel, deviceId: target.deviceId || '' };
    const q = new URLSearchParams({ client_id: restKey, redirect_uri: pendingState.redirectUri, response_type: 'code', scope: 'talk_message', state: value });
    return `${KAUTH}/oauth/authorize?${q.toString()}`;
  }

  /** 맞으면 1회용 상태를 꺼내 준다. 만료·불일치·다른 채널이면 null */
  function takeState(given, channel) {
    const p = pendingState;
    if (!p || p.channel !== channel || typeof given !== 'string' || !given) return null;
    const a = Buffer.from(given);
    const b = Buffer.from(p.value);
    const same = a.length === b.length && crypto.timingSafeEqual(a, b);
    if (!same) return null;
    pendingState = null; // 1회용
    return now() <= p.exp ? p : null;
  }

  /** /kakao/callback 처리. 반환 { ok, status, message } — message는 화면에 그대로 보여 줄 짧은 문구(토큰·코드 없음) */
  async function handleCallback({ code, state, error, channel = 'local', deviceOk = () => true }) {
    if (!configured()) return { ok: false, status: 400, message: '카카오 키가 없어요. 봇 화면의 설정 › 카카오톡 매매 알림에서 먼저 넣어 주세요.' };
    const pending = takeState(state, channel);
    // 원격: 그 사이 등록이 해제된 기기가 만든 요청은 받지 않는다(Review)
    if (!pending || (channel === 'remote' && !deviceOk(pending.deviceId))) return { ok: false, status: 400, message: '연결 요청이 만료되었어요. 앱에서 다시 눌러 주세요.' };
    if (error) {
      return { ok: false, status: 400, message: error === 'access_denied' ? '카카오 동의를 취소했습니다. 알림을 쓰려면 앱에서 다시 연결하세요.' : '카카오 로그인에 실패했습니다. 앱에서 다시 시도하세요.' };
    }
    if (typeof code !== 'string' || !code || code.length > 512) return { ok: false, status: 400, message: '인가 코드가 없습니다. 앱에서 다시 시도하세요.' };
    const g = gen;
    const r = await post(`${KAUTH}/oauth/token`, {
      grant_type: 'authorization_code', client_id: restKey, client_secret: clientSecret, redirect_uri: pending.redirectUri, code
    });
    if (g !== gen) return { ok: false, status: 409, message: '연결하는 동안 카카오 연결이 초기화됐어요. 앱에서 다시 연결하세요.' };
    if (r.net) return { ok: false, status: 502, message: '카카오 서버에 연결할 수 없습니다. 잠시 뒤 다시 시도하세요.' };
    if (!r.ok || !r.data?.access_token) {
      const kc = r.data?.error_code ? ` (${String(r.data.error_code).slice(0, 20)})` : '';
      log(`카카오 토큰 받기 실패: HTTP ${r.status}${kc}`);
      return { ok: false, status: 400, message: `카카오 토큰을 받지 못했습니다${kc}. 리다이렉트 URI·클라이언트 시크릿을 확인하세요.` };
    }
    writeToken({ ...fromTokenResponse(r.data), linkUrl: pending.linkUrl });
    lastError = null;
    log('카카오 계정 연결 완료');
    return { ok: true, status: 200, message: '카카오 연결 완료. 이 창을 닫고 앱으로 돌아가세요.' };
  }

  async function refresh() {
    if (!token?.refreshToken) {
      markReconnect('no_refresh_token');
      return err('reconnect', '카카오 재연결이 필요합니다');
    }
    const g = gen;
    const r = await post(`${KAUTH}/oauth/token`, {
      grant_type: 'refresh_token', client_id: restKey, client_secret: clientSecret, refresh_token: token.refreshToken
    });
    if (g !== gen) return err('not_connected', '카카오 연결이 해제되었습니다');
    if (r.net) return err('upstream_unreachable', '카카오 서버에 연결할 수 없습니다', true);
    if (r.status >= 500) return err('upstream_error', `카카오 서버 오류(${r.status})`, true);
    if (!r.ok || !r.data?.access_token) {
      markReconnect('refresh_failed');
      log(`카카오 토큰 갱신 실패: HTTP ${r.status} — 재연결 필요`);
      return err('reconnect', '카카오 토큰 갱신에 실패했습니다 — 앱에서 다시 연결하세요');
    }
    writeToken(fromTokenResponse(r.data, token));
    return { ok: true };
  }

  async function memo(text) {
    const template = {
      object_type: 'text',
      text,
      link: { web_url: token.linkUrl || linkUrl, mobile_web_url: token.linkUrl || linkUrl },
      button_title: '앱 열기'
    };
    return post(`${KAPI}${MEMO_PATH}`, { template_object: JSON.stringify(template) }, { Authorization: `Bearer ${token.accessToken}` });
  }

  function classify(r) {
    if (r.net) return err('upstream_unreachable', '카카오 서버에 연결할 수 없습니다', true);
    const kc = Number(r.data?.code);
    if (r.ok && Number(r.data?.result_code) === 0) return { ok: true };
    if (r.status === 401 || kc === -401) return err('unauthorized', '카카오 토큰이 거부되었습니다');
    if (kc === -402 || r.status === 403) {
      markReconnect('consent_required');
      return err('reconnect', '카카오톡 메시지 전송 동의가 필요합니다 — 다시 연결하세요');
    }
    if (kc === -10) return err('kakao_quota', '카카오 요청 한도를 넘었습니다');
    if (kc === -1 || kc === -7 || kc === -9798 || r.status >= 500) return err('kakao_unavailable', `카카오 서버 일시 오류(${Number.isFinite(kc) ? kc : r.status})`, true);
    return err('kakao_error', `카카오 전송 실패(${Number.isFinite(kc) ? kc : r.status})`);
  }

  async function deliver(text) {
    if (!configured()) return err('not_configured', '카카오 키가 없습니다');
    if (!token) return err('not_connected', '카카오 계정이 연결되지 않았습니다');
    if (token.needsReconnect) return err('reconnect', '카카오 재연결이 필요합니다');
    if (!(token.accessExpiresAt - REFRESH_MARGIN_MS > now())) {
      const rf = await refresh();
      if (!rf.ok) return rf;
    }
    let out = classify(await memo(text));
    if (!out.ok && out.code === 'unauthorized') {
      // 만료·무효 토큰: 1회 갱신 후 1회 재전송
      const rf = await refresh();
      if (!rf.ok) return rf;
      out = classify(await memo(text));
      if (!out.ok && out.code === 'unauthorized') {
        markReconnect('unauthorized');
        return err('reconnect', '카카오 토큰이 거부되었습니다 — 앱에서 다시 연결하세요');
      }
    }
    return out;
  }

  function rollDaily() {
    const d = kstDateKey(now());
    if (daily.date !== d) {
      daily.date = d;
      daily.count = 0;
    }
  }

  function pruneSent() {
    const t = now();
    for (const [id, at] of sent) if (t - at > DEDUPE_MS) sent.delete(id);
  }

  // 한 번에 1건씩(토큰 갱신 경합 방지)
  function serial(fn) {
    const p = chain.then(fn, fn);
    chain = p.catch(() => {});
    return p;
  }

  /** 체결 알림 전송. { id, text } — id가 10분 안에 이미 보낸 것이면 보내지 않는다 */
  function send({ id, text }) {
    return serial(async () => {
      pruneSent();
      if (sent.has(id)) return { ok: true, duplicate: true };
      rollDaily();
      if (daily.count >= dailyMax) return err('daily_limit', `오늘 알림 상한(${dailyMax}건)에 도달했습니다`);
      const out = await deliver(tagText(text));
      if (out.ok) {
        sent.set(id, now());
        daily.count += 1;
        lastSentAt = now();
        lastError = null;
      } else {
        lastError = { at: now(), code: out.code, message: out.message };
      }
      return out;
    });
  }

  function sendTest() {
    return send({ id: `test:${now()}:${crypto.randomBytes(3).toString('hex')}`, text: `테스트 메시지입니다 · ${kstTime(now())}` });
  }

  function status() {
    rollDaily();
    const connected = !!token && !token.needsReconnect;
    const refreshExpiresAt = token?.refreshExpiresAt || null;
    const days = refreshExpiresAt ? Math.floor((refreshExpiresAt - now()) / 86400000) : null;
    return {
      configured: configured(),
      connected,
      needsReconnect: !!token?.needsReconnect,
      refreshExpiresAt: refreshExpiresAt ? new Date(refreshExpiresAt).toISOString() : null,
      refreshWarnDays: days != null && days <= REFRESH_WARN_DAYS ? Math.max(0, days) : null,
      lastSentAt: lastSentAt ? new Date(lastSentAt).toISOString() : null,
      lastError,
      sentToday: daily.count,
      dailyMax
    };
  }

  /** v2.17 계정 바꾸기: 연결과 전송 기록을 모두 비운다. 토큰 파일을 못 지우면 throw */
  function reset() {
    disconnect();
    fs.rmSync(tokenFile, { force: true });
    fs.rmSync(`${tokenFile}.tmp`, { force: true });
    pendingState = null;
    sent.clear();
    daily.count = 0;
    lastSentAt = null;
  }

  /** v0.6 화면에서 키를 바꾸거나 지울 때(빈 값). 옛 앱의 토큰은 새 키로 쓸 수 없어 연결을 끊는다 */
  function setKeys(nextRest, nextSecret) {
    disconnect();
    restKey = nextRest;
    clientSecret = nextSecret;
  }

  function disconnect() {
    gen += 1;
    pendingState = null;
    try { fs.rmSync(tokenFile, { force: true }); } catch (e) { /* 무시 */ }
    token = null;
    lastError = null;
  }

  return { get configured() { return configured(); }, setKeys, createAuthUrl, handleCallback, send, sendTest, status, disconnect, reset, get tokenFile() { return tokenFile; } };
}
