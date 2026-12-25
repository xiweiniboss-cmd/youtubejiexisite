import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import worker, { fetchServerStatus, sanitizeServerStatus, _resetServerStatusCache, SERVER_STATUS_MAX_BODY, fetchQueue, sanitizeQueue, _resetQueueCache, rewriteQueueFull } from '../_worker.js';
// 本地测试默认不配人机验证密钥：显式声明跳过（生产缺密钥会 fail-closed 503）
{ const _f = worker.fetch.bind(worker); worker.fetch = (r, e, c) => _f(r, { TURNSTILE_DISABLED: '1', ...(e || {}) }, c); }


const TOKEN = 'merge-token-SECRET-123';
const GB = 1073741824;
const FULL = {
  ok: true,
  mem: { total: 4 * GB, used: 1 * GB },
  cpu: { load1: 1.5, load5: 0.8, load15: 0.5, cores: 2 },
  disk: { total: 40 * GB, used: 10 * GB },
  uptimeSec: 3600.7,
  jobs: { running: 1, queued: 3 },
  secretEcho: TOKEN,
};

async function withFetch(fake, fn) {
  const orig = globalThis.fetch;
  globalThis.fetch = fake;
  _resetServerStatusCache();
  _resetQueueCache();
  try { return await fn(); } finally { globalThis.fetch = orig; _resetServerStatusCache(); _resetQueueCache(); }
}
async function callRoute(env, path = '/api/server-status') {
  const resp = await worker.fetch(new Request('https://yt.example.com' + path), env, { waitUntil() {} });
  const text = await resp.text();
  return { resp, text, body: JSON.parse(text) };
}

test('server-status: online with full data, token sent as X-Merge-Token, percents computed', async () => {
  const calls = [];
  await withFetch(async (url, init) => {
    calls.push({ url: String(url), headers: new Headers(init && init.headers) });
    return new Response(JSON.stringify(FULL), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }, async () => {
    const { resp, text, body } = await callRoute({ YT_MERGE_TOKEN: ' ' + TOKEN + ' ', YT_MERGE_BASE: 'http://ec2.example:30002/' });
    assert.equal(resp.status, 200);
    assert.match(resp.headers.get('Cache-Control'), /max-age=4/);
    assert.equal(resp.headers.get('Access-Control-Allow-Origin'), null);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://ec2.example:30002/status');
    assert.equal(calls[0].headers.get('X-Merge-Token'), TOKEN);
    assert.equal(body.ok, true);
    assert.equal(body.online, true);
    assert.equal(body.statusSupported, true);
    assert.equal(typeof body.latencyMs, 'number');
    assert.deepEqual(body.mem, { total: 4 * GB, used: GB, percent: 25 });
    assert.deepEqual(body.cpu, { load1: 1.5, load5: 0.8, load15: 0.5, cores: 2, percent: 75 });
    assert.deepEqual(body.disk, { total: 40 * GB, used: 10 * GB, percent: 25 });
    assert.equal(body.uptimeSec, 3600);
    assert.deepEqual(body.jobs, { running: 1, queued: 3 });
    assert.equal(typeof body.checkedAt, 'number');
    assert.equal(body.secretEcho, undefined);
    assert.ok(!text.includes(TOKEN));
    // 4 秒内第二次请求走缓存，不再打 EC2
    await callRoute({ YT_MERGE_TOKEN: TOKEN, YT_MERGE_BASE: 'http://ec2.example:30002/' });
    assert.equal(calls.length, 1);
  });
});

test('server-status: sanitize caps cpu at 100 and drops non-numbers', () => {
  const s = sanitizeServerStatus({ mem: { total: 'abc', used: -1 }, cpu: { load1: 9, cores: 2 }, disk: { total: '100', used: '50' }, jobs: { running: '2', queued: null } });
  assert.equal(s.cpu.percent, 100);
  assert.deepEqual(s.mem, { total: null, used: null, percent: null });
  assert.equal(s.disk.percent, 50);
  assert.deepEqual(s.jobs, { running: 2, queued: null });
  assert.equal(s.uptimeSec, null);
});

test('server-status: EC2 404 (old server) -> online, statusSupported:false', async () => {
  await withFetch(async () => new Response('Not Found', { status: 404 }), async () => {
    const { resp, body, text } = await callRoute({ YT_MERGE_TOKEN: TOKEN });
    assert.equal(resp.status, 200);
    assert.equal(body.online, true);
    assert.equal(body.statusSupported, false);
    assert.equal(typeof body.latencyMs, 'number');
    assert.equal(body.mem, undefined);
    assert.ok(!text.includes(TOKEN));
  });
});

test('server-status: timeout -> online:false, latencyMs:null, Chinese error', async () => {
  await withFetch((url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); });
  }), async () => {
    const t0 = Date.now();
    const body = await fetchServerStatus({ YT_MERGE_TOKEN: TOKEN }, { timeoutMs: 50 });
    assert.ok(Date.now() - t0 < 2000);
    assert.equal(body.ok, true);
    assert.equal(body.online, false);
    assert.equal(body.latencyMs, null);
    assert.equal(body.error, '连接超时');
    assert.ok(!JSON.stringify(body).includes(TOKEN));
  });
});

