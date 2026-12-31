// 받기 → 저장을 잇는다. 화면을 모르고, 시계·저장소·fetch·WebSocket을 인자로 받는다.
import { SLOTS, SLOT_MS, applyTick, commonSlots, fillGaps, mergeBars, tickOf } from './candles.js';
import { RULES_V, makeCheckpoint, replay } from './replay.js';
import * as store from './store.js';
import {
  INTERVAL_MS, WINDOW, backoffMs, connectTicker, createQueue, estimateSeconds, fetchDaily, fetchM15, planRequests,
} from './upbit.js';

const MINUTE = 60000;
const CLOCK_LIMIT = 30 * MINUTE;

export function createFeed({
  storage, now, sleep, fetchFn, Socket, interval = INTERVAL_MS, isHidden = () => false, onChange = () => {}, onReplaced = () => {},
}) {
  let meta = null;
  let daily = [null, null];
  let ckpt = null;
  let past = null; // 마지막 날 앞까지 계산해 둔 결과
  let coins = []; // 종목마다 { bars, done(끝난 봉 수), saved(저장한 봉 수), at(최신까지 받은 시각), newest, reach, forced }
  let ws = null;
  let wsFails = 0;
  let wsDue = 0;
  let dailyDue = 0;
  let running = false;
  let dead = false;
  let wakeUp = () => {};
  const status = { net: { kind: 'ok' }, saved: true, clock: false };

  const queue = createQueue({
    now, sleep, interval,
    readNext: () => store.loadNet(storage),
    writeNext: (at) => store.saveNet(storage, at),
    onState: (net) => { status.net = net; onChange(); },
  });

  const ckptDays = () => (ckpt ? ckpt.day - meta.startDay : 0);
  const firstSlot = () => (meta.startDay + ckptDays()) * SLOTS; // bars[0]의 칸 번호
  const warmup = () => ckpt?.daily ?? daily;
  const newCoin = (bars) => ({ bars, done: bars.length, saved: bars.length, at: null, newest: null, reach: 1, forced: false });

  /** 다른 탭에서 지우고 다시 시작했는지. 저장이 안 되는 브라우저에서는 알 수 없다 */
  function replaced() {
    if (!meta || !status.saved) return false;
    const m = store.loadMeta(storage);
    return m?.startDay !== meta.startDay || m?.startKrw !== meta.startKrw;
  }

  /** 저장된 것이 메모리보다 앞서 있으면 가져온다 */
  function reload() {
    const s = store.load(storage);
    const ahead = !meta || !s.meta || s.meta.startDay !== meta.startDay
      || s.m15.some((bars, k) => bars.length + (s.ckpt ? s.ckpt.day * SLOTS : meta.startDay * SLOTS) > firstSlot() + coins[k].done);
    if (!s.meta) return Boolean(meta);
    if (ahead) {
      ({ meta, daily, ckpt } = s);
      coins = s.m15.map(newCoin);
      past = null;
    }
    return true;
  }

  function start(startDay, startKrw) {
    meta = { rulesV: RULES_V, startDay, startKrw };
    daily = [null, null];
    ckpt = null;
    past = null;
    coins = [newCoin([]), newCoin([])];
    status.saved = store.saveMeta(storage, meta);
  }

  /** 다음에 다시 받을 시각: 15분 경계 5초 뒤. 실시간 연결이 없거나 새 봉이 아직이면 1분 뒤 */
  function dueAt(c) {
    if (c.at === null) return 0;
    const boundary = (tickOf(c.at) + 1) * SLOT_MS + 5000;
    const late = !status.clock && c.newest < tickOf(c.at);
    return !ws || late ? Math.min(boundary, c.at + MINUTE) : boundary;
  }

  function plan() {
    // 빠르던 기기 시계를 바로잡으면 앞날로 적힌 시각은 버린다
    for (const c of coins) if (c.at > now()) c.at = null;
    if (dailyDue - now() > MINUTE) dailyDue = 0;
    if (daily.includes(null) && now() < dailyDue) return [];
    return planRequests({
      startDay: meta.startDay,
      daily: daily.map(Boolean),
      next: coins.map((c) => firstSlot() + c.done),
      fresh: coins.map((c) => now() < dueAt(c)),
    }, now());
  }

  async function receiveDaily({ k }) {
    const bars = await queue.run(() => fetchDaily(fetchFn, k, meta.startDay, now()));
    if (dead) return;
    if (!bars) { // 시작일 첫 봉이 아직 없다
      dailyDue = now() + MINUTE;
      status.clock = now() - meta.startDay * SLOTS * SLOT_MS > CLOCK_LIMIT;
      return;
    }
    daily[k] = bars;
    save();
  }

  async function receiveM15({ k }) {
    const c = coins[k];
    let first;
    let to;
    const got = await queue.run(() => {
      first = firstSlot() + c.done;
      to = first + WINDOW * c.reach;
      if (to * SLOT_MS > now() && !c.forced) to = null;
      return fetchM15(fetchFn, k, first, to);
    });
    if (dead) return;
    if (to === null && got.missed && c.reach === 1) { // 기기 시계가 늦어 앞쪽을 건너뛰었다. 버리고 앞부터 다시
      c.forced = true;
      return;
    }
    const base = firstSlot();
    const prevClose = warmup()[k].at(-1)[3];
    c.bars = fillGaps(mergeBars(c.bars, got.rows.map(([slot, bar]) => [slot - base, bar])), prevClose);
    c.done = Math.max(c.done, c.bars.length - 1); // 뒤 봉이 온 봉만 끝난 봉이다
    const last = got.rows.at(-1)?.[0] ?? first - 1;
    if (to === null || (c.forced && last < to - 1)) {
      c.at = now();
      c.newest = got.newest ?? last;
      const behind = now() - c.newest * SLOT_MS;
      status.clock = behind < -CLOCK_LIMIT || behind > CLOCK_LIMIT + SLOT_MS;
      c.reach = 1;
    } else {
      c.reach = last > first ? 1 : c.reach + 1; // 200칸이 통째로 비었으면 더 넓게
    }
    save();
  }

  function writeAll() {
    for (const k of [0, 1]) if (daily[k] && !store.saveDaily(storage, k, daily[k])) return false;
    const offset = ckptDays() * SLOTS;
    for (const k of [0, 1]) {
      const c = coins[k];
      while (c.saved < c.done) {
        const index = Math.floor((offset + c.saved) / store.CHUNK_SLOTS);
        const from = index * store.CHUNK_SLOTS - offset;
        const bars = c.bars.slice(from, Math.min(from + store.CHUNK_SLOTS, c.done));
        const prevClose = from > 0 ? c.bars[from - 1][3] : warmup()[k].at(-1)[3];
        if (!store.saveChunk(storage, k, index, { first: firstSlot() + from, prevClose, bars })) return false;
        c.saved = from + bars.length;
      }
    }
    return true;
  }

  /** 옛 봉을 체크포인트로 바꾼다. 바꿨으면 true */
  function shrink() {
    const finished = Math.floor(Math.min(coins[0].done, coins[1].done) / SLOTS);
    const days = store.compactableDays(ckptDays() + finished, ckptDays());
    if (!days) return false;
    const cut = days - ckptDays();
    const result = makeCheckpoint({
      daily: warmup(), m15: coins.map((c) => c.bars), startKrw: meta.startKrw,
      from: ckpt && { half: store.fromCheckpoint(ckpt, 'half'), only04: store.fromCheckpoint(ckpt, 'only04') },
    }, cut);
    const saved = store.compact(storage, meta, meta.startDay + days, result);
    if (!saved) return false;
    ckpt = saved;
    for (const c of coins) {
      c.bars = c.bars.slice(cut * SLOTS);
      c.done -= cut * SLOTS;
      c.saved = Math.max(0, c.saved - cut * SLOTS);
    }
    return true;
  }

  function save() {
    if (replaced()) { // 지운 것을 되살리지 않는다
      stop();
      onReplaced();
      return;
    }
    let ok = store.saveMeta(storage, meta) && writeAll();
    if (!ok && shrink()) ok = store.saveMeta(storage, meta) && writeAll();
    if (ok && store.usedChars(storage) > store.MAX_CHARS) shrink();
    status.saved = ok;
  }

  function stop() {
    dead = true;
    ws?.close();
    wakeUp();
  }

  async function openTicker() {
    try {
      const opened = await queue.run(() => connectTicker({
        Socket,
        onPrice(k, price, ms) {
          wsFails = 0;
          const c = coins[k];
          const i = c.bars.length - 1;
          if (dead || i < c.done || tickOf(ms) !== firstSlot() + i) return; // 진행 중인 봉에만
          c.bars[i] = applyTick(c.bars[i], price);
          onChange(true);
        },
        onClose() { ws = null; dropped(); },
      }), { retry: false });
      if (dead) opened.close(); else ws = opened;
    } catch {
      dropped();
    }
  }
  function dropped() {
    wsFails++;
    wsDue = now() + backoffMs(wsFails, interval);
    onChange();
    wakeUp();
  }

  async function idle() {
    const due = daily.includes(null) ? dailyDue : Math.min(...coins.map(dueAt), ws ? Infinity : wsDue);
    await Promise.race([sleep(Math.max(0, due - now())), new Promise((resolve) => { wakeUp = resolve; })]);
  }

  /** 받을 것을 받고 실시간으로 이어 간다. 화면이 가려졌고 받을 것이 없으면 끝난다 */
  async function run() {
    if (running || dead) return;
    running = true;
    status.net = { kind: 'ok' };
    try {
      while (!dead) {
        const [next] = plan();
        if (next) {
          await (next.kind === 'daily' ? receiveDaily(next) : receiveM15(next));
          onChange();
        } else if (isHidden()) {
          break;
        } else if (!ws && now() >= wsDue && !daily.includes(null)) {
          await openTicker();
          onChange();
        } else {
          await idle();
        }
      }
    } catch (error) {
      if (status.net.kind !== 'stopped') throw error;
    } finally {
      running = false;
      ws?.close();
      ws = null;
      onChange();
    }
  }

  /** 화면으로 돌아왔거나 가려졌을 때. 받은 지 1분이 넘었으면 바로 다시 받는다 */
  function wake() {
    if (!isHidden()) for (const c of coins) if (c.at !== null && now() - c.at > MINUTE) c.at = null;
    wakeUp();
  }

  /** 마지막 날 앞까지의 결과는 기억해 두고, 현재가가 올 때는 마지막 날만 다시 계산한다 */
  function compute() {
    const slots = coins.length ? commonSlots(coins[0].bars, coins[1].bars) : 0;
    if (warmup().includes(null) || (!slots && !ckpt)) return null;
    const m15 = coins.map((c) => c.bars);
    const from = ckpt && { half: store.fromCheckpoint(ckpt, 'half'), only04: store.fromCheckpoint(ckpt, 'only04') };
    const days = Math.max(0, Math.floor((slots - 1) / SLOTS));
    const key = [meta.startDay, meta.startKrw, ckptDays(), days].join();
    if (past?.key !== key) {
      past = { key, ...makeCheckpoint({ daily: warmup(), m15, startKrw: meta.startKrw, from }, days) };
    }
    const last = m15.map((list) => list.slice(days * SLOTS, slots));
    const one = (name, withTrend) => replay({
      daily: past.daily, m15: last, startKrw: meta.startKrw, withTrend, from: past[name],
    });
    // 마지막으로 계산한 칸이 아직 끝나지 않은 봉이면 거기서 생긴 거래는 잠정이다
    const provisional = coins.some((c) => c.done < slots);
    return { half: one('half', true), only04: one('only04', false), provisional, slots: ckptDays() * SLOTS + slots };
  }

  return {
    reload, start, run, wake, compute,
    get meta() { return meta; },
    get running() { return running; },
    get status() {
      const list = meta ? plan() : [];
      return {
        ...status,
        requests: list.length,
        seconds: estimateSeconds(list, interval),
        live: Boolean(ws),
        wsFails,
        caughtUp: coins.length > 0 && coins.every((c) => c.at !== null),
        waitingFirstDay: daily.includes(null) && now() < dailyDue,
      };
    },
    /** 지우고 끝낸다. 뒤늦게 온 답이 다시 저장되지 않게 한다 */
    destroy() { stop(); store.clearAll(storage); },
    stop, replaced,
    get stopped() { return dead; },
  };
}
