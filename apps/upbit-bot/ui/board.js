// 종목 보드(v2.1) 도우미: DOM·네트워크 없음(테스트 가능한 순수 함수)

/**
 * 정지 종목의 포인트용 전략 캔들을 받을 순서(결정 M9 변경, spec-board.md).
 * 선택 종목 먼저, 나머지는 슬롯 순서. 실행 중(엔진이 P1로 받음)·마켓 없음·파라미터 오류·캐시 신선·요청 진행 중은 뺀다.
 * 같은 마켓|단위는 한 번만 넣는다. 호출하는 쪽은 맨 앞 1건만 P2로 예약하고, 끝나면 다시 계산한다(한 번에 한 건).
 * @param {{ slots:Array<{id, market}>, selectedId, isRunning:(slot)=>boolean, isValid:(slot)=>boolean,
 *   unitOf:(slot)=>string, isFresh:(market, unit)=>boolean, isPending:(market, unit)=>boolean }} o
 * @returns {Array<{ slotId, market, unit, key }>}
 */
export function planCandleLoads({ slots, selectedId, isRunning = () => false, isValid = () => true, unitOf, isFresh = () => false, isPending = () => false }) {
  const list = slots || [];
  const sel = list.filter((s) => s.id === selectedId);
  const rest = list.filter((s) => s.id !== selectedId);
  const seen = new Set();
  const out = [];
  for (const s of [...sel, ...rest]) {
    if (!s.market || isRunning(s) || !isValid(s)) continue;
    const unit = unitOf(s);
    if (!unit) continue;
    const key = `${s.market}|${unit}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (isFresh(s.market, unit) || isPending(s.market, unit)) continue;
    out.push({ slotId: s.id, market: s.market, unit, key });
  }
  return out;
}
