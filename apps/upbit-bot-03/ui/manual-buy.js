// 지금 매수 / 추가 매수 대화상자(v2.2). 계산·검증은 순수 함수, 대화상자는 main.js가 준 getModel·onSubmit으로만 움직인다
// 외부 데이터는 textContent로만 넣는다. 업비트 공개 API를 직접 부르지 않는다
import { MIN_ORDER_KRW, FEE_RATE, floor8 } from '../lib/market-rules.js';
import { mergeBuy } from '../lib/bot.js';
import { takeLine, stopState, trailState, isOneShot, nextSpend, orderKrwOf, minBudgetKrw, CYCLE_RULE, DOUBLE_RULE } from '../lib/strategies.js';

const won = (n) => (Number.isFinite(n) ? `${Math.round(n).toLocaleString('ko-KR')}원` : '-');

/** 양수인 값 중 작은 것(0·없음 = 제한 없음) */
export function minPositive(...xs) {
  const v = xs.filter((x) => Number.isFinite(x) && x > 0);
  return v.length ? Math.min(...v) : 0;
}

/**
 * 기본 주문금액: 비어 있으면 쓸 돈 전부, 보유 중이면 남은 돈(2배 물타기 보유분은 다음에 살 금액). 1회 최대로 자른다
 * @param {{params:{budgetKrw, splits}, position?:object|null, rule?:string, maxOrderKrw?:number, feeRate?:number}} o rule: 지금 따르는 규칙(strategies.js ruleOf)
 */
export function defaultBuyKrw({ params = {}, position = null, rule = CYCLE_RULE, maxOrderKrw = 0, feeRate = FEE_RATE }) {
  const next = isOneShot(rule) ? params.budgetKrw
    : rule === DOUBLE_RULE ? nextSpend({ budget: params.budgetKrw, unit: params.budgetKrw / params.splits, spent: position?.cost || 0, feeRate }) : params.budgetKrw / params.splits;
  let krw = Math.min(orderKrwOf(next, feeRate), budgetLeft({ params, position, feeRate }));
  if (maxOrderKrw > 0) krw = Math.min(krw, maxOrderKrw);
  return Number.isFinite(krw) && krw > 0 ? krw : 0;
}

/** 종목 한도 안에서 더 살 수 있는 주문 금액(수수료 제외) */
export function budgetLeft({ params = {}, position = null, feeRate = FEE_RATE }) {
  return Math.max(0, Math.floor((params.budgetKrw - (position?.cost || 0)) / (1 + feeRate) + 1e-6));
}

/**
 * 매수 미리보기: 예상 수량·수수료·총 차감, 보유 중이면 합친 뒤 평균 매입가와 손절선(옛 규칙 보유분은 매도선이나 익절가)
 * @param {{krw, price, feeRate?, position?, cycle?, rule?, params?}} o
 */
export function buyPreview({ krw, price, feeRate = FEE_RATE, position = null, cycle = null, rule = CYCLE_RULE, params = {} }) {
  if (!(krw > 0) || !(price > 0)) return null;
  const fee = krw * feeRate;
  const fill = { price, qty: floor8(krw / price), krw, fee };
  const out = { qty: fill.qty, fee, total: krw + fee, after: null, lines: [] };
  const after = mergeBuy(position, fill, 0, '');
  if (position) out.after = { qty: after.qty, avgPrice: after.avgPrice, buys: after.buys };
  if (isOneShot(rule)) {
    const own = { ...(position ? cycle : null), rule };
    const s = stopState({ position: after, cycle: own, stopPct: params.stopPct, feeRate });
    if (s?.line > 0) out.lines.push({ kind: 'sell-down', label: '손절선', price: s.line });
    const t = trailState({ position: after, cycle: own, trailPct: params.trailPct, feeRate });
    if (t?.line > 0) out.lines.push({ kind: 'sell-down', label: '매도선', price: t.line });
  } else if (params.takePct > 0) out.lines.push({ kind: 'sell-up', label: '익절가', price: takeLine(after.avgPrice, params.takePct) });
  return out;
}

/**
 * 수동 매수 검증(순수). 빈 배열이면 통과
 * @param {{krw, price, availableKrw, maxOrderKrw?, feeRate?, limitCheck?:{ok,reason?}, mode?, position?, serverDryRun?,
 *   params?}} o
 */
