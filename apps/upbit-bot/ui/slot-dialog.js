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
function focusFirst(dlg) {
  // 삭제 버튼에는 처음 포커스를 주지 않는다(위험 동작)
  const candidates = ['#market-select', '#stop-btn', '#start-btn', '#slot-dialog-close'].map((s) => dlg.querySelector(s));
  const t = candidates.find((n) => n && !n.disabled && !n.hidden && !n.closest('fieldset:disabled'));
  t?.focus();
}
