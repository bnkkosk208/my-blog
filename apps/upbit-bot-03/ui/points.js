// 종목 카드의 글자(이탈 신호·매수 조건·손절선, 옛 규칙 보유분의 매도선·단계와 익절가). 전략 함수가 준 값만 보여 준다
// DOM·전역 상태·네트워크 없음
import { dayStartUtc, formatKst } from '../lib/candles.js';
import { TOO_SMALL_MSG, CYCLE_RULE, BREAKOUT_RULE, MA_DAYS, isOneShot, poorMsg, capMsg, cutTime, stopState, trailState } from '../lib/strategies.js';
import { kstTime } from '../lib/notify-format.js';
import { fmtPrice } from './views.js';

// 상태 줄용 등락률(예: −3.2%)
export function fmtGapPct(r, digits = 1) {
  if (r == null || !Number.isFinite(r)) return '-';
  const v = r * 100;
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(digits)}%`;
}

/** 전일 종가: 일봉 목록에서 오늘 봉 바로 앞 봉의 종가 */
export function prevDayClose(candles, now) {
  const cs = candles || [];
  const last = cs[cs.length - 1];
  if (!last) return 0;
  return last.t === dayStartUtc(now) ? cs[cs.length - 2]?.c || 0 : last.c;
}

/**
 * 지금 상황에서 닿으면 주문이 나가는 가격선: 눌림목 보유분은 손절선, 신고가 돌파 보유분은 매도선, 그보다 옛 규칙 보유분은 익절가(매수는 15분봉 마감으로 정한다)
 * @param {{ result, position }} o result: evaluate 결과
 * @returns {Array<{kind:'buy'|'sell-up'|'sell-down', label, price}>}
 */
export function tradePoints({ result = null, position = null }) {
  const { takeLine: line, trailLine, stopLine } = result?.indicators || {};
  if (position && stopLine > 0) return [{ kind: 'sell-down', label: '손절선', price: stopLine }];
  if (position && trailLine > 0) return [{ kind: 'sell-down', label: '매도선', price: trailLine }];
  return position && line > 0 ? [{ kind: 'sell-up', label: '익절가', price: line }] : [];
}

/** '12/24 오전 9시' (분이 있으면 '오전 9:15') */
export function kstWhen(ms) {
  const [date, hm] = formatKst(ms, 'datetime').split(' ');
  const [h, m] = hm.split(':').map(Number);
  return `${date} ${h < 12 ? '오전' : '오후'} ${h % 12 || 12}${m ? `:${hm.slice(3)}` : '시'}`;
}

const won = (n) => `${Math.round(n).toLocaleString('ko-KR')}원`;

/** 이탈 신호·이탈 주의·평균 위 한 줄(cycleView 값) */
export function signalText(i = {}, { maDays = 20, held = true, running = true } = {}) {
  if (i.signal === 'on') {
    if (held && i.rule === BREAKOUT_RULE) return '이탈 신호 · 새로 사지 않아요(보유분은 매도선까지 그대로)';
    if (!held) return '이탈 신호 · 기다리는 중';
    if (!running) return '⚠ 이탈 신호 · 정지 중이라 자동으로 팔지 않아요';
    if (i.tooSmall) return `⚠ 이탈 신호 · ${TOO_SMALL_MSG}`;
    if (i.exitFail) return '⚠ 이탈 매도에 실패했어요 · 다시 시도해요';
    return i.ready ? '⚠ 이탈 신호 · 모두 파는 중' : '⚠ 이탈 신호 · 새 하루 봉을 확인하는 중';
  }
  if (!i.ready || !i.signal) return `${maDays}일 평균을 확인하는 중`;
  if (i.signal === 'caution') return `이탈 주의 · 지금 ${maDays}일 평균 아래예요(오전 9시에 확정)`;
  return `✓ ${maDays}일 평균 위${Number.isFinite(i.maGap) ? ` · ${fmtGapPct(i.maGap)}` : ''}`;
}

/** 다음에 할 일 한 줄: 살 조건과 금액, 팔 조건, 아니면 하지 않는 까닭 */
function nextText(i, { held, running, halted, exitOnly, buyBlock }) {
  const oneShot = isOneShot(i.rule);
  const due = i.stopDue || i.trailDue || i.cutDue || (i.rule === CYCLE_RULE && i.ready && i.signal === 'on');
  if (!running) return !held ? '정지 중 · ▶를 누르면 시작해요' : due && !i.tooSmall ? (oneShot ? '정지 중 · 시작하면 바로 팔아요' : '정지 중 · 시작하면 바로 손절해요') : '정지 중 · 봇이 팔지 않아요';
  if (held && i.rule === CYCLE_RULE) {
    if (!due) return i.signal === 'on' ? '새 하루 봉이 확인되면 팔아요' : `산 가격에서 ${i.stopPct}% 내려오면 손절해요`;
    if (i.tooSmall) return TOO_SMALL_MSG;
    const name = i.stopDue ? '손절' : '이탈 매도';
    return i.cutFail || i.exitFail ? `${name}에 실패했어요 · 다시 시도해요` : `${name} · 모두 파는 중`;
  }
  if (held && oneShot) {
    if (!i.trailDue) return `고점에서 ${i.trailPct}% 내려오면 팔아요`;
    if (i.tooSmall) return TOO_SMALL_MSG;
    return i.cutFail ? '고점 대비 매도에 실패했어요 · 다시 시도해요' : '고점 대비 매도 · 모두 파는 중';
  }
  if (i.cutAt && i.signal !== 'on') {
    if (i.tooSmall) return TOO_SMALL_MSG;
    if (i.cutFail) return '시간 손절에 실패했어요 · 다시 시도해요';
    return i.cutDue ? '시간 손절 · 모두 파는 중' : `${kstTime(i.cutAt)}까지 못 팔면 손절`;
  }
  if (i.legacy && i.signal !== 'on') return '익절 대기 · 더 사지 않아요';
  if (halted) return '쉬는 중(손실 한도)';
  if (buyBlock) return '쉬는 중(확인 필요)';
  if (i.signal === 'on') return held ? '쉬는 중(이탈 신호)' : '신호가 풀리면 시작해요';
  if (i.wait === 'nodata') return '확인될 때까지 사지 않아요';
  if (i.wait === 'poor') return '쉬는 중(돈 부족)';
  if (exitOnly) return '쉬는 중(하루 한도)';
  if (i.wait === 'cap') return held ? '1회 최대에 걸려 더 사지 않아요' : '1회 최대에 걸려 사지 않아요';
  if (i.wait === 'short') return i.noBars ? '15분봉을 확인하는 중' : '1일 평균을 낼 봉이 모자라 사지 않아요';
  if (i.wait === 'caution') return '평균 위로 올라와야 사요';
  if (held) return `다음 매수: ${fmtPrice(i.addLine)}원 아래에서 ${won(i.order)}`;
  const at = `다음 확인 ${formatKst(i.nextBuyAt, 'hm')}`;
  if (i.unknown) return `${at} · 총자산을 확인하는 중`;
  // 총자산으로 자동이면 매매설정에 보이는 주문 금액과 같은 값을 쓴다. 사기 전에는 예상이다
  return `${at} · ${i.auto ? '예상' : '약'} ${won(i.order)}`;
}

/** 부호를 붙인 손익: '−3,404원(−5.1%)' */
const pnlText = (pnl, pct) => `${pnl > 0 ? '+' : pnl < 0 ? '−' : ''}${won(Math.abs(pnl))}(${fmtGapPct(pct)})`;

/** 눌림목의 가격 줄: 기다리는 중이면 1일 평균, 보유 중이면 산 가격·손절선과 거기서 팔릴 때의 손익·20일 평균. 신고가 돌파 보유분은 고점과 매도선 */
function priceLines(i, held) {
  if (!isOneShot(i.rule)) return [];
  if (!held) {
    if (!(i.dayMa > 0)) return [];
    const ma = fmtPrice(i.dayMa);
    const gap = Number.isFinite(i.dayMaGap) ? [{ text: `1일 평균은 지금 가격에서 ${fmtGapPct(i.dayMaGap, 2)}` }] : [];
    return [{ cls: 'main', text: i.signal === 'on' ? `1일 평균 ${ma}원 · 15분봉이 그 ${i.dayAbove ? '위' : '아래'}에 있어요` : i.dayAbove ? `1일 평균 ${ma}원까지 눌리기를 기다려요` : `눌리는 중 · 15분봉이 1일 평균 ${ma}원을 넘어 마감하면 사요` }, ...gap];
  }
  if (i.stopLine > 0) {
    const gap = Number.isFinite(i.stopGap) && !i.stopDue ? ` · 지금 가격에서 ${fmtGapPct(i.stopGap)}` : '';
    return [
      { text: `산 가격 ${fmtPrice(i.avgPrice)}원` },
      { cls: 'main', text: `손절선 ${fmtPrice(i.stopLine)}원${gap}` },
      { text: `거기서 팔리면 약 ${pnlText(i.stopPnl, i.stopPnlPct)}` },
      ...(i.ma > 0 ? [{ text: `${MA_DAYS}일 평균 ${fmtPrice(i.ma)}원 · 하루 봉이 이 아래로 마감하면 팔아요` }] : [])
    ];
  }
  if (!(i.trailLine > 0)) return [];
  const gap = Number.isFinite(i.trailGap) && !i.trailDue ? ` · 지금 가격에서 ${fmtGapPct(i.trailGap)}` : '';
  return [
    { text: `산 가격 ${fmtPrice(i.avgPrice)}원 · 고점 ${fmtPrice(i.high)}원` },
    { cls: 'main', text: `${fmtPrice(i.trailLine)}원 아래로 내려오면 팔아요` },
    { text: `거기서 팔리면 약 ${pnlText(i.trailPnl, i.trailPnlPct)}${gap}` }
  ];
}

/**
 * 매매설정의 '총자산으로 자동' 안내(순수 함수)
 * @param {{plan:object|null, count?:number, held?:boolean, live?:boolean}} o plan: strategies.js totalPlan 결과, count: 이 모드의 종목 수, held: 사이클이 도는 중
 * @returns {{main:string, notes:string[]}}
 */
export function totalText({ plan, count = 1, held = false, live = true, stopPct = 5 }) {
  const place = live ? '업비트' : '모의 계좌';
  const what = `총자산은 ${place} 원화와 이 봇이 산 코인의 지금 값을 더한 돈이에요. 직접 샀거나 다른 봇이 산 코인은 세지 않아요.`;
  const when = held ? '지금 도는 사이클의 금액은 그대로예요. 다음 사이클부터 바뀌어요.' : '예상 금액이에요. 살 때의 총자산으로 정하고, 다 팔 때까지 바꾸지 않아요.';
  if (!plan) return { main: '총자산을 확인하는 중이에요', notes: [what] };
  const total = `지금 총자산 ${won(Math.floor(plan.total))}${count > 1 ? `(이 종목 몫 ${won(plan.share)})` : ''}`;
  const caps = {
    market: `서버의 종목당 한도(.env MAX_MARKET_KRW)에 걸려 ${won(plan.budget)}까지만 써요.`,
    order: `1회 최대 주문금액에 걸려 한 번에 ${won(plan.order)}까지만 사요. 다 쓰려면 ${live ? '이 종목의 1회 최대와 서버의 .env MAX_ORDER_KRW를 모두' : '1회 최대를'} ${won(plan.needOrder)} 이상으로 올리세요.`
  };
  if (!plan.ok) {
    return { main: total, notes: [`⚠ ${poorMsg({ budgetMode: 'total', plan, stopPct })}. 그때까지 새 사이클을 시작하지 않아요.`, what] };
  }
  const notes = plan.capped ? [`⚠ ${caps[plan.capped]}`] : [];
  return { main: `${total} → 한 번에 약 ${won(plan.order)}`, notes: [...notes, when, what] };
}

/**
 * 종목 카드의 신호·가격선·돈 글자(순수 함수). 단계 막대·익절가·손절 시각은 2배 물타기와 그보다 옛 규칙 보유분에만 나온다
 * @param {{ view:object, maDays:number, held:boolean, running:boolean, empty?:boolean, halted?:boolean, exitOnly?:boolean, buyBlock?:string, error?:string }} o
 *   view: cycleView 결과(지금 보유분으로 계산한 것) / empty: 봉을 받았지만 평균을 낼 만큼 없음 / halted: 전체 손실 한도에 닿음
 * @returns {{ tone:'ok'|'warn'|'bad'|'wait', alarm:boolean, notes:Array<{cls,text}>, sig:string, sub:string[], cycle:string, oneShot:boolean, state:string, lines:Array<{cls?,text}>, round, steps, legacy, next:string, spent, left, avgPrice, takeLine, takeGapText, aria:string }}
 *   alarm: 팔 때인데 봇이 못 팔고 있음(정지 중이거나 매도 실패) → 빨간 테두리와 강조된 [매도]
 */
export function cardView({ view: i, maDays = 20, held = false, running = false, empty = false, halted = false, exitOnly = false, buyBlock = '', error = '' }) {
  const on = i.signal === 'on';
  const oneShot = isOneShot(i.rule);
  const breakout = i.rule === BREAKOUT_RULE; // 이탈 신호로 팔지 않는다
  const known = on || (i.ready && !!i.signal);
  const tone = on ? (held && !breakout ? 'bad' : held ? 'warn' : 'wait') : !known ? 'wait' : i.signal === 'caution' ? 'warn' : 'ok';
  const sig = !known && empty ? `봉이 모자라 ${maDays}일 평균을 낼 수 없어요` : signalText(i, { maDays, held, running });
  const sub = !held && i.sold ? [`${kstWhen(i.signalSince)}에 신호가 떠서 모두 팔았어요`] : [];
  if (known && i.ma > 0 && !(held && i.rule === CYCLE_RULE)) { // 눌림목 보유 중이면 가격 줄에 있다
    const gap = Number.isFinite(i.maGap) && i.signal !== 'off' ? ` (지금 ${fmtGapPct(i.maGap)})` : '';
    sub.push(`${maDays}일 평균 ${fmtPrice(i.ma)}원${gap}`);
  }
  if (on && i.releasing) sub.push('오늘 이대로 마감하면 풀려요');
  const notes = [];
  if (halted) notes.push({ cls: 'bad', text: '손실 한도 도달 · 새 매수 멈춤' });
  if (error && !running) notes.push({ cls: 'bad', text: `오류 · ${error}` });
  if (buyBlock && (running || held)) notes.push({ cls: 'warn', text: `새 매수 멈춤 · ${buyBlock}` });
  if (running && exitOnly) notes.push({ cls: 'warn', text: '오늘 계좌 한도에 닿아 새로 사지 않아요' });
  if (running && i.wait === 'poor') notes.push({ cls: 'warn', text: i.poorMsg });
  if (running && i.wait === 'cap') notes.push({ cls: 'warn', text: capMsg(i) });
  if (i.legacy) notes.push({ cls: 'warn', text: '옛 규칙으로 산 보유분 · 익절이나 이탈 매도로 다 팔면 새 규칙으로 시작해요' });
  else if (i.rule !== CYCLE_RULE) notes.push({ cls: 'warn', text: `${breakout ? '신고가 돌파로' : '2배 물타기로'} 산 보유분 · 다 팔릴 때까지 그 규칙대로 하고, 그 뒤 눌림목으로 시작해요` });
  const lines = priceLines(i, held);
  const state = held ? '보유 중' : '기다리는 중';
  const next = nextText(i, { held, running, halted, exitOnly, buyBlock });
  const cycle = `${i.cycleNo}번째 사이클`;
  return {
    tone,
    alarm: held && !i.tooSmall && ((on && !breakout && (!running || i.exitFail)) || ((i.cutDue || i.trailDue || i.stopDue) && (!running || i.cutFail))),
    notes,
    sig,
    sub,
    cycle,
    oneShot,
    state,
    lines,
    round: i.round,
    steps: i.steps,
    legacy: !!i.legacy,
    next,
    spent: i.spent,
    left: i.left,
    expected: !!i.auto,
    unknown: !!i.unknown,
    avgPrice: held ? i.avgPrice : null,
    takeLine: held ? i.takeLine : null,
    takeGapText: held && Number.isFinite(i.takeGap) ? (i.takeGap <= 0 ? '도달' : fmtGapPct(i.takeGap)) : '',
    aria: [cycle, ...notes.map((n) => n.text), sig, ...sub, oneShot ? [state, ...lines.map((l) => l.text)].join(', ') : i.legacy ? '옛 규칙 보유분' : `${i.round}/${i.steps}단계`, next].join(', ')
  };
}

/**
 * 현재가에서 이 선까지 남은 거리(+면 더 올라야, −면 더 내려야 닿음)와 도달 여부
 * 내려가서 닿는 선(매수선·나머지 매도선)과 올라가서 닿는 선(절반 매도선)
 */
export function pointGap(point, price) {
  if (!point || !(point.price > 0) || !(price > 0)) return { gap: null, hit: false };
  const gap = point.price / price - 1;
  const fromAbove = point.kind === 'sell-down' || point.kind === 'buy';
  return { gap, hit: fromAbove ? gap >= 0 : gap <= 0 };
}

/** 가격선 중 현재가에서 가장 가까운 1개(없으면 null) */
export function nearestPoint(points, price) {
  let best = null;
  let bestAbs = Infinity;
  for (const pt of points || []) {
    if (!(pt.price > 0)) continue;
    const g = pointGap(pt, price);
    const abs = g.gap == null ? Infinity : g.hit ? 0 : Math.abs(g.gap);
    if (best == null || abs < bestAbs) {
      best = { ...pt, ...g };
      bestAbs = abs;
    }
  }
  return best;
}

// ---------- RSI 지수 표시(v2.3, 참고용 — 매매 판정에 안 씀) ----------
// 과매도 기준(결정 S4: 45 고정). 화면에 보이는 값(소수 첫째 자리 반올림)으로 판정해 숫자와 배지가 항상 맞는다
export const OVERSOLD_RSI = 45;

/**
 * @param {number|null} rsi liveRsi 결과
 * @returns {{ text:string, value:number|null, oversold:boolean, label:string }}
 *   text: 화면 글자('RSI 38.2' / 'RSI —'), label: 스크린리더 문구
 */
export function rsiView(rsi) {
  if (typeof rsi !== 'number' || !Number.isFinite(rsi)) return { text: 'RSI —', value: null, oversold: false, label: 'RSI 데이터 없음' };
  const value = Math.round(rsi * 10) / 10;
  const oversold = value <= OVERSOLD_RSI;
  const text = `RSI ${value.toFixed(1)}`;
  return { text, value, oversold, label: oversold ? `${text} 과매도` : text };
}

/**
 * 보유 중인 종목을 시작하면 첫 판단에서 바로 팔리는지(아니면 '')
 * evaluate 결과로 보고, 봉이 없어 결과가 없으면 저장된 이탈 신호와 손절선·매도선과 시간 손절만 본다
 */
export function startSellWarning({ position = null, cycle = null, signal = null, result = null, now = Date.now(), price = 0, stopPct = 5, trailPct = 5 }) {
  if (!position) return '';
  const cut = '⚠ 시작하면 바로 손절해요 — 쓸 돈을 다 쓴 지 60분이 지나 손해여도 시장가로 모두 팔아요';
  const trail = '⚠ 시작하면 바로 팔아요 — 이미 매도선에 닿아 손해여도 시장가로 모두 팔아요';
  const exit = '⚠ 시작하면 바로 팔아요 — 이탈 신호가 떠 있어 손해여도 시장가로 모두 팔아요';
  const stop = '⚠ 시작하면 바로 팔아요 — 이미 손절선에 닿아 손해여도 시장가로 모두 팔아요';
  if (result?.action === 'sell') return result.kind === 'stop' ? stop : result.kind === 'trail' ? trail : result.kind === 'exit' ? exit : result.kind === 'cut' ? cut : `⚠ 시작하면 바로 시장가로 모두 팔아요 — ${result.reason}`;
  if (result?.indicators?.tooSmall) return '';
  if (stopState({ position, cycle, stopPct, price })?.due) return stop;
  if (cycle?.rule === CYCLE_RULE && (result ? result.signal : signal)?.on) return exit;
  if (trailState({ position, cycle, trailPct, price })?.due) return trail;
  const at = cutTime(position, cycle);
  return at != null && now >= at ? cut : '';
}

/** 숫자 칸(손절 등 소수)에 쉼표가 있으면 오류 문구(천 단위 쉼표로 읽혀 값이 크게 바뀌는 것을 막는다) */
export function pctCommaError(raw) {
  return String(raw ?? '').includes(',') ? '소수점은 . 으로 입력하세요(예: 0.5)' : '';
}
