// 실거래용 로컬 서버: 정적 파일 서빙 + /api/* 업비트 프록시. 127.0.0.1에만 바인딩
// 실행: cd apps/upbit-bot-05-live/server && cp .env.example .env && node server.js
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadEnv, setEnvValue, removeEnvKey, setUpbitKeys, clearUpbitKeys, scrubEnvBackups, keysFromProcessEnv, UPBIT_KEY_RE, KAKAO_KEY_RE, kakaoKeysFromProcessEnv, setKakaoKeys, clearKakaoKeys } from './env.js';
import { buildQuery, makeJwt, decodeJwtUnsigned } from './upbit-auth.js';
import { createLedger, toUnits, fromUnits } from './ledger.js';
import { createKakao, sanitizeText, ID_RE as NOTIFY_ID_RE } from './kakao.js';
import { createEngineHost, remoteGate } from './engine-host.js';
import { SWITCH_PHRASE, PENDING_RECENT_MS, hashAccessKey, newEpoch, dataFiles, createAccount, readMarker, writeMarker, removeMarker, wipeCopies, verifyWiped, finishAccountSwitch } from './account-switch.js';
import { START_MARKETS, marketAllowed, slotInfo } from '../lib/slots.js';
import { createRemoteAuth, hashPin, weakPin, PIN_RE, deviceCookie, clearDeviceCookie, cleanDeviceName } from './devices.js';

export const VERSION = '0.1.0';
// /health로 다른 봇과 구분한다
export const APP_ID = 'upbit-bot-05-live';
// v2.5 engine: 서버에서 봇 실행(탭을 닫아도 계속) · v2.8 remote: 휴대폰·외부에서 접속(Tailscale serve)
// v2.10 keys: 화면(설정 › 업비트 키)에서 업비트 키 넣기·바꾸기·지우기(쓰기 전용)
// v2.17 account-switch: 다른 계정 키로 바꾸면서 기록을 모두 초기화
export const FEATURES = ['notify', 'engine', 'remote', 'keys', 'account-switch', 'kakao-setup'];
// 공식 문서 확인 필요(spec 11장 5번): 미체결 조회 경로, 주문 엔드포인트
const UPBIT_API = 'https://api.upbit.com';
const OPEN_ORDERS_PATH = '/v1/orders/open';
// 키 목록·만료일 조회 — 공식 문서 확인 필요
const API_KEYS_PATH = '/v1/api_keys';
const KEY_EXPIRE_WARN_DAYS = 14;
const MIN_ORDER_KRW = 5000;
const FEE_RATE = 0.0005;
const MAX_BODY = 4 * 1024;
// v2.5 서버 실행으로 옮길 때 설정·봇 상태·모의 계좌·로그(모드마다 최근 2,000건)를 한 번에 보낸다
const ENGINE_MAX_BODY = 4 * 1024 * 1024;
const REQUEST_ID_MS = 30 * 1000;
const UPSTREAM_TIMEOUT_MS = 10000;
const TOKEN_MAX_FAIL = 5;
const TOKEN_LOCK_MS = 60 * 1000;
// v2.10 화면 키 입력: 본문 1KB, 10분에 5번(채널별)
/** 결과를 모르는 주문이 이만큼 지나도 업비트에 없으면 접수되지 않은 것으로 본다 */
const PENDING_LOST_MS = 60 * 1000;
const KEYS_MAX_BODY = 1024;
const KEYS_RATE_MAX = 5;
const KEYS_RATE_MS = 10 * 60 * 1000;
// v2.17 계정 바꾸기: 진행 중 작업을 기다리는 시간, 카카오 알림을 기다리는 시간
const SWITCH_IDLE_MS = 15 * 1000;
const SWITCH_NOTIFY_MS = 5 * 1000;
// 업비트 오류 이름 → 이유(공식 문서 확인 필요)
const KEY_ERR_REASON = {
  invalid_access_key: 'invalid_key',
  jwt_verification: 'invalid_key',
  invalid_query_payload: 'invalid_key',
  no_authorization_ip: 'ip_not_allowed',
  expired_access_key: 'expired',
  out_of_scope: 'no_permission'
};
const KEY_REASON_MSG = {
  invalid_key: '키가 맞지 않아요. 복사할 때 빠진 글자가 없는지 확인하세요. Access와 Secret이 바뀌어 들어가지 않았는지도 보세요.',
  ip_not_allowed: '업비트에 등록한 허용 IP가 이 서버 주소와 달라요. 업비트 Open API 관리에서 허용 IP를 서버 고정 IP(Lightsail › 네트워킹)로 바꾸세요. PC에서 돌리면 PC의 공인 IP입니다.',
  expired: '만료된 키예요. 업비트에서 새로 발급하세요.',
  no_order_read: '"주문조회" 권한이 없어요. 체결을 확인하지 못하면 팔 수 없으니 자산조회·주문조회·주문하기를 체크한 키를 넣으세요.',
  no_permission: '"자산조회" 권한이 없어요. 키를 만들 때 자산조회·주문조회·주문하기를 체크하세요(출금은 절대 체크하지 마세요).',
  unknown: '업비트가 키를 받아 주지 않았어요. 키·권한·허용 IP를 확인하세요.'
};
const CLOCK_HINT = ' 서버 시간이 크게 틀리면 인증이 실패할 수 있어요(서버 시계를 맞추세요).';

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(SERVER_DIR, '..');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon'
};

const isPlaceholder = (v) => !v || v.startsWith('여기에');
// 'https://example.github.io' 처럼 경로 없는 https 출처만 허용
const ORIGIN_RE = /^https:\/\/[a-z0-9.-]+(:\d{1,5})?$/;

export function parsePagesOrigin(v) {
  const o = String(v || '').trim().replace(/\/$/, '').toLowerCase();
  return ORIGIN_RE.test(o) ? o : '';
}

// v2.8 원격 접속 주소(Host): 포트 없는 이름 또는 이름:포트. 소문자로 비교
const REMOTE_HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d{1,5})?$/;

const clampInt = (v, min, max, d) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= min && n <= max ? n : d;
};

/** v2.8 원격 접속 설정. REMOTE_ENABLED=false(기본)면 enabled=false — 지금과 같게 동작 */
export function loadRemoteConfig(env) {
  const warnings = [];
  const hosts = new Set();
  for (const raw of String(env.REMOTE_HOSTS || '').split(',')) {
    const h = raw.trim().toLowerCase().replace(/^https:\/\//, '').replace(/\/$/, '');
    if (!h) continue;
    if (!REMOTE_HOST_RE.test(h)) {
      warnings.push(`REMOTE_HOSTS의 "${h}"는 주소 형식이 아니라 무시합니다`);
      continue;
    }
    if (!/\.ts\.net(:\d+)?$/.test(h)) warnings.push(`REMOTE_HOSTS의 "${h}"는 Tailscale(.ts.net) 주소가 아닙니다 — 인터넷에 공개된 주소라면 위험해요`);
    hosts.add(h);
  }
  const flag = String(env.REMOTE_ENABLED || '').trim().toLowerCase() === 'true';
  if (flag && !hosts.size) warnings.push('REMOTE_ENABLED=true지만 REMOTE_HOSTS가 비어 있어 원격 접속을 끕니다');
  const pinRaw = String(env.REMOTE_PIN || '').trim();
  let pinHash = String(env.REMOTE_PIN_HASH || '').trim();
  if (!pinHash && pinRaw) {
    if (!PIN_RE.test(pinRaw)) warnings.push('REMOTE_PIN은 6~12자리 숫자여야 해요 — PIN 없이 시작합니다(원격 실거래 동작은 막힘)');
    else if (weakPin(pinRaw)) warnings.push('REMOTE_PIN에 같은 숫자 반복·연속 숫자는 쓸 수 없어요 — PIN 없이 시작합니다');
    else pinHash = hashPin(pinRaw);
  }
  return {
    enabled: flag && hosts.size > 0,
    hosts,
    requireIdentity: String(env.REMOTE_REQUIRE_TS_IDENTITY ?? 'true').trim().toLowerCase() !== 'false',
    allowedLogins: new Set(String(env.REMOTE_ALLOWED_LOGINS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)),
    pinHash,
    deviceDays: clampInt(env.REMOTE_DEVICE_DAYS, 1, 90, 30),
    idleDays: clampInt(env.REMOTE_IDLE_DAYS, 1, 90, 7),
    warnings
  };
}

/** 허용 Host 집합(포트 없는 이름이면 이름:443도)과 같은 출처(https://이름) 집합 */
export function remoteHostSets(remote) {
  const hosts = new Set();
  const origins = new Set();
  for (const h of remote.hosts) {
    hosts.add(h);
    const bare = h.replace(/:443$/, '');
    if (!/:\d+$/.test(bare)) hosts.add(`${bare}:443`);
    hosts.add(bare);
    origins.add(`https://${bare}`);
  }
  return { hosts, origins };
}

/** .env의 REMOTE_PIN(평문)을 scrypt 해시(REMOTE_PIN_HASH)로 바꾸고 평문 줄을 지운다 */
export function migrateRemotePin(envFile, env) {
  const raw = String(env.REMOTE_PIN || '').trim();
  if (!raw) return { changed: false };
  if (!PIN_RE.test(raw) || weakPin(raw)) return { changed: false };
  const h = hashPin(raw);
  setEnvValue(envFile, 'REMOTE_PIN_HASH', h);
  removeEnvKey(envFile, 'REMOTE_PIN');
  env.REMOTE_PIN_HASH = h;
  delete env.REMOTE_PIN;
  return { changed: true };
}

// v2.8 원격 화면 CSP: HTML 안 인라인 스크립트(테마·file:// 안내·importmap)와 인라인 이벤트 속성은 해시로만 허용
const cspCache = new Map();
export function htmlCsp(html) {
  const text = String(html);
  const hit = cspCache.get(text);
  if (hit) return hit;
  const b64 = (s) => `'sha256-${crypto.createHash('sha256').update(s, 'utf8').digest('base64')}'`;
  const scripts = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(text))) {
    if (/\bsrc\s*=/.test(m[1])) continue;
    scripts.push(b64(m[2]));
  }
  const handlers = [];
  const ar = /\son[a-z]+="([^"]*)"/gi;
  while ((m = ar.exec(text))) handlers.push(b64(m[1]));
  const scriptSrc = ["'self'", ...new Set(scripts), ...(handlers.length ? ["'unsafe-hashes'", ...new Set(handlers)] : [])].join(' ');
  const csp = `default-src 'self'; connect-src 'self' https://api.upbit.com wss://api.upbit.com; script-src ${scriptSrc}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;
  if (cspCache.size > 20) cspCache.clear();
  cspCache.set(text, csp);
  return csp;
}

/** ALLOWED_MARKETS: 이 봇의 두 종목(비트코인·이더리움) 가운데 허용할 것. 비어 있으면 둘 다, 다른 종목이나 '*'는 넓히지 않고 뺀다 */
export function parseAllowedMarkets(v) {
  if (!String(v || '').trim()) return [...START_MARKETS];
  const list = String(v).split(',').map((s) => s.trim().toUpperCase());
  return START_MARKETS.filter((m) => list.includes(m));
}

/**
 * @param {object} env loadEnv 결과(.env + 실행 환경)
 * @param {{processEnv?: object}} [o] 실행 환경(process.env). 여기에 업비트 키가 있으면 keySource='env'(화면에서 못 바꿈)
 */
export function loadConfig(env, { processEnv = process.env } = {}) {
  const port = Number(env.PORT) || 8787;
  const keyConfigured = !isPlaceholder(env.UPBIT_ACCESS_KEY) && !isPlaceholder(env.UPBIT_SECRET_KEY);
  return {
    remote: loadRemoteConfig(env),
    port,
    dryRun: String(env.DRY_RUN ?? 'true').toLowerCase() !== 'false',
    accessKey: env.UPBIT_ACCESS_KEY || '',
    secretKey: env.UPBIT_SECRET_KEY || '',
    keyConfigured,
    // v2.10 키가 어디서 왔는지: 'env'(실행 환경 — .env를 고쳐도 무시됨) / 'file'(.env) / 'none'
    keySource: keysFromProcessEnv(processEnv) ? 'env' : keyConfigured ? 'file' : 'none',
    maxOrderKrw: Number(env.MAX_ORDER_KRW) || 100000,
    // 종목 하나에 묶일 수 있는 돈(수수료 포함). 화면 설정과 별개로 서버가 막는다
    maxMarketKrw: Number(env.MAX_MARKET_KRW) || 500000,
    dailyMaxOrders: Number(env.DAILY_MAX_ORDERS) || 8,
    allowedMarkets: parseAllowedMarkets(env.ALLOWED_MARKETS),
    localToken: env.LOCAL_TOKEN || crypto.randomBytes(24).toString('base64url'),
    pagesOrigin: parsePagesOrigin(env.ALLOWED_PAGES_ORIGIN),
    // v2.4 카카오톡 매매 알림(선택)
    kakaoRestKey: isPlaceholder(env.KAKAO_REST_API_KEY) ? '' : String(env.KAKAO_REST_API_KEY).trim(),
    kakaoClientSecret: isPlaceholder(env.KAKAO_CLIENT_SECRET) ? '' : String(env.KAKAO_CLIENT_SECRET).trim(),
    kakaoKeysFromEnv: kakaoKeysFromProcessEnv(processEnv),
    kakaoRedirectUri: String(env.KAKAO_REDIRECT_URI || '').trim() || `http://localhost:${port}/kakao/callback`,
    kakaoLinkUrl: String(env.KAKAO_LINK_URL || '').trim() || `http://localhost:${port}/`,
    notifyDailyMax: Number(env.NOTIFY_DAILY_MAX) > 0 ? Math.floor(Number(env.NOTIFY_DAILY_MAX)) : 100,
    get allowPagesOrigin() {
      return !!this.pagesOrigin;
    }
  };
}

