// v2.8 휴대폰·외부 원격 접속(Tailscale serve) 화면
// - (PC) 설정 > 원격 접속: 상태·[휴대폰 등록](코드·주소·남은 시간)·등록 기기 목록·[해제]·[모두 해제]
// - (휴대폰) 기기 등록 대화상자(이름 + 8자리 코드), PIN·확인 문구 대화상자(위험 동작 때마다, 저장 안 함)
// 휴대폰 화면은 https://<내pc>.ts.net 에서 열리고, 서버 /health가 remote.channel='remote'라고 알려 줄 때만 원격 화면으로 본다
import { REMOTE_HEADERS } from './remote.js';

/** 이 화면이 서버의 원격 채널(https://<REMOTE_HOST>)로 열렸는지 */
export function isServedRemotely(loc, health) {
  return !!loc && loc.protocol === 'https:' && health?.remote?.channel === 'remote';
}

/**
 * 같은 출처 /health를 한 번 확인해 원격 화면인지 알아낸다(https가 아니거나 주소가 / 가 아니면 묻지 않음)
 * @returns {Promise<{paired:boolean, health:object}|null>}
 */
export async function detectRemote({ loc = globalThis.location, fetchImpl = (...a) => globalThis.fetch(...a) } = {}) {
  if (!loc || loc.protocol !== 'https:') return null;
  // PC 서버는 앱을 주소 맨 앞(/)에서 보여 준다. 블로그(GitHub Pages 등 /apps/upbit-bot-05-live/ 아래)에서는 묻지 않는다(쓸데없는 /health 404 방지)
  if (!/^\/(index\.html)?$/.test(loc.pathname || '/')) return null;
  try {
    const res = await fetchImpl('/health', { cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout ? AbortSignal.timeout(4000) : undefined });
    if (!res.ok) return null;
    const h = await res.json();
    if (!isServedRemotely(loc, h)) return null;
    return { paired: !!h.remote.paired, health: h };
  } catch (e) {
    return null;
  }
}

