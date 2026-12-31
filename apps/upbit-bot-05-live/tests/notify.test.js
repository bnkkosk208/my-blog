// v2.4 매입·평가금액 표시 + 카카오톡 매매 알림 테스트. 카카오·업비트는 가짜 응답(실제 네트워크 없음)
// 실행: node --test tests/notify.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { computeAccountSummary } from '../lib/bot-manager.js';
import { formatTradeText, formatAlertText, formatNoticeText, notifyId, noticeId, clampText, NOTIFY_ID_RE } from '../lib/notify-format.js';
import { createNotifier, notifyPlan, normalizeNotifySettings, RETRY_DELAYS_MS } from '../ui/notify.js';
import { poorMsg } from '../lib/strategies.js';
import { bench, fakeLive, orderError, D0, DAY, HOUR, T0, TARGET, MIN } from './helpers.js';
import { createApp, loadConfig } from '../server/server.js';
import { createKakao, sanitizeText } from '../server/kakao.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const AT = Date.UTC(2026, 11, 18, 5, 3, 21); // 12/18 14:03:21 KST
const len = (s) => [...s].length;
const slotOf = (id, market) => ({ id, market });

// ---------- 매입·평가금액 ----------

test('계좌 요약: 총매입·총평가·평가손익은 봇 슬롯 포지션만, 가격 없으면 평균가로 임시 계산', () => {
  const slots = [slotOf('s1', 'KRW-BTC'), slotOf('s2', 'KRW-ETH'), slotOf('s3', 'KRW-XRP')];
  const states = {
    s1: { position: { qty: 0.01, cost: 400200, avgPrice: 40000000 } },
    s2: { position: { qty: 1, cost: 3001500, avgPrice: 3000000 } },
    s3: { position: { qty: 100, cost: 100050, avgPrice: 1000 } }
  };
  // 실거래 원래 보유(DOGE)·슬롯 밖 코인은 총매입·총평가에 넣지 않는다
  const balance = { krw: 100000, coins: { BTC: { qty: 0.02, avgPrice: 40000000 }, ETH: { qty: 1, avgPrice: 3000000 }, XRP: { qty: 100, avgPrice: 1000 }, DOGE: { qty: 1000, avgPrice: 100 } } };
  const a = computeAccountSummary({ mode: 'live', balance, prices: { 'KRW-BTC': 50000000, 'KRW-ETH': 3100000 }, slots, states });
  assert.equal(a.totalCost, 400200 + 3001500 + 100050);
  assert.equal(a.totalValue, 500000 + 3100000 + 100 * 1000);
  assert.equal(a.valueEstimated, true, 'XRP 가격 없음 → 평균가');
  assert.equal(a.holdingCount, 3);
  assert.equal(Math.round(a.totalPnl), Math.round(a.totalValue - a.totalCost));
  assert.ok(Math.abs(a.totalPnlPct - a.totalPnl / a.totalCost) < 1e-12);
  assert.equal(a.unrealized, a.totalPnl, '예전 unrealized는 totalPnl과 같은 값');
});

test('계좌 요약: 보유 0개면 totalPnlPct=null, 부분 매도 후 cost 비례 감소 반영', () => {
  const slots = [slotOf('s1', 'KRW-BTC')];
  const none = computeAccountSummary({ mode: 'paper', balance: { krw: 1000000, coins: {} }, prices: {}, slots, states: { s1: { position: null } } });
  assert.equal(none.totalCost, 0);
  assert.equal(none.totalValue, 0);
  assert.equal(none.totalPnlPct, null);
  assert.equal(none.holdingCount, 0);
  // 0.02 BTC를 800,400원에 산 뒤 절반 매도 → cost 400,200
  const half = { qty: 0.01, cost: 800400 * (0.01 / 0.02), avgPrice: 40000000 };
  const a = computeAccountSummary({ mode: 'paper', balance: null, prices: { 'KRW-BTC': 41000000 }, slots, states: { s1: { position: half } } });
  assert.equal(a.totalCost, 400200);
  assert.equal(a.totalValue, 410000);
  assert.equal(Math.round(a.totalPnl), 9800);
  assert.equal(a.valueEstimated, false);
});

// ---------- 메시지 형식 ----------

test('formatTradeText: 매수는 손절가와 파는 때, 직접 판 것은 손익, 일부 매도, DRY-RUN 표시, KST 시각', () => {
  const buy = { kind: 'buy', mode: 'paper', market: 'KRW-BTC', price: 143250000, qty: 0.000698, krw: 100000, fee: 50, at: AT, stopLine: 136087500, sellAt: Date.UTC(2026, 11, 19) };
  assert.equal(formatTradeText(buy, { korean: '비트코인' }), '[모의] 매수 · 비트코인(BTC)\n가격 143,250,000원 · 금액 100,000원\n손절가 136,088,000원 · 내일 오전 9시에 팔지 정해요\n12/18 14:03:21 KST');
  // 자정을 넘긴 새벽에 샀으면 파는 때는 '오늘'이 아니라 아직 같은 하루의 끝이다
  assert.match(formatTradeText({ ...buy, sellAt: Date.UTC(2026, 11, 18) }), /오늘 오전 9시에 팔지 정해요/);
  assert.match(formatTradeText({ ...buy, at: Date.UTC(2026, 11, 18, 18) }), /오늘 오전 9시에 팔지 정해요/, '새벽 3시에 샀으면 오늘 오전 9시다');
  const sell = { kind: 'sell', sell: 'manual', mode: 'live', market: 'KRW-BTC', price: 157000000, qty: 0.000698, krw: 109586, fee: 55, pnl: 9481, pnlPct: 0.0947, at: AT };
  assert.equal(formatTradeText(sell, { korean: '비트코인' }), '[실거래] 수동 매도 · 비트코인(BTC)\n가격 157,000,000원 · 금액 109,586원\n+9,481원(+9.5%)\n12/18 14:03:21 KST');
  const part = formatTradeText({ ...sell, sell: 'stop', part: true, dryRun: true, market: 'KRW-ETH', pnl: -1234, pnlPct: -0.004 });
  assert.match(part, /^\[실거래·DRY-RUN\] 손절\(일부\) · ETH/);
  assert.match(part, /\n−1,234원\(−0\.4%\)\n나머지도 계속 팔아요\n/);
});