function kstDateKey(now = Date.now()) {
  return new Date(now + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

function digest(s) {
  return crypto.createHash('sha256').update(String(s)).digest();
}

const REMOTE_NOTIFY_ROUTES = new Set(['GET /api/notify/status', 'POST /api/notify/test', 'POST /api/notify/kakao/login', 'POST /api/notify/kakao/disconnect', 'POST /api/notify/kakao/keys', 'DELETE /api/notify/kakao/keys']);
const NUM_RE = /^\d+(\.\d+)?$/;
const MARKET_RE = /^[A-Z]{2,5}-[A-Z0-9]{1,15}$/;
const UUID_RE = /^[0-9a-fA-F-]{36}$/;
const VOLUME_RE = /^\d+(\.\d{1,8})?$/;
// DRY-RUN 장부는 서버가 추정한 수량이라 브라우저 추정과 가격 차이만큼 어긋날 수 있다
const DRY_TOLERANCE = 1.02;
const IDENT_RE = /^[A-Za-z0-9_.:-]{1,100}$/;

export function createApp(config, {
  fetchImpl = globalThis.fetch,
  log = console.log,
  ledgerFile = path.join(SERVER_DIR, 'data', 'positions.json'),
  kakaoTokenFile = path.join(path.dirname(ledgerFile), 'kakao-token.json'),
  kakaoFetch = fetchImpl,
  now = () => Date.now(),
  pollMs = 1000,
  pollMax = 15,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  // v2.5 서버 엔진(기본: 장부와 같은 폴더의 engine.json)
  engineFile = path.join(path.dirname(ledgerFile), 'engine.json'),
  publicFetch = fetchImpl,
  WebSocketImpl = globalThis.WebSocket || null,
  engineTickMs = 1000,
  enginePollMs,
  // 시험용: 서버 엔진이 이 서버로 주문을 보내는 길과, 체결을 확인하는 간격 { pollMs, pollMax }
  ordersFetch,
  orderPoll,
  kakaoImpl = null,
  // v2.8 원격 접속(기본: 장부와 같은 폴더)
  devicesFile = path.join(path.dirname(ledgerFile), 'devices.json'),
  auditFile = path.join(path.dirname(ledgerFile), 'remote-audit.log'),
  // v2.10 화면에서 넣은 업비트 키를 쓰는 파일
  envFile = path.join(SERVER_DIR, '.env'),
  // v2.17 시험용: 계정 바꾸기의 각 단계 직전에 부른다(throw하면 그 단계가 실패한 것으로 본다)
  onSwitchStep = () => {}
} = {}) {
  const hosts = new Set([`127.0.0.1:${config.port}`, `localhost:${config.port}`]);
  const sameOrigins = new Set([...hosts].map((h) => `http://${h}`));
  const remoteCfg = config.remote || loadRemoteConfig({});
  const { hosts: remoteHosts, origins: remoteOrigins } = remoteHostSets(remoteCfg);
  const remoteAuth = createRemoteAuth({ devicesFile, auditFile, pinHash: remoteCfg.pinHash, deviceDays: remoteCfg.deviceDays, idleDays: remoteCfg.idleDays, now, log });
  const tokenDigest = digest(config.localToken);
  const auth = { fails: 0, lockedUntil: 0 };
  const daily = { date: kstDateKey(now()), count: 0 };
  const identifiers = new Set();
  const sendingBids = new Map(); // 업비트로 보내는 중인 매수 금액(동시 요청이 한도를 함께 넘지 않게)
  const ledger = createLedger(ledgerFile, { log });
  // v2.17 계정 표시값. 처음 쓰는 버전이면 지금 키를 이 기록의 키로 본다
  const dataDir = path.dirname(ledgerFile);
  const switchFiles = { dir: dataDir, ledgerFile, engineFile, devicesFile, auditFile, kakaoTokenFile };
  const account = createAccount(dataDir, { log });
  if (config.keyConfigured) account.assume(hashAccessKey(config.accessKey));
  let ordersInFlight = 0;
  // busy: 요청 처리 중 · locked: 주문·엔진 조작 거부 · job: 지우다 멈춘 초기화(다시 누르면 이어서)
  const sw = { busy: false, locked: false, job: null };
  const kakao = createKakao({
    restKey: config.kakaoRestKey,
    clientSecret: config.kakaoClientSecret,
    redirectUri: config.kakaoRedirectUri,
    linkUrl: config.kakaoLinkUrl,
    tokenFile: kakaoTokenFile,
    dailyMax: config.notifyDailyMax,
    fetchImpl: kakaoFetch,
    now,
    timeoutMs: UPSTREAM_TIMEOUT_MS,
    log
  });
  const notifier = kakaoImpl || kakao;
  // v2.5 서버 엔진. 루프백 주문은 X-Engine-Key(서버 시작 때 무작위, 메모리에만)로 서버 엔진 요청임을 알린다
  const engineKey = crypto.randomBytes(24).toString('base64url');
  const engineKeyDigest = digest(engineKey);
  /** 오늘 더 받는 매수 횟수(DAILY_MAX_ORDERS) */
  const buysLeft = () => Math.max(0, config.dailyMaxOrders - (daily.date === kstDateKey(now()) ? daily.count : 0));
  const serverInfo = { get buysLeft() { return buysLeft(); }, keyConfigured: config.keyConfigured, allowedMarkets: config.allowedMarkets, dryRun: config.dryRun, maxOrderKrw: config.maxOrderKrw, maxMarketKrw: config.maxMarketKrw };
  const engine = createEngineHost({
    file: engineFile,
    fetchImpl: publicFetch,
    WebSocketImpl,
    kakao: notifier,
    getLiveBase: () => `http://127.0.0.1:${config.port}`,
    localToken: config.localToken,
    engineKey,
    // 복사본이 아니라 같은 객체 — v2.10 화면에서 키를 바꾸면 keyConfigured를 여기서 함께 고친다
    serverInfo,
    getEpoch: () => account.epoch,
    getAccountWarning: () => accountWarning(),
    now,
    log,
    tickMs: engineTickMs,
    ...(enginePollMs ? { pollMs: enginePollMs } : {}),
    ...(ordersFetch ? { ordersFetch } : {}),
    ...(orderPoll ? { orderPoll } : {}),
    version: VERSION
  });
  const requestIds = new Map(); // requestId → { at, promise } (같은 조작 중복 클릭 30초)
  const fromEngine = (req) => {
    const k = req.headers['x-engine-key'];
    return typeof k === 'string' && !!k && crypto.timingSafeEqual(digest(k), engineKeyDigest);
  };

  function send(res, status, body, headers = {}) {
    const data = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...headers
    });
    res.end(data);
  }

  const fail = (res, status, code, message, headers) => send(res, status, { ok: false, status, code, message }, headers);

  function corsHeaders(origin) {
    if (config.pagesOrigin && origin === config.pagesOrigin) {
      return {
        'Access-Control-Allow-Origin': config.pagesOrigin,
        Vary: 'Origin',
        'Access-Control-Allow-Headers': 'Content-Type, X-Local-Token, X-Account-Epoch',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE',
        'Access-Control-Allow-Private-Network': 'true'
      };
    }
    return {};
  }

  function checkToken(req) {
    const now = Date.now();
    if (now < auth.lockedUntil) return 'locked';
    const given = req.headers['x-local-token'];
    if (typeof given === 'string' && given && crypto.timingSafeEqual(digest(given), tokenDigest)) {
      auth.fails = 0;
      return 'ok';
    }
    auth.fails += 1;
    if (auth.fails >= TOKEN_MAX_FAIL) {
      auth.fails = 0;
      auth.lockedUntil = now + TOKEN_LOCK_MS;
    }
    return 'bad';
  }

  function readBody(req, limit = MAX_BODY) {
    return new Promise((resolve, reject) => {
      let size = 0;
      let chunks = [];
      req.on('data', (c) => {
        if (!chunks) return; // 한도 초과 후에는 버리면서 끝까지 읽는다
        size += c.length;
        if (size > limit) {
          chunks = null;
          reject(Object.assign(new Error('too_large'), { status: 413 }));
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (chunks) resolve(Buffer.concat(chunks).toString('utf8'));
      });
      req.on('error', reject);
    });
  }

  async function upbit(method, pathname, params, extra = {}) {
    const qs = buildQuery(params);
    const jwt = makeJwt({ accessKey: config.accessKey, secretKey: config.secretKey, qs });
    const hasQuery = (method === 'GET' || method === 'DELETE') && qs;
    const url = `${UPBIT_API}${pathname}${hasQuery ? `?${qs}` : ''}`;
    if (extra.dry) {
      const { header, payload } = decodeJwtUnsigned(jwt);
      // 응답에 키 값이 나가지 않도록 가린다
      payload.access_key = '(숨김)';
      return {
        status: 200,
        body: { ok: true, dryRun: true, request: { method, url, body: method === 'POST' ? params : null, queryHash: payload.query_hash || null, jwtHeaderPayload: { header, payload } } }
      };
    }
    let r;
    try {
      r = await fetchImpl(url, {
        method,
        headers: { Authorization: `Bearer ${jwt}`, Accept: 'application/json', ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
        body: method === 'POST' ? JSON.stringify(params) : undefined,
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
      });
    } catch (e) {
      return { status: 502, body: { ok: false, status: 502, code: 'upstream_unreachable', message: '업비트 서버에 연결할 수 없습니다' } };
    }
    let data = null;
    try { data = await r.json(); } catch (e) { data = null; }
    const remaining = r.headers.get('remaining-req');
    const headers = remaining ? { 'Remaining-Req': remaining } : {};
    if (!r.ok) {
      return {
        status: r.status,
        headers,
        body: { ok: false, status: r.status, code: data?.error?.name || `upbit_${r.status}`, message: data?.error?.message || '업비트 요청 실패' }
      };
    }
    // 받다가 끊긴 답: 잔고가 비었다거나 주문이 잘 됐다고 읽지 않게 결과를 모르는 것으로 본다
    if (data == null) return { status: 502, headers, body: { ok: false, status: 502, code: 'upstream_unreachable', message: '업비트의 답을 끝까지 받지 못했습니다' } };
    return { status: 200, headers, body: { ok: true, data } };
  }

  function validateOrder(b) {
    if (!b || typeof b !== 'object') return '바디가 올바르지 않습니다';
    // 어느 몫의 주문인지 모르면 다른 몫의 코인을 팔 수 있어 받지 않는다
    if (typeof b.slot !== 'string' || slotInfo(b.slot)?.market !== b.market) return ['slot_mismatch', '봇 ID가 없거나 종목과 맞지 않습니다'];
    // 허용 마켓에서 뺀 뒤에도 봇이 산 것은 팔 수 있어야 한다(수량은 아래에서 장부로 막는다)
    const mine = () => b.side === 'ask' && (ledger.get(config.dryRun ? 'dry' : 'live', b.slot) !== 0 || ledger.pendingList().some((p) => p.slot === b.slot));
    if (!MARKET_RE.test(String(b.market)) || !(marketAllowed(config.allowedMarkets, b.market) || mine())) return ['market_not_allowed', '허용되지 않은 마켓입니다'];
    if (typeof b.identifier !== 'string' || !IDENT_RE.test(b.identifier)) return 'identifier 형식 오류';
    if (identifiers.has(b.identifier)) return ['duplicate_identifier', '이미 처리한 identifier입니다'];
    if (b.side === 'bid') {
      if (b.ord_type !== 'price' || b.volume != null) return '시장가 매수는 ord_type=price, price만 허용합니다';
      if (!NUM_RE.test(String(b.price))) return 'price 형식 오류';
      const p = Number(b.price);
      if (p < MIN_ORDER_KRW) return ['under_min_total_bid', `최소 주문금액 ${MIN_ORDER_KRW}원 미만입니다`];
      if (p > config.maxOrderKrw) return ['over_max_order', `1회 최대 주문금액 ${config.maxOrderKrw}원 초과입니다`];
      const used = ledger.used(config.dryRun ? 'dry' : 'live', b.market) + (sendingBids.get(b.market) || 0);
      if (config.maxMarketKrw > 0 && used + p * (1 + FEE_RATE) > config.maxMarketKrw + 1) {
        return ['over_market_budget', `종목당 총 투자 한도 ${config.maxMarketKrw}원 초과입니다(이미 ${Math.round(used)}원)`];
      }
    } else if (b.side === 'ask') {
      if (b.ord_type !== 'market' || b.price != null) return '시장가 매도는 ord_type=market, volume만 허용합니다';
      if (!VOLUME_RE.test(String(b.volume)) || !(Number(b.volume) > 0)) return 'volume 형식 오류(소수 8자리까지)';
    } else {
      return 'side는 bid 또는 ask여야 합니다';
    }
    // 일일 한도는 매수에만 적용한다. 매도(청산)는 막지 않는다
    if (b.side === 'bid') {
      if (daily.date !== kstDateKey(now())) {
        daily.date = kstDateKey(now());
        daily.count = 0;
      }
      if (daily.count >= config.dailyMaxOrders) return ['daily_limit', `서버 일일 최대 매수 횟수(${config.dailyMaxOrders}) 초과 — 매도(청산)는 계속 가능합니다`];
    }
    return null;
  }

  const isFinal = (o) => o && (o.state === 'done' || o.state === 'cancel');

  // 체결 확정: 매수는 체결 수량만큼 장부 증가, 매도는 미리 뺀 수량 중 미체결분을 되돌린다
  function settle(uuid, order) {
    const info = ledger.takePending(uuid);
    if (!info) return;
    const executed = toUnits(order.executed_volume);
    if (info.side === 'bid') {
      const funds = (order.trades || []).reduce((a, t) => a + (Number(t.funds) || 0), 0);
      ledger.add('live', info.slot, executed, funds > 0 ? funds + (Number(order.paid_fee) || 0) : Number(info.krw) || 0);
      log(`장부: ${info.slot} ${info.market} 매수 체결 +${fromUnits(executed)}`);
    } else {
      const refund = Math.max(0, info.units - executed);
      if (refund > 0) ledger.add('live', info.slot, refund, info.units > 0 ? (Number(info.krw) || 0) * (refund / info.units) : 0);
      log(`장부: ${info.slot} ${info.market} 매도 체결 ${fromUnits(executed)}${refund > 0 ? `, 미체결 ${fromUnits(refund)} 복구` : ''}`);
    }
  }

  // 주문은 보내기 전에 'id:<identifier>'로 적어 두고, 업비트가 받으면 주문 번호(uuid)로 바꾼다.
  // 응답을 못 받았거나 그 사이 꺼져도 identifier로 업비트에 물어 장부를 맞출 수 있다
  const intentKey = (identifier) => `id:${identifier}`;
  const isIntent = (key) => key.startsWith('id:');

  /** 확인 중인 주문을 한 번 조회해 끝났으면 장부에 반영한다. @returns 'done' | 'open' | 'missing'(업비트에 없음) | 'unknown' */
  async function lookupPending(key) {
    const r = await upbit('GET', '/v1/order', isIntent(key) ? { identifier: key.slice(3) } : { uuid: key });
    if (r.status === 200 && isFinal(r.body.data)) {
      settle(key, r.body.data);
      return 'done';
    }
    if (r.status === 200) return 'open';
    return r.status === 404 && r.body.code === 'order_not_found' ? 'missing' : 'unknown';
  }

  /** 보낸 지 60초가 지나도 업비트에 없는 주문은 접수되지 않은 것이다: 매수는 버리고 매도는 뺀 수량을 되돌린다. 그 전에는 늦게 접수될 수 있어 그대로 둔다 */
  function dropLost(key) {
    const p = ledger.pendingList().find((x) => x.uuid === key);
    if (!p || !isIntent(key) || now() - (Number(p.at) || 0) < PENDING_LOST_MS) return false;
    settle(key, { executed_volume: '0' });
    return true;
  }

  // 브라우저와 별개로 서버도 체결을 확인한다(브라우저 탭이 닫혀도 장부가 맞도록)
  async function confirmOrder(key) {
    let last = 'unknown';
    for (let i = 0; i < pollMax; i++) {
      await sleep(pollMs);
      if (!ledger.hasPending(key)) return;
      last = await lookupPending(key);
      if (last === 'done') return;
    }
    if (last === 'missing' && dropLost(key)) return;
    log('경고: 주문 체결을 아직 확인하지 못했습니다 — 다음 매도 때나 서버를 다시 켤 때 다시 확인합니다');
  }

  // 결과를 모르는 주문을 모두 업비트에 다시 묻는다. 묻는 중이면 겹쳐 묻지 않는다
  let confirming = null;
  function confirmPending() {
    if (!config.keyConfigured) return Promise.resolve([]);
    confirming ||= Promise.all(ledger.pendingList().map((x) => confirmOrder(x.uuid).catch(() => {}))).finally(() => { confirming = null; });
    return confirming;
  }

  async function dryEstimateUnits(market, krw) {
    try {
      const r = await fetchImpl(`${UPBIT_API}/v1/ticker?markets=${encodeURIComponent(market)}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(3000)
      });
      const list = await r.json();
      const price = Number(list?.[0]?.trade_price);
      if (r.ok && price > 0) return Math.floor((krw / price) * 1e8);
    } catch (e) {
      // 시세를 못 받으면 추정 불가
    }
    return -1;
  }

  async function placeOrder(body, res, cors) {
    const book = config.dryRun ? 'dry' : 'live';
    const { market, slot } = body;
    const key = intentKey(body.identifier);
    if (book === 'live' && body.side === 'ask' && toUnits(body.volume) > ledger.get(book, slot)) {
      // 산 것을 아직 장부에 넣지 못했을 수 있다: 확인 중인 주문을 다시 물어본 뒤 판단한다
      for (const p of ledger.pendingList().filter((x) => x.slot === slot)) {
        const found = await lookupPending(p.uuid);
        // 오래 지나도 업비트에 없는 주문은 접수되지 않은 것이다. 미리 뺀 매도 수량을 되돌리지 않으면 끝없이 거부된다
        if (found === 'missing') dropLost(p.uuid);
      }
    }
    let units = 0;
    // 매수: 보낼 돈(수수료 포함), 매도: 장부에서 뺀 원가
    let money = 0;
    if (body.side === 'ask') {
      units = toUnits(body.volume);
      const have = ledger.get(book, slot);
      const unknownDry = book === 'dry' && have < 0;
      const limit = book === 'dry' ? Math.floor(have * DRY_TOLERANCE) : have;
      if (!unknownDry && units > limit) {
        return fail(res, 400, 'over_position',
          `이 몫이 산 수량(${fromUnits(Math.max(0, have))})보다 많이 매도할 수 없습니다. 원래 보유하던 코인은 업비트에서 직접 매도하세요`, cors);
      }
      // 동시 요청 대비: 업비트로 보내기 전에 먼저 뺀다
      money = ledger.sub(book, slot, unknownDry ? Infinity : units);
    } else {
      daily.count += 1; // 실패하면 아래에서 되돌린다
      money = Number(body.price) * (1 + FEE_RATE);
      if (config.dryRun) sendingBids.set(market, (sendingBids.get(market) || 0) + money);
    }
    identifiers.add(body.identifier);
    if (!config.dryRun) {
      ledger.addPending(key, { slot, market, side: body.side, units, krw: money, at: now() });
      if (body.side === 'bid' && !ledger.saved) {
        ledger.takePending(key);
        daily.count = Math.max(0, daily.count - 1);
        return fail(res, 409, 'ledger_not_saved', '보유 장부를 저장하지 못해 매수하지 않았습니다(서버 디스크를 확인하세요)', cors);
      }
    }
    // 업비트로 보낼 파라미터를 고정 순서로 다시 만든다(브라우저 값을 그대로 쓰지 않음)
    const params = body.side === 'bid'
      ? { market, side: 'bid', ord_type: 'price', price: String(body.price), identifier: body.identifier }
      : { market, side: 'ask', ord_type: 'market', volume: String(body.volume), identifier: body.identifier };
    let out;
    try {
      out = await upbit('POST', '/v1/orders', params, { dry: config.dryRun });
    } finally {
      if (config.dryRun && body.side === 'bid') sendingBids.set(market, Math.max(0, sendingBids.get(market) - money));
    }
    const ok = out.status === 200 && out.body.ok;
    if (!ok) {
      // 업비트가 거부한 주문은 횟수·장부에 반영하지 않는다. 연결 실패·업비트 내부 오류(5xx)는 나갔는지 모르므로 유지하고 identifier로 확인한다
      const rejected = out.status < 500;
      if (rejected) {
        if (!config.dryRun) ledger.takePending(key);
        if (body.side === 'bid') daily.count = Math.max(0, daily.count - 1);
        else ledger.add(book, slot, units, money);
      } else {
        log('경고: 주문 전송 결과를 알 수 없습니다 — 업비트에 다시 확인합니다');
        if (!config.dryRun) confirmOrder(key).catch(() => {});
      }
    } else if (config.dryRun) {
      if (body.side === 'bid') {
        const est = await dryEstimateUnits(market, Number(body.price));
        // 시세를 못 받아 추정할 수 없으면 '알 수 없음'으로 표시하고 다음 DRY-RUN 매도는 통과시킨다
        if (est > 0 && ledger.get('dry', slot) >= 0) ledger.add('dry', slot, est, money);
        else ledger.setUnknown('dry', slot, money);
      }
      const left = ledger.get('dry', slot);
      out.body.ledger = { book: 'dry', slot, market, qty: left < 0 ? '알 수 없음' : fromUnits(left) };
    } else {
      const uuid = out.body.data?.uuid;
      if (uuid) ledger.renamePending(key, uuid);
      confirmOrder(uuid || key).catch(() => {});
    }
    return send(res, out.status, out.body, { ...cors, ...(out.headers || {}) });
  }

  async function handleApi(req, res, url, cors) {
    const tok = checkToken(req);
    if (tok === 'locked') return fail(res, 429, 'locked', '토큰 인증 실패가 반복되어 1분간 잠겼습니다', cors);
    if (tok !== 'ok') return fail(res, 401, 'local_token', '로컬 토큰이 올바르지 않습니다', cors);

    const route = `${req.method} ${url.pathname}`;
    if (route === 'GET /api/session') return send(res, 200, { ok: true, dryRun: config.dryRun }, cors);
    // v2.8 원격 접속 관리(PC 화면 전용 — 블로그 출처 CORS는 받지 않음)
    if (url.pathname.startsWith('/api/remote/')) return handleRemoteLocal(req, res, url);
    // v2.5 서버 엔진: 키가 없어도(모의) 쓸 수 있도록 키 검사보다 앞에서. 같은 출처(localhost 화면)에서만
    if (url.pathname.startsWith('/api/engine/')) return handleEngine(req, res, url);
    // v2.10 업비트 키 입력: 키가 없을 때 넣는 기능이라 키 검사보다 앞에서. 같은 출처(localhost 화면)에서만
    if (url.pathname === '/api/keys' || url.pathname.startsWith('/api/keys/')) return handleKeys(req, res, url, { channel: 'local' });
    // v2.4 카톡 알림: 업비트 키가 없어도(모의투자) 쓸 수 있도록 키 검사보다 앞에서 처리
    if (url.pathname.startsWith('/api/notify/')) return handleNotify(req, res, route, cors, { channel: 'local' }, url);
    if (!config.keyConfigured) return fail(res, 503, 'key_not_configured', '.env에 API 키가 설정되지 않았습니다', cors);

    const q = url.searchParams;
    let out;
    if (route === 'GET /api/accounts') {
      out = await upbit('GET', '/v1/accounts', {});
    } else if (route === 'GET /api/chance') {
      const market = q.get('market');
      if (!MARKET_RE.test(market || '')) return fail(res, 400, 'validation_error', 'market 형식 오류', cors);
      out = await upbit('GET', '/v1/orders/chance', { market });
    } else if (route === 'GET /api/order' || route === 'DELETE /api/order') {
      if (req.method === 'DELETE' && engine.owner === 'server' && !fromEngine(req)) return fail(res, 409, 'engine_owner', '서버 엔진 실행 중 — 주문 취소는 서버 엔진만 합니다', cors);
      const uuid = q.get('uuid') || '';
      // 답을 못 받아 주문 번호를 모르면 보내기 전에 정한 식별자로 묻는다
      const identifier = req.method === 'GET' && !uuid ? q.get('identifier') || '' : '';
      if (!UUID_RE.test(uuid) && !IDENT_RE.test(identifier)) return fail(res, 400, 'validation_error', 'uuid 형식 오류', cors);
      out = await upbit(req.method, '/v1/order', uuid ? { uuid } : { identifier }, { dry: req.method === 'DELETE' && config.dryRun });
      if (req.method === 'GET' && out.status === 200 && isFinal(out.body.data)) {
        const id = out.body.data.uuid || uuid;
        if (ledger.hasPending(id)) settle(id, out.body.data);
        else if (identifier) settle(intentKey(identifier), out.body.data);
      } else if (identifier && out.status === 404 && out.body.code === 'order_not_found') dropLost(intentKey(identifier));
    } else if (route === 'GET /api/orders/open') {
      const market = q.get('market');
      if (!MARKET_RE.test(market || '')) return fail(res, 400, 'validation_error', 'market 형식 오류', cors);
      out = await upbit('GET', OPEN_ORDERS_PATH, { market });
    } else if (route === 'GET /api/positions') {
      if (q.get('settle')) confirmPending().catch(() => {});
      return send(res, 200, { ok: true, dryRun: config.dryRun, ...ledger.snapshot() }, cors);
    } else if (route === 'POST /api/positions/trim') {
      // 직접 팔아 없어진 코인을 그 몫의 장부에서도 뺀다. 줄이기만 하므로 다른 몫의 코인을 팔 길이 열리지 않는다
      if (engine.owner === 'server' && !fromEngine(req)) return fail(res, 409, 'engine_owner', '서버 엔진 실행 중 — 장부는 서버 엔진만 고칩니다', cors);
      const body = await readJson(req, res, cors);
      if (body === undefined) return undefined;
      if (slotInfo(body?.slot)?.market !== body?.market || !VOLUME_RE.test(String(body?.qty))) return fail(res, 400, 'slot_mismatch', '봇 ID나 수량이 올바르지 않습니다', cors);
      if (ledger.pendingList().some((p) => p.slot === body.slot)) return fail(res, 409, 'order_pending', '이 몫의 주문 결과를 확인하는 중입니다', cors);
      const book = config.dryRun ? 'dry' : 'live';
      const cut = ledger.get(book, body.slot) - toUnits(body.qty);
      if (cut > 0) {
        ledger.sub(book, body.slot, cut);
        log(`장부: ${body.slot} ${body.market} 수량 맞춤 −${fromUnits(cut)}`);
      }
      return send(res, 200, { ok: true, qty: fromUnits(ledger.get(book, body.slot)) }, cors);
    } else if (route === 'POST /api/orders') {
      // 이중 실행 방지: 서버 엔진이 실행 주체인 동안 브라우저(옛 화면 등)의 주문은 받지 않는다
      if (engine.owner === 'server' && !fromEngine(req)) return fail(res, 409, 'engine_owner', '서버 엔진 실행 중 — 브라우저 주문은 받지 않습니다', cors);
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) {
        return fail(res, 415, 'validation_error', 'Content-Type: application/json만 허용합니다', cors);
      }
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch (e) {
        if (e.status === 413) return fail(res, 413, 'validation_error', '요청 바디가 너무 큽니다', cors);
        return fail(res, 400, 'validation_error', 'JSON 형식 오류', cors);
      }
      const err = validateOrder(body);
      if (err) {
        const [code, message] = Array.isArray(err) ? err : ['validation_error', err];
        return fail(res, 400, code, message, cors);
      }
      // v2.17 계정을 바꾸는 중이거나, 화면이 다른 계정의 기록을 갖고 있으면 받지 않는다
      if (sw.locked) return fail(res, 409, 'switching', '업비트 계정을 바꾸는 중이라 주문을 받지 않습니다', cors);
      if (!fromEngine(req) && String(req.headers['x-account-epoch'] || '') !== account.epoch) return fail(res, 409, 'account_changed', '업비트 계정이 바뀌어 이 화면의 주문은 받지 않습니다 — 화면을 새로고침하세요', cors);
      ordersInFlight += 1;
      try {
        return await placeOrder(body, res, cors);
      } finally {
        ordersInFlight -= 1;
      }
    } else {
      return fail(res, 404, 'not_found', '없는 API입니다', cors);
    }
    return send(res, out.status, out.body, { ...cors, ...(out.headers || {}) });
  }

  async function readJson(req, res, cors) {
    if (!String(req.headers['content-type'] || '').startsWith('application/json')) {
      fail(res, 415, 'validation_error', 'Content-Type: application/json만 허용합니다', cors);
      return undefined;
    }
    try {
      return JSON.parse(await readBody(req));
    } catch (e) {
      if (e.status === 413) fail(res, 413, 'validation_error', '요청 바디가 너무 큽니다', cors);
      else fail(res, 400, 'validation_error', 'JSON 형식 오류', cors);
      return undefined;
    }
  }

  // v2.5 /api/engine/* — 토큰 검사 뒤. 블로그(Pages) 출처는 막고 같은 출처(localhost:포트)나 Origin 없는 요청만
  async function handleEngine(req, res, url, ctx = { channel: 'local' }) {
    const origin = req.headers.origin;
    // 원격 채널은 최상위에서 원격 출처(https://<REMOTE_HOST>)만 통과시켰다. 로컬 채널은 지금처럼 localhost 화면만
    if (ctx.channel !== 'remote' && origin && !sameOrigins.has(origin)) return fail(res, 403, 'bad_origin', '서버 실행은 이 PC의 http://localhost 화면에서만 조작할 수 있습니다');
    let body = null;
    if (req.method === 'POST' || req.method === 'PUT') {
      const len = Number(req.headers['content-length'] || 0);
      if (len === 0 && !req.headers['transfer-encoding']) {
        body = {};
      } else {
        if (!String(req.headers['content-type'] || '').startsWith('application/json')) return fail(res, 415, 'validation_error', 'Content-Type: application/json만 허용합니다');
        try {
          body = JSON.parse(await readBody(req, ENGINE_MAX_BODY));
        } catch (e) {
          if (e.status === 413) return fail(res, 413, 'validation_error', '요청 바디가 너무 큽니다(1MB)');
          return fail(res, 400, 'validation_error', 'JSON 형식 오류');
        }
      }
    }
    const who = ctx.channel === 'remote' ? `remote:${ctx.device?.id || ''}` : 'local';
    const rid = body && typeof body.requestId === 'string' && IDENT_RE.test(body.requestId) ? `${who} ${req.method} ${url.pathname} ${body.requestId}` : '';
    const t = now();
    for (const [k, v] of requestIds) if (t - v.at > REQUEST_ID_MS) requestIds.delete(k);
    let p;
    if (rid && requestIds.has(rid)) {
      p = requestIds.get(rid).promise;
    } else {
      p = engine.handle(req.method, url.pathname, body, url.searchParams, ctx);
      // 같은 requestId라도 채널·기기별로 따로 묶는다(다른 기기 응답을 재사용하지 않게)
      if (rid) requestIds.set(rid, { at: t, promise: p });
    }
    const out = await p;
    if (ctx.channel === 'remote') afterRemoteEngine(req, url, body, out, ctx);
    return send(res, out.status, out.body);
  }

  // ---------- v2.8 원격 접속 ----------
  function afterRemoteEngine(req, url, body, out, ctx) {
    const route = `${req.method} ${url.pathname}`;
    if (req.method === 'GET') return;
    remoteAuth.audit({ device: ctx.device?.name, login: ctx.login, action: route, result: out.body?.ok ? 'ok' : out.body?.code || String(out.status) });
    if (!out.body?.ok) return;
    const name = ctx.device?.name || '휴대폰';
    const mode = engine.mode;
    if (route === 'POST /api/engine/start' && mode === 'live') engine.notifyText(`remote:start:${now()}`, `[실거래] 📱 원격(${name})에서 실거래 시작`);
    if (route === 'POST /api/engine/mode' && body?.mode === 'live') engine.notifyText(`remote:mode:${now()}`, `[실거래] 📱 원격(${name})에서 실거래 모드로 전환`);
    if (route === 'POST /api/engine/liquidate') engine.notifyText(`remote:liq:${now()}`, `[${mode === 'live' ? '실거래' : '모의'}] 📱 원격(${name})에서 전량 매도`);
  }

  /**
   * 요청 채널 정하기. Host(그리고 프록시가 붙였으면 X-Forwarded-Host)로만 판단한다
   * - 'local': Host가 127.0.0.1/localhost:포트이고 프록시 헤더가 없음(지금과 같음)
   * - 'remote': 원격 켜짐 + Host 또는 X-Forwarded-Host가 REMOTE_HOSTS
   * - null: 거부(bad_host). 로컬 Host에 Tailscale 신원·X-Forwarded-Host가 붙은 애매한 요청도 거부
   */
  function channelOf(req) {
    const host = String(req.headers.host || '').toLowerCase();
    const xfh = req.headers['x-forwarded-host'];
    const proxied = xfh !== undefined || req.headers['tailscale-user-login'] !== undefined;
    if (hosts.has(host) && !proxied) return 'local';
    if (!remoteCfg.enabled) return null;
    if (xfh !== undefined) {
      const x = String(xfh).trim().toLowerCase();
      if (x.includes(',') || !remoteHosts.has(x)) return null;
      if (!hosts.has(host) && !remoteHosts.has(host)) return null;
      return 'remote';
    }
    return remoteHosts.has(host) ? 'remote' : null;
  }

  function setRemoteHeaders(res) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  }

  /** 원격 채널 공통 검사(신원·https·출처·CSRF). 통과하면 { login } */
  function checkRemote(req, res) {
    const login = String(req.headers['tailscale-user-login'] || '').trim().toLowerCase();
    if (remoteCfg.requireIdentity && !login) {
      fail(res, 403, 'remote_identity', 'Tailscale 신원 확인이 없는 원격 요청입니다(tailscale serve로만 접속하세요. Funnel은 쓰지 않아요)');
      return null;
    }
    if (remoteCfg.allowedLogins.size && !remoteCfg.allowedLogins.has(login)) {
      fail(res, 403, 'remote_identity', '허용되지 않은 Tailscale 사용자입니다');
      return null;
    }
    const xfp = req.headers['x-forwarded-proto'];
    if (xfp !== undefined && String(xfp).trim().toLowerCase() !== 'https') {
      fail(res, 403, 'remote_proto', '원격 접속은 https로만 받습니다');
      return null;
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !remoteOrigins.has(String(origin).toLowerCase())) {
      fail(res, 403, 'bad_origin', '허용되지 않은 출처');
      return null;
    }
    if (req.method === 'OPTIONS') {
      fail(res, 403, 'bad_origin', '원격 접속에는 다른 출처 요청(CORS)을 허용하지 않습니다');
      return null;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      // CSRF 이중 방어: 같은 출처 Origin 필수 + 전용 헤더(다른 사이트 폼·단순 요청은 붙일 수 없음)
      if (origin === undefined) {
        fail(res, 403, 'bad_origin', '원격 조작 요청에는 Origin이 필요합니다');
        return null;
      }
      if (req.headers['x-requested-with'] !== 'upbit-bot-05-live') {
        fail(res, 403, 'csrf', '원격 조작 요청 헤더가 없습니다');
        return null;
      }
      const len = Number(req.headers['content-length'] || 0);
      const hasBody = len > 0 || req.headers['transfer-encoding'] !== undefined;
      if (hasBody && !String(req.headers['content-type'] || '').startsWith('application/json')) {
        fail(res, 415, 'validation_error', 'Content-Type: application/json만 허용합니다');
        return null;
      }
    }
    return { login };
  }

  const remoteDevicesView = (currentId) => remoteAuth.list().map((d) => ({ ...d, current: d.id === currentId }));
  const remoteUrls = () => [...remoteCfg.hosts].map((h) => `https://${h.replace(/:443$/, '')}/`);

  async function readRemoteJson(req, res) {
    const len = Number(req.headers['content-length'] || 0);
    if (len === 0 && !req.headers['transfer-encoding']) return {};
    try {
      const b = JSON.parse(await readBody(req));
      return b && typeof b === 'object' ? b : {};
    } catch (e) {
      fail(res, e.status === 413 ? 413 : 400, 'validation_error', e.status === 413 ? '요청 바디가 너무 큽니다' : 'JSON 형식 오류');
      return undefined;
    }
  }

  function remoteLockedAlert(why) {
    remoteAuth.audit({ action: 'remote_lock', result: why });
    log(`경고: 원격 인증 실패가 반복되어 원격 접속을 15분간 잠갔습니다(${why})`);
    engine.notifyText(`remote:lock:${now()}`, `⚠ 원격 인증 실패가 반복되어 휴대폰 접속을 15분간 잠갔어요(${why}). 본인이 아니면 Tailscale 관리 콘솔에서 기기를 확인하세요`);
  }

  // 원격 채널의 /api/* — 기기 쿠키로만 인증(LOCAL_TOKEN은 받지 않음), 정책 표(spec-remote §4.4)
  async function handleRemoteApi(req, res, url, login) {
    const route = `${req.method} ${url.pathname}`;
    if (route === 'POST /api/remote/pair/finish') {
      const b = await readRemoteJson(req, res);
      if (b === undefined) return;
      const out = remoteAuth.finishPair({ code: b.code, name: cleanDeviceName(b.name), login });
      if (!out.ok) {
        remoteAuth.audit({ login, action: 'pair_finish', result: out.code });
        if (out.justLocked) remoteLockedAlert('등록 코드');
        return fail(res, out.status, out.code, out.message);
      }
      remoteAuth.audit({ device: out.device.name, login, action: 'pair_finish', result: 'ok' });
      log(`[원격:${out.device.name}] 새 기기 등록(${login || '신원 없음'})`);
      engine.notifyText(`remote:pair:${out.device.id}`, `📱 새 기기가 원격 접속에 등록됐어요: ${out.device.name}${login ? `(${login})` : ''}. 본인이 아니면 PC에서 [모두 해제]하세요`);
      return send(res, 200, { ok: true, device: out.device }, { 'Set-Cookie': deviceCookie(out.token, out.maxAgeSec) });
    }
    const auth = remoteAuth.authenticate(req.headers.cookie, login);
    if (!auth.ok) {
      if (auth.justLocked) remoteLockedAlert('기기 인증');
      const clear = auth.reason === 'none' ? {} : { 'Set-Cookie': clearDeviceCookie() };
      if (auth.reason !== 'none' && remoteAuth.remoteLocked()) return fail(res, 429, 'remote_locked', '원격 인증 실패가 반복되어 15분간 잠겼어요', clear);
      return fail(res, 401, 'device_auth', auth.reason === 'expired' ? '기기 등록이 만료됐어요. PC에서 다시 등록해 주세요' : '등록된 기기가 아니에요. PC에서 [휴대폰 등록]을 눌러 코드를 받아 주세요', clear);
    }
    const device = auth.device;
    req.remoteTag = `[원격:${device.name}] `;
    const ctx = {
      channel: 'remote',
      device,
      login,
      pinConfigured: remoteAuth.pinConfigured,
      checkPin: (pin) => remoteAuth.checkPin(pin),
      onPinLocked: () => {
        remoteAuth.audit({ device: device.name, login, action: 'pin_lock', result: 'locked' });
        log(`경고: [원격:${device.name}] PIN을 5번 틀려 원격 위험 동작을 30분간 잠갔습니다`);
        engine.notifyText(`remote:pinlock:${now()}`, `⚠ 원격(${device.name})에서 PIN을 5번 틀려 실거래 위험 동작을 30분간 잠갔어요`);
      }
    };
    if (route === 'GET /api/session') return send(res, 200, { ok: true, dryRun: config.dryRun, remote: true });
    if (route === 'GET /api/remote/me') {
      const me = remoteAuth.list().find((d) => d.id === device.id);
      return send(res, 200, { ok: true, device: me, pinConfigured: remoteAuth.pinConfigured, deviceDays: remoteCfg.deviceDays, idleDays: remoteCfg.idleDays });
    }
    if (route === 'GET /api/remote/devices') return send(res, 200, { ok: true, devices: remoteDevicesView(device.id) });
    if (route === 'POST /api/remote/logout' || (req.method === 'DELETE' && url.pathname.startsWith('/api/remote/devices/'))) {
      const id = route === 'POST /api/remote/logout' ? device.id : decodeURIComponent(url.pathname.slice('/api/remote/devices/'.length));
      if (id !== device.id) return fail(res, 403, 'remote_forbidden', '휴대폰에서는 이 기기만 해제할 수 있어요(다른 기기는 PC에서)');
      remoteAuth.remove(device.id);
      remoteAuth.audit({ device: device.name, login, action: 'logout', result: 'ok' });
      return send(res, 200, { ok: true }, { 'Set-Cookie': clearDeviceCookie() });
    }
    if (route === 'GET /api/positions') return send(res, 200, { ok: true, dryRun: config.dryRun, ...ledger.snapshot() });
    if (route === 'GET /api/accounts') {
      if (!config.keyConfigured) return fail(res, 503, 'key_not_configured', '.env에 API 키가 설정되지 않았습니다');
      const out = await upbit('GET', '/v1/accounts', {});
      return send(res, out.status, out.body, out.headers || {});
    }
    // v0.6 카카오 키·연결도 원격에서 된다(키 저장·삭제·연결 해제는 PIN). 임의 문구 전송(/send)은 계속 막는다
    if (REMOTE_NOTIFY_ROUTES.has(route)) {
      if (route === 'POST /api/notify/test') remoteAuth.audit({ device: device.name, login, action: route, result: 'ok' });
      return handleNotify(req, res, route, {}, ctx, url);
    }
    if (url.pathname.startsWith('/api/engine/')) return handleEngine(req, res, url, ctx);
    // v2.10 업비트 키(spec-remote §4.4의 유일한 예외: 키 두 줄만, PIN 필수)
    if (url.pathname === '/api/keys' || url.pathname.startsWith('/api/keys/')) return handleKeys(req, res, url, ctx);
    // 그 밖(직접 주문·주문 취소·주문 가능 조회·미체결·알림 전송·등록 시작·모두 해제 등)은 원격에서 막는다
    remoteAuth.audit({ device: device.name, login, action: route, result: 'remote_forbidden' });
    return fail(res, 403, 'remote_forbidden', '이 기능은 PC 화면(http://localhost)에서만 쓸 수 있어요');
  }

  // 로컬 채널의 /api/remote/* (PC 화면, LOCAL_TOKEN 확인 뒤): 등록 시작·기기 목록·해제
  async function handleRemoteLocal(req, res, url) {
    const origin = req.headers.origin;
    if (origin && !sameOrigins.has(origin)) return fail(res, 403, 'bad_origin', '원격 접속 설정은 이 PC의 http://localhost 화면에서만 할 수 있습니다');
    const route = `${req.method} ${url.pathname}`;
    if (route === 'GET /api/remote/status') {
      return send(res, 200, {
        ok: true,
        enabled: remoteCfg.enabled,
        urls: remoteCfg.enabled ? remoteUrls() : [],
        pinConfigured: remoteAuth.pinConfigured,
        requireIdentity: remoteCfg.requireIdentity,
        loginsLimited: remoteCfg.allowedLogins.size > 0,
        deviceDays: remoteCfg.deviceDays,
        idleDays: remoteCfg.idleDays,
        pair: remoteAuth.pairStatus(),
        devices: remoteCfg.enabled ? remoteDevicesView('') : []
      });
    }
    if (!remoteCfg.enabled) return fail(res, 409, 'remote_disabled', '원격 접속이 꺼져 있어요(.env REMOTE_ENABLED=true, REMOTE_HOSTS 설정 후 서버 다시 켜기)');
    if (route === 'POST /api/remote/pair/start') {
      const p = remoteAuth.startPair();
      remoteAuth.audit({ channel: 'local', action: 'pair_start', result: 'ok' });
      return send(res, 200, { ok: true, code: p.code, expiresAt: p.expiresAt, urls: remoteUrls() });
    }
    if (route === 'POST /api/remote/pair/cancel') {
      remoteAuth.cancelPair();
      return send(res, 200, { ok: true });
    }
    if (route === 'GET /api/remote/devices') return send(res, 200, { ok: true, devices: remoteDevicesView('') });
    if (req.method === 'DELETE' && url.pathname.startsWith('/api/remote/devices/')) {
      const okDel = remoteAuth.remove(decodeURIComponent(url.pathname.slice('/api/remote/devices/'.length)));
      remoteAuth.audit({ channel: 'local', action: 'device_remove', result: okDel ? 'ok' : 'not_found' });
      return okDel ? send(res, 200, { ok: true }) : fail(res, 404, 'not_found', '없는 기기입니다');
    }
    if (route === 'POST /api/remote/devices/revoke-all') {
      const n = remoteAuth.removeAll();
      remoteAuth.audit({ channel: 'local', action: 'revoke_all', result: String(n) });
      log(`원격 접속: 등록 기기 ${n}대를 모두 해제했습니다`);
      return send(res, 200, { ok: true, removed: n });
    }
    return fail(res, 404, 'not_found', '없는 API입니다');
  }

  // ---------- v2.10 화면에서 업비트 키 넣기(쓰기 전용) ----------
  // 키 원문은 어떤 응답·로그·감사 로그·알림에도 넣지 않는다. 상태 API만 Access 끝 4자리를 알려 준다
  const keyState = { lastCheck: null, changedAt: null, changedBy: '' };
  const keyAttempts = new Map(); // 'local:write' 등 → 시도 시각들
  let keyTail = Promise.resolve();
  const keyLock = (fn) => {
    const run = keyTail.then(fn, fn);
    keyTail = run.catch(() => {});
    return run;
  };

  function takeKeyAttempt(bucket) {
    const t = now();
    const list = (keyAttempts.get(bucket) || []).filter((x) => t - x < KEYS_RATE_MS);
    if (list.length >= KEYS_RATE_MAX) {
      keyAttempts.set(bucket, list);
      return false;
    }
    list.push(t);
    keyAttempts.set(bucket, list);
    return true;
  }

  /** 새 키(또는 지금 키)로 업비트에 조회만 해 본다: /v1/api_keys(키·허용 IP·만료일) → /v1/accounts(자산조회 권한) */
  async function verifyKeys(keys) {
    const call = async (p) => {
      let r;
      try {
        const jwt = makeJwt({ accessKey: keys.accessKey, secretKey: keys.secretKey });
        r = await fetchImpl(`${UPBIT_API}${p}`, { headers: { Authorization: `Bearer ${jwt}`, Accept: 'application/json' }, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
      } catch (e) {
        return { net: true };
      }
      let data = null;
      try { data = await r.json(); } catch (e) { data = null; }
      return { ok: r.ok, status: r.status, data, name: typeof data?.error?.name === 'string' ? data.error.name : '' };
    };
    const reject = (a) => {
      if (a.net || a.status === 429 || a.status >= 500) return { ok: false, code: 'upbit_unreachable' };
      const reason = KEY_ERR_REASON[a.name] || 'unknown';
      return { ok: false, code: 'upbit_rejected', reason, clock: a.name === 'jwt_verification' };
    };
    const a = await call(API_KEYS_PATH);
    if (!a.ok) return reject(a);
    const list = (Array.isArray(a.data) ? a.data : []).filter((k) => k && typeof k.access_key === 'string');
    const mine = list.find((k) => k.access_key === keys.accessKey);
    const expireAt = mine && typeof mine.expire_at === 'string' ? mine.expire_at : null;
    if (expireAt && Date.parse(expireAt) < now()) return { ok: false, code: 'upbit_rejected', reason: 'expired' };
    const b = await call('/v1/accounts');
    if (!b.ok) return reject(b);
    // 주문조회 권한이 없으면 산 뒤 체결을 확인하지 못해 팔 수 없다. 그 밖의 오류는 키 문제로 보지 않는다
    const c = await call(`${OPEN_ORDERS_PATH}`);
    if (c.name === 'out_of_scope') return { ok: false, code: 'upbit_rejected', reason: 'no_order_read' };
    // 같은 계정의 키 목록에 이 기록의 키가 있으면 같은 계정(업비트에서 옛 키를 지웠으면 안 보일 수 있어 힌트로만)
    return { ok: true, code: 'ok', expireAt, sameAccount: !!account.keyHash && list.some((k) => hashAccessKey(k.access_key) === account.keyHash) };
  }

  function keyFail(res, v) {
    if (v.code === 'upbit_unreachable') {
      return send(res, 502, { ok: false, status: 502, code: 'upbit_unreachable', message: '업비트에 연결하지 못해 확인을 못 했어요. 잠시 뒤 다시 하거나 [확인 없이 저장]을 누르세요.' });
    }
    const message = KEY_REASON_MSG[v.reason] + (v.clock ? CLOCK_HINT : '');
    return send(res, 422, { ok: false, status: 422, code: 'upbit_rejected', reason: v.reason, message });
  }

  function keyBlockedReason(ctx) {
    if (sw.job) return '계정 바꾸기가 끝나지 않았어요. [다른 계정으로 새로 시작]을 다시 눌러 마무리해 주세요.';
    if (config.keySource === 'env') return '서버 실행 설정(환경변수)에 키가 들어 있어 화면에서 바꿀 수 없어요. 서버 관리자가 실행 설정에서 키를 빼야 해요.';
    if (ctx.channel === 'remote' && !remoteAuth.pinConfigured) return '원격 PIN이 없어 휴대폰에서는 키를 넣을 수 없어요. 서버의 upbit 메뉴나 .env로 PIN을 먼저 정하세요.';
    if (engine.runningLive) return '실거래 봇이 돌고 있어요. 먼저 [모두 정지] 하세요.';
    return '';
  }

  function keyStatus(ctx) {
    const blocked = keyBlockedReason(ctx);
    return {
      ok: true,
      configured: !!config.keyConfigured,
      accessTail: config.keyConfigured ? String(config.accessKey).slice(-4) : '',
      source: config.keySource || (config.keyConfigured ? 'file' : 'none'),
      expireAt: config.keyExpireAt || null,
      lastCheck: keyState.lastCheck,
      changedAt: keyState.changedAt,
      changedBy: keyState.changedBy,
      // v2.17 처음 설치(키도 기록도 없음)가 아니면 화면이 [다른 계정으로 새로 시작]·[같은 계정 키 재발급]을 보여 준다
      switchSupported: true,
      hasRecords: hasAnyRecords(),
      incomplete: !!sw.job,
      accountWarning: accountWarning(),
      canEdit: !blocked,
      blockedReason: blocked,
      pinRequired: ctx.channel === 'remote' || remoteAuth.pinConfigured
    };
  }

  /** 원격은 PIN 필수, 로컬은 PIN이 설정돼 있으면 PIN(K1). PIN 확인·잠금은 원격과 같은 카운터 */
  function keyPinGate(ctx, body) {
    if (ctx.channel !== 'remote' && !remoteAuth.pinConfigured) return null;
    const pinCtx = {
      channel: 'remote',
      pinConfigured: remoteAuth.pinConfigured,
      checkPin: (pin) => remoteAuth.checkPin(pin),
      onPinLocked: ctx.onPinLocked || (() => {
        remoteAuth.audit({ channel: 'local', action: 'pin_lock', result: 'locked' });
        log('경고: PC 화면에서 PIN을 5번 틀려 위험 동작을 30분간 잠갔습니다');
        engine.notifyText(`local:pinlock:${now()}`, '⚠ PC 화면에서 PIN을 5번 틀려 키 변경·원격 위험 동작을 30분간 잠갔어요');
      })
    };
    return remoteGate(pinCtx, body, { pin: true });
  }

  function keyWho(ctx) {
    return ctx.channel === 'remote' ? { tag: `remote:${ctx.device?.name || '휴대폰'}`, label: `📱 ${ctx.device?.name || '휴대폰'}` } : { tag: 'PC', label: '💻 PC' };
  }

  function keyAudit(ctx, action, result) {
    remoteAuth.audit({ channel: ctx.channel === 'remote' ? 'remote' : 'local', device: ctx.device?.name || '', login: ctx.login || '', action, result });
  }

  function liveHoldingWarning() {
    const live = ledger.snapshot().live || {};
    const holds = Object.values(live).some((q) => q === '알 수 없음' || Number(q) > 0);
    return holds ? ['실거래 보유 장부가 있어요. 같은 업비트 계정의 키가 아니면 봇이 그 코인을 팔 수 없어요.'] : [];
  }

  /** 본문의 두 키를 다듬고 형식을 본다 → { access, secret } 또는 { error } */
  function readKeyPair(body) {
    const access = typeof body.accessKey === 'string' ? body.accessKey.trim() : '';
    const secret = typeof body.secretKey === 'string' ? body.secretKey.trim() : '';
    const bad = (field, message) => ({ error: { ok: false, status: 400, code: 'key_format', field, message } });
    if (!UPBIT_KEY_RE.test(access)) return bad('access', access ? 'Access Key는 영문·숫자 20~100자예요(공백·기호 없이)' : 'Access Key를 넣어 주세요');
    if (!UPBIT_KEY_RE.test(secret)) return bad('secret', secret ? 'Secret Key는 영문·숫자 20~100자예요(공백·기호 없이)' : 'Secret Key를 넣어 주세요');
    if (access === secret) return bad('secret', '두 칸에 같은 값을 넣었어요');
    return { access, secret };
  }

  // ---------- v2.17 다른 계정으로 새로 시작 ----------
  // 순서: 확인 → 잠금 → 표시 → 옛 키 비움 → 기록 지움 → 새 표시값 → 새 키. 새 키가 있는 순간에는 옛 기록이 없다

  /** 실거래 기록(이 기록을 만든 계정에서만 뜻이 있는 것)이 있는지 */
  function hasLiveRecords() {
    const r = engine.records();
    return Object.values(ledger.liveUnits()).some((u) => u > 0) || ledger.pendingList().length > 0 || r.held.some((h) => h.mode === 'live') || r.trades.live;
  }

  function hasAnyRecords() {
    return hasLiveRecords() || engine.records().trades.paper;
  }

  function accountWarning() {
    if (!config.keyConfigured || !account.keyHash || hashAccessKey(config.accessKey) === account.keyHash || !hasLiveRecords()) return '';
    return '지금 업비트 키가 실거래 기록을 만든 키와 달라요(.env를 직접 바꿨을 수 있음). 다른 계정의 키라면 설정 › 업비트 키의 [다른 계정으로 새로 시작]으로 기록을 초기화하세요';
  }

  /** 켤 때 한 번: 지금 키가 기록의 키와 다르면 경고만 한다. 실거래 기록이 없으면 지금 키를 기록의 키로 바꾼다 */
  function checkAccountAtStart() {
    const w = accountWarning();
    if (!w && config.keyConfigured) saveKeyHash(config.accessKey);
    return w;
  }

  function saveKeyHash(access) {
    try {
      account.save({ keyHash: hashAccessKey(access) });
    } catch (e) {
      log(`경고: 계정 표시 파일을 저장하지 못했습니다(${e && e.code ? e.code : 'error'})`);
    }
  }

  /** 시작 전에 취소된 바꾸기의 표시가 남아 있으면 먼저 지운다(키가 바뀐 뒤 켜면 '마무리'로 오해해 기록을 지우므로) */
  function clearStaleMarker() {
    if (!sw.job && readMarker(dataDir)) removeMarker(dataDir);
  }

  const pendingRecent = (p) => now() - (Number(p.at) || 0) < PENDING_RECENT_MS;

  /** 10분 넘게 확인되지 않은 주문: 옛 키로 한 번 더 조회해 정리한다(모르면 그대로 둔다) */
  async function settleOldPending() {
    if (!config.keyConfigured) return;
    for (const p of ledger.pendingList().filter((x) => !pendingRecent(x)).slice(0, 10)) {
      await lookupPending(p.uuid);
    }
  }

  /** 옛 계정에 남는 진짜 코인: 실거래 장부 + 실거래 봇 보유(DRY-RUN 보유분은 뺀다) */
  function switchHoldings() {
    // 몫마다 장부와 봇 기록 가운데 큰 쪽을 보고, 종목별로 더한다
    const bySlot = {};
    for (const [id, u] of Object.entries(ledger.liveUnits())) if (u > 0) bySlot[id] = u;
    for (const h of engine.records().held) {
      if (h.mode === 'live' && !h.dryRun && h.market) bySlot[h.id] = Math.max(bySlot[h.id] || 0, toUnits(h.qty));
    }
    const units = {};
    for (const [id, u] of Object.entries(bySlot)) {
      const market = slotInfo(id)?.market;
      if (market) units[market] = (units[market] || 0) + u;
    }
    const holdings = Object.keys(units).sort().map((market) => ({ market, qty: fromUnits(units[market]) }));
    const unknown = ledger.pendingList().filter((p) => !pendingRecent(p)).map((p) => p.uuid).sort();
    // 화면에서 본 목록과 지우기 직전 목록이 같은지 비교하는 값
    const tag = crypto.createHash('sha256').update(JSON.stringify([holdings, unknown])).digest('hex').slice(0, 16);
    return { holdings, unknownOrders: unknown.length, tag };
  }

  /** 지금 바꿀 수 없는 이유 { code, message } 또는 null */
  function switchBusyReason() {
    const run = engine.runningMarkets;
    if (run.length) return { code: 'running', message: `실행 중인 종목이 있어요(${run.join(', ')}). 먼저 [모두 정지] 하세요` };
    if (ordersInFlight > 0 || ledger.pendingList().some(pendingRecent)) return { code: 'order_pending', message: '주문을 보내는 중이거나 체결을 확인하는 중이에요. 잠시 뒤에 다시 하세요(최대 10분)' };
    return null;
  }

  async function switchPreview(ctx) {
    if (!sw.busy && !sw.job) await settleOldPending();
    const h = switchHoldings();
    const busy = sw.job ? null : switchBusyReason();
    const env = config.keySource === 'env' || (ctx.channel === 'remote' && !remoteAuth.pinConfigured) ? keyBlockedReason({ ...ctx }) : '';
    const blockedReason = sw.busy ? '이미 계정을 바꾸는 중이에요' : env || busy?.message || '';
    return {
      ok: true,
      running: engine.runningMarkets,
      pending: ledger.pendingList().filter(pendingRecent).length,
      holdings: h.holdings,
      unknownOrders: h.unknownOrders,
      holdingsTag: h.tag,
      hasRecords: hasAnyRecords(),
      incomplete: !!sw.job,
      canSwitch: !blockedReason,
      blockedReason,
      phrase: SWITCH_PHRASE,
      pinRequired: ctx.channel === 'remote' || remoteAuth.pinConfigured
    };
  }

  function lockForSwitch(v) {
    sw.locked = v;
    engine.setLocked(v);
  }

  async function handleSwitch(res, ctx, body) {
    const stop = (status, code, message, extra = {}) => {
      keyAudit(ctx, 'keys_switch', code);
      return send(res, status, { ok: false, status, code, message, ...extra });
    };
    if (config.keySource === 'env') return stop(409, 'key_from_env', '서버 실행 설정(환경변수)에 키가 박혀 있어 화면에서 바꿀 수 없어요');
    const g = keyPinGate(ctx, body);
    if (g) {
      keyAudit(ctx, 'keys_switch', g.body.code);
      return send(res, g.status, g.body);
    }
    if (typeof body.confirmPhrase !== 'string' || body.confirmPhrase.trim() !== SWITCH_PHRASE) return stop(403, 'confirm_required', `확인 문구 "${SWITCH_PHRASE}"를 그대로 입력해 주세요`);
    const k = readKeyPair(body);
    if (k.error) {
      keyAudit(ctx, 'keys_switch', 'key_format');
      return send(res, 400, k.error);
    }
    if (!sw.job) {
      const b = switchBusyReason();
      if (b) return stop(409, b.code, b.message);
    }
    const v = await verifyKeys({ accessKey: k.access, secretKey: k.secret });
    if (!v.ok) {
      if (v.code === 'upbit_unreachable') return stop(502, 'upbit_unreachable', '업비트에 연결하지 못해 새 키를 확인하지 못했어요. 아무것도 지우지 않았어요. 잠시 뒤 다시 하세요');
      keyAudit(ctx, 'keys_switch', v.reason);
      return keyFail(res, v);
    }
    if (!sw.job) {
      if ((v.sameAccount || hashAccessKey(k.access) === account.keyHash) && body.sameAccountOk !== true) {
        return stop(409, 'same_account', '지금과 같은 업비트 계정의 키 같아요. 기록을 유지하려면 [같은 계정 키 재발급]을 쓰세요');
      }
      // 여기부터 새 조작·주문을 받지 않고, 이미 받은 것이 끝난 뒤 다시 검사한다
      lockForSwitch(true);
      let begun = false;
      try {
        const idle = await engine.whenIdle(SWITCH_IDLE_MS);
        const b = switchBusyReason() || (idle ? null : { code: 'order_pending', message: '진행 중인 작업이 끝나지 않았어요. 잠시 뒤에 다시 하세요' });
        if (b) return stop(409, b.code, b.message);
        await settleOldPending();
        if (body.holdingsSeen !== switchHoldings().tag) return stop(409, 'holdings_changed', '보유 목록이 화면에서 본 것과 달라졌어요. 다시 확인해 주세요');
        const owner = ctx.channel === 'remote' || engine.owner === 'server' ? 'server' : 'none';
        const job = { epoch: newEpoch(), oldKeyHash: config.keyConfigured ? hashAccessKey(config.accessKey) : '', keepDeviceId: ctx.device?.id || '', owner, at: now() };
        try {
          onSwitchStep('marker');
          writeMarker(dataDir, { ...job, phase: 'prepared' });
          onSwitchStep('clear-key');
          clearUpbitKeys(envFile);
        } catch (e) {
          try { removeMarker(dataDir); } catch (e2) { /* 옛 키 그대로라 다음에 켤 때 취소된다 */ }
          log(`경고: 계정 바꾸기를 시작하지 못했습니다(${e && e.code ? e.code : 'error'})`);
          return stop(500, 'env_write_failed', '서버 파일에 쓰지 못했어요. 아무것도 지우지 않았어요(이전 키·기록 그대로)');
        }
        begun = true;
        sw.job = { ...job, notified: false };
        engine.freezeStorage();
        config.accessKey = '';
        config.secretKey = '';
        config.keyConfigured = false;
        config.keyExpireAt = null;
        config.keySource = 'none';
        serverInfo.keyConfigured = false;
        engine.disarm();
      } finally {
        if (!begun) lockForSwitch(false);
      }
    }
    const job = sw.job;
    const who = keyWho(ctx);
    const warnings = [];
    try {
      if (!job.notified) {
        job.notified = true;
        await engine.notifyAndWait(`keys:switch:${job.epoch}`, `🔑 업비트 계정 바꾸기를 시작했어요(${who.label}). 기록을 모두 지우고 이 카카오 연결도 끊어요. 본인이 아니면 업비트 › Open API 관리에서 키를 삭제하세요`, SWITCH_NOTIFY_MS);
      }
      // 이어서 할 때 다른 기기로 누를 수 있다 — 남길 기기는 지금 누른 기기
      job.keepDeviceId = ctx.device?.id || '';
      if (ctx.channel === 'remote') job.owner = 'server';
      writeMarker(dataDir, { epoch: job.epoch, oldKeyHash: job.oldKeyHash, keepDeviceId: job.keepDeviceId, owner: job.owner, at: job.at, phase: 'wiping' });
      onSwitchStep('kakao');
      kakao.reset();
      onSwitchStep('engine');
      engine.resetForNewAccount(job.owner);
      onSwitchStep('ledger');
      ledger.reset();
      daily.date = kstDateKey(now());
      daily.count = 0;
      identifiers.clear();
      requestIds.clear();
      onSwitchStep('devices');
      remoteAuth.removeAllExcept(job.keepDeviceId);
      onSwitchStep('copies');
      wipeCopies(switchFiles);
      const failed = scrubEnvBackups(envFile);
      if (failed) warnings.push(`.env 백업 ${failed}개에서 옛 키를 지우지 못했어요. 서버에서 직접 지워 주세요.`);
      onSwitchStep('verify');
      verifyWiped(switchFiles, { keepDeviceId: job.keepDeviceId });
      onSwitchStep('epoch');
      account.save({ epoch: job.epoch, keyHash: '' });
      onSwitchStep('unmark');
      removeMarker(dataDir);
    } catch (e) {
      log(`경고: 계정 바꾸기 중 기록을 다 지우지 못했습니다(${e && e.code ? e.code : 'error'}) — 봇을 잠가 두었습니다`);
      return stop(500, 'switch_incomplete', '기록을 다 지우지 못해 멈췄어요. 키를 비우고 봇을 잠가 두었어요. 다시 누르거나 서버를 다시 켜면 이어서 마무리해요');
    }
    sw.job = null;
    Object.assign(keyState, { lastCheck: null, changedAt: now(), changedBy: who.tag });
    let saved = true;
    try {
      onSwitchStep('new-key');
      setUpbitKeys(envFile, k.access, k.secret);
    } catch (e) {
      saved = false;
      log(`경고: 새 업비트 키를 .env에 쓰지 못했습니다(${e && e.code ? e.code : 'error'})`);
    }
    if (saved) {
      config.accessKey = k.access;
      config.secretKey = k.secret;
      config.keyConfigured = true;
      config.keySource = 'file';
      config.keyExpireAt = v.expireAt;
      serverInfo.keyConfigured = true;
      keyState.lastCheck = { ok: true, code: 'ok', at: now() };
      saveKeyHash(k.access);
    }
    lockForSwitch(false);
    try {
      engine.startFresh();
    } catch (e) {
      log(`경고: 새 계정 상태로 엔진을 켜지 못했습니다(${e && e.name})`);
      warnings.push('봇 화면을 켜지 못했어요. 서버를 다시 켜 주세요.');
    }
    if (!saved) return stop(500, 'key_save_failed', '기록 초기화는 끝났는데 새 키를 저장하지 못했어요. [키 넣기]로 키만 다시 넣어 주세요', { accountEpoch: account.epoch });
    keyAudit(ctx, 'keys_switch', 'ok');
    log(`업비트 계정을 바꾸고 기록을 모두 초기화했습니다(${who.tag})`);
    return send(res, 200, { ok: true, configured: true, accountEpoch: account.epoch, owner: job.owner, expireAt: config.keyExpireAt || null, check: keyState.lastCheck, warnings });
  }

  async function handleKeys(req, res, url, ctx) {
    const route = `${req.method} ${url.pathname}`;
    const remote = ctx.channel === 'remote';
    // 로컬 채널: 블로그(Pages) 출처 CORS는 받지 않는다 — 같은 출처(localhost 화면)나 Origin 없는 요청만
    if (!remote && req.headers.origin && !sameOrigins.has(req.headers.origin)) return fail(res, 403, 'bad_origin', '업비트 키는 이 서버의 화면에서만 넣을 수 있어요');
    // 키는 본문으로만(주소는 로그에 남을 수 있다)
    if (url.search) return fail(res, 400, 'key_in_query', '주소에 값을 넣지 마세요(본문으로만 받아요)');
    if (route === 'GET /api/keys/status') return send(res, 200, keyStatus(ctx));
    if (route === 'GET /api/keys/switch') return send(res, 200, await switchPreview(ctx));
    const isSwitch = route === 'POST /api/keys/switch';
    const isSave = route === 'POST /api/keys';
    const isDelete = route === 'DELETE /api/keys';
    const isCheck = route === 'POST /api/keys/check';
    if (!isSave && !isDelete && !isCheck && !isSwitch) return fail(res, 404, 'not_found', '없는 API입니다');
    const action = isSave ? 'keys_set' : isDelete ? 'keys_delete' : isSwitch ? 'keys_switch' : 'keys_check';
    if (!takeKeyAttempt(`${ctx.channel}:${isCheck ? 'check' : 'write'}`)) {
      keyAudit(ctx, action, 'key_rate_limited');
      return fail(res, 429, 'key_rate_limited', '키 저장 시도가 너무 많아요. 10분 뒤에 다시 하세요');
    }
    let body = {};
    const len = Number(req.headers['content-length'] || 0);
    if (len > 0 || req.headers['transfer-encoding'] !== undefined) {
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) return fail(res, 415, 'validation_error', 'Content-Type: application/json만 허용합니다');
      try {
        body = JSON.parse(await readBody(req, KEYS_MAX_BODY));
      } catch (e) {
        if (e.status === 413) return fail(res, 413, 'validation_error', '요청 본문이 너무 커요(1KB)');
        return fail(res, 400, 'validation_error', 'JSON 형식 오류');
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};
    }
    if (isSwitch) {
      if (sw.busy) return fail(res, 409, 'switching', '이미 계정을 바꾸는 중이에요. 잠시 기다려 주세요');
      sw.busy = true;
      return keyLock(() => handleSwitch(res, ctx, body)).finally(() => { sw.busy = false; });
    }
    if (isCheck) {
      return keyLock(async () => {
        if (!config.keyConfigured) return fail(res, 409, 'key_not_configured', '저장된 업비트 키가 없어요');
        const v = await verifyKeys({ accessKey: config.accessKey, secretKey: config.secretKey });
        const code = v.ok ? 'ok' : v.code === 'upbit_unreachable' ? 'upbit_unreachable' : v.reason;
        keyState.lastCheck = { ok: v.ok, code, at: now() };
        if (v.ok && v.expireAt) config.keyExpireAt = v.expireAt;
        keyAudit(ctx, action, code);
        if (!v.ok) return keyFail(res, v);
        return send(res, 200, { ok: true, check: keyState.lastCheck, expireAt: config.keyExpireAt || null });
      });
    }
    return keyLock(async () => {
      const done = (result) => keyAudit(ctx, action, result);
      if (config.keySource === 'env') {
        done('key_from_env');
        return fail(res, 409, 'key_from_env', '서버 실행 설정(환경변수)에 키가 박혀 있어 화면에서 바꿀 수 없어요');
      }
      if (sw.job) {
        done('switch_incomplete');
        return fail(res, 409, 'switch_incomplete', '계정 바꾸기가 끝나지 않았어요. [다른 계정으로 새로 시작]을 다시 눌러 마무리해 주세요');
      }
      const g = keyPinGate(ctx, body);
      if (g) {
        done(g.body.code);
        return send(res, g.status, g.body);
      }
      let access = '';
      let secret = '';
      if (isSave) {
        const k = readKeyPair(body);
        if (k.error) {
          done('key_format');
          return send(res, 400, k.error);
        }
        ({ access, secret } = k);
      }
      if (engine.runningLive) {
        done('live_running');
        return fail(res, 409, 'live_running', '실거래 봇이 돌고 있어요. 먼저 [모두 정지] 하세요');
      }
      const who = keyWho(ctx);
      if (isDelete) {
        try {
          clearStaleMarker();
          // 지운 뒤 다른 계정의 키를 넣는 것을 알아보도록, 이 기록의 키(해시)를 남긴다
          account.save();
          clearUpbitKeys(envFile);
        } catch (e) {
          done('env_write_failed');
          log(`경고: .env에 업비트 키를 지우지 못했습니다(${e && e.code ? e.code : 'error'})`);
          return fail(res, 500, 'env_write_failed', '.env에 쓰지 못했어요(이전 키 그대로)');
        }
        config.accessKey = '';
        config.secretKey = '';
        config.keyConfigured = false;
        config.keyExpireAt = null;
        config.keySource = 'none';
        serverInfo.keyConfigured = false;
        engine.disarm();
        Object.assign(keyState, { lastCheck: null, changedAt: now(), changedBy: who.tag });
        done('ok');
        log(`업비트 키를 지웠습니다(${who.tag})`);
        engine.notifyText(`keys:delete:${now()}`, `🔑 업비트 키를 지웠어요(${who.label}). 유출이 걱정되면 업비트 › Open API 관리에서도 키를 삭제하세요`);
        return send(res, 200, { ok: true, configured: false });
      }
      let v = await verifyKeys({ accessKey: access, secretKey: secret });
      if (!v.ok && !(v.code === 'upbit_unreachable' && body.force === true)) {
        done(v.code === 'upbit_unreachable' ? v.code : v.reason);
        return keyFail(res, v);
      }
      // 확인하는 동안 실거래가 시작됐을 수 있다
      if (engine.runningLive) {
        done('live_running');
        return fail(res, 409, 'live_running', '실거래 봇이 돌고 있어요. 먼저 [모두 정지] 하세요');
      }
      // v2.17 실거래 기록이 있는데 같은 계정의 키인지 모르면 저장 전에 한 번 묻는다("새 키 + 옛 기록" 방지)
      const same = !!v.sameAccount || (!!account.keyHash && hashAccessKey(access) === account.keyHash);
      if (!same && hasLiveRecords() && body.sameAccountConfirmed !== true) {
        done('account_unsure');
        return fail(res, 409, 'account_unsure', '지금까지의 실거래 기록과 같은 업비트 계정의 키인지 알 수 없어요. 다른 계정이면 [다른 계정으로 새로 시작]을 쓰세요');
      }
      try {
        clearStaleMarker();
        setUpbitKeys(envFile, access, secret);
      } catch (e) {
        done('env_write_failed');
        log(`경고: .env에 업비트 키를 쓰지 못했습니다(${e && e.code ? e.code : 'error'})`);
        return fail(res, 500, 'env_write_failed', '.env에 쓰지 못했어요(이전 키 그대로)');
      }
      config.accessKey = access;
      config.secretKey = secret;
      config.keyConfigured = true;
      config.keySource = 'file';
      config.keyExpireAt = v.ok ? v.expireAt : null;
      saveKeyHash(access);
      serverInfo.keyConfigured = true;
      engine.disarm();
      const check = { ok: !!v.ok, code: v.ok ? 'ok' : 'unchecked', at: now() };
      Object.assign(keyState, { lastCheck: check, changedAt: now(), changedBy: who.tag });
      access = '';
      secret = '';
      done(v.ok ? 'ok' : 'ok_unchecked');
      log(`업비트 키를 바꿨습니다(${who.tag}${v.ok ? '' : ' · 업비트 확인 없이 저장'})`);
      engine.notifyText(`keys:set:${now()}`, `🔑 업비트 키가 바뀌었어요(${who.label}). 본인이 아니면 업비트 › Open API 관리에서 키를 삭제하세요`);
      return send(res, 200, { ok: true, configured: true, expireAt: config.keyExpireAt || null, check, warnings: same ? [] : liveHoldingWarning() });
    });
  }

  // 결과 코드 → HTTP 상태. 카카오 쪽 실패도 브라우저 큐가 retryable로 판단하도록 본문에 담는다
  const notifyStatus = (out) => (out.ok ? 200 : out.code === 'not_configured' || out.code === 'not_connected' || out.code === 'reconnect' ? 409 : out.code === 'daily_limit' ? 429 : out.retryable ? 502 : 400);

  /** 카카오 콘솔에 등록할 주소. 원격이면 지금 접속한 https 주소, PC면 .env 값 */
  function kakaoTarget(req, ctx) {
    if (ctx.channel !== 'remote') return { channel: 'local', redirectUri: config.kakaoRedirectUri, linkUrl: config.kakaoLinkUrl };
    const bare = (h) => `https://${String(h || '').trim().toLowerCase().replace(/:443$/, '')}`;
    const base = [bare(req.headers['x-forwarded-host']), bare(req.headers.host)].find((o) => remoteOrigins.has(o)) || [...remoteOrigins][0];
    return { channel: 'remote', redirectUri: `${base}/kakao/callback`, linkUrl: `${base}/`, deviceId: ctx.device?.id || '' };
  }

  const originOf = (u) => {
    try { return new URL(u).origin; } catch (e) { return ''; }
  };

  function kakaoKeysBlocked(ctx) {
    if (config.kakaoKeysFromEnv) return '서버 실행 설정(환경변수)에 카카오 키가 들어 있어 화면에서 바꿀 수 없어요.';
    if (ctx.channel === 'remote' && !remoteAuth.pinConfigured) return '원격 PIN이 없어 휴대폰에서는 카카오 키를 넣을 수 없어요. 서버의 .env로 PIN을 먼저 정하세요.';
    return '';
  }

  /** v0.6 카카오 키 저장(POST)·삭제(DELETE)와 원격 연결 해제. 키 원문은 응답·로그·감사 로그에 넣지 않는다 */
  async function handleKakaoSecure(req, res, route, cors, ctx, url) {
    const isSave = route === 'POST /api/notify/kakao/keys';
    const isDelete = route === 'DELETE /api/notify/kakao/keys';
    const action = isSave ? 'kakao_keys_set' : isDelete ? 'kakao_keys_delete' : 'kakao_disconnect';
    if (ctx.channel !== 'remote' && req.headers.origin && !sameOrigins.has(req.headers.origin)) return fail(res, 403, 'bad_origin', '카카오 키는 이 서버의 화면에서만 넣을 수 있어요', cors);
    if (url.search) return fail(res, 400, 'key_in_query', '주소에 값을 넣지 마세요(본문으로만 받아요)', cors);
    if (!takeKeyAttempt(`${ctx.channel}:kakao`)) {
      keyAudit(ctx, action, 'key_rate_limited');
      return fail(res, 429, 'key_rate_limited', '시도가 너무 많아요. 10분 뒤에 다시 하세요', cors);
    }
    const body = await readRemoteJson(req, res);
    if (body === undefined) return;
    return keyLock(async () => {
      const stop = (status, code, message) => {
        keyAudit(ctx, action, code);
        return fail(res, status, code, message, cors);
      };
      const blocked = isSave || isDelete ? kakaoKeysBlocked(ctx) : '';
      if (blocked) return stop(409, 'kakao_keys_blocked', blocked);
      if (sw.busy || sw.job) return stop(409, 'switching', '업비트 계정을 바꾸는 중이에요. 끝난 뒤 다시 하세요');
      const g = keyPinGate(ctx, body);
      if (g) {
        keyAudit(ctx, action, g.body.code);
        return send(res, g.status, g.body, cors);
      }
      const rest = typeof body.restKey === 'string' ? body.restKey.trim() : '';
      const secret = typeof body.clientSecret === 'string' ? body.clientSecret.trim() : '';
      if (isSave) {
        if (!KAKAO_KEY_RE.test(rest)) return stop(400, 'key_format', rest ? 'REST API 키는 영문·숫자 20~100자예요(공백·기호 없이)' : 'REST API 키를 넣어 주세요');
        if (!KAKAO_KEY_RE.test(secret)) return stop(400, 'key_format', secret ? '클라이언트 시크릿은 영문·숫자 20~100자예요(공백·기호 없이)' : '클라이언트 시크릿을 넣어 주세요');
        if (rest === secret) return stop(400, 'key_format', '두 칸에 같은 값을 넣었어요');
      }
      const who = keyWho(ctx);
      // 연결이 끊기기 전에 지금 받는 사람에게 알린다(본인이 아닐 때 알아채도록)
      if (kakao.status().connected) await engine.notifyAndWait(`kakao:${action}:${now()}`, `🔔 카카오 알림 연결을 ${isSave ? '새 키로 바꾸려고 ' : ''}끊어요(${who.label}). 본인이 아니면 봇 화면을 확인하세요`, 3000);
      if (isSave || isDelete) {
        try {
          if (isSave) setKakaoKeys(envFile, rest, secret);
          else clearKakaoKeys(envFile);
        } catch (e) {
          log(`경고: .env의 카카오 키를 고치지 못했습니다(${e && e.code ? e.code : 'error'})`);
          return stop(500, 'env_write_failed', '.env에 쓰지 못했어요(이전 키 그대로)');
        }
        kakao.setKeys(isSave ? rest : '', isSave ? secret : '');
      } else {
        kakao.disconnect();
      }
      keyAudit(ctx, action, 'ok');
      log(`카카오 ${isSave ? '키를 저장했습니다' : isDelete ? '키를 지웠습니다' : '연결을 해제했습니다'}(${who.tag})`);
      return send(res, 200, { ok: true, configured: kakao.configured }, cors);
    });
  }

  async function handleNotify(req, res, route, cors, ctx, url) {
    if (route === 'GET /api/notify/status') {
      const t = kakaoTarget(req, ctx);
      const blocked = kakaoKeysBlocked(ctx);
      return send(res, 200, {
        ok: true,
        ...kakao.status(),
        setup: { redirectUri: t.redirectUri, webDomain: originOf(t.linkUrl), canEditKeys: !blocked, blockedReason: blocked, pinRequired: ctx.channel === 'remote' || remoteAuth.pinConfigured }
      }, cors);
    }
    if (route === 'POST /api/notify/kakao/login') {
      if (!kakao.configured) return fail(res, 409, 'not_configured', '카카오 키가 없어요. 먼저 REST API 키와 클라이언트 시크릿을 넣어 주세요', cors);
      if (ctx.channel === 'remote') {
        // 알림 받는 사람을 바꾸려면 먼저 연결 해제(PIN)를 거친다
        if (kakao.status().connected) return fail(res, 409, 'already_connected', '이미 연결돼 있어요. 다른 계정으로 바꾸려면 먼저 [연결 해제]를 누르세요');
        keyAudit(ctx, 'kakao_login', 'ok');
      }
      return send(res, 200, { ok: true, url: kakao.createAuthUrl(kakaoTarget(req, ctx)) }, cors);
    }
    if (route === 'POST /api/notify/kakao/keys' || route === 'DELETE /api/notify/kakao/keys' || (route === 'POST /api/notify/kakao/disconnect' && ctx.channel === 'remote')) {
      return handleKakaoSecure(req, res, route, cors, ctx, url);
    }
    if (route === 'POST /api/notify/kakao/disconnect') {
      kakao.disconnect();
      return send(res, 200, { ok: true }, cors);
    }
    if (route === 'POST /api/notify/test') {
      const out = await kakao.sendTest();
      return send(res, notifyStatus(out), out, cors);
    }
    if (route === 'POST /api/notify/send') {
      const body = await readJson(req, res, cors);
      if (body === undefined) return;
      if (!body || typeof body !== 'object' || typeof body.id !== 'string' || !NOTIFY_ID_RE.test(body.id)) {
        return fail(res, 400, 'validation_error', 'id 형식 오류', cors);
      }
      const text = sanitizeText(body.text);
      if (!text) return fail(res, 400, 'validation_error', 'text는 1~200자여야 합니다', cors);
      const out = await kakao.send({ id: body.id, text });
      return send(res, notifyStatus(out), out, cors);
    }
    return fail(res, 404, 'not_found', '없는 API입니다', cors);
  }

  // 카카오 로그인 리다이렉트. 로컬 토큰 대신 1회용 state로 확인한다. 응답에는 코드·토큰을 넣지 않는다
  async function handleKakaoCallback(req, res, url, channel = 'local') {
    if (req.method !== 'GET') return fail(res, 405, 'method_not_allowed', '허용되지 않은 메서드');
    const q = url.searchParams;
    const out = await kakao.handleCallback({ code: q.get('code'), state: q.get('state'), error: q.get('error'), channel, deviceOk: (id) => remoteAuth.list().some((d) => d.id === id) });
    const esc = (t) => String(t).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    const html = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>카카오 연결</title>`
      + `<style>body{font-family:system-ui,sans-serif;max-width:420px;margin:15vh auto;padding:0 16px;line-height:1.6}h1{font-size:1.2rem}</style></head>`
      + `<body><h1>${out.ok ? '✅ 카카오 연결 완료' : '⚠ 카카오 연결 실패'}</h1><p>${esc(out.message)}</p></body></html>`;
    res.writeHead(out.status, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'"
    });
    res.end(html);
  }

  function serveStatic(req, res, rawUrl, url, remote = false) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'method_not_allowed', '허용되지 않은 메서드');
    // 경로 탈출 시도는 정규화 전에 차단
    if (/(^|[\\/])\.\.([\\/]|$)|%2e%2e|%2f|%5c|\0/i.test(rawUrl)) return fail(res, 403, 'forbidden', '접근할 수 없는 경로');
    let rel;
    try {
      rel = decodeURIComponent(url.pathname);
    } catch (e) {
      return fail(res, 400, 'bad_path', '잘못된 경로');
    }
    let file = path.resolve(APP_ROOT, `.${rel}`);
    if (!file.startsWith(APP_ROOT + path.sep) && file !== APP_ROOT) return fail(res, 403, 'forbidden', '접근할 수 없는 경로');
    // server/ 폴더(.env 포함)와 숨김 파일은 서빙하지 않는다
    if (file === SERVER_DIR || file.startsWith(SERVER_DIR + path.sep)) return fail(res, 404, 'not_found', '없음');
    if (path.relative(APP_ROOT, file).split(path.sep).some((seg) => seg.startsWith('.'))) return fail(res, 404, 'not_found', '없음');
    try {
      if (fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
    } catch (e) {
      return fail(res, 404, 'not_found', '없음');
    }
    const type = MIME[path.extname(file).toLowerCase()];
    if (!type) return fail(res, 404, 'not_found', '없음');
    fs.readFile(file, (err, data) => {
      if (err) return fail(res, 404, 'not_found', '없음');
      const isHtml = type.startsWith('text/html');
      const extra = remote ? { 'Cache-Control': isHtml ? 'no-store' : 'no-cache', ...(isHtml ? { 'Content-Security-Policy': htmlCsp(data.toString('utf8')) } : {}) } : {};
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', ...extra });
      res.end(req.method === 'HEAD' ? undefined : data);
    });
  }

  const server = http.createServer(async (req, res) => {
    const rawUrl = req.url || '/';
    res.on('finish', () => log(`${req.remoteTag || ''}${req.method} ${rawUrl.split('?')[0]} ${res.statusCode}`));
    try {
      // DNS 리바인딩 방지. v2.8: REMOTE_HOSTS(Tailscale serve 주소)로 온 요청은 '원격' 채널
      const channel = channelOf(req);
      if (!channel) return fail(res, 403, 'bad_host', '허용되지 않은 Host');
      if (channel === 'remote') {
        req.remoteTag = '[원격] ';
        return await handleRemote(req, res, rawUrl);
      }
      const origin = req.headers.origin;
      const cors = origin ? corsHeaders(origin) : {};
      if (origin && !sameOrigins.has(origin) && !cors['Access-Control-Allow-Origin']) {
        return fail(res, 403, 'bad_origin', '허용되지 않은 출처');
      }
      if (req.method === 'OPTIONS') {
        if (!cors['Access-Control-Allow-Origin']) return fail(res, 403, 'bad_origin', '허용되지 않은 출처');
        res.writeHead(204, cors);
        return res.end();
      }
      const url = new URL(rawUrl, `http://${req.headers.host}`);
      if (url.pathname === '/health' && req.method === 'GET') {
        return send(res, 200, healthBody({ buysLeft: buysLeft(), ...(remoteCfg.enabled ? { remote: { channel: 'local', enabled: true } } : {}) }), cors);
      }
      if (url.pathname === '/kakao/callback') return await handleKakaoCallback(req, res, url);
      if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url, cors);
      return serveStatic(req, res, rawUrl, url);
    } catch (e) {
      // 오류 메시지에 키가 섞이지 않도록 일반 문구만 응답
      log(`오류: ${e && e.name}`);
      if (!res.headersSent) fail(res, 500, 'internal', '서버 내부 오류');
    }
  });

  /** 오늘 남은 매수 횟수는 브라우저가 봇을 돌리는 PC 화면만 쓴다. 등록 전에도 열리는 원격 응답에는 넣지 않는다(휴대폰은 엔진 상태로 받는다) */
  function healthBody(extra) {
    return {
          ok: true,
          app: APP_ID,
          version: VERSION,
          dryRun: config.dryRun,
          keyConfigured: config.keyConfigured,
          maxOrderKrw: config.maxOrderKrw,
          maxMarketKrw: config.maxMarketKrw,
          dailyMaxOrders: config.dailyMaxOrders,
          allowedMarkets: config.allowedMarkets,
          allowPagesOrigin: config.allowPagesOrigin,
          keyExpireAt: config.keyExpireAt || null,
          // v2.17 뜻 없는 무작위 값: 브라우저에 남은 기록이 이 계정의 것인지 비교용('' = 계정을 바꾼 적 없음)
          accountEpoch: account.epoch,
          features: FEATURES,
          // v2.5 화면이 로그인(토큰) 전에 원격 보기 여부를 알도록 실행 주체만 알린다
          engine: { owner: engine.owner, mode: engine.mode },
          ...extra
    };
  }

  // v2.8 원격 채널(휴대폰 → tailscale serve → 이 서버). 보안 헤더는 정적 파일 포함 전부
  async function handleRemote(req, res, rawUrl) {
    setRemoteHeaders(res);
    const chk = checkRemote(req, res);
    if (!chk) return;
    const url = new URL(rawUrl, 'https://remote.invalid');
    if (url.pathname === '/health' && req.method === 'GET') {
      // 인증 전 상태 확인이라 실패를 잠금 카운터에 세지 않는다(해제된 기기의 주기적 /health가 새 등록을 잠그지 않게). 무효 쿠키는 지운다
      const a = remoteAuth.authenticate(req.headers.cookie, chk.login, { count: false });
      return send(res, 200, healthBody({ remote: { channel: 'remote', paired: a.ok } }), a.ok || a.reason === 'none' ? {} : { 'Set-Cookie': clearDeviceCookie() });
    }
    // 카카오에서 돌아올 때는 SameSite=Strict 기기 쿠키가 오지 않는다 → Tailscale 신원(checkRemote)과 등록 기기만 만들 수 있는 1회용 state로 확인
    if (url.pathname === '/kakao/callback') return handleKakaoCallback(req, res, url, 'remote');
    if (url.pathname.startsWith('/api/')) return handleRemoteApi(req, res, url, chk.login);
    return serveStatic(req, res, rawUrl, url, true);
  }
  server.engine = engine;
  // 꺼지기 전에 결과를 못 본 주문: 켤 때 업비트에 다시 물어 장부를 맞춘다
  server.confirmPending = confirmPending;
  server.remoteAuth = remoteAuth;
  server.serverInfo = serverInfo;
  server.account = account;
  server.checkAccountAtStart = checkAccountAtStart;
  server.on('close', () => engine.shutdown());
  return server;
}

function restrictFile(file) {
  try {
    fs.chmodSync(file, 0o600); // Windows에서는 효과가 제한적
  } catch (e) {
    // 무시
  }
}

// 첫 실행: .env가 없으면 .env.example을 복사하고 안내 후 종료
export function ensureEnvFile(envFile, exampleFile) {
  if (fs.existsSync(envFile)) {
    restrictFile(envFile);
    return true;
  }
  fs.copyFileSync(exampleFile, envFile);
  restrictFile(envFile);
  return false;
}

// 키 만료일 확인 (조회 전용). 키 값은 출력하지 않는다
export async function checkKeyExpiry(config, fetchImpl = globalThis.fetch, now = Date.now()) {
  try {
    const jwt = makeJwt({ accessKey: config.accessKey, secretKey: config.secretKey });
    const r = await fetchImpl(`${UPBIT_API}${API_KEYS_PATH}`, {
      headers: { Authorization: `Bearer ${jwt}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
    });
    const data = await r.json().catch(() => null);
    if (!r.ok) return { level: 'warn', message: `키 확인 실패: ${data?.error?.name || r.status} (권한·허용 IP를 확인하세요)` };
    const mine = (Array.isArray(data) ? data : []).find((k) => k.access_key === config.accessKey);
    if (!mine || !mine.expire_at) return { level: 'warn', message: '키 만료일을 확인하지 못했습니다' };
    const exp = Date.parse(mine.expire_at);
    config.keyExpireAt = mine.expire_at;
    const days = Math.floor((exp - now) / 86400000);
    if (days < 0) return { level: 'error', message: `API 키가 만료되었습니다(${mine.expire_at}). 업비트에서 새로 발급하세요` };
    if (days <= KEY_EXPIRE_WARN_DAYS) return { level: 'warn', message: `API 키가 ${days}일 후 만료됩니다(${mine.expire_at})` };
    return { level: 'ok', message: `API 키 만료일: ${mine.expire_at}` };
  } catch (e) {
    return { level: 'warn', message: '키 확인 실패: 업비트 서버에 연결할 수 없습니다' };
  }
}

export function start() {
  const envFile = path.join(SERVER_DIR, '.env');
  if (!ensureEnvFile(envFile, path.join(SERVER_DIR, '.env.example'))) {
    console.log('처음 실행이라 설정 파일(.env)을 만들었습니다.');
    console.log(`  ${envFile}`);
    console.log('메모장 등으로 .env를 열어 UPBIT_ACCESS_KEY, UPBIT_SECRET_KEY에 본인 키를 넣고 다시 실행하세요.');
    console.log('키를 넣지 않아도 다시 실행하면 모의투자 화면은 쓸 수 있습니다.');
    console.log('API 키 권한은 "자산조회"·"주문조회"·"주문하기"만 체크하세요. 출금 권한은 절대 체크하지 마세요.');
    process.exitCode = 0;
    return null;
  }
  // v2.17 계정 바꾸기가 중간에 멈췄으면 .env·장부를 읽기 전에 취소하거나 마무리한다. 못 하면 시작하지 않는다
  try {
    finishAccountSwitch({ envFile, files: dataFiles(path.join(SERVER_DIR, 'data')), log: (m) => console.log(m) });
  } catch (e) {
    console.log(`업비트 계정 바꾸기를 마무리하지 못해 서버를 시작하지 않습니다(${e.code || e.name}).`);
    console.log(`  ${path.join(SERVER_DIR, 'data')} 폴더와 .env에 쓸 수 있는지 확인한 뒤 다시 켜 주세요. 옛 기록으로 새 계정이 매매하는 것을 막기 위한 멈춤입니다.`);
    process.exitCode = 1;
    return null;
  }
  const env = loadEnv(envFile);
  let newToken = false;
  if (!env.LOCAL_TOKEN) {
    env.LOCAL_TOKEN = crypto.randomBytes(24).toString('base64url');
    try {
      setEnvValue(envFile, 'LOCAL_TOKEN', env.LOCAL_TOKEN);
      restrictFile(envFile);
      newToken = true;
    } catch (e) {
      console.log('경고: .env에 토큰을 저장하지 못했습니다. 이번 실행에만 쓰는 토큰을 만듭니다.');
      newToken = true;
    }
  }
  // v2.8 원격 PIN: 평문(REMOTE_PIN)은 해시(REMOTE_PIN_HASH)로 바꾸고 평문 줄은 지운다
  try {
    if (migrateRemotePin(envFile, env).changed) {
      restrictFile(envFile);
      console.log('원격 PIN을 해시로 바꿔 .env에 저장했습니다(REMOTE_PIN 평문 줄은 지움).');
    }
  } catch (e) {
    console.log('경고: 원격 PIN을 .env에 해시로 저장하지 못했습니다. 이번 실행에만 씁니다.');
  }
  const config = loadConfig(env);
  const server = createApp(config);
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') console.log(`포트 ${config.port}이(가) 이미 사용 중입니다. 서버가 이미 켜져 있는지 확인하거나 .env의 PORT를 바꾸세요.`);
    else console.log(`서버 시작 실패: ${e.code || e.name}`);
    process.exitCode = 1;
  });
  server.listen(config.port, '127.0.0.1', async () => {
    console.log(`업비트 봇 05호 로컬 서버 v${VERSION}`);
    console.log(`브라우저에서 http://127.0.0.1:${config.port}/ 을 여세요`);
    if (newToken) {
      console.log(`로컬 토큰(처음 한 번만 표시, .env의 LOCAL_TOKEN에 저장됨): ${config.localToken}`);
    } else {
      console.log('로컬 토큰: .env 파일의 LOCAL_TOKEN 값을 실거래 진입 화면에 입력하세요');
    }
    console.log(`DRY_RUN: ${config.dryRun ? 'true (업비트로 주문을 보내지 않음)' : 'false (실제 주문!)'}`);
    console.log(`API 키 설정: ${config.keyConfigured ? '예' : '아니오'} · 허용 마켓: ${config.allowedMarkets.join(', ') || '없음'} · 1회 최대 ${config.maxOrderKrw}원 · 종목당 최대 ${config.maxMarketKrw}원 · 하루 ${config.dailyMaxOrders}회`);
    if (config.keySource === 'env') console.log('경고: 업비트 키가 서버 실행 환경(환경변수)에 들어 있어 .env·화면(설정 › 업비트 키)으로 바꿔도 무시됩니다. 실행 설정(systemd Environment= 등)에서 키를 빼세요');
    else console.log('업비트 키는 화면(설정 › 업비트 키)에서도 넣고 바꿀 수 있어요(서버 재시작 불필요)');
    const accWarn = server.checkAccountAtStart();
    if (accWarn) console.log(`경고: ${accWarn}`);
    if (config.pagesOrigin) console.log(`추가 허용 출처: ${config.pagesOrigin}`);
    if (config.kakaoRestKey && config.kakaoClientSecret) console.log(`카카오톡 알림: 키 설정됨 · 리다이렉트 ${config.kakaoRedirectUri} · 하루 최대 ${config.notifyDailyMax}건`);
    for (const w of config.remote.warnings) console.log(`경고: ${w}`);
    if (config.remote.enabled) {
      for (const h of config.remote.hosts) console.log(`원격 접속: https://${h.replace(/:443$/, '')}/ (Tailscale serve 필요 · Funnel은 쓰지 마세요)`);
      console.log(`원격 PIN: ${config.remote.pinHash ? '설정됨' : '없음 — 휴대폰에서 실거래 시작·매매·한도 늘리기·키 바꾸기는 막힘'} · 등록 기기 ${server.remoteAuth.count}대 · 기기 세션 최대 ${config.remote.deviceDays}일(${config.remote.idleDays}일 미사용 시 만료)`);
    }
    console.log('이 프로그램은 본인 계좌·본인 판단·본인 책임으로 사용하는 도구이며 수익을 보장하지 않습니다.');
    if (!globalThis.WebSocket) console.log('참고: 이 Node에는 내장 WebSocket이 없어 서버 실행 시세를 2초 간격 폴링으로 받습니다(Node 22 이상 권장)');
    console.log('서버에서 실행 중인 봇은 탭·브라우저를 닫아도 계속 돕니다. 단, PC가 절전에 들어가거나 이 창을 닫으면 멈춥니다.');
    server.confirmPending().catch(() => {});
    try {
      const b = await server.engine.boot();
      if (server.engine.owner === 'server') console.log(`서버 실행 이어서 시작(${server.engine.mode === 'live' ? `실거래 — ${b.selling.length}종목은 파는 것만 이어서 함${b.stopped.length ? `, ${b.stopped.length}종목은 정지` : ''}. 다시 사려면 앱에서 [시작]` : `모의 — ${b.resumed.length}종목 재개`})`);
    } catch (e) {
      console.log(`경고: 서버 실행 복원 실패(${e && e.name})`);
    }
    if (!config.dryRun && config.keyConfigured) {
      const r = await checkKeyExpiry(config);
      console.log(`${r.level === 'ok' ? '' : '경고: '}${r.message}`);
    }
  });
  // 종료 신호(Ctrl+C, 창 닫기)에서 엔진 상태를 바로 저장
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    try {
      process.on(sig, () => {
        server.engine.shutdown();
        process.exit(0);
      });
    } catch (e) {
      // 지원하지 않는 신호
    }
  }
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  start();
}
