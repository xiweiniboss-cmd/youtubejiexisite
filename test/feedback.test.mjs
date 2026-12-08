// 在线反馈与桌宠路由 + 管理员登录防渗透安全校验（旧异步 /api/feedback 与 /admin 已移除）
import { test } from 'node:test';
import { sqliteD1 } from './helpers/d1.mjs';
import assert from 'node:assert/strict';
import worker from '../_worker.js';

{ const _f = worker.fetch.bind(worker); worker.fetch = (r, e, c) => _f(r, { TURNSTILE_DISABLED: '1', ...(e || {}) }, c); }

function mk() {
  const store = new Map(), r2 = new Map();
  const KV = {
    get: async k => store.get(k) ?? null,
    put: async (k, v) => { store.set(k, String(v)); },
    delete: async k => { store.delete(k); },
    list: async ({ prefix } = {}) => ({ keys: [...store.keys()].filter(k => !prefix || k.startsWith(prefix)).map(name => ({ name })) }),
  };
  const B = {
    put: async (k, v, o) => { r2.set(k, { body: v, opt: o }); },
    delete: async k => { r2.delete(k); },
    get: async k => {
      const it = r2.get(k);
      if (!it) return null;
      return { body: it.body, size: it.body.byteLength || 0, httpMetadata: it.opt?.httpMetadata || {} };
    },
  };
  return {
    store,
    r2,
    env: {
      PARSE_DB: sqliteD1(),
      FEEDBACK_KV: KV,
      FEEDBACK_BUCKET: B,
      FEEDBACK_ADMIN_KEY: 'adm-secret-123',
      ASSETS: { fetch: async () => new Response('Not Found', { status: 404 }) },
    },
  };
}

const H = 'https://site-a.pages.dev';
const call = (path, init, env, host = H) => worker.fetch(new Request(host + path, init), env);

test('old /api/feedback and /admin are removed; live chat & pet endpoints respond', async () => {
  const t = mk();
  const old = await call('/api/feedback', { method: 'POST', body: '{}' }, t.env);
  assert.equal(old.status, 404);

  const st = await call('/api/chat/status', {}, t.env);
  assert.equal(st.status, 200);
  const stJ = await st.json();
  assert.equal(stJ.ok, true);
  assert.equal(stJ.adminOnline, false);

  t.r2.set('pet/idle.webp', { body: new Uint8Array([82, 73, 70, 70]), opt: { httpMetadata: { contentType: 'image/webp' } } });
  const pet = await call('/api/pet/idle.webp', {}, t.env);
  assert.equal(pet.status, 200);
  assert.equal(pet.headers.get('content-type'), 'image/webp');
});

