// v2.10 설정 › 업비트 키: 화면에서 업비트 키 넣기·바꾸기·지우기(쓰기 전용)
// - 저장한 키는 다시 보여 주지 않는다(상태: "설정됨 · Access 끝 4자리"만)
// - 입력칸은 저장 결과와 상관없이 바로 비운다. 키는 브라우저 저장소·설정·백업 어디에도 넣지 않는다
// - 키는 fetch 본문으로만 보낸다(주소에 넣지 않음)

const CHECK_REASON = {
  invalid_key: '키 불일치',
  ip_not_allowed: '허용 IP',
  expired: '만료',
  no_permission: '자산조회 권한 없음',
  upbit_unreachable: '연결 실패',
  unchecked: '확인 안 함',
  unknown: '거부'
};

/** 키 구역을 보일지: 서버 화면(PC localhost 또는 휴대폰 원격) + 서버가 keys 기능을 앎 */
export function keysVisible({ served, features }) {
  return !!served && Array.isArray(features) && features.includes('keys');
}

/** 상태 API 응답 → 상태 줄 { text, cls } */
export function keyStatusLine(st) {
  if (!st) return { text: '○ 확인 중', cls: 'off' };
  const head = st.configured ? `설정됨 · Access 끝 ${st.accessTail || '????'}` : '';
  if (!st.canEdit && st.blockedReason) {
    return { text: `🔒 ${st.configured ? `${head} · ` : '키 없음 · '}${st.blockedReason}`, cls: 'warn' };
  }
  if (!st.configured) return { text: '○ 키 없음 — 아래에 넣어 주세요', cls: 'off' };
  const exp = st.expireAt ? ` · 만료 ${String(st.expireAt).slice(0, 10)}` : '';
  if (st.lastCheck && !st.lastCheck.ok) {
    return { text: `⚠ ${head}${exp} · 업비트 확인 실패(${CHECK_REASON[st.lastCheck.code] || st.lastCheck.code || '알 수 없음'})`, cls: 'warn' };
  }
  return { text: `● ${head}${exp}`, cls: 'ok' };
}

/** 서버 오류 → 화면 문구(서버 문구가 이미 한국어라 그대로, 없을 때만 대신) */
export function keyErrorText(r) {
  if (r?.message) return r.message;
  return {
    network: '서버에 연결할 수 없어요',
    local_token: '로컬 토큰(.env의 LOCAL_TOKEN)을 먼저 넣어 주세요(실행 위치·알림 칸)',
    device_auth: '등록된 기기가 아니에요'
  }[r?.code] || `저장하지 못했어요(${r?.code || r?.status || '오류'})`;
}

/**
 * @param {object} o
 * @param {(id:string)=>HTMLElement} o.$
 * @param {(method:string, path:string, body?:object)=>Promise<object>} o.call 로컬: X-Local-Token, 원격: 기기 쿠키
 * @param {boolean} o.phone 휴대폰 원격 화면
 * @param {(o:{title:string, lines:string[], message:string})=>Promise<{pin:string}|null>} o.askPin
 * @param {(title:string, lines:string[], opts?:object)=>Promise<boolean>} o.confirm
 * @param {()=>boolean} o.hasToken PC: 로컬 토큰이 있는지
 * @param {()=>boolean} o.browserLiveRunning 이 브라우저가 실거래를 돌리는 중인지(서버는 모름)
 * @param {()=>void} o.onChanged 키를 바꾸거나 지운 뒤(서버 상태 다시 확인)
 */
