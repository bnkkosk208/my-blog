// v0.6 설정 › 카카오톡 매매 알림: 카카오 앱 키 넣기·지우기(쓰기 전용)와 콘솔에 등록할 주소 안내
// 저장한 키는 다시 보여 주지 않고, 입력칸은 저장 결과와 상관없이 바로 비운다. 키는 요청 본문으로만 보낸다

/**
 * @param {object} o
 * @param {(id:string)=>HTMLElement} o.$
 * @param {object} o.notifier ui/notify.js createNotifier(saveKeys·deleteKeys)
 * @param {(o:{title:string, lines:string[], message:string})=>Promise<{pin:string}|null>} o.askPin
 * @param {(title:string, lines:string[], opts?:object)=>Promise<boolean>} o.confirm
 * @param {(text:string)=>void} o.setMsg
 * @param {(fn:()=>Promise<void>)=>Promise<void>} o.run 한 번에 하나만(버튼 잠금 포함)
 * @param {()=>Promise<void>} o.onChanged
 */
export function createKakaoSetup({ $, notifier, askPin, confirm, setMsg, run, onChanged }) {
  const rest = $('kakao-rest');
  const secret = $('kakao-secret');
  let status = null;
  let formOpen = false;

  const clear = () => {
    for (const el of [rest, secret]) {
      el.value = '';
      el.type = 'password';
    }
  };

  /** PIN이 필요하면 묻고, 틀리면 다시 묻는다. 취소면 null */
  async function withPin(title, send) {
    let message = '';
    for (;;) {
      let pin = '';
      if (status?.setup?.pinRequired) {
        const a = await askPin({ title, lines: ['원격 접속 PIN을 넣어요. PIN은 저장하지 않아요.'], message });
        if (!a) return null;
        pin = a.pin;
      }
      const r = await send(pin ? { pin } : {});
      if (r.code !== 'pin_wrong') return r;
      message = r.message || 'PIN이 맞지 않아요';
    }
  }

  function render({ status: st, ready, busy }) {
    status = st;
    const setup = ready ? st?.setup : null; // 옛 서버는 setup이 없다
    $('kakao-setup').hidden = !setup;
    if (!setup) {
      clear();
      return;
    }
    const open = formOpen || !st.configured;
    $('kakao-guide').hidden = !open;
    $('kakao-redirect').textContent = setup.redirectUri;
    $('kakao-domain').textContent = setup.webDomain;
    $('kakao-form').hidden = !open || !setup.canEditKeys;
    $('kakao-blocked').hidden = !setup.blockedReason;
    $('kakao-blocked').textContent = setup.blockedReason || '';
    $('kakao-save-btn').disabled = busy;
    $('kakao-cancel-btn').hidden = !st.configured;
    $('kakao-open-btn').hidden = open;
    $('kakao-delete-btn').hidden = !st.configured;
    $('kakao-delete-btn').disabled = busy || !setup.canEditKeys;
  }

  const save = () => run(async () => {
    const restKey = rest.value.trim();
    const clientSecret = secret.value.trim();
    clear();
    if (!restKey || !clientSecret) {
      setMsg('REST API 키와 클라이언트 시크릿을 모두 붙여 넣어 주세요');
      return;
    }
    const r = await withPin('카카오 키 저장', (auth) => notifier.saveKeys({ restKey, clientSecret, ...auth }));
    if (!r) setMsg('취소했어요. 다시 넣으려면 키를 다시 붙여 넣어 주세요');
    else if (r.ok) {
      formOpen = false;
      setMsg('키를 저장했어요. 이제 [카카오 계정 연결]을 눌러 주세요');
    } else setMsg(`저장하지 못했어요: ${r.message || r.code}`);
    await onChanged();
  });

  const remove = () => run(async () => {
    const yes = await confirm('카카오 키 지우기', ['이 서버에서 카카오 키와 연결을 지워요. 카톡 알림이 멈춰요(매매는 그대로 돌아요).'], { okLabel: '키 지우기', danger: true });
    if (!yes) return;
    const r = await withPin('카카오 키 지우기', (auth) => notifier.deleteKeys(auth));
    if (!r) return;
    setMsg(r.ok ? '카카오 키를 지웠어요' : `지우지 못했어요: ${r.message || r.code}`);
    await onChanged();
  });

  $('kakao-save-btn').addEventListener('click', save);
  $('kakao-delete-btn').addEventListener('click', remove);
  $('kakao-open-btn').addEventListener('click', () => { formOpen = true; onChanged(); });
  $('kakao-cancel-btn').addEventListener('click', () => { formOpen = false; clear(); onChanged(); });
  for (const el of [rest, secret]) el.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
  for (const [btn, src] of [['kakao-redirect-copy', 'kakao-redirect'], ['kakao-domain-copy', 'kakao-domain']]) {
    $(btn).addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText($(src).textContent);
        setMsg('복사했어요');
      } catch (e) {
        setMsg('복사하지 못했어요. 주소를 길게 눌러 복사해 주세요');
      }
    });
  }

  return { render, withPin, clear };
}