/** 남은 시간 "4분 05초" */
export function fmtLeft(ms) {
  if (!(ms > 0)) return '만료';
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}분 ${String(s % 60).padStart(2, '0')}초`;
}

function ago(ms) {
  if (ms < 60000) return '방금';
  if (ms < 3600000) return `${Math.floor(ms / 60000)}분 전`;
  if (ms < 86400000) return `${Math.floor(ms / 3600000)}시간 전`;
  return `${Math.floor(ms / 86400000)}일 전`;
}

/** 기기 한 줄: "이름 · 로그인 · 1시간 전 접속 · 6일 뒤 만료" */
export function deviceLine(d, now = Date.now()) {
  const left = d.expiresAt - now;
  const exp = left > 86400000 ? `${Math.floor(left / 86400000)}일 뒤 만료` : left > 0 ? `${Math.max(1, Math.floor(left / 3600000))}시간 뒤 만료` : '만료';
  return [d.name, d.login || '', `${ago(Math.max(0, now - d.lastSeen))} 접속`, exp].filter(Boolean).join(' · ');
}

/** 원격 화면 상단 칩 */
export function remoteChipText(device, health, mode, owner) {
  if (!health?.reachable) return { text: '○ 서버 응답 없음', cls: 'off' };
  if (!device) return { text: '○ 원격 · 기기 등록 필요', cls: 'warn' };
  const name = `● 원격(${device.name})`;
  if (owner !== 'server') return { text: `${name} · PC에서 서버 실행 필요`, cls: 'warn' };
  if (mode !== 'live') return { text: `${name} · 서버 실행 중(모의)`, cls: 'ok' };
  return health.dryRun ? { text: `${name} · 서버 실행 중(DRY-RUN)`, cls: 'ok' } : { text: `${name} · 서버 실행 중(실주문)`, cls: 'live' };
}

/** 휴대폰 화면의 기기 API(기기 쿠키 + 전용 헤더) */
export async function remoteFetch(method, path, body, fetchImpl = (...a) => globalThis.fetch(...a)) {
  let res;
  try {
    res = await fetchImpl(path, {
      method,
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { ...REMOTE_HEADERS, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
  } catch (e) {
    return { ok: false, status: 0, code: 'network', message: 'PC 서버에 연결할 수 없어요(휴대폰 Tailscale이 켜져 있는지 확인)' };
  }
  let d = null;
  try { d = await res.json(); } catch (e) { d = null; }
  if (d && typeof d === 'object') return res.ok ? { ok: true, ...d } : { ...d, ok: false, status: res.status };
  return { ok: false, status: res.status, code: `http_${res.status}`, message: `서버 응답 오류(${res.status})` };
}

function guessDeviceName() {
  const ua = globalThis.navigator?.userAgent || '';
  if (/iPhone/.test(ua)) return '내 아이폰';
  if (/iPad/.test(ua)) return '내 아이패드';
  if (/Android/.test(ua)) return '내 안드로이드폰';
  return '내 휴대폰';
}

/**
 * 휴대폰 기기 등록 대화상자. 성공하면 서버가 HttpOnly 쿠키를 심는다(JS는 토큰을 볼 수 없음)
 * 요소: pair-name, pair-code, pair-error, pair-submit, pair-cancel
 * @returns {Promise<object|null>} 등록된 기기
 */
export function openPairDialog(dialog, { submit = (b) => remoteFetch('POST', '/api/remote/pair/finish', b) } = {}) {
  const $ = (id) => dialog.querySelector(`#${id}`);
  const name = $('pair-name');
  const code = $('pair-code');
  const error = $('pair-error');
  const btn = $('pair-submit');
  if (!name.value) name.value = guessDeviceName();
  code.value = '';
  error.textContent = '';
  const valid = () => /^\d{8}$/.test(code.value.replace(/\D/g, ''));
  const onInput = () => {
    // 붙여넣은 "1234 5678"·"1234-5678"도 받는다
    const digits = code.value.replace(/\D/g, '').slice(0, 8);
    if (digits !== code.value) code.value = digits;
    btn.disabled = !valid();
  };
  btn.disabled = true;
  return new Promise((resolve) => {
    const done = (v) => {
      code.removeEventListener('input', onInput);
      btn.onclick = $('pair-cancel').onclick = null;
      dialog.oncancel = null;
      if (dialog.open) dialog.close();
      resolve(v);
    };
    code.addEventListener('input', onInput);
    dialog.oncancel = (e) => {
      e.preventDefault();
      done(null);
    };
    $('pair-cancel').onclick = () => done(null);
    btn.onclick = async () => {
      if (!valid()) return;
      btn.disabled = true;
      error.textContent = '확인 중…';
      const r = await submit({ code: code.value.replace(/\D/g, ''), name: name.value.trim() });
      if (r.ok) {
        error.textContent = '';
        done(r.device || {});
        return;
      }
      error.textContent = r.message || r.code || '등록 실패';
      code.value = '';
      code.focus();
    };
    if (!dialog.open) dialog.showModal();
    (name.value ? code : name).focus();
  });
}

/**
 * PIN·확인 문구 대화상자(위험 동작마다, 저장하지 않음)
 * 요소: auth-title, auth-body, auth-phrase-row, auth-phrase-hint, auth-phrase, auth-pin-row, auth-pin, auth-error, auth-ok, auth-cancel
 * @param {{title?:string, lines?:string[], need:{pin:boolean, phrase:string|null}, message?:string, danger?:boolean}} o
 * @returns {Promise<{pin:string, phrase:string}|null>}
 */