test('server-status: unreachable / 530 / non-JSON / other status -> online:false with HTTP 200', async () => {
  const cases = [
    [async () => { throw new TypeError('connect ECONNREFUSED ' + TOKEN); }, '无法连接服务器'],
    [async () => new Response('error code: 1016', { status: 530 }), '服务器不可达'],
    [async () => new Response('<html>hi</html>', { status: 200 }), '服务器返回格式异常'],
    [async () => new Response('moved', { status: 302, headers: { Location: '/x' } }), '服务器异常（HTTP 302）'],
  ];
  for (const [fake, msg] of cases) {
    await withFetch(fake, async () => {
      const { resp, body, text } = await callRoute({ YT_MERGE_TOKEN: TOKEN });
      assert.equal(resp.status, 200);
      assert.equal(body.ok, true);
      assert.equal(body.online, false);
      assert.equal(body.latencyMs, null);
      assert.equal(body.error, msg);
      assert.ok(!text.includes(TOKEN));
    });
  }
});

test('server-status: no YT_MERGE_TOKEN -> online:false 未配置合并服务, EC2 never called', async () => {
  let called = 0;
  await withFetch(async () => { called++; return new Response('{}'); }, async () => {
    const { resp, body } = await callRoute({ YT_MERGE_TOKEN: '   ' });
    assert.equal(resp.status, 200);
    assert.equal(body.online, false);
    assert.equal(body.latencyMs, null);
    assert.equal(body.error, '未配置合并服务');
    assert.equal(called, 0);
  });
});

test('api/ping returns ok + timestamp with no-store', async () => {
  const before = Date.now();
  const { resp, body } = await callRoute({}, '/api/ping');
  assert.equal(resp.headers.get('Cache-Control'), 'no-store');
  assert.equal(resp.headers.get('Access-Control-Allow-Origin'), null);
  assert.equal(body.ok, true);
  assert.ok(body.t >= before);
});

test('server-status: EC2 401/403 -> online:true, authFailed:true, no stats', async () => {
  for (const st of [401, 403]) {
    await withFetch(async () => new Response('denied ' + TOKEN, { status: st }), async () => {
      const { resp, body, text } = await callRoute({ YT_MERGE_TOKEN: TOKEN });
      assert.equal(resp.status, 200);
      assert.equal(body.online, true);
      assert.equal(body.authFailed, true);
      assert.equal(typeof body.latencyMs, 'number');
      assert.equal(body.mem, undefined);
      assert.equal(body.jobs, undefined);
      assert.equal(body.error, '状态鉴权失败（HTTP ' + st + '）');
      assert.ok(!text.includes(TOKEN));
    });
  }
});

test('server-status: non-gateway 5xx (500/501/503/505/519/531/599) -> online:true, degraded:true', async () => {
  for (const st of [500, 501, 503, 505, 519, 531, 599]) {
    await withFetch(async () => new Response('boom ' + TOKEN, { status: st, headers: { server: 'nginx' } }), async () => {
      const { body, text } = await callRoute({ YT_MERGE_TOKEN: TOKEN });
      assert.equal(body.online, true, 'HTTP ' + st);
      assert.equal(body.degraded, true, 'HTTP ' + st);
      assert.equal(body.error, '服务器异常（HTTP ' + st + '）');
      assert.equal(body.cpu, undefined);
      assert.ok(!text.includes(TOKEN));
    });
  }
});