export function checkManualBuy({ krw, price, availableKrw, maxOrderKrw = 0, feeRate = FEE_RATE, limitCheck = null, mode = 'paper', position = null, serverDryRun = null, params = null }) {
  const errors = [];
  if (!(price > 0)) errors.push('현재가 없음 — 시세를 받은 뒤 다시 시도하세요');
  if (!Number.isInteger(krw) || krw <= 0) {
    errors.push('주문금액을 원 단위 정수로 입력하세요');
  } else {
    if (krw < MIN_ORDER_KRW) errors.push(`최소 주문금액 ${MIN_ORDER_KRW.toLocaleString('ko-KR')}원`);
    const min = minBudgetKrw(params || {});
    if (!position && krw >= MIN_ORDER_KRW && krw < orderKrwOf(min, feeRate)) errors.push(`처음 살 때는 ${won(min)} 이상(내려가서 팔 때 업비트 최소 주문보다 작아지지 않게)`);
    if (maxOrderKrw > 0 && krw > maxOrderKrw) errors.push(`1회 최대 주문금액 ${won(maxOrderKrw)} 초과`);
    if (params && krw > budgetLeft({ params, position, feeRate })) errors.push(`이 종목 한도 ${won(params.budgetKrw)} 초과(남은 금액 ${won(budgetLeft({ params, position, feeRate }))})`);
    const need = krw * (1 + feeRate);
    if (Number.isFinite(availableKrw) && need > availableKrw + 1e-9) errors.push(`잔고 부족(필요 ${won(Math.ceil(need))}, 가능 ${won(Math.floor(availableKrw))})`);
    if (!Number.isFinite(availableKrw)) errors.push('잔고를 아직 받지 못했습니다');
  }
  if (limitCheck && !limitCheck.ok) errors.push(limitCheck.reason || '계좌 한도');
  if (mode === 'live' && position && serverDryRun != null && !!position.dryRun !== !!serverDryRun) {
    errors.push('DRY-RUN 가상 포지션과 실주문은 합칠 수 없습니다');
  }
  return errors;
}

/** 주문금액 입력 문자열 → 숫자(쉼표 허용) */
export function parseKrw(v) {
  const s = String(v ?? '').replace(/[,\s원]/g, '');
  if (s === '') return NaN;
  return Number(s);
}

// ---------- 대화상자(DOM) ----------
let current = null;

/** 열려 있는 대화상자의 현재가·한도 표시를 다시 계산(시세 수신 때 main.js가 부른다) */
export function refreshBuyDialog() {
  current?.render();
}

export function isBuyDialogOpen() {
  return !!current;
}

/**
 * @param {HTMLDialogElement} dlg index.html의 #buy-dialog
 * @param {object} o
 * @param {()=>object} o.getModel 매번 최신 값: { title, price, priceNote, availableKrw, maxOrderKrw, feeRate, position, coin,
 *   params, running, limitCheck, limitsText, strategyNote, showStartAfter, startAfterBlocked, live, mode, serverDryRun }
 * @param {(o:{krw:number, startAfter:boolean, progress:(text:string)=>void})=>Promise<{ok:boolean, error?:string}>} o.onSubmit
 *   progress: 주문 중 버튼 글자를 바꾼다(예: 체결 뒤 봇 시작 대기)
 * @param {Element} [o.returnFocus] 닫은 뒤 포커스를 돌려줄 곳
 * @returns {Promise<boolean>} 매수했으면 true
 */