export function openAuthDialog(dialog, { title = '한 번 더 확인', lines = [], need = { pin: true, phrase: null }, message = '', okLabel = '확인', danger = true } = {}) {
  const $ = (id) => dialog.querySelector(`#${id}`);
  const pin = $('auth-pin');
  const phrase = $('auth-phrase');
  const ok = $('auth-ok');
  const body = $('auth-body');
  $('auth-title').textContent = title;
  body.replaceChildren(...lines.map((t) => {
    const p = document.createElement('p');
    p.textContent = t;
    return p;
  }));
  $('auth-pin-row').hidden = !need.pin;
  $('auth-phrase-row').hidden = !need.phrase;
  $('auth-phrase-hint').textContent = need.phrase ? `"${need.phrase}"를 그대로 입력하세요` : '';
  phrase.placeholder = need.phrase || '';
  pin.value = '';
  phrase.value = '';
  $('auth-error').textContent = message;
  ok.textContent = okLabel;
  ok.className = `btn ${danger ? 'danger' : 'primary'}`;
  const valid = () => (!need.pin || /^\d{6,12}$/.test(pin.value)) && (!need.phrase || phrase.value.trim() === need.phrase);
  const onInput = () => {
    if (/\D/.test(pin.value)) pin.value = pin.value.replace(/\D/g, '');
    ok.disabled = !valid();
  };
  ok.disabled = true;
  return new Promise((resolve) => {
    const done = (v) => {
      pin.removeEventListener('input', onInput);
      phrase.removeEventListener('input', onInput);
      ok.onclick = $('auth-cancel').onclick = null;
      dialog.oncancel = null;
      pin.value = '';
      if (dialog.open) dialog.close();
      resolve(v);
    };
    pin.addEventListener('input', onInput);
    phrase.addEventListener('input', onInput);
    dialog.oncancel = (e) => {
      e.preventDefault();
      done(null);
    };
    $('auth-cancel').onclick = () => done(null);
    ok.onclick = () => {
      if (valid()) done({ pin: need.pin ? pin.value : '', phrase: need.phrase ? phrase.value.trim() : '' });
    };
    pin.onkeydown = phrase.onkeydown = (e) => { if (e.key === 'Enter') ok.click(); };
    if (!dialog.open) dialog.showModal();
    (need.phrase ? phrase : pin).focus();
  });
}

/**
 * 설정 > 원격 접속 구역
 * @param {object} o
 * @param {(id:string)=>HTMLElement} o.$
 * @param {Function} o.call PC: createEngineApi(token) · 휴대폰: remoteFetch
 * @param {boolean} o.phone 휴대폰(원격) 화면인지
 * @param {(title:string, lines:string[], opts?:object)=>Promise<boolean>} o.confirm
 * @param {()=>void} [o.onLoggedOut]
 */
