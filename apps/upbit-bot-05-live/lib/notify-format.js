// v2.4 카카오톡 매매 알림 문구(순수 함수). 카카오 텍스트 템플릿 한도 200자 이내를 보장한다
// 값은 로그 항목에서만 가져온다
import { DAY_MS, formatKst, kstDateKey } from './candles.js';
import { BUY_NOW_REASON, BUY_REASON, dayOf, sellName } from './strategies.js';
import { PART_NAMES, slotInfo } from './slots.js';
import { TREND_WHY } from './trend.js';
import { roundToTick, tickSize, decimalsOf } from './market-rules.js';

export const NOTIFY_MAX_CHARS = 200;
export const NOTIFY_ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;

const nf = (max, min = 0) => new Intl.NumberFormat('ko-KR', { maximumFractionDigits: max, minimumFractionDigits: min });
const nf0 = nf(0);
const minus = (t) => String(t).replace(/^-/, '−');

function krw(n) {
  if (n == null || !Number.isFinite(n)) return '-';
  return `${Math.abs(n) >= 100 ? nf0.format(Math.round(n)) : nf(2).format(n)}원`;
}

function signedKrw(n) {
  if (n == null || !Number.isFinite(n)) return '-';
  return minus(`${n > 0 ? '+' : ''}${krw(n)}`);
}

function pct(r, digits = 2) {
  if (r == null || !Number.isFinite(r)) return '-';
  const v = r * 100;
  return minus(`${v > 0 ? '+' : ''}${v.toFixed(digits)}%`);
}

function price(p) {
  if (!(p > 0)) return '-';
  const d = decimalsOf(tickSize(p));
  return `${nf(d, d).format(roundToTick(p))}원`;
}

const coinOf = (market) => String(market || '').split('-')[1] || String(market || '');

/** "[모의]" / "[실거래]" / "[실거래·DRY-RUN]" */
export function modeLabelOf(entry) {
  if (entry?.mode === 'paper') return '[모의]';
  return entry?.dryRun ? '[실거래·DRY-RUN]' : '[실거래]';
}

/** 종목 표시: "비트코인(BTC)" / 한글명이 없으면 "BTC" */
export function assetLabel(market, korean = '') {
  const coin = coinOf(market);
  if (!coin) return '';
  const name = [...String(korean || '')].slice(0, 20).join('');
  return name ? `${name}(${coin})` : coin;
}

/** 봇이 남긴 기록이면 몫 이름을 앞에 붙인다: "추세 비트코인(BTC)" */
const whoOf = (e, korean) => {
  const part = PART_NAMES[slotInfo(e.slotId)?.part];
  return [part, assetLabel(e.market, korean)].filter(Boolean).join(' ');
};

export function kstStamp(ms) {
  return `${formatKst(ms, 'date')} ${formatKst(ms)} KST`;
}

/** max자(코드포인트) 이내로 자른다. 넘치면 끝을 …로 */
export function clampText(text, max = NOTIFY_MAX_CHARS) {
  const s = String(text ?? '');
  const chars = [...s];
  if (chars.length <= max) return s;
  return `${chars.slice(0, max - 1).join('')}…`;
}

// 줄을 합쳐 max자 이내로. 넘치면 dropIndex 줄(사유)을 줄이고(…), 그래도 넘치면 그 줄을 빼고, 마지막엔 글자를 자른다
function joinWithin(lines, dropIndex, max) {
  const fit = (ls) => [...ls.filter((l) => l != null).join('\n')].length <= max;
  if (fit(lines)) return lines.filter((l) => l != null).join('\n');
  if (dropIndex >= 0 && lines[dropIndex] != null) {
    const others = lines.filter((l, i) => i !== dropIndex && l != null).join('\n');
    const room = max - [...others].length - 1; // 줄바꿈 1자
    const line = [...lines[dropIndex]];
    if (room >= 6) {
      const cut = lines.slice();
      cut[dropIndex] = `${line.slice(0, room - 1).join('')}…`;
      if (fit(cut)) return cut.filter((l) => l != null).join('\n');
    }
    const without = lines.slice();
    without[dropIndex] = null;
    return clampText(without.filter((l) => l != null).join('\n'), max);
  }
  return clampText(lines.filter((l) => l != null).join('\n'), max);
}