test('formatTradeText: 아주 긴 종목명에서도 200자 이내, 시각 줄은 남는다', () => {
  const t = formatTradeText({ kind: 'sell', mode: 'live', market: 'KRW-BTC', price: 1e8, qty: 0.12345678, krw: 12345678, fee: 6172, pnl: -1234567, pnlPct: -0.1, part: true, sell: 'day', at: AT }, { korean: '가'.repeat(80) });
  assert.ok(len(t) <= 200, `길이 ${len(t)}`);
  assert.ok(t.endsWith('12/18 14:03:21 KST'));
  const e = formatAlertText({ mode: 'paper', market: 'KRW-BTC', msg: 'x'.repeat(500), at: AT }, { korean: '비트코인' });
  assert.ok(len(e) <= 200);
  assert.match(e, /^\[모의\] ⚠ 봇 오류 · 비트코인\(BTC\)/);
  assert.match(formatAlertText({ mode: 'live', reason: '하루 손실 한도', at: AT }, { kind: 'halt' }), /^\[실거래\] ⏸ 신규 매수 중단 · 하루 손실 한도/);
  assert.equal(len(clampText('가'.repeat(300))), 200);
});

test('notifyId: 같은 체결은 같은 id, 서버 형식 통과', () => {
  const e = { mode: 'paper', slotId: 's1', market: 'KRW-BTC', kind: 'buy', at: AT, qty: 0.000698 };
  assert.equal(notifyId(e), notifyId({ ...e }));
  assert.notEqual(notifyId(e), notifyId({ ...e, kind: 'sell' }));
  assert.match(notifyId(e), NOTIFY_ID_RE);
  assert.match(notifyId({ ...e, slotId: '한글/../x'.repeat(30) }), NOTIFY_ID_RE);
});

// ---------- 가짜 카카오 ----------

function fakeKakao() {
  const st = { calls: [], memo: [], plans: [], refreshPlans: [], codePlans: [], n: 0 };
  const res = (status, body) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => body });
  st.fetch = async (url, opt = {}) => {
    const u = new URL(url);
    const body = new URLSearchParams(opt.body || '');
    st.calls.push({ url: u.origin + u.pathname, method: opt.method, headers: opt.headers || {}, body });
    if (u.origin === 'https://kauth.kakao.com' && u.pathname === '/oauth/token') {
      if (body.get('grant_type') === 'authorization_code') {
        const p = st.codePlans.shift();
        if (p) return res(p.status, p.body);
        st.n += 1;
        return res(200, { access_token: `AT-${st.n}`, token_type: 'bearer', expires_in: 43199, refresh_token: `RT-${st.n}`, refresh_token_expires_in: 5184000, scope: 'talk_message' });
      }
      if (body.get('grant_type') === 'refresh_token') {
        const p = st.refreshPlans.shift();
        if (p?.network) throw new Error('down');
        if (p) return res(p.status, p.body);
        st.n += 1;
        return res(200, { access_token: `AT-${st.n}`, token_type: 'bearer', expires_in: 43199 });
      }
    }
    if (u.origin === 'https://kapi.kakao.com' && u.pathname === '/v2/api/talk/memo/default/send') {
      const p = st.plans.shift();
      if (p?.network) throw new Error('down');
      st.memo.push({ auth: opt.headers.Authorization, template: JSON.parse(body.get('template_object')) });
      if (p) return res(p.status, p.body);
      return res(200, { result_code: 0 });
    }
    return res(404, { msg: 'not found' });
  };
  return st;
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'upbit-notify-test-'));
}

