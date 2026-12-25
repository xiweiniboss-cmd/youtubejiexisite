import test from 'node:test';
import assert from 'node:assert/strict';
import {sqliteD1,testRequest} from './helpers/d1.mjs';
import worker, {MERGE_LIMIT_HOUR,MERGE_LIMIT_DAY} from '../_worker.js';
function memKV(){const m=new Map();return{m,get:async k=>m.get(k)??null,put:async(k,v)=>m.set(k,String(v)),delete:async k=>m.delete(k),list:async({prefix}={})=>({keys:[...m.keys()].filter(k=>!prefix||k.startsWith(prefix)).map(name=>({name}))})}}
async function withFetch(fn,body){const old=globalThis.fetch;globalThis.fetch=fn;try{return await body()}finally{globalThis.fetch=old}}
const origin = 'https://youtubejiexisite.pages.dev';
const call = (path, init, env) => worker.fetch(testRequest(new Request(origin + path, init)), env);
const START='/api/yt1080-start?url='+encodeURIComponent('https://youtu.be/dQw4w9WgXcQ');
const ec2Ok=n=>new Response(JSON.stringify({ok:true,job_id:'job'+n}),{headers:{'content-type':'application/json'}});
test('merge start: SQLite reserve precedes upstream; 60s lock and IPv6 /64 hourly cap',async()=>{
 const d=sqliteD1(),env={PARSE_DB:d,YT_MERGE_TOKEN:'t',TURNSTILE_DISABLED:'1'};let ec2=0;
 const realNow=Date.now;let now=Math.floor(realNow()/3600000)*3600000+1000;Date.now=()=>now;
 try{await withFetch(async()=>{ec2++;assert.equal(d.db.prepare("SELECT COUNT(*) AS c FROM rate_counter WHERE k LIKE 'ymr:2001:db8:aa:bb::/64:%'").get().c,Math.min(ec2,5));return ec2Ok(ec2)},async()=>{
 for(let i=0;i<MERGE_LIMIT_HOUR;i++){
  assert.equal((await call(START,{method:'POST',headers:{'cf-connecting-ip':'2001:db8:aa:bb::'+(10+i)}},env)).status,200);
  assert.equal((await call(START,{method:'POST',headers:{'cf-connecting-ip':'2001:db8:aa:bb::abcd'}},env)).status,429);
  now+=61000;
 }
 assert.equal((await call(START,{method:'POST',headers:{'cf-connecting-ip':'2001:db8:aa:bb::ffff'}},env)).status,429);
 assert.equal(ec2,5);
 assert.equal((await call(START,{method:'POST',headers:{'cf-connecting-ip':'2001:db8:aa:bc::1'}},env)).status,200);
 });}finally{Date.now=realNow}
});
test('merge start: rejected EC2 refunds only its own reservation; ambiguous network failure retains quota',async()=>{
 const d=sqliteD1(),env={PARSE_DB:d,YT_MERGE_TOKEN:'t',TURNSTILE_DISABLED:'1'};
 for(const status of [503,400,0])await withFetch(async()=>{if(!status)throw Error('unreachable');return new Response('{}',{status})},async()=>{
  const r=await call(START,{method:'POST'},env);assert.notEqual(r.status,200);
  assert.equal(d.db.prepare("SELECT COUNT(*) AS c FROM rate_counter WHERE k LIKE 'ymr:%'").get().c,status?0:1);
 });
});
test('merge start: concurrent requests through distinct module instances use one shared SQLite gate',async()=>{
 const d=sqliteD1(),env={PARSE_DB:d,YT_MERGE_TOKEN:'t',TURNSTILE_DISABLED:'1'};let calls=0;
 // Separate module globals, not merely two functions in one isolate.
 const a=(await import('../_worker.js?instance=a')).default,b=(await import('../_worker.js?instance=b')).default;
 await withFetch(async()=>{calls++;return ec2Ok(calls)},async()=>{
  const rs=await Promise.all(Array.from({length:30},(_,i)=>(i%2?a:b).fetch(new Request('https://youtubejiexisite.pages.dev'+START,{method:'POST',headers:{'cf-connecting-ip':'2001:db8:bb:cc::'+(10+i)}}),env)));
  assert.equal(rs.filter(r=>r.status===200).length,1);assert.equal(rs.filter(r=>r.status===429).length,29);assert.equal(calls,1);
 });
});
test('merge start: daily cap and missing/broken storage reject before upstream',async()=>{
 const d=sqliteD1(),now=Date.now();
 for(let i=0;i<MERGE_LIMIT_DAY;i++)d.db.prepare('INSERT INTO rate_counter VALUES(?,1,?,?)').run('ymr:203.0.113.11:'+i,now-3600001,now+86400000);
 await withFetch(async()=>{throw Error('must not fetch')},async()=>{
  assert.equal((await call(START,{method:'POST'},{PARSE_DB:d,YT_MERGE_TOKEN:'t',TURNSTILE_DISABLED:'1'})).status,429);
  for(const PARSE_DB of [null,{prepare(){throw Error('down')}}])assert.equal((await call(START,{method:'POST'},{PARSE_DB,YT_MERGE_TOKEN:'t',TURNSTILE_DISABLED:'1'})).status,503);
 });
});

