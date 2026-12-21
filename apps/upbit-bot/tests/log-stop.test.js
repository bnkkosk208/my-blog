// v2.3 로그 탭 표시 정리 · 매도 체결 후 봇 정지(build-simplify-2) 테스트. 가짜 시계·모의 브로커(실제 네트워크 없음)
// 실행: node --test tests/log-stop.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PaperBroker } from '../lib/brokers.js';
import { BotManager } from '../lib/bot-manager.js';
import { BotEngine, paramsText } from '../lib/bot.js';
import { defaultSettings2, defaultSlot } from '../lib/slots.js';
import { logMsgText, logTimeText, logMarketText, logTradeParts, logsToCsv } from '../ui/views.js';

const H = 3600 * 1000;
const D = 24 * H;
const T0 = Date.UTC(2026, 10, 9); // KST 09:00
const STOP_MSG = '매도 완료 — 봇 정지';

function dipCandles(prevClose, now) {
  const day = Math.floor(now / D) * D;
  return [{ t: day - D, o: prevClose, h: prevClose, l: prevClose, c: prevClose, v: 1 }, { t: day, o: prevClose, h: prevClose, l: prevClose, c: prevClose, v: 1 }];
}

function fixture({ broker } = {}) {
  let now = T0 + D + 3 * H;
  const markets = ['KRW-BTC', 'KRW-ETH'];
  const prevClose = 100000000;
  const prices = Object.fromEntries(markets.map((m) => [m, prevClose]));
  const acc = { krw: 1000000, coins: { BTC: { qty: 0.001, avgPrice: 100000000 }, ETH: { qty: 0.001, avgPrice: 100000000 } }, initialKrw: 1000000, createdAt: T0 };
  const b = broker ? broker(acc, prices, () => now) : new PaperBroker({ load: () => acc, getPrice: (m) => prices[m], now: () => now });
  const settings = defaultSettings2();
  settings.slots = markets.map((m, i) => defaultSlot(`s${i + 1}`, m));
  let saved = null;
  const logs = [];
  const manager = new BotManager({
    mode: 'paper', broker: b, getCandles: async () => dipCandles(prevClose, now), getPrice: (m) => prices[m], now: () => now,
    load: () => saved, save: (d) => { saved = d; }, getAccountSettings: () => settings.account, saveDebounceMs: 0
  });
  manager.addEventListener('log', (e) => logs.push(e.detail));
  manager.sync(settings.slots);
  const pos = (m) => ({ market: m, qty: 0.001, avgPrice: 100000000, enteredAt: now, cost: 100050 });
  return {
    manager, settings, logs, prices, acc, pos,
    get saved() { return saved; },
    e: (id) => manager.get(id),
    advance: (ms) => { now += ms; }
  };
}

async function holdingBoth(fx) {
  await fx.manager.startAll(['s1', 's2']);
  fx.e('s1').state.position = fx.pos('KRW-BTC');
  fx.e('s2').state.position = fx.pos('KRW-ETH');
  fx.advance(2000);
}

const stopLogs = (fx, id) => fx.logs.filter((l) => l.msg === STOP_MSG && (!id || l.slotId === id));

test('매도 후 정지: 전략 익절 → running=false, 정지 로그 1건(info), 다른 종목은 계속, wasRunning에서 빠짐', async () => {
  const fx = fixture();
  await holdingBoth(fx);
  fx.prices['KRW-BTC'] = 106000000; // 기본 익절 5%
  await fx.e('s1').evaluate('price');
  assert.equal(fx.e('s1').state.position, null);
  assert.equal(fx.e('s1').running, false);
  assert.equal(fx.e('s1').status, 'stopped');
  const st = stopLogs(fx, 's1');
  assert.equal(st.length, 1);
  assert.equal(st[0].kind, 'info');
  // 매도 체결 로그 다음에 정지 로그
  const iSell = fx.logs.findIndex((l) => l.kind === 'sell' && l.slotId === 's1');
  assert.ok(iSell >= 0 && fx.logs.indexOf(st[0]) > iSell);
  assert.equal(fx.e('s2').running, true);
  assert.deepEqual(fx.manager.snapshot().wasRunning, ['s2']);
  assert.deepEqual(fx.saved.wasRunning, ['s2'], '저장값에도 반영');
  // 이후 가격이 다시 매수가격선 아래로 가도 매수하지 않음(정지)
  fx.prices['KRW-BTC'] = 80000000;
  fx.advance(2000);
  await fx.e('s1').evaluate('price');
  assert.equal(fx.e('s1').state.position, null);
});

test('매도 후 정지: 전략 손절·안전장치 손절', async () => {
  const fx = fixture();
  await holdingBoth(fx);
  fx.prices['KRW-BTC'] = 69000000; // 기본 손절 30%
  await fx.e('s1').evaluate('price');
  assert.equal(fx.e('s1').running, false);
  assert.equal(stopLogs(fx, 's1').length, 1);

  const fx2 = fixture();
  fx2.settings.slots[0].safety.stopLoss = { on: true, pct: 3 };
  fx2.manager.sync(fx2.settings.slots);
  await fx2.manager.startAll(['s1']);
  fx2.e('s1').state.position = fx2.pos('KRW-BTC');
  fx2.prices['KRW-BTC'] = 96000000;
  fx2.advance(2000);
  await fx2.e('s1').evaluate('price');
  assert.equal(fx2.e('s1').state.position, null);
  assert.ok(fx2.logs.some((l) => l.kind === 'signal' && l.msg.startsWith('손절(')), '안전장치 손절');
  assert.equal(fx2.e('s1').running, false);
  assert.equal(stopLogs(fx2, 's1').length, 1);
});

