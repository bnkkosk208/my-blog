// 종목 보드(v2.1) 도우미: DOM·네트워크 없음(테스트 가능한 순수 함수)

/**
 * 정지 종목의 포인트용 전략 캔들을 받을 순서(결정 M9 변경, spec-board.md).
 * 선택 종목 먼저, 나머지는 슬롯 순서. 실행 중(엔진이 P1로 받음)·마켓 없음·파라미터 오류·캐시 신선·요청 진행 중은 뺀다.
 * 같은 마켓|단위는 한 번만 넣는다. 호출하는 쪽은 맨 앞 1건만 P2로 예약하고, 끝나면 다시 계산한다(한 번에 한 건).
 * @param {{ slots:Array<{id, market}>, selectedId, isRunning:(slot)=>boolean, isValid:(slot)=>boolean,
 *   unitOf:(slot)=>string|string[], isFresh:(market, unit)=>boolean, isPending:(market, unit)=>boolean }} o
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
    for (const unit of [].concat(unitOf(s) || [])) {
      const key = `${s.market}|${unit}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (isFresh(s.market, unit) || isPending(s.market, unit)) continue;
      out.push({ slotId: s.id, market: s.market, unit, key });
    }
  }
  return out;
}

// (Review) 빈 캔들 응답(신규 상장 등)이나 마감 지난 봉만 오는 경우(거래 없는 분봉)에는 캐시 규칙상 15초 뒤 다시 받게 되어
// 정지 종목 미리보기가 요청 줄을 계속 차지하고, 앞 순서의 이런 종목 2개가 뒤 종목의 첫 로드를 영영 막을 수 있다.
export const PREVIEW_RETRY_MS = 60000;
/**
 * 정지 종목 미리보기 캔들을 받은 뒤 같은 캔들을 다시 시도하기까지 쉴 시간(ms). 정상(형성 중인 봉 포함)이면 0 — 캐시 신선도(다음 마감)에 맡긴다
 * @param {Array<{t:number}>} list 정규화된 캔들(과거→최신) / unitMs 봉 길이 / now 현재 시각
 */
export function previewBackoff(list, unitMs, now) {
  const last = list && list[list.length - 1];
  if (!last) return PREVIEW_RETRY_MS;
  return now >= last.t + unitMs ? PREVIEW_RETRY_MS : 0;
}
