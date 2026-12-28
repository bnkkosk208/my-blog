// .env 파서 (dotenv 미사용). KEY=VALUE, # 주석, 따옴표 제거
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const UPBIT_KEY_NAMES = Object.freeze(['UPBIT_ACCESS_KEY', 'UPBIT_SECRET_KEY']);
// 처음 상태(.env.example)와 같은 자리표시 값. 지우기는 이 값으로 되돌린다
export const KEY_PLACEHOLDERS = Object.freeze({ UPBIT_ACCESS_KEY: '여기에_액세스키', UPBIT_SECRET_KEY: '여기에_시크릿키' });
// v2.10 화면에서 넣는 업비트 키: 영문·숫자만 20~100자(줄바꿈·=·#·따옴표·공백 불가 → .env에 다른 줄을 끼워 넣을 수 없음)
export const UPBIT_KEY_RE = /^[A-Za-z0-9]{20,100}$/;

export function parseEnv(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const i = s.indexOf('=');
    if (i < 1) continue;
    const key = s.slice(0, i).trim();
    let val = s.slice(i + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    out[key] = val;
  }
  return out;
}

// 파일 값보다 실제 환경변수를 우선한다(systemd Environment= 등).
// v2.10: 업비트 키가 실행 환경에 있으면 .env를 고쳐도 무시되므로 keysFromProcessEnv로 따로 알아내 화면 수정을 막는다
export function loadEnv(file, processEnv = process.env) {
  let fromFile = {};
  try {
    fromFile = parseEnv(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    fromFile = {};
  }
  return { ...fromFile, ...processEnv };
}

/** 실행 환경(process.env)에 업비트 키가 박혀 있는지(값이 비었거나 자리표시면 아님) */
export function keysFromProcessEnv(processEnv = process.env) {
  return UPBIT_KEY_NAMES.some((k) => {
    const v = String(processEnv?.[k] ?? '').trim();
    return !!v && !v.startsWith('여기에');
  });
}

/** 같은 폴더에 임시 파일(600)로 쓴 뒤 rename으로 바꿔치기 — 쓰다가 꺼져도 .env가 반쯤 깨지지 않는다 */
export function writeFileAtomic(file, text) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch (e) { /* Windows */ }
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) { /* 없음 */ }
    throw e;
  }
  try { fs.chmodSync(file, 0o600); } catch (e) { /* Windows에서는 효과가 제한적 */ }
}

const readOr = (file, d = '') => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return d;
    throw e;
  }
};

// 이름은 코드 안에서만 정한다(정규식 특수문자 없음). 값에는 줄바꿈이 없어야 한다
function replaceLines(text, pairs) {
  let next = text;
  for (const [key, value] of pairs) {
    if (!/^[A-Z0-9_]+$/.test(key)) throw new Error('bad_key_name');
    if (/[\r\n]/.test(String(value))) throw new Error('bad_value');
    // 같은 이름 줄이 여러 개면 parseEnv는 마지막 줄을 쓴다 — 첫 줄만 바꾸면 재시작 때 옛 키가 되살아나므로 모두 바꾼다(Review)
    const re = new RegExp(`^[ \\t]*${key}[ \\t]*=.*$`, 'gm');
    const line = `${key}=${value}`;
    next = new RegExp(re.source, 'm').test(next) ? next.replace(re, () => line) : `${next.replace(/\n?$/, '\n')}${line}\n`;
  }
  return next;
}

// .env의 KEY=값 한 줄을 바꾸거나(없으면) 끝에 추가한다(원자적 쓰기)
export function setEnvValue(file, key, value) {
  writeFileAtomic(file, replaceLines(fs.readFileSync(file, 'utf8'), [[key, value]]));
}