const pct1 = (r) => pct(r, 1);
/** 그 오전 9시를 at에 말할 때의 이름. 밤 12시가 지났으면 '오늘'이다 */
const nineText = (nine, at) => (Number.isFinite(nine) && Number.isFinite(at) ? `${kstDateKey(nine) > kstDateKey(at) ? '내일' : '오늘'} 오전 9시` : '다음 오전 9시');

/**
 * 매수, 일부 매도, 직접 매도 알림 문구(9시 매도와 손절은 formatNoticeText)
 * @param {object} entry 로그 항목(kind 'buy'|'sell')
 * @param {{modeLabel?:string, korean?:string, max?:number}} opts
 */
export function formatTradeText(entry, { modeLabel, korean = '', max = NOTIFY_MAX_CHARS } = {}) {
  const label = modeLabel || modeLabelOf(entry);
  const who = whoOf(entry, korean) || '-';
  const trend = slotInfo(entry.slotId)?.part === 'trend';
  const deal = `가격 ${price(entry.price)} · 금액 ${krw(entry.krw)}`;
  const lines = entry.kind === 'buy'
    ? trend ? [`${label} 매수 · ${who}`, deal, '손절은 없어요 · 매일 오전 9시에 팔지 정해요'] : [`${label} ${entry.buy === 'now' ? BUY_NOW_REASON : `매수${entry.buy ? `(${BUY_REASON})` : ''}`} · ${who}`, deal, `손절가 ${price(entry.stopLine)} · ${nineText(entry.sellAt, entry.at)}에 팔지 정해요`]
    : [`${label} ${sellName(entry.sell)}${entry.part ? '(일부)' : ''} · ${who}`, deal, `${signedKrw(entry.pnl)}(${pct1(entry.pnlPct)})`, entry.part ? '나머지도 계속 팔아요' : null];
  return joinWithin([...lines, kstStamp(entry.at || Date.now())], -1, max);
}

/**
 * 9시 매도·손절·하루 더·매도 실패·돈 부족·시계 차이 알림 문구(bot.js·bot-manager.js notice). 모르는 종류면 ''
 * @param {object} e 로그 항목 { notice, market, trade, pnl, pnlPct, msg, at }
 */
export function formatNoticeText(e, { modeLabel, korean = '', max = NOTIFY_MAX_CHARS } = {}) {
  const label = modeLabel || modeLabelOf(e);
  const who = whoOf(e, korean) || '-';
  const sold = `${signedKrw(Math.round(e.pnl))}(${pct1(e.pnlPct)})`;
  const body = {
    day: () => [`9시 매도 · ${who}`, sold, ...(e.why ? [e.why] : [])],
    keep: () => [`하루 더 들고 가요 · ${who}`, sold, `손절가 ${price(e.stopLine)} · ${nineText(e.reviewAt, e.at)}에 다시 정해요`],
    trend: () => [`추세 정리 · ${who}`, sold, ...(TREND_WHY[e.exitWhy] ? [TREND_WHY[e.exitWhy]] : [])],
    stop: () => [`손절 · ${who}`, sold, '오늘은 다시 사지 않아요'],
    'sell-fail': () => [`⚠ ${who}`, e.lost ? '서버 장부에 기록이 없어 팔지 못했어요 · 업비트 앱에서 수량을 확인하고 직접 파세요' : '팔지 못했어요 · 다시 시도하고 있어요'],
    poor: () => [`돈이 모자라 사지 않았어요 · ${who}`, e.msg],
    'bar-late': () => [`오전 9시 판단을 못 했어요 · ${who}`, '계속 다시 받아요 · 그동안 사고팔지 않아요'],
    'buy-missed': () => [`9시 30분까지 사지 못했어요 · ${who}`, '다음 오전 9시에 다시 봐요'],
    split: () => [`반반 맞추기 · ${e.moved > 0 ? '단타 몫 → 추세 몫' : '추세 몫 → 단타 몫'} ${krw(Math.abs(e.moved))}`],
    cash: () => [e.msg],
    short: () => [`⚠ 업비트 수량이 기록보다 적어요 · ${who}`, '어느 몫에서 뺄지 골라 주세요 · 고를 때까지 덜 팔릴 수 있어요'],
    clock: () => ['기기 시계가 업비트와 달라요', '새 매수를 멈췄어요 · 파는 것은 계속해요']
  }[e.notice];
  if (!body) return '';
  const [title, ...rest] = body();
  return joinWithin([`${label} ${title}`, ...rest, kstStamp(e.at || Date.now())], rest.length, max);
}