function kakaoFixture({ now = () => AT, dailyMax = 100 } = {}) {
  const dir = tmpDir();
  const k = fakeKakao();
  const logs = [];
  const tokenFile = path.join(dir, 'data', 'kakao-token.json');
  const kakao = createKakao({
    restKey: 'REST-KEY', clientSecret: 'SECRET-VALUE', redirectUri: 'http://localhost:8787/kakao/callback', linkUrl: 'http://localhost:8787/',
    tokenFile, dailyMax, fetchImpl: k.fetch, now, log: (m) => logs.push(m)
  });
  return { dir, k, kakao, tokenFile, logs, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

async function connect(fx) {
  const url = new URL(fx.kakao.createAuthUrl());
  return fx.kakao.handleCallback({ code: 'CODE-1', state: url.searchParams.get('state') });
}

test('인가 URL: client_id·redirect_uri(정확히 같은 값)·response_type=code·scope=talk_message·state', () => {
  const fx = kakaoFixture();
  const u = new URL(fx.kakao.createAuthUrl());
  assert.equal(u.origin + u.pathname, 'https://kauth.kakao.com/oauth/authorize');
  assert.equal(u.searchParams.get('client_id'), 'REST-KEY');
  assert.equal(u.searchParams.get('redirect_uri'), 'http://localhost:8787/kakao/callback');
  assert.equal(u.searchParams.get('response_type'), 'code');
  assert.equal(u.searchParams.get('scope'), 'talk_message');
  assert.match(u.searchParams.get('state'), /^[A-Za-z0-9_-]{20,}$/);
  fx.cleanup();
});

test('콜백: state 불일치·재사용·만료 거부, access_denied, 성공 시 client_secret 포함·파일 0600·토큰 미노출', async () => {
  let t = AT;
  const fx = kakaoFixture({ now: () => t });
  const s1 = new URL(fx.kakao.createAuthUrl()).searchParams.get('state');
  assert.equal((await fx.kakao.handleCallback({ code: 'C', state: 'wrong' })).status, 400, '불일치');
  // 불일치는 state를 소모하지 않는다 → 원래 state로 계속 가능
  const denied = await fx.kakao.handleCallback({ error: 'access_denied', state: s1 });
  assert.equal(denied.ok, false);
  assert.match(denied.message, /동의를 취소/);
  assert.equal((await fx.kakao.handleCallback({ code: 'C', state: s1 })).status, 400, '재사용 거부');
  const s2 = new URL(fx.kakao.createAuthUrl()).searchParams.get('state');
  t += 11 * 60 * 1000;
  assert.equal((await fx.kakao.handleCallback({ code: 'C', state: s2 })).status, 400, '10분 만료');
  t = AT;
  const ok = await connect(fx);
  assert.equal(ok.ok, true);
  assert.doesNotMatch(ok.message, /AT-|RT-|CODE/);
  const req = fx.k.calls.find((c) => c.body.get('grant_type') === 'authorization_code');
  assert.equal(req.body.get('client_secret'), 'SECRET-VALUE');
  assert.equal(req.body.get('redirect_uri'), 'http://localhost:8787/kakao/callback');
  assert.equal(req.body.get('code'), 'CODE-1');
  if (process.platform !== 'win32') assert.equal(fs.statSync(fx.tokenFile).mode & 0o777, 0o600);
  const saved = JSON.parse(fs.readFileSync(fx.tokenFile, 'utf8'));
  assert.equal(saved.accessToken, 'AT-1');
  assert.equal(saved.refreshToken, 'RT-1');
  assert.equal(saved.refreshExpiresAt, AT + 5184000 * 1000);
  const st = fx.kakao.status();
  assert.equal(st.connected, true);
  assert.doesNotMatch(JSON.stringify(st), /AT-1|RT-1|SECRET/);
  assert.ok(!fx.logs.join('\n').match(/AT-1|RT-1|CODE-1|SECRET/), '로그에 토큰·코드 없음');
  fx.cleanup();
});

test('전송 바디: form-urlencoded template_object(text·link·button_title), Bearer, result_code 0 성공', async () => {
  const fx = kakaoFixture();
  await connect(fx);
  const out = await fx.kakao.send({ id: 'a1', text: '안녕\n두 줄' });
  assert.equal(out.ok, true);
  const call = fx.k.calls.find((c) => c.url.endsWith('/memo/default/send'));
  assert.match(call.headers['Content-Type'], /^application\/x-www-form-urlencoded/);
  assert.equal(call.headers.Authorization, 'Bearer AT-1');
  const tpl = fx.k.memo[0].template;
  assert.equal(tpl.object_type, 'text');
  assert.equal(tpl.text, '[05호] 안녕\n두 줄');
  assert.equal(tpl.link.web_url, 'http://localhost:8787/');
  assert.equal(tpl.link.mobile_web_url, 'http://localhost:8787/');
  assert.equal(tpl.button_title, '앱 열기');
  fx.cleanup();
});

test('갱신: 만료 5분 전 자동 갱신, refresh_token 없으면 유지·있으면 교체, -401 → 1회 갱신 후 재전송', async () => {
  let t = AT;
  const fx = kakaoFixture({ now: () => t });
  await connect(fx);
  t = AT + 43199 * 1000 - 4 * 60 * 1000; // 만료 4분 전
  assert.equal((await fx.kakao.send({ id: 'r1', text: 'x' })).ok, true);
  let saved = JSON.parse(fs.readFileSync(fx.tokenFile, 'utf8'));
  assert.equal(saved.accessToken, 'AT-2', '자동 갱신');
  assert.equal(saved.refreshToken, 'RT-1', '응답에 refresh_token 없으면 유지');
  assert.equal(fx.k.calls.filter((c) => c.body.get('grant_type') === 'refresh_token')[0].body.get('client_secret'), 'SECRET-VALUE');
  fx.k.refreshPlans.push({ status: 200, body: { access_token: 'AT-NEW', expires_in: 43199, refresh_token: 'RT-NEW', refresh_token_expires_in: 5184000 } });
  fx.k.plans.push({ status: 401, body: { code: -401, msg: 'this access token does not exist' } });
  assert.equal((await fx.kakao.send({ id: 'r2', text: 'y' })).ok, true, '401 → 갱신 → 재전송 성공');
  saved = JSON.parse(fs.readFileSync(fx.tokenFile, 'utf8'));
  assert.equal(saved.accessToken, 'AT-NEW');
  assert.equal(saved.refreshToken, 'RT-NEW', '있으면 교체');
  assert.equal(fx.k.memo.at(-1).auth, 'Bearer AT-NEW');
  fx.cleanup();
});

test('갱신 실패 → needsReconnect, -402 → 재연결 필요, 네트워크·-9798은 retryable', async () => {
  let t = AT;
  const fx = kakaoFixture({ now: () => t });
  await connect(fx);
  fx.k.plans.push({ network: true });
  let out = await fx.kakao.send({ id: 'n1', text: 'x' });
  assert.equal(out.retryable, true);
  fx.k.plans.push({ status: 503, body: { code: -9798, msg: 'maintenance' } });
  out = await fx.kakao.send({ id: 'n2', text: 'x' });
  assert.equal(out.retryable, true);
  fx.k.plans.push({ status: 400, body: { code: -10, msg: 'quota' } });
  out = await fx.kakao.send({ id: 'n3', text: 'x' });
  assert.equal(out.retryable, false);
  fx.k.plans.push({ status: 403, body: { code: -402, msg: 'insufficient scopes', required_scopes: ['talk_message'] } });
  out = await fx.kakao.send({ id: 'n4', text: 'x' });
  assert.equal(out.code, 'reconnect');
  assert.equal(fx.kakao.status().needsReconnect, true);
  assert.equal((await fx.kakao.send({ id: 'n5', text: 'x' })).code, 'reconnect', '이후 즉시 거절');
  // 다시 연결하면 풀림 → 갱신 실패(invalid_grant) 시 재연결 필요
  await connect(fx);
  assert.equal(fx.kakao.status().needsReconnect, false);
  t = AT + 13 * 3600 * 1000;
  fx.k.refreshPlans.push({ status: 400, body: { error: 'invalid_grant', error_code: 'KOE322' } });
  out = await fx.kakao.send({ id: 'n6', text: 'x' });
  assert.equal(out.code, 'reconnect');
  assert.equal(fx.kakao.status().needsReconnect, true);
  fx.cleanup();
});

test('중복 id는 1회만, 일일 상한 초과 거부, 텍스트 검사(200자·제어문자)', async () => {
  const fx = kakaoFixture({ dailyMax: 2 });
  await connect(fx);
  assert.equal((await fx.kakao.send({ id: 'd1', text: 'a' })).ok, true);
  const dup = await fx.kakao.send({ id: 'd1', text: 'a' });
  assert.equal(dup.duplicate, true);
  assert.equal(fx.k.memo.length, 1);
  assert.equal((await fx.kakao.send({ id: 'd2', text: 'b' })).ok, true);
  const over = await fx.kakao.send({ id: 'd3', text: 'c' });
  assert.equal(over.code, 'daily_limit');
  assert.equal(fx.k.memo.length, 2);
  assert.equal(sanitizeText('가'.repeat(201)), null);
  assert.equal(sanitizeText(''), null);
  assert.equal(sanitizeText('a\u0007b\r\nc'), 'ab\nc');
  fx.cleanup();
});

// ---------- 서버 라우트 ----------

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function bootServer({ kakaoKeys = true, dailyMax = 100 } = {}) {
  const port = await freePort();
  // 업비트 키 없음(모의투자 사용자) — 알림은 동작해야 한다
  const config = loadConfig({
    PORT: String(port), LOCAL_TOKEN: 'tok', UPBIT_ACCESS_KEY: '', UPBIT_SECRET_KEY: '',
    ...(kakaoKeys ? { KAKAO_REST_API_KEY: 'REST-KEY', KAKAO_CLIENT_SECRET: 'SECRET-VALUE' } : {}),
    NOTIFY_DAILY_MAX: String(dailyMax)
  });
  const dir = tmpDir();
  const k = fakeKakao();
  const logs = [];
  const upbitCalls = [];
  const server = createApp(config, {
    fetchImpl: async (url) => { upbitCalls.push(url); throw new Error('업비트 호출 금지'); },
    kakaoFetch: k.fetch,
    log: (m) => logs.push(m),
    ledgerFile: path.join(dir, 'data', 'positions.json'),
    kakaoTokenFile: path.join(dir, 'data', 'kakao-token.json')
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, p, body, token = 'tok') => {
    const res = await fetch(base + p, {
      method,
      headers: { ...(token ? { 'X-Local-Token': token } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { json = null; }
    return { status: res.status, body: json, text, headers: res.headers };
  };
  const close = async () => {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { port, base, call, close, k, logs, dir, config, upbitCalls };
}

test('서버: /health features, /api/notify/* 로컬 토큰 없으면 401, 업비트 키 없어도 동작', async () => {
  const s = await bootServer();
  try {
    const h = await s.call('GET', '/health', undefined, null);
    assert.deepEqual(h.body.features, ['notify', 'engine', 'remote', 'keys', 'account-switch', 'kakao-setup']);
    assert.equal(h.body.version, '0.1.0');
    assert.equal(h.body.keyConfigured, false);
    assert.equal((await s.call('GET', '/api/notify/status', undefined, null)).status, 401);
    assert.equal((await s.call('POST', '/api/notify/send', { id: 'x', text: 'y' }, 'bad')).status, 401);
    const st = await s.call('GET', '/api/notify/status');
    assert.equal(st.status, 200);
    assert.equal(st.body.configured, true);
    assert.equal(st.body.connected, false);
    assert.equal(st.body.dailyMax, 100);
    // 업비트 라우트는 여전히 키 검사
    assert.equal((await s.call('GET', '/api/accounts')).status, 503);
    assert.equal(s.upbitCalls.length, 0);
  } finally {
    await s.close();
  }
});

test('서버: 연결(login → /kakao/callback) → 테스트 메시지 → send 검증 → 해제, 응답·로그에 토큰·코드 없음', async () => {
  const s = await bootServer();
  try {
    const login = await s.call('POST', '/api/notify/kakao/login');
    assert.equal(login.status, 200);
    const u = new URL(login.body.url);
    assert.equal(u.searchParams.get('redirect_uri'), `http://localhost:${s.port}/kakao/callback`);
    // 브라우저가 리다이렉트로 여는 것처럼(로컬 토큰 없음, Host=localhost)
    const bad = await fetch(`${s.base}/kakao/callback?code=SECRETCODE&state=nope`, { headers: { Host: `localhost:${s.port}` } });
    assert.equal(bad.status, 400);
    const cb = await fetch(`${s.base}/kakao/callback?code=SECRETCODE&state=${u.searchParams.get('state')}`);
    const html = await cb.text();
    assert.equal(cb.status, 200);
    assert.match(html, /연결 완료/);
    assert.doesNotMatch(html, /SECRETCODE|AT-1|RT-1/);
    assert.match(cb.headers.get('content-security-policy'), /default-src 'none'/);
    assert.equal(cb.headers.get('cache-control'), 'no-store');
    const tokenFile = path.join(s.dir, 'data', 'kakao-token.json');
    if (process.platform !== 'win32') assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);

    const st = await s.call('GET', '/api/notify/status');
    assert.equal(st.body.connected, true);
    assert.doesNotMatch(st.text, /AT-1|RT-1|SECRET-VALUE|REST-KEY/);

    const t = await s.call('POST', '/api/notify/test');
    assert.equal(t.status, 200);
    assert.match(s.k.memo[0].template.text, /^\[05호\] 테스트 메시지입니다 · \d\d\/\d\d \d\d:\d\d:\d\d KST$/);

    assert.equal((await s.call('POST', '/api/notify/send', { id: 'bad id!', text: 'x' })).status, 400);
    assert.equal((await s.call('POST', '/api/notify/send', { id: 'ok1', text: '가'.repeat(201) })).status, 400);
    assert.equal((await s.call('POST', '/api/notify/send', { id: 'ok1', text: '' })).status, 400);
    const sent = await s.call('POST', '/api/notify/send', { id: 'ok1', text: '[모의] ▲매수 체결' });
    assert.equal(sent.body.ok, true);
    const dup = await s.call('POST', '/api/notify/send', { id: 'ok1', text: '[모의] ▲매수 체결' });
    assert.equal(dup.body.duplicate, true);
    assert.equal(s.k.memo.length, 2);

    const log = s.logs.join('\n');
    assert.match(log, /GET \/kakao\/callback 200/);
    assert.doesNotMatch(log, /SECRETCODE|AT-1|RT-1|SECRET-VALUE|매수 체결/);

    assert.equal((await s.call('POST', '/api/notify/kakao/disconnect')).body.ok, true);
    assert.equal(fs.existsSync(tokenFile), false);
    assert.equal((await s.call('GET', '/api/notify/status')).body.connected, false);
    const nc = await s.call('POST', '/api/notify/send', { id: 'ok2', text: 'x' });
    assert.equal(nc.body.code, 'not_connected');
    assert.equal(nc.body.retryable, false);
  } finally {
    await s.close();
  }
});

test('서버: 카카오 키 없으면 configured=false, login 409, 일일 상한 429', async () => {
  const s = await bootServer({ kakaoKeys: false });
  try {
    assert.equal((await s.call('GET', '/api/notify/status')).body.configured, false);
    assert.equal((await s.call('POST', '/api/notify/kakao/login')).status, 409);
  } finally {
    await s.close();
  }
  const s2 = await bootServer({ dailyMax: 1 });
  try {
    const u = new URL((await s2.call('POST', '/api/notify/kakao/login')).body.url);
    await fetch(`${s2.base}/kakao/callback?code=C&state=${u.searchParams.get('state')}`);
    assert.equal((await s2.call('POST', '/api/notify/send', { id: 'a', text: 'x' })).status, 200);
    const over = await s2.call('POST', '/api/notify/send', { id: 'b', text: 'x' });
    assert.equal(over.status, 429);
    assert.equal(over.body.code, 'daily_limit');
  } finally {
    await s2.close();
  }
});

test('server/.gitignore가 data/kakao-token.json을 커밋에서 뺀다', () => {
  assert.match(fs.readFileSync(path.join(root, 'server', '.gitignore'), 'utf8'), /^data\/$/m);
  let ignored = null;
  try {
    execFileSync('git', ['check-ignore', '-q', 'server/data/kakao-token.json'], { cwd: root, stdio: 'ignore' });
    ignored = true;
  } catch (e) {
    ignored = e.status === 1 ? false : null; // 1 = 무시 안 됨, 그 밖(128: git 없음)은 건너뜀
  }
  if (ignored !== null) assert.equal(ignored, true);
});

// ---------- 브라우저 큐 ----------

function queueFixture({ settings = { on: true, paper: true, alerts: false }, base = '', responses = [], token = 'tok' } = {}) {
  const timers = [];
  const sent = [];
  const warns = [];
  const auth = [];
  const q = responses.slice();
  const fetchImpl = async (url, opt) => {
    const body = opt.body ? JSON.parse(opt.body) : null;
    sent.push({ url, body, token: opt.headers['X-Local-Token'] });
    const r = q.shift() || { status: 200, body: { ok: true } };
    if (r.network) throw new TypeError('Failed to fetch');
    return { status: r.status, json: async () => r.body };
  };
  const n = createNotifier({
    getBase: () => base,
    getToken: () => token,
    getSettings: () => settings,
    koreanOf: () => '비트코인',
    fetchImpl,
    setTimer: (fn, ms) => timers.push({ fn, ms }),
    onWarn: (m) => warns.push(m),
    onAuthFail: (c) => auth.push(c)
  });
  const flush = () => new Promise((r) => setTimeout(r, 5));
  return { n, timers, sent, warns, auth, flush, settings };
}

const trade = (extra = {}) => ({ at: AT, mode: 'paper', kind: 'buy', slotId: 's1', market: 'KRW-BTC', price: 1e8, qty: 0.001, krw: 100000, fee: 50, msg: '매수 체결', ...extra });

test('큐: 체결 1건 → /api/notify/send 1회(로컬 토큰·id·200자 이내), 알림 꺼짐·모의 끔·warn·info는 보내지 않음', async () => {
  const fx = queueFixture();
  assert.equal(fx.n.onLog(trade()), true);
  await fx.flush();
  assert.equal(fx.sent.length, 1);
  assert.equal(fx.sent[0].url, '/api/notify/send');
  assert.equal(fx.sent[0].token, 'tok');
  assert.equal(fx.sent[0].body.id, notifyId(trade()));
  assert.match(fx.sent[0].body.text, /^\[모의\] 매수 · 단타 비트코인\(BTC\)/);
  assert.ok(len(fx.sent[0].body.text) <= 200);
  fx.n.onLog({ ...trade(), kind: 'warn', msg: '카톡 알림 실패: x' });
  fx.n.onLog({ ...trade(), kind: 'info' });
  assert.equal(fx.n.onLog(trade({ at: AT + 3, kind: 'sell', sell: 'stop' })), false, '다 판 손절은 바로 뒤의 손절 알림 하나로 보낸다');
  fx.n.onLog({ ...trade(), kind: 'error', msg: '주문 실패' }); // alerts 꺼짐
  fx.settings.paper = false;
  fx.n.onLog(trade({ at: AT + 1 }));
  fx.settings.paper = true;
  fx.settings.on = false;
  fx.n.onLog(trade({ at: AT + 2 }));
  await fx.flush();
  assert.equal(fx.sent.length, 1);
});

test('Review: 로컬 토큰이 없으면(새 탭 등) 체결·중단 알림을 보내지 않는다 — 빈 토큰 401로 서버 잠금 횟수를 쌓지 않음', async () => {
  const fx = queueFixture({ token: '', settings: { on: true, paper: true, alerts: true } });
  assert.equal(fx.n.onLog(trade()), false);
  assert.equal(fx.n.onHalt({ mode: 'paper', reason: 'x' }), false);
  await fx.flush();
  assert.equal(fx.sent.length, 0);
  assert.equal(fx.n.paused, false);
});

test('큐: 네트워크 실패는 2회 재시도(5초·30초) 후 warn 1줄, retryable:false는 재시도 안 함', async () => {
  const fx = queueFixture({ responses: [{ network: true }, { network: true }, { network: true }] });
  fx.n.onLog(trade());
  await fx.flush();
  assert.equal(fx.timers.length, 1);
  assert.equal(fx.timers[0].ms, RETRY_DELAYS_MS[0]);
  fx.timers.shift().fn();
  await fx.flush();
  assert.equal(fx.timers[0].ms, RETRY_DELAYS_MS[1]);
  fx.timers.shift().fn();
  await fx.flush();
  assert.equal(fx.timers.length, 0, '3번째 실패 후 더 재시도 안 함');
  assert.equal(fx.sent.length, 3);
  assert.equal(new Set(fx.sent.map((s) => s.body.id)).size, 1, '같은 id로 재시도');
  assert.equal(fx.warns.length, 1);
  assert.match(fx.warns[0], /^카톡 알림 실패/);
  assert.equal(fx.n.recent[0].ok, false);
  assert.equal(fx.n.recent[0].retries, 2);

  const fx2 = queueFixture({ responses: [{ status: 409, body: { ok: false, code: 'reconnect', message: '재연결 필요', retryable: false } }] });
  fx2.n.onLog(trade());
  await fx2.flush();
  assert.equal(fx2.timers.length, 0);
  assert.equal(fx2.sent.length, 1);
  assert.equal(fx2.warns.length, 1);
});

test('큐: 로컬 토큰 401이면 큐를 멈추고 더 보내지 않음, 예외를 밖으로 던지지 않음, 로컬 서버 없으면 아무것도 안 함', async () => {
  const fx = queueFixture({ responses: [{ status: 401, body: { ok: false, code: 'local_token', message: '로컬 토큰이 올바르지 않습니다' } }] });
  fx.n.onLog(trade());
  fx.n.onLog(trade({ kind: 'sell', at: AT + 1, pnl: 1, pnlPct: 0.01 }));
  await fx.flush();
  assert.equal(fx.sent.length, 1);
  assert.deepEqual(fx.auth, ['local_token']);
  assert.equal(fx.n.paused, true);

  const boom = createNotifier({ getBase: () => '', getToken: () => 'tok', getSettings: () => { throw new Error('x'); } });
  assert.doesNotThrow(() => boom.onLog(trade()));
  const throwingFetch = createNotifier({ getBase: () => '', getToken: () => 'tok', getSettings: () => ({ on: true, paper: true }), fetchImpl: () => { throw new Error('sync'); }, setTimer: () => {} });
  assert.doesNotThrow(() => throwingFetch.onLog(trade()));
  await new Promise((r) => setTimeout(r, 5));

  const pages = queueFixture({ base: null });
  assert.equal(pages.n.available(), false);
  assert.equal(pages.n.onLog(trade()), false);
  await pages.flush();
  assert.equal(pages.sent.length, 0);
});

test('큐: 봇 오류는 alerts 켰을 때만, 같은 문구는 30분에 1번; 신규 매수 중단(onHalt)', async () => {
  const fx = queueFixture({ settings: { on: true, paper: true, alerts: true } });
  fx.n.onLog({ ...trade(), kind: 'error', msg: '주문 실패: 잔고 부족' });
  fx.n.onLog({ ...trade(), kind: 'error', msg: '주문 실패: 잔고 부족', at: AT + 1000 });
  fx.n.onHalt({ mode: 'paper', reason: '하루 손실 한도', at: AT });
  await fx.flush();
  assert.equal(fx.sent.length, 2);
  assert.match(fx.sent[0].body.text, /⚠ 봇 오류/);
  assert.match(fx.sent[1].body.text, /⏸ 신규 매수 중단/);
  for (const s of fx.sent) assert.match(s.body.id, NOTIFY_ID_RE);
});

test('알림 설정 기본값: 꺼짐·모의 켬·오류 끔', () => {
  assert.deepEqual(normalizeNotifySettings(undefined), { on: false, paper: true, alerts: false, daily: true });
  assert.deepEqual(normalizeNotifySettings({ on: true, paper: false, alerts: true, daily: false, x: 1 }), { on: true, paper: false, alerts: true, daily: false });
});

test('main.js: 알림은 새 로그(addLog)에서만 — 저장 로그 복원 경로에서는 부르지 않음', () => {
  const src = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  const calls = src.match(/notifier\?\.onLog\(/g) || [];
  assert.equal(calls.length, 1);
  const addLog = src.slice(src.indexOf('function addLog(entry)'), src.indexOf('function selectedLogSlot('));
  assert.ok(addLog.includes('notifier?.onLog(entry)'));
  assert.ok(!/logs:\s*\{[^}]*onLog/.test(src));
});

// ---------- 05호 알림(spec 4장) ----------
const ON = { on: true, paper: true, alerts: false };
const NINE = D0 + DAY + 6000; // 12/02 09:00:06
const notice = (extra) => ({ at: NINE, mode: 'paper', kind: 'info', slotId: 's1', market: 'KRW-BTC', msg: 'x', trade: '1', ...extra });
const textOf = (extra, korean = '비트코인') => notifyPlan(notice(extra), ON, { korean })?.text;

test('알림 문구: 9시 매도·손절·하루 더·매도 실패·돈 부족·시계', () => {
  assert.equal(textOf({ notice: 'day', pnl: 8120.4, pnlPct: 0.0541 }), '[모의] 9시 매도 · 단타 비트코인(BTC)\n+8,120원(+5.4%)\n12/02 09:00:06 KST');
  assert.match(textOf({ notice: 'day', pnl: 1, pnlPct: 0, why: '지난 하루 값을 못 받아 팔았어요' }), /\n지난 하루 값을 못 받아 팔았어요\n/);
  assert.equal(textOf({ notice: 'keep', pnl: 8120.4, pnlPct: 0.0541, stopLine: 98800, reviewAt: D0 + 2 * DAY }), '[모의] 하루 더 들고 가요 · 단타 비트코인(BTC)\n+8,120원(+5.4%)\n손절가 98,800원 · 내일 오전 9시에 다시 정해요\n12/02 09:00:06 KST');
  assert.equal(textOf({ notice: 'stop', pnl: -5080.4, pnlPct: -0.0508 }), '[모의] 손절 · 단타 비트코인(BTC)\n−5,080원(−5.1%)\n오늘은 다시 사지 않아요\n12/02 09:00:06 KST');
  assert.match(textOf({ notice: 'sell-fail' }), /⚠ 단타 비트코인\(BTC\)\n팔지 못했어요 · 다시 시도하고 있어요/);
  assert.match(textOf({ notice: 'poor', msg: '돈이 모자라요 · 종목마다 6,000원 이상 있어야 해요' }), /돈이 모자라 사지 않았어요 · 단타 비트코인\(BTC\)\n돈이 모자라요/);
  assert.match(textOf({ notice: 'clock' }), /시계가 업비트와 달라요\n새 매수를 멈췄어요 · 파는 것은 계속해요/);
  assert.equal(textOf({ notice: '모르는 것' }), undefined);
  assert.equal(formatNoticeText(notice({ notice: '모르는 것' })), '');
  for (const type of ['day', 'stop', 'keep', 'sell-fail', 'poor', 'clock']) assert.ok(len(textOf({ notice: type, pnl: -123456789, pnlPct: -0.5, msg: poorMsg({ capped: 'order' }) }, '가'.repeat(60))) <= 193, type);
  assert.equal(notifyPlan(notice({ notice: 'stop' }), { ...ON, paper: false }), null);
  assert.equal(notifyPlan(notice({ notice: 'stop' }), { ...ON, on: false }), null);
});

test('알림 문구: 추세 매수·정리, 봉 못 받음, 매수 놓침, 반반, 입출금, 코인 모자람. 앞에 [05호]를 붙여도 200자 안', () => {
  const trend = (extra) => textOf({ slotId: 't1', ...extra });
  assert.equal(trend({ kind: 'buy', buy: 'trend', price: 1e8, krw: 99950, trade: undefined }), '[모의] 매수 · 추세 비트코인(BTC)\n가격 100,000,000원 · 금액 99,950원\n손절은 없어요 · 매일 오전 9시에 팔지 정해요\n12/02 09:00:06 KST');
  assert.equal(trend({ notice: 'trend', exitWhy: 'ma10', pnl: 1240, pnlPct: 0.026 }), '[모의] 추세 정리 · 추세 비트코인(BTC)\n+1,240원(+2.6%)\n어제 종가가 10일 평균 아래예요\n12/02 09:00:06 KST');
  assert.match(trend({ notice: 'trend', exitWhy: 'ma50', pnl: -1240, pnlPct: -0.026 }), /\n어제 종가가 50일 평균 이하예요\n/);
  assert.match(trend({ notice: 'bar-late' }), /오전 9시 판단을 못 했어요 · 추세 비트코인\(BTC\)\n계속 다시 받아요 · 그동안 사고팔지 않아요\n/);
  assert.match(trend({ notice: 'buy-missed' }), /9시 30분까지 사지 못했어요 · 추세 비트코인\(BTC\)\n다음 오전 9시에 다시 봐요\n/);
  const account = { slotId: undefined, trade: undefined };
  assert.match(textOf({ ...account, notice: 'split', moved: 12300 }), /단타 몫 → 추세 몫 12,300원\n/);
  assert.match(textOf({ ...account, notice: 'split', moved: -12300 }), /추세 몫 → 단타 몫 12,300원\n/);
  assert.match(textOf({ ...account, notice: 'cash', msg: '출금 100,000원을 두 몫에서 반씩 뺐어요' }), /\] 출금 100,000원을 두 몫에서 반씩 뺐어요\n/);
  assert.match(textOf({ ...account, notice: 'short' }), /업비트 수량이 기록보다 적어요 · 비트코인\(BTC\)\n어느 몫에서 뺄지 골라 주세요 · 고를 때까지 덜 팔릴 수 있어요\n/);
  for (const type of ['trend', 'bar-late', 'buy-missed', 'short']) assert.ok(len(textOf({ slotId: 't1', notice: type, exitWhy: 'ma50', pnl: -123456789, pnlPct: -0.5, mode: 'live', dryRun: true }, '가'.repeat(60))) <= 193, type);
  // 판단과 매수 놓침은 하루 하나, 입출금은 일어날 때마다
  const id = (extra) => noticeId(notice(extra));
  for (const type of ['bar-late', 'buy-missed']) assert.equal(id({ notice: type }), id({ notice: type, trade: '2', at: NINE + HOUR }), type);
  assert.notEqual(id({ ...account, notice: 'cash' }), id({ ...account, notice: 'cash', at: NINE + HOUR }));
});

test('알림 id: 매도 실패는 매매가 끝날 때까지 하나, 돈 부족과 시계는 하루 하나, 매도는 매매마다 다르다', () => {
  const id = (extra) => noticeId(notice(extra));
  assert.equal(id({ notice: 'sell-fail' }), id({ notice: 'sell-fail', at: NINE + 5 * DAY }));
  assert.notEqual(id({ notice: 'sell-fail' }), id({ notice: 'sell-fail', trade: '2' }));
  assert.notEqual(id({ notice: 'sell-fail' }), id({ notice: 'sell-fail', kept: D0 + DAY }), '하루 더 들고 간 뒤의 실패는 다시 알린다');
  assert.equal(id({ notice: 'keep' }), id({ notice: 'keep', at: NINE + HOUR }), '하루 더는 하루 하나');
  assert.notEqual(id({ notice: 'keep' }), id({ notice: 'keep', at: NINE + DAY }));
  for (const type of ['poor', 'clock']) {
    assert.equal(id({ notice: type, trade: undefined }), id({ notice: type, trade: undefined, at: NINE + HOUR }), type);
    assert.notEqual(id({ notice: type, trade: undefined }), id({ notice: type, trade: undefined, at: NINE + DAY }), type);
  }
  assert.notEqual(id({ notice: 'stop' }), id({ notice: 'day' }));
  assert.notEqual(id({ notice: 'stop' }), id({ notice: 'stop', trade: '2' }));
  assert.match(id({ notice: 'stop', slotId: '한글/../x'.repeat(30) }), NOTIFY_ID_RE);
});

const sentOf = (b) => b.logs.map((l) => notifyPlan(l, ON)).filter(Boolean);
const kinds = (b) => sentOf(b).map((p) => p.id.split(':')[3]);

test('알림 흐름: 산 것·손절·9시 매도·직접 판 것 각 1건. 껐다 켜도 겹치지 않고, 쉬는 날에는 보내지 않는다', async () => {
  const b = bench();
  await b.start(['s1']);
  assert.deepEqual(kinds(b), []);
  await b.tick(TARGET);
  assert.deepEqual(kinds(b), ['buy']);
  assert.match(sentOf(b)[0].text, /손절가 98,800원 · 내일 오전 9시에 팔지 정해요/);
  await b.tick(98000);
  assert.deepEqual(kinds(b), ['buy', 'stop']);
  b.reopen(b.now + MIN);
  await b.start(['s1']);
  await b.beat(20000);
  assert.deepEqual(kinds(b), ['buy', 'stop']);
  // 다음 날 사서 그다음 날 9시에 판다
  b.reopen(T0 + DAY);
  b.prices['KRW-BTC'] = 100000;
  await b.start(['s1']);
  await b.tick(TARGET);
  await b.go(D0 + 2 * DAY + 5000);
  assert.deepEqual(kinds(b), ['buy', 'stop', 'buy', 'day']);
  b.reopen(T0 + 3 * DAY);
  b.prices['KRW-BTC'] = 100000;
  await b.start(['s1']);
  await b.tick(TARGET);
  await b.e().sellPosition();
  assert.deepEqual(kinds(b).slice(4), ['buy', 'sell'], '직접 판 것은 체결 내역을 보낸다');
  assert.equal(new Set(sentOf(b).map((p) => p.id)).size, 6);
  const rest = bench();
  rest.bars = () => bench().bars(D0).map((d) => ({ ...d, c: 100000 }));
  await rest.start();
  assert.deepEqual(kinds(rest), []);
});

test('알림 흐름: 매도가 거듭 실패해도 실패 알림은 한 번, 팔리면 매도 알림 한 번', async () => {
  const broker = fakeLive();
  const b = bench({ mode: 'live', broker });
  await b.start(['s1']);
  await b.tick(TARGET);
  broker.always.sell = () => { throw orderError({ status: 400 }, '거부'); };
  for (let i = 0; i < 40; i++) await b.tick(98000, 'KRW-BTC', 5000);
  assert.ok(broker.count('sell') >= 3, `매도 시도 ${broker.count('sell')}번`);
  assert.deepEqual(kinds(b), ['buy', 'sell-fail']);
  delete broker.always.sell;
  for (let i = 0; i < 40 && b.pos(); i++) await b.tick(98000, 'KRW-BTC', 5000);
  assert.deepEqual(kinds(b), ['buy', 'sell-fail', 'stop']);
});