export function openBuyDialog(dlg, { getModel, onSubmit, returnFocus = null }) {
  const q = (id) => dlg.querySelector(`#${id}`);
  const krwInput = q('buy-krw');
  const startCb = q('buy-start-after');
  const liveCb = q('buy-live-confirm');
  const ok = q('buy-ok');
  const cancel = q('buy-cancel');
  const errEl = q('buy-error');
  let busy = false;
  let done = false;

  const first = getModel();
  krwInput.value = first.defaultKrw > 0 ? first.defaultKrw.toLocaleString('ko-KR') : '';
  startCb.checked = first.showStartAfter && !first.startAfterBlocked; // 결정 T3: 기본 켬
  liveCb.checked = false;
  errEl.textContent = '';

  const row = (text, cls = '') => {
    const p = document.createElement('p');
    if (cls) p.className = cls;
    p.textContent = text;
    return p;
  };

  function render() {
    const m = getModel();
    q('buy-title').textContent = m.title;
    q('buy-price').textContent = m.price > 0
      ? `현재가 ${m.priceText} · 시장가라 실제 체결가는 조금 다를 수 있습니다`
      : '현재가 대기 중';
    const krw = parseKrw(krwInput.value);
    const pv = buyPreview({ krw, price: m.price, feeRate: m.feeRate, position: m.position, cycle: m.cycle, rule: m.rule, params: m.params });
    const box = q('buy-preview');
    box.replaceChildren();
    if (pv) {
      box.append(row(`예상 ${pv.qty.toLocaleString('ko-KR', { maximumFractionDigits: 8 })} ${m.coin} · 수수료 ${won(pv.fee)} · 총 차감 ${won(pv.total)}`));
      if (pv.after) {
        box.append(row(`보유 ${m.position.qty.toLocaleString('ko-KR', { maximumFractionDigits: 8 })} · 평단 ${m.fmtPrice(m.position.avgPrice)} → 매수 후 약 ${pv.after.qty.toLocaleString('ko-KR', { maximumFractionDigits: 8 })} · 평단 ${m.fmtPrice(pv.after.avgPrice)} (${pv.after.buys}회 매수)`));
      }
      if (pv.lines.length) {
        box.append(row(`${pv.lines.map((l) => `${l.label} ${m.fmtPrice(l.price)}`).join(' · ')}${m.position ? ' (산 뒤 기준)' : ''}`, 'muted'));
      }
    }
    q('buy-limits').textContent = m.limitsText;
    q('buy-strategy-note').textContent = m.strategyNote;
    q('buy-start-row').hidden = !m.showStartAfter;
    startCb.disabled = !!m.startAfterBlocked;
    if (m.startAfterBlocked) startCb.checked = false;
    q('buy-start-note').textContent = m.showStartAfter && m.startAfterBlocked ? m.startAfterBlocked : '';
    q('buy-live-row').hidden = !m.live;
    ok.className = `btn ${m.live ? 'danger' : 'primary'}`;
    ok.disabled = busy || (m.live && !liveCb.checked);
    krwInput.disabled = busy;
    return m;
  }

  return new Promise((resolve) => {
    const finish = (v) => {
      if (done) return;
      done = true;
      current = null;
      krwInput.oninput = liveCb.onchange = ok.onclick = cancel.onclick = null;
      dlg.onclose = null;
      dlg.oncancel = null;
      if (dlg.open) dlg.close();
      if (returnFocus && returnFocus.isConnected) returnFocus.focus();
      resolve(v);
    };
    krwInput.oninput = () => {
      errEl.textContent = '';
      krwInput.removeAttribute('aria-invalid');
      render();
    };
    liveCb.onchange = () => render();
    cancel.onclick = () => finish(false);
    dlg.oncancel = (e) => {
      // 주문을 보내는 중에는 Esc로 닫지 않는다(결과를 보여 줘야 함)
      if (busy) e.preventDefault();
    };
    dlg.onclose = () => finish(false);
    ok.onclick = async () => {
      if (busy) return;
      const m = render();
      const krw = parseKrw(krwInput.value);
      const errors = checkManualBuy({ ...m, krw });
      if (m.live && !liveCb.checked) errors.push('실거래 확인에 체크하세요');
      if (errors.length) {
        errEl.textContent = errors.join(' · ');
        krwInput.setAttribute('aria-invalid', 'true');
        return;
      }
      busy = true;
      errEl.textContent = '';
      render();
      ok.textContent = '주문 중…';
      let r;
      try {
        r = await onSubmit({
          krw,
          startAfter: m.showStartAfter && startCb.checked && !m.startAfterBlocked,
          progress: (text) => { if (busy && !done) ok.textContent = text; }
        });
      } catch (e) {
        r = { ok: false, error: e.message };
      }
      busy = false;
      ok.textContent = '매수';
      if (r?.ok) {
        finish(true);
        return;
      }
      errEl.textContent = r?.error || '매수하지 못했습니다';
      render();
    };
    current = { render };
    ok.textContent = '매수';
    render();
    dlg.showModal();
    krwInput.focus();
    krwInput.select?.();
  });
}
