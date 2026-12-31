// 추세 규칙: 같은 입력 → 같은 출력인 순수 함수(DOM·시계·네트워크 없음). 끝난 하루 봉만 본다
// 하루 = 오전 9시(KST) = UTC 0시에 시작하는 업비트 하루 봉. C = 어제 종가, M10·M50 = 어제까지 10·50일 종가 평균, H10 = 어제를 뺀 앞 10일의 최고 종가
import { DAY_MS } from './candles.js';
import { dayOf } from './strategies.js';

export const FAST_DAYS = 10;
export const SLOW_DAYS = 50;
/** 추세 매수는 9시부터 이만큼까지만 한다 */
export const TREND_BUY_MS = 30 * 60 * 1000;
/** 추세 매수가 단타의 9시 매도를 기다리는 시간. 반반 맞추기도 이때까지 끝난 것만 한다 */
export const NINE_WAIT_MS = 3 * 60 * 1000;
/** 9시 판단에 쓸 봉을 이만큼 못 받으면 한 번 알린다 */
export const BAR_LATE_MS = 5 * 60 * 1000;
/** 전날 종가가 어제 봉과 끝까지 다른 날: 어제 봉을 이만큼 띄워 다시 받아 같으면 그 봉으로 판단한다 */
export const BAR_AGAIN_MS = 60 * 1000;
/** 두 몫을 반반으로 맞추는 간격(날) */
export const SPLIT_DAYS = 30;

export const TREND_BUY_REASON = '추세';
export const TREND_WHY = { ma10: '어제 종가가 10일 평균 아래예요', ma50: '어제 종가가 50일 평균 이하예요' };
export const TREND_RULES = [
  ['사는 때', '오전 9시, 어제 종가가 50일 평균보다 높고 10일 평균 이상이면 사요. 9시 30분까지만 사요'],
  ['파는 때', '오전 9시, 어제 종가가 10일 평균보다 낮거나 50일 평균 이하면 모두 팔아요'],
  ['손절', '없어요. 하루 한 번만 봐서 낮에 급락해도 팔지 않아요'],
  ['다시 사기', '10일 평균 때문에 팔았거나 직접 팔았으면, 최근 10일 최고 종가 이상일 때 다시 사요'],
  ['쓰는 돈', '추세 몫을 비트코인과 이더리움에 반씩. 두 몫의 돈은 30일마다 반반으로 맞춰요']
];

const positive = (x) => typeof x === 'number' && Number.isFinite(x) && x > 0;

/** 종목마다 저장하는 추세 상태. lock: 다시 사기 조건이 걸려 있음 */
export const freshTrend = () => ({ day: 0, act: 'rest', why: '', lock: false, buyUntil: 0, close: 0, m10: 0, m50: 0, high10: 0, next: null });

/** 방금 받은 하루 봉으로 today를 정해도 되는지: 오늘 봉이 있고, 오늘 봉에 적힌 전날 종가가 어제 봉과 같고, 어제까지 50일이 빠짐없어야 한다 */
export function barsReady(list, today) {
  const now = list.find((d) => d.t === today);
  const last = list.find((d) => d.t === today - DAY_MS);
  if (!now || !positive(last?.c) || !positive(now.prev) || Math.abs(now.prev - last.c) > last.c * 1e-9) return false;
  return !!closesTo(list, today);
}

/** 봉은 빠짐없이 있는데 오늘 봉에 적힌 전날 종가만 어제 봉과 다른지. 업비트에는 끝까지 다르게 남는 날이 있다 */
export function barsDiffer(list, today) {
  return list.some((d) => d.t === today) && !!closesTo(list, today) && !barsReady(list, today);
}

/** day 앞의 50일 종가(과거→최신). 하루라도 빠졌거나 값이 잘못됐으면 null */
function closesTo(list, day) {
  const by = new Map(list.map((d) => [d.t, d.c]));
  const out = [];
  for (let i = SLOW_DAYS; i >= 1; i--) {
    const c = by.get(day - i * DAY_MS);
    if (!positive(c)) return null;
    out.push(c);
  }
  return out;
}

/** 맨 끝 n개의 평균. 정답 계산기와 더하는 순서를 같게 둔다 */
function average(list, n) {
  let sum = 0;
  for (let i = list.length - n; i < list.length; i++) sum += list[i];
  return sum / n;
}