// v2.8 .env에서 KEY=값 줄을 지운다(REMOTE_PIN 평문을 해시로 바꾼 뒤)
export function removeEnvKey(file, key) {
  if (!/^[A-Z0-9_]+$/.test(key)) throw new Error('bad_key_name');
  const text = fs.readFileSync(file, 'utf8');
  const re = new RegExp(`^\\s*${key}\\s*=.*(\\r?\\n|$)`, 'gm');
  const next = text.replace(re, '');
  if (next !== text) writeFileAtomic(file, next);
}

/**
 * v2.10 업비트 키 두 줄만 한 번에 바꾼다. 키 이름은 여기 고정 — 다른 .env 줄은 글자 하나 바뀌지 않는다
 * 값은 영문·숫자 20~100자만(아니면 throw). 백업 파일은 만들지 않는다
 */
export function setUpbitKeys(file, access, secret) {
  if (!UPBIT_KEY_RE.test(String(access)) || !UPBIT_KEY_RE.test(String(secret))) throw new Error('bad_key_format');
  writeFileAtomic(file, replaceLines(readOr(file), [['UPBIT_ACCESS_KEY', access], ['UPBIT_SECRET_KEY', secret]]));
}

/**
 * v2.17 .env 백업(<.env>.bak*)에 남은 옛 업비트 키 두 줄만 처음 상태로 비운다(다른 줄·파일은 그대로, 없는 줄은 만들지 않음)
 * @returns {number} 고치지 못한 파일 수
 */
export function scrubEnvBackups(file) {
  const dir = path.dirname(file);
  const base = `${path.basename(file)}.bak`;
  let failed = 0;
  let names = [];
  try {
    const found = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.name.startsWith(base));
    names = found.filter((d) => d.isFile()).map((d) => d.name);
    failed = found.length - names.length; // 폴더·링크는 고치지 않고 '못 지움'으로 알린다(Review)
  } catch (e) {
    return 0;
  }
  for (const n of names) {
    const f = path.join(dir, n);
    try {
      const text = fs.readFileSync(f, 'utf8');
      const next = UPBIT_KEY_NAMES.reduce((t, k) => t.replace(new RegExp(`^[ \\t]*${k}[ \\t]*=.*$`, 'gm'), () => `${k}=${KEY_PLACEHOLDERS[k]}`), text);
      if (next !== text) writeFileAtomic(f, next);
    } catch (e) {
      failed += 1;
    }
  }
  return failed;
}

/** v2.10 업비트 키 두 줄을 처음 상태(여기에_…)로 되돌린다 */
export function clearUpbitKeys(file) {
  writeFileAtomic(file, replaceLines(readOr(file), UPBIT_KEY_NAMES.map((k) => [k, KEY_PLACEHOLDERS[k]])));
}

// ---------- v0.6 화면에서 넣는 카카오 앱 키 ----------
export const KAKAO_KEY_NAMES = Object.freeze(['KAKAO_REST_API_KEY', 'KAKAO_CLIENT_SECRET']);
// 업비트 키와 같은 이유로 영문·숫자만 받는다(.env에 다른 줄을 끼워 넣을 수 없음)
export const KAKAO_KEY_RE = /^[A-Za-z0-9]{20,100}$/;

/** 실행 환경에 카카오 키가 박혀 있으면 .env를 고쳐도 재시작 뒤 무시된다 */
export function kakaoKeysFromProcessEnv(processEnv = process.env) {
  return KAKAO_KEY_NAMES.some((k) => !!String(processEnv?.[k] ?? '').trim());
}

export function setKakaoKeys(file, restKey, clientSecret) {
  if (!KAKAO_KEY_RE.test(String(restKey)) || !KAKAO_KEY_RE.test(String(clientSecret))) throw new Error('bad_key_format');
  writeFileAtomic(file, replaceLines(readOr(file), [['KAKAO_REST_API_KEY', restKey], ['KAKAO_CLIENT_SECRET', clientSecret]]));
}

export function clearKakaoKeys(file) {
  writeFileAtomic(file, replaceLines(readOr(file), KAKAO_KEY_NAMES.map((k) => [k, ''])));
}