test('server-status: gateway 5xx (502/504/520-530) -> online:false 服务器不可达', async () => {
  const codes = [502, 504];
  for (let c = 520; c <= 530; c++) codes.push(c);
  for (const st of codes) {
    await withFetch(async () => new Response('gateway ' + TOKEN, { status: st }), async () => {
      const { body, text } = await callRoute({ YT_MERGE_TOKEN: TOKEN });
      assert.equal(body.online, false, 'HTTP ' + st);
      assert.equal(body.degraded, undefined, 'HTTP ' + st);
      assert.equal(body.error, '服务器不可达');
      assert.ok(!text.includes(TOKEN));
    });
  }
  // 1016 错误页不管状态码都算离线
  await withFetch(async () => new Response('<h1>Error 1016</h1> Origin DNS error', { status: 500 }), async () => {
    const { body } = await callRoute({ YT_MERGE_TOKEN: TOKEN });
    assert.equal(body.online, false);
    assert.equal(body.error, '服务器不可达');
  });
});

test('server-status: any 5xx with `server: cloudflare` -> offline; non-5xx with that header unaffected', async () => {
  for (const st of [500, 503, 505, 599]) {
    await withFetch(async () => new Response('cf error page', { status: st, headers: { Server: 'cloudflare' } }), async () => {
      const { body } = await callRoute({ YT_MERGE_TOKEN: TOKEN });
      assert.equal(body.online, false, 'HTTP ' + st);
      assert.equal(body.error, '服务器不可达');
    });
  }
  await withFetch(async () => new Response('nope', { status: 403, headers: { server: 'cloudflare' } }), async () => {
    const { body } = await callRoute({ YT_MERGE_TOKEN: TOKEN });
    assert.equal(body.online, true);
    assert.equal(body.authFailed, true);
  });
  await withFetch(async () => new Response(JSON.stringify(FULL), { status: 200, headers: { server: 'cloudflare' } }), async () => {
    const { body } = await callRoute({ YT_MERGE_TOKEN: TOKEN });
    assert.equal(body.online, true);
    assert.equal(body.statusSupported, true);
  });
});

test('server-status: single-flight — 50 concurrent requests share one EC2 fetch (EC2 delayed 300ms)', async () => {
  let calls = 0;
  await withFetch(async () => {
    calls++;
    await new Promise((r) => setTimeout(r, 300));
    return new Response(JSON.stringify(FULL), { status: 200 });
  }, async () => {
    const env = { TURNSTILE_DISABLED: '1', YT_MERGE_TOKEN: TOKEN, YT_MERGE_BASE: 'http://ec2.single:30002' };
    const results = await Promise.all(Array.from({ length: 50 }, () => callRoute(env)));
    assert.equal(calls, 1);
    for (const r of results) {
      assert.equal(r.resp.status, 200);
      assert.equal(r.body.online, true);
      assert.equal(r.body.cpu.percent, 75);
      assert.ok(!r.text.includes(TOKEN));
    }
    // 缓存窗口内再来一批也不打 EC2
    await Promise.all(Array.from({ length: 10 }, () => callRoute(env)));
    assert.equal(calls, 1);
  });
});

test('server-status: 200 body over 16KB -> online:true degraded (服务器返回内容过大), stream not fully read', async () => {
  let pulled = 0;
  await withFetch(async () => {
    const chunk = new TextEncoder().encode('{"ok":true,"pad":"' + 'x'.repeat(4096));
    const stream = new ReadableStream({
      pull(ctrl) { pulled++; if (pulled > 1000) ctrl.close(); else ctrl.enqueue(chunk); },
    });
    return new Response(stream, { status: 200 });
  }, async () => {
    const body = await fetchServerStatus({ YT_MERGE_TOKEN: TOKEN });
    assert.equal(body.online, true);
    assert.equal(body.degraded, true);
    assert.equal(body.error, '服务器返回内容过大');
    assert.equal(body.mem, undefined);
    assert.ok(pulled < 20, 'pulled ' + pulled);
  });
  // 刚好 16KB 以内的正常 JSON 不受影响
  const padded = JSON.stringify(Object.assign({}, FULL, { pad: 'y'.repeat(SERVER_STATUS_MAX_BODY - 400) }));
  assert.ok(padded.length <= SERVER_STATUS_MAX_BODY);
  await withFetch(async () => new Response(padded, { status: 200 }), async () => {
    const body = await fetchServerStatus({ YT_MERGE_TOKEN: TOKEN });
    assert.equal(body.online, true);
    assert.equal(body.mem.percent, 25);
  });
});