test('매도 후 정지: 수동 "보유분 시장가 매도"(실행 중) → 정지, 정지 상태에서 수동 매도는 정지 로그 없음', async () => {
  const fx = fixture();
  await holdingBoth(fx);
  await fx.e('s1').sellPosition();
  assert.equal(fx.e('s1').state.position, null);
  assert.equal(fx.e('s1').running, false);
  assert.equal(stopLogs(fx, 's1').length, 1);
  fx.manager.stop('s2');
  await fx.e('s2').sellPosition();
  assert.equal(fx.e('s2').state.position, null);
  assert.equal(stopLogs(fx, 's2').length, 0);
});

test('매도 후 정지: 현재가 없어 매도 보류면 계속 실행', async () => {
  const fx = fixture();
  await holdingBoth(fx);
  fx.prices['KRW-BTC'] = undefined;
  await fx.e('s1').sellPosition();
  assert.ok(fx.e('s1').state.position);
  assert.equal(fx.e('s1').running, true);
  assert.equal(stopLogs(fx).length, 0);
  assert.ok(fx.logs.some((l) => l.kind === 'warn' && l.msg.includes('매도를 보류')));
});

test('매도 후 정지: 일부만 체결되어 포지션이 남으면 계속 실행', async () => {
  const fx = fixture({
    broker: (acc, prices, now) => {
      const b = new PaperBroker({ load: () => acc, getPrice: (m) => prices[m], now });
      const sell = b.marketSell.bind(b);
      b.marketSell = (market, qty, ...rest) => sell(market, qty / 2, ...rest);
      return b;
    }
  });
  await holdingBoth(fx);
  await fx.e('s1').sellPosition();
  assert.ok(fx.e('s1').state.position);
  assert.equal(fx.e('s1').state.position.qty, 0.0005);
  assert.equal(fx.e('s1').running, true);
  assert.equal(stopLogs(fx).length, 0);
});

test('매도 후 정지: 주문 실패면 정지 로그 없음(포지션 유지)', async () => {
  const fx = fixture({
    broker: (acc, prices, now) => {
      const b = new PaperBroker({ load: () => acc, getPrice: (m) => prices[m], now });
      b.marketSell = async () => { throw new Error('가짜 실패'); };
      return b;
    }
  });
  await holdingBoth(fx);
  await fx.e('s1').sellPosition();
  assert.ok(fx.e('s1').state.position);
  assert.equal(stopLogs(fx).length, 0);
});

test('매도 후 정지: 전 종목 청산 → 전 슬롯 정지·wasRunning 비움', async () => {
  const fx = fixture();
  await holdingBoth(fx);
  const r = await fx.manager.liquidateAll();
  assert.deepEqual(r.map((x) => x.ok), [true, true]);
  assert.equal(fx.manager.runningCount, 0);
  assert.deepEqual(fx.saved.wasRunning, []);
});

test('시작 로그는 JSON 대신 문장: 봇 시작 · 조정 매수 · 하락 10% · 익절 5% · 손절 30% · 기준 어제 종가(v2.9)', async () => {
  const fx = fixture();
  await fx.manager.startAll(['s1']);
  const start = fx.logs.find((l) => l.msg.startsWith('봇 시작'));
  assert.equal(start.msg, '봇 시작 · 조정 매수 · 하락 10% · 익절 5% · 손절 30% · 기준 어제 종가');
  assert.equal(paramsText({ dropPct: 1, risePct: 2, stopPct: 2 }), '하락 1% · 익절 2% · 손절 2%');
  assert.equal(paramsText({}), '');
});

test('로그 표시: 옛 JSON msg 변환(저장값 그대로), 시각, 종목 이름, 매매 줄(없는 값은 빼고 "-" 없음)', () => {
  const old = '봇 시작 · 조정 매수 · {"dropPct":1,"risePct":2,"stopPct":2}';
  assert.equal(logMsgText(old), '봇 시작 · 조정 매수 · 하락 1% · 익절 2% · 손절 2%');
  assert.equal(logMsgText('봇 시작 · 변동성 돌파 · {"k":0.5,"maFilter":true}'), '봇 시작 · 변동성 돌파 · k 0.5 · maFilter true');
  assert.equal(logMsgText('중괄호 {아님} 그대로'), '중괄호 {아님} 그대로');
  assert.equal(logMsgText(undefined), '');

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

  // CSV는 저장값(원문) 그대로
  const csv = logsToCsv([{ at: now, mode: 'paper', kind: 'info', market: 'KRW-BTC', msg: old }]);
  assert.ok(csv.includes('""dropPct"":1'));
});
