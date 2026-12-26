// v2.4 카카오톡 매매 알림 문구(순수 함수). 카카오 텍스트 템플릿 한도 200자 이내를 보장한다
// 값은 로그 항목(price, qty, krw, fee, pnl, pnlPct, manual, avgPrice, dryRun, at, market, msg)에서만 가져온다
import { formatKst } from './candles.js';
import { CUT_MS, CYCLE_RULE, isOneShot } from './strategies.js';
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

function qty(q) {
  if (!Number.isFinite(q)) return '-';
  return nf(8).format(q);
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

/** '오후 3:15' */
export function kstTime(ms) {
  const [h, m] = formatKst(ms, 'hm').split(':');
  return `${h < 12 ? '오전' : '오후'} ${h % 12 || 12}:${m}`;
}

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

// 로그 문구 "[DRY-RUN] 매수 체결 (사유)"에서 괄호 안 사유를 꺼낸다
function reasonOf(msg) {
  const m = String(msg || '').replace(/^\[DRY-RUN\]\s*/, '').match(/\((.*)\)\s*$/s);
  return m ? m[1].trim() : '';
}

function buyTitle(entry) {
  const msg = String(entry.msg || '');
  if (entry.manual) {
    const n = msg.match(/(\d+)회째/);
    if (/추가/.test(msg)) return `▲추가 매수${n ? `(${n[1]}회째)` : ''}`;
    return '▲수동 매수';
  }
  return '▲매수 체결';
}

/**
 * 매수·매도 체결 알림 문구
 * @param {object} entry 로그 항목(kind 'buy'|'sell')
 * @param {{modeLabel?:string, korean?:string, max?:number}} opts
 */
export function formatTradeText(entry, { modeLabel, korean = '', max = NOTIFY_MAX_CHARS } = {}) {
  const label = modeLabel || modeLabelOf(entry);
  const coin = coinOf(entry.market);
  const isBuy = entry.kind === 'buy';
  const title = `${label} ${isBuy ? buyTitle(entry) : '▼매도 체결'} · ${assetLabel(entry.market, korean) || '-'}`;
  const reason = entry.manual && isBuy ? '' : reasonOf(entry.msg);
  const fee = Number.isFinite(entry.fee) && entry.fee > 0 ? ` (수수료 ${krw(entry.fee)})` : '';
  const lines = [
    title,
    `가격 ${price(entry.price)}`,
    `수량 ${qty(entry.qty)} ${coin}`.trim(),
    `금액 ${krw(entry.krw)}${fee}`,
    !isBuy && Number.isFinite(entry.pnl) ? `손익 ${signedKrw(entry.pnl)} (${pct(entry.pnlPct)})` : null,
    reason ? `사유 ${reason}` : null,
    kstStamp(entry.at || Date.now())
  ];
  return joinWithin(lines, 5, max);
}

const pct1 = (r) => pct(r, 1);

/**
 * 이탈 신호 해제, 손절·이탈 매도와 그 실패, 옛 규칙 보유분의 고점 대비 매도·시간 손절·익절·쓸 돈 소진 알림 문구(bot.js notice). 보내지 않는 종류('signal-on': 매도 결과만 보낸다)와 모르는 종류면 ''
 * @param {object} e 로그 항목 { notice, market, cycle, rule, stopPct, trailPct, high, round, steps, legacy, done, cutAt, ma, maDays, close, day, held, pnl, pnlPct, halted, at }
 */
export function formatNoticeText(e, { modeLabel, korean = '', max = NOTIFY_MAX_CHARS } = {}) {
  const label = modeLabel || modeLabelOf(e);
  const who = assetLabel(e.market, korean) || '-';
  const oneShot = isOneShot(e.rule);
  const round = oneShot ? '보유 중' : e.legacy ? '옛 규칙 보유분' : `${e.round}/${e.steps}단계`;
  const sold = `${signedKrw(Math.round(e.pnl))}(${pct1(e.pnlPct)}) · ${e.cycle}번째 사이클 끝`;
  const levels = `종가 ${price(e.close)} · ${e.maDays}일 평균 ${price(e.ma)}`;
  const mine = e.held ? `${round}${Number.isFinite(e.pnlPct) ? ` · 손익 ${pct1(e.pnlPct)}` : ''}` : '보유 없음';
  const body = {
    'signal-off': () => [`이탈 신호 해제 · ${who}`, levels, mine, e.halted ? '손실 한도에 닿아 새 매수는 아직 멈춰 있어요' : e.held && oneShot ? (e.rule === CYCLE_RULE ? `산 가격에서 ${e.stopPct}% 내려오면 팔아요` : `고점에서 ${e.trailPct}% 내려오면 팔아요`) : e.held && (e.done || e.legacy) ? '익절을 기다려요' : '다시 사기 시작해요'],
    stop: () => [`손절 · ${who}`, sold, `산 가격에서 ${e.stopPct}% 내려와 모두 팔았어요`, e.halted ? '손실 한도에 닿아 새 매수는 멈춰 있어요' : '다시 눌렸다 1일 평균을 넘으면 사요'],
    'stop-fail': () => [`⚠ 손절 실패 · ${who}`, `손익 ${pct1(e.pnlPct)}`, '다시 시도하고 있어요. 앱에서 확인하세요'],
    trail: () => [`고점 대비 매도 · ${who}`, sold, `고점 ${price(e.high)}에서 ${e.trailPct}% 내려와 모두 팔았어요`, e.halted ? '손실 한도에 닿아 새 매수는 멈춰 있어요' : '눌렸다 1일 평균을 넘으면 다시 사요'],
    'trail-fail': () => [`⚠ 고점 대비 매도 실패 · ${who}`, `손익 ${pct1(e.pnlPct)}`, '다시 시도하고 있어요. 앱에서 확인하세요'],
    exit: () => [`이탈 매도 · ${who}`, sold, e.halted ? '손실 한도에 닿아 새 매수는 멈춰 있어요' : '평균 위로 돌아오면 다시 사요'],
    'exit-fail': () => [`⚠ 이탈 매도 실패 · ${who}`, `손익 ${pct1(e.pnlPct)}`, '다시 시도하고 있어요. 앱에서 확인하세요'],
    cut: () => [`시간 손절 · ${who}`, sold, `돈을 다 쓰고 ${CUT_MS / 60000}분 안에 익절하지 못해 모두 팔았어요`, e.halted ? '손실 한도에 닿아 새 매수는 멈춰 있어요' : '평균 위면 새로 시작해요'],
    'cut-fail': () => [`⚠ 시간 손절 실패 · ${who}`, `손익 ${pct1(e.pnlPct)}`, '다시 시도하고 있어요. 앱에서 확인하세요'],
    'take-profit': () => [`익절 · ${who}`, sold],
    'splits-done': () => [`${round} 쓸 돈을 다 썼어요 · ${who}`, `${kstTime(e.cutAt)}까지 못 팔면 손해여도 모두 팔아요`]
  }[e.notice];
  if (!body) return '';
  const [title, ...rest] = body();
  return joinWithin([`${label} ${title}`, ...rest, kstStamp(e.at || Date.now())], -1, max);
}

/** 신호는 종류별로 하루 봉마다 하나, 매도·쓸 돈 소진은 사이클마다 하나 */
export function noticeId(e) {
  const key = String(e.notice).startsWith('signal') ? e.day : `${e.cycle}:${Math.round(e.at || 0)}`;
  return [e.mode || 'x', e.slotId || '', e.market || '', e.notice, key].join(':').replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 100);
}