export function createKeysPanel({ $, call, phone, askPin, confirm, hasToken = () => true, browserLiveRunning = () => false, onChanged = () => {} }) {
  const view = { status: null, busy: false, formOpen: false };
  const access = $('key-access');
  const secret = $('key-secret');

  const clearInputs = () => {
    access.value = '';
    secret.value = '';
    access.type = 'password';
    secret.type = 'password';
  };

  function setMsg(text, cls = '') {
    const m = $('keys-msg');
    m.textContent = text;
    m.className = `small notify-msg ${cls}`.trim();
  }

  function render() {
    const st = view.status;
    const line = keyStatusLine(st);
    const el = $('keys-status');
    el.textContent = line.text;
    el.className = `notify-status ${line.cls}`;
    const canEdit = !!st?.canEdit && !view.busy;
    $('keys-open-btn').textContent = st?.configured ? '키 바꾸기' : '키 넣기';
    $('keys-open-btn').hidden = view.formOpen;
    $('keys-open-btn').disabled = !canEdit;
    $('keys-form').hidden = !view.formOpen;
    $('keys-cancel-btn').hidden = !st?.configured;
    $('keys-save-btn').disabled = !canEdit;
    $('keys-check-btn').disabled = !st?.configured || view.busy;
    $('keys-delete-btn').disabled = !st?.configured || !canEdit;
    $('keys-pin-note').hidden = !(phone && st && !st.canEdit && /PIN/.test(st.blockedReason || ''));
  }

  async function refresh() {
    if (!phone && !hasToken()) {
      view.status = null;
      $('keys-status').textContent = '○ 로컬 토큰(.env의 LOCAL_TOKEN)을 넣으면 키를 넣을 수 있어요(실행 위치·알림 칸에서 입력)';
      $('keys-status').className = 'notify-status off';
      $('keys-open-btn').disabled = true;
      $('keys-check-btn').disabled = true;
      $('keys-delete-btn').disabled = true;
      return;
    }
    const r = await call('GET', '/api/keys/status');
    if (!r.ok) {
      view.status = null;
      render();
      $('keys-status').textContent = `⚠ ${keyErrorText(r)}`;
      $('keys-status').className = 'notify-status warn';
      return;
    }
    view.status = r;
    if (!r.configured && r.canEdit) view.formOpen = true;
    render();
  }

  /** PIN이 필요하면 묻는다. 취소면 null */
  async function pinFor(title, message = '') {
    if (!view.status?.pinRequired) return '';
    const lines = [phone ? '휴대폰(원격)에서 키를 바꾸려면 PIN을 넣어요.' : 'PIN이 설정된 서버라 PC에서도 PIN을 넣어요.', 'PIN은 저장하지 않아요.'];
    const a = await askPin({ title, lines, message });
    return a ? a.pin : null;
  }

  async function checkBrowserLive() {
    if (!browserLiveRunning()) return true;
    return confirm('업비트 키', ['이 브라우저에서 실거래 봇이 돌고 있어요. 먼저 [모두 정지] 하세요.'], { okLabel: '닫기', cancel: false }).then(() => false);
  }

  async function save() {
    if (view.busy) return;
    // 입력값은 이 함수 안에서만 쓰고, 입력칸은 바로 비운다
    const a = access.value.trim();
    const s = secret.value.trim();
    clearInputs();
    if (!a || !s) {
      setMsg('Access Key와 Secret Key를 모두 붙여 넣어 주세요', 'error');
      return;
    }
    if (!(await checkBrowserLive())) return;
    view.busy = true;
    render();
    try {
      let force = false;
      let message = '';
      for (;;) {
        const pin = await pinFor(view.status?.configured ? '업비트 키 바꾸기' : '업비트 키 넣기', message);
        if (pin === null) {
          setMsg('취소했어요. 다시 넣으려면 키를 다시 붙여 넣어 주세요');
          return;
        }
        setMsg('업비트에 확인 중…');
        const r = await call('POST', '/api/keys', { accessKey: a, secretKey: s, ...(pin ? { pin } : {}), ...(force ? { force: true } : {}) });
        if (r.ok) {
          const warn = (r.warnings || []).join(' ');
          setMsg(`${r.check?.ok ? '✅ 확인하고 저장했어요' : '⚠ 업비트 확인 없이 저장했어요. 나중에 [다시 확인]을 눌러 주세요'}. 서버를 다시 켜지 않아도 바로 써요.${warn ? ` ${warn}` : ''}`, r.check?.ok && !warn ? 'ok' : 'warn');
          view.formOpen = false;
          onChanged();
          break;
        }
        if (r.code === 'pin_wrong') {
          message = r.message || 'PIN이 맞지 않아요';
          continue;
        }
        if (r.code === 'upbit_unreachable' && !force) {
          const go = await confirm('업비트 연결 실패', ['업비트에 연결하지 못해 키가 맞는지 확인하지 못했어요.', '확인 없이 저장하면, 키가 틀렸을 때 봇이 잔고·주문을 못 할 수 있어요.'], { okLabel: '확인 없이 저장', danger: true });
          if (!go) {
            setMsg(keyErrorText(r), 'error');
            break;
          }
          force = true;
          message = '';
          continue;
        }
        setMsg(keyErrorText(r), 'error');
        break;
      }
    } finally {
      view.busy = false;
      await refresh();
    }
  }

  async function recheck() {
    if (view.busy) return;
    view.busy = true;
    render();
    setMsg('업비트에 확인 중…');
    try {
      const r = await call('POST', '/api/keys/check', {});
      setMsg(r.ok ? '✅ 업비트 확인 성공' : keyErrorText(r), r.ok ? 'ok' : 'error');
    } finally {
      view.busy = false;
      await refresh();
    }
  }

  async function remove() {
    if (view.busy) return;
    const ok = await confirm('업비트 키 지우기', ['이 서버에서만 지워져요. 유출이 걱정되면 업비트 › Open API 관리에서 키를 삭제하세요.', '지우면 실거래 주문·잔고 조회가 바로 멈춰요(모의는 계속 돼요).'], { okLabel: '키 지우기', danger: true });
    if (!ok || !(await checkBrowserLive())) return;
    view.busy = true;
    render();
    try {
      let message = '';
      for (;;) {
        const pin = await pinFor('업비트 키 지우기', message);
        if (pin === null) return;
        const r = await call('DELETE', '/api/keys', pin ? { pin } : undefined);
        if (r.ok) {
          setMsg('키를 지웠어요. 업비트 › Open API 관리에서도 키를 삭제하세요.', 'ok');
          onChanged();
          break;
        }
        if (r.code === 'pin_wrong') {
          message = r.message || 'PIN이 맞지 않아요';
          continue;
        }
        setMsg(keyErrorText(r), 'error');
        break;
      }
    } finally {
      view.busy = false;
      await refresh();
    }
  }

  // [보기]: 누르는 동안만 보인다(붙여넣기 확인용)
  for (const [btnId, input] of [['key-access-peek', access], ['key-secret-peek', secret]]) {
    const btn = $(btnId);
    const show = (e) => { e.preventDefault(); input.type = 'text'; };
    const hide = () => { input.type = 'password'; };
    btn.addEventListener('pointerdown', show);
    for (const ev of ['pointerup', 'pointerleave', 'pointercancel', 'blur']) btn.addEventListener(ev, hide);
    btn.addEventListener('keydown', (e) => { if (e.key === ' ' || e.key === 'Enter') input.type = 'text'; });
    btn.addEventListener('keyup', hide);
  }
  $('keys-open-btn').addEventListener('click', () => {
    view.formOpen = true;
    setMsg('');
    render();
    access.focus();
  });
  $('keys-cancel-btn').addEventListener('click', () => {
    clearInputs();
    view.formOpen = !view.status?.configured;
    setMsg('');
    render();
  });
  $('keys-save-btn').addEventListener('click', save);
  $('keys-check-btn').addEventListener('click', recheck);
  $('keys-delete-btn').addEventListener('click', remove);
  for (const el of [access, secret]) el.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });

  return { refresh, render, clear: clearInputs, get status() { return view.status; } };
}