/** 매매마다 하나(매도 실패는 매매가 끝나거나 하루 더로 정할 때까지 한 번), 하루 더·돈 부족·시계·추세 판단과 매수 놓침은 하루에 하나, 입출금과 코인 모자람은 일어날 때마다 하나 */
export function noticeId(e) {
  const day = dayOf(e.at || 0);
  const daily = ['poor', 'bar-late', 'buy-missed'].includes(e.notice);
  const each = ['cash', 'short'].includes(e.notice);
  const key = each ? Math.round(e.at || 0) : e.notice === 'sell-fail' ? [e.trade, ...(e.kept ? [e.kept] : [])].join(':') : e.notice === 'keep' ? `${e.trade}:${day}` : e.trade && !daily ? `${e.trade}:${Math.round(e.at || 0)}` : day;
  return [e.mode || 'x', e.slotId || '', e.market || '', e.notice, key].join(':').replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 100);
}

/** 봇 오류·신규 매수 중단 알림 문구 */
export function formatAlertText(entry, { modeLabel, korean = '', kind = 'error', max = NOTIFY_MAX_CHARS } = {}) {
  const label = modeLabel || modeLabelOf(entry);
  const msg = String(entry.msg || entry.reason || '');
  if (kind === 'halt' || kind === 'haltAll') {
    return joinWithin([`${label} ${kind === 'halt' ? '⏸ 신규 매수 중단' : '⛔ 새 매수를 멈췄어요 · 파는 것은 계속해요'} · ${[...msg].slice(0, 120).join('')}`, kstStamp(entry.at || Date.now())], -1, max);
  }
  const who = whoOf(entry, korean);
  return joinWithin([
    `${label} ⚠ 봇 오류${who ? ` · ${who}` : ''}`,
    [...msg].slice(0, 120).join(''),
    kstStamp(entry.at || Date.now())
  ], 1, max);
}

/** 같은 체결은 같은 id(재시도·탭 2개 중복 방지). 서버 형식 ^[A-Za-z0-9_.:-]{1,100}$ */
export function notifyId(entry) {
  const parts = [entry.mode || 'x', entry.slotId || '', entry.market || '', entry.kind || '', Math.round(entry.at || 0), entry.qty != null ? Number(entry.qty).toFixed(8) : ''];
  const id = parts.join(':').replace(/[^A-Za-z0-9_.:-]/g, '_');
  return id.length > 100 ? id.slice(0, 100) : id;
}

/** 하루 요약을 보낼 시각(KST). 하루 봉 판단(9시)이 끝난 뒤, 정오를 넘기면 그날은 보내지 않는다 */
export const DAILY_FROM_MIN = 9 * 60 + 10;
export const DAILY_UNTIL_MIN = 12 * 60;

export function dailyWindow(ms) {
  const d = new Date(ms + 9 * 3600 * 1000);
  const m = d.getUTCHours() * 60 + d.getUTCMinutes();
  return m >= DAILY_FROM_MIN && m < DAILY_UNTIL_MIN;
}

/**
 * 아침 요약 문구. report는 server/report.js buildReport 결과
 * 단타는 어제 결과와 오늘 살 수 있는 날인지, 추세는 오늘 9시 판단의 결과를 한 줄씩 적는다
 */
