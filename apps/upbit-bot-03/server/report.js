// 수익률 점검용 하루 요약(spec 11장): data/report/report-YYYY-MM-DD.json과 latest.json
// 정한 항목만 골라 담는다. 키·토큰·계정·주소·IP와 오류 문장(그런 값이 섞일 수 있음)은 넣지 않는다
import fs from 'node:fs';
import path from 'node:path';
import { reinvestGain, cycleProgress, cutTime, stopState, trailState, ruleOf, CYCLE_RULE, BREAKOUT_RULE } from '../lib/strategies.js';
import { activeParams, budgetModeOf } from '../lib/slots.js';
import { kstDateKey, KST_OFFSET_MS } from '../lib/candles.js';

export const REPORT_HOUR_KST = 6;
export const REPORT_KEEP = 60;
const TRADE_DAYS = 8;
const NAME_RE = /^report-\d{4}-\d{2}-\d{2}\.json$/;

const num = (v, digits = 0) => (Number.isFinite(v) ? Number(v.toFixed(digits)) : null);
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms + KST_OFFSET_MS).toISOString().replace('Z', '+09:00') : null);
const reasonOf = (msg) => (String(msg || '').match(/\(([^()]*(?:\([^()]*\)[^()]*)*)\)\s*$/) || [])[1] || '';

/** @returns 요약 객체(순수 함수) */
export function buildReport({ mode, version = '', dryRun = false, now, slots = [], states = {}, prices = {}, account = {}, maxLossPct = null, logs = [], balance = null, caps = {} }) {
  const rows = slots.map((s) => {
    const st = states[s.id] || {};
    const pos = st.position || null;
    const price = prices[s.market] > 0 ? prices[s.market] : null;
    const total = budgetModeOf(s, mode) === 'total';
    // 총자산으로 자동: 도는 사이클에 고정된 돈, 비어 있으면 지금 총자산으로 계산한 예상(모르면 null)
    const p = total ? activeParams(s, st, { mode, slots, states, balance, prices, ...caps }) : s.params?.[s.strategyId] || {};
    const c = st.cycle || null;
    const g = pos && p.budgetKrw ? cycleProgress({ position: pos, cycle: c, params: p }) : null;
    const rule = ruleOf(pos, c);
    const stop = stopState({ position: pos, cycle: c, stopPct: p.stopPct, price: price || 0 });
    const t = trailState({ position: pos, cycle: c, trailPct: p.trailPct, price: price || 0 });
    return {
      market: s.market,
      running: !!st.running,
      buys_blocked: !!st.buyBlock,
      stopped_by_error: !st.running && !!st.error,
      strategy: s.strategyId,
      budgetMode: total ? 'total' : 'fixed',
      params: { budgetKrw: p.known === false ? null : total ? num(p.budgetKrw) : p.budgetKrw, ...(rule === CYCLE_RULE ? { stopPct: p.stopPct } : rule === BREAKOUT_RULE ? { trailPct: p.trailPct } : { splits: p.splits, takePct: p.takePct, dropPct: p.dropPct, maDays: p.maDays }) },
      // rule: pullback(눌림목) | breakout(신고가 돌파) | double(2배 물타기) | ''(더 옛 규칙), stopLine: 손절선, high·trailLine: 신고가 돌파 보유분의 고점과 매도선. round/steps/splits/legacy/cutAt은 옛 규칙 보유분용
      cycle: { no: c?.no || 1, rule, stopLine: num(stop?.line, 8), high: num(t?.high, 8), trailLine: num(t?.line, 8), round: g?.round || 0, steps: g?.steps || 0, splits: g?.splits || 1, legacy: !!g?.legacy, cutAt: iso(cutTime(pos, c)), spent: num(g?.spent || 0), left: g ? num(g.left) : null },
      signal: st.signal ? { on: !!st.signal.on, since: iso(st.signal.since) } : null, // 이탈 신호(하루 봉 기준)
      reinvested: s.reinvest && !total ? num(reinvestGain(st.reinvest, s.market, p)) : null, // 번 돈 다시 투자: 쓸 돈에 더한 손익(껐으면 null)
      price,
      holding: pos ? {
        qty: num(pos.qty, 8), cost: num(pos.cost), buys: pos.buys || 1, since: iso(pos.enteredAt), dryRun: !!pos.dryRun
      } : null,
      realized: num(st.realizedPnl || 0),
      unrealized: pos ? (price ? num(pos.qty * price - pos.cost) : null) : 0
    };
  });
  const trades = logs
    .filter((e) => (e.kind === 'buy' || e.kind === 'sell') && now - e.at <= TRADE_DAYS * 86400000)
    .map((e) => ({
      at: iso(e.at), market: e.market, side: e.kind, price: num(e.price, 8), qty: num(e.qty, 8), krw: num(e.krw), fee: num(e.fee, 2),
      ...(e.kind === 'sell' ? { pnl: num(e.pnl), pnlPct: num((e.pnlPct || 0) * 100, 2) } : {}),
      reason: reasonOf(e.msg), manual: !!e.manual, dryRun: !!e.dryRun
    }));
  const budget = rows.reduce((a, r) => a + (r.params.budgetKrw || 0), 0);
  const unrealized = rows.reduce((a, r) => a + (r.unrealized || 0), 0);
  const realized = num(account.perf?.realized || 0);
  return {
    app: 'upbit-bot-03',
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
