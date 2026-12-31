// 추세 카드의 글자(spec 6장 표). 판단은 하지 않고 lib/trend.js가 저장한 값만 보여 준다. DOM·전역 상태·네트워크 없음
import { dayOf, poorMsg, sellName } from '../lib/strategies.js';
import { TREND_BUY_MS } from '../lib/trend.js';
import { DAY_MS, kstDateKey } from '../lib/candles.js';
import { SELL_ONLY, blockText, signed } from './points.js';
import { fmtKrw, fmtPrice, fmtSignedPct, trendClass } from './views.js';

export const SHORT_TEXT = ['업비트 수량이 기록보다 적어요', '어느 몫에서 뺄지 골라 주세요 · 고를 때까지 덜 팔릴 수 있어요'];
export const SPLIT_LATE_TEXT = '반반 맞추기를 다음 오전 9시로 미뤘어요 · 네 개가 모두 켜져 있어야 해요';
const MISSED = '시작하면 놓친 9시부터 봐요';
/** 한 번도 시작하지 않은 추세는 놓친 날을 보지 않는다 */
const firstStart = (now) => (now < dayOf(now) + TREND_BUY_MS ? '시작하면 오늘 9시 판단부터 해요' : '시작하면 다음 오전 9시부터 봐요');

/** 다음 9시를 부르는 말. 밤 12시가 지났으면 '오늘'이다 */
const nextNine = (now) => (kstDateKey(dayOf(now) + DAY_MS) > kstDateKey(now) ? '내일' : '오늘');

/** 내일 9시의 기준(최근 끝난 9일·49일 평균)까지 남은 폭. 모르면 null */
function gaps(next, price) {
  if (!next || !(price > 0)) return null;
  const at = (avg) => avg / price - 1;
  return { ten: at(next.avg10), fifty: at(next.avg50), okTen: price >= next.avg10, okFifty: price > next.avg50 };
}

const heldGap = (name, gap, ok) => (ok ? `${name} 기준까지 ${fmtSignedPct(gap)}` : `${name} 기준 아래`);
const waitGap = (name, gap, ok) => (ok ? `${name} 기준 위` : `${name} 기준까지 ${fmtSignedPct(gap)}`);

/** 9시 판단을 아직 못 한 때 */
const judging = (barLate) => ({ big: '9시 판단 중', small: [barLate ? '어제 값을 못 받았어요 · 받을 때까지 사고팔지 않아요' : '어제 값을 받고 있어요'] });

function heldText({ state, price, running, stale, now, feeRate, due, barLate }) {
  const { position: pos, trend } = state;
  if (!running) return { big: '정지 중 · 팔지 않아요', small: [pos.exit ? '시작하면 바로 팔아요' : MISSED] };
  if (state.sellOnly === 'check') return { big: '산 수량을 확인하는 중', small: ['맞으면 파는 것만 이어서 해요 · 확인될 때까지 팔지 않아요'] };
  if (pos.exit) return { big: `${pos.exit.kind === 'manual' ? '매도' : sellName('trend')} 중`, small: [pos.failTold ? '팔지 못했어요 · 다시 시도해요' : stale ? '시세가 끊겼어요 · 다시 연결되면 팔아요' : '모두 파는 중이에요'] };
  if (due) return judging(barLate);
  const g = gaps(trend.next, price);
  const pnl = price > 0 ? pos.qty * price * (1 - feeRate) - pos.cost : null;
  const nine = `${nextNine(now)} 9시에 팔아요 · 손절은 없어요`;
  return {
    big: pnl == null ? '보유 중' : signed(pnl, pnl / pos.cost),
    cls: pnl == null ? '' : trendClass(pnl),
    small: [
      `산 가격 ${fmtPrice(pos.avgPrice)}원`,
      ...(g ? [`${heldGap('10일', g.ten, g.okTen)}, ${heldGap('50일', g.fifty, g.okFifty)}`] : []),
      g && !(g.okTen && g.okFifty) ? `이대로 끝나면 ${nine}` : `오늘 종가가 기준 아래면 ${nine}`,
      ...(state.sellOnly ? SELL_ONLY : []),
      ...(stale ? ['시세가 끊겼어요'] : [])
    ]
  };
}

