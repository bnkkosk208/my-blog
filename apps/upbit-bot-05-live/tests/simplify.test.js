// 시작 경고와 옛 규칙의 흔적이 남지 않았는지
// 실행: node --test tests/simplify.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startSellWarning } from '../ui/points.js';
import { freshSlotState } from '../lib/slots.js';
import { D0, T0, DAY } from './helpers.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const list = (dir) => fs.readdirSync(path.join(root, dir)).filter((f) => f.endsWith('.js')).map((f) => `${dir}/${f}`);

test('시작 경고: 보유 중이고 시작하자마자 팔릴 상황이면 모두 판다는 것과 까닭을 보여 준다', () => {
  const state = (o) => ({ ...freshSlotState(), position: { market: 'KRW-BTC', qty: 1, avgPrice: 100, cost: 100, enteredAt: T0, ...o } });
  assert.equal(startSellWarning({ state: freshSlotState(), now: T0, price: 1 }), '');
  assert.equal(startSellWarning({ state: state(), now: T0, price: 96 }), '');
  assert.match(startSellWarning({ state: state(), now: T0, price: 95 }), /^⚠ 시작하면 바로 팔아요 · 이미 손절가에 닿았어요/);
  assert.match(startSellWarning({ state: state({ exit: { kind: 'stop', at: T0 } }), now: T0, price: 200 }), /손절가/);
  assert.match(startSellWarning({ state: state(), now: D0 + DAY, price: 200 }), /9시 판단부터 해요 · 산 날\(12\/01\)이 지났어요\. .*바로 모두 팔아요/);
  assert.match(startSellWarning({ state: state({ exit: { kind: 'day', at: T0 } }), now: D0 + DAY, price: 200 }), /^⚠ 시작하면 바로 팔아요 · 오전 9시 판단에서 팔기로 했어요/);
  assert.equal(startSellWarning({ state: state({ kept: D0 + DAY }), now: D0 + DAY + 1, price: 200 }), '', '하루 더로 정한 날');
});

test('화면·코드에 옛 규칙과 그 설정이 남지 않았다', () => {
  for (const f of ['index.html', 'main.js', 'style.css', 'manifest.webmanifest', 'server/server.js', 'server/engine-host.js', 'server/.env.example', 'server/README.md', 'quickstart.html', 'DISCLAIMER.md', 'package.json', ...list('lib'), ...list('ui')]) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    for (const word of ['눌림', '물타기', '신고가', '이탈', '익절', '회차', '추가 매수', '수동 매수', '바로매수', '종목 추가', '종목 검색', 'rsiWilder', 'bot-rsi', 'infinite', 'reinvest', 'budgetMode', 'budgetKrw', 'manualBuy', 'bot-03', '03호', '1일 평균', '직접 정하기', 'ALLOWED_MARKETS=*', 'b79cf0', '6d28d9', '이익이든 손해든', '네 번쯤', '여섯 번쯤', '폭(고가 − 저가)을 더한', '어제 고가 − 어제 저가', '9시에 팔아요', '9시 매도까지']) {
      if (word === '9시에 팔아요' && f === 'ui/trend-points.js') continue; // 추세 카드의 글자(05호 spec 6장). 단타에는 여전히 쓰지 않는다
      assert.ok(!src.includes(word), `${f}에 "${word}" 남음`);
    }
  }
});

test('importmap에는 지금 있는 모듈이 빠짐없이, 같은 버전으로 있다', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const map = JSON.parse(html.match(/<script type="importmap">([\s\S]*?)<\/script>/)[1]).imports;
  const v = fs.readFileSync(path.join(root, 'main.js'), 'utf8').match(/APP_VERSION = '([^']+)'/)[1];
  assert.deepEqual(Object.keys(map).sort(), [...list('lib'), ...list('ui')].map((f) => `./${f}`).sort());
  for (const [k, x] of Object.entries(map)) assert.equal(x, `${k}?v=${v}`);
  assert.ok(html.includes(`./main.js?v=${v}`) && html.includes(`./style.css?v=${v}`));
});