/** 봇 오류·신규 매수 중단 알림 문구 */
export function formatAlertText(entry, { modeLabel, korean = '', kind = 'error', max = NOTIFY_MAX_CHARS } = {}) {
  const label = modeLabel || modeLabelOf(entry);
  const msg = String(entry.msg || entry.reason || '');
  if (kind === 'halt' || kind === 'haltAll') {
    return joinWithin([`${label} ${kind === 'halt' ? '⏸ 신규 매수 중단' : '⛔ 새 매수를 멈췄어요 · 매도는 계속해요'} · ${[...msg].slice(0, 120).join('')}`, kstStamp(entry.at || Date.now())], -1, max);
  }
  const who = assetLabel(entry.market, korean);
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
 * 종목마다 이탈 신호, 보유(옛 규칙은 단계), 손익, 어제(오전 9시~오늘 9시) 산 횟수를 적는다. 길면 뒤쪽 종목부터 "외 n종목"으로 줄인다
 */
export function formatDailyText(report, { korean = {}, now = Date.now(), max = 190 } = {}) {
  const day = 86400000;
  const nineAm = Math.floor(now / day) * day; // KST 09:00 = UTC 00:00
  const label = modeLabelOf({ mode: report.mode, dryRun: report.dryRun });
  const rows = report.markets || [];
  const stopped = rows.filter((r) => !r.running).length;
  const warn = report.total?.stoppedByMaxLoss
    ? '⛔ 손실 한도에 닿아 새 매수를 멈췄어요'
    : !rows.length ? '⚠ 등록한 종목이 없어요' : stopped === rows.length ? '⚠ 봇이 모두 멈춰 있어요' : stopped ? `⚠ ${stopped}종목이 멈춰 있어요` : '';
  const body = rows.map((r) => {
    const trades = (report.trades || []).filter((t) => t.market === r.market).map((t) => ({ side: t.side, at: Date.parse(t.at) }));
    const sold = trades.some((t) => t.side === 'sell' && t.at >= nineAm);
    const bought = trades.filter((t) => t.side === 'buy' && t.at >= nineAm - day && t.at < nineAm).length;
    const h = r.holding;
    const gain = !h ? '' : r.unrealized == null ? '시세 없음' : `${pct(h.cost > 0 ? r.unrealized / h.cost : null)}(${signedKrw(r.unrealized)})`;
    return [
      [...(korean[r.market] || coinOf(r.market))].slice(0, 10).join(''),
      r.running ? '' : '⏸정지',
      r.signal?.on ? '⚠이탈' : '',
      !h ? '보유 없음' : isOneShot(r.cycle?.rule) ? '보유 중' : r.cycle?.legacy ? '옛 규칙' : `${r.cycle?.round ?? 0}/${r.cycle?.steps ?? 0}단계`,
      gain,
      sold ? '오늘 매도' : '',
      `어제 ${bought}번 삼`
    ].filter(Boolean).join(' ');
  });
  const tail = [`실현 손익 ${signedKrw(report.total?.realized || 0)}`, kstStamp(now)];
  for (let n = body.length; n >= 0; n -= 1) {
    const more = n < body.length ? [`외 ${body.length - n}종목`] : [];
    const text = [`${label} ☀ 아침 요약`, ...(warn ? [warn] : []), ...body.slice(0, n), ...more, ...tail].join('\n');
    if ([...text].length <= max) return text;
  }
  return clampText(`${label} ☀ 아침 요약 ${warn}`, max);
}