export function formatDailyText(report, { korean = {}, now = Date.now(), max = 190 } = {}) {
  const today = dayOf(now);
  const label = modeLabelOf({ mode: report.mode, dryRun: report.dryRun });
  const rows = report.markets || [];
  const stopped = rows.filter((r) => !r.running).length;
  const warn = report.total?.stoppedByMaxLoss
    ? '⛔ 손실 한도에 닿아 새 매수를 멈췄어요'
    : stopped === rows.length ? '⚠ 봇이 모두 멈춰 있어요' : stopped ? `⚠ ${stopped}${rows.some((r) => r.part) ? '개가' : '종목이'} 멈춰 있어요` : rows.some((r) => r.sell_only) ? '⚠ 파는 것만 해요 · 다시 사려면 [시작]' : '';
  const nameOf = (r, short) => [PART_NAMES[r.part], [...((!short && korean[r.market]) || coinOf(r.market))].slice(0, 10).join('')].filter(Boolean).join(' ');
  const pnlOf = (sales) => signedKrw(sales.reduce((a, t) => a + (t.pnl || 0), 0));
  const salesOf = (r) => (report.trades || []).filter((t) => t.market === r.market && (!r.part || t.part === r.part) && t.side === 'sell');
  const holdPct = (r) => pct1(r.holding.pnlPct == null ? null : r.holding.pnlPct / 100);
  const trendRow = (r) => {
    const sold = salesOf(r).filter((t) => dayOf(Date.parse(t.at)) === today);
    const { act, why, at } = r.day || {};
    const fresh = Number.isFinite(Date.parse(at)) && dayOf(Date.parse(at)) === today;
    const now9 = r.holding
      ? !fresh ? '9시 판단 전' : act === 'sell' ? '파는 중' : r.holding.days > 1 ? '' : '오늘 삼'
      : !fresh ? '9시 판단 전' : act === 'buy' ? '사는 중' : why === 'late' ? '오늘 못 삼' : '오늘 안 삼';
    const have = r.holding ? `${r.holding.days}일째 ${holdPct(r)}` : sold.length ? `정리 ${pnlOf(sold)}` : '현금';
    return [have, !r.running ? '정지' : r.sell_only ? '파는 것만' : now9].filter(Boolean).join(' · ');
  };
  const swingRow = (r) => {
    // 9시 매도는 새 날에 팔리지만 앞날의 매매다. 어제 9시에 판 것(그제 매매)과 오늘 손절한 것은 넣지 않는다
    const dayOfSale = (t) => dayOf(Date.parse(t.at)) - (t.sell === 'day' ? DAY_MS : 0);
    const sales = salesOf(r).filter((t) => dayOfSale(t) === today - DAY_MS);
    const last = sales.length ? `어제 ${pnlOf(sales)}` : !r.holding ? '어제 안 삼' : r.holding.kept ? `${r.holding.days}일째 보유 ${holdPct(r)}` : '보유 중';
    const plan = { ready: `목표가 ${price(r.day?.target)}`, rest: '오늘 쉬는 날', passed: '오늘 안 삼(목표가 지나감)', done: '오늘 끝' }[r.day?.status] || '오늘 확인 중';
    const kept = r.holding?.kept ? '하루 더 들고 가요' : '';
    return `${last} · ${!r.running ? '정지' : [kept, r.sell_only ? '파는 것만' : kept ? '' : plan].filter(Boolean).join(' · ')}`;
  };
  const texts = rows.map((r) => (r.part === 'trend' ? trendRow : swingRow)(r));
  const tail = [`실현 손익 ${signedKrw(report.total?.realized || 0)}`, kstStamp(now)];
  const make = (n, short) => {
    const more = n < rows.length ? [`외 ${rows.length - n}${rows.some((r) => r.part) ? '개' : '종목'}`] : [];
    return [`${label} ☀ 아침 요약`, ...(warn ? [warn] : []), ...rows.slice(0, n).map((r, i) => `${nameOf(r, short)} ${texts[i]}`), ...more, ...tail].join('\n');
  };
  // 넘치면 먼저 이름을 코인 기호로 줄이고, 그래도 넘치면 뒤에서부터 뺀다
  for (const [n, short] of [[rows.length, false], ...Array.from({ length: rows.length + 1 }, (_, i) => [rows.length - i, true])]) {
    const text = make(n, short);
    if ([...text].length <= max) return text;
  }
  return clampText(`${label} ☀ 아침 요약 ${warn}`, max);
}