export function createRemotePanel({ $, call, phone, confirm, onLoggedOut = () => {}, now = () => Date.now() }) {
  let pair = null; // { code, expiresAt, url }
  let timer = null;
  let busy = false;
  let last = null;

  const msg = (t) => { $('remote-msg').textContent = t || ''; };

  function renderPair() {
    const box = $('remote-pair-box');
    if (!pair || now() > pair.expiresAt) {
      if (pair) msg('등록 코드가 만료됐어요. 필요하면 다시 눌러 주세요');
      pair = null;
      box.hidden = true;
      clearInterval(timer);
      timer = null;
      return;
    }
    box.hidden = false;
    $('remote-pair-code').textContent = `${pair.code.slice(0, 4)} ${pair.code.slice(4)}`;
    $('remote-pair-url').textContent = pair.url || '(REMOTE_HOSTS 주소)';
    $('remote-pair-left').textContent = `남은 시간 ${fmtLeft(pair.expiresAt - now())} · 한 번만 쓸 수 있어요`;
  }

  function renderDevices(devices) {
    const ul = $('remote-devices');
    ul.replaceChildren();
    for (const d of devices || []) {
      const li = document.createElement('li');
      const span = document.createElement('span');
      span.className = 'remote-dev-line';
      span.textContent = `${d.current ? '📱 이 기기 · ' : ''}${deviceLine(d, now())}`;
      li.append(span);
      if (!phone || d.current) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn small';
        b.textContent = phone ? '로그아웃' : '해제';
        b.addEventListener('click', () => (phone ? logout() : removeDevice(d)));
        li.append(b);
      }
      ul.append(li);
    }
    $('remote-devices-empty').hidden = !!(devices && devices.length);
  }

  async function refresh() {
    if (phone) {
      const [me, list] = await Promise.all([call('GET', '/api/remote/me'), call('GET', '/api/remote/devices')]);
      if (!me.ok) {
        $('remote-status').textContent = me.code === 'device_auth' ? '이 기기는 등록되지 않았어요' : `확인 실패: ${me.message || me.code}`;
        renderDevices([]);
        return;
      }
      last = me;
      $('remote-status').textContent = `● 원격 접속 중 · 이 기기: ${me.device?.name || '-'} · PIN ${me.pinConfigured ? '설정됨' : '없음(실거래 시작·매매·한도 늘리기·키 바꾸기는 PC에서만)'}`;
      $('remote-status').className = 'run-where-status ok';
      renderDevices(list.ok ? list.devices.filter((d) => d.current) : []);
      return;
    }
    const st = await call('GET', '/api/remote/status');
    last = st;
    if (!st.ok) {
      $('remote-status').textContent = st.status === 404 ? '서버를 새 버전(1.3.0 이상)으로 업데이트하면 쓸 수 있어요' : `확인 실패: ${st.message || st.code}`;
      $('remote-status').className = 'run-where-status warn';
      $('remote-pair-btn').disabled = true;
      $('remote-revoke-all-btn').disabled = true;
      renderDevices([]);
      return;
    }
    if (!st.enabled) {
      $('remote-status').textContent = '○ 꺼짐 — server/.env에 REMOTE_ENABLED=true, REMOTE_HOSTS=내pc이름.tailXXXX.ts.net, REMOTE_PIN을 넣고 서버를 다시 켜세요(README ⑬)';
      $('remote-status').className = 'run-where-status';
    } else {
      $('remote-status').textContent = `● 켜짐 · ${st.urls.join(', ')} · PIN ${st.pinConfigured ? '설정됨' : '없음(휴대폰에서 실거래 시작·매매·한도 늘리기·키 바꾸기 막힘)'} · 기기 세션 최대 ${st.deviceDays}일(${st.idleDays}일 미사용 시 만료)`;
      $('remote-status').className = 'run-where-status ok';
    }
    $('remote-pair-btn').disabled = !st.enabled || busy;
    $('remote-revoke-all-btn').disabled = !st.enabled || !st.devices.length || busy;
    renderDevices(st.devices);
  }

  async function startPair() {
    if (busy) return;
    busy = true;
    msg('');
    try {
      const r = await call('POST', '/api/remote/pair/start');
      if (!r.ok) {
        msg(r.message || r.code);
        return;
      }
      pair = { code: r.code, expiresAt: r.expiresAt, url: (r.urls || [])[0] || '' };
      renderPair();
      clearInterval(timer);
      timer = setInterval(() => {
        renderPair();
        // 휴대폰이 등록을 마쳤으면 목록에 바로 보이게
        if (pair) refresh();
      }, 3000);
      msg('휴대폰에서 위 주소를 열고(Tailscale 켜기) 코드 8자리를 입력하세요');
    } finally {
      busy = false;
      refresh();
    }
  }

  async function removeDevice(d) {
    const ok = await confirm('기기 해제', [`${d.name} 기기의 원격 접속을 끊어요. 다시 쓰려면 새로 등록해야 해요.`], { okLabel: '해제' });
    if (!ok) return;
    const r = await call('DELETE', `/api/remote/devices/${encodeURIComponent(d.id)}`);
    msg(r.ok ? `${d.name} 해제했어요` : r.message || r.code);
    refresh();
  }

  async function revokeAll() {
    const ok = await confirm('모든 기기 해제', ['등록된 휴대폰을 모두 끊어요(휴대폰 분실·의심 접속 때). 다시 쓰려면 새로 등록해야 해요.'], { okLabel: '모두 해제', danger: true });
    if (!ok) return;
    const r = await call('POST', '/api/remote/devices/revoke-all');
    msg(r.ok ? `${r.removed}대를 해제했어요` : r.message || r.code);
    refresh();
  }

  async function logout() {
    const ok = await confirm('이 기기 로그아웃', ['이 휴대폰의 원격 접속을 끊어요. 다시 쓰려면 PC에서 새로 등록해야 해요.'], { okLabel: '로그아웃' });
    if (!ok) return;
    const r = await call('POST', '/api/remote/logout');
    if (r.ok) onLoggedOut();
    else msg(r.message || r.code);
  }

  async function copyUrl() {
    const t = $('remote-pair-url').textContent;
    try {
      await navigator.clipboard.writeText(t);
      msg('주소를 복사했어요');
    } catch (e) {
      msg('복사하지 못했어요. 주소를 길게 눌러 복사하세요');
    }
  }

  $('remote-pc').hidden = phone;
  $('remote-phone').hidden = !phone;
  if (!phone) {
    $('remote-pair-btn').addEventListener('click', startPair);
    $('remote-revoke-all-btn').addEventListener('click', revokeAll);
    $('remote-copy-btn').addEventListener('click', copyUrl);
  } else {
    $('remote-logout-btn').addEventListener('click', logout);
  }

  return { refresh, startPair, get last() { return last; } };
}
