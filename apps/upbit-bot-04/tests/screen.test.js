// 늘 보이는 모의투자 안내, 화면 꺼짐 방지, 시작 확인 창과 규칙 설명
// 네트워크 없음. 실행: node --test tests/screen.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WAKE_RETRY_MS, createWakeLock, runNote, wakeNote } from '../ui/wake-lock.js';
import { RULES } from '../lib/strategies.js';
import { DEFAULT_MAX_LOSS_PCT } from '../lib/slots.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

/** 가짜 navigator.wakeLock. hide()는 화면이 가려져 브라우저가 스스로 푸는 것 */
function rig({ supported = true } = {}) {
  const r = { visible: true, now: 0, asked: 0, released: 0, fail: false, gate: null, locks: [], states: [] };
  const wakeLock = {
    request: async () => {
      r.asked += 1;
      if (r.gate) await r.gate;
      if (r.fail) throw new Error('NotAllowedError');
      const l = new EventTarget();
      l.release = async () => { r.released += 1; l.dispatchEvent(new Event('release')); };
      r.locks.push(l);
      return l;
    }
  };
  r.wake = createWakeLock({ wakeLock: supported ? wakeLock : undefined, isVisible: () => r.visible, now: () => r.now, onChange: (s) => r.states.push(s) });
  r.hide = () => { r.visible = false; r.locks.at(-1).dispatchEvent(new Event('release')); };
  return r;
}

test('늘 보이는 안내: 브라우저가 돌리면 화면이 켜져 있을 때만, 서버가 돌리면 꺼도 된다고 적는다', () => {
  assert.equal(runNote(), '모의투자 · 이 화면이 켜져 있을 때만 사고팔아요');
  assert.match(runNote({ remote: true }), /^모의투자 · 서버가 사고팔아요/);
  const html = read('index.html');
  assert.ok(html.includes(`<div id="paper-banner" class="live-banner paper">${runNote()}</div>`), '스크립트가 돌기 전에도 보인다');
});

test('화면 꺼짐 방지: 봇이 도는 동안 한 번만 청하고, 멈추면 푼다', async () => {
  const r = rig();
  await r.wake.set(false);
  assert.equal(r.asked, 0);
  await r.wake.set(true);
  await r.wake.set(true);
  assert.deepEqual([r.asked, r.wake.state], [1, 'on']);
  await r.wake.set(false);
  assert.deepEqual([r.released, r.wake.state], [1, '']);
});

test('화면 꺼짐 방지: 화면이 가려지면 풀리고, 돌아오면 다시 청한다', async () => {
  const r = rig();
  await r.wake.set(true);
  r.hide();
  assert.equal(r.wake.state, '');
  await r.wake.set(true);
  assert.equal(r.asked, 1, '가려진 동안에는 청하지 않는다');
  r.visible = true;
  await r.wake.set(true);
  assert.deepEqual([r.asked, r.wake.state], [2, 'on']);
});

test('화면 꺼짐 방지: 청하는 사이 봇이 멈추면 받자마자 푼다', async () => {
  const r = rig();
  let open;
  r.gate = new Promise((done) => { open = done; });
  const asking = r.wake.set(true);
  await r.wake.set(false);
  open();
  await asking;
  assert.deepEqual([r.released, r.wake.state], [1, '']);
});

test('화면 꺼짐 방지: 지원하지 않거나 거절되면 알리고, 거절은 30초 뒤에 다시 청한다', async () => {
  const no = rig({ supported: false });
  await no.wake.set(true);
  assert.equal(no.wake.state, 'unsupported');
  assert.match(wakeNote('unsupported'), /막지 못해요/);
  const r = rig();
  r.fail = true;
  await r.wake.set(true);
  await r.wake.set(true);
  assert.deepEqual([r.asked, r.wake.state], [1, 'failed']);
  assert.match(wakeNote('failed'), /막지 못했어요/);
  r.fail = false;
  r.now = WAKE_RETRY_MS;
  await r.wake.set(true);
  assert.deepEqual([r.asked, r.wake.state], [2, 'on']);
  assert.equal(wakeNote(''), '');
});

test('시작 확인 창: 규칙 요약과 위험 세 가지를 모든 시작 길에서 보여 준다', () => {
  const main = read('main.js');
  for (const s of ['손해여도 자동으로 팔아요', '열 번 중 여섯 번 넘게 졌어요', '며칠 들고 가기도 해요(길면 열흘 넘게)', '수익을 보장하지 않아요', '이 화면이 켜져 있을 때만 사고팔아요']) assert.ok(main.includes(s), s);
  assert.equal(main.split('...ruleLines()').length, 4, '한 종목·전체 시작·재개');
  const names = RULES.map(([name]) => name);
  assert.deepEqual(names.slice(0, 4), ['살 수 있는 날', '사는 때', '손절', '파는 때'], '확인 창에 보이는 네 줄');
  assert.match(RULES.flat().join(' '), /20일 평균.*5%.*오전 9시.*8시 30분/);
});

test('전체 손실 한도의 기본값은 화면과 코드가 같다', () => {
  assert.match(read('index.html'), new RegExp(`id="max-loss-pct"[^>]*value="${DEFAULT_MAX_LOSS_PCT}"`));
});

test('바로 매수 확인 창: 막 열린 창의 확인은 받지 않고, 창에 보인 모드를 함께 보내며, 그사이 열린 다른 창을 덮지 않는다', () => {
  const src = read('main.js');
  assert.match(src, /const DOUBLE_TAP_MS = 500;/);
  assert.match(src, /ok\.onclick = \(\) => \{ if \(!cancel \|\| performance\.now\(\) - openedAt >= DOUBLE_TAP_MS\) done\(true\); \};/);
  assert.match(src, /buyNow\(price, mode\);[\s\S]{0,120}if \(\$\('confirm-dialog'\)\.open\)/);
});
