// 그리기만 한다. 글은 모두 textContent로 넣는다.
import {
  COINS, compareText, dayTradeStatus, feedText, logText, shareResults, signedPercent, signedWon, trendStatus, won,
} from '../lib/explain.js';
import { createChart } from './chart.js';

const $ = (id) => document.getElementById(id);
const PAGE = 20;

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}
function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
const toneOf = (v) => (Math.round(v) > 0 ? 'up' : Math.round(v) < 0 ? 'down' : '');

function profit(node, value, base) {
  node.className = `num ${toneOf(value)}`;
  setText(node, `손익 ${signedWon(value)} (${signedPercent(value / base)})`);
}

export function createView() {
  const chart = createChart($('chart'));
  let shown = PAGE;
  let logKey = '';
  let lastLog = null;

  function coinRows(card, statuses) {
    const list = card.querySelector('[data-coins]');
    if (!list.children.length) {
      for (const name of COINS) {
        const row = make('div');
        const head = make('dt');
        head.append(make('span', '', name), make('span', 'tag'));
        row.append(head, make('dd'), make('dd', 'muted small'));
        list.append(row);
      }
    }
    statuses.forEach((s, k) => {
      const [head, title, detail] = list.children[k].children;
      const tag = head.lastChild;
      tag.className = `tag ${s.held ? 'held' : ''}`;
      setText(tag, s.held ? '보유' : '대기');
      setText(title, s.title);
      setText(detail, s.detail);
    });
  }

  function shareCard(id, { value, profit: gain }, base, statuses) {
    const card = $(id);
    const money = card.querySelector('[data-money]');
    if (!money.children.length) money.append(make('span'), ' ', make('span'));
    setText(money.firstChild, won(value));
    profit(money.lastChild, gain, base);
    coinRows(card, statuses);
  }

  function drawLog() {
    const { log, startDay, open } = lastLog;
    const key = JSON.stringify([log.length, log.at(-1), startDay, open, shown]);
    if (key === logKey) return;
    logKey = key;
    const rows = [];
    for (let i = log.length - 1; i >= 0 && rows.length < shown; i--) {
      const { when, who, what } = logText(log[i], startDay);
      const row = make('li');
      const top = make('div', 'muted small', `${when} · ${who}`);
      const main = make('div', '', what);
      if (open && log[i][0] === open.day && log[i][1] === open.slot) main.append(' ', make('span', 'tag', '잠정 · 봉이 끝나면 바뀔 수 있어요'));
      row.append(top, main);
      rows.push(row);
    }
    $('log').replaceChildren(...rows);
    $('log-empty').hidden = log.length > 0;
    $('more').hidden = log.length <= shown;
  }
  $('more').addEventListener('click', () => { shown += PAGE; drawLog(); });

  return {
    showStart(note) {
      $('start').hidden = false;
      $('app').hidden = true;
      $('reset').hidden = true;
      setText($('start-note'), note);
    },
    showApp() {
      $('start').hidden = true;
      $('app').hidden = false;
      $('reset').hidden = false;
    },
    amountError(text) {
      setText($('amount-error'), text);
      $('amount').setAttribute('aria-invalid', String(Boolean(text)));
    },
    feed(status, info) {
      const { text, retry } = feedText(status, info);
      setText($('feed-text'), text);
      $('retry').hidden = !retry;
      $('save-note').hidden = status.saved;
      $('clock-note').hidden = !status.clock;
    },
    failed(text) {
      setText($('feed-text'), text);
      $('retry').hidden = false;
    },
    result(r, { startDay, startKrw }) {
      $('result').hidden = !r;
      if (!r) return;
      const total = r.half.equity.at(-1);
      const only04 = r.only04.equity.at(-1);
      setText($('total'), won(total));
      profit($('total-profit'), total - startKrw, startKrw);
      setText($('compare'), compareText(total, only04));
      setText($('only04'), `04호만: ${won(only04)} (${signedPercent(only04 / startKrw - 1)})`);
      const { state, today, log } = r.half;
      $('today-tag').hidden = !today || (today.slots === 96 && !r.provisional);
      chart.update({ startDay, startKrw, half: r.half.equity, only04: r.only04.equity });
      if (today) {
        const shares = shareResults(r.half, startKrw);
        shareCard('swing', shares.swing, startKrw / 2, [0, 1].map((k) => dayTradeStatus(today, state.swing, k)));
        shareCard('trend', shares.trend, startKrw / 2, [0, 1].map((k) => trendStatus(today, state.trend, k)));
      }
      lastLog = { log, startDay, open: r.provisional && today ? { day: today.day, slot: today.slots - 1 } : null };
      drawLog();
    },
  };
}
