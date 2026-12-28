// 봇 보유 수량 장부: 서버가 "봇이 산 수량만 매도"를 강제하기 위해 마켓별 수량을 기록한다
// 수량은 1e-8 단위 정수로 저장해 부동소수 오차를 없앤다. live(실주문)와 dry(DRY-RUN)는 장부를 나눈다
import fs from 'node:fs';
import path from 'node:path';

export const UNIT = 1e8;

export function toUnits(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n * UNIT) : 0;
}

export function fromUnits(u) {
  return (u / UNIT).toFixed(8).replace(/\.?0+$/, '') || '0';
}

function empty() {
  // cost: 마켓별로 봇이 쓴 돈(수수료 포함). 종목당 총 한도 검사에 쓴다
  // lots: 산 순서대로 [수량, 쓴 돈]. 팔 때 나중에 산 것부터 뺀다 — 일부만 팔려도 남은 코인의 원가가 바뀌지 않게
  return { version: 1, live: {}, dry: {}, pending: {}, cost: { live: {}, dry: {} }, lots: { live: {}, dry: {} } };
}

export function createLedger(file, { log = () => {} } = {}) {
  let data = empty();
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && raw.version === 1) data = { ...empty(), ...raw, cost: { ...empty().cost, ...(raw.cost || {}) }, lots: { ...empty().lots, ...(raw.lots || {}) } };
  } catch (e) {
    if (e.code !== 'ENOENT') {
      // 깨진 장부는 보관해 두고 빈 장부로 시작한다(빈 장부 = 매도 불가 쪽으로 안전)
      try { fs.renameSync(file, `${file}.bad-${Date.now()}`); } catch (e2) { /* 무시 */ }
      log('경고: 보유 수량 장부를 읽지 못해 빈 장부로 시작합니다');
    }
  }

  let saved = true;
  function write() {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch (e) { /* Windows 등 */ }
    saved = true;
  }

  /** 디스크에 쓰지 못해도 매도를 막지 않는다(다음 저장 때 다시 쓴다). 매수는 saved를 보고 보내지 않는다 */
  function save() {
    try {
      write();
    } catch (e) {
      saved = false;
      log(`경고: 보유 수량 장부를 저장하지 못했습니다(${e.code || e.name})`);
    }
  }

  const book = (name) => data[name === 'dry' ? 'dry' : 'live'];
  const lots = (name) => data.lots[name === 'dry' ? 'dry' : 'live'];
  const costs = (name) => data.cost[name === 'dry' ? 'dry' : 'live'];

  return {
    file,
    /** 마지막 변경이 디스크까지 쓰였는지 */
    get saved() { return saved; },
    get(name, market) {
      return book(name)[market] || 0;
    },
    /** krw: 이만큼의 수량에 쓴 돈(수수료 포함) */
    add(name, market, units, krw = 0) {
      if (!(units > 0)) return;
      const b = book(name);
      b[market] = (b[market] || 0) + units;
      if (krw > 0) costs(name)[market] = (costs(name)[market] || 0) + krw;
      (lots(name)[market] ||= []).push([units, krw]);
      save();
    },
    /** 수량을 빼고, 나중에 산 것부터 그만큼의 쓴 돈을 뺀다(산 기록이 없는 옛 장부는 비율대로). 뺀 돈을 돌려준다(체결되지 않으면 add로 되돌림) */
    sub(name, market, units) {
      const b = book(name);
      const c = costs(name);
      const had = b[market] || 0;
      let left = units === Infinity ? 0 : Math.max(0, had - Math.max(0, units));
      // 수량이 아주 큰 코인은 끝자리를 버리고 판다. 10억분의 1도 안 되는 나머지는 다 판 것으로 본다
      if (left < had * 1e-9) left = 0;
      const spent = c[market] || 0;
      let need = had - left;
      let qty = had;
      let keep = spent;
      const list = lots(name)[market] || [];
      while (need > 0 && list.length && left > 0) {
        const lot = list[list.length - 1];
        const n = Math.min(need, lot[0]);
        const k = lot[1] * (n / lot[0]);
        lot[0] -= n;
        lot[1] -= k;
        if (lot[0] <= 0) list.pop();
        need -= n;
        qty -= n;
        keep -= k;
      }
      keep = left > 0 && qty > 0 ? Math.max(0, keep) * (left / qty) : 0;
      if (!(left > 0)) delete lots(name)[market];
      if (left > 0) b[market] = left;
      else delete b[market];
      if (keep > 0) c[market] = keep;
      else delete c[market];
      save();
      return spent - keep;
    },
    // DRY-RUN에서 수량을 추정하지 못했을 때 표시용(-1)
    setUnknown(name, market, krw = 0) {
      book(name)[market] = -1;
      delete lots(name)[market];
      if (krw > 0) costs(name)[market] = (costs(name)[market] || 0) + krw;
      save();
    },
    /** 이 마켓에 묶인 돈: 보유분에 쓴 돈 + 결과를 기다리는 매수 */
    used(name, market) {
      const held = costs(name)[market] || 0;
      if (name === 'dry') return held;
      return held + Object.values(data.pending).reduce((a, p) => a + (p.market === market && p.side === 'bid' ? Number(p.krw) || 0 : 0), 0);
    },
    addPending(uuid, info) {
      data.pending[uuid] = info;
      save();
    },
    hasPending(uuid) {
      return !!data.pending[uuid];
    },
    /** 보내기 전에 적어 둔 주문에 업비트 주문 번호를 붙인다 */
    renamePending(from, to) {
      if (!data.pending[from]) return;
      data.pending[to] = data.pending[from];
      delete data.pending[from];
      save();
    },
    takePending(uuid) {
      const info = data.pending[uuid];
      if (!info) return null;
      delete data.pending[uuid];
      save();
      return info;
    },
    /** 체결 확인 중인 주문 [{ uuid, market, side, units, at }] */
    pendingList() {
      return Object.entries(data.pending).map(([uuid, v]) => ({ uuid, ...v }));
    },
    /** v2.17 계정 바꾸기: 모두 비우고 저장(실패하면 throw) */
    reset() {
      data = empty();
      write();
    },
    /** 실거래 장부 { 마켓: 수량(1e-8 단위) } 사본 */
    liveUnits() {
      return { ...data.live };
    },
    snapshot() {
      const fmt = (b) => Object.fromEntries(Object.entries(b).map(([m, u]) => [m, u < 0 ? '알 수 없음' : fromUnits(u)]));
      return { live: fmt(data.live), dry: fmt(data.dry), pending: Object.keys(data.pending).length, pendingMarkets: [...new Set(Object.values(data.pending).map((p) => p.market))] };
    }
  };
}
