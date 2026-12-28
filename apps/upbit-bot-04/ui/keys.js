// v2.10 설정 › 업비트 키: 화면에서 업비트 키 넣기·바꾸기·지우기(쓰기 전용)
// - 저장한 키는 다시 보여 주지 않는다(상태: "설정됨 · Access 끝 4자리"만)
// - 입력칸은 저장 결과와 상관없이 바로 비운다. 키는 브라우저 저장소·설정·백업 어디에도 넣지 않는다
// - 키는 fetch 본문으로만 보낸다(주소에 넣지 않음)
// v2.17 [다른 계정으로 새로 시작]: 안내(지울 것·남는 것·보유 코인) → 새 키 → 문구·PIN 확인 → 서버가 기록을 모두 지우고 새 키로 시작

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

export const SWITCH_TIMEOUT_MS = 90000;

/** 키 구역 버튼: 'first'(키도 기록도 없음 → [키 넣기]만) | 'choice'(새로 시작 / 재발급) | 'old'(계정 바꾸기를 모르는 서버) */
export function keysButtonMode(st) {
  if (!st?.switchSupported) return 'old';
  return st.configured || st.hasRecords || st.incomplete ? 'choice' : 'first';
}

/** 보유 목록 문구(수량은 서버가 준 문자열 그대로) */
export function holdingLines(preview) {
  const lines = (preview?.holdings || []).map((h) => `${String(h.market).replace(/^KRW-/, '')} ${h.qty} · 옛 계정에 남아요`);
  if (preview?.unknownOrders) lines.push(`확인되지 않은 주문 ${preview.unknownOrders}건 · 업비트 앱에서 확인하세요`);
  return lines;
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
 * @param {(o:{title:string, lines:string[], message:string, need:{pin:boolean, phrase:string}})=>Promise<{pin:string, phrase:string}|null>} o.askSwitch
 * @param {()=>string} o.switchBlocked 이 브라우저 때문에 계정을 바꿀 수 없는 이유(실행 중·다른 탭이 실행 중). 없으면 ''
 * @param {()=>Promise<string|null>} o.serverEpoch 서버의 계정 표시값(확인할 수 없으면 null)
 * @param {(r:{before:string|null, epoch:string, lines:string[]})=>Promise<void>} o.onSwitched 초기화가 끝난 뒤(브라우저 기록 정리·새로고침)
 */
export function createKeysPanel({ $, call, phone, askPin, confirm, hasToken = () => true, browserLiveRunning = () => false, onChanged = () => {}, askSwitch = async () => null, switchBlocked = () => '', serverEpoch = async () => null, onSwitched = async () => {} }) {
  // mode: 입력칸을 무엇에 쓰는지 — 'set'(키 넣기·재발급) | 'switch'(다른 계정으로 새로 시작)
  const view = { status: null, busy: false, formOpen: false, mode: 'set', preview: null, blocked: '' };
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
    const bm = keysButtonMode(st);
    const choice = bm === 'choice';
    const switching = view.formOpen && view.mode === 'switch';
    $('keys-choice').hidden = view.formOpen;
    $('keys-switch-item').hidden = !choice;
    $('keys-switch-btn').disabled = view.busy;
    $('keys-open-btn').textContent = choice ? '같은 계정 키 재발급' : st?.configured ? '키 바꾸기' : '키 넣기';
    $('keys-open-btn').className = choice ? 'btn' : 'btn primary';
    $('keys-open-note').hidden = !choice;
    $('keys-open-btn').disabled = !canEdit;
    renderGuide(switching);
    $('keys-form').hidden = !view.formOpen || (switching && !!view.blocked);
    $('keys-cancel-btn').hidden = !st?.configured && !choice;
    $('keys-save-btn').textContent = switching ? '전부 초기화하고 시작' : '확인하고 저장';
    $('keys-save-btn').className = switching ? 'btn danger' : 'btn primary';
    $('keys-save-btn').disabled = switching ? view.busy || !!view.blocked : !canEdit;
    $('keys-account-warn').textContent = st?.accountWarning || '';
    $('keys-account-warn').hidden = !st?.accountWarning;
    $('keys-check-btn').disabled = !st?.configured || view.busy;
    $('keys-delete-btn').disabled = !st?.configured || !canEdit;
    $('keys-pin-note').hidden = !(phone && st && !st.canEdit && /PIN/.test(st.blockedReason || ''));
  }

  function renderGuide(show) {
    $('keys-guide').hidden = !show;
    if (!show) return;
    $('keys-guide-devices').textContent = phone ? '이 기기를 뺀 등록 기기' : '등록한 휴대폰 전부';
    $('keys-guide-keep').textContent = phone ? ', 이 기기의 등록' : '';
    const box = $('keys-guide-hold');
    const lines = holdingLines(view.preview);
    box.replaceChildren();
    const p = document.createElement('p');
    p.className = 'small';
    p.textContent = lines.length ? '봇이 산 코인은 팔지 않아요. 옛 업비트 계정에 그대로 남아요.' : '봇이 보유한 실거래 코인은 없어요.';
    box.append(p);
    if (lines.length) {
      const ul = document.createElement('ul');
      ul.className = 'small';
      for (const t of lines) {
        const li = document.createElement('li');
        li.textContent = t;
        ul.append(li);
      }
      box.append(ul);
    }
    $('keys-guide-block').hidden = !view.blocked;
    $('keys-guide-reason').textContent = view.blocked;
  }

  async function refresh() {
    if (!phone && !hasToken()) {
      view.status = null;
      $('keys-status').textContent = '○ 로컬 토큰(.env의 LOCAL_TOKEN)을 넣으면 키를 넣을 수 있어요(실행 위치·알림 칸에서 입력)';
      $('keys-status').className = 'notify-status off';
      $('keys-open-btn').disabled = true;
      $('keys-switch-btn').disabled = true;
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
    if (!r.configured && r.canEdit && keysButtonMode(r) !== 'choice' && !view.formOpen) {
      view.formOpen = true;
      view.mode = 'set';
    }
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
      let sameAccountConfirmed = false;
      let message = '';
      for (;;) {
        const pin = await pinFor(view.status?.configured ? '업비트 키 바꾸기' : '업비트 키 넣기', message);
        if (pin === null) {
          setMsg('취소했어요. 다시 넣으려면 키를 다시 붙여 넣어 주세요');
          return;
        }
        setMsg('업비트에 확인 중…');
        const r = await call('POST', '/api/keys', { accessKey: a, secretKey: s, ...(pin ? { pin } : {}), ...(force ? { force: true } : {}), ...(sameAccountConfirmed ? { sameAccountConfirmed: true } : {}) });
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
        if (r.code === 'account_unsure' && !sameAccountConfirmed) {
          const same = await confirm('같은 업비트 계정인가요?', ['지금까지의 실거래 기록과 같은 계정의 키인지 알 수 없어요.', '다른 계정의 키라면 취소하고 [다른 계정으로 새로 시작]을 쓰세요. 기록이 남은 채로 다른 계정을 쓰면 봇이 엉뚱한 매도를 시도할 수 있어요.'], { okLabel: '같은 계정이 맞아요', danger: true });
          if (!same) {
            setMsg('저장하지 않았어요(이전 상태 그대로)');
            break;
          }
          sameAccountConfirmed = true;
          message = '';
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

  // ---------- v2.17 다른 계정으로 새로 시작 ----------
  /** 서버에 미리보기를 물어 안내·막힌 이유를 채운다 */
  async function loadPreview() {
    const r = await call('GET', '/api/keys/switch');
    view.preview = r.ok ? r : null;
    view.blocked = r.ok ? switchBlocked() || (r.canSwitch ? '' : r.blockedReason || '지금은 바꿀 수 없어요') : keyErrorText(r);
    return !view.blocked;
  }

  async function openSwitch() {
    if (view.busy) return;
    clearInputs();
    setMsg('');
    view.busy = true;
    render();
    try {
      await loadPreview();
    } finally {
      view.busy = false;
    }
    view.mode = 'switch';
    view.formOpen = true;
    render();
    $('keys-guide-title').focus();
  }

  function closeForm() {
    clearInputs();
    view.mode = 'set';
    view.preview = null;
    view.blocked = '';
    view.formOpen = !!view.status && keysButtonMode(view.status) === 'first' && !!view.status.canEdit;
    setMsg('');
    render();
  }

  async function finishSwitch(before, epoch, lines) {
    view.formOpen = false;
    view.mode = 'set';
    setMsg(lines[0], 'ok');
    await onSwitched({ before, epoch, lines });
  }

  async function switchAccount() {
    if (view.busy) return;
    // 입력값은 이 함수 안에서만 쓰고, 입력칸은 바로 비운다
    const a = access.value.trim();
    const s = secret.value.trim();
    clearInputs();
    if (!a || !s) {
      setMsg('새 계정의 Access Key와 Secret Key를 모두 붙여 넣어 주세요', 'error');
      return;
    }
    view.busy = true;
    render();
    try {
      let sameAccountOk = false;
      let message = '';
      const before = await serverEpoch();
      for (;;) {
        // 이 브라우저의 봇이 그 사이 시작됐을 수 있다
        view.blocked = switchBlocked();
        if (view.blocked || !view.preview) return;
        const hold = holdingLines(view.preview);
        const auth = await askSwitch({
          title: '전부 초기화하고 새로 시작',
          lines: ['지금까지의 기록을 모두 지우고 새 키의 계정으로 시작해요. 되돌릴 수 없어요.', ...hold],
          message,
          need: { pin: !!view.preview.pinRequired, phrase: view.preview.phrase }
        });
        if (!auth) {
          setMsg('취소했어요. 아무것도 지우지 않았어요');
          return;
        }
        message = '';
        setMsg('업비트에 확인 중…');
        const later = setTimeout(() => setMsg('초기화 중… 화면을 닫지 마세요'), 2500);
        let r;
        try {
          r = await call('POST', '/api/keys/switch', {
            accessKey: a, secretKey: s, confirmPhrase: auth.phrase, holdingsSeen: view.preview.holdingsTag,
            ...(auth.pin ? { pin: auth.pin } : {}), ...(sameAccountOk ? { sameAccountOk: true } : {})
          }, { timeoutMs: SWITCH_TIMEOUT_MS });
        } finally {
          clearTimeout(later);
        }
        if (r.ok) {
          await finishSwitch(before, r.accountEpoch, ['새 계정으로 시작했어요. 지금은 모의 모드예요.', ...(r.warnings || [])]);
          return;
        }
        if (r.code === 'key_save_failed') {
          await finishSwitch(before, r.accountEpoch, [keyErrorText(r)]);
          return;
        }
        if (r.code === 'network') {
          // 응답만 못 받았을 수 있다 — 계정 표시값이 바뀌었으면 초기화는 끝난 것
          const after = await serverEpoch();
          if (before !== null && after !== null && after !== before) {
            await finishSwitch(before, after, ['기록 초기화는 끝났어요. 새 키가 저장됐는지 설정 › 업비트 키에서 확인해 주세요.']);
            return;
          }
          setMsg('서버 응답을 받지 못해 결과를 알 수 없어요. 잠시 뒤 화면을 새로고침해 확인해 주세요', 'error');
          return;
        }
        if (r.code === 'pin_wrong' || r.code === 'confirm_required') {
          message = keyErrorText(r);
          continue;
        }
        if (r.code === 'same_account' && !sameAccountOk) {
          const go = await confirm('같은 계정의 키 같아요', ['기록을 유지하려면 [같은 계정 키 재발급]을 쓰세요. 그래도 전부 지울까요?'], { okLabel: '그래도 전부 지우기', danger: true });
          if (!go) {
            setMsg('취소했어요. 아무것도 지우지 않았어요');
            return;
          }
          sameAccountOk = true;
          continue;
        }
        if (r.code === 'holdings_changed') {
          const ok = await loadPreview();
          render();
          if (!ok) return;
          message = '보유 목록이 달라졌어요. 다시 확인해 주세요';
          continue;
        }
        if (r.code === 'running' || r.code === 'order_pending') await loadPreview();
        setMsg(keyErrorText(r), 'error');
        return;
      }
    } finally {
      view.busy = false;
      await refresh();
    }
  }

  const submit = () => (view.mode === 'switch' ? switchAccount() : save());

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
    view.mode = 'set';
    setMsg('');
    render();
    access.focus();
  });
  $('keys-switch-btn').addEventListener('click', openSwitch);
  $('keys-guide-retry').addEventListener('click', openSwitch);
  $('keys-guide-close').addEventListener('click', closeForm);
  $('keys-cancel-btn').addEventListener('click', closeForm);
  $('keys-save-btn').addEventListener('click', submit);
  $('keys-check-btn').addEventListener('click', recheck);
  $('keys-delete-btn').addEventListener('click', remove);
  for (const el of [access, secret]) el.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });

  return { refresh, render, clear: clearInputs, get status() { return view.status; } };
}
