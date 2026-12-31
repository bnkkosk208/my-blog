// 계산 결과를 쉬운 글로 바꾼다. 화면을 모른다.
import { DAY_MS, SLOTS, SLOT_MS, dayOf } from './candles.js';
import { FEE, LAST_BUY_SLOT, MIN_BUY, STOP, average, valueOf } from './replay.js';
import { MAX_KRW, MIN_KRW } from './store.js';

export const COINS = ['비트코인', '이더리움'];
const KST = 9 * 3600000;
const two = (n) => String(n).padStart(2, '0');

export const won = (v) => `${(Math.round(v) || 0).toLocaleString('ko-KR')}원`;
export const signedWon = (v) => `${Math.round(v) > 0 ? '+' : ''}${won(v)}`;
const tenth = (ratio) => Math.round(ratio * 1000) / 10 || 0;
export const percent = (ratio) => `${Math.abs(tenth(ratio)).toFixed(1)}%`;
export const signedPercent = (ratio) => {
  const v = tenth(ratio);
  return `${v > 0 ? '+' : ''}${v.toFixed(1)}%`;
};

/** 날 번호(와 칸)를 한국 날짜·시각으로. 기기 시간대는 쓰지 않는다 */
export function dateText(day) {
  const d = new Date(day * DAY_MS + KST);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
}
export function timeText(day, slot) {
  const d = new Date(day * DAY_MS + slot * SLOT_MS + KST);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
}

/** 지금 시작하면 어느 날 9시부터인지 */
export function startInfo(now) {
  const beforeNine = new Date(now + KST).getUTCHours() < 9;
  return {
    day: dayOf(now),
    text: `${beforeNine ? '어제' : '오늘'} 오전 9시부터 계산해요. 그 뒤에 이미 지난 거래도 들어가요`,
  };
}

/** { value } 또는 { error } */
export function parseAmount(text) {
  const t = text.replace(/[,\s원]/g, '');
  if (!t) return { error: '금액을 적어 주세요' };
  if (!/^\d+$/.test(t)) return { error: '1원 단위 숫자로만 적어 주세요' };
  const value = Number(t);
  if (value < MIN_KRW) return { error: `${won(MIN_KRW)}부터 시작할 수 있어요` };
  if (value > MAX_KRW) return { error: `${won(MAX_KRW)}까지 시작할 수 있어요` };
  return { value };
}

/** 내일 9시 판정에 쓰는 기준. 오늘 종가도 평균에 들어가므로 최근 끝난 9일·49일 평균과 견주면 된다 */
export function nextTrendLevels(hist) {
  return { avg10: average(hist, 9), avg50: average(hist, 49), high10: Math.max(...hist.slice(-10).map((b) => b[3])) };
}

/** 단타: 오늘 종가가 이 값보다 높으면 내일 9시에 하루 더 든다 */
export const holdLevel = (paid, open) => Math.max(paid / (1 - FEE) ** 2, open);

/** 단타 몫 한 종목의 { title, detail, held } */
export function dayTradeStatus(today, swing, k) {
  const price = today.price[k];
  if (swing.qty[k] > 0) {
    return {
      held: true,
      title: `보유 중 · 손절가까지 ${percent(swing.paid[k] * STOP / price - 1)}`,
      detail: `내일 9시에 ${won(holdLevel(swing.paid[k], today.open[k]))}보다 높으면 하루 더 들어요`,
    };
  }
  const rest = (title, detail = '내일 9시에 다시 봐요') => ({ held: false, title, detail });
  if (today.done[k] === 'stopped') return rest('손절했어요. 오늘은 더 사지 않아요');
  if (today.done[k] === 'short') return rest('돈이 5,000원보다 적어 못 사요');
  if (!(today.range[k] > 0)) return rest('오늘은 쉬어요 · 어제 값이 움직이지 않았어요');
  if (today.prevClose[k] <= today.avg20[k]) {
    return rest(`오늘은 쉬어요 · 어제 종가가 20일 평균${today.prevClose[k] < today.avg20[k] ? ' 아래예요' : '과 같아요'}`);
  }
  if (today.slots > LAST_BUY_SLOT + 1) return rest('8:30~9:00에는 사지 않아요');
  return {
    held: false,
    title: `기다리는 중 · 목표가 ${won(today.target[k])}까지 ${percent(today.target[k] / price - 1)} 남음`,
    detail: '목표가에 닿으면 바로 사요',
  };
}