test('index.html: card is collapsed by default; online / auth / 5xx / 404 / offline states; toggle; one ping per minute', async () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /<p class="jx-count">本站已解析 <b id="parseCount">-<\/b> 次<\/p>/);
  assert.match(html, /<!-- 服务器状态/);
  const toggle = html.match(/<button\b([^>]*\bid="srvToggle"[^>]*)>([^<]*)<\/button>/);
  assert.ok(toggle);
  assert.equal(toggle[2], '详情');
  assert.match(toggle[1], /\baria-controls="srvDetail"/);
  assert.match(toggle[1], /\baria-expanded="false"/);
  const detail = html.match(/<div\b[^>]*\bid="srvDetail"[^>]*>/);
  assert.ok(detail);
  assert.match(detail[0], /style="display:none"/);
  const card = html.match(/<div\b[^>]*\bid="srvCard"[^>]*>/);
  assert.ok(card);
  const initialClasses = card[0].match(/class="([^"]*)"/)[1].split(/\s+/);
  assert.ok(!initialClasses.includes('is-open'));
  const script = readFileSync(new URL('../server-status.js', import.meta.url), 'utf8');
  assert.match(html, /defer src="\/server-status\.js/);
  assert.ok(script);
  const ids = [...html.matchAll(/id="(srv[A-Za-z0-9]+)"/g)].map((m) => m[1]);
  async function run(statusBody, pingFails = 0, openDetail = true) {
    const els = {queueBadge:{classList:{toggle(){}}}};
    for (const id of ids) els[id] = { textContent: '-', innerHTML: '-', className: '', style: { display: '', width: '' }, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
    els.srvDetail.style.display = 'none';
    els.srvToggle.textContent = toggle[2];
    els.srvToggle.attrs = Object.fromEntries([...toggle[1].matchAll(/(aria-[\w-]+)="([^"]*)"/g)]
      .map(([, name, value]) => [name, value]));
    const classes = new Set(initialClasses);
    els.srvCard.classList = {
      toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); },
      contains(name) { return classes.has(name); }
    };
    let pings = 0, clock = 0;
    const ctx = {
      document: { hidden: false, getElementById: (id) => els[id] || null, addEventListener() {} },
      window: { performance: { now: () => clock } },
      performance: { now: () => clock },
      Date, Math, Promise, isFinite, String, setTimeout, clearTimeout, AbortController,
      setInterval: () => 1, clearInterval() {},
      fetch: async (url) => {
        if (String(url).startsWith('/api/ping')) {
          pings++;
          clock += 10;
          if (pings <= pingFails) throw new Error('net');
          return { ok: true, json: async () => ({ ok: true, t: 1 }) };
        }
        return { ok: true, json: async () => statusBody };
      },
    };
    vm.runInNewContext(script, ctx);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(pings, 1);
    assert.equal(els.srvMemBar.style.width, '', 'closed detail did not render');
    if (openDetail) els.srvToggle.onclick();
    return els;
  }
  const ONLINE = { ok: true, online: true, statusSupported: true, latencyMs: 42, mem: { total: 4 * GB, used: GB, percent: 25 }, cpu: { load1: 0.5, cores: 2, percent: 25 }, disk: { total: 40 * GB, used: 10 * GB, percent: 25 }, jobs: { running: 1, queued: 0 } };
  let e = await run(ONLINE, 0, false);
  assert.equal(e.srvOnline.textContent, '在线 · 正常');
  assert.equal(e.srvDot.className, 'srv-dot on');
  assert.equal(e.srvLat.textContent, '42ms');
  assert.equal(e.srvPing.textContent, '10ms');
  assert.equal(e.srvDetail.style.display, 'none');
  e.srvToggle.onclick();
  assert.equal(e.srvMemBar.style.width, '25%');
  assert.match(e.srvMem.innerHTML, /25%.*1\.0\/4\.0 GB/);
  assert.equal(e.srvRun.textContent, '1');
  assert.equal(e.srvQueue.textContent, '0');
  e.srvToggle.onclick();
  for (let clicks = 0; clicks <= 6; clicks++) {
    if (clicks) e.srvToggle.onclick();
    const open = clicks % 2 === 1;
    assert.equal(e.srvDetail.style.display, open ? '' : 'none');
    assert.equal(e.srvToggle.textContent, open ? '收起' : '详情');
    assert.equal(e.srvToggle.attrs['aria-controls'], 'srvDetail');
    assert.equal(e.srvToggle.attrs['aria-expanded'], String(open));
    assert.equal(e.srvCard.classList.contains('is-open'), open);
  }

  // A failed ping stays unknown until the next scheduled measurement.
  e = await run(ONLINE, 1);
  assert.equal(e.srvPing.textContent, '-');

  e = await run({ ...ONLINE, jobs: { running: 3, queued: 2 }, checkedAt: Date.now() });
  assert.equal(e.srvOnline.textContent, '在线 · 排队中');
  assert.equal(e.srvQueue.textContent, '2');
  assert.match(e.srvChecked.textContent, /最近检测（本地时间）/);

  for (const [metric, cutoff] of [['cpu', 85], ['mem', 85], ['disk', 90]]) {
    e = await run({ ...ONLINE, [metric]: { percent: cutoff - 1 }, jobs: { queued: 0 } });
    assert.equal(e.srvOnline.textContent, '在线 · 正常');
    e = await run({ ...ONLINE, [metric]: { percent: cutoff }, jobs: { queued: 2 } });
    assert.equal(e.srvOnline.textContent, '在线 · 高负载');
    assert.equal(e.srvDot.className, 'srv-dot warn');
    assert.equal(e.srvBars.style.display, '');
  }

  e = await run({ ...ONLINE, disk: { percent: null } });
  assert.equal(e.srvOnline.textContent, '在线 · 数据不全');

  e = await run({ ok: false });
  assert.equal(e.srvOnline.textContent, '状态未知');
  assert.equal(e.srvChecked.style.display, 'none');

  e = await run({ ok: true, online: false, error: '未配置合并服务' });
  assert.equal(e.srvOnline.textContent, '合并服务未配置');

  e = await run({ ok: true, online: true, latencyMs: 41, authFailed: true, error: '状态鉴权失败（HTTP 403）' });
  assert.equal(e.srvOnline.textContent, '在线 · 状态鉴权失败');
  assert.equal(e.srvDot.className, 'srv-dot warn');
  assert.equal(e.srvLine.className, 'srv-line long');
  assert.equal(e.srvLat.textContent, '41ms');
  assert.equal(e.srvBars.style.display, 'none');
  assert.equal(e.srvJobs.style.display, 'none');

  e = await run({ ok: true, online: true, latencyMs: 44, degraded: true, error: '服务器异常（HTTP 500）' });
  assert.equal(e.srvOnline.textContent, '在线 · 异常');
  assert.equal(e.srvDot.className, 'srv-dot warn');

  e = await run({ ok: true, online: true, statusSupported: false, latencyMs: 30 });
  assert.equal(e.srvOnline.textContent, '在线 · 无详情');
  assert.equal(e.srvDot.className, 'srv-dot na');
  assert.equal(e.srvBars.style.display, 'none');
  assert.equal(e.srvNote.textContent, '服务器暂未提供详细状态');

  e = await run({ ok: true, online: false, latencyMs: null, error: '连接超时' });
  assert.equal(e.srvOnline.textContent, '离线');
  assert.equal(e.srvDot.className, 'srv-dot off');
  assert.equal(e.srvLat.textContent, '-');
  assert.equal(e.srvMem.textContent, '-');
  assert.equal(e.srvLine.className, 'srv-line');
  assert.equal(e.srvNote.textContent, '连接超时');
});

