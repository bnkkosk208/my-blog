// 두 선 그래프(SVG). 05호는 굵은 실선, 04호만은 점선.
import { dateText, won } from '../lib/explain.js';

const NS = 'http://www.w3.org/2000/svg';
const HEIGHT = 190;
const PAD = { top: 12, right: 104, bottom: 24, left: 6 };

function el(name, attrs = {}, text) {
  const node = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text !== undefined) node.textContent = text;
  return node;
}

export function createChart(box) {
  let data = null;
  let picked = null; // 누른 점. null이면 마지막 날
  const readout = document.createElement('p');
  readout.className = 'readout';
  box.append(document.createElement('div'), readout);
  box.tabIndex = 0;
  box.setAttribute('role', 'group');

  const plotWidth = () => Math.max(40, box.clientWidth - PAD.left - PAD.right);
  const label = (i) => (i === 0 ? '시작' : dateText(data.startDay + i - 1));

  function draw() {
    const width = box.clientWidth;
    if (!data || !width) return;
    // 맨 앞에 시작 금액을 점 하나로 둔다
    const half = [data.startKrw, ...data.half];
    const only04 = [data.startKrw, ...data.only04];
    const n = half.length;
    const all = [...half, ...only04];
    const margin = Math.max((Math.max(...all) - Math.min(...all)) * 0.08, data.startKrw * 0.001);
    const low = Math.min(...all) - margin;
    const high = Math.max(...all) + margin;
    const x = (i) => PAD.left + (i / (n - 1)) * plotWidth();
    const y = (v) => PAD.top + ((high - v) / (high - low)) * (HEIGHT - PAD.top - PAD.bottom);
    const path = (list) => list.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
    const svg = el('svg', { viewBox: `0 0 ${width} ${HEIGHT}`, role: 'img' });
    const last = n - 1;
    const summary = `${label(1)}부터 ${label(last)}까지. 시작 ${won(data.startKrw)}, 05호 ${won(half[last])}, 04호만 ${won(only04[last])}`;
    svg.setAttribute('aria-label', summary);
    svg.append(
      el('line', { class: 'base', x1: PAD.left, x2: x(last), y1: y(data.startKrw), y2: y(data.startKrw) }),
      el('path', { class: 'line only04', d: path(only04) }),
      el('path', { class: 'line half', d: path(half) }),
    );
    const at = picked === null ? last : Math.min(picked, last);
    if (picked !== null) svg.append(el('line', { class: 'cursor', x1: x(at), x2: x(at), y1: PAD.top, y2: HEIGHT - PAD.bottom }));
    svg.append(
      el('circle', { class: 'dot-only04', cx: x(at), cy: y(only04[at]), r: 3.5 }),
      el('circle', { class: 'dot-half', cx: x(at), cy: y(half[at]), r: 4.5 }),
    );
    // 선 끝 이름: 두 줄씩이라 34px 이상 떨어뜨린다
    const gap = 34;
    const min = PAD.top + 10;
    const max = HEIGHT - PAD.bottom - 14;
    const halfFirst = half[last] >= only04[last];
    let upper = y(Math.max(half[last], only04[last]));
    let lower = y(Math.min(half[last], only04[last]));
    if (lower - upper < gap) { const mid = (upper + lower) / 2; upper = mid - gap / 2; lower = mid + gap / 2; }
    upper = Math.min(Math.max(upper, min), max - gap);
    lower = Math.min(Math.max(lower, upper + gap), max);
    for (const [name, list, cls, top] of [['05호', half, 'half', halfFirst], ['04호만', only04, 'only04', !halfFirst]]) {
      const ty = top ? upper : lower;
      svg.append(
        el('text', { class: `name-${cls}`, x: x(last) + 10, y: ty }, name),
        el('text', { x: x(last) + 10, y: ty + 14 }, won(list[last])),
      );
    }
    svg.append(
      el('text', { x: PAD.left, y: HEIGHT - 6 }, '시작'),
      el('text', { x: x(last), y: HEIGHT - 6, 'text-anchor': 'end' }, label(last)),
    );
    box.firstChild.replaceChildren(svg);
    readout.textContent = picked === null ? '그래프를 누르면 그날 값이 보여요. 가는 선은 시작 금액이에요'
      : `${label(at)} · 05호 ${won(half[at])} · 04호만 ${won(only04[at])}`;
    box.setAttribute('aria-label', '날마다 평가금액 그래프. 좌우 화살표로 날을 옮겨요');
  }

  function pick(i) {
    picked = Math.max(0, Math.min(i, data.half.length));
    draw();
  }
  box.addEventListener('pointerdown', (event) => pickAt(event));
  box.addEventListener('pointermove', (event) => { if (event.pointerType === 'mouse' || event.buttons) pickAt(event); });
  function pickAt(event) {
    const left = box.getBoundingClientRect().left + PAD.left;
    if (data) pick(Math.round(((event.clientX - left) / plotWidth()) * data.half.length));
  }
  box.addEventListener('pointerleave', (event) => { if (event.pointerType === 'mouse') { picked = null; draw(); } });
  box.addEventListener('keydown', (event) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (!step || !data) return;
    event.preventDefault();
    readout.setAttribute('aria-live', 'polite'); // 직접 옮길 때만 읽어 준다
    pick((picked ?? data.half.length) + step);
  });
  new ResizeObserver(draw).observe(box);

  return { update(next) { data = next; draw(); } };
}
