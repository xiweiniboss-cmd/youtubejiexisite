// 在线反馈与桌宠路由 + 管理员登录安全校验（旧异步 /api/feedback 与 /admin 已移除）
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

test('admin login: JSON only, same-origin only, per-site lockout', async () => {
  const of = globalThis.fetch; globalThis.fetch = async () => { throw new Error('no net'); };
  try {
    const t = mk();
    const L = (init, host) => call('/api/admin/login', { method: 'POST', ...init }, t.env, host);
    let r = await L({ headers: { 'content-type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': '4.4.4.4' }, body: 'key=adm-secret-123' });
    assert.equal(r.status, 415);
    r = await L({ headers: { 'content-type': 'text/plain', 'cf-connecting-ip': '4.4.4.4' }, body: '{"key":"adm-secret-123"}' });
    assert.equal(r.status, 415);
    r = await L({ headers: { 'content-type': 'application/json', 'Sec-Fetch-Site': 'cross-site', 'cf-connecting-ip': '4.4.4.4' }, body: '{"key":"wrong"}' });
    assert.equal(r.status, 403);
    r = await L({ headers: { 'content-type': 'application/json', 'Sec-Fetch-Site': 'same-site', 'cf-connecting-ip': '4.4.4.4' }, body: '{"key":"wrong"}' });
    assert.equal(r.status, 403);
    r = await L({ headers: { 'content-type': 'application/json', Origin: 'https://evil.example', 'cf-connecting-ip': '4.4.4.4' }, body: '{"key":"wrong"}' });
    assert.equal(r.status, 403);
    assert.ok(![...t.store.keys()].some(k => k.startsWith('admfail_')));

    r = await L({ headers: { 'content-type': 'application/json', 'Sec-Fetch-Site': 'same-origin', Origin: H, 'cf-connecting-ip': '4.4.4.4' }, body: '{"key":"adm-secret-123"}' });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('set-cookie') || '', /jx_admin=/);

    for (let i = 0; i < 10; i++) {
      r = await L({ headers: { 'content-type': 'application/json', 'cf-connecting-ip': '4.4.4.5' }, body: '{"key":"wrong"}' });
      assert.equal(r.status, 403);
    }
    r = await L({ headers: { 'content-type': 'application/json', 'cf-connecting-ip': '4.4.4.5' }, body: '{"key":"adm-secret-123"}' });
    assert.equal(r.status, 429);
    assert.ok(t.store.has('admfail_site-a.pages.dev_4.4.4.5'));
    r = await L({ headers: { 'content-type': 'application/json', 'cf-connecting-ip': '4.4.4.5' }, body: '{"key":"adm-secret-123"}' }, 'https://site-b.pages.dev');
    assert.equal(r.status, 200);
  } finally { globalThis.fetch = of; }
});