test('CORS: allowlist echo + Vary, foreign origin gets no ACAO, no-Origin same-origin still works', async () => {
  const env = { TURNSTILE_DISABLED: '1', FEEDBACK_KV: memKV() };
  let r = await call('/api/stats', { headers: { Origin: 'https://evil.example' } }, env);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), null);
  assert.match(r.headers.get('Vary') || '', /Origin/);
  r = await call('/api/stats', { headers: { Origin: 'https://youtubejiexisite.pages.dev' } }, env);
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), 'https://youtubejiexisite.pages.dev');
  r = await call('/api/stats', {}, env);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), null);
});

test('ytdl: redirect to a non-allowlisted host is refused without fetching it', async () => {
  const seen = [];
  await withFetch(async (u, init) => {
    seen.push(String(u));
    assert.equal(init.redirect, 'manual');
    return new Response(null, { status: 302, headers: { Location: 'https://169.254.169.254/latest/meta-data/' } });
  }, async () => {
    const r = await call('/api/ytdl?url=' + encodeURIComponent('https://rr1---sn.googlevideo.com/videoplayback?id=1'), {}, {TURNSTILE_DISABLED:'1', PARSE_DB:sqliteD1()});
    assert.equal(r.status, 400);
    assert.deepEqual(seen, ['https://rr1---sn.googlevideo.com/videoplayback?id=1']);
  });
});

const adminApis = ['/api/stats-all', '/api/geo-stats', '/api/parse-history'];
function adminEnv() {
  return { PARSE_DB: sqliteD1(), FEEDBACK_KV: memKV(), FEEDBACK_ADMIN_KEY: 'test-password' };
}
function login(env, { key = env.FEEDBACK_ADMIN_KEY, headers = { Origin: origin }, token } = {}) {
  return call('/api/admin/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ key, turnstile: token })
  }, env);
}
async function sessionCookie(env) {
  const response = await login(env);
  assert.equal(response.status, 200);
  const cookie = response.headers.get('Set-Cookie');
  assert.match(cookie, /^jx_admin=.*; HttpOnly; Secure; SameSite=Strict$/);
  return cookie.split(';')[0];
}

test('retired feedback and experimental direct routes always fall through to ASSETS', async () => {
  const env = { ...adminEnv(), TURNSTILE_DISABLED: '1',
    ASSETS: { fetch: async () => new Response('mock asset miss', { status: 404 }) } };
  const cookie = await sessionCookie(env);
  const key = env.FEEDBACK_ADMIN_KEY;
  for (const path of ['/api/yt-direct', '/api/feedback', '/api/feedback/list', '/api/fb-file/fb%2Fa%2F1.jpg', '/admin']) {
    for (const [suffix, headers, body] of [
      ['', {}], ['', { Authorization: 'Bearer ' + key }], ['?key=' + key, {}],
      ['', { Cookie: cookie }], ['', { 'Content-Type': 'application/json', Origin: origin }, JSON.stringify({ key })]
    ]) {
      const method = body || path === '/api/feedback' ? 'POST' : 'GET';
      const response = await call(path + suffix, { method, headers, body }, env);
      assert.equal(response.status, 404, path);
      assert.equal(await response.text(), 'mock asset miss', path);
      assert.equal(response.headers.get('Set-Cookie'), null);
    }
  }
});