test('admin login: strict origin, body limit, D1 atomic lockout, cookie revocation, ?key= stripped, Turnstile enforced', async () => {
  const of = globalThis.fetch; globalThis.fetch = async () => { throw new Error('no net'); };
  try {
    const t = mk();
    const L = (init, host = H) => call('/api/admin/login', { method: 'POST', ...init }, t.env, host);
    // 非 JSON -> 415
    let r = await L({ headers: { 'content-type': 'application/x-www-form-urlencoded', Origin: H, 'cf-connecting-ip': '4.4.4.4' }, body: 'key=adm-secret-123' });
    assert.equal(r.status, 415);
    r = await L({ headers: { 'content-type': 'text/plain', Origin: H, 'cf-connecting-ip': '4.4.4.4' }, body: '{"key":"adm-secret-123"}' });
    assert.equal(r.status, 415);
    // 无 Origin 裸 POST、跨站 Origin、非 same-origin Sec-Fetch-Site -> 403
    r = await L({ headers: { 'content-type': 'application/json', 'cf-connecting-ip': '4.4.4.4' }, body: '{"key":"adm-secret-123"}' });
    assert.equal(r.status, 403);
    r = await L({ headers: { 'content-type': 'application/json', 'Sec-Fetch-Site': 'cross-site', 'cf-connecting-ip': '4.4.4.4' }, body: '{"key":"wrong"}' });
    assert.equal(r.status, 403);
    r = await L({ headers: { 'content-type': 'application/json', 'Sec-Fetch-Site': 'same-site', 'cf-connecting-ip': '4.4.4.4' }, body: '{"key":"wrong"}' });
    assert.equal(r.status, 403);
    r = await L({ headers: { 'content-type': 'application/json', Origin: 'https://evil.example', 'cf-connecting-ip': '4.4.4.4' }, body: '{"key":"wrong"}' });
    assert.equal(r.status, 403);
    // 空密码 / 类型混淆 / 超大 body
    r = await L({ headers: { 'content-type': 'application/json', Origin: H, 'cf-connecting-ip': '4.4.4.4' }, body: '{"key":""}' });
    assert.equal(r.status, 400);
    r = await L({ headers: { 'content-type': 'application/json', Origin: H, 'cf-connecting-ip': '4.4.4.4' }, body: '{"key":["x"]}' });
    assert.equal(r.status, 400);
    r = await L({ headers: { 'content-type': 'application/json', Origin: H, 'content-length': '99999', 'cf-connecting-ip': '4.4.4.4' }, body: '{"key":"a"}' });
    assert.equal(r.status, 413);
    // 缺 IP -> 503 fail-closed
    r = await L({ headers: { 'content-type': 'application/json', Origin: H }, body: '{"key":"adm-secret-123"}' });
    assert.equal(r.status, 503);

    // 正常登录 + 登出立即服务端吊销 Cookie
    r = await L({ headers: { 'content-type': 'application/json', 'Sec-Fetch-Site': 'same-origin', Origin: H, 'cf-connecting-ip': '4.4.4.4' }, body: '{"key":"adm-secret-123"}' });
    assert.equal(r.status, 200);
    const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
    assert.match(cookie, /^jx_admin=/);
    assert.equal((await call('/dashboard', { headers: { Cookie: cookie } }, t.env)).status, 200);
    const out = await call('/api/admin/logout', { method: 'POST', headers: { Origin: H, Cookie: cookie } }, t.env);
    assert.equal(out.status, 200);
    assert.equal((await call('/dashboard', { headers: { Cookie: cookie } }, t.env)).status, 401);

    // URL ?key= 旧书签不再登录，直接剥离跳转不发 Cookie
    const leg = await call('/dashboard?key=adm-secret-123', {}, t.env);
    assert.equal(leg.status, 302);
    assert.equal(leg.headers.get('location'), '/dashboard');
    assert.equal(leg.headers.get('set-cookie'), null);

    // D1 并发原子锁定（按站点隔离单 IP 键 + 共享全局 af_fail:global）
    const rs = await Promise.all(Array.from({ length: 15 }, () =>
      L({ headers: { 'content-type': 'application/json', Origin: H, 'cf-connecting-ip': '4.4.4.5' }, body: '{"key":"wrong"}' })
    ));
    assert.equal(rs.filter(x => x.status === 403).length, 10);
    assert.equal(rs.filter(x => x.status === 429).length, 5);
    r = await L({ headers: { 'content-type': 'application/json', Origin: H, 'cf-connecting-ip': '4.4.4.5' }, body: '{"key":"adm-secret-123"}' });
    assert.equal(r.status, 429);
    // B 站单 IP 未被锁，照常登录
    r = await L({ headers: { 'content-type': 'application/json', Origin: 'https://site-b.pages.dev', 'cf-connecting-ip': '4.4.4.5' }, body: '{"key":"adm-secret-123"}' }, 'https://site-b.pages.dev');
    assert.equal(r.status, 200);

    // Turnstile 强校验
    const tsEnv = { ...t.env, TURNSTILE_DISABLED: '', TURNSTILE_SITE_KEY: 'pub', TURNSTILE_SECRET_KEY: 'sec' };
    r = await call('/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json', Origin: H, 'cf-connecting-ip': '4.4.4.6' }, body: '{"key":"adm-secret-123"}' }, tsEnv);
    assert.equal(r.status, 400);
    assert.equal((await r.json()).code, 'HUMAN_REQUIRED');
    globalThis.fetch = async (u) => String(u).includes('siteverify') ? Response.json({ success: true, hostname: 'site-a.pages.dev', action: 'admin_login' }) : of(u);
    r = await call('/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json', Origin: H, 'cf-connecting-ip': '4.4.4.6' }, body: '{"key":"adm-secret-123","turnstile":"ok-tok"}' }, tsEnv);
    assert.equal(r.status, 200);
  } finally { globalThis.fetch = of; }
});
