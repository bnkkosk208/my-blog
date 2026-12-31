// 종목 카드의 글자. 판단은 하지 않고 strategies.js dayView가 준 값만 보여 준다. DOM·전역 상태·네트워크 없음
import { DAY_LIMIT_MSG, LOSS_HALT_MSG, STOP_PCT, dayOf, dayView, ledgerMsg, poorMsg, sellName, stopLine } from '../lib/strategies.js';
import { fmtKrw, fmtPct, fmtPrice, fmtSignedKrw, fmtSignedPct, trendClass } from './views.js';

export const signed = (krw, pct) => `${fmtSignedKrw(Math.round(krw)).replace('-', '−')} (${fmtSignedPct(pct)})`;

/** '7시간 20분' */
export function leftText(ms) {
  const min = Math.max(0, Math.ceil(ms / 60000));
  const h = Math.floor(min / 60);
  return [h ? `${h}시간` : '', min % 60 || !h ? `${min % 60}분` : ''].filter(Boolean).join(' ');
}

/** 새로 사지 않는 까닭(그날의 상태와 상관없는 것). 없으면 '' */
export function blockText({ halted, state, stale, skewed }) {
  if (state.buyBlock) return ledgerMsg(state.buyBlock);
  if (halted) return LOSS_HALT_MSG;
  if (state.exitOnly) return DAY_LIMIT_MSG;
  if (skewed) return '기기 시계가 업비트와 달라요 · 시계를 맞춰 주세요';
  return stale ? '시세가 끊겼어요 · 다시 연결되면 확인해요' : '';
}

/** 서버가 다시 켜진 뒤 파는 것만 하는 상태(서버 실거래) */
export const SELL_ONLY = ['파는 것만 하고 있어요', '다시 사려면 [시작]을 누르세요'];

function heldText({ state, view, running, stale, now }) {
  if (!running) return { big: '정지 중 · 팔지 않아요', small: [view.selling ? '시작하면 바로 팔아요' : view.reviewing ? '시작하면 지난 오전 9시 판단부터 해요 · 바로 팔 수 있어요' : `산 가격 ${fmtPrice(state.position.avgPrice)}원 · 시작하면 다시 지켜봐요`] };
  if (state.sellOnly === 'check') return { big: '산 수량을 확인하는 중', small: ['맞으면 파는 것만 이어서 해요 · 확인될 때까지 팔지 않아요'] };
  if (view.selling) return { big: `${view.selling === 'manual' ? '매도' : sellName(view.selling)} 중`, small: [state.position.failTold ? '팔지 못했어요 · 다시 시도해요' : stale ? '시세가 끊겼어요 · 다시 연결되면 팔아요' : '모두 파는 중이에요'] };
  if (view.reviewing) return { big: '9시 판단 중', small: [stale ? '시세가 끊겼어요 · 다시 연결되면 정해요' : '지난 하루 값을 확인하고 있어요', `손절가 ${fmtPrice(view.stopLine)}원`] };
  return {
    big: view.pnl == null ? '보유 중' : signed(view.pnl, view.pnlPct),
    cls: view.pnl == null ? '' : trendClass(view.pnl),
    small: [
      ...(view.days > 1 ? [`${view.days}일째 보유`] : []),
      `산 가격 ${fmtPrice(state.position.avgPrice)}원`,
      `손절가 ${fmtPrice(view.stopLine)}원${view.stopGap == null ? '' : `(지금보다 ${fmtSignedPct(view.stopGap)})`}`,
      `9시 판단까지 ${leftText(view.reviewAt - now)}`,
      ...(state.sellOnly ? SELL_ONLY : []),
      ...(stale ? ['시세가 끊겼어요 · 다시 연결될 때까지 팔지 못해요'] : [])
    ]
  };
}

const NEXT = '다음 오전 9시부터 다시 봐요';

function emptyText({ state, view, plan, running, ...rest }) {
  const { last } = state;
  if (!running) return { big: '정지 중', small: ['시작하면 오늘 살 수 있는 날인지 확인해요'] };
  if (state.sellOnly) return { big: SELL_ONLY[0], small: [SELL_ONLY[1]] };
  if (view.status === 'done') {
    // 9시 매도는 어제까지 들고 있던 것을 판 것이라 오늘의 결과가 아니다
    if (last && last.kind !== 'day' && last.day === view.day) return { big: `오늘 끝 · ${sellName(last.kind)} ${signed(last.pnl, last.pnlPct)}`, cls: trendClass(last.pnl), small: [NEXT] };
    if (view.why === 'poor') return { big: '새로 사지 않아요', small: [plan && !plan.ok ? poorMsg(plan) : poorMsg()] };
    return { big: '오늘은 안 샀어요', small: [NEXT] };
  }
  if (view.status === 'rest') return { big: '오늘은 쉬는 날', small: [`${view.why === 'flat' ? '어제 가격이 움직이지 않았어요' : '어제 종가가 20일 평균보다 높지 않아요'} · 내일 오전 9시에 다시 봐요`] };
  if (view.status === 'passed') return { big: '오늘은 사지 않아요', small: [`${view.why === 'over' ? '확인했을 때 이미 목표가를 넘었어요' : '목표가에 닿았을 때 살 수 없는 상태였어요'} · 늦게 따라 사지 않아요`] };
  const block = blockText({ state, ...rest });
  if (block) return { big: '새로 사지 않아요', small: [block] };
  if (view.status === 'checking') return { big: '오늘 목표가를 확인하는 중', small: ['확인될 때까지 사지 않아요'] };
  const gap = view.targetGap == null ? '' : ` (${fmtPct(Math.max(0, view.targetGap), 1).replace('+', '')} 남음)`;
  const buy = !plan ? '' : plan.ok ? ` · 닿으면 약 ${fmtKrw(plan.order)}어치 사요` : ` · ${poorMsg(plan)}`;
  return { big: `목표가 ${fmtPrice(view.target)}원${gap}`, small: [`오늘 살 수 있는 날${buy}`] };
}