test('sanitizeServerStatus: top-level running/queued when jobs is missing', () => {
  const s = sanitizeServerStatus({ running: 2, queued: 4, max_concurrent: 3, max_queue: 10 });
  assert.deepEqual(s.jobs, { running: 2, queued: 4 });
  assert.equal(s.max_concurrent, 3);
  assert.equal(s.max_queue, 10);
});

test('sanitizeQueue: keeps four numbers and drops extras', () => {
  assert.deepEqual(
    sanitizeQueue({ running: '1', queued: 0, max_concurrent: 3, max_queue: '10', token: 'secret' }),
    { ok: true, running: 1, queued: 0, max_concurrent: 3, max_queue: 10 },
  );
  assert.equal(sanitizeQueue({ running: 1, queued: 0 }), null);
  assert.equal(sanitizeQueue(null), null);
});

test('rewriteQueueFull: 503 queue full becomes Chinese QUEUE_FULL', () => {
  const resp = rewriteQueueFull(503, {
    ok: false,
    error: 'queue full: 3 running, 10 waiting (max 3 running, 10 queued); try later',
    running: 3, queued: 10, max_concurrent: 3, max_queue: 10,
  });
  assert.ok(resp);
  return resp.json().then((body) => {
    assert.equal(resp.status, 503);
    assert.equal(body.ok, false);
    assert.equal(body.code, 'QUEUE_FULL');
    assert.match(body.error, /当前排队已满/);
    assert.match(body.error, /处理中 3\/3/);
    assert.match(body.error, /排队 10\/10/);
    assert.equal(body.running, 3);
    assert.equal(body.queued, 10);
    assert.equal(body.max_concurrent, 3);
    assert.equal(body.max_queue, 10);
  });
});

