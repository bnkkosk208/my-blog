// 로그 표시와, 팔고 나서도 봇이 멈추지 않는지. 가짜 시계·모의 브로커(실제 네트워크 없음)
// 실행: node --test tests/log-stop.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { logTimeText, logMarketText, logTradeParts, logsToCsv } from '../ui/views.js';
import { bench, BTC, ETH, DAY, D0, TARGET } from './helpers.js';

/** 두 종목 모두 목표가에 산 상태 */
async function holding() {
  const b = bench();
  await b.start();
  await b.tick(TARGET);
  await b.tick(TARGET, ETH);
  assert.ok(b.pos('s1') && b.pos('s2'));
  b.logs.length = 0;
  return b;
}
const stopped = (b) => b.logs.filter((l) => /정지/.test(l.msg));

test('팔고 나서도 계속 실행: 손절·9시 매도·직접 매도 뒤에도 정지 로그가 없고 wasRunning이 남으며, 다른 종목은 그대로다', async () => {
  for (const how of ['stop', 'day', 'manual']) {
    const b = await holding();
    if (how === 'stop') await b.tick(98000);
    else if (how === 'manual') assert.equal((await b.e('s1').sellPosition()).ok, true);
    else await b.go(D0 + DAY + 5000, { quiet: [ETH] });
    assert.equal(b.pos('s1'), null, how);
    assert.ok(b.pos('s2') && b.e('s2').running, how);
    assert.deepEqual([b.e('s1').running, stopped(b).length, b.saved.wasRunning], [true, 0, ['s1', 's2']], how);
  }
});

test('직접 매도: 정지 상태에서 팔면 정지 그대로다', async () => {
  const b = await holding();
  b.m.stop('s1');
  assert.equal((await b.e('s1').sellPosition()).ok, true);
  assert.deepEqual([b.pos('s1'), b.e('s1').running, b.fills('sell')[0].sell], [null, false, 'manual']);
});

test('직접 매도: 새 시세가 없거나 주문이 실패하면 까닭을 돌려주고 보유분은 그대로, 계속 실행', async () => {
  const b = await holding();
  b.now += 31000;
  const r = await b.e('s1').sellPosition();
  assert.deepEqual([r.ok, /새 시세/.test(r.error)], [false, true]);
  await b.beat(0);
  b.broker.marketSell = async () => { throw new Error('가짜 실패'); };
  const x = await b.e('s1').sellPosition();
  assert.deepEqual([x.ok, x.error], [false, '가짜 실패']);
  assert.ok(b.pos('s1'));
  assert.deepEqual([b.e('s1').running, stopped(b).length], [true, 0]);
});

test('직접 매도: 일부만 팔리면 나머지를 들고 계속 실행한다', async () => {
  const b = await holding();
  const { qty } = b.pos('s1');
  const sell = b.broker.marketSell.bind(b.broker);
  b.broker.marketSell = (market, q, ...rest) => sell(market, q / 2, ...rest);
  await b.e('s1').sellPosition();
  assert.ok(Math.abs(b.pos('s1').qty - qty / 2) < 2e-8);
  assert.deepEqual([b.e('s1').running, stopped(b).length], [true, 0]);
});

test('전 종목 청산 → 모두 정지·wasRunning 비움', async () => {
  const b = await holding();
  const r = await b.m.liquidateAll();
  assert.deepEqual(r.map((x) => x.ok), [true, true]);
  assert.deepEqual([b.m.runningCount, b.pos('s1'), b.pos('s2'), b.saved.wasRunning], [0, null, null, []]);
});

test('시작 로그: 봇 시작 · 규칙 이름', async () => {
  const b = bench();
  await b.start(['s1']);
  const start = b.logs.filter((l) => l.msg.startsWith('봇 시작'));
  assert.deepEqual(start.map((l) => [l.market, l.msg]), [[BTC, '봇 시작 · 하루 돌파']]);
});

test('로그 표시: 시각, 종목 이름, 매매 줄(없는 값은 빼고 "-" 없음)', () => {
  const now = Date.UTC(2026, 11, 18, 5, 0, 0); // KST 12-18 14:00
  assert.equal(logTimeText(Date.UTC(2026, 11, 18, 5, 15, 55), now), '14:15:55');
  assert.equal(logTimeText(Date.UTC(2026, 11, 17, 5, 15, 55), now), '12-17 14:15');

  assert.equal(logMarketText('KRW-BTC', '비트코인'), '비트코인 BTC');
  assert.equal(logMarketText('KRW-BTC', ''), 'KRW-BTC');
  assert.equal(logMarketText('', '비트코인'), '');

  const buy = logTradeParts({ kind: 'buy', market: 'KRW-BTC', price: 142711000, qty: 0.0007, krw: 100000, fee: 50 });
  assert.deepEqual(buy.parts, ['가격 142,711,000', '수량 0.0007 BTC', '금액 100,000원', '수수료 50원']);
  assert.equal(buy.pnl, null);
  const sell = logTradeParts({ kind: 'sell', market: 'KRW-BTC', price: 150000000, qty: 0.0007, krw: 105000, pnl: 1234, pnlPct: 0.012 });
  assert.deepEqual(sell.parts, ['가격 150,000,000', '수량 0.0007 BTC', '금액 105,000원']);
  assert.deepEqual(sell.pnl, { text: '+1,234원 (+1.2%)', cls: 'up' });
  assert.equal(logTradeParts({ kind: 'sell', market: 'KRW-BTC', pnl: -500, pnlPct: -0.005 }).pnl.cls, 'down');
  assert.deepEqual(logTradeParts({ kind: 'signal', price: 1 }), { parts: [], pnl: null });
  assert.ok(![...buy.parts, ...sell.parts].some((p) => p.includes('-')));

  const csv = logsToCsv([{ at: now, mode: 'paper', kind: 'info', market: 'KRW-BTC', msg: '그는 "시작"이라고, 적음' }]);
  assert.ok(csv.includes('"그는 ""시작""이라고, 적음"'));
});
