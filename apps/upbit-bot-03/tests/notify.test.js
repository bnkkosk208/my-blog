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
import { defaultSlot } from '../lib/slots.js';
import { holdingView } from '../ui/slots.js';
import { formatTradeText, formatAlertText, notifyId, clampText, NOTIFY_ID_RE } from '../lib/notify-format.js';
import { createNotifier, notifyPlan, normalizeNotifySettings, RETRY_DELAYS_MS } from '../ui/notify.js';
import { bench } from './helpers.js';
import { createApp, loadConfig } from '../server/server.js';
import { createKakao, sanitizeText } from '../server/kakao.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const AT = Date.UTC(2026, 11, 18, 5, 3, 21); // 12/18 14:03:21 KST
const len = (s) => [...s].length;

// ---------- 매입·평가금액 ----------

test('계좌 요약: 총매입·총평가·평가손익은 봇 슬롯 포지션만, 가격 없으면 평균가로 임시 계산', () => {
  const slots = [defaultSlot('s1', 'KRW-BTC'), defaultSlot('s2', 'KRW-ETH'), defaultSlot('s3', 'KRW-XRP')];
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
  const slots = [defaultSlot('s1', 'KRW-BTC')];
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

test('카드 보유 줄: 매입·평가·손익(− 부호), 평단, 가격 없으면 평가 -, DRY-RUN (가상), 1회는 회수 생략', () => {
  const pos = { market: 'KRW-BTC', qty: 0.000698, cost: 100050, avgPrice: 143250000, buys: 2 };
  const h = holdingView(pos, 143085000, 'KRW-BTC');
  assert.equal(h.costText, '매입 100,050');
  assert.equal(h.valueText, `평가 ${new Intl.NumberFormat('ko-KR').format(Math.round(0.000698 * 143085000))}`);
  assert.match(h.pnlText, /^−[\d,]+원 \(−\d+\.\d\d%\)$/);
  assert.equal(h.pnlCls, 'down');
  assert.equal(h.avgText, '평단 143,250,000');
  assert.equal(h.qtyText, '평단 143,250,000 · 0.000698 BTC · 2회 매수');
  assert.equal(h.realizedText, '');
  assert.equal(h.empty, false);
  assert.match(h.aria, /매입 100,050원, 평가 [\d,]+원, 평가손익 −[\d.]+%, 평단 143,250,000원$/);
  const noPrice = holdingView({ ...pos, buys: 1, dryRun: true }, undefined, 'KRW-BTC');
  assert.equal(noPrice.valueText, '평가 -');
  assert.equal(noPrice.pnlText, '-');
  assert.equal(noPrice.qtyText, '평단 143,250,000 · 0.000698 BTC (가상)');
  assert.match(noPrice.aria, /평단 143,250,000원/);
  const up = holdingView({ ...pos, cost: 100000, qty: 1 }, 200000, 'KRW-BTC');
  assert.equal(up.pnlText, '+100,000원 (+100.00%)');
  assert.equal(holdingView(null, 1, 'KRW-BTC'), null);
  assert.equal(holdingView(null, 1, 'KRW-BTC', 0.3), null, '반올림해 0원이면 실현 표시 안 함');
});

test('카드 보유 줄: 이 종목 실현손익 — 보유 중이면 2줄 끝, 보유 없으면 실현만 한 줄', () => {
  const pos = { market: 'KRW-BTC', qty: 0.000698, cost: 100050, avgPrice: 143250000, buys: 1 };
  const h = holdingView(pos, 143085000, 'KRW-BTC', 1234);
  assert.equal(h.realizedText, '실현 +1,234원');
  assert.equal(h.realizedCls, 'up');
  assert.match(h.aria, /, 실현 \+1,234원$/);
  const only = holdingView(null, 143085000, 'KRW-BTC', -560);
  assert.equal(only.empty, true);
  assert.equal(only.realizedText, '실현 −560원');
  assert.equal(only.realizedCls, 'down');
  assert.equal(only.costText, '');
  assert.equal(only.aria, ', 이 종목 실현 −560원');
});

// ---------- 메시지 형식 ----------

test('formatTradeText: 모의 매수, 실거래 매도 손익, 수동·추가 매수, DRY-RUN 표시, KST 시각', () => {
  const buy = formatTradeText({ kind: 'buy', mode: 'paper', market: 'KRW-BTC', price: 143250000, qty: 0.000698, krw: 100000, fee: 50, msg: '매수 체결 (조정 매수(전일 대비 −10.0%))', at: AT }, { korean: '비트코인' });
  assert.equal(buy, '[모의] ▲매수 체결 · 비트코인(BTC)\n가격 143,250,000원\n수량 0.000698 BTC\n금액 100,000원 (수수료 50원)\n사유 조정 매수(전일 대비 −10.0%)\n12/18 14:03:21 KST');
  const sell = formatTradeText({ kind: 'sell', mode: 'live', market: 'KRW-BTC', price: 157000000, qty: 0.000698, krw: 109586, fee: 55, pnl: 9481, pnlPct: 0.0947, msg: '매도 체결 (익절)', at: AT }, { korean: '비트코인' });
  assert.match(sell, /^\[실거래\] ▼매도 체결 · 비트코인\(BTC\)/);
  assert.match(sell, /손익 \+9,481원 \(\+9\.47%\)/);
  assert.match(sell, /사유 익절/);
  const loss = formatTradeText({ kind: 'sell', mode: 'live', dryRun: true, market: 'KRW-ETH', price: 3000000, qty: 0.1, krw: 300000, fee: 150, pnl: -1234, pnlPct: -0.004, msg: '[DRY-RUN] 매도 체결 (손절)', at: AT });
  assert.match(loss, /^\[실거래·DRY-RUN\] ▼매도 체결 · ETH/);
  assert.match(loss, /손익 −1,234원 \(−0\.40%\)/);
  const manual = formatTradeText({ kind: 'buy', mode: 'paper', manual: true, market: 'KRW-BTC', price: 1e8, qty: 0.001, krw: 100000, fee: 50, msg: '수동 매수 체결', at: AT });
  assert.match(manual, /▲수동 매수 · BTC/);
  assert.doesNotMatch(manual, /사유/);
  const add = formatTradeText({ kind: 'buy', mode: 'paper', manual: true, market: 'KRW-BTC', price: 1e8, qty: 0.001, krw: 100000, fee: 50, msg: '[DRY-RUN] 수동 추가 매수 체결 (3회째)', at: AT });
  assert.match(add, /▲추가 매수\(3회째\)/);
});

test('formatTradeText: 아주 긴 사유·종목명에서도 200자 이내, 시각 줄은 남는다', () => {
  const t = formatTradeText({ kind: 'sell', mode: 'live', market: 'KRW-BTC', price: 1e8, qty: 0.12345678, krw: 12345678, fee: 6172, pnl: -1234567, pnlPct: -0.1, msg: `매도 체결 (${'아주 긴 사유 '.repeat(60)})`, at: AT }, { korean: '가'.repeat(80) });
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
  assert.equal(tpl.text, '[03호] 안녕\n두 줄');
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
    assert.equal(h.body.version, '0.7.0');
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
    assert.match(s.k.memo[0].template.text, /^\[03호\] 테스트 메시지입니다 · \d\d\/\d\d \d\d:\d\d:\d\d KST$/);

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

const trade = (extra = {}) => ({ at: AT, mode: 'paper', kind: 'buy', slotId: 's1', market: 'KRW-BTC', price: 1e8, qty: 0.001, krw: 100000, fee: 50, msg: '수동 매수 체결', manual: true, ...extra });

test('큐: 체결 1건 → /api/notify/send 1회(로컬 토큰·id·200자 이내), 알림 꺼짐·모의 끔·warn·info는 보내지 않음', async () => {
  const fx = queueFixture();
  assert.equal(fx.n.onLog(trade()), true);
  await fx.flush();
  assert.equal(fx.sent.length, 1);
  assert.equal(fx.sent[0].url, '/api/notify/send');
  assert.equal(fx.sent[0].token, 'tok');
  assert.equal(fx.sent[0].body.id, notifyId(trade()));
  assert.match(fx.sent[0].body.text, /^\[모의\] ▲수동 매수 · 비트코인\(BTC\)/);
  assert.ok(len(fx.sent[0].body.text) <= 200);
  fx.n.onLog({ ...trade(), kind: 'warn', msg: '카톡 알림 실패: x' });
  fx.n.onLog({ ...trade(), kind: 'info' });
  assert.equal(fx.n.onLog(trade({ at: AT + 3, manual: false })), false, '15분마다 사는 자동 매수는 보내지 않는다');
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

// ---------- 03호 알림(spec 4장) ----------
const ON = { on: true, paper: true, alerts: false };
const DAY24 = Date.UTC(2026, 11, 23);
const noticeEntry = (extra) => ({ at: Date.UTC(2026, 11, 24, 0, 0, 6), mode: 'paper', kind: 'warn', slotId: 's1', market: 'KRW-BTC', msg: 'x', cycle: 3, round: 3, steps: 5, ma: 61900000, maDays: 20, close: 61000000, day: DAY24, held: true, pnlPct: -0.0312, ...extra });
const textOf = (extra) => notifyPlan(noticeEntry(extra), ON, { korean: '비트코인' })?.text;

test('알림 문구: 이탈 매도·실패, 신호 해제, 익절, 시간 손절·실패, 쓸 돈 소진', () => {
  for (const held of [true, false]) assert.equal(textOf({ notice: 'signal-on', held }), undefined, '신호가 뜬 것만으로는 보내지 않는다');
  assert.equal(textOf({ notice: 'exit', pnl: -8120.4, pnlPct: -0.0541 }), '[모의] 이탈 매도 · 비트코인(BTC)\n−8,120원(−5.4%) · 3번째 사이클 끝\n평균 위로 돌아오면 다시 사요\n12/24 09:00:06 KST');
  assert.match(textOf({ notice: 'exit', pnl: 1, pnlPct: 0, halted: true }), /손실 한도에 닿아 새 매수는 멈춰 있어요/);
  assert.match(textOf({ notice: 'exit-fail' }), /⚠ 이탈 매도 실패 · 비트코인\(BTC\)\n손익 −3\.1%\n다시 시도하고 있어요/);
  assert.equal(notifyPlan(noticeEntry({ kind: 'sell', notice: undefined, exit: true, part: false }), ON), null, '다 판 체결은 이탈 매도 알림 하나로');
  assert.match(notifyPlan(noticeEntry({ kind: 'sell', notice: undefined, exit: true, part: true, msg: '매도 체결 (이탈 매도)' }), ON).text, /사유 이탈 매도/);
  assert.match(textOf({ notice: 'signal-off' }), /이탈 신호 해제 · 비트코인\(BTC\)[\s\S]*다시 사기 시작해요/);
  assert.match(textOf({ notice: 'signal-off' }), /3\/5단계 · 손익 −3\.1%/);
  assert.match(textOf({ notice: 'signal-off', round: 5, done: true }), /5\/5단계[\s\S]*익절을 기다려요/);
  assert.match(textOf({ notice: 'signal-off', legacy: true }), /옛 규칙 보유분[\s\S]*익절을 기다려요/);
  assert.match(textOf({ notice: 'signal-off', halted: true }), /새 매수는 아직 멈춰 있어요/);
  assert.match(textOf({ notice: 'take-profit', pnl: 12300.4, pnlPct: 0.0487 }), /익절 · 비트코인\(BTC\)\n\+12,300원\(\+4\.9%\) · 3번째 사이클 끝/);
  assert.match(textOf({ notice: 'splits-done', round: 5, cutAt: Date.UTC(2026, 11, 24, 6, 15) }), /5\/5단계 쓸 돈을 다 썼어요 · 비트코인\(BTC\)\n오후 3:15까지 못 팔면 손해여도 모두 팔아요/);
  assert.match(textOf({ notice: 'cut', pnl: -8120.4, pnlPct: -0.0541 }), /시간 손절 · 비트코인\(BTC\)\n−8,120원\(−5\.4%\) · 3번째 사이클 끝\n돈을 다 쓰고 60분 안에 익절하지 못해 모두 팔았어요/);
  assert.match(textOf({ notice: 'cut-fail' }), /⚠ 시간 손절 실패 · 비트코인\(BTC\)\n손익 −3\.1%\n다시 시도하고 있어요/);
  assert.equal(notifyPlan(noticeEntry({ kind: 'sell', notice: undefined, cut: true, part: false }), ON), null, '다 판 체결은 시간 손절 알림 하나로');
  assert.equal(textOf({ notice: '모르는 것' }), undefined);
  const long = notifyPlan(noticeEntry({ notice: 'signal-off' }), ON, { korean: '가'.repeat(60) });
  assert.ok(len(long.text) <= 193 && NOTIFY_ID_RE.test(long.id));
  assert.equal(notifyPlan(noticeEntry({ notice: 'exit' }), { ...ON, paper: false }), null);
  assert.equal(notifyPlan(noticeEntry({ notice: 'exit' }), { ...ON, on: false }), null);
  // 같은 하루 봉의 신호는 언제 다시 와도 같은 id(카카오 쪽에서도 한 번), 다음 날은 다른 id
  const id = (extra) => notifyPlan(noticeEntry({ notice: 'signal-off', ...extra }), ON).id;
  assert.equal(id({}), id({ at: 1 }));
  assert.notEqual(id({}), id({ day: DAY24 + 86400000 }));
});

test('알림 흐름(옛 물타기 보유분): 매수에는 카톡 0건, 쓸 돈 소진·이탈 매도·해제·익절 각 1건. 신호 중 다시 켜도 겹치지 않는다', async () => {
  const b = bench({ old: true, params: { budgetKrw: 250000, splits: 40 } });
  const sent = () => b.logs.map((l) => notifyPlan(l, ON)).filter(Boolean).map((p) => p.id.split(':')[3]);
  await b.m.start('s1');
  await b.buy(4);
  assert.deepEqual([b.count('buy'), sent()], [4, []]);
  b.now = Date.UTC(2026, 11, 1, 23, 30, 30); // 오전 8:30: 시간 손절 전에 9시가 온다
  await b.buy();
  assert.deepEqual([b.count('buy'), sent()], [5, ['splits-done']]);
  await b.nextDay(false);
  for (let i = 0; i < 3; i += 1) {
    b.make();
    await b.m.start('s1');
    await b.bar(2);
  }
  assert.deepEqual(sent(), ['splits-done', 'exit']);
  await b.nextDay(true);
  await b.buy();
  assert.ok(b.pos(), '풀리면 새 사이클');
  await b.tick(106000);
  assert.deepEqual(sent(), ['splits-done', 'exit', 'signal-off', 'take-profit']);
  assert.equal((await b.e().sellPosition()).ok, false);
  await b.buy();
  await b.e().sellPosition();
  assert.equal(sent().at(-1), 'sell', '직접 판 것은 체결 내역을 보낸다');
});

test('알림 흐름(눌림목): 산 것·손절·이탈 매도·신호 해제 각 1건', async () => {
  const b = bench();
  const sent = () => b.logs.map((l) => notifyPlan(l, ON)).filter(Boolean).map((p) => p.id.split(':')[3]);
  await b.m.start('s1');
  await b.bar(3);
  assert.deepEqual(sent(), ['buy']);
  await b.tick(95000);
  assert.deepEqual([sent(), b.pos()], [['buy', 'stop'], null]);
  b.prices['KRW-BTC'] = 100000;
  await b.bar();
  assert.deepEqual(sent(), ['buy', 'stop', 'buy']);
  await b.nextDay(false);
  await b.bar(2);
  assert.deepEqual([sent(), b.pos()], [['buy', 'stop', 'buy', 'exit'], null]);
  await b.nextDay(true);
  assert.deepEqual(sent(), ['buy', 'stop', 'buy', 'exit', 'signal-off', 'buy']);
});

test('알림 흐름(신고가 돌파 보유분): 고점 대비 매도·신호 해제 각 1건. 이탈 신호가 떠도 매도 알림이 없다', async () => {
  const b = bench({ old: 'breakout' });
  const sent = () => b.logs.map((l) => notifyPlan(l, ON)).filter(Boolean).map((p) => p.id.split(':')[3]);
  await b.m.start('s1');
  await b.buy();
  assert.deepEqual(sent(), ['buy']);
  await b.nextDay(false);
  await b.bar(2);
  assert.deepEqual([sent(), !!b.pos()], [['buy'], true]);
  await b.tick(95000);
  assert.deepEqual([sent(), b.pos()], [['buy', 'trail'], null]);
  b.prices['KRW-BTC'] = 100000;
  b.rise = true;
  await b.nextDay(true);
  assert.deepEqual([sent(), b.e().state.cycle.rule], [['buy', 'trail', 'signal-off', 'buy'], 'pullback']);
});

test('알림 문구(눌림목): 손절·실패, 이탈 매도, 신호 해제', () => {
  const nw = { rule: 'pullback', stopPct: 5 };
  assert.equal(textOf({ ...nw, notice: 'stop', pnl: -8120.4, pnlPct: -0.0541 }), '[모의] 손절 · 비트코인(BTC)\n−8,120원(−5.4%) · 3번째 사이클 끝\n산 가격에서 5% 내려와 모두 팔았어요\n다시 눌렸다 1일 평균을 넘으면 사요\n12/24 09:00:06 KST');
  assert.match(textOf({ ...nw, notice: 'stop', pnl: -1, pnlPct: -0.05, halted: true }), /손실 한도에 닿아 새 매수는 멈춰 있어요/);
  assert.match(textOf({ ...nw, notice: 'stop-fail' }), /⚠ 손절 실패[\s\S]*다시 시도하고 있어요/);
  assert.match(textOf({ ...nw, notice: 'exit', pnl: 8120, pnlPct: 0.05 }), /이탈 매도[\s\S]*\+8,120원[\s\S]*평균 위로 돌아오면 다시 사요/);
  assert.match(textOf({ ...nw, notice: 'signal-off' }), /보유 중 · 손익 −3\.1%\n산 가격에서 5% 내려오면 팔아요/);
  assert.equal(notifyPlan(noticeEntry({ ...nw, kind: 'sell', notice: undefined, stop: true, part: false }), ON), null, '다 판 체결은 손절 알림 하나로');
});

test('알림 문구(신고가 돌파 보유분): 고점 대비 매도·실패, 신호 해제', () => {
  const nw = { rule: 'breakout', trailPct: 5, high: 65000000 };
  assert.equal(textOf({ ...nw, notice: 'trail', pnl: -8120.4, pnlPct: -0.0541 }), '[모의] 고점 대비 매도 · 비트코인(BTC)\n−8,120원(−5.4%) · 3번째 사이클 끝\n고점 65,000,000원에서 5% 내려와 모두 팔았어요\n눌렸다 1일 평균을 넘으면 다시 사요\n12/24 09:00:06 KST');
  assert.match(textOf({ ...nw, notice: 'trail-fail' }), /⚠ 고점 대비 매도 실패[\s\S]*다시 시도하고 있어요/);
  assert.match(textOf({ ...nw, notice: 'signal-off' }), /보유 중 · 손익 −3\.1%\n고점에서 5% 내려오면 팔아요/);
  assert.equal(notifyPlan(noticeEntry({ ...nw, kind: 'sell', notice: undefined, trail: true, part: false }), ON), null, '다 판 체결은 고점 대비 매도 알림 하나로');
});