test('rewriteQueueFull: ignores unrelated 503 / other statuses', () => {
  assert.equal(rewriteQueueFull(500, { error: 'queue full' }), null);
  assert.equal(rewriteQueueFull(503, { error: 'upstream busy' }), null);
  // 即便带了 running/queued，没有 queue full / QUEUE_FULL 也不该改写
  assert.equal(rewriteQueueFull(503, { ok: false, error: 'internal error', running: 1, queued: 0, max_concurrent: 3, max_queue: 10 }), null);
});

test('rewriteQueueFull: already-normalized QUEUE_FULL code is kept', () => {
  const resp = rewriteQueueFull(503, { ok: false, code: 'QUEUE_FULL', error: '当前排队已满，请稍后再试。', running: 2, queued: 1, max_concurrent: 3, max_queue: 10 });
  assert.ok(resp);
  return resp.json().then((body) => {
    assert.equal(resp.status, 503);
    assert.equal(body.code, 'QUEUE_FULL');
    assert.match(body.error, /当前排队已满/);
    assert.equal(body.running, 2);
    assert.equal(body.queued, 1);
  });
});

test('api/queue: forwards EC2 /queue without a token and caches', async () => {
  const calls = [];
  await withFetch(async (url, init) => {
    calls.push({ url: String(url), headers: new Headers(init && init.headers) });
    return new Response(JSON.stringify({ running: 1, queued: 2, max_concurrent: 3, max_queue: 10, secret: 'nope' }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  }, async () => {
    const { resp, text, body } = await callRoute({ YT_MERGE_BASE: 'http://ec2.example:30002/', YT_MERGE_TOKEN: TOKEN }, '/api/queue');
    assert.equal(resp.status, 200);
    assert.deepEqual(body, { ok: true, running: 1, queued: 2, max_concurrent: 3, max_queue: 10 });
    assert.equal(body.secret, undefined);
    assert.ok(!text.includes(TOKEN) && !text.includes('nope'));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://ec2.example:30002/queue');
    assert.equal(calls[0].headers.get('X-Merge-Token'), null);
    await callRoute({ YT_MERGE_BASE: 'http://ec2.example:30002/', YT_MERGE_TOKEN: TOKEN }, '/api/queue');
    assert.equal(calls.length, 1);
  });
});

test('api/queue: does not need YT_MERGE_TOKEN; EC2 errors become ok:false', async () => {
  await withFetch(async () => { throw new TypeError('fetch failed'); }, async () => {
    const { resp, body } = await callRoute({}, '/api/queue');
    assert.equal(resp.status, 200);
    assert.equal(body.ok, false);
    assert.match(body.error, /无法连接服务器/);
  });
});

test('index.html shows the queue badge and treats only QUEUE_FULL as 排队已满', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /id="queueBadge"/);
  const script = readFileSync(new URL('../server-status.js', import.meta.url), 'utf8');
  assert.match(script, /当前处理中 /);
  assert.match(html, />正在获取…</);
  assert.match(script, /队列状态未知/);
  assert.doesNotMatch(script + html, /\/api\/queue/);
  assert.match(script, /\/api\/server-status/);
  assert.match(html, /j\.code === 'QUEUE_FULL'/);
  assert.doesNotMatch(html, /j\.code === 'QUEUE_FULL' \|\| res\.status === 503/);
  assert.match(html, /当前排队已满，请稍后再试/);
  assert.match(html, /请求太频繁，请稍后再试/);
  assert.doesNotMatch(html, /一次只能合一个/);
});

