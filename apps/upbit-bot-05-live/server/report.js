// 수익률 점검용 하루 요약(spec 11장): data/report/report-YYYY-MM-DD.json과 latest.json
// 정한 항목만 골라 담는다. 키·토큰·계정·주소·IP와 오류 문장(그런 값이 섞일 수 있음)은 넣지 않는다
import fs from 'node:fs';
import path from 'node:path';
import { STRATEGY, dayView } from '../lib/strategies.js';
import { partOf, slotInfo } from '../lib/slots.js';
import { kstDateKey, KST_OFFSET_MS } from '../lib/candles.js';

export const REPORT_HOUR_KST = 6;
export const REPORT_KEEP = 60;
const TRADE_DAYS = 8;
const NAME_RE = /^report-\d{4}-\d{2}-\d{2}\.json$/;

const num = (v, digits = 0) => (Number.isFinite(v) ? Number(v.toFixed(digits)) : null);
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms + KST_OFFSET_MS).toISOString().replace('Z', '+09:00') : null);
const reasonOf = (msg) => (String(msg || '').match(/\(([^()]*(?:\([^()]*\)[^()]*)*)\)\s*$/) || [])[1] || '';

/**
 * @param {object} o price: 종목의 마지막 시세를 주는 함수, plans: { 종목ID: bot-manager.js planView 결과 }
 * @returns 요약 객체(순수 함수)
 */
export function buildReport({ mode, version = '', dryRun = false, now, slots = [], states = {}, price: priceOf = () => 0, plans = {}, account = {}, maxLossPct = null, logs = [] }) {
  const rows = slots.map((s) => {
    const st = states[s.id] || {};
    const pos = st.position || null;
    const price = priceOf(s.market) || null;
    const v = dayView({ day: st.day, position: pos, now, price: price || 0 });
    const part = slotInfo(s.id)?.part || 'swing';
    const t = part === 'trend' ? st.trend || {} : null;
    return {
      id: s.id,
      part,
      market: s.market,
      running: !!st.running,
      sell_only: !!st.running && !!st.sellOnly, // 서버가 다시 켜진 뒤 파는 것만 함
      buys_blocked: !!st.buyBlock,
      stopped_by_error: !st.running && !!st.error,
      strategy: t ? 'trend-50-10' : STRATEGY.id,
      budget: num(plans[s.id]?.budget), // 오늘 쓸 돈. 총자산을 모르면 null
      day: t ? { at: iso(t.day || null), act: t.act || '', why: t.why || '', lock: !!t.lock, close: num(t.close, 8), ma10: num(t.m10, 8), ma50: num(t.m50, 8), high10: num(t.high10, 8) } // 오늘 9시 추세 판단
        : { at: iso(v.day || null), status: v.status, why: v.why, target: num(v.target, 8), close: num(v.close, 8), ma: num(v.ma, 8), stopLine: num(v.stopLine, 8) },
      last: st.last ? { at: iso(st.last.day), kind: st.last.kind, pnl: num(st.last.pnl), pnlPct: num(st.last.pnlPct * 100, 2) } : null,
      dust: st.dust ? num(st.dust.qty, 8) : null,
      price,
      holding: pos ? {
        qty: num(pos.qty, 8), cost: num(pos.cost), since: iso(pos.enteredAt), dryRun: !!pos.dryRun,
        days: v.days, kept: !t && v.days > 1 && !v.reviewing && !v.selling, pnlPct: v.pnlPct == null ? null : num(v.pnlPct * 100, 2) // days: 며칠째, kept: 하루 더 들고 가기로 정한 날
      } : null,
      realized: num(st.realizedPnl || 0),
      unrealized: pos ? (price ? num(pos.qty * price - pos.cost) : null) : 0
    };
  });
  const trades = logs
    .filter((e) => (e.kind === 'buy' || e.kind === 'sell') && now - e.at <= TRADE_DAYS * 86400000)
    .map((e) => ({
      at: iso(e.at), part: partOf(e.slotId), market: e.market, side: e.kind, price: num(e.price, 8), qty: num(e.qty, 8), krw: num(e.krw), fee: num(e.fee, 2),
      ...(e.kind === 'sell' ? { pnl: num(e.pnl), pnlPct: num((e.pnlPct || 0) * 100, 2) } : {}),
      ...(e.kind === 'sell' ? { sell: e.sell || '' } : {}),
      reason: reasonOf(e.msg), manual: e.sell === 'manual' || e.buy === 'now', dryRun: !!e.dryRun
    }));
  const budget = rows.reduce((a, r) => a + (r.budget || 0), 0);
  const unrealized = rows.reduce((a, r) => a + (r.unrealized || 0), 0);
  const realized = num(account.perf?.realized || 0);
  return {
    app: 'upbit-bot-05-live',
    version,
    mode,
    dryRun: mode === 'live' && !!dryRun,
    at: iso(now),
    total: {
      budget,
      realized,
      unrealized,
      pnl: realized + unrealized,
      pnlPctOfBudget: budget > 0 ? num(((realized + unrealized) / budget) * 100, 2) : null,
      maxDrawdown: num(account.perf?.maxDrawdown || 0),
      maxLossPct,
      stoppedByMaxLoss: !!account.guard?.tripped // 새 매수만 멈춤(매도는 계속)
    },
    markets: rows,
    tradeDays: TRADE_DAYS,
    trades,
    errorCount: logs.filter((e) => e.kind === 'error' && now - e.at <= 86400000).length
  };
}

/** 오늘(KST) 요약을 만들 때인지: 06시가 지났고 오늘 파일이 없으면 */
export function reportDue(dir, now) {
  if (new Date(now + KST_OFFSET_MS).getUTCHours() < REPORT_HOUR_KST) return false;
  return !fs.existsSync(path.join(dir, `report-${kstDateKey(now)}.json`));
}

function write(file, text) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function writeReport(dir, report, now) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const text = `${JSON.stringify(report, null, 2)}\n`;
  const file = path.join(dir, `report-${kstDateKey(now)}.json`);
  write(path.join(dir, 'latest.json'), text);
  write(file, text);
  const old = fs.readdirSync(dir).filter((n) => NAME_RE.test(n)).sort().slice(0, -REPORT_KEEP);
  for (const n of old) fs.rmSync(path.join(dir, n), { force: true });
  return file;
}
