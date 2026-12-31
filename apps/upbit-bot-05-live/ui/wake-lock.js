// 화면 꺼짐 방지(지원하는 브라우저에서만)와 늘 보이는 실행 안내. 매매와 상관없고 네트워크 없음

/** 화면 위에 늘 보이는 한 줄. 서버가 돌리면 이 화면이 꺼져도 사고판다 */
export const runNote = ({ remote = false } = {}) => `모의투자 · ${remote ? '서버가 사고팔아요. 이 화면은 꺼도 돼요' : '이 화면이 켜져 있을 때만 사고팔아요'}`;

const NOTE = {
  on: '봇이 도는 동안 화면이 저절로 꺼지지 않게 하고 있어요.',
  unsupported: '⚠ 이 브라우저는 화면이 저절로 꺼지는 것을 막지 못해요. 휴대폰 설정에서 화면 자동 꺼짐 시간을 늘려 주세요.',
  failed: '⚠ 화면이 저절로 꺼지는 것을 막지 못했어요. 절전 모드를 끄고 화면을 켜 두세요.'
};
/** 화면 꺼짐 방지 상태의 안내. 쓰지 않을 때는 '' */
export const wakeNote = (state) => NOTE[state] || '';

/** 거절된 뒤 다시 청하는 간격 */
export const WAKE_RETRY_MS = 30 * 1000;

/**
 * 봇이 도는 동안 화면을 켜 둔다. 화면이 가려지면 브라우저가 저절로 풀므로 돌아왔을 때 set을 다시 불러야 한다
 * @param {{wakeLock?:object, isVisible:()=>boolean, onChange?:(state:string)=>void, now?:()=>number}} o wakeLock: navigator.wakeLock(없으면 지원하지 않는 브라우저)
 * @returns {{state:''|'on'|'unsupported'|'failed', set:(want:boolean)=>Promise<void>}}
 */
export function createWakeLock({ wakeLock, isVisible, onChange = () => {}, now = () => Date.now() }) {
  let want = false;
  let lock = null;
  let asking = false;
  let failedAt = -Infinity;
  let state = '';
  const to = (next) => {
    if (next === state) return;
    state = next;
    onChange(state);
  };
  const drop = (l) => Promise.resolve(l.release()).catch(() => {});

  async function set(next) {
    want = !!next;
    if (!want) {
      const held = lock;
      lock = null;
      failedAt = -Infinity;
      to('');
      if (held) await drop(held);
      return;
    }
    if (!wakeLock?.request) {
      to('unsupported');
      return;
    }
    if (lock || asking || !isVisible() || now() - failedAt < WAKE_RETRY_MS) return;
    asking = true;
    try {
      const got = await wakeLock.request('screen');
      if (!want) {
        await drop(got);
        return;
      }
      lock = got;
      failedAt = -Infinity;
      got.addEventListener('release', () => {
        if (lock !== got) return;
        lock = null;
        to('');
      });
      to('on');
    } catch (e) {
      failedAt = now();
      if (want) to('failed');
    } finally {
      asking = false;
    }
  }
  return { get state() { return state; }, set };
}
