// RSI 지수 표시 · 시작 경고 · 옛 전략 문구 제거 테스트. 가짜 저장소·가짜 fetch(실제 네트워크 없음)
// 실행: node --test tests/simplify.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { candleRank } from '../lib/bot-manager.js';
import { createCandleCache } from '../lib/candle-cache.js';
import { liveRsi } from '../lib/indicators.js';
import { defaultSlot } from '../lib/slots.js';
import { rsiView, OVERSOLD_RSI, startSellWarning } from '../ui/points.js';

const H = 3600 * 1000;
const D = 24 * H;
const T0 = Date.UTC(2026, 10, 9); // KST 09:00
test('simplify-6 rsiView: 소수 첫째 자리 반올림, 보이는 값 ≤ 45면 과매도(숫자와 배지 일치), 데이터 부족 "RSI —"', () => {
  assert.equal(OVERSOLD_RSI, 45);
  assert.deepEqual(rsiView(38.24), { text: 'RSI 38.2', value: 38.2, oversold: true, label: 'RSI 38.2 과매도' });
  assert.deepEqual(rsiView(45), { text: 'RSI 45.0', value: 45, oversold: true, label: 'RSI 45.0 과매도' });
  assert.deepEqual(rsiView(45.04), { text: 'RSI 45.0', value: 45, oversold: true, label: 'RSI 45.0 과매도' });
  assert.deepEqual(rsiView(45.06), { text: 'RSI 45.1', value: 45.1, oversold: false, label: 'RSI 45.1' });
  assert.equal(rsiView(44.96).text, 'RSI 45.0');
  assert.equal(rsiView(44.96).oversold, true);
  assert.equal(rsiView(100).text, 'RSI 100.0');
  assert.equal(rsiView(0).oversold, true);
  for (const x of [null, undefined, NaN, Infinity, '40']) {
    assert.deepEqual(rsiView(x), { text: 'RSI —', value: null, oversold: false, label: 'RSI 데이터 없음' });
  }
  // 경계 전수: 보이는 숫자(text)와 배지(oversold)가 어긋나는 값이 없다
  for (let i = 4400; i <= 4600; i++) {
    const v = rsiView(i / 100);
    assert.equal(v.oversold, Number(v.text.slice(4)) <= 45, `${i / 100}`);
  }
});

test('simplify-7 RSI 표시는 업비트 요청 0건(cache.peek만), 캐시 없으면 null → "RSI —"', async () => {
  const realFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => { fetches += 1; throw new Error('no network'); };
  try {
    let calls = 0;
    const days = Array.from({ length: 200 }, (_, i) => ({ t: T0 + i * D, o: 100, h: 100, l: 100, c: 100 + (i % 7) - 3 }));
    const cache = createCandleCache({ fetchCandles: async () => { calls += 1; return days; }, now: () => T0 + 199 * D + H });
    assert.equal(cache.peek('days', 'KRW-BTC'), null);
    assert.equal(rsiView(liveRsi(cache.peek('days', 'KRW-BTC'), 100, T0 + 199 * D + H)).text, 'RSI —');
    await cache.get('days', 'KRW-BTC'); // 판정이 이미 받는 일봉(이 테스트에서만 1건)
    assert.equal(calls, 1);
    for (let k = 0; k < 50; k++) {
      const v = rsiView(liveRsi(cache.peek('days', 'KRW-BTC'), 100 + k, T0 + 199 * D + H));
      assert.match(v.text, /^RSI \d+\.\d$/);
    }
    assert.equal(calls, 1, 'RSI 계산은 새 요청을 만들지 않음');
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('simplify-8 시작 경고: 보유 중이고 첫 판단에서 팔릴 상황이면 모두 판다는 것과 이유를 보여 준다', () => {
  const position = { avgPrice: 100, qty: 1 };
  assert.equal(startSellWarning({ position: null, result: { action: 'sell', ratio: 1, reason: 'x' } }), '');
  assert.equal(startSellWarning({ position, result: null }), '');
  assert.equal(startSellWarning({ position, result: { action: 'hold' } }), '');
  assert.equal(startSellWarning({ position, result: { action: 'buy', kind: 'round' } }), '');
  assert.equal(startSellWarning({ position, result: { action: 'sell', kind: 'take', reason: '이유' } }), '⚠ 시작하면 바로 시장가로 모두 팔아요 — 이유');
});

test('simplify-9 candleRank는 슬롯 순서, 화면·문구에 옛 전략 문구 없음, 전략 라디오 없음', () => {
  const s = defaultSlot('s1');
  assert.deepEqual([0, 1, 2, 3].map((i) => candleRank(s, i, i % 2 === 0)), [0, 1, 2, 3]);
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
  const html = read('index.html');
  assert.ok(!/name="strategy"/.test(html), '전략 라디오 삭제');
  assert.ok(html.includes('id="bot-rsi"'));
  for (const f of ['index.html', 'main.js', 'DISCLAIMER.md', 'ui/points.js', 'ui/slots.js', 'lib/strategies.js', 'lib/bot.js', 'lib/slots.js', 'lib/bot-manager.js', 'server/engine-host.js', 'quickstart.html', 'manifest.webmanifest']) {
    const src = read(f);
    for (const word of ['조정 매수', '이평', "'dip'", 'risePct', 'dropBase', "'vb'", "'ma'", 'hybrid', '추세 몫', 'corePct', 'gapMult', '무한매수', '나눠 살 횟수', '회차', '첫 매수 크기']) assert.ok(!src.includes(word), `${f}에 "${word}" 남음`);
    if (!f.startsWith('lib/')) assert.ok(!/24시간 최고가/.test(src), `${f}에 v0.6 매수 조건이 남음`);
  }
});