/** day의 9시 판단에 쓰는 값. next는 다음 9시의 기준: 오늘 종가가 이 값 이상(50일은 초과)이면 내일의 평균 조건을 만족한다 */
export function trendValues(list, day) {
  const closes = closesTo(list, day);
  if (!closes) return null;
  return {
    close: closes[closes.length - 1], m10: average(closes, FAST_DAYS), m50: average(closes, SLOW_DAYS),
    high10: Math.max(...closes.slice(-FAST_DAYS - 1, -1)),
    next: { avg10: average(closes, FAST_DAYS - 1), avg50: average(closes, SLOW_DAYS - 1), high10: Math.max(...closes.slice(-FAST_DAYS)) }
  };
}

/**
 * 하루의 판단
 * @returns {{act:'buy'|'sell'|'hold'|'rest', why:string, lock:boolean}} lock은 판단 뒤의 값. 산 것이 체결되면 부르는 쪽이 푼다
 */
export function judge({ close, m10, m50, high10 }, { held, lock }) {
  const above = close > m50;
  const kept = above && lock;
  if (held) {
    if (!above) return { act: 'sell', why: 'ma50', lock: false };
    if (close < m10) return { act: 'sell', why: 'ma10', lock: true };
    return { act: 'hold', why: '', lock: kept };
  }
  if (!above) return { act: 'rest', why: 'ma50', lock: false };
  if (close < m10) return { act: 'rest', why: 'ma10', lock: kept };
  if (kept && close < high10) return { act: 'rest', why: 'high10', lock: true };
  return { act: 'buy', why: '', lock: kept };
}

/**
 * 아직 정하지 않은 9시를 오래된 것부터 하나씩 보고 오늘의 결과를 낸다. 지나간 날의 매수는 하지 않고, 하나라도 팔기면 오늘은 사지 않는다
 * @param {{trend:object, list:Array, now:number, held:boolean, noBuy?:boolean, settled?:boolean}} o noBuy: 오늘 직접 팔아 사지 않는 날, settled: 전날 종가가 달라도 어제 봉이 끝난 것을 따로 확인함
 * @returns {object|null} 새 추세 상태. 봉을 아직 쓸 수 없으면 null
 */
export function judgeDays({ trend, list, now, held, noBuy = false, settled = false }) {
  const today = dayOf(now);
  if (!barsReady(list, today) && !(settled && barsDiffer(list, today))) return null;
  let { lock } = trend;
  let sold = null;
  // 처음 켠 종목은 오늘만 본다. 봉이 닿지 않는 아주 오래된 날은 볼 수 없어 건너뛴다
  for (let day = trend.day && trend.day < today ? trend.day + DAY_MS : today; day < today; day += DAY_MS) {
    const v = trendValues(list, day);
    if (!v) continue;
    const r = judge(v, { held: held && !sold, lock });
    lock = r.lock;
    if (r.act === 'sell') sold = r;
  }
  const v = trendValues(list, today);
  const r = judge(v, { held: held && !sold, lock });
  const base = { day: today, lock: r.lock, buyUntil: today + TREND_BUY_MS, ...v };
  if (sold) return { ...base, act: 'sell', why: sold.why };
  if (r.act !== 'buy') return { ...base, act: r.act, why: r.why };
  if (noBuy) return { ...base, act: 'rest', why: 'manual' };
  if (now >= base.buyUntil) return { ...base, act: 'rest', why: 'late' };
  return { ...base, act: 'buy', why: '' };
}

/** 첫날부터 오늘까지 지나간 30일 묶음의 수가 마지막으로 맞춘 날보다 많으면 맞출 때다 */
export function splitDue({ startDay, lastDay }, today) {
  const turn = (day) => Math.floor((day - startDay) / DAY_MS / SPLIT_DAYS);
  return startDay > 0 && turn(today) > turn(lastDay || startDay);
}

/** 반반으로 맞출 때 옮길 돈: +면 단타 → 추세. 큰 쪽의 현금만 옮긴다 */
export function splitMove(swing, trend) {
  const half = (swing.value - trend.value) / 2;
  return half > 0 ? Math.min(half, Math.max(0, swing.cash)) : -Math.min(-half, Math.max(0, trend.cash));
}

/** 두 몫에서 반씩 뺀다. 한 몫이 모자라면 나머지는 다른 몫에서 뺀다 */
export function takeHalves(swing, trend, amount) {
  const half = amount / 2;
  const a = Math.min(half, swing);
  const b = Math.min(amount - a, trend);
  return { swing: Math.max(0, swing - Math.min(swing, amount - b)), trend: Math.max(0, trend - b) };
}