/**
 * 종목 카드의 글자(순수 함수)
 * @param {{state:object, now:number, price?:number, plan?:object|null, running:boolean, feeRate?:number, halted?:boolean, stale?:boolean, skewed?:boolean}} o
 *   state: 엔진 상태, plan: BotManager.planView 결과, halted: 전체 손실 한도에 닿음, stale: 새 시세가 없음, skewed: 시계 차이가 큼
 * @returns {{big:string, cls:string, small:string[], alarm:boolean, error:string, aria:string}} alarm: 팔 때인데 봇이 못 팔고 있음(정지 중이거나 매도 실패)
 */
export function cardView({ state, now, price = 0, plan = null, running, feeRate, halted = false, stale = false, skewed = false }) {
  const { position } = state;
  const view = dayView({ day: state.day, position, now, price, feeRate });
  const text = state.pendingOrder && !position?.dryRun
    ? { big: '주문 결과를 확인하는 중', small: [running ? '확인될 때까지 사고팔지 않아요' : '시작하면 업비트에서 결과를 확인해요'] }
    : (position ? heldText : emptyText)({ state, view, plan, running, halted, stale, skewed, now });
  const error = state.error && !running ? `오류 · ${state.error}` : '';
  return { cls: '', ...text, error, alarm: !!position && (!!view.selling || view.reviewing) && (!running || !!position.failTold), aria: [error, text.big, ...text.small].filter(Boolean).join(', ') };
}

/** 보기 전용 탭의 카드. 이 탭이 읽은 기록은 옛것이라 '정지 중 · 팔지 않아요'로 잘못 보일 수 있다 */
export const VIEW_ONLY_CARD = { big: '이 탭은 보기 전용', cls: '', small: ['매매 상태는 먼저 연 탭에서 보세요'], alarm: false, error: '', aria: '이 탭은 보기 전용, 매매 상태는 먼저 연 탭에서 보세요' };

/** [바로 매수] 확인 창의 글자(순수 함수). price: 지금 값(주문 직전에 이 값과 견준다), plan: BotManager.buyNowView의 plan */
export function buyNowLines({ name, state, now, price, plan, live = false, dryRun = false, moved = false }) {
  const v = dayView({ day: state.day, now, price });
  const rest = v.status === 'rest' ? (v.why === 'flat' ? '어제 가격이 움직이지 않았어요' : '20일 평균 아래예요') : '';
  const cut = { krw: '원화가 있는 만큼', order: '1회 최대 금액까지', market: '종목당 한도까지' }[plan.capped];
  return [
    ...(moved ? ['값이 1% 넘게 달라져 사지 않았어요. 새 값으로 다시 확인하세요.'] : []),
    `${name} · 지금 값 ${fmtPrice(price)}원`,
    `살 금액 약 ${fmtKrw(plan.order)}${cut ? `(${cut})` : ''} · 예상 손절가 ${fmtPrice(stopLine(price))}원`,
    ...(rest ? [`⚠ ${rest} · 봇이라면 오늘은 사지 않아요`] : []),
    ...(v.status === 'ready' && v.targetGap > 0 ? ['아직 목표가 전이에요'] : []),
    '목표가와 관계없이 지금 사요',
    `${STOP_PCT}% 내려오면 손절하고, 오전 9시마다 팔지 정해요`,
    live ? (dryRun ? '시험 모드(DRY_RUN)라 실제 주문은 나가지 않아요' : '⚠ 실제 돈으로 사요') : '모의투자예요. 실제 돈은 쓰지 않아요'
  ];
}

/** 보유 중인 종목을 시작하면 바로 팔리는지, 팔릴 수 있는지(아니면 '') */
export function startSellWarning({ state, now, price = 0 }) {
  const { selling, reviewing } = dayView({ day: state.day, position: state.position, now, price });
  if (selling) return `⚠ 시작하면 바로 팔아요 · ${{ day: '오전 9시 판단에서 팔기로 했어요', stop: '이미 손절가에 닿았어요' }[selling] || '팔던 것이 남아 있어요'}. 손해여도 모두 팔아요.`;
  if (!reviewing) return '';
  const day = new Date(dayOf(state.position.enteredAt) + 9 * 3600000).toISOString().slice(5, 10).replace('-', '/');
  return `⚠ 시작하면 지난 오전 9시 판단부터 해요 · 산 날(${day})이 지났어요. 손해이거나 하루라도 내렸으면 바로 모두 팔아요.`;
}
