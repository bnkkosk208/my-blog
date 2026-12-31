// 15분봉과 하루 봉. 하루는 한국 오전 9시 = UTC 0시에 시작하므로 UTC로만 나눈다.
export const DAY_MS = 86400000;
export const SLOT_MS = 900000;
export const SLOTS = 96;

export const dayOf = (ms) => Math.floor(ms / DAY_MS);
/** 그날의 몇 번째 15분 칸인지(0~95) */
export const slotOf = (ms) => Math.floor((ms - dayOf(ms) * DAY_MS) / SLOT_MS);
/** 날과 상관없이 이어지는 칸 번호 = 날×96 + 칸 */
export const tickOf = (ms) => Math.floor(ms / SLOT_MS);

export function validBar(b) {
  return Array.isArray(b) && b.length === 4 && b.every((v) => Number.isFinite(v) && v > 0)
    && b[1] >= Math.max(b[0], b[3]) && b[2] <= Math.min(b[0], b[3]);
}

/** old: 봉 배열, incoming: [[칸, 봉], …]. 같은 칸은 새 것으로 바꾸고, 못 받은 칸은 null로 둔다 */
export function mergeBars(old, incoming) {
  const out = [...old];
  for (const [i, bar] of incoming) {
    if (i < 0) continue;
    while (out.length < i) out.push(null);
    out[i] = bar;
  }
  return out;
}

/** 뒤에 받은 봉이 있는 빈 칸만 앞 종가로 채운다. 끝의 빈 칸은 아직 모르므로 버린다 */
export function fillGaps(bars, prevClose) {
  let end = bars.length;
  while (end > 0 && !bars[end - 1]) end--;
  const out = [];
  let last = prevClose;
  for (let i = 0; i < end; i++) {
    const bar = bars[i] ?? [last, last, last, last];
    out.push(bar);
    last = bar[3];
  }
  return out;
}

/** 96칸이 다 찬 날만 하루 봉으로 만든다 */
export function toDaily(m15) {
  const out = [];
  for (let at = 0; at + SLOTS <= m15.length; at += SLOTS) {
    let high = -Infinity;
    let low = Infinity;
    for (let i = at; i < at + SLOTS; i++) {
      high = Math.max(high, m15[i][1]);
      low = Math.min(low, m15[i][2]);
    }
    out.push([m15[at][0], high, low, m15[at + SLOTS - 1][3]]);
  }
  return out;
}

export function applyTick(bar, price) {
  return [bar[0], Math.max(bar[1], price), Math.min(bar[2], price), price];
}

/** 두 종목 모두 받은 칸 수 */
export const commonSlots = (btc, eth) => Math.min(btc.length, eth.length);