/** 추세 몫 한 종목의 { title, detail, held } */
export function trendStatus(today, trend, k) {
  const price = today.price[k];
  const { avg10, avg50, high10 } = nextTrendLevels(today.hist[k]);
  const gap = (level) => signedPercent(level / price - 1);
  if (trend.qty[k] > 0) {
    const below = price < avg10 || price <= avg50;
    return {
      held: true,
      title: `보유 중 · 10일 기준까지 ${gap(avg10)}, 50일 기준까지 ${gap(avg50)}`,
      detail: `${below ? '지금은 기준 아래예요. ' : ''}오늘 종가가 기준 아래면 내일 9시에 팔아요`,
    };
  }
  if (trend.lock[k]) {
    const also = high10 <= avg50 ? `. 50일 기준 ${won(avg50)}보다도 높아야 해요` : '';
    return {
      held: false,
      title: `10일 평균 때문에 팔았어요 · 최근 10일 최고 종가 ${won(high10)} 이상이면 다시 사요`,
      detail: `지금 값에서 ${gap(high10)}${also}. 내일 9시에 봐요`,
    };
  }
  const place = (name, level, over) => (over ? `${name} 기준 위` : `${name} 기준까지 ${gap(level)}`);
  const ready = price > avg50 && price >= avg10;
  const short = Math.min(trend.cash, valueOf(trend, today.price) / 2) < MIN_BUY;
  return {
    held: false,
    title: `현금 · ${place('50일', avg50, price > avg50)}, ${place('10일', avg10, price >= avg10)}`,
    detail: short ? '돈이 5,000원보다 적어 못 사요' : ready ? '오늘 이대로 끝나면 내일 9시에 사요' : '둘 다 넘으면 내일 9시에 사요',
  };
}

const ACTS = {
  '단타 9시매도': '9시에 팔았어요', '단타 매수': '샀어요', '단타 손절': '손절했어요',
  '추세 정리': '기준 아래라 팔았어요', '추세 매수': '샀어요',
};

/** 거래 기록 한 줄: { when, who, what } */
export function logText([d, slot, part, k, act, value], startDay) {
  const when = timeText(startDay + d, slot);
  if (part === '반반') {
    const amount = Math.round(Math.abs(value));
    const way = value > 0 ? '단타 몫 → 추세 몫' : '추세 몫 → 단타 몫';
    return { when, who: '반반 맞추기', what: amount ? `${way} ${won(amount)}` : '옮길 돈이 없어 그대로 뒀어요' };
  }
  return { when, who: `${part} 몫 · ${COINS[k]}`, what: `${ACTS[`${part} ${act}`]} · ${won(value)}` };
}

/** 두 몫의 금액과 손익. 반반 맞추기로 옮긴 돈은 손익에서 뺀다 */
export function shareResults({ state, today, log }, startKrw) {
  const moved = log.reduce((sum, x) => (x[2] === '반반' ? sum + x[5] : sum), 0);
  const swing = valueOf(state.swing, today.price);
  const trend = valueOf(state.trend, today.price);
  return {
    swing: { value: swing, profit: swing + moved - startKrw / 2 },
    trend: { value: trend, profit: trend - moved - startKrw / 2 },
  };
}

export function compareText(half, only04) {
  const diff = Math.round(half) - Math.round(only04);
  if (!diff) return '04호만 했을 때와 같아요';
  return `04호만 했을 때보다 ${won(Math.abs(diff))} ${diff > 0 ? '많아요' : '적어요'}`;
}

function leftText(seconds) {
  if (seconds < 60) return `약 ${Math.max(10, Math.ceil(seconds / 10) * 10)}초`;
  const min = Math.round(seconds / 60);
  return min < 60 ? `약 ${min}분` : `약 ${Math.floor(min / 60)}시간${min % 60 ? ` ${min % 60}분` : ''}`;
}

/**
 * 받기 상태 한 줄: { text, retry }
 * status는 feed.status, slots는 시작일부터 계산한 칸 수(없으면 0), elsewhere는 다른 탭이 받는 중인지
 */
export function feedText(status, { startDay, slots, now, elsewhere = false }) {
  const { kind, until } = status.net;
  const upTo = slots ? timeText(startDay, slots - 1) : null;
  if (kind === 'stopped') return { text: '업비트가 요청을 받아 주지 않아 멈췄어요', retry: true };
  if (elsewhere) return { text: '다른 탭에서 받고 있어요', retry: false };
  if (kind === 'limit') {
    return { text: `업비트가 잠시 쉬라고 했어요. ${Math.max(1, Math.ceil((until - now) / 1000))}초 뒤 다시 받아요`, retry: false };
  }
  if (kind === 'offline') return { text: '시세를 받지 못해 다시 하고 있어요', retry: false };
  const nextDay = startDay + Math.floor(slots / SLOTS);
  if (status.waitingFirstDay || (status.caughtUp && slots % SLOTS === 0 && dayOf(now) >= nextDay)) {
    return { text: '오늘 첫 봉을 기다려요', retry: false };
  }
  if (status.requests && (!status.caughtUp || status.requests > 2)) {
    const until2 = slots ? ` · ${dateText(startDay + Math.floor((slots - 1) / SLOTS))}까지 계산했어요` : '';
    return { text: `봉을 받는 중 · ${leftText(status.seconds)} 남음${until2}`, retry: false };
  }
  if (!status.live && status.wsFails > 0) return { text: '실시간 연결이 끊겨 1분마다 받고 있어요', retry: false };
  return { text: status.live ? '실시간으로 보고 있어요' : `${upTo ?? '처음'} 봉까지 계산했어요`, retry: false };
}
