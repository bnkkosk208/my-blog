// 받기 → 저장 → 계산 → 그리기를 잇는다.
import { parseAmount, startInfo } from './lib/explain.js';
import { createFeed } from './lib/feed.js';
import { PREFIX } from './lib/store.js';
import { createView } from './ui/view.js';

const $ = (id) => document.getElementById(id);
const LOCK = 'upbit-bot-05';

let storage = null;
try { storage = window.localStorage; } catch { /* 막혀 있으면 메모리로만 */ }

const view = createView();
let asking = false; // 받기를 맡았거나 차례를 기다리는 중
let holding = false; // 이 탭이 받는 중
let broken = false; // 뜻밖의 오류로 멈춤

const feed = createFeed({
  storage,
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
  fetchFn: (...args) => fetch(...args),
  Socket: WebSocket,
  // 브라우저 시험에서만 쓰는 값. 주소로는 바꿀 수 없다
  interval: window.__bot05TestInterval,
  isHidden: () => document.hidden,
  onReplaced: () => location.reload(),
  onChange: (tick) => (tick ? renderSoon() : render()),
});

let slots = 0;
function renderFeed() {
  if (!feed.meta || broken) return;
  view.feed(feed.status, { startDay: feed.meta.startDay, slots, now: Date.now(), elsewhere: asking && !holding });
}
function render() {
  if (!feed.meta) {
    view.showStart(startInfo(Date.now()).text);
    return;
  }
  const result = feed.compute();
  slots = result?.slots ?? 0;
  view.showApp();
  renderFeed();
  view.result(result, feed.meta);
}

// 현재가로 다시 계산하는 것은 1초에 한 번까지
let timer = null;
let renderedAt = 0;
function renderSoon() {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    renderedAt = Date.now();
    if (!document.hidden) render();
  }, Math.min(1000, Math.max(0, renderedAt + 1000 - Date.now())));
}

/** 탭이 여럿이면 한 탭만 받는다. 나머지는 차례를 기다리며 저장된 것을 그린다 */
async function go() {
  if (asking || !feed.meta || feed.stopped) return;
  asking = true;
  broken = false;
  const work = async () => {
    holding = true;
    try {
      if (feed.replaced()) { feed.stop(); location.reload(); return; }
      feed.reload();
      render();
      await feed.run();
    } finally { holding = false; }
  };
  try {
    await (navigator.locks ? navigator.locks.request(LOCK, work) : work());
  } catch (error) {
    console.error(error);
    broken = true;
    view.failed('문제가 생겨 멈췄어요');
  }
  asking = false;
  // 끝나는 사이에 화면이 다시 보였으면 이어 받는다
  if (!document.hidden && !broken && feed.status.net.kind !== 'stopped') go();
}

$('start').addEventListener('submit', (event) => {
  event.preventDefault();
  if (feed.meta) return;
  const { value, error } = parseAmount($('amount').value);
  view.amountError(error ?? '');
  if (error) return;
  feed.start(startInfo(Date.now()).day, value);
  render();
  go();
});
$('amount').addEventListener('input', () => view.amountError(''));
$('retry').addEventListener('click', go);
$('reset').addEventListener('click', () => $('reset-dialog').showModal());
$('reset-dialog').addEventListener('close', () => {
  if ($('reset-dialog').returnValue !== 'reset') return;
  feed.destroy();
  location.reload();
});

document.addEventListener('visibilitychange', () => {
  if (!feed.meta) { render(); return; }
  feed.wake();
  if (document.hidden) return;
  render();
  if (!broken && feed.status.net.kind !== 'stopped') go();
});
window.addEventListener('storage', (event) => {
  // 다른 탭에서 시작했거나 지웠다
  if (event.key === null || event.key === `${PREFIX}meta`) {
    feed.stop();
    location.reload();
    return;
  }
  if (event.key?.startsWith(PREFIX) && !event.key.endsWith('net') && feed.meta && !holding && !feed.replaced()) {
    feed.reload();
    render();
  }
});
setInterval(() => {
  if (document.hidden) return;
  if (feed.meta) renderFeed(); else render();
}, 1000);

feed.reload();
render();
go();
