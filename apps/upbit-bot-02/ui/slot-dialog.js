// 종목 설정 창(v2.6): 카드의 ⚙ 설정으로 여는 <dialog>. 폼 내용·저장은 main.js가 id로 그대로 다룬다
// 이 파일은 열기/닫기, 포커스 이동·복귀, 실행 중·잠금 안내 문구만 맡는다(업비트 요청 없음)

/**
 * 창 위쪽 안내 한 줄(순수). 잠금이 실행 중보다 먼저
 * @param {{running:boolean, lockReason?:string}} o
 */
export function slotLockNote({ running = false, lockReason = '' } = {}) {
  if (lockReason) return `지금은 바꿀 수 없어요: ${lockReason}`;
  if (running) return '실행 중에는 바꿀 수 없어요 — 정지한 뒤 수정하세요';
  return '';
}

let current = null;

export function isSlotDialogOpen() {
  return !!current;
}

/** 지금 열려 있는 창의 종목 id(없으면 null) */
export function openSlotId() {
  return current?.slotId ?? null;
}

/**
 * @param {HTMLDialogElement} dlg index.html의 #slot-dialog
 * @param {object} o
 * @param {string} o.slotId 대상 종목
 * @param {Element} [o.returnFocus] 닫은 뒤 포커스를 돌려줄 곳(⚙ 버튼)
 * @param {(slotId:string)=>Element|null} [o.fallbackFocus] returnFocus가 사라졌을 때(보드가 다시 그려짐) 대신 갈 곳
 */
export function openSlotDialog(dlg, { slotId, returnFocus = null, fallbackFocus = null }) {
  if (current) closeSlotDialog();
  const state = { slotId, returnFocus, fallbackFocus, skipFocus: false };
  current = state;
  const onClose = () => {
    dlg.removeEventListener('close', onClose);
    if (current === state) current = null;
    if (state.skipFocus) return;
    let target = returnFocus && returnFocus.isConnected ? returnFocus : null;
    if (!target) target = fallbackFocus?.(slotId) || null;
    target?.focus();
  };
  dlg.addEventListener('close', onClose);
  dlg.showModal();
  dlg.querySelector('.slot-dialog-body')?.scrollTo?.(0, 0);
  focusFirst(dlg);
}

/** 창을 닫는다. skipFocus=true면 포커스를 돌려주지 않는다(삭제 뒤 다음 카드로 따로 옮길 때) */
export function closeSlotDialog({ skipFocus = false } = {}) {
  const st = current;
  if (!st) return;
  st.skipFocus = skipFocus;
  const dlg = document.getElementById('slot-dialog');
  if (dlg?.open) dlg.close();
}

// 첫 입력(마켓 선택)에 포커스. 실행 중·잠금으로 폼이 꺼져 있으면 켜진 첫 버튼(정지·시작·닫기)
// v2.7: 터치 기기(굵은 포인터)는 ✕에 포커스 — 마켓 칸에 파란 테두리가 생기거나 실수로 목록이 열리지 않게
function focusFirst(dlg) {
  const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  // 삭제 버튼에는 처음 포커스를 주지 않는다(위험 동작)
  const ids = coarse ? ['#slot-dialog-x'] : ['#market-search', '#stop-btn', '#start-btn', '#slot-dialog-close'];
  const candidates = ids.map((s) => dlg.querySelector(s));
  const t = candidates.find((n) => n && !n.disabled && !n.hidden && !n.closest('fieldset:disabled'));
  t?.focus();
}

/** 키보드가 열렸다고 볼지(순수): 보이는 높이가 창 높이의 75% 미만이고 포커스가 입력 칸 */
export function keyboardLikelyOpen(vvHeight, innerHeight, focusedIsInput) {
  return !!focusedIsInput && vvHeight > 0 && innerHeight > 0 && vvHeight < innerHeight * 0.75;
}

const isTextInput = (n) => !!n && (n.tagName === 'TEXTAREA' || (n.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'submit'].includes(n.type)));

/** .kb-open 붙이기/떼기(키보드가 열리면 아래 버튼 줄을 숨겨 입력 공간 확보. 헤더 ✕는 남음) */
export function setSheetKeyboard(dlg, open) {
  dlg.classList.toggle('kb-open', !!open);
}

/** v2.16 종목 검색 목록이 열려 있으면 검색칸을 본문 맨 위로 맞춰 아래 목록 자리를 넓힌다 */
export function alignMarketSearch(dlg) {
  if (!dlg.classList.contains('picking')) return;
  const body = dlg.querySelector('.slot-dialog-body');
  const input = dlg.querySelector('#market-search');
  // scrollIntoView는 overflow:hidden인 창 자체까지 밀어 머리글이 사라지므로 본문만 스크롤한다
  if (body && input) body.scrollTop += input.getBoundingClientRect().top - body.getBoundingClientRect().top - 6;
}

/**
 * v2.7 시트 입력 편의: 포커스한 칸을 가운데로, 보이는 높이(--vvh)에 맞춰 시트 높이 제한, 엔터(완료)는 키보드 닫기
 * 업비트 요청 없음
 */
export function initSheetKeyboard(dlg) {
  const body = dlg.querySelector('.slot-dialog-body');
  const vv = typeof window !== 'undefined' ? window.visualViewport : null;
  const reduce = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  const sync = () => {
    if (!vv) return;
    dlg.style.setProperty('--vvh', `${Math.round(vv.height)}px`);
    setSheetKeyboard(dlg, dlg.open && keyboardLikelyOpen(vv.height, window.innerHeight, dlg.contains(document.activeElement) && isTextInput(document.activeElement)));
  };
  body?.addEventListener('focusin', (e) => {
    if (!isTextInput(e.target)) return;
    requestAnimationFrame(() => {
      // 종목 검색칸은 가운데 대신 위쪽(목록이 열려 있을 때만)
      if (e.target.id === 'market-search') alignMarketSearch(dlg);
      else e.target.scrollIntoView?.({ block: 'center', behavior: reduce() ? 'auto' : 'smooth' });
      sync();
    });
  });
  body?.addEventListener('focusout', () => setTimeout(sync, 50));
  body?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && isTextInput(e.target) && e.target.type !== 'search' && !e.isComposing) e.target.blur();
  });
  vv?.addEventListener('resize', () => { sync(); alignMarketSearch(dlg); });
  dlg.addEventListener('close', () => setSheetKeyboard(dlg, false));
}