test('one status loop feeds the queue every 20s, with one ping per minute and no hidden-tab interval', async () => {
  const script = readFileSync(new URL('../server-status.js', import.meta.url), 'utf8');
  const els = {}, requests = [];
  let now = 0, visibility, tick;
  const document = {
    hidden:false, addEventListener(name,fn){ if(name==='visibilitychange') visibility=fn; },
    getElementById(id){return els[id] ??= {textContent:'',style:{},classList:{toggle(){}},setAttribute(){}};}
  };
  vm.runInNewContext(script,{
    document, window:{}, Date:{now:()=>now}, AbortController, setTimeout, clearTimeout,
    setInterval(fn,ms){assert.equal(ms,20000);assert.equal(tick,undefined);tick=fn;return 1;},
    clearInterval(){tick=undefined;},
    fetch:async path=>{
      requests.push(path);
      return Response.json({ok:true,online:true,jobs:{running:2,queued:1},max_concurrent:7});
    }
  });
  await new Promise(setImmediate);
  assert.equal(els.queueBadge.textContent,'当前处理中 2/7 · 排队 1');
  assert.deepEqual(requests.sort(),['/api/ping','/api/server-status']);
  for (let i=0;i<3;i++) { now += 20000; await tick(); }
  assert.equal(requests.filter(path=>path==='/api/server-status').length,4);
  assert.equal(requests.filter(path=>path==='/api/ping').length,2);
  assert.equal(els.srvMem,undefined);
  document.hidden=true;visibility();
  assert.equal(tick,undefined);
  document.hidden=false;visibility();visibility();
  await new Promise(setImmediate);
  assert.equal(requests.length,7);
  assert.doesNotMatch(script,/scrollWidth|clientWidth|offsetWidth|\/api\/queue/);
});

test('ping and server-status never echo allowed Origins; legacy queue uses the edge cache', async t => {
  const entries = new Map(), env={YT_MERGE_TOKEN:TOKEN};
  const previous = globalThis.caches;
  globalThis.caches={default:{
    match:async key=>entries.get(key.url)?.clone(),
    put:async (key,value)=>entries.set(key.url,value)
  }};
  t.after(()=>{if(previous===undefined)delete globalThis.caches;else globalThis.caches=previous;});
  let calls=0;
  await withFetch(async (url,init) => {
    assert.equal(init.redirect,'manual');
    if(url.endsWith('/status'))return Response.json(FULL);
    calls++;
    return Response.json({running:2,queued:4,max_concurrent:5,max_queue:15});
  }, async () => {
    for (const path of ['/api/ping','/api/server-status']) {
      const req = new Request('https://yt.example.com'+path,{headers:{origin:'https://yt.example.com'}});
      assert.equal((await worker.fetch(req,env)).headers.get('access-control-allow-origin'),null);
    }
    const first = await callRoute(env,'/api/queue');
    assert.equal(first.body.queued,4);
    _resetQueueCache();
    const second = await callRoute(env,'/api/queue');
    assert.deepEqual(second.body,first.body);
    assert.equal(calls,1);
  });
});