test('admin: session required on dashboard and data APIs, expires and is revoked on logout', async t => {
  const env = { ...adminEnv(), TURNSTILE_DISABLED: '1' };
  const cookie = await sessionCookie(env);
  async function denied(headers) {
    assert.equal((await call('/dashboard', { headers }, env)).status, 401);
    for (const path of adminApis) assert.equal((await call(path, { headers }, env)).status, 403, path);
  }
  await denied({});
  await denied({ Authorization: 'Bearer ' + env.FEEDBACK_ADMIN_KEY });
  await denied({ Cookie: cookie.replace(/\.(.)/, (_, c) => '.' + (c === 'A' ? 'B' : 'A')) });
  const legacy = await call('/dashboard?key=' + env.FEEDBACK_ADMIN_KEY, {}, env);
  assert.equal(legacy.status, 302);
  assert.equal(legacy.headers.get('Location'), '/dashboard');
  assert.equal(legacy.headers.get('Set-Cookie'), null);
  for (const path of adminApis) {
    assert.equal((await call(path + '?key=' + env.FEEDBACK_ADMIN_KEY, {}, env)).status, 403);
    const response = await call(path, { headers: { Cookie: cookie } }, env);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).ok, true);
  }
  const dashboard = await call('/dashboard', { headers: { Cookie: cookie } }, env);
  assert.equal(dashboard.status, 200);
  assert.doesNotMatch(await dashboard.text(), /\?key=|href=["']\/admin["']/);
  const expiredTime = Date.now() + 13 * 3600_000;
  const clock = t.mock.method(Date, 'now', () => expiredTime);
  await denied({ Cookie: cookie });
  clock.mock.restore();
  const logout = await call('/api/admin/logout', { method: 'POST', headers: { Cookie: cookie, Origin: origin } }, env);
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('Set-Cookie'), /Max-Age=0/);
  await denied({ Cookie: cookie });
});

test('admin: missing and foreign Origin cannot log in', async () => {
  const env = { ...adminEnv(), TURNSTILE_DISABLED: '1' };
  for (const headers of [{}, { Origin: 'https://other.example' }]) {
    const response = await login(env, { headers });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('Set-Cookie'), null);
  }
});

const validChallenge = { success: true, hostname: new URL(origin).hostname, action: 'admin_login' };
for (const [name, result, status, code] of [
  ['success', validChallenge, 200],
  ['invalid token', { ...validChallenge, success: false }, 403, 'HUMAN_FAILED'],
  ['wrong hostname', { ...validChallenge, hostname: 'other.example' }, 403, 'HUMAN_FAILED'],
  ['wrong action', { ...validChallenge, action: 'parse' }, 403, 'HUMAN_FAILED'],
  ['unavailable', null, 503, 'HUMAN_UNAVAILABLE']
]) {
  test('admin Turnstile: ' + name, async t => {
    const env = { ...adminEnv(), TURNSTILE_SECRET_KEY: 'mock-secret', TURNSTILE_SITE_KEY: 'mock-site' };
    const verify = t.mock.method(globalThis, 'fetch', async () =>
      result ? Response.json(result) : new Response(null, { status: 503 }));
    const response = await login(env, { token: 'mock-token' });
    assert.equal(verify.mock.callCount(), 1);
    const [url, init] = verify.mock.calls[0].arguments;
    assert.equal(url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
    assert.equal(init.method, 'POST');
    assert.equal(init.body.get('response'), 'mock-token');
    assert.equal(response.status, status);
    if (code) {
      assert.equal((await response.json()).code, code);
      assert.equal(response.headers.get('Set-Cookie'), null);
    } else assert.match(response.headers.get('Set-Cookie'), /^jx_admin=/);
  });
}

test('admin: ten failed attempts lock one IPv6 /64 before password comparison', async () => {
  const env = { ...adminEnv(), TURNSTILE_DISABLED: '1' };
  const headers = ip => ({ Origin: origin, 'cf-connecting-ip': ip });
  for (let i = 1; i <= 10; i++) {
    const response = await login(env, { key: 'wrong', headers: headers('2001:db8:5:5::' + i) });
    assert.equal(response.status, 403);
  }
  const locked = await login(env, { headers: headers('2001:db8:5:5::ff') });
  assert.equal(locked.status, 429);
  const retry = locked.headers.get('Retry-After');
  assert.match(retry, /^[1-9]\d*$/);
  assert.ok(Number(retry) <= 900);
  assert.equal(locked.headers.get('Set-Cookie'), null);
  const other = await login(env, { headers: headers('2001:db8:5:6::1') });
  assert.equal(other.status, 200);
  assert.match(other.headers.get('Set-Cookie'), /^jx_admin=/);
});

test('admin: failures from another site count towards the shared D1 login limit', async () => {
  const env = { ...adminEnv(), TURNSTILE_DISABLED: '1' };
  const otherSite = 'https://second-site.example';
  for (let i = 1; i <= 60; i++) {
    const request = new Request(otherSite + '/api/admin/login', {
      method: 'POST',
      headers: { Origin: otherSite, 'Content-Type': 'application/json', 'cf-connecting-ip': '192.0.2.' + i },
      body: JSON.stringify({ key: 'wrong' })
    });
    assert.equal((await worker.fetch(request, env)).status, 403);
  }
  const response = await login(env);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('Set-Cookie'), null);
});

test('admin: failed D1 reservation denies login even with working KV', async () => {
  const env = { ...adminEnv(), TURNSTILE_DISABLED: '1' };
  env.PARSE_DB.db.close();
  const response = await login(env);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('Set-Cookie'), null);
});