function emptyText({ state, price, running, now, due, barLate, trendBuy, waitSplit, plan, ...rest }) {
  const { trend, last } = state;
  if (!running) return { big: '정지 중', small: [trend.day ? MISSED : firstStart(now)] };
  if (state.sellOnly) return { big: SELL_ONLY[0], small: [SELL_ONLY[1]] };
  if (due) return judging(barLate);
  if (!trendBuy) return { big: '새로 사지 않아요', small: ['파는 것은 계속해요'] };
  const block = blockText({ state, ...rest });
  if (block) return { big: '새로 사지 않아요', small: [block] };
  if (trend.act === 'buy' && now < trend.buyUntil) return { big: '오늘 사는 날', small: [waitSplit ? '두 몫을 반반으로 맞춘 뒤에 사요' : `9시 30분까지 사요${plan?.ok ? ` · 약 ${fmtKrw(plan.order)}어치` : ''}`] };
  const missed = { late: '9시 30분이 지났어요 · 다음 오전 9시에 다시 봐요', poor: plan && !plan.ok ? poorMsg(plan) : poorMsg(), limit: '하루 한도에 닿았어요 · 다음 오전 9시에 다시 봐요', refused: '주문이 거부됐어요 · 다음 오전 9시에 다시 봐요' }[trend.why];
  if (trend.act === 'rest' && missed) return { big: '오늘은 안 샀어요', small: [missed] };
  const g = gaps(trend.next, price);
  if (trend.lock && trend.next) {
    const buy = g && g.okTen && g.okFifty && price >= trend.next.high10 ? [`오늘 이대로 끝나면 ${nextNine(now)} 9시에 사요`] : [];
    return { big: last?.manual ? '직접 팔았어요' : '10일 평균 때문에 팔았어요', small: [`최근 10일 최고 종가 ${fmtPrice(trend.next.high10)}원 이상이면 다시 사요`, ...buy] };
  }
  if (!g) return { big: '현금', small: [`오전 9시마다 살지 정해요`] };
  return {
    big: `현금 · ${waitGap('50일', g.fifty, g.okFifty)}, ${waitGap('10일', g.ten, g.okTen)}`,
    small: [g.okTen && g.okFifty ? `오늘 이대로 끝나면 ${nextNine(now)} 9시에 사요` : `둘 다 넘으면 ${nextNine(now)} 9시에 사요`]
  };
}

/**
 * 추세 카드의 글자(순수 함수). 모양은 points.js cardView와 같다
 * @param {{state:object, now:number, price?:number, plan?:object|null, running:boolean, feeRate?:number, halted?:boolean, stale?:boolean, skewed?:boolean, trendBuy?:boolean, barLate?:boolean, short?:boolean, waitSplit?:boolean}} o
 *   trendBuy: 새로 사기를 켬, barLate: 9시에 볼 봉을 5분 넘게 못 받음, short: 이 코인이 업비트에 모자람, waitSplit: 반반 맞추기를 기다림
 */
export function trendCardView({ state, now, price = 0, plan = null, running, feeRate = 0.0005, halted = false, stale = false, skewed = false, trendBuy = true, barLate = false, short = false, waitSplit = false }) {
  const { position } = state;
  const due = dayOf(now) > state.trend.day;
  const o = { state, now, price, plan, running, feeRate, halted, stale, skewed, trendBuy, barLate, waitSplit, due };
  const text = state.pendingOrder && !position?.dryRun
    ? { big: '주문 결과를 확인하는 중', small: [running ? '확인될 때까지 사고팔지 않아요' : '시작하면 업비트에서 결과를 확인해요'] }
    : position && short ? { big: SHORT_TEXT[0], small: [SHORT_TEXT[1]] } : (position ? heldText : emptyText)(o);
  const error = state.error && !running ? `오류 · ${state.error}` : '';
  return { cls: '', ...text, error, alarm: !!position && (!!position.exit || due) && (!running || !!position.failTold), aria: [error, text.big, ...text.small].filter(Boolean).join(', ') };
}

/** 들고 있는 추세를 시작하면 바로 팔리는지, 팔릴 수 있는지(아니면 '') */
export function trendStartWarning({ state, now }) {
  const { position, trend } = state;
  if (!position) return '';
  if (position.exit) return '⚠ 시작하면 바로 팔아요 · 팔던 것이 남아 있어요. 손해여도 모두 팔아요.';
  return dayOf(now) > trend.day ? '⚠ 시작하면 놓친 오전 9시 판단부터 해요 · 그날 종가가 10일 평균보다 낮거나 50일 평균 이하였으면 바로 모두 팔아요.' : '';
}

/** 추세 새로 사기 버튼 */
export const trendBuyButton = (on) => (on ? '새로 사기 끄기' : '새로 사기 켜기');

/** 몫 묶음의 한 줄: 평가금액과 손익(반반 맞추기와 입출금으로 옮긴 돈은 손익에 들어가지 않는다) */
export function partLine(v) {
  if (!v) return { value: '-', pnl: '', cls: '' };
  const cash = v.cash == null ? '첫 시작 때 반씩 나눠요' : `현금 ${fmtKrw(Math.round(v.cash))}`;
  const p = Math.round(v.pnl) || 0;
  return { value: v.value == null ? (v.cash == null ? '-' : '시세 기다리는 중') : fmtKrw(Math.round(v.value)), cash, pnl: `${p > 0 ? '+' : ''}${fmtKrw(p)}`.replace('-', '−'), cls: trendClass(p) };
}
