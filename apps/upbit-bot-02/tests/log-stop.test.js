// 로그 표시 · 매도 뒤 계속 대기(02호는 팔고 나서 멈추지 않는다) 테스트. 가짜 시계·모의 브로커(실제 네트워크 없음)
// 실행: node --test tests/log-stop.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PaperBroker } from '../lib/brokers.js';
import { BotManager } from '../lib/bot-manager.js';
import { BotEngine, paramsText } from '../lib/bot.js';
import { defaultSettings2, defaultSlot } from '../lib/slots.js';
import { makeDays, makeHours } from './helpers.js';
import { logMsgText, logTimeText, logMarketText, logTradeParts, logsToCsv } from '../ui/views.js';

const H = 3600 * 1000;
const D = 24 * H;
const T0 = Date.UTC(2026, 10, 9); // KST 09:00
const STOP_MSG = '매도 완료 — 봇 정지';

function fixture({ broker } = {}) {
  let now = T0 + D + 3 * H;
  const markets = ['KRW-BTC', 'KRW-ETH'];
  const prevClose = 100000000;
  const prices = Object.fromEntries(markets.map((m) => [m, prevClose]));
  const acc = { krw: 1000000, coins: { BTC: { qty: 0.001, avgPrice: 100000000 }, ETH: { qty: 0.001, avgPrice: 100000000 } }, initialKrw: 1000000, createdAt: T0 };
  const b = broker ? broker(acc, prices, () => now) : new PaperBroker({ load: () => acc, getPrice: (m) => prices[m], now: () => now });
  const settings = defaultSettings2();
  settings.slots = markets.map((m, i) => ({ ...defaultSlot(`s${i + 1}`, m), strategyId: 'pullback', params: { pullback: { maDays: 50, gapMult: 10, splits: 1, budgetKrw: 100050 } } }));
  let saved = null;
  const logs = [];
  const manager = new BotManager({
    mode: 'paper', broker: b, getCandles: async (unit) => (unit === 'days' ? makeDays(now, { price: prevClose }) : makeHours(now, { price: prevClose, range: 100000 })), getPrice: (m) => prices[m], now: () => now,
    load: () => saved, save: (d) => { saved = d; }, getAccountSettings: () => settings.account, saveDebounceMs: 0
  });
  manager.addEventListener('log', (e) => logs.push(e.detail));
  manager.sync(settings.slots);
  const pos = (m) => ({ market: m, qty: 0.001, avgPrice: 100000000, enteredAt: now, cost: 100050, lastBuy: 100000000, buys: 1, stage: 1 });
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

test('매도 뒤 계속 대기: 전량 매도 → 실행 유지·정지 로그 없음·wasRunning 유지, 지금 가격이 새 기준 고점, 다른 종목은 그대로', async () => {
  const fx = fixture();
  await holdingBoth(fx);
  fx.prices['KRW-BTC'] = 101100000; // 절반 매도선(원가 평단 100,050,000 + 1,000,000)
  await fx.e('s1').evaluate('price');
  assert.equal(fx.e('s1').state.position.stage, 2);
  assert.equal(fx.e('s1').state.position.qty, 0.0005);
  fx.prices['KRW-BTC'] = 100600000; // 고점 − 500,000
  fx.advance(2000);
  await fx.e('s1').evaluate('price');
  assert.equal(fx.e('s1').state.position, null);
  assert.equal(fx.e('s1').running, true);
  assert.equal(fx.e('s1').status, 'waiting');
  assert.equal(stopLogs(fx).length, 0);
  assert.equal(fx.e('s1').state.memo.ref, 100600000);
  assert.deepEqual(fx.saved.wasRunning, ['s1', 's2']);
  assert.ok(fx.e('s2').state.position);
  fx.prices['KRW-BTC'] = 99600000;
  fx.advance(2000);
  await fx.e('s1').evaluate('price');
  assert.equal(fx.e('s1').state.position.buys, 1, '다시 간격만큼 내려오면 산다');
});

test('매도 뒤 계속 대기: 수동 "보유분 시장가 매도"도 실행 중이면 계속 실행, 정지 상태면 정지 유지', async () => {
  const fx = fixture();
  await holdingBoth(fx);
  await fx.e('s1').sellPosition();
  assert.equal(fx.e('s1').state.position, null);
  assert.equal(fx.e('s1').running, true);
  fx.manager.stop('s2');
  await fx.e('s2').sellPosition();
  assert.equal(fx.e('s2').state.position, null);
  assert.equal(fx.e('s2').running, false);
  assert.equal(stopLogs(fx).length, 0);
});

test('매도: 현재가 없어 매도 보류면 계속 실행', async () => {
  const fx = fixture();
  await holdingBoth(fx);
  fx.prices['KRW-BTC'] = undefined;
  await fx.e('s1').sellPosition();
  assert.ok(fx.e('s1').state.position);
  assert.equal(fx.e('s1').running, true);
  assert.equal(stopLogs(fx).length, 0);
  assert.ok(fx.logs.some((l) => l.kind === 'warn' && l.msg.includes('매도를 보류')));
});

test('매도: 일부만 체결되어 포지션이 남으면 계속 실행', async () => {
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

test('매도: 주문 실패면 정지 로그 없음(포지션 유지)', async () => {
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

test('전 종목 청산 → 전 슬롯 정지·wasRunning 비움', async () => {
  const fx = fixture();
  await holdingBoth(fx);
  const r = await fx.manager.liquidateAll();
  assert.deepEqual(r.map((x) => x.ok), [true, true]);
  assert.equal(fx.manager.runningCount, 0);
  assert.deepEqual(fx.saved.wasRunning, []);
});

test('시작 로그는 문장: 봇 시작 · 추세 눌림 분할 · 한도 · 나누기 · 간격 · 추세', async () => {
  const fx = fixture();
  await fx.manager.startAll(['s1']);
  const start = fx.logs.find((l) => l.msg.startsWith('봇 시작'));
  assert.equal(start.msg, '봇 시작 · 추세 눌림 분할 · 한도 100,050원 · 1번 나눠 · 간격 10배 · 추세 50일');
  assert.equal(paramsText({ budgetKrw: 60000, gapMult: 6.5 }), '한도 60,000원 · 간격 6.5배');
  assert.equal(paramsText({}), '');
});

test('로그 표시: 문장 그대로, 시각, 종목 이름, 매매 줄(없는 값은 빼고 "-" 없음)', () => {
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

  const csv = logsToCsv([{ at: now, mode: 'paper', kind: 'info', market: 'KRW-BTC', msg: '그는 "시작"이라고, 적음' }]);
  assert.ok(csv.includes('"그는 ""시작""이라고, 적음"'));
});
